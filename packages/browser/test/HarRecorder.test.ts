import { assert, describe, it } from "@effect/vitest"
import { Browser, NetworkRequest, PageNavigation, Target, Url } from "@usestrider/browser"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Headers from "effect/http/Headers"
import * as Option from "effect/Option"
import * as Events from "../src/internal/events.ts"
import * as Handles from "../src/internal/handles.ts"
import * as Har from "../src/internal/har.ts"
import type * as Model from "../src/internal/model.ts"
import { harness } from "./utils/WebSocketHostHarness.ts"

describe("A HAR recording", () => {
  const page = Target.NavigableId.make("page")
  const start = Effect.fnUntraced(function*() {
    const context = yield* Browser.newContext()
    const found = Handles.target(context)
    const target = found.behind.entry as Model.ContextEntry
    const started = yield* Har.start(found.behind.runtime, target, {
      content: "omit",
      requestBodies: false,
      matches: () => true,
      webSocketFrames: undefined,
      inFlightAtStop: "markIncomplete"
    }, yield* Effect.scope)
    return { target, ...started }
  })
  // A document load and its request, as the browser reports them before the navigation's caller resumes
  const load = (target: Model.ContextEntry, id = "1") => {
    Events.publish(
      target.events.request,
      new NetworkRequest.NetworkRequest({
        hop: NetworkRequest.HopId.make(`Q${id}`),
        method: "GET",
        url: Url.Url.make("http://example.com/"),
        resourceType: "document",
        headers: Headers.empty,
        headerFields: [],
        cause: Option.none(),
        initiator: { _tag: "Document", navigable: page, navigation: Option.none() },
        wallTime: 0,
        at: 0 as NetworkRequest.NetworkRequest["at"]
      })
    )
    Events.publish(target.events.navigation, {
      navigation: PageNavigation.Id.make(`N${id}`),
      page,
      frame: page,
      url: Url.Url.make("http://example.com/"),
      outcome: { _tag: "Committed", document: Target.DocumentId.make(`D${id}`), response: Option.none() }
    })
  }

  it.effect("keeps what was published before it stopped, though its consumers hadn't taken it yet", () =>
    harness(() =>
      Effect.gen(function*() {
        const { target, recorder, stop } = yield* start()
        load(target)
        yield* stop
        assert.deepStrictEqual(recorder.entries.map((entry) => String(entry.request.hop)), ["Q1"])
        assert.deepStrictEqual(recorder.loads.map((load) => String(load.document)), ["D1"])
        load(target)
        yield* recorder.flush
        assert.strictEqual(recorder.entries.length, 1, "nothing published after it stopped")
        assert.strictEqual(recorder.loads.length, 1, "nothing published after it stopped")
      })
    ))

  it.effect("exports what was published before the export, though its consumers hadn't taken it yet", () =>
    harness(() =>
      Effect.gen(function*() {
        const { target, recorder } = yield* start()
        load(target)
        yield* recorder.flush
        assert.deepStrictEqual(recorder.entries.map((entry) => String(entry.request.hop)), ["Q1"])
        assert.deepStrictEqual(recorder.loads.map((load) => String(load.document)), ["D1"])
      })
    ))
  it.effect("keeps publication order when live consumers overlap an export drain", () =>
    harness(() =>
      Effect.gen(function*() {
        const { target, recorder } = yield* start()
        for (let i = 0; i < 1000; i++) load(target, String(i))
        const later = yield* Effect.forkChild(Effect.sync(() => load(target, "1000")))
        yield* recorder.flush
        yield* Fiber.join(later)
        yield* recorder.flush
        assert.deepStrictEqual(
          recorder.entries.map((entry) => String(entry.request.hop)),
          Array.from({ length: 1001 }, (_, i) => `Q${i}`)
        )
        assert.deepStrictEqual(
          recorder.loads.map((entry) => String(entry.document)),
          Array.from({ length: 1001 }, (_, i) => `D${i}`)
        )
      })
    ))
})
