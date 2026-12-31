/** Response body subscriptions without a browser: collection ends with borrowed inspect access. */
import { assert, describe, it } from "@effect/vitest"
import { Deadline, Diagnostics, NetworkResponse, type Page, type Target, type Url } from "@usestrider/browser"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Headers from "effect/http/Headers"
import * as Inspectable from "effect/Inspectable"
import * as Option from "effect/Option"
import * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import * as zlib from "node:zlib"
import * as Access from "../src/internal/access.ts"
import type * as Adapter from "../src/internal/adapter.ts"
import * as Kit from "../src/internal/adapterKit.ts"
import * as ContentCoding from "../src/internal/contentCoding.ts"
import * as Events from "../src/internal/events.ts"
import * as Handles from "../src/internal/handles.ts"
import * as HeaderFields from "../src/internal/headerFields.ts"
import type * as Model from "../src/internal/model.ts"
import type * as Runtime from "../src/internal/runtime.ts"

const hop = "request.0" as never
const response = new NetworkResponse.NetworkResponse({
  hop,
  url: "https://example.test/data" as Url.Url,
  status: 200 as NetworkResponse.StatusCode,
  statusText: "OK",
  httpVersion: Option.none(),
  serverAddress: Option.none(),
  securityDetails: Option.none(),
  headerFields: [],
  headers: Headers.empty,
  servedBy: "network",
  at: 0 as NetworkResponse.NetworkResponse["at"]
})

const setup = (
  body: Effect.Effect<unknown, Adapter.AdapterError>,
  grant: Option.Option<Access.Grant>,
  channel = Events.make<Model.ResponseEvent>({ _tag: "Browser" }, () => 10),
  responseBodyChunks?: Adapter.AdapterConnection["responseBodyChunks"],
  observedResponse = response,
  fulfilledContent: Adapter.AdapterConnection["fulfilledContent"] = (fulfillment) =>
    Option.some(ContentCoding.contentOf(fulfillment))
) => {
  const declarations: Array<Adapter.Declaration> = []
  let released = 0
  const page = {} as Page.ReadonlyPage
  const adapter = {
    declare: Effect.fnUntraced(function*(_scope: Adapter.DeclarationScope, declaration: Adapter.Declaration) {
      declarations.push(declaration)
      yield* Effect.addFinalizer(() => Effect.sync(() => void released++))
      return "registration" as Adapter.RegistrationId
    }),
    responseBody: () => body,
    fulfilledContent,
    ...(responseBodyChunks === undefined ? {} : { responseBodyChunks })
  }
  Handles.registerPage(page, {
    grant,
    entry: {
      id: "page" as Target.NavigableId,
      events: { response: channel },
      contextEntry: { state: { getUnsafe: () => ({ settings: { baseURL: undefined } }) } }
    } as unknown as Model.PageEntry,
    runtime: { backend: "test", model: { adapter } } as unknown as Runtime.Runtime
  })
  const publishWith = Effect.fnUntraced(function*(
    ended: Model.HopEnd | null = {
      _tag: "Finished",
      transferBytes: Option.some(1),
      bodyBytes: Option.some(1)
    } as Model.HopEnd,
    fulfilled: Option.Option<Uint8Array> = Option.none(),
    headers: Readonly<Record<string, string>> = {}
  ) {
    const end = yield* Deferred.make<Model.HopEnd>()
    if (ended !== null) yield* Deferred.succeed(end, ended)
    Events.publish(channel, {
      response: observedResponse,
      hop: {
        request: { method: "GET" },
        end,
        fulfilled: Option.map(
          fulfilled,
          (body): Adapter.Fulfillment => ({ _tag: "Fulfill", status: 200, headers, body })
        )
      } as unknown as Model.HopEntry
    })
  })
  return { page, publish: publishWith(), publishWith, declarations, released: () => released }
}

const bytes = Effect.succeed(new TextEncoder().encode("owned"))

