import { assert, it } from "@effect/vitest"
import { NetworkRequest, Target, Url } from "@usestrider/browser"
import * as Exit from "effect/Exit"
import * as Headers from "effect/http/Headers"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Kit from "../src/internal/adapterKit.ts"

for (const wallTime of [NaN, Infinity, -Infinity, 8.64e15 + 1, -8.64e15 - 1]) {
  it(`refuses a request whose wall time no Date can hold (${wallTime})`, () => {
    const fields = {
      hop: NetworkRequest.HopId.make("request.0"),
      method: "GET" as const,
      url: Url.Url.make("https://example.test/"),
      headers: Headers.empty,
      headerFields: [],
      resourceType: "document" as const,
      cause: Option.none(),
      initiator: {
        _tag: "Document" as const,
        navigable: Target.NavigableId.make("page"),
        navigation: Option.none()
      },
      at: 0 as NetworkRequest.NetworkRequest["at"]
    }
    assert.throws(() => new NetworkRequest.NetworkRequest({ ...fields, wallTime }))
    const encoded = Schema.encodeSync(NetworkRequest.NetworkRequest)(
      new NetworkRequest.NetworkRequest({ ...fields, wallTime: 0 })
    )
    assert.isTrue(
      Exit.isFailure(
        Schema.decodeUnknownExit(NetworkRequest.NetworkRequest)({ ...encoded, wallTime })
      )
    )
  })
}

it("takes the host's wall clock where the browser's time is no Date's", () => {
  const before = Date.now()
  for (const millis of [NaN, Infinity, 8.64e15 + 1]) {
    const taken = Kit.wallTime(millis)
    assert.isAtLeast(taken, before)
    assert.isAtMost(taken, Date.now())
  }
  assert.strictEqual(Kit.wallTime(1_000_500), 1_000_500)
  assert.strictEqual(Kit.wallTime(-8.64e15), -8.64e15)
})
