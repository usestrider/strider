import { assert, it } from "@effect/vitest"
import { Browser, NetworkConnection, NetworkRequest, Target, Url } from "@usestrider/browser"
import * as DateTime from "effect/DateTime"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Headers from "effect/http/Headers"
import * as Option from "effect/Option"
import * as Events from "../src/internal/events.ts"
import * as Handles from "../src/internal/handles.ts"
import * as Har from "../src/internal/har.ts"
import type * as Model from "../src/internal/model.ts"
import { harness } from "./utils/WebSocketHostHarness.ts"

it.effect("matches same-URL script connections to handshakes from their own pages", () =>
  harness(() =>
    Effect.gen(function*() {
      const context = yield* Browser.newContext()
      const found = Handles.target(context)
      const target = found.behind.entry as Model.ContextEntry
      const { recorder } = yield* Har.start(found.behind.runtime, target, {
        content: "omit",
        requestBodies: false,
        matches: () => true,
        webSocketFrames: "script",
        inFlightAtStop: "markIncomplete"
      }, yield* Effect.scope)
      const connections: Array<Model.ConnectionEntry> = []
      for (const id of ["one", "two"]) {
        const connection: Model.ConnectionEntry = {
          id: NetworkConnection.Id.make(id),
          kind: "webSocket",
          url: Url.Url.make("ws://example.com/socket"),
          observedBy: "script",
          openedAt: DateTime.nowUnsafe(),
          page: { id: Target.NavigableId.make(id) } as Model.PageEntry,
          frames: Events.make({ _tag: "Page", id: Target.NavigableId.make("page") }, () => 100),
          closed: yield* Deferred.make<Target.CloseReason>()
        }
        connections.push(connection)
        Events.publish(target.events.connection, connection)
      }
      yield* Effect.yieldNow
      for (const id of ["two", "one"]) {
        Events.publish(
          target.events.request,
          new NetworkRequest.NetworkRequest({
            hop: NetworkRequest.HopId.make(id),
            method: "GET",
            url: Url.Url.make("http://example.com/socket"),
            resourceType: "webSocket",
            headerFields: [],
            headers: Headers.empty,
            cause: Option.none(),
            initiator: { _tag: "Document", navigable: Target.NavigableId.make(id), navigation: Option.none() },
            at: 0 as NetworkRequest.NetworkRequest["at"]
          })
        )
        yield* Effect.yieldNow
      }
      for (const connection of connections) {
        Events.publish(
          connection.frames,
          new NetworkConnection.Frame({
            direction: "sent",
            payload: { _tag: "Text", text: String(connection.id) },
            at: 0 as NetworkConnection.Frame["at"]
          })
        )
      }
      yield* Effect.yieldNow
      assert.deepStrictEqual(
        recorder.entries.map((entry) => ({
          hop: String(entry.request.hop),
          frames: entry.frames.map((frame) => frame.payload)
        })),
        [
          { hop: "two", frames: [{ _tag: "Text", text: "two" }] },
          { hop: "one", frames: [{ _tag: "Text", text: "one" }] }
        ]
      )
    })
  ))