for (const mode of ["captured", "stream"] as const) {
  it.live(`redacts repeated sensitive header fields on a ${mode} response`, () =>
    Effect.scoped(Effect.gen(function*() {
      const observed = new NetworkResponse.NetworkResponse({
        ...response,
        ...HeaderFields.of(HeaderFields.fieldsOf({ "Set-Cookie": "a=secret-one\nb=secret-two" }))
      })
      const world = setup(bytes, Option.none(), undefined, undefined, observed)
      const wait = yield* (mode === "stream"
        ? NetworkResponse.next(world.page, { url: "**/data", body: "stream" })
        : NetworkResponse.next(world.page, { url: "**/data", body: (message) => message.text }))
      yield* world.publish
      const received = yield* wait
      const rendered = JSON.stringify(Inspectable.toJson(received))
      assert.notInclude(rendered, "secret-one")
      assert.notInclude(rendered, "secret-two")
    })))
}

describe("NetworkResponse body subscriptions and borrowed access", () => {
  it.live("releases body collection with borrowed inspect access and refuses an expired grant", () =>
    Effect.scoped(Effect.gen(function*() {
      const accessScope = yield* Scope.make()
      const grant = yield* Access.acquire("inspect", { _tag: "Browser" }).pipe(Scope.provide(accessScope))
      const world = setup(bytes, Option.some(grant))
      const wait = yield* NetworkResponse.next(world.page, { url: "**/data", body: (message) => message.text })
      yield* world.publish
      const captured = yield* wait
      yield* Scope.close(accessScope, yield* Effect.exit(Effect.void))
      assert.strictEqual(world.released(), 1)
      assert.deepStrictEqual(captured.body, "owned")
      const error = yield* NetworkResponse.next(world.page, { url: "**/data", body: (message) => message.text }).pipe(
        Effect.flip
      )
      assert.strictEqual(error._tag, "TargetGone")
      assert.strictEqual(world.declarations.length, 1)
    })))

  it.live("interrupts an outstanding body read when borrowed inspect access is released", () =>
    Effect.scoped(Effect.gen(function*() {
      const accessScope = yield* Scope.make()
      const grant = yield* Access.acquire("inspect", { _tag: "Browser" }).pipe(Scope.provide(accessScope))
      const started = yield* Deferred.make<void>()
      const cancelled = yield* Deferred.make<void>()
      const world = setup(
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.ensuring(Deferred.succeed(cancelled, undefined))
        ),
        Option.some(grant)
      )
      yield* NetworkResponse.next(world.page, { url: "**/data", body: (message) => message.text }).pipe(Effect.asVoid)
      yield* world.publish
      yield* Deferred.await(started)
      yield* Scope.close(accessScope, yield* Effect.exit(Effect.void))
      yield* Deferred.await(cancelled).pipe(Effect.timeout("500 millis"))
    })))

  it.live("interrupts an outstanding streamed body read when borrowed inspect access is released", () =>
    Effect.scoped(Effect.gen(function*() {
      const accessScope = yield* Scope.make()
      const grant = yield* Access.acquire("inspect", { _tag: "Browser" }).pipe(Scope.provide(accessScope))
      const started = yield* Deferred.make<void>()
      const cancelled = yield* Deferred.make<void>()
      const world = setup(
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.ensuring(Deferred.succeed(cancelled, undefined))
        ),
        Option.some(grant)
      )
      const stream = yield* NetworkResponse.stream(world.page, { url: "**/data", body: (message) => message.text })
      yield* Stream.runDrain(stream).pipe(Effect.forkScoped)
      yield* world.publish
      yield* Deferred.await(started)
      yield* Scope.close(accessScope, yield* Effect.exit(Effect.void))
      yield* Deferred.await(cancelled).pipe(Effect.timeout("500 millis"))
    })))

  it.live("interrupts an outstanding streamed body read when its subscription scope closes before borrowed access is released", () =>
    Effect.scoped(Effect.gen(function*() {
      const accessScope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(accessScope, Exit.void))
      const subscriptionScope = yield* Scope.make()
      const grant = yield* Access.acquire("inspect", { _tag: "Browser" }).pipe(Scope.provide(accessScope))
      const started = yield* Deferred.make<void>()
      const cancelled = yield* Deferred.make<void>()
      const world = setup(
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.ensuring(Deferred.succeed(cancelled, undefined))
        ),
        Option.some(grant)
      )
      const stream = yield* NetworkResponse.stream(world.page, { url: "**/data", body: (message) => message.text })
        .pipe(
          Scope.provide(subscriptionScope)
        )
      yield* Stream.runDrain(stream).pipe(Effect.forkScoped)
      yield* world.publish
      yield* Deferred.await(started)
      yield* Scope.close(subscriptionScope, yield* Effect.exit(Effect.void))
      assert.strictEqual(world.released(), 1)
      assert.strictEqual(grant.released(), false)
      yield* Deferred.await(cancelled).pipe(Effect.timeout("500 millis"))
    })))

  it.live("keeps collecting for a subscription in the caller's scope after another's borrowed access is released", () =>
    Effect.scoped(Effect.gen(function*() {
      const accessScope = yield* Scope.make()
      const grant = yield* Access.acquire("inspect", { _tag: "Browser" }).pipe(Scope.provide(accessScope))
      const channel = Events.make<Model.ResponseEvent>({ _tag: "Browser" }, () => 10)
      const world = setup(bytes, Option.some(grant), channel)
      // The same page channel, observed through a handle with no grant
      const ownWorld = setup(bytes, Option.none(), channel)
      yield* NetworkResponse.next(world.page, { url: "**/data", body: (message) => message.text }).pipe(Effect.asVoid)
      const wait = yield* NetworkResponse.next(ownWorld.page, { url: "**/data", body: (message) => message.text })
      yield* Scope.close(accessScope, yield* Effect.exit(Effect.void))
      assert.strictEqual(world.released(), 1)
      assert.strictEqual(ownWorld.released(), 0)
      yield* ownWorld.publish
      assert.deepStrictEqual((yield* wait).body, "owned")
    })))
})

