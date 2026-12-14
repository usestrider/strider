/**
 * A hosted browser's endpoint carries its credential, in its query or its userinfo. Under the `"strict"` preset no
 * connect error, span attribute, or span exit shows it; under `"local"` the endpoint shows whole. The URL that's
 * requested keeps it under both.
 */
import { assert, describe, it } from "@effect/vitest"
import * as Cause from "effect/Cause"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Layer from "effect/Layer"
import * as Socket from "effect/socket/Socket"
import * as TestClock from "effect/testing/TestClock"
import * as Tracer from "effect/Tracer"
import * as net from "node:net"
import { inspect } from "node:util"
import * as Bidi from "../src/bidi/Bidi.ts"
import type * as Browser from "../src/Browser.ts"
import * as Chromium from "../src/chromium/Chromium.ts"
import * as Diagnostics from "../src/Diagnostics.ts"
import * as Firefox from "../src/firefox/Firefox.ts"
import * as Attach from "../src/internal/cli/attach.ts"
import * as Connect from "../src/internal/connect.ts"
import * as EndpointSource from "../src/internal/endpointSource.ts"
import * as ProxyHttpClient from "../src/internal/proxyHttpClient.ts"
import * as Redaction from "../src/internal/redaction.ts"
import * as Envelope from "../src/internal/webkitEnvelope.ts"
import * as WebKitWire from "../src/internal/webkitWire.ts"
import * as Transport from "../src/protocol/Transport.ts"
import * as WebKit from "../src/webkit/WebKit.ts"

const password = "PASSWORD-SECRET"
const token = "TOKEN-SECRET"

/** Nothing listens on port 1, and `fetch` refuses a URL with userinfo, naming it whole. */
const withUserinfo = (scheme: string) => `${scheme}://user:${password}@127.0.0.1:1/p?token=${token}`
const withToken = (scheme: string) => `${scheme}://127.0.0.1:1/p?token=${token}`

/** A tracer that keeps what an exporter would write of each span, rendered as the span ends, as Effect's OTLP one does. */
const exporting = () => {
  const spans: Array<{ readonly name: string; readonly attributes: Record<string, unknown>; readonly exit: string }> =
    []
  /** What each failed request's error holds beneath it, with every field an exporter could reach. */
  const causes: Array<unknown> = []
  const tracer = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options)
      const end = span.end.bind(span)
      span.end = (endTime, exit) => {
        end(endTime, exit)
        if (exit._tag === "Failure") causes.push((Cause.squash(exit.cause) as Error).cause)
        spans.push({
          name: span.name,
          attributes: Object.fromEntries(span.attributes),
          exit: exit._tag === "Failure" ? Cause.pretty(exit.cause) : ""
        })
      }
      return span
    }
  })
  return { causes, spans, tracer }
}

const assertNoSecret = (shown: string) => {
  assert.notInclude(shown, password)
  assert.notInclude(shown, token)
}

/** A WebSocket constructor that throws an error naming its URL. */
const refusing = (urls: Array<string>): Socket.WebSocketConstructor["Service"] => (url) => {
  urls.push(url)
  throw new Error(`Can't open '${url}', it was refused`)
}

/** What connecting showed: its failure as it renders, its message, the spans, and the WebSocket URLs asked for. */
const failing = Effect.fnUntraced(
  function*(
    layer: Layer.Layer<Browser.Browser, Browser.BrowserError, Socket.WebSocketConstructor>,
    preset: Diagnostics.Preset
  ) {
    const { spans, tracer } = exporting()
    const urls: Array<string> = []
    const cause = yield* Layer.build(layer).pipe(
      Effect.scoped,
      Effect.provideService(Socket.WebSocketConstructor, refusing(urls)),
      Effect.withTracer(tracer),
      Diagnostics.withPreset(preset),
      Effect.sandbox,
      Effect.flip
    )
    const error = Cause.squash(cause) as Browser.BrowserError
    return { error, shown: `${Cause.pretty(cause)}\n${JSON.stringify(error)}`, spans, urls }
  }
)

const sockets = [
  ["Chromium.layerConnect", Chromium.layerConnect],
  ["Firefox.layerConnect", Firefox.layerConnect],
  ["Bidi.layerConnect", Bidi.layerConnect]
] as const

