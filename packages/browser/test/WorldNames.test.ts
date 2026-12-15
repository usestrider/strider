import { assert, describe, it } from "@effect/vitest"
import * as WorldNames from "../src/internal/worldNames.ts"

describe("WorldNames", () => {
  it("gives each connection's worlds names of their own and takes back only its own", () => {
    const first = WorldNames.make()
    const second = WorldNames.make()
    const sent = WorldNames.wire(first, "__strider_isolated__")
    assert.notStrictEqual(sent, "__strider_isolated__")
    assert.notStrictEqual(sent, WorldNames.wire(second, "__strider_isolated__"))
    assert.strictEqual(WorldNames.logical(first, sent), "__strider_isolated__")
    assert.isUndefined(WorldNames.logical(second, sent))
    // A Strider world without a connection's suffix is no connection's
    assert.isUndefined(WorldNames.logical(first, "__strider_utility__"))
  })

  it("keeps the name of a world Strider didn't create", () => {
    const names = WorldNames.make()
    assert.strictEqual(WorldNames.wire(names, "extension"), "extension")
    assert.strictEqual(WorldNames.logical(names, "extension"), "extension")
  })
})
