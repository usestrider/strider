/** Request body subscriptions without a browser: ownership, decoding and scoped collection. */
import { assert, describe, it } from "@effect/vitest"
import { Deadline, Diagnostics, NetworkRequest, type Page, type Target, type Url } from "@usestrider/browser"
import * as ByteSize from "effect/ByteSize"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Headers from "effect/http/Headers"
import * as Option from "effect/Option"
import * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import * as Access from "../src/internal/access.ts"
import type * as Adapter from "../src/internal/adapter.ts"
import * as Events from "../src/internal/events.ts"
import * as Handles from "../src/internal/handles.ts"
import type * as Model from "../src/internal/model.ts"
import * as Operation from "../src/internal/operation.ts"
import * as Redaction from "../src/internal/redaction.ts"
import type * as Runtime from "../src/internal/runtime.ts"

const sent = (headers: Record<string, string> = {}) =>
  new NetworkRequest.NetworkRequest({
    hop: "request.0" as NetworkRequest.HopId,
    method: "POST",
    url: "https://example.test/send" as Url.Url,
    headerFields: [],
    headers: Headers.fromInput(headers),
    resourceType: "fetch",
    cause: Option.none(),
    initiator: { _tag: "Unattributed" },
    wallTime: 0,
    at: 0 as NetworkRequest.NetworkRequest["at"]
  })

const setup = (body: unknown, grant: Option.Option<Access.Grant> = Option.none()) => {
  const channel = Events.make<NetworkRequest.NetworkRequest>({ _tag: "Browser" }, () => 10)
  const declarations: Array<Adapter.Declaration> = []
  let reads = 0
  let released = 0
  const page = {} as Page.ReadonlyPage
  const adapter = {
    declare: Effect.fnUntraced(function*(_scope: Adapter.DeclarationScope, declaration: Adapter.Declaration) {
      declarations.push(declaration)
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          released++
        })
      )
      return "registration" as Adapter.RegistrationId
    }),
    captureRequestBody: () =>
      Effect.suspend(() => {
        reads++
        return Effect.isEffect(body) ? body : Effect.succeed(body)
      })
  }
  Handles.registerPage(page, {
    grant,
    entry: {
      id: "page" as Target.NavigableId,
      events: { request: channel },
      contextEntry: { state: { getUnsafe: () => ({ settings: { baseURL: undefined } }) } }
    } as unknown as Model.PageEntry,
    runtime: { backend: "test", model: { adapter } } as unknown as Runtime.Runtime
  })
  return { page, channel, declarations, reads: () => reads, released: () => released }
}

const bytes = (text: string) => ({ _tag: "Bytes", bytes: new TextEncoder().encode(text) })