it.live("refuses a streamed body read after its subscription scope closes", () =>
  Effect.scoped(Effect.gen(function*() {
    const scope = yield* Scope.make()
    const world = setup(bytes, Option.none())
    const wait = yield* NetworkResponse.next(world.page, { url: "**/data", body: "stream" }).pipe(
      Scope.provide(scope)
    )
    yield* world.publish
    const captured = yield* wait
    yield* Scope.close(scope, Exit.void)
    assert.strictEqual(world.released(), 1)
    const result = yield* Stream.runCollect(captured.body).pipe(Effect.exit)
    assert.isTrue(Exit.isFailure(result), "a body is readable only while its subscription scope is open")
    const error = yield* Effect.flip(result)
    assert.strictEqual(error.reason._tag, "BodyUnavailable")
    assert.propertyVal(error.reason, "why", "released")
  })))

it.live("interrupts a body chunk consumer when borrowed inspect access is released", () =>
  Effect.scoped(Effect.gen(function*() {
    const accessScope = yield* Scope.make()
    const grant = yield* Access.acquire("inspect", { _tag: "Browser" }).pipe(Scope.provide(accessScope))
    const started = yield* Deferred.make<void>()
    const cancelled = yield* Deferred.make<void>()
    const world = setup(
      Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.ensuring(Deferred.succeed(cancelled, undefined))
      ),
      Option.some(grant)
    )
    const wait = yield* NetworkResponse.next(world.page, { url: "**/data", body: "stream" })
    yield* world.publish
    const captured = yield* wait
    yield* Stream.runDrain(captured.body).pipe(Effect.forkScoped)
    yield* Deferred.await(started)
    yield* Scope.close(accessScope, Exit.void)
    assert.strictEqual(world.released(), 1)
    yield* Deferred.await(cancelled).pipe(Effect.timeout("500 millis"))
  })))

it.live("releases an active chunk reader from a response stream when its subscription closes", () =>
  Effect.scoped(Effect.gen(function*() {
    const scope = yield* Scope.make()
    const started = yield* Deferred.make<void>()
    const cancelled = yield* Deferred.make<void>()
    const chunks = Stream.fromEffect(
      Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.ensuring(Deferred.succeed(cancelled, undefined))
      )
    )
    const world = setup(bytes, Option.none(), undefined, () => chunks)
    const responses = yield* NetworkResponse.stream(world.page, { url: "**/data", body: "stream" }).pipe(
      Scope.provide(scope)
    )
    yield* world.publish
    const captured = Option.getOrThrow(yield* Stream.runHead(responses))
    yield* Stream.runDrain(captured.body).pipe(Effect.forkScoped)
    yield* Deferred.await(started)
    yield* Scope.close(scope, Exit.void)
    assert.strictEqual(world.released(), 1)
    yield* Deferred.await(cancelled).pipe(Effect.timeout("500 millis"))
  })))