const lookups = [
  ["Chromium.layerConnect", Chromium.layerConnect],
  ["WebKit.layerAttach", WebKit.layerAttach]
] as const

describe("unusual discovery errors", () => {
  const inaccessible = () =>
    Object.defineProperty(new Error("fetch failed"), "cause", {
      get() {
        throw new Error(`Cannot read cause for ${withUserinfo("http")}`)
      }
    })

  it("does not throw while redacting an error with a throwing getter", () => {
    let shown: unknown
    assert.doesNotThrow(() => {
      shown = Redaction.error(inaccessible(), "strict")
    })
    assertNoSecret(inspect(shown, { depth: null }))
  })

  it.effect("does not expose a getter's exception in a lookup span", () =>
    Effect.gen(function*() {
      const { spans, tracer } = exporting()
      yield* Connect.chromiumWebSocket(withToken("http"), undefined).pipe(
        Effect.provide(ProxyHttpClient.layer),
        Effect.provideService(FetchHttpClient.Fetch, () => Promise.reject(inaccessible())),
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))),
        Effect.withTracer(tracer),
        Diagnostics.withPreset("strict"),
        Effect.flip
      )
      assert.isNotEmpty(spans)
      assertNoSecret(JSON.stringify(spans))
    }))

  it("copies a frozen error with a frozen null-prototype cause", () => {
    const cause = Object.freeze(Object.assign(Object.create(null), { url: withUserinfo("http") }))
    const original = Object.freeze(new Error("fetch failed", { cause }))
    const shown = Redaction.error(original, "strict") as Error
    assertNoSecret(inspect(shown, { depth: null }))
    assert.strictEqual((shown.cause as { url: string }).url, "http://127.0.0.1:1/p?token=REDACTED")
    assert.strictEqual(Redaction.error(original, "local"), original)
    assert.strictEqual(cause.url, withUserinfo("http"))
  })
})

describe("cancelling a discovery fetch", () => {
  for (const mode of ["interruption", "timeout"] as const) {
    it.effect(`aborts the request on ${mode}`, () =>
      Effect.gen(function*() {
        const started = yield* Deferred.make<void>()
        let aborted = false
        const fetch: typeof globalThis.fetch = (_input, init) =>
          new Promise((_resolve, reject) => {
            init!.signal!.addEventListener("abort", () => {
              aborted = true
              reject(new DOMException("aborted", "AbortError"))
            }, { once: true })
            Effect.runSync(Deferred.succeed(started, undefined))
          })
        const lookup = Connect.chromiumWebSocket(withToken("http"), undefined).pipe(
          Effect.provide(FetchHttpClient.layer),
          Effect.provideService(FetchHttpClient.Fetch, fetch),
          Diagnostics.withPreset("strict")
        )
        if (mode === "interruption") {
          const fiber = yield* lookup.pipe(Effect.forkScoped)
          yield* Deferred.await(started)
          yield* Fiber.interrupt(fiber)
        } else {
          const fiber = yield* lookup.pipe(Effect.timeout("20 millis"), Effect.flip, Effect.forkScoped)
          yield* Deferred.await(started)
          yield* TestClock.adjust("20 millis")
          const error = yield* Fiber.join(fiber)
          assert.include(error._tag, "Timeout")
        }
        assert.isTrue(aborted)
      }).pipe(Effect.scoped))
  }
})