describe("Request body subscriptions", () => {
  it("exposes the target, filter and predicate arity for both subscriptions", () => {
    assert.deepStrictEqual([NetworkRequest.next.length, NetworkRequest.stream.length], [3, 3])
  })

  it.live("collects before returning, decodes before any response and owns the result after scope closure", () =>
    Effect.gen(function*() {
      const world = setup(bytes("hello"))
      const result = yield* Effect.scoped(Effect.gen(function*() {
        const wait = yield* NetworkRequest.next(world.page, { url: "**/send", body: (message) => message.text })
        assert.deepStrictEqual(world.declarations, [{
          _tag: "BodyCollection",
          bodies: ["request"],
          maxBytes: 10485760,
          decodedRequestBytes: true
        }])
        Events.publish(world.channel, sent())
        return yield* wait
      }))
      assert.deepStrictEqual(result.body, Option.some("hello"))
      assert.strictEqual(world.released(), 1)
    }))

  it.live("keeps plain subscriptions and history free of body work", () =>
    Effect.scoped(Effect.gen(function*() {
      const world = setup(bytes("unused"))
      const wait = yield* NetworkRequest.next(world.page, { url: "**/send" })
      const request = sent()
      Events.publish(world.channel, request)
      assert.strictEqual(yield* wait, request)
      assert.strictEqual((yield* NetworkRequest.history(world.page)).entries[0], request)
      assert.isEmpty(world.declarations)
      assert.strictEqual(world.reads(), 0)
    })))

  it.live("distinguishes absent from an explicit empty body without invoking the absent decoder", () =>
    Effect.scoped(Effect.gen(function*() {
      let calls = 0
      for (const [body, expected] of [[{ _tag: "Absent" }, Option.none()], [bytes(""), Option.some("")]] as const) {
        const world = setup(body)
        const wait = yield* NetworkRequest.next(world.page, {
          url: "**/send",
          body: (message) =>
            Effect.tap(message.text, () =>
              Effect.sync(() => {
                calls++
              }))
        })
        Events.publish(world.channel, sent())
        assert.deepStrictEqual((yield* wait).body, expected)
      }
      assert.strictEqual(calls, 1)
    })))

  it.live("rejects over-limit and incomplete bodies before the decoder sees them", () =>
    Effect.scoped(Effect.gen(function*() {
      for (const body of [bytes("12345"), { _tag: "Incomplete" }]) {
        const world = setup(body)
        let decoded = false
        const wait = yield* NetworkRequest.next(world.page, {
          url: "**/send",
          body: () =>
            Effect.sync(() => {
              decoded = true
            })
        }).pipe(Effect.provideService(NetworkRequest.BodyLimit, ByteSize.bytes(4)))
        Events.publish(world.channel, sent())
        const error = yield* wait.pipe(Effect.flip)
        assert.strictEqual(error._tag, "RequestError")
        if (error._tag === "RequestError") assert.strictEqual(error.reason._tag, "BodyTruncated")
        assert.isFalse(decoded)
      }
    })))

  it.live("copies binary data for every read and subscriber", () =>
    Effect.scoped(Effect.gen(function*() {
      const body = { _tag: "Bytes", bytes: new Uint8Array([0, 255, 128]) }
      const world = setup(body)
      const mutate = yield* NetworkRequest.next(world.page, {
        url: "**/send",
        body: Effect.fnUntraced(function*(message) {
          new Uint8Array(yield* message.arrayBuffer)[0] = 99
          return [...new Uint8Array(yield* message.arrayBuffer)]
        })
      })
      const read = yield* NetworkRequest.next(world.page, { url: "**/send", body: (message) => message.arrayBuffer })
      Events.publish(world.channel, sent())
      assert.deepStrictEqual((yield* mutate).body, Option.some([0, 255, 128]))
      assert.deepStrictEqual([...new Uint8Array(Option.getOrThrow((yield* read).body))], [0, 255, 128])
      assert.deepStrictEqual([...body.bytes], [0, 255, 128])
    })))

  it.live("decodes forms without losing duplicate keys and keeps malformed JSON out of hints", () =>
    Effect.scoped(Effect.gen(function*() {
      const world = setup(bytes("x=a+b&x=%2B&empty="))
      const wait = yield* NetworkRequest.next(world.page, { url: "**/send", body: (message) => message.urlParamsBody })
      Events.publish(world.channel, sent({ "content-type": "application/x-www-form-urlencoded" }))
      assert.deepStrictEqual(Option.getOrThrow((yield* wait).body).params, [["x", "a b"], ["x", "+"], ["empty", ""]])
      const invalid = setup(bytes("secret-payload"))
      const json = yield* NetworkRequest.next(invalid.page, { url: "**/send", body: (message) => message.json })
      Events.publish(invalid.channel, sent())
      const error = yield* json.pipe(Effect.flip)
      assert.strictEqual(error._tag, "RequestError")
      assert.notInclude(JSON.stringify(error), "secret-payload")
    })))

  it.live("preserves reported text while refusing exact-byte reads", () =>
    Effect.scoped(Effect.gen(function*() {
      const world = setup({ _tag: "ReportedText", text: "héllo" })
      const text = yield* NetworkRequest.next(world.page, { url: "**/send", body: (message) => message.text })
      const binary = yield* NetworkRequest.next(world.page, { url: "**/send", body: (message) => message.arrayBuffer })
      Events.publish(world.channel, sent())
      assert.deepStrictEqual((yield* text).body, Option.some("héllo"))
      const error = yield* binary.pipe(Effect.flip)
      assert.strictEqual(error._tag, "RequestError")
      if (error._tag === "RequestError") {
        assert.deepInclude(error.reason, { _tag: "BodyUnavailable", why: "unsupportedRepresentation" })
      }
    })))

  it.live("starts stream capture before consumption and cancels reads with its scope", () =>
    Effect.gen(function*() {
      const world = setup(bytes("streamed"))
      const scope = yield* Scope.make()
      const started = yield* Deferred.make<void>()
      const stream = yield* NetworkRequest.stream(world.page, {
        body: (message) => Effect.tap(message.text, () => Deferred.succeed(started, undefined))
      }).pipe(Effect.provideService(Scope.Scope, scope))
      Events.publish(world.channel, sent())
      yield* Deferred.await(started)
      const result = yield* Stream.runHead(stream)
      assert.deepStrictEqual(Option.getOrThrow(result).body, Option.some("streamed"))
      yield* Scope.close(scope, yield* Effect.exit(Effect.void))
      assert.strictEqual(world.released(), 1)
    }))
  it.live("cancels an outstanding native read when the subscription scope closes", () =>
    Effect.gen(function*() {
      const started = yield* Deferred.make<void>()
      const cancelled = yield* Deferred.make<void>()
      const world = setup(
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.ensuring(Deferred.succeed(cancelled, undefined))
        )
      )
      const scope = yield* Scope.make()
      yield* NetworkRequest.next(world.page, { url: "**/send", body: (message) => message.text }).pipe(
        Scope.provide(scope),
        Effect.asVoid
      )
      Events.publish(world.channel, sent())
      yield* Deferred.await(started)
      yield* Scope.close(scope, yield* Effect.exit(Effect.void))
      yield* Deferred.await(cancelled)
      assert.strictEqual(world.released(), 1)
    }))

  it.live("honors text charsets, falls back on unknown labels, and omits owned payloads from inspection", () =>
    Effect.scoped(Effect.gen(function*() {
      for (const [charset, expected] of [["windows-1252", "é"], ["unknown-charset", "�"]]) {
        const world = setup({ _tag: "Bytes", bytes: new Uint8Array([233]) })
        const wait = yield* NetworkRequest.next(world.page, { url: "**/send", body: (message) => message.text })
        Events.publish(world.channel, sent({ "content-type": `text/plain; charset=${charset}` }))
        assert.deepStrictEqual((yield* wait).body, Option.some(expected))
      }
      const world = setup(bytes("secret-owned-payload"))
      const wait = yield* NetworkRequest.next(world.page, { url: "**/send", body: (message) => message.text })
      Events.publish(world.channel, sent())
      assert.notInclude(JSON.stringify(yield* wait), "secret-owned-payload")
    })))
  it.live("gives stream decoders and predicates a live operation independent of acquisition", () =>
    Effect.scoped(Effect.gen(function*() {
      const world = setup(bytes("live"))
      const names: Array<string> = []
      const stream = yield* NetworkRequest.stream(
        world.page,
        {
          body: Effect.fnUntraced(function*(message) {
            names.push((yield* Operation.record).name)
            return yield* message.text
          })
        },
        Effect.fnUntraced(function*() {
          names.push((yield* Operation.record).name)
          return true
        })
      )
      Events.publish(world.channel, sent())
      yield* Stream.runHead(stream)
      assert.deepStrictEqual(names, ["NetworkRequest.body", "NetworkRequest.where"])
    })))
  it.live("bounds a stream decoder that never completes by the captured browser deadline", () =>
    Effect.scoped(Effect.gen(function*() {
      const world = setup(bytes("pending"))
      const stream = yield* NetworkRequest.stream(world.page, { body: () => Effect.never }).pipe(
        Deadline.withDefaultBudget("20 millis")
      )
      Events.publish(world.channel, sent())
      const error = yield* Stream.runHead(stream).pipe(Effect.flip)
      assert.isTrue(Deadline.isTimeout(error))
    })))
  it.live("releases body collection with borrowed inspect access and refuses an expired grant", () =>
    Effect.scoped(Effect.gen(function*() {
      const accessScope = yield* Scope.make()
      const grant = yield* Access.acquire("inspect", { _tag: "Browser" }).pipe(Scope.provide(accessScope))
      const world = setup(bytes("owned"), Option.some(grant))
      const wait = yield* NetworkRequest.next(world.page, { url: "**/send", body: (message) => message.text })
      Events.publish(world.channel, sent())
      const captured = yield* wait
      yield* Scope.close(accessScope, yield* Effect.exit(Effect.void))
      assert.strictEqual(world.released(), 1)
      assert.deepStrictEqual(captured.body, Option.some("owned"))
      const error = yield* NetworkRequest.next(world.page, { url: "**/send", body: (message) => message.text }).pipe(
        Effect.flip
      )
      assert.strictEqual(error._tag, "TargetGone")
      assert.strictEqual(world.declarations.length, 1)
    })))
})

