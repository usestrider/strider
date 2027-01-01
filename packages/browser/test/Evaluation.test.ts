/** Reply evidence for evaluations explicitly sent as writes, independently of read-only engine queries. */
import { assert, describe, expect, it } from "@effect/vitest"
import { Browser } from "@usestrider/browser"
import { Protocol } from "@usestrider/browser/protocol"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import { runInNewContext } from "node:vm"
import * as Adapter from "../src/internal/adapter.ts"
import * as BrowserImpl from "../src/internal/browser.ts"
import * as Engine from "../src/internal/engine.ts"
import * as Evaluation from "../src/internal/evaluation.ts"
import * as Argument from "../src/internal/evaluationArgument.ts"
import * as Fake from "../src/internal/fake.ts"
import * as Operation from "../src/internal/operation.ts"
import * as Serializer from "../src/internal/pageSerializer.ts"
import type * as Runtime from "../src/internal/runtime.ts"
import * as Serialization from "../src/internal/serialization.ts"
import * as Utility from "../src/internal/webkitUtility.ts"
import * as Reason from "../src/Reason.ts"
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

describe("evaluateIn unsent realm retry", () => {
  const layer = (
    realm: Adapter.AdapterConnection["realm"],
    evaluate: Adapter.AdapterConnection["evaluate"]
  ) =>
    BrowserImpl.layer((sink) =>
      Fake.connect([], {
        info: new Browser.Info(Fake.info),
        capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
      })(sink).pipe(Effect.map((fake): Adapter.AdapterConnection => ({
        ...fake,
        realm,
        evaluate
      })))
    )

  const realmGone = (id: Target.RealmId, unsent: boolean) => {
    const error = new Adapter.AdapterError({
      reason: { _tag: "Gone", target: { _tag: "Realm", id }, reason: new Target.RealmDestroyed({}) }
    })
    return unsent ? Adapter.unsent(error) : error
  }

  it.effect(
    "retries handle-free Page and Frame evaluations on unsent Gone(Realm), binds handles to the new realm, and acknowledges dispatch",
    () =>
      Effect.gen(function*() {
        let realmIndex = 0
        const evaluated: Array<Target.RealmId> = []
        const realms = ["R1", "R2", "R3", "R4", "R5", "R6", "R7", "R8", "R9", "R10"] as Array<Target.RealmId>
        const unsentRealms = new Set<Target.RealmId>(["R1", "R3", "R5", "R7", "R9"] as Array<Target.RealmId>)
        yield* Effect.scoped(Effect.gen(function*() {
          const page = yield* Browser.newPage()
          const frame = yield* page.frameById(page.id)

          const outer = yield* Operation.record
          const pageValue = yield* page.evaluate(() => 42)
          assert.strictEqual(pageValue, 42)
          assert.deepStrictEqual(outer.diagnostics().dispatch, { _tag: "Acknowledged", result: "ok" })

          assert.strictEqual(yield* page.evaluateInMainWorld(() => 42), 42)

          const handle = yield* page.evaluateHandleInMainWorld(() => ({ ok: true }))
          const fromHandle = yield* handle.evaluate(() => 42)
          assert.strictEqual(fromHandle, 42)

          assert.strictEqual(yield* frame.evaluate(() => 42), 42)
          const frameHandle = yield* frame.evaluateHandle(() => ({ ok: true }))
          assert.strictEqual(yield* frameHandle.evaluate(() => 42), 42)
        })).pipe(
          Operation.named("outer"),
          Effect.provide(layer(
            () => Effect.succeed(realms[realmIndex++]!),
            (realm, call) =>
              Effect.suspend(() => {
                evaluated.push(realm)
                if (unsentRealms.has(realm)) return Effect.fail(realmGone(realm, true))
                return Effect.succeed(
                  call.result === "handle"
                    ? { _tag: "Value", value: { type: "object", handle: `H-${realm}` as Adapter.HandleId } }
                    : { _tag: "Value", value: { type: "number", value: 42 } }
                )
              })
          ))
        )
        assert.deepStrictEqual(evaluated, [
          "R1",
          "R2",
          "R3",
          "R4",
          "R5",
          "R6",
          "R6", // handle.evaluate bound to new realm R6
          "R7",
          "R8",
          "R9",
          "R10",
          "R10" // frameHandle.evaluate bound to new realm R10
        ])
      })
  )

  it.effect("preserves the serialized arguments when retrying an unsent evaluation", () =>
    Effect.gen(function*() {
      const first = "R1" as Target.RealmId
      const recovered = "R2" as Target.RealmId
      const attempts: Array<ReadonlyArray<Adapter.LocalValue>> = []
      let reads = 0
      const argument = {
        get sequence() {
          return ++reads
        }
      }
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        yield* page.evaluate((value) => value.sequence, argument)
      })).pipe(
        Effect.provide(layer(
          () => Effect.succeed(attempts.length === 0 ? first : recovered),
          (realm, call) => {
            attempts.push(call.arguments)
            return realm === first
              ? Effect.fail(realmGone(realm, true))
              : Effect.succeed({ _tag: "Value", value: { type: "number", value: 1 } })
          }
        ))
      )
      assert.lengthOf(attempts, 2)
      assert.deepStrictEqual(attempts[1], attempts[0])
      assert.strictEqual(reads, 1)
    }))

  it.effect("does not retry when args contain a direct, nested, or primitive JSHandle (failing with TargetGone)", () =>
    Effect.gen(function*() {
      const r1 = "R1" as Target.RealmId
      const r2 = "R2" as Target.RealmId
      let nextRealm = r1
      const calls: Array<Target.RealmId> = []
      let failR1 = false
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const objectHandle = yield* page.evaluateHandle(() => ({ a: 1 }))
        const primitiveHandle = yield* page.evaluateHandle(() => 7)
        failR1 = true
        nextRealm = r2
        for (
          const arg of [
            objectHandle,
            { nested: objectHandle },
            [objectHandle],
            primitiveHandle,
            { nested: primitiveHandle }
          ]
        ) {
          calls.length = 0
          nextRealm = r1
          const error = yield* page.evaluate((value) => value, arg).pipe(Effect.flip)
          assert.strictEqual(error._tag, "TargetGone", "must fail with TargetGone, never NotSerializable")
          assert.deepStrictEqual(calls, [r1], "handle-bearing calls must never retry on another realm")
        }
      })).pipe(
        Effect.provide(layer(
          () => {
            const current = nextRealm
            if (failR1) nextRealm = r2
            return Effect.succeed(current)
          },
          (realm, call) =>
            Effect.suspend(() => {
              calls.push(realm)
              if (failR1) return Effect.fail(realmGone(realm, true))
              return Effect.succeed(
                call.functionDeclaration.includes("7")
                  ? { _tag: "Value", value: { type: "number", value: 7 } }
                  : { _tag: "Value", value: { type: "object", handle: "H1" as Adapter.HandleId } }
              )
            })
        ))
      )
    }))

  it.effect("does not retry on non-unsent Gone(Realm) and does not busy-loop when the same RealmId repeats", () =>
    Effect.gen(function*() {
      const r1 = "R1" as Target.RealmId
      const r2 = "R2" as Target.RealmId

      // (a) Non-unsent Gone(Realm) fails immediately without retrying
      let realmCallsA = 0
      const evalCallsA: Array<Target.RealmId> = []
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const error = yield* page.evaluate(() => 1).pipe(Effect.flip)
        assert.strictEqual(error._tag, "TargetGone")
        assert.deepStrictEqual(error.diagnostics.dispatch, { _tag: "MayHaveBeenSent" })
      })).pipe(
        Effect.provide(layer(
          () => Effect.succeed(++realmCallsA === 1 ? r1 : r2),
          (realm) =>
            Effect.suspend(() => {
              evalCallsA.push(realm)
              return Effect.fail(realmGone(realm, false))
            })
        ))
      )
      assert.deepStrictEqual(evalCallsA, [r1])
      assert.strictEqual(realmCallsA, 1)

      // (b) Same RealmId returned again on unsent retry terminates without busy-looping
      let realmCallsB = 0
      const evalCallsB: Array<Target.RealmId> = []
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const error = yield* page.evaluate(() => 1).pipe(Effect.flip)
        assert.strictEqual(error._tag, "TargetGone")
        assert.deepStrictEqual(error.diagnostics.dispatch, { _tag: "NotSent" })
      })).pipe(
        Effect.provide(layer(
          () => {
            realmCallsB++
            return Effect.succeed(r1)
          },
          (realm) =>
            Effect.suspend(() => {
              evalCallsB.push(realm)
              return Effect.fail(realmGone(realm, true))
            })
        ))
      )
      assert.deepStrictEqual(evalCallsB, [r1])
      assert.strictEqual(realmCallsB, 2)
    }))
})