describe("discovery failures below the top-level message", () => {
  const locations: Readonly<Record<string, string>> = {
    "malformed redirect": `http://user:${password}@host:invalid/?token=${token}`,
    "malformed redirect with no scheme": `//user:${password}@host:invalid/?token=${token}`,
    "redirect to userinfo with no scheme": `user:${password}@host/?token=${token}`
  }
  const beneath = (kind: string): unknown => {
    const message = `Cannot reach ${withUserinfo("http")}`
    switch (kind) {
      case "an AggregateError's errors":
        return new AggregateError([new Error(message), message], "")
      case "a string cause":
        return message
      case "an object cause":
        return { reason: message, tried: [{ url: withUserinfo("http") }, new URL(withUserinfo("http"))] }
      case "an invalid URL's input":
        // As `fetch` fails when a redirect it follows itself doesn't parse
        return Object.assign(new TypeError("Invalid URL"), {
          code: "ERR_INVALID_URL",
          input: `//user:${password}@host:invalid/?token=${token}`
        })
      default:
        return new Error(message)
    }
  }

  for (
    const kind of [
      "nested cause",
      "nested cause with a URL in the outer message",
      "stack only",
      "an AggregateError's errors",
      "a string cause",
      "an object cause",
      "an invalid URL's input",
      "malformed redirect",
      "malformed redirect with no scheme",
      "redirect to userinfo with no scheme"
    ] as const
  ) {
    for (const preset of ["strict", "local"] as const) {
      it.effect(`shows ${kind} as "${preset}" allows in request span exits`, () =>
        Effect.gen(function*() {
          const { causes, spans, tracer } = exporting()
          const requests: Array<string> = []
          const fetch: typeof globalThis.fetch = (input) => {
            requests.push(String(input))
            const location = locations[kind]
            if (location !== undefined) {
              return Promise.resolve(new Response(null, { status: 302, headers: { location } }))
            }
            const outer = new TypeError(
              kind === "nested cause with a URL in the outer message"
                ? `fetch failed: ${String(input)}`
                : "fetch failed",
              { cause: beneath(kind) }
            )
            if (kind === "stack only") {
              delete outer.cause
              outer.stack = `TypeError: fetch failed\n    at ${withUserinfo("http")}:1:1`
            }
            return Promise.reject(outer)
          }
          yield* Connect.chromiumWebSocket(withToken("http"), undefined).pipe(
            Effect.provide(ProxyHttpClient.layer),
            Effect.provideService(FetchHttpClient.Fetch, fetch),
            Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))),
            Effect.withTracer(tracer),
            Diagnostics.withPreset(preset),
            Effect.flip
          )
          assert.deepStrictEqual(requests, [`http://127.0.0.1:1/p/json/version?token=${token}`])
          const exits = spans.map((span) => span.exit).join("\n")
          const shown = `${exits}\n${inspect(causes, { depth: null, showHidden: true })}`
          assert.include(exits, locations[kind] === undefined ? "fetch failed" : "redirect")
          if (preset === "strict") {
            assertNoSecret(shown)
            assertNoSecret(JSON.stringify(spans))
          } else assert.include(shown, token)
        }))
    }
  }
})

describe("a lookup through a proxy that fails", () => {
  /** A proxy that answers each request with the request itself, which isn't HTTP, so Node's error carries its bytes. */
  const echoing = Effect.acquireRelease(
    Effect.callback<net.Server>((resume) => {
      const server = net.createServer((socket) => {
        socket.on("error", () => {})
        socket.once("data", (data) => socket.end(data))
      })
      server.listen(0, "127.0.0.1", () => resume(Effect.succeed(server)))
    }),
    (server) => Effect.sync(() => void server.close())
  )

  for (const preset of ["strict", "local"] as const) {
    it.live(`shows the request as "${preset}" allows`, () =>
      Effect.gen(function*() {
        const { port } = (yield* echoing).address() as net.AddressInfo
        const { causes, spans, tracer } = exporting()
        const env = { http_proxy: `http://proxy:${password}@127.0.0.1:${port}` }
        const error = yield* Connect.chromiumWebSocket(withUserinfo("http"), undefined).pipe(
          Effect.provide(ProxyHttpClient.layer),
          Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
          Effect.withTracer(tracer),
          Diagnostics.withPreset(preset),
          Effect.flip
        )
        assert.include(error.message, `(proxy 127.0.0.1:${port})`)
        const cause = causes.find((cause) => cause !== undefined) as { code: string; rawPacket: unknown }
        assert.match(cause.code, /^HPE_/)
        if (preset === "strict") {
          assertNoSecret(error.message)
          assertNoSecret(JSON.stringify(spans))
          assert.strictEqual(cause.rawPacket, "[Buffer]")
        } else assert.include(String(cause.rawPacket), token)
      }))
  }
})

