import { assert, it } from "@effect/vitest"
import { Browser, NetworkConnection, NetworkRequest, NetworkResponse, Target, Url } from "@usestrider/browser"
import * as DateTime from "effect/DateTime"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Headers from "effect/http/Headers"
import * as Option from "effect/Option"
import * as SubscriptionRef from "effect/SubscriptionRef"
import * as Events from "../src/internal/events.ts"
import * as Handles from "../src/internal/handles.ts"
import * as Har from "../src/internal/har.ts"
import type * as Model from "../src/internal/model.ts"
import { harness } from "./utils/WebSocketHostHarness.ts"

it.effect("leaves a socket's frames unobserved when only its HTTP URL matches the HAR filter", () =>
  harness(() =>
    Effect.gen(function*() {
      const context = yield* Browser.newContext()
      const found = Handles.target(context)
      const target = found.behind.entry as Model.ContextEntry
      const { recorder } = yield* Har.start(found.behind.runtime, target, {
        content: "omit",
        responseBodyLimit: yield* NetworkResponse.BodyLimit,
        requestBodies: false,
        readTitles: false,
        matches: (url) => url === "http://example.com/ws-only",
        webSocketFrames: "script",
        inFlightAtStop: "markIncomplete"
      }, yield* Effect.scope)
      const wsConnection: Model.ConnectionEntry = {
        id: NetworkConnection.Id.make("ws-only"),
        kind: "webSocket",
        url: Url.Url.make("ws://example.com/ws-only"),
        observedBy: "script",
        openedAt: DateTime.nowUnsafe(),
        page: { id: Target.NavigableId.make("ws-page") } as Model.PageEntry,
        frames: Events.make({ _tag: "Page", id: Target.NavigableId.make("ws-page") }, () => 100),
        closed: yield* Deferred.make<Target.CloseReason>()
      }
      Events.publish(target.events.connection, wsConnection)
      yield* Effect.yieldNow
      Events.publish(
        target.events.request,
        new NetworkRequest.NetworkRequest({
          hop: NetworkRequest.HopId.make("ws-only"),
          method: "GET",
          url: Url.Url.make("ws://example.com/ws-only"),
          resourceType: "webSocket",
          headerFields: [],
          headers: Headers.empty,
          cause: Option.none(),
          initiator: { _tag: "Document", navigable: Target.NavigableId.make("ws-page"), navigation: Option.none() },
          wallTime: 0,
          at: 0 as NetworkRequest.NetworkRequest["at"]
        })
      )
      yield* Effect.yieldNow
      yield* recorder.flush
      assert.strictEqual(recorder.entries.length, 0)
      assert.strictEqual(wsConnection.frames.observers.size, 0)
    })
  ))

