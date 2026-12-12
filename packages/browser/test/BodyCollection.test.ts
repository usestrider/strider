import { assert, it } from "@effect/vitest"
import * as Option from "effect/Option"
import type * as Adapter from "../src/internal/adapter.ts"
import * as Declarations from "../src/internal/declarations.ts"
import * as Target from "../src/Target.ts"
import * as UserContext from "../src/UserContext.ts"

const context = UserContext.Id.make("context")
const page = Target.NavigableId.make("page")
const id = (name: string) => name as Adapter.RegistrationId

it("names the collections in force that leave out a resource type, and keeps the limit of the others", () => {
  const registry = Declarations.make()
  registry.add({ _tag: "Page", page }, {
    _tag: "BodyCollection",
    bodies: ["response"],
    maxBytes: 10,
    skipResponses: ["script"]
  }, id("trace"))
  registry.add(
    { _tag: "UserContext", context },
    { _tag: "BodyCollection", bodies: ["response"], maxBytes: 20 },
    id("har")
  )
  registry.add({ _tag: "Page", page }, {
    _tag: "BodyCollection",
    bodies: ["request"],
    maxBytes: 30,
    skipResponses: ["script"]
  }, id("requests"))
  const placement = { page, context }
  assert.deepStrictEqual(registry.bodySkippers(placement, "script"), [id("trace")])
  assert.deepStrictEqual(registry.bodySkippers(placement, "fetch"), [])
  assert.deepStrictEqual(registry.bodySkippers({ context }, "script"), [])
  assert.deepStrictEqual(registry.bodyLimit(placement, "response"), Option.some(20))
})