describe("a WebSocket endpoint whose constructor's error names it", () => {
  for (const [name, connect] of sockets) {
    it.effect(`shows no secret through ${name}`, () =>
      Effect.gen(function*() {
        const { error, shown, spans, urls } = yield* failing(connect(withUserinfo("ws")), "strict")
        assert.deepStrictEqual(urls, [withUserinfo("ws")])
        assertNoSecret(shown)
        assertNoSecret(JSON.stringify(spans))
        assert.include(error.message, "ws://127.0.0.1:1/p?token=REDACTED")
        assert.include(error.message, "Can't open")
        assert.include(error.message, "it was refused")
      }))

    it.effect(`shows the whole endpoint through ${name} under "local"`, () =>
      Effect.gen(function*() {
        const { error } = yield* failing(connect(withUserinfo("ws")), "local")
        assert.include(error.message, `${withUserinfo("ws")}: `)
        assert.include(error.message, `Can't open '${withUserinfo("ws")}'`)
      }))
  }
})

describe("an HTTP endpoint that can't be read", () => {
  for (const [name, connect] of lookups) {
    for (const [what, endpoint] of [["userinfo", withUserinfo("http")], ["a token", withToken("http")]] as const) {
      it.effect(`shows no secret of ${what} through ${name}`, () =>
        Effect.gen(function*() {
          const { error, shown, spans } = yield* failing(connect(endpoint), "strict")
          assertNoSecret(shown)
          assertNoSecret(JSON.stringify(spans))
          assert.include(error.message, "http://127.0.0.1:1/p")
          assert.include(error.message, "?token=REDACTED")
          const request = spans.find((span) => span.attributes["http.request.method"] === "GET")
          assert.isDefined(request)
          assert.strictEqual(request!.attributes["url.query"], "token=REDACTED")
          assert.notStrictEqual(request!.exit, "")
        }))
    }

    it.effect(`shows the whole endpoint through ${name} under "local"`, () =>
      Effect.gen(function*() {
        const { error, spans } = yield* failing(connect(withUserinfo("http")), "local")
        assert.include(error.message, `user:${password}@127.0.0.1:1/p`)
        assert.include(error.message, `token=${token}`)
        const request = spans.find((span) => span.attributes["http.request.method"] === "GET")
        assert.strictEqual(request!.attributes["url.query"], `token=${token}`)
      }))
  }
})

describe("an endpoint that isn't one", () => {
  for (const [name, connect] of [...sockets, ["WebKit.layerAttach", WebKit.layerAttach] as const]) {
    for (
      const [what, endpoint] of [
        ["doesn't parse", `ws://user:${password}@host:port/?token=${token}`],
        ["has no scheme", `${token}:${password}@host/?token=${token}`]
      ] as const
    ) {
      it.effect(`isn't repeated by ${name} when it ${what}`, () =>
        Effect.gen(function*() {
          const { error, shown, spans } = yield* failing(connect(endpoint), "strict")
          assert.strictEqual(error.reason._tag, "InvalidInput")
          assertNoSecret(shown)
          assert.notInclude(shown.toLowerCase(), token.toLowerCase())
          assertNoSecret(JSON.stringify(spans))
          assert.notInclude(JSON.stringify(spans).toLowerCase(), token.toLowerCase())
        }))
    }

    it.effect(`is repeated by ${name} when it doesn't parse under "local"`, () =>
      Effect.gen(function*() {
        const { error } = yield* failing(connect(`ws://host:port/?token=${token}`), "local")
        assert.include(error.message, `ws://host:port/?token=${token}`)
      }))
  }

  it.effect("names another scheme it has", () =>
    Effect.gen(function*() {
      const { error } = yield* failing(Firefox.layerConnect(withToken("http")), "strict")
      assert.include(error.message, "http: isn't one of ws:, wss:")
    }))
})

