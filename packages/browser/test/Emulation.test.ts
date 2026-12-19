import { assert, it } from "@effect/vitest"
import type { Emulation, Target, UserContext } from "@usestrider/browser"
import * as Option from "effect/Option"
import type * as Adapter from "../src/internal/adapter.ts"
import * as Declarations from "../src/internal/declarations.ts"
import { fields } from "../src/internal/emulation.ts"

it("declares native extra request headers", () => {
  assert.deepStrictEqual(fields({ extraHTTPHeaders: { "X-Strider": "test" } }), [{
    capability: "emulation.extraHTTPHeaders",
    override: { _tag: "ExtraHeaders", headers: { "x-strider": "test" } }
  }])
})

it("rejects malformed header names and values", () => {
  for (const headers of [{ "bad name": "value" }, { "x-test": "a\r\nb" }, { "x-test": "\u0100" }, { "x-test": 1 }]) {
    const result = fields({ extraHTTPHeaders: headers as Record<string, string> })
    assert.strictEqual("_tag" in result ? result._tag : "valid", "InvalidInput")
  }
})

it("does not declare headers when omitted", () => {
  assert.deepStrictEqual(fields({}), [])
})

it("merges headers between scopes but replaces each scope's map", () => {
  const registry = Declarations.make()
  const context = "context" as UserContext.Id
  const page = "page" as Target.NavigableId
  const add = (scope: Adapter.DeclarationScope, headers: Record<string, string>, id: string) =>
    registry.add(scope, { _tag: "Override", override: { _tag: "ExtraHeaders", headers } }, id as Adapter.RegistrationId)
  add({ _tag: "UserContext", context }, { "x-context": "context", "x-shared": "context" }, "context")
  add({ _tag: "Page", page }, { "x-old": "old", "x-shared": "old" }, "old")
  add({ _tag: "Page", page }, { "x-shared": "page" }, "page")
  const read = () => registry.overrides({ context, page }).get("ExtraHeaders")
  assert.deepStrictEqual(read(), { _tag: "ExtraHeaders", headers: { "x-context": "context", "x-shared": "page" } })
  registry.remove("page" as Adapter.RegistrationId)
  assert.deepStrictEqual(read(), {
    _tag: "ExtraHeaders",
    headers: { "x-context": "context", "x-shared": "old", "x-old": "old" }
  })
  add({ _tag: "Page", page }, {}, "empty")
  assert.deepStrictEqual(read(), { _tag: "ExtraHeaders", headers: { "x-context": "context", "x-shared": "context" } })
})

it("accepts boundary geolocation coordinates and unavailable", () => {
  assert.deepStrictEqual(fields({ geolocation: "unavailable" }), [{
    capability: "emulation.geolocation.unavailable",
    override: { _tag: "Geolocation", position: Option.none() }
  }])
  for (
    const [geolocation, expected] of [
      [{ latitude: -90, longitude: -180, accuracy: 0 }, { latitude: -90, longitude: -180, accuracy: 0 }],
      [{ latitude: 90, longitude: 180, accuracy: 0 }, { latitude: 90, longitude: 180, accuracy: 0 }],
      [{ latitude: -90, longitude: 180 }, { latitude: -90, longitude: 180, accuracy: 0 }],
      [{ latitude: 90, longitude: -180, accuracy: 12.5 }, { latitude: 90, longitude: -180, accuracy: 12.5 }]
    ] as const
  ) {
    assert.deepStrictEqual(fields({ geolocation }), [{
      capability: "emulation.geolocation",
      override: { _tag: "Geolocation", position: Option.some(expected) }
    }])
  }
})

it("rejects invalid geolocation values and names the offending field", () => {
  const invalidCases: ReadonlyArray<readonly [unknown, string]> = [
    [{ latitude: -90.001, longitude: 0 }, "geolocation.latitude"],
    [{ latitude: 95, longitude: 10 }, "geolocation.latitude"],
    [{ latitude: Number.NaN, longitude: 0 }, "geolocation.latitude"],
    [{ latitude: Number.POSITIVE_INFINITY, longitude: 0 }, "geolocation.latitude"],
    [{ latitude: Number.NEGATIVE_INFINITY, longitude: 0 }, "geolocation.latitude"],
    [{ latitude: 10, longitude: 200 }, "geolocation.longitude"],
    [{ latitude: 0, longitude: -180.001 }, "geolocation.longitude"],
    [{ latitude: 0, longitude: Number.NaN }, "geolocation.longitude"],
    [{ latitude: 0, longitude: Number.POSITIVE_INFINITY }, "geolocation.longitude"],
    [{ latitude: 0, longitude: Number.NEGATIVE_INFINITY }, "geolocation.longitude"],
    [{ latitude: 10, longitude: 10, accuracy: -1 }, "geolocation.accuracy"],
    [{ latitude: 10, longitude: 10, accuracy: Number.NaN }, "geolocation.accuracy"],
    [{ latitude: 10, longitude: 10, accuracy: Number.POSITIVE_INFINITY }, "geolocation.accuracy"],
    [{ latitude: 10, longitude: 10, accuracy: Number.NEGATIVE_INFINITY }, "geolocation.accuracy"],
    [{}, "geolocation.latitude"],
    [{ latitude: "10", longitude: 10 }, "geolocation.latitude"],
    [{ latitude: 10 }, "geolocation.longitude"],
    [{ latitude: 10, longitude: null }, "geolocation.longitude"],
    [{ latitude: 10, longitude: Symbol("longitude") }, "geolocation.longitude"],
    [{ latitude: 10, longitude: 10, accuracy: null }, "geolocation.accuracy"],
    [{ latitude: 10, longitude: 10, accuracy: { __proto__: null } }, "geolocation.accuracy"],
    [null, "geolocation"],
    [[], "geolocation"],
    ["other", "geolocation"],
    [42, "geolocation"],
    [true, "geolocation"]
  ]
  for (const [geolocation, input] of invalidCases) {
    const result = fields({ geolocation: geolocation as Emulation.Emulation["geolocation"] })
    assert("_tag" in result, `expected InvalidInput for ${JSON.stringify(geolocation)}`)
    assert.strictEqual(result._tag, "InvalidInput")
    assert.strictEqual(result.input, input)
    assert.include(result.message, input)
  }
})