describe("a body the adapter can't hand over", () => {
  for (
    const [capability, why] of [
      ["body.undecodable", "failed"],
      ["body.notCollected", "notCollected"],
      ["network.responseBody.fromCache", "notCollected"],
      ["body.forgotten", "evicted"],
      ["body.evicted", "evicted"],
      ["body.refused", "evicted"]
    ] as const
  ) {
    it.live(`is ${why} with the adapter's hint for ${capability}`, () =>
      Effect.scoped(Effect.gen(function*() {
        const world = setup(Effect.fail(Kit.unsupported(capability, "what the adapter says")), Option.none())
        const wait = yield* NetworkResponse.next(world.page, { url: "**/data", body: (message) => message.text })
        yield* world.publish
        const error = yield* Effect.flip(wait)
        assert(NetworkResponse.isResponseError(error))
        assert.deepInclude(error.reason, { _tag: "BodyUnavailable", why, hint: "what the adapter says" })
      })))
  }
})

describe("the body of a response a route fulfilled", () => {
  const asked = Effect.die("the browser was asked for the body")
  const sent = Option.some(new TextEncoder().encode("from the route"))
  const failed = { _tag: "Failed", error: "net::ERR_ABORTED", canceled: true } as Model.HopEnd

  for (const mode of ["captured", "stream"] as const) {
    it.live(`keeps separate ${mode} subscribers' fulfilled bytes independent`, () =>
      Effect.scoped(Effect.gen(function*() {
        const world = setup(asked, Option.none(), undefined, () => Stream.die("the browser was asked for chunks"))
        const subscribe = mode === "stream"
          ? NetworkResponse.next(world.page, { url: "**/data", body: "stream" })
          : NetworkResponse.next(world.page, { url: "**/data", body: (message) => Effect.succeed(message.stream) })
        const first = yield* subscribe
        const second = yield* subscribe
        yield* world.publishWith(undefined, Option.some(new TextEncoder().encode("original")))
        const chunk = Option.getOrThrow(yield* Stream.runHead((yield* first).body))
        chunk.fill(0)
        assert.strictEqual(yield* (yield* second).body.pipe(Stream.decodeText(), Stream.mkString), "original")
      })))
  }

  const text = "compressed text ".repeat(8)
  const gzipped = zlib.gzipSync(text)
  const gzip = { "content-encoding": "gzip" }

  it.live("is decoded by the route's Content-Encoding, for a decoder and for a stream", () =>
    Effect.scoped(Effect.gen(function*() {
      const world = setup(asked, Option.none())
      const decoded = yield* NetworkResponse.next(world.page, { url: "**/data", body: (message) => message.text })
      const streamed = yield* NetworkResponse.next(world.page, { url: "**/data", body: "stream" })
      yield* world.publishWith(undefined, Option.some(gzipped), gzip)
      assert.strictEqual((yield* decoded).body, text)
      assert.strictEqual(yield* (yield* streamed).body.pipe(Stream.decodeText(), Stream.mkString), text)
    })))

  it.live("holds the decoded length to BodyLimit", () =>
    Effect.scoped(Effect.gen(function*() {
      const world = setup(asked, Option.none())
      assert.isBelow(gzipped.length, text.length)
      const limit = NetworkResponse.withBodyLimit(text.length - 1)
      const decoded = yield* NetworkResponse.next(world.page, { url: "**/data", body: (message) => message.text })
        .pipe(limit)
      const streamed = yield* NetworkResponse.next(world.page, { url: "**/data", body: "stream" }).pipe(limit)
      yield* world.publishWith(undefined, Option.some(gzipped), gzip)
      const failures = [
        yield* Effect.flip(decoded),
        yield* Effect.flip(Stream.runDrain((yield* streamed).body))
      ]
      for (const error of failures) {
        assert.include(JSON.stringify(error), `The body is ${text.length} bytes`)
      }
    })))

  it.live("is read from the browser where the adapter doesn't have the content", () =>
    Effect.scoped(Effect.gen(function*() {
      const world = setup(bytes, Option.none(), undefined, undefined, response, () => Option.none())
      const decoded = yield* NetworkResponse.next(world.page, { url: "**/data", body: (message) => message.text })
      const streamed = yield* NetworkResponse.next(world.page, { url: "**/data", body: "stream" })
      yield* world.publishWith(undefined, Option.some(gzipped), gzip)
      assert.strictEqual((yield* decoded).body, "owned")
      assert.strictEqual(yield* (yield* streamed).body.pipe(Stream.decodeText(), Stream.mkString), "owned")
    })))

  // Where the adapter doesn't have the content and the browser counted no transfer, the route's own length is the size
  const uncounted = { _tag: "Finished", transferBytes: Option.none(), bodyBytes: Option.none() } as Model.HopEnd

  it.live("is over BodyLimit by its encoded length, without asking the browser for it", () =>
    Effect.scoped(Effect.gen(function*() {
      const world = setup(asked, Option.none(), undefined, undefined, response, () => Option.none())
      const limit = NetworkResponse.withBodyLimit(gzipped.length - 1)
      const decoded = yield* NetworkResponse.next(world.page, { url: "**/data", body: (message) => message.text })
        .pipe(limit)
      const streamed = yield* NetworkResponse.next(world.page, { url: "**/data", body: "stream" }).pipe(limit)
      yield* world.publishWith(uncounted, Option.some(gzipped), gzip)
      const failures = [
        yield* Effect.flip(decoded),
        yield* Effect.flip(Stream.runDrain((yield* streamed).body))
      ]
      for (const error of failures) {
        assert.include(JSON.stringify(error), `The body is ${gzipped.length} bytes`)
      }
    })))

  it.live("is given where its encoded length is within BodyLimit, though its decoded length is over it", () =>
    Effect.scoped(Effect.gen(function*() {
      const read = Effect.succeed(new TextEncoder().encode(text))
      const world = setup(read, Option.none(), undefined, undefined, response, () => Option.none())
      const limit = NetworkResponse.withBodyLimit(gzipped.length)
      const decoded = yield* NetworkResponse.next(world.page, { url: "**/data", body: (message) => message.text })
        .pipe(limit)
      const streamed = yield* NetworkResponse.next(world.page, { url: "**/data", body: "stream" }).pipe(limit)
      yield* world.publishWith(uncounted, Option.some(gzipped), gzip)
      assert.strictEqual((yield* decoded).body, text)
      assert.strictEqual(yield* (yield* streamed).body.pipe(Stream.decodeText(), Stream.mkString), text)
    })))

  it.live("keeps separate stream subscribers' fulfilled bytes independent without responseBodyChunks", () =>
    Effect.scoped(Effect.gen(function*() {
      const world = setup(asked, Option.none())
      const first = yield* NetworkResponse.next(world.page, { url: "**/data", body: "stream" })
      const second = yield* NetworkResponse.next(world.page, { url: "**/data", body: "stream" })
      yield* world.publishWith(undefined, Option.some(new TextEncoder().encode("original")))
      const chunk = Option.getOrThrow(yield* Stream.runHead((yield* first).body))
      chunk.fill(0)
      assert.strictEqual(yield* (yield* second).body.pipe(Stream.decodeText(), Stream.mkString), "original")
    })))

  it.live("keeps a CapturedResponse's reads independent when its stream chunk is mutated", () =>
    Effect.scoped(Effect.gen(function*() {
      const world = setup(asked, Option.none())
      const wait = yield* NetworkResponse.next(world.page, {
        url: "**/data",
        body: Effect.fnUntraced(function*(message) {
          const chunk = Option.getOrThrow(yield* Stream.runHead(message.stream))
          chunk.fill(0)
          return yield* message.text
        })
      })
      yield* world.publishWith(undefined, Option.some(new TextEncoder().encode("original")))
      const captured = yield* wait
      assert.strictEqual(captured.body, "original")
      assert.strictEqual(yield* captured.text, "original")
      const chunk = Option.getOrThrow(yield* Stream.runHead(captured.stream))
      chunk.fill(0)
      assert.strictEqual(yield* captured.text, "original")
      assert.strictEqual(yield* captured.stream.pipe(Stream.decodeText(), Stream.mkString), "original")
    })))

  it.live("is the route's bytes, without asking the browser, even when the page canceled the load", () =>
    Effect.scoped(Effect.gen(function*() {
      const world = setup(asked, Option.none())
      const wait = yield* NetworkResponse.next(world.page, { url: "**/data", body: (message) => message.text })
      yield* world.publishWith(failed, sent)
      assert.strictEqual((yield* wait).body, "from the route")
    })))

  it.live("is the route's bytes as one chunk when streamed", () =>
    Effect.scoped(Effect.gen(function*() {
      const world = setup(asked, Option.none(), undefined, () => Stream.die("the browser was asked for chunks"))
      const responses = yield* NetworkResponse.stream(world.page, { url: "**/data", body: "stream" })
      yield* world.publishWith(failed, sent)
      const captured = Option.getOrThrow(yield* Stream.runHead(responses))
      const chunks = yield* Stream.runCollect(captured.body)
      assert.deepStrictEqual(Array.from(chunks), [sent.pipe(Option.getOrThrow)])
    })))

  it.live("is refused over BodyLimit", () =>
    Effect.scoped(Effect.gen(function*() {
      const world = setup(asked, Option.none())
      const wait = yield* NetworkResponse.next(world.page, { url: "**/data", body: (message) => message.text }).pipe(
        NetworkResponse.withBodyLimit("4 bytes")
      )
      yield* world.publishWith(undefined, sent)
      const error = yield* Effect.flip(wait)
      assert.strictEqual(
        error._tag === "ResponseError" && error.reason._tag === "BodyUnavailable" && error.reason.why,
        "overLimit"
      )
    })))
})