describe("the CLI's attach probe", () => {
  const probe = (endpoint: string, preset: Diagnostics.Preset) => {
    const { spans, tracer } = exporting()
    return Attach.detect(endpoint).pipe(
      Effect.provide(FetchHttpClient.layer),
      Effect.withTracer(tracer),
      Diagnostics.withPreset(preset),
      Effect.flip,
      Effect.map((error) => ({ message: error.message, spans }))
    )
  }

  for (const [what, endpoint] of [["userinfo", withUserinfo("http")], ["a token", withToken("http")]] as const) {
    it.effect(`shows no secret of ${what}`, () =>
      Effect.gen(function*() {
        const { message, spans } = yield* probe(endpoint, "strict")
        assertNoSecret(message)
        assertNoSecret(JSON.stringify(spans))
        assert.include(message, "http://127.0.0.1:1/p/json/version?token=REDACTED")
      }))
  }

  it.effect(`shows the token under "local"`, () =>
    Effect.gen(function*() {
      const { message } = yield* probe(withToken("http"), "local")
      assert.include(message, `http://127.0.0.1:1/p/json/version?token=${token}`)
    }))
})

describe("stock WebKit's list, once it stops answering", () => {
  const lost = Effect.fnUntraced(function*(preset: Diagnostics.Preset) {
    const { spans, tracer } = exporting()
    const requests: Array<string> = []
    const fetch: typeof globalThis.fetch = (input) => {
      requests.push(String(input))
      // The connection's own read and the announcement's, then a poll that fails
      return requests.length <= 2
        ? Promise.resolve(new Response(""))
        : Promise.reject(new TypeError(`No answer from ${String(input)}`))
    }
    const reason = yield* Effect.gen(function*() {
      const transport = yield* Connect.webkitInspector(withUserinfo("http"), undefined)
      // Sent from outside the connection's preset, as a caller's later operation may be
      yield* transport.send(WebKitWire.encode(1, Envelope.enable.method, undefined, undefined)).pipe(
        Diagnostics.withPreset(preset === "strict" ? "local" : "strict")
      )
      return yield* transport.closed
    }).pipe(
      Effect.scoped,
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.Fetch, fetch),
      Effect.provideService(Socket.WebSocketConstructor, refusing([])),
      Effect.withTracer(tracer),
      Diagnostics.withPreset(preset)
    )
    assert.isAbove(requests.length, 2)
    for (const request of requests) {
      assert.strictEqual(request, `http://user:${password}@127.0.0.1:1/p/?token=${token}`)
    }
    return { message: reason.message, spans }
  })

  it.live("shows no secret in the connection's loss", () =>
    Effect.gen(function*() {
      const { message, spans } = yield* lost("strict")
      assertNoSecret(message)
      assertNoSecret(JSON.stringify(spans))
      assert.include(message, "GET http://127.0.0.1:1/p/?token=REDACTED")
      assert.include(spans.map(({ exit }) => exit).join("\n"), "No answer from http://127.0.0.1:1/p/?token=REDACTED")
    }))

  it.live(`shows the whole endpoint under "local"`, () =>
    Effect.gen(function*() {
      const { message, spans } = yield* lost("local")
      assert.include(message, `127.0.0.1:1/p/?token=${token}`)
      assert.include(spans.map(({ exit }) => exit).join("\n"), `No answer from http://user:${password}@127.0.0.1:1/p/`)
    }))
})

