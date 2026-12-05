import { assert, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import type * as Adapter from "../src/internal/adapter.ts"
import * as Kit from "../src/internal/adapterKit.ts"
import * as Network from "../src/internal/webkitAdapter/network.ts"
import * as Obligations from "../src/internal/webkitAdapter/obligations.ts"
import type * as State from "../src/internal/webkitAdapter/state.ts"

it.effect("keeps each WebKit hop's wall time in request and pause snapshots", () =>
  Effect.gen(function*() {
    const ids = Kit.makeIds()
    const facts: Array<Adapter.Fact> = []
    const buffer = yield* Kit.makeFactBuffer((fact) => Effect.sync(() => void facts.push(fact)))
    const session = { key: "session" } as State.TargetEntry["session"]
    const page = { id: ids.navigable() } as State.PageEntry
    const target = { page, session } as State.TargetEntry
    const state = {
      ids,
      buffer,
      requests: new Map(),
      hops: new Map(),
      frames: new Map(),
      workers: new Map(),
      pausedRequests: new Map(),
      obligations: new Map()
    } as unknown as State.State
    const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
    const event = { state, session, target } as State.Event
    for (const [hop, walltime] of [[0, 1000.5], [1, 1001.25]] as const) {
      const request = { url: `https://example.test/${hop}`, method: "GET", headers: {} }
      handlers.apply("Network.requestWillBeSent", {
        requestId: "request",
        loaderId: "loader",
        frameId: "frame",
        type: "Fetch",
        timestamp: hop,
        walltime,
        initiator: { type: "script" },
        request,
        ...(hop === 0 ? {} : {
          redirectResponse: {
            url: "https://example.test/0",
            status: 302,
            statusText: "Found",
            headers: { Location: "/1" }
          }
        })
      }, event)
      handlers.apply("Network.requestIntercepted", { requestId: "request", request }, event)
      handlers.apply("Network.responseIntercepted", {
        requestId: "request",
        response: { url: request.url, status: 200, statusText: "OK", headers: {} }
      }, event)
    }
    yield* buffer.flush
    assert.deepStrictEqual(facts.flatMap((fact) => fact._tag === "RequestSent" ? [fact.request.wallTime] : []), [
      1_000_500,
      1_001_250
    ])
    assert.deepStrictEqual(
      facts.flatMap((fact) =>
        fact._tag === "ObligationOpened" && fact.subject._tag === "PausedRequest" ? [fact.subject.request.wallTime] : []
      ),
      [1_000_500, 1_000_500, 1_001_250, 1_001_250]
    )
  }))