it.effect("matches script connections to HTTP-filtered handshakes from their own pages", () =>
  harness(() =>
    Effect.gen(function*() {
      const context = yield* Browser.newContext()
      const found = Handles.target(context)
      const target = found.behind.entry as Model.ContextEntry
      const { recorder } = yield* Har.start(found.behind.runtime, target, {
        content: "omit",
        responseBodyLimit: yield* NetworkResponse.BodyLimit,
        requestBodies: false,
        readTitles: false,
        matches: (url) => url === "http://example.com/socket",
        webSocketFrames: "script",
        inFlightAtStop: "markIncomplete"
      }, yield* Effect.scope)
      const { recorder: wsFiltered } = yield* Har.start(found.behind.runtime, target, {
        content: "omit",
        responseBodyLimit: yield* NetworkResponse.BodyLimit,
        requestBodies: false,
        readTitles: false,
        matches: (url) => url === "ws://example.com/ws-only",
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
            wallTime: 0,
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
      const wsConnection: Model.ConnectionEntry = {
        id: NetworkConnection.Id.make("ws-only"),
        kind: "webSocket",
        url: Url.Url.make("ws://example.com/ws-only"),
        observedBy: "script",
        openedAt: DateTime.nowUnsafe(),
        page: { id: Target.NavigableId.make("ws-page") } as Model.PageEntry,
        frames: Events.make({ _tag: "Page", id: Target.NavigableId.make("ws-page") }, () => 100),
        closed: yield* Deferred.make<Target.CloseReason>()
      }
      Events.publish(target.events.connection, wsConnection)
      yield* Effect.yieldNow
      Events.publish(
        target.events.request,
        new NetworkRequest.NetworkRequest({
          hop: NetworkRequest.HopId.make("ws-only"),
          method: "GET",
          url: Url.Url.make("ws://example.com/ws-only"),
          resourceType: "webSocket",
          headerFields: [],
          headers: Headers.empty,
          cause: Option.none(),
          initiator: { _tag: "Document", navigable: Target.NavigableId.make("ws-page"), navigation: Option.none() },
          wallTime: 0,
          at: 0 as NetworkRequest.NetworkRequest["at"]
        })
      )
      yield* Effect.yieldNow
      Events.publish(
        wsConnection.frames,
        new NetworkConnection.Frame({
          direction: "sent",
          payload: { _tag: "Text", text: "ws-only" },
          at: 0 as NetworkConnection.Frame["at"]
        })
      )
      yield* Effect.yieldNow
      assert.deepStrictEqual(
        wsFiltered.entries.map((entry) => ({
          hop: String(entry.request.hop),
          frames: entry.frames.map((frame) => frame.payload)
        })),
        [{ hop: "ws-only", frames: [{ _tag: "Text", text: "ws-only" }] }]
      )
      assert.strictEqual(recorder.entries.length, 2)
    })
  ))

it.effect("keeps same-URL iframe handshakes with no messages under script observation when handshakes name no frame", () =>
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
          responseBodyLimit: yield* NetworkResponse.BodyLimit,
          requestBodies: false,
          readTitles: false,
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
            headerFields: [],
            headers: Headers.empty,
            cause: Option.none(),
            initiator: { _tag: "Unattributed" },
            wallTime: 0,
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
          observedBy: Option.getOrUndefined(entry.observedBy),
          frames: entry.frames.map((frame) => frame.payload)
        })),
        [
          { hop: "two", observedBy: undefined, frames: [] },
          { hop: "one", observedBy: undefined, frames: [] }
        ]
      )
    })
  ))