describe("Transport.webSocket", () => {
  const url = withUserinfo("ws")

  /** An open WebSocket whose errors name its URL: its error event's, and a send's. */
  const naming = () => {
    const failures: Array<(event: Socket.WebSocketEvent) => void> = []
    const ws: Socket.WebSocketLike = {
      readyState: 1,
      addEventListener: (type, listener) => void (type === "error" && failures.push(listener)),
      removeEventListener: () => {},
      close: () => {},
      send: () => {
        throw new Error(`Can't send to ${url}`)
      }
    }
    const fail = () => {
      for (const listener of failures) listener({ message: `${url} went away` } as Socket.WebSocketEvent)
    }
    return { ws, fail }
  }

  const shows = (message: string, preset: Diagnostics.Preset) => {
    if (preset === "strict") assertNoSecret(message)
    assert.include(message, preset === "strict" ? "ws://127.0.0.1:1/p?token=REDACTED" : url)
  }

  for (const preset of ["strict", "local"] as const) {
    it.effect(`shows its URL as "${preset}" allows when it doesn't open`, () =>
      Effect.gen(function*() {
        const error = yield* Transport.webSocket(url).pipe(
          Effect.scoped,
          Effect.provideService(Socket.WebSocketConstructor, refusing([])),
          Diagnostics.withPreset(preset),
          Effect.flip
        )
        assert.strictEqual(error.reason._tag, "ConnectFailed")
        shows(error.message, preset)
      }))

    it.effect(`shows its URL as "${preset}" allows when it's lost after opening`, () =>
      Effect.gen(function*() {
        const { fail, ws } = naming()
        const transport = yield* Transport.webSocket(url).pipe(
          Effect.provideService(Socket.WebSocketConstructor, () => ws),
          Diagnostics.withPreset(preset)
        )
        fail()
        const lost = yield* transport.closed
        assert.include(lost.message, "went away")
        shows(lost.message, preset)
      }))

    it.effect(`shows its URL as "${preset}" allowed at the connect when a send fails`, () =>
      Effect.gen(function*() {
        const transport = yield* Transport.webSocket(url).pipe(
          Effect.provideService(Socket.WebSocketConstructor, () => naming().ws),
          Diagnostics.withPreset(preset)
        )
        const error = yield* transport.send("{}").pipe(
          Diagnostics.withPreset(preset === "strict" ? "local" : "strict"),
          Effect.flip
        )
        assert.include(error.message, "Can't send")
        shows(error.message, preset)
        shows((yield* transport.closed).message, preset)
      }))
  }
})