describe("Request wait hints", () => {
  const hintOf = <A, E, R>(wait: Effect.Effect<Effect.Effect<A, R>, E, Scope.Scope>) =>
    Effect.scoped(Effect.gen(function*() {
      const error = yield* Effect.flatten(wait.pipe(Deadline.within("20 millis"), Diagnostics.withPreset("local")))
        .pipe(Effect.flip)
      assert(Deadline.isTimeout(error))
      assert.strictEqual(error.phase, "waitingForEvent")
      return Option.getOrUndefined(error.hint)
    }))

  it.live("names the URL pattern and method a timed-out wait was for", () =>
    Effect.gen(function*() {
      const world = setup(bytes("unused"))
      assert.strictEqual(
        yield* hintOf(NetworkRequest.next(world.page, { url: "**/send", method: "POST" })),
        "waited for a request whose URL matches \"**/send\", with method POST"
      )
      assert.strictEqual(
        yield* hintOf(NetworkRequest.next(world.page, { url: "**/send" }, () => Effect.succeed(true))),
        "waited for a request whose URL matches \"**/send\", which a predicate also had to accept"
      )
      assert.strictEqual(
        yield* hintOf(NetworkRequest.next(world.page, { url: "**/send", body: (message) => message.text })),
        "waited for a request whose URL matches \"**/send\""
      )
    }))

  it.live("withholds a local captured-request URL filter when exporting its timeout under strict", () =>
    Effect.scoped(Effect.gen(function*() {
      const world = setup(bytes("unused"))
      const pattern = "**/relative-filter-marker"
      const wait = yield* NetworkRequest.next(world.page, { url: pattern, body: (message) => message.text }).pipe(
        Deadline.within("20 millis"),
        Diagnostics.withPreset("local")
      )
      const error = yield* Effect.flip(wait)
      assert(Deadline.isTimeout(error))
      assert.include(Option.getOrThrow(error.hint), pattern)
      const exported = Redaction.errorMessage(error, error.message, "strict")
      assert.include(exported, "whose URL matches")
      assert.notInclude(exported, "relative-filter-marker")
    })))

  it.live("follows what it waited for with a matching request that came before it subscribed", () =>
    Effect.gen(function*() {
      const world = setup(bytes("unused"))
      Events.publish(world.channel, sent())
      const hint = yield* hintOf(NetworkRequest.next(world.page, { url: "**/send" }))
      assert.match(
        hint ?? "",
        /^waited for a request whose URL matches "\*\*\/send"; a request came \d+ ms before NetworkRequest\.next subscribed/
      )
    }))
})