it.effect("detaches script messages when a second same-URL handshake or connection makes the page match ambiguous", () =>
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
          responseBodyLimit: yield* NetworkResponse.BodyLimit,
          requestBodies: false,
          readTitles: false,
          matches: () => true,
          webSocketFrames: "script",
          inFlightAtStop: "markIncomplete"
        },
        yield* Effect.scope
      )
      const request = (hop: string, path: string) =>
        new NetworkRequest.NetworkRequest({
          hop: NetworkRequest.HopId.make(hop),
          method: "GET",
          url: Url.Url.make(`http://example.com/${path}`),
          resourceType: "webSocket",
          headerFields: [],
          headers: Headers.empty,
          cause: Option.none(),
          initiator: { _tag: "Unattributed" },
          wallTime: 0,
          at: 0 as NetworkRequest.NetworkRequest["at"]
        })
      const open = Effect.fnUntraced(function*(id: string, path: string) {
        const connection: Model.ConnectionEntry = {
          id: NetworkConnection.Id.make(id),
          kind: "webSocket",
          url: Url.Url.make(`ws://example.com/${path}`),
          observedBy: "script",
          openedAt: DateTime.nowUnsafe(),
          page,
          frame: Target.NavigableId.make(id),
          frames: Events.make({ _tag: "Page", id: Target.NavigableId.make("page") }, () => 100),
          closed: yield* Deferred.make<Target.CloseReason>()
        }
        Events.publish(target.events.connection, connection)
        return connection
      })
      const send = (connection: Model.ConnectionEntry, text: string) =>
        Events.publish(
          connection.frames,
          new NetworkConnection.Frame({
            direction: "sent",
            payload: { _tag: "Text", text },
            at: 0 as NetworkConnection.Frame["at"]
          })
        )

      // Handshakes first, then script connections: already ambiguous at delivery, so no frame observer is registered
      Events.publish(target.events.request, request("first-a", "handshakes-first"))
      Events.publish(target.events.request, request("first-b", "handshakes-first"))
      const firstA = yield* open("first-a", "handshakes-first")
      assert.strictEqual(firstA.frames.observers.size, 0)
      assert.strictEqual(firstA.frames.subscribers.size, 0)
      send(firstA, "before-second-connection")
      const firstB = yield* open("first-b", "handshakes-first")
      assert.strictEqual(firstB.frames.observers.size, 0)
      assert.strictEqual(firstB.frames.subscribers.size, 0)
      send(firstA, "a")
      send(firstB, "b")

      // Interleaved: one connection matches one handshake and sends a frame, then the second frame's socket arrives
      const interA = yield* open("inter-a", "interleaved")
      assert.strictEqual(interA.frames.observers.size, 1)
      Events.publish(target.events.request, request("inter-b", "interleaved"))
      send(interA, "early")
      const interB = yield* open("inter-b", "interleaved")
      assert.strictEqual(interA.frames.observers.size, 0)
      assert.strictEqual(interB.frames.observers.size, 0)
      Events.publish(target.events.request, request("inter-a", "interleaved"))
      send(interA, "late-a")
      send(interB, "late-b")

      // Missed earlier socket: a handshake arrives before the script's socket and its own handshake
      Events.publish(target.events.request, request("missed", "with-missed"))
      const seen = yield* open("seen", "with-missed")
      assert.strictEqual(seen.frames.observers.size, 1)
      send(seen, "from-seen")
      Events.publish(target.events.request, request("seen", "with-missed"))
      assert.strictEqual(seen.frames.observers.size, 0)

      assert.deepStrictEqual(
        recorder.entries.map((entry) => ({
          hop: String(entry.request.hop),
          observedBy: Option.getOrUndefined(entry.observedBy),
          frames: entry.frames.map((frame) => frame.payload)
        })),
        [
          { hop: "first-a", observedBy: undefined, frames: [] },
          { hop: "first-b", observedBy: undefined, frames: [] },
          { hop: "inter-b", observedBy: undefined, frames: [] },
          { hop: "inter-a", observedBy: undefined, frames: [] },
          { hop: "missed", observedBy: undefined, frames: [] },
          { hop: "seen", observedBy: undefined, frames: [] }
        ]
      )
      // Once attribution is impossible, later frames have no destination in the recording.
      for (const connection of [firstA, firstB, interA, interB, seen]) {
        assert.strictEqual(connection.frames.observers.size, 0, String(connection.id))
        assert.strictEqual(connection.frames.subscribers.size, 0, String(connection.id))
        send(connection, "after ambiguity")
        send(connection, "still ambiguous")
        assert.strictEqual(connection.frames.observers.size, 0, String(connection.id))
        assert.strictEqual(connection.frames.subscribers.size, 0, String(connection.id))
      }
    })
  ))