it.effect("keeps a large frame backlog when its handshake is reported later", () =>
  harness(() =>
    Effect.gen(function*() {
      const context = yield* Browser.newContext()
      const found = Handles.target(context)
      const target = found.behind.entry as Model.ContextEntry
      const { recorder } = yield* Har.start(found.behind.runtime, target, {
        content: "omit",
        requestBodies: false,
        matches: () => true,
        webSocketFrames: "script",
        inFlightAtStop: "markIncomplete"
      }, yield* Effect.scope)
      const page = Target.NavigableId.make("page")
      const connection: Model.ConnectionEntry = {
        id: NetworkConnection.Id.make("socket"),
        kind: "webSocket",
        url: Url.Url.make("ws://example.com/socket"),
        observedBy: "script",
        openedAt: DateTime.nowUnsafe(),
        page: { id: page } as Model.PageEntry,
        frames: Events.make({ _tag: "Page", id: page }, () => 0),
        closed: yield* Deferred.make<Target.CloseReason>()
      }
      Events.publish(target.events.connection, connection)
      yield* Effect.yieldNow
      // Script frames and the browser's handshake arrive through separate sources.
      const length = 150_000
      for (let index = 0; index < length; index++) {
        Events.publish(
          connection.frames,
          new NetworkConnection.Frame({
            direction: "sent",
            payload: { _tag: "Text", text: String(index) },
            at: 0 as NetworkConnection.Frame["at"]
          })
        )
      }
      Events.publish(
        target.events.request,
        new NetworkRequest.NetworkRequest({
          hop: NetworkRequest.HopId.make("socket"),
          method: "GET",
          url: Url.Url.make("http://example.com/socket"),
          resourceType: "webSocket",
          headers: Headers.empty,
          headerFields: [],
          cause: Option.none(),
          initiator: { _tag: "Document", navigable: page, navigation: Option.none() },
          at: 0 as NetworkRequest.NetworkRequest["at"]
        })
      )
      yield* recorder.flush
      assert.deepStrictEqual(
        recorder.entries[0]!.frames.map((frame) => frame.payload),
        Array.from({ length }, (_, index) => ({ _tag: "Text" as const, text: String(index) }))
      )
    })
  ))

for (const boundary of ["stops", "exports"] as const) {
  for (const pending of ["connection", "frames"] as const) {
    it.effect(`keeps a queued WebSocket ${pending} event when a recording ${boundary}`, () =>
      harness(() =>
        Effect.gen(function*() {
          const context = yield* Browser.newContext()
          const found = Handles.target(context)
          const target = found.behind.entry as Model.ContextEntry
          const { recorder, stop } = yield* Har.start(found.behind.runtime, target, {
            content: "omit",
            requestBodies: false,
            matches: () => true,
            webSocketFrames: "script",
            inFlightAtStop: "markIncomplete"
          }, yield* Effect.scope)
          const page = Target.NavigableId.make("page")
          const connection: Model.ConnectionEntry = {
            id: NetworkConnection.Id.make("socket"),
            kind: "webSocket",
            url: Url.Url.make("ws://example.com/socket"),
            observedBy: "script",
            openedAt: DateTime.nowUnsafe(),
            page: { id: page } as Model.PageEntry,
            frames: Events.make({ _tag: "Page", id: page }, () => 100),
            closed: yield* Deferred.make<Target.CloseReason>()
          }
          Events.publish(
            target.events.request,
            new NetworkRequest.NetworkRequest({
              hop: NetworkRequest.HopId.make("socket"),
              method: "GET",
              url: Url.Url.make("http://example.com/socket"),
              resourceType: "webSocket",
              headers: Headers.empty,
              headerFields: [],
              cause: Option.none(),
              initiator: { _tag: "Document", navigable: page, navigation: Option.none() },
              at: 0 as NetworkRequest.NetworkRequest["at"]
            })
          )
          yield* recorder.flush
          Events.publish(target.events.connection, connection)
          if (pending === "frames") {
            // Establish the subscription before publishing the frame whose delivery is under test.
            yield* Effect.yieldNow
            yield* Effect.yieldNow
            assert.isTrue(Option.isSome(recorder.entries[0]!.observedBy))
            Events.publish(
              connection.frames,
              new NetworkConnection.Frame({
                direction: "sent",
                payload: { _tag: "Text", text: "last message" },
                at: 0 as NetworkConnection.Frame["at"]
              })
            )
          }
          // No scheduling gap between publication and the recording boundary.
          yield* boundary === "stops" ? stop : recorder.flush
          assert.deepStrictEqual(recorder.entries[0]!.observedBy, Option.some("script"))
          if (pending === "frames") {
            assert.deepStrictEqual(recorder.entries[0]!.frames.map((frame) => frame.payload), [
              { _tag: "Text", text: "last message" }
            ])
          }
        })
      ))
  }
}