for (const preset of ["strict", "local"] as const) {
  it.live(`formats the captured response's unfinished body hint under ${preset}`, () =>
    Effect.scoped(Effect.gen(function*() {
      const url = "https://example.test/data?token=response-query-marker"
      const observed = new NetworkResponse.NetworkResponse({ ...response, url: url as Url.Url })
      const world = setup(bytes, Option.none(), undefined, undefined, observed)
      const wait = yield* NetworkResponse.next(world.page, { url, body: (message) => message.text }).pipe(
        Deadline.within("50 millis"),
        Diagnostics.withPreset(preset)
      )
      yield* world.publishWith(null)
      const error = yield* Effect.flip(wait)
      assert(Deadline.isTimeout(error))
      assert.strictEqual(error.phase, "waitingForEvent")
      const hint = Option.getOrThrow(error.hint)
      assert.include(hint, "its body hadn't finished loading")
      assert.include(error.message, hint)
      if (preset === "local") {
        assert.include(hint.split("; ")[0], url)
        assert.include(hint.split("; ")[1], url)
      } else {
        assert.notInclude(hint, "response-query-marker")
      }
    })))
}

it.live("names the URL pattern and status a timed-out response wait was for", () =>
  Effect.gen(function*() {
    const world = setup(bytes, Option.none())
    const hintOf = <A, E, R>(wait: Effect.Effect<Effect.Effect<A, R>, E, Scope.Scope>) =>
      Effect.scoped(Effect.gen(function*() {
        const error = yield* Effect.flatten(wait.pipe(Deadline.within("20 millis"), Diagnostics.withPreset("local")))
          .pipe(Effect.flip)
        assert(Deadline.isTimeout(error))
        return Option.getOrUndefined(error.hint)
      }))
    assert.strictEqual(
      yield* hintOf(NetworkResponse.next(world.page, { url: "**/foo.css", status: 404 })),
      "waited for a response whose URL matches \"**/foo.css\", with status 404"
    )
    assert.strictEqual(
      yield* hintOf(NetworkResponse.next(world.page, { url: "**/foo.css" }, () => Effect.succeed(true))),
      "waited for a response whose URL matches \"**/foo.css\", which a predicate also had to accept"
    )
    assert.strictEqual(
      yield* hintOf(
        NetworkResponse.next(world.page, {
          url: "**/foo.css",
          body: (message) => message.text
        }, () => Effect.succeed(true))
      ),
      "waited for a response whose URL matches \"**/foo.css\", which a predicate also had to accept"
    )
  }))
