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

it.effect("keeps same-URL iframe messages with their handshake when request reports arrive in reverse order", () =>
  harness(() =>
    Effect.gen(function*() {
      const context = yield* Browser.newContext()
      const found = Handles.target(context)
      const target = found.behind.entry as Model.ContextEntry
      const page = { id: Target.NavigableId.make("page") } as Model.PageEntry
      const end = yield* Deferred.make<Model.HopEnd>()
      const runtime = found.behind.runtime
      const { recorder } = yield* Har.start(
        {
          ...runtime,
          model: {
            ...runtime.model,
            hop: () => Option.some({ page: Option.some(page), end } as Model.HopEntry)
          }
        },
        target,
        {
          content: "omit",
          requestBodies: false,
          matches: () => true,
          webSocketFrames: "script",
          inFlightAtStop: "markIncomplete"
        },
        yield* Effect.scope
      )
      const connections: Array<Model.ConnectionEntry> = []
      for (const id of ["one", "two"]) {
        const connection: Model.ConnectionEntry = {
          id: NetworkConnection.Id.make(id),
          kind: "webSocket",
          url: Url.Url.make("ws://example.com/socket"),
          observedBy: "script",
          openedAt: DateTime.nowUnsafe(),
          page,
          frame: Target.NavigableId.make(id),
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
            headers: Headers.empty,
            cause: Option.none(),
            initiator: { _tag: "Unattributed" },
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