/** A credential can be in an endpoint's path, which neither preset hides, so one from a variable isn't shown at all. */
describe("an endpoint that came from a variable", () => {
  const at = (scheme: string, host = "127.7.7.7:1") => `${scheme}://${host}/PATH-SECRET?token=${token}`
  const assertNamed = (shown: string) => {
    for (const part of ["127.7.7.7", "PATH-SECRET", token]) assert.notInclude(shown, part)
    assert.include(shown, "the endpoint in REMOTE_BROWSER")
  }
  const fromVariable = Effect.provideService(EndpointSource.Variable, "REMOTE_BROWSER")

  for (
    const [name, connect] of [
      ["Chromium", Chromium.layerConnect],
      ["BiDi", Bidi.layerConnect]
    ] as const
  ) {
    it.effect(`keeps the variable's endpoint out of a rejected ${name} protocol handshake`, () =>
      Effect.gen(function*() {
        const methods: Array<string> = []
        const constructor: Socket.WebSocketConstructor["Service"] = (url) => {
          let receive: ((event: Socket.WebSocketEvent) => void) | undefined
          return {
            readyState: 1,
            addEventListener: (type, listener) => {
              if (type === "message") receive = listener
            },
            removeEventListener: () => {},
            close: () => {},
            send: (data) => {
              const { id, method } = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data))
              methods.push(method)
              const message = `Session unavailable at ${url}`
              const reply = name === "BiDi"
                ? { id, type: "error", error: "session not created", message }
                : { id, error: { code: -32000, message } }
              receive!({ data: JSON.stringify(reply) })
            }
          }
        }
        const error = yield* Layer.build(connect(at("ws"))).pipe(
          Effect.scoped,
          Effect.provideService(Socket.WebSocketConstructor, constructor),
          fromVariable,
          Effect.flip
        )
        assert.deepStrictEqual(methods, [name === "BiDi" ? "session.new" : "Browser.getVersion"])
        assertNamed(error.message)
      }))
  }

  for (const preset of ["strict", "local"] as const) {
    for (const [name, connect] of sockets) {
      it.effect(`is named by ${name}'s refused WebSocket under "${preset}"`, () =>
        Effect.gen(function*() {
          const { shown, urls } = yield* failing(connect(at("ws")), preset).pipe(fromVariable)
          assert.deepStrictEqual(urls, [at("ws")])
          assertNamed(shown)
        }))
    }
    for (const [name, connect] of lookups) {
      it.live(`is named by ${name}'s failed request under "${preset}"`, () =>
        Effect.gen(function*() {
          const { shown } = yield* failing(connect(at("http")), preset).pipe(fromVariable)
          assertNamed(shown)
        }))
    }
    for (const [name, connect] of [...sockets, ["WebKit.layerAttach", WebKit.layerAttach] as const]) {
      it.effect(`is named by ${name} when it doesn't parse or has another scheme under "${preset}"`, () =>
        Effect.gen(function*() {
          for (const endpoint of [at("ws", "127.7.7.7:port"), `${token}://127.7.7.7/PATH-SECRET`]) {
            const { shown } = yield* failing(connect(endpoint), preset).pipe(fromVariable)
            assertNamed(shown)
            assert.notInclude(shown, token.toLowerCase())
          }
        }))
    }
    it.live(`is named by the CLI's failed probe under "${preset}", with the error's code or the status`, () =>
      Effect.gen(function*() {
        const probe = (fetch: typeof globalThis.fetch) =>
          Attach.detect(at("http")).pipe(
            fromVariable,
            Effect.provide(FetchHttpClient.layer),
            Effect.provideService(FetchHttpClient.Fetch, fetch),
            Diagnostics.withPreset(preset),
            Effect.flip
          )
        const refused = yield* probe((input) =>
          Promise.reject(
            new TypeError(`fetch failed for ${String(input)}`, {
              cause: Object.assign(new Error(`connect ${String(input)}`), { code: "ECONNREFUSED" })
            })
          )
        )
        assertNamed(refused.message)
        assert.include(refused.message, "(ECONNREFUSED)")
        const missing = yield* probe(() => Promise.resolve(new Response("", { status: 404 })))
        assertNamed(missing.message)
        assert.include(missing.message, "status 404")
        const unreadable = yield* probe((input) =>
          Promise.reject(Object.defineProperty(new Error(String(input)), "cause", {
            get: () => {
              throw new Error(String(input))
            }
          }))
        )
        assertNamed(unreadable.message)
      }))
  }

  it.effect("isn't in what a lost WebSocket, a failed send, or a server's close reason says", () =>
    Effect.gen(function*() {
      const url = at("ws")
      const opened = Effect.fnUntraced(function*() {
        const listeners: Array<{ readonly type: string; readonly run: (event: Socket.WebSocketEvent) => void }> = []
        const transport = yield* Transport.webSocket(url).pipe(
          Effect.provideService(Socket.WebSocketConstructor, () => ({
            readyState: 1,
            addEventListener: (type, run) => void listeners.push({ type, run }),
            removeEventListener: () => {},
            close: () => {},
            send: () => {
              throw Object.assign(new Error(`Can't send to ${url}`), { code: "EPIPE" })
            }
          })),
          fromVariable
        )
        const emit = (type: string, event: object) => {
          for (const each of listeners) if (each.type === type) each.run(event as Socket.WebSocketEvent)
        }
        return { emit, transport }
      })
      const errored = yield* opened()
      errored.emit("error", { message: `${url} went away` })
      const closed = yield* opened()
      closed.emit("close", { code: 1008, reason: `${url} expired` })
      const sent = yield* opened()
      const failure = yield* Effect.flip(sent.transport.send("{}"))
      const lost = [errored, closed, sent].map(({ transport }) => transport.closed)
      const messages = [failure.message, ...(yield* Effect.all(lost)).map((reason) => reason.message)]
      for (const message of messages) {
        for (const part of ["127.7.7.7", "PATH-SECRET", token]) assert.notInclude(message, part)
      }
      assert.include(messages[0], "(EPIPE)")
      assert.include(messages[2], "code 1008")
    }))

  it.live("is named when stock WebKit's list stops answering", () =>
    Effect.gen(function*() {
      let requests = 0
      const reason = yield* Effect.gen(function*() {
        const transport = yield* Connect.webkitInspector(at("http"), undefined)
        yield* transport.send(WebKitWire.encode(1, Envelope.enable.method, undefined, undefined))
        return yield* transport.closed
      }).pipe(
        Effect.scoped,
        Effect.provide(FetchHttpClient.layer),
        Effect.provideService(FetchHttpClient.Fetch, (input) =>
          ++requests <= 2
            ? Promise.resolve(new Response(""))
            : Promise.reject(new TypeError(`No answer from ${String(input)}`))),
        Effect.provideService(Socket.WebSocketConstructor, refusing([])),
        fromVariable
      )
      assertNamed(reason.message)
    }))
})
