import { assert, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import type * as Adapter from "../src/internal/adapter.ts"
import * as Kit from "../src/internal/adapterKit.ts"
import * as Network from "../src/internal/webkitAdapter/network.ts"
import * as Obligations from "../src/internal/webkitAdapter/obligations.ts"
import * as State from "../src/internal/webkitAdapter/state.ts"

it.effect("keeps each WebKit hop's wall time in request and pause snapshots", () =>
  Effect.gen(function*() {
    const ids = Kit.makeIds()
    const facts: Array<Adapter.Fact> = []
    const buffer = yield* Kit.makeFactBuffer((fact) => Effect.sync(() => void facts.push(fact)))
    const session = { key: "session" } as State.TargetEntry["session"]
    const page = { id: ids.navigable(), main: {} } as State.PageEntry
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

it.effect("dates WebKit WebSocket handshakes from params.walltime and falls back to the host clock when invalid", () =>
  Effect.gen(function*() {
    const ids = Kit.makeIds()
    const facts: Array<Adapter.Fact> = []
    const buffer = yield* Kit.makeFactBuffer((fact) => Effect.sync(() => void facts.push(fact)))
    const session = { key: "session" } as State.TargetEntry["session"]
    const page = { id: ids.navigable(), main: {} } as State.PageEntry
    const target = { page, session } as State.TargetEntry
    const requests = new Map<string, State.RequestEntry>()
    const state = {
      ids,
      buffer,
      requests,
      hops: new Map(),
      targets: new Map(),
      connections: new Map(),
      webSocketUrls: new Map()
    } as unknown as State.State
    const handlers = Network.register(Kit.handlers<State.Event>())
    const event = { state, page, session, target } as State.Event
    const before = Date.now()
    const cases = [
      ["valid", 1000.5],
      ["nan", Number.NaN],
      ["inf", Number.POSITIVE_INFINITY],
      ["out-of-range", 8.64e12 + 1]
    ] as const
    for (const [id, walltime] of cases) {
      handlers.apply("Network.webSocketCreated", { requestId: id, url: `ws://example.test/${id}` }, event)
      handlers.apply("Network.webSocketWillSendHandshakeRequest", {
        requestId: id,
        timestamp: 1,
        walltime,
        request: { headers: {} }
      }, event)
    }
    const after = Date.now()
    yield* buffer.flush
    const sent = facts.flatMap((fact) => fact._tag === "RequestSent" ? [fact.request] : [])
    assert.strictEqual(sent.length, cases.length)
    assert.strictEqual(sent[0]!.wallTime, 1_000_500)
    assert.strictEqual(requests.get(State.requestKey(session, cases[0][0]))?.wallTime, 1_000_500)
    for (let i = 1; i < cases.length; i++) {
      const [id] = cases[i]!
      assert.isAtLeast(sent[i]!.wallTime, before, id)
      assert.isAtMost(sent[i]!.wallTime, after, id)
      assert.strictEqual(requests.get(State.requestKey(session, id))?.wallTime, sent[i]!.wallTime, id)
    }
  }))