it.effect("matches same-URL iframe handshakes when the handshake names its frame or the browser names the handshake", () =>
  harness(() =>
    Effect.gen(function*() {
      const context = yield* Browser.newContext()
      const found = Handles.target(context)
      const target = found.behind.entry as Model.ContextEntry
      const page = { id: Target.NavigableId.make("page") } as Model.PageEntry
      const end = yield* Deferred.make<Model.HopEnd>()
      const runtime = {
        ...found.behind.runtime,
        model: {
          ...found.behind.runtime.model,
          hop: () => Option.some({ page: Option.some(page), end } as Model.HopEntry)
        }
      }
      const { recorder: script } = yield* Har.start(
        runtime,
        target,
        {
          content: "omit",
          responseBodyLimit: yield* NetworkResponse.BodyLimit,
          requestBodies: false,
          readTitles: false,
          matches: () => true,
          webSocketFrames: "script",
          inFlightAtStop: "markIncomplete"
        },
        yield* Effect.scope
      )
      const { recorder: browser } = yield* Har.start(
        runtime,
        target,
        {
          content: "omit",
          responseBodyLimit: yield* NetworkResponse.BodyLimit,
          requestBodies: false,
          readTitles: false,
          matches: () => true,
          webSocketFrames: "browser",
          inFlightAtStop: "markIncomplete"
        },
        yield* Effect.scope
      )
      const scriptConnections: Array<Model.ConnectionEntry> = []
      const browserConnections: Array<Model.ConnectionEntry> = []
      for (const id of ["one", "two"]) {
        const fromScript: Model.ConnectionEntry = {
          id: NetworkConnection.Id.make(`script-${id}`),
          kind: "webSocket",
          url: Url.Url.make("ws://example.com/framed"),
          observedBy: "script",
          openedAt: DateTime.nowUnsafe(),
          page,
          frame: Target.NavigableId.make(id),
          frames: Events.make({ _tag: "Page", id: page.id }, () => 100),
          closed: yield* Deferred.make<Target.CloseReason>()
        }
        scriptConnections.push(fromScript)
        Events.publish(target.events.connection, fromScript)

        const fromBrowser: Model.ConnectionEntry = {
          id: NetworkConnection.Id.make(`browser-${id}`),
          kind: "webSocket",
          url: Url.Url.make("ws://example.com/unattributed"),
          observedBy: "browser",
          openedAt: DateTime.nowUnsafe(),
          page,
          handshake: NetworkRequest.HopId.make(`browser-${id}`),
          frames: Events.make({ _tag: "Page", id: page.id }, () => 100),
          closed: yield* Deferred.make<Target.CloseReason>()
        }
        browserConnections.push(fromBrowser)
        Events.publish(target.events.connection, fromBrowser)
      }
      yield* Effect.yieldNow
      for (const id of ["two", "one"]) {
        Events.publish(
          target.events.request,
          new NetworkRequest.NetworkRequest({
            hop: NetworkRequest.HopId.make(`framed-${id}`),
            method: "GET",
            url: Url.Url.make("http://example.com/framed"),
            resourceType: "webSocket",
            headerFields: [],
            headers: Headers.empty,
            cause: Option.none(),
            initiator: { _tag: "Document", navigable: Target.NavigableId.make(id), navigation: Option.none() },
            wallTime: 0,
            at: 0 as NetworkRequest.NetworkRequest["at"]
          })
        )
        Events.publish(
          target.events.request,
          new NetworkRequest.NetworkRequest({
            hop: NetworkRequest.HopId.make(`browser-${id}`),
            method: "GET",
            url: Url.Url.make("ws://example.com/unattributed"),
            resourceType: "webSocket",
            headerFields: [],
            headers: Headers.empty,
            cause: Option.none(),
            initiator: { _tag: "Unattributed" },
            wallTime: 0,
            at: 0 as NetworkRequest.NetworkRequest["at"]
          })
        )
        yield* Effect.yieldNow
      }
      for (const connection of [...scriptConnections, ...browserConnections]) {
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
        script.entries.filter((entry) => entry.request.url.endsWith("/framed")).map((entry) => ({
          hop: String(entry.request.hop),
          observedBy: Option.getOrUndefined(entry.observedBy),
          frames: entry.frames.map((frame) => frame.payload)
        })),
        [
          { hop: "framed-two", observedBy: "script", frames: [{ _tag: "Text", text: "script-two" }] },
          { hop: "framed-one", observedBy: "script", frames: [{ _tag: "Text", text: "script-one" }] }
        ]
      )
      assert.deepStrictEqual(
        browser.entries.filter((entry) => entry.request.url.endsWith("/unattributed")).map((entry) => ({
          hop: String(entry.request.hop),
          observedBy: Option.getOrUndefined(entry.observedBy),
          frames: entry.frames.map((frame) => frame.payload)
        })),
        [
          { hop: "browser-two", observedBy: "browser", frames: [{ _tag: "Text", text: "browser-two" }] },
          { hop: "browser-one", observedBy: "browser", frames: [{ _tag: "Text", text: "browser-one" }] }
        ]
      )
    })
  ))