describe("Evaluation argument reconstruction", () => {
  for (const builtin of ["Uint8Array", "Blob", "Date"] as const) {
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

  it("reads Date once when installing the WebKit helper on an attached page", () => {
    const reads = runInNewContext(`(() => {
      const original = Date
      let reads = 0
      Object.defineProperty(globalThis, "Date", {
        get() {
          reads++
          return original
        }
      })
      const helper = ${Utility.source}
      const date = { type: "date", value: "2030-01-02T03:04:05.000Z" }
      helper.run((value) => value, ["v"], [date], "value", false)
      return reads
    })()`)
    assert.strictEqual(reads, 1)
  })

  for (const builtin of ["Date", "BigInt", "ArrayBuffer", "Map"] as const) {
    it(`keeps the other constructors when reading ${builtin} throws`, () => {
      const kept = runInNewContext(`
        Object.defineProperty(globalThis, ${JSON.stringify(builtin)}, {
          get() { throw new Error("no") }
        });
        ${Engine.keepConstructors}
        const kept = globalThis[Symbol.for("@usestrider/browser/constructors")]
        ;[${JSON.stringify(builtin)} in kept, typeof kept.Set, typeof kept.Promise]
      `)
      assert.deepStrictEqual([...kept], [false, "function", "function"])
    })
  }

  it("passes dates to a page that subclasses Date before the WebKit helper is installed", () => {
    const instance = runInNewContext(`(() => {
      ${Engine.keepConstructors}
      globalThis.Date = class extends Date {}
      const helper = ${Utility.source}
      const date = { type: "date", value: "2030-01-02T03:04:05.000Z" }
      return helper.run((value) => value instanceof Date, ["v"], [date], "handle", false)
    })()`)
    assert.isTrue(instance)
  })

  it("names Date when the helper cannot serialize a date from another window without it", () => {
    const helper = runInNewContext(Utility.source, { Date: undefined })
    assert.strictEqual(helper.run(() => 42, [], [], "handle", false), 42)
    assert.throws(() => helper.run(() => new Date(1234), [], [], "value", false), /Date/)
  })

  for (
    const { name, argument } of [
      { name: "Date", argument: { type: "date", value: "2030-01-02T03:04:05.000Z" } },
      { name: "BigInt", argument: { type: "bigint", value: "42" } }
    ]
  ) {
    it(`names ${name} when the helper cannot decode an argument without it`, () => {
      const helper = runInNewContext(Utility.source, { [name]: undefined })
      assert.throws(
        () => helper.run((value: unknown) => value, ["v"], [argument], "value", false),
        new RegExp(`The page has no ${name}`)
      )
    })
  }

  it("passes dates to a page whose Date can't be read as the WebKit helper is installed", () => {
    const year = runInNewContext(`(() => {
      ${Engine.keepConstructors}
      Object.defineProperty(globalThis, "Date", { get() { throw new Error("no") } })
      const helper = ${Utility.source}
      const date = { type: "date", value: "2030-01-02T03:04:05.000Z" }
      return helper.run((value) => value.getUTCFullYear(), ["v"], [date], "handle", false)
    })()`)
    assert.strictEqual(year, 2030)
  })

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
      ref: 2,
      value: [
        ["shared", { type: "object", ref: 1, value: [] }],
        ["again", { type: "object", ref: 1 }],
        ["self", { type: "object", ref: 2 }]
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

  describe("on a page that replaced built-ins before the serializer took them", () => {
    const serialized = (setup: string, value: string) =>
      JSON.parse(runInNewContext(`(() => {
        ${setup}
        const serialize = (${Serializer.source})((name) => globalThis[name])
        return JSON.stringify(serialize(${value}, [], [], 0))
      })()`)) as unknown
    const two = { type: "number", value: 2 }

    // Each puts something in the way of the lookup of an object met again, which every object goes through
    const bound = (name: string) => `function ${name}() { throw new Error("called the page's ${name}") }.bind(null)`
    const throwing = (name: string, trap: string) =>
      `new Proxy(${name}, { ${trap}() { throw new Error("called the page's ${name}") } })`
    for (
      const [page, setup] of [
        ["wraps the Map constructor in a proxy", `globalThis.Map = ${throwing("Map", "construct")}`],
        ["replaces Map.get with another native method", "Map.prototype.get = Map.prototype.has"],
        ["replaces Map.get with WeakMap's", "Map.prototype.get = WeakMap.prototype.get"],
        ["wraps Map.prototype.get in a proxy", `Map.prototype.get = ${throwing("Map.prototype.get", "apply")}`],
        ["wraps Map.prototype.set in a proxy", `Map.prototype.set = ${throwing("Map.prototype.set", "apply")}`],
        ["replaces Map.get with a bound function", `Map.prototype.get = ${bound("get")}`],
        [
          "replaces Map.get with a bound function whose source names it, as WebKit writes one",
          `const replaced = ${bound("get")}
          const toString = Function.prototype.toString
          Function.prototype.toString = function() {
            return this === replaced ? "function get() { [native code] }" : toString.call(this)
          }
          Map.prototype.get = replaced`
        ]
      ] as const
    ) {
      it(`serializes arrays, and one met again, when the page ${page}`, () => {
        assert.deepStrictEqual(serialized(setup, "[2]"), { type: "array", value: [two] })
        assert.deepStrictEqual(serialized(setup, "(() => { const a = [2]; return [a, a] })()"), {
          type: "array",
          value: [{ type: "array", ref: 1, value: [two] }, { type: "array", ref: 1 }]
        })
      })
    }

    for (
      const [page, setup] of [
        ["a page", ""],
        ["a page that replaced Map's methods", "Map.prototype.get = Map.prototype.set = () => { throw 1 }"],
        ["a page that replaced Map", "globalThis.Map = class {}"]
      ] as const
    ) {
      it(`sends an object's contents once, and refers to it at its other places, on ${page}`, () => {
        const shared = `(() => {
          const o = { list: [] }
          o.self = o
          return [o, o, o.list]
        })()`
        assert.deepStrictEqual(serialized(setup, shared), {
          type: "array",
          value: [
            {
              type: "object",
              ref: 1,
              value: [["list", { type: "array", ref: 2, value: [] }], ["self", { type: "object", ref: 1 }]]
            },
            { type: "object", ref: 1 },
            { type: "array", ref: 2 }
          ]
        })
      })
    }

    for (const name of ["Map", "Set"]) {
      it(`serializes where the page has its own ${name} class`, () => {
        assert.deepStrictEqual(serialized(`globalThis.${name} = class {}`, "2"), two)
      })

      it(`refuses one of the browser's where the page has its own ${name} class`, () => {
        const literal = name === "Map" ? "new OwnMap()" : "new OwnSet()"
        assert.deepStrictEqual(
          serialized(`const Own${name} = ${name}; globalThis.${name} = class {}`, literal),
          { type: "proxy" }
        )
      })
    }

    it("doesn't take an object of the page's own Set class for a Set", () => {
      assert.deepStrictEqual(
        serialized("globalThis.Set = class Set { get size() { return 0 } add() {} }", "new Set()"),
        { type: "object", value: [] }
      )
    })

    it("doesn't run a function the page wrapped Set.prototype.values in", () => {
      assert.deepStrictEqual(
        serialized("Set.prototype.values = function() { return [9][Symbol.iterator]() }", "new Set([1])"),
        { type: "set", value: [{ type: "number", value: 1 }] }
      )
    })

    it("keeps a subclass in Set's place", () => {
      assert.deepStrictEqual(
        serialized("globalThis.Set = class extends Set {}", "new Set([1])"),
        { type: "set", value: [{ type: "number", value: 1 }] }
      )
    })

    it("tells an error where the page has its own Error class", () => {
      assert.deepStrictEqual(serialized("globalThis.Error = class {}", "new TypeError()"), { type: "error" })
    })

    for (const name of ["WeakMap", "WeakSet", "ArrayBuffer"]) {
      it(`refuses one of the browser's where the page has its own ${name} class`, () => {
        assert.deepStrictEqual(
          serialized(
            `const Own = ${name}; globalThis.${name} = class {}`,
            name === "ArrayBuffer" ? "new Own(1)" : "new Own()"
          ),
          { type: "proxy" }
        )
      })
    }

    it("reads a date where the page's Date shares the browser's prototype", () => {
      const setup = `const Real = Date
        globalThis.Date = function Date() {}
        Date.prototype = Real.prototype
        Real.prototype.toISOString = () => "no"
        globalThis.RealDate = Real`
      assert.deepStrictEqual(serialized(setup, "new RealDate(5)"), { type: "date", value: 5 })
    })

    it("reads a date by valueOf where the page replaced getTime", () => {
      assert.deepStrictEqual(serialized("Date.prototype.getTime = () => 9", "new Date(5)"), { type: "date", value: 5 })
    })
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

  it("serializes a browser's object, or an instance of a class extending one, as a platform object", () => {
    // A bound function reads as native code, as a browser's constructor does; the context's own Intl.Collator is one
    // of the language's built-ins
    const kinds = runInNewContext(`(() => {
      const helper = ${Utility.source}
      const Widget = (function() {}).bind()
      Widget.prototype = { constructor: Widget }
      const widget = Object.create(Widget.prototype)
      class Gadget {}
      Object.setPrototypeOf(Gadget.prototype, Widget.prototype)
      class Plain {}
      class Collator extends Intl.Collator {}
      const kind = (value) => JSON.parse(helper.run(() => value, [], [], "value", false)).value
      return [widget, new Gadget(), new Intl.Collator(), new Collator(), new Plain(), { a: 1 }, Object.create(null)].map(kind)
    })()`)
    assert.deepStrictEqual(JSON.parse(JSON.stringify(kinds)), [
      { type: "platformobject" },
      { type: "platformobject" },
      { type: "object", value: [] },
      { type: "object", value: [] },
      { type: "object", value: [] },
      { type: "object", value: [["a", { type: "number", value: 1 }]] },
      { type: "object", value: [] }
    ])
  })

  it("keeps a map from another window when a polyfill replaced its constructor and its subclass sets a tag", () => {
    const helper = runInNewContext(Utility.source)
    const map = runInNewContext(`(() => {
      Map.prototype.constructor = function Polyfill() {}
      class Named extends Map {
        get [Symbol.toStringTag]() { return "Named" }
      }
      return new Named([["key", 1]])
    })()`)
    const result = JSON.parse(helper.run(() => map, [], [], "value", false))
    assert.deepStrictEqual(result.value, { type: "map", value: [["key", { type: "number", value: 1 }]] })
  })

  it("copies fields without invoking an object's tag getter", () => {
    const helper = runInNewContext(Utility.source)
    const value = {
      count: 0,
      get [Symbol.toStringTag]() {
        this.count++
        return "Object"
      }
    }
    const result = JSON.parse(helper.run(() => value, [], [], "value", false))
    assert.deepStrictEqual(result.value, { type: "object", value: [["count", { type: "number", value: 0 }]] })
    assert.strictEqual(value.count, 0)
  })

  it("keeps a RegExp's flags when a subclass overrides global", () => {
    const helper = runInNewContext(Utility.source)
    class Pattern extends RegExp {
      override get global() {
        return false
      }
    }
    const result = JSON.parse(helper.run(() => new Pattern("x", "g"), [], [], "value", false))
    assert.deepStrictEqual(result.value, { type: "regexp", value: { pattern: "x", flags: "g" } })
  })

  it("counts every constructor of the language's, Intl's and WebAssembly's as one crossing by its own properties, but Map, Set, Date, and RegExp", () => {
    const refused = runInNewContext(`(() => {
      const helper = ${Utility.source}
      const found = []
      for (const space of [globalThis, Intl, WebAssembly]) {
        for (const name of Object.getOwnPropertyNames(space)) {
          const constructor = Object.getOwnPropertyDescriptor(space, name).value
          if (typeof constructor !== "function" || !constructor.prototype) continue
          // A promise crosses as one, and errors and typed arrays are told before their constructor's name is
          if (constructor === Promise || /(Error|Array)$/.test(name) && name !== "Array") continue
          const value = Object.create(constructor.prototype)
          const kind = JSON.parse(helper.run(() => value, [], [], "value", false)).value.type
          if (kind !== "object") found.push(name + ": " + kind)
        }
      }
      return found
    })()`)
    assert.deepStrictEqual(Array.from(refused).sort(), ["Date: proxy", "Map: proxy", "RegExp: proxy", "Set: proxy"])
  })

  it("runs a check that throws only on a value that inherits a member of its kind", () => {
    const counts = runInNewContext(`(() => {
      let checks = 0
      const counted = (object, name, key) => {
        const descriptor = Object.getOwnPropertyDescriptor(object, name)
        const original = descriptor[key]
        // The serializer uses only the browser's own, and a proxy's source reads as one
        descriptor[key] = new Proxy(original, {
          apply(target, self, args) {
            checks++
            return Reflect.apply(target, self, args)
          }
        })
        Object.defineProperty(object, name, descriptor)
      }
      // The context has no nodes, so one constructor stands in for theirs
      globalThis.Node = class { get nodeType() { throw new TypeError("not a node") } }
      counted(Node.prototype, "nodeType", "get")
      counted(Map.prototype, "size", "get")
      counted(Set.prototype, "size", "get")
      counted(Date.prototype, "getTime", "value")
      counted(RegExp.prototype, "source", "get")
      counted(WeakMap.prototype, "has", "value")
      counted(WeakSet.prototype, "has", "value")
      counted(ArrayBuffer.prototype, "byteLength", "get")
      const helper = ${Utility.source}
      const run = (value) => {
        checks = 0
        helper.run(() => value, [], [], "value", false)
        return checks
      }
      class Plain {}
      class Named extends Map {
        get [Symbol.toStringTag]() { return "Named" }
      }
      const values = [{ a: 1 }, { size: 1 }, new Plain(), Object.create(null), new Map(), new Named(), new Set()]
      return values.map(run)
    })()`)
    assert.deepStrictEqual(Array.from(counts), [0, 0, 0, 0, 1, 1, 1])
  })

  it("puts the handles passed after the arguments in place in a value, at any depth", () => {
    const make = new Function(`return (${Argument.make})`)()
    const [first, second] = [{}, {}]
    const value = make(
      {
        type: "object",
        value: [
          ["foo", { type: "handle", index: 0 }],
          ["list", { type: "array", value: [{ type: "handle", index: 1 }] }],
          ["set", { type: "set", value: [{ type: "handle", index: 0 }] }]
        ]
      },
      first,
      second
    )
    assert.strictEqual(value.foo, first)
    assert.strictEqual(value.list[0], second)
    assert.isTrue(value.set.has(first))
  })

  it("copies own __proto__ keys as data without changing the object prototype", () => {
    const make = new Function(`return (${Argument.make})`)()
    const value = make({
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

  it("refuses an invalid date at its own path", () => {
    const error = failure([1, { when: new Date(NaN) }])
    assert(error._tag === "Reason" && error.reason._tag === "NotSerializable")
    assert.strictEqual(error.reason.path, "args[1].when")
    assert.include(error.reason.hint, "invalid Date")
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

  it("takes the name and message the adapter read from an Error, over the browser's text", () => {
    const read = Evaluation.exception({
      _tag: "Exception",
      text: "Uncaught TypeError",
      exception: { type: "error" },
      stack: Option.none(),
      error: { name: "TypeError", message: "" }
    })
    assert.deepStrictEqual([read.name, read.message], ["TypeError", ""])
  })

  it("reads a bare word of an object the adapter doesn't call an Error as the message", () => {
    const read = thrown("TypeError", { type: "object" })
    assert.deepStrictEqual([read.name, read.message], ["Error", "TypeError"])
  })

  it("prints an Error with no message as its name and the hint", () => {
    const reason = new Reason.EvaluationThrown({
      exception: { name: "TypeError", message: "", stack: Option.none() },
      hint: "The function threw"
    })
    assert.strictEqual(reason.message, "TypeError (The function threw)")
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
