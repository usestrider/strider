import { assert, it } from "@effect/vitest"
import { NetworkRequest, Target, Url } from "@usestrider/browser"
import * as Deferred from "effect/Deferred"
import * as Headers from "effect/http/Headers"
import * as Option from "effect/Option"
import * as Har from "../src/internal/har.ts"

for (const wallTime of [NaN, Infinity, -Infinity, 8.64e15 + 1]) {
  it(`exports a request with an unrepresentable wall time (${wallTime}) without a date defect`, () => {
    const request = new NetworkRequest.NetworkRequest({
      hop: NetworkRequest.HopId.make("request.0"),
      method: "GET",
      url: Url.Url.make("https://example.test/"),
      headers: Headers.empty,
      resourceType: "document",
      cause: Option.none(),
      initiator: { _tag: "Document", navigable: Target.NavigableId.make("page"), navigation: Option.none() },
      wallTime,
      at: 0 as NetworkRequest.NetworkRequest["at"]
    })
    const recorded: Har.Recorded = {
      request,
      hop: Option.none(),
      end: Option.none(),
      body: Option.none(),
      requestBody: Option.none(),
      frames: [],
      observedBy: Option.none(),
      done: Deferred.makeUnsafe()
    }
    assert.doesNotThrow(() =>
      Har.logOf(
        [recorded],
        { wall: 1_700_000_000_000, monotonic: request.at },
        { detail: "full", include: new Set(), bodies: { _tag: "Omit" } },
        { name: "test", version: "1" }
      )
    )
  })
}