it.effect("attaches a large pending WebSocket frame backlog without overflowing the call stack", () =>
  harness(() =>
    Effect.gen(function*() {
      const context = yield* Browser.newContext()
      const found = Handles.target(context)
      const target = found.behind.entry as Model.ContextEntry
      const page = { id: Target.NavigableId.make("page") } as Model.PageEntry
      const end = yield* Deferred.make<Model.HopEnd>()
      const runtime = {
        ...found.behind.runtime,
        model: {
          ...found.behind.runtime.model,
          hop: () => Option.some({ page: Option.some(page), end } as Model.HopEntry)
        }
      }
      const { recorder } = yield* Har.start(
        runtime,
        target,
        {
          content: "omit",
          responseBodyLimit: yield* NetworkResponse.BodyLimit,
          requestBodies: false,
          readTitles: false,
          matches: () => true,
          webSocketFrames: "browser",
          inFlightAtStop: "markIncomplete"
        },
        yield* Effect.scope
      )
      const hop = NetworkRequest.HopId.make("backlog-hop")
      const connection: Model.ConnectionEntry = {
        id: NetworkConnection.Id.make("backlog-connection"),
        kind: "webSocket",
        url: Url.Url.make("ws://example.com/backlog"),
        observedBy: "browser",
        openedAt: DateTime.nowUnsafe(),
        page,
        handshake: hop,
        frames: Events.make({ _tag: "Page", id: page.id }, () => 0),
        closed: yield* Deferred.make<Target.CloseReason>()
      }
      Events.publish(target.events.connection, connection)
      const count = 150_000
      const first = new NetworkConnection.Frame({
        direction: "sent",
        payload: { _tag: "Text", text: "first" },
        at: 0 as NetworkConnection.Frame["at"]
      })
      const middle = new NetworkConnection.Frame({
        direction: "received",
        payload: { _tag: "Text", text: "middle" },
        at: 1 as NetworkConnection.Frame["at"]
      })
      const last = new NetworkConnection.Frame({
        direction: "sent",
        payload: { _tag: "Text", text: "last" },
        at: 2 as NetworkConnection.Frame["at"]
      })
      Events.publish(connection.frames, first)
      for (let i = 1; i < count - 1; i++) Events.publish(connection.frames, middle)
      Events.publish(connection.frames, last)
      Events.publish(
        target.events.request,
        new NetworkRequest.NetworkRequest({
          hop,
          method: "GET",
          url: Url.Url.make("ws://example.com/backlog"),
          resourceType: "webSocket",
          headerFields: [],
          headers: Headers.empty,
          cause: Option.none(),
          initiator: { _tag: "Unattributed" },
          wallTime: 0,
          at: 0 as NetworkRequest.NetworkRequest["at"]
        })
      )
      yield* recorder.flush
      yield* Effect.yieldNow
      assert.strictEqual(yield* SubscriptionRef.get(recorder.count), 1)
      assert.strictEqual(recorder.entries.length, 1)
      assert.strictEqual(recorder.entries[0]!.frames.length, count)
      assert.deepStrictEqual(recorder.entries[0]!.frames[0]!.payload, { _tag: "Text", text: "first" })
      assert.deepStrictEqual(recorder.entries[0]!.frames[count - 1]!.payload, { _tag: "Text", text: "last" })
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
        responseBodyLimit: yield* NetworkResponse.BodyLimit,
        requestBodies: false,
        readTitles: false,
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
          wallTime: 0,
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
            responseBodyLimit: yield* NetworkResponse.BodyLimit,
            requestBodies: false,
            readTitles: false,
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
              wallTime: 0,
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
