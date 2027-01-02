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
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Layer from "effect/Layer"
import * as Logger from "effect/Logger"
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

  /** A WebSocket that opens, and answers each command as `answer` says: with messages, or with its close. */
  const answering =
    (
      answer: (
        command: { readonly id: number; readonly method: string },
        url: string
      ) => ReadonlyArray<string> | { readonly code: number; readonly reason: string }
    ): Socket.WebSocketConstructor["Service"] =>
    (url) => {
      const listeners = new Map<string, (event: Socket.WebSocketEvent) => void>()
      return {
        readyState: 1,
        addEventListener: (type, listener) => void listeners.set(type, listener),
        removeEventListener: () => {},
        close: () => {},
        send: (data) => {
          const answered = answer(JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data)), url)
          if ("code" in answered) return listeners.get("close")!(answered as unknown as Socket.WebSocketEvent)
          for (const data of answered) listeners.get("message")!({ data })
        }
      }
    }
  const connecting = (
    layer: Layer.Layer<Browser.Browser, Browser.BrowserError, Socket.WebSocketConstructor>,
    constructor: Socket.WebSocketConstructor["Service"]
  ) =>
    Layer.build(layer).pipe(
      Effect.scoped,
      Effect.provideService(Socket.WebSocketConstructor, constructor),
      Effect.flip
    )
  const handshakes = {
    Chromium: {
      connect: Chromium.layerConnect,
      method: "Browser.getVersion",
      accepted: {
        protocolVersion: "1.3",
        product: "Chrome/155",
        revision: "r",
        userAgent: "Chrome",
        jsVersion: "15"
      },
      later: "Target.setDiscoverTargets",
      rejection: (id: number, message: string) => ({ id, error: { code: -32000, message } })
    },
    BiDi: {
      connect: Bidi.layerConnect,
      method: "session.new",
      accepted: {
        sessionId: "s",
        capabilities: {
          acceptInsecureCerts: false,
          browserName: "firefox",
          browserVersion: "158.0",
          platformName: "linux",
          setWindowRect: true,
          userAgent: "Firefox"
        }
      },
      later: "session.subscribe",
      rejection: (id: number, message: string, error = "session not created") => ({ id, type: "error", error, message })
    }
  } as const

  for (const name of ["Chromium", "BiDi"] as const) {
    const { accepted, connect, later, method, rejection } = handshakes[name]
    const accept = (id: number) => JSON.stringify({ id, result: accepted, ...(name === "BiDi" && { type: "success" }) })

    it.effect(`keeps the variable's endpoint out of a rejected ${name} protocol handshake`, () =>
      Effect.gen(function*() {
        const methods: Array<string> = []
        const refuse = answering(({ id, method }, url) => {
          methods.push(method)
          return [JSON.stringify(rejection(id, `Session unavailable at ${url}`))]
        })
        const error = yield* connecting(connect(at("ws")), refuse).pipe(fromVariable)
        assert.deepStrictEqual(methods, [method])
        assertNamed(error.message)
        assert.include(
          error.message,
          `rejected ${method}: Unrecognized (${name === "BiDi" ? "session not created" : -32000})`
        )
        // Any other endpoint keeps the browser's own words
        const plain = yield* connecting(connect(at("ws")), refuse)
        assert.include(plain.message, `Session unavailable at ${at("ws")}`)
      }))

    it.effect(`keeps it out of ${name}'s refusal of what follows the handshake as it connects`, () =>
      Effect.gen(function*() {
        const error = yield* connecting(
          connect(at("ws")),
          answering((command, url) => [
            command.method === method ? accept(command.id) : JSON.stringify(rejection(command.id, `No ${url}`))
          ])
        ).pipe(fromVariable)
        assertNamed(error.message)
        assert.include(error.message, `rejected ${later}`)
      }))

    for (
      const [what, answer, says] of [
        ["isn't JSON", (_: number, url: string) => `403 at ${url}`, "The browser sent a malformed message"],
        [
          "doesn't decode",
          (id: number, url: string) =>
            JSON.stringify({ id, type: "success", result: { product: [url], capabilities: url, sessionId: [url] } }),
          "with what doesn't decode"
        ]
      ] as const
    ) {
      it.effect(`keeps it out of ${name}'s handshake when the answer ${what}`, () =>
        Effect.gen(function*() {
          const error = yield* connecting(
            connect(at("ws")),
            answering(({ id }, url) => [answer(id, url)])
          ).pipe(fromVariable)
          assertNamed(error.message)
          assert.include(error.message, says)
        }))
    }

    it.effect(`says the code ${name}'s WebSocket closed with during the handshake, not the reason`, () =>
      Effect.gen(function*() {
        const error = yield* connecting(
          connect(at("ws")),
          answering((_, url) => ({ code: 1008, reason: `No ${url}` }))
        ).pipe(fromVariable)
        assertNamed(error.message)
        assert.include(error.message, "The WebSocket closed with code 1008")
      }))
  }

  it.effect("shows a BiDi error code only when the protocol defines it, and none of an error without an id", () =>
    Effect.gen(function*() {
      const refused = (reply: (id: number, url: string) => object) =>
        connecting(Bidi.layerConnect(at("ws")), answering(({ id }, url) => [JSON.stringify(reply(id, url))])).pipe(
          fromVariable
        )
      const coded = yield* refused((id, url) => handshakes.BiDi.rejection(id, "", `denied ${url}`))
      assertNamed(coded.message)
      assert.include(coded.message, "rejected session.new: Unrecognized)")
      const unsupported = yield* refused((id, url) => handshakes.BiDi.rejection(id, url, "unknown command"))
      assertNamed(unsupported.message)
      assert.include(unsupported.message, "doesn't support session.new")
      assertNamed((yield* refused((_, url) => ({ id: null, type: "error", error: url, message: url }))).message)
    }))

  it.effect("keeps the advice for Firefox's one session, without Firefox's words", () =>
    Effect.gen(function*() {
      const error = yield* connecting(
        Firefox.layerConnect(at("ws")),
        answering(({ id }, url) => [
          JSON.stringify(handshakes.BiDi.rejection(id, `Maximum number of active sessions at ${url}`))
        ])
      ).pipe(fromVariable)
      assertNamed(error.message)
      assert.notInclude(error.message, "Maximum number")
      assert.include(error.message, "Firefox allows one WebDriver BiDi session at a time")
    }))

  /** Stock WebKit's inspector server with pages whose WebSockets answer as given; what connecting showed. */
  const inspecting = Effect.fnUntraced(function*(constructor: Socket.WebSocketConstructor["Service"], pages = 1) {
    const list = Array.from(
      { length: pages },
      (_, index) =>
        `<input onclick="window.open('Main.html?ws=' + window.location.host + '/socket/1/${index + 1}/WebPage')">`
    ).join("")
    const logged: Array<string> = []
    const exit = yield* Effect.gen(function*() {
      yield* Layer.build(WebKit.layerAttach(at("http")))
      // The page's target is set up apart from the connection
      yield* Effect.sleep("100 millis")
    }).pipe(
      Effect.scoped,
      Effect.provideService(
        FetchHttpClient.Fetch,
        () =>
          Promise.resolve(
            new Response(list)
          )
      ),
      Effect.provideService(Socket.WebSocketConstructor, constructor),
      Effect.provide(
        Logger.layer([Logger.make(({ cause, message }) => void logged.push(inspect({ cause, message })))])
      ),
      fromVariable,
      Effect.exit
    )
    return { exit, logged }
  })
  const targetCreated = JSON.stringify({
    method: "Target.targetCreated",
    params: { targetInfo: { targetId: "page-1", type: "page" } }
  })

  it.live("says nothing of what a stock WebKit page's WebSocket refuses while it connects", () =>
    Effect.gen(function*() {
      const refused: Array<string> = []
      const { exit, logged } = yield* inspecting((url, options) => {
        const ws = answering(({ id, method }) => {
          refused.push(method)
          return [JSON.stringify({ id, error: { code: -32000, message: `No ${url}` } })]
        })(url, options)
        return {
          ...ws,
          addEventListener: (type, listener, options) => {
            ws.addEventListener(type, listener, options)
            if (type === "message") queueMicrotask(() => listener({ data: targetCreated }))
          }
        }
      })
      assert.isTrue(Exit.isSuccess(exit))
      assert.include(refused, "Target.setPauseOnStart")
      assert.include(refused, "Target.sendMessageToTarget")
      assert.deepStrictEqual(logged, [])
    }))

  it.live("keeps it out of stock WebKit's handshake when a page's message isn't JSON", () =>
    Effect.gen(function*() {
      const { exit, logged } = yield* inspecting((url, options) => {
        const ws = answering(() => [])(url, options)
        if (url.includes("/1/1/")) {
          return {
            ...ws,
            addEventListener: (type, listener, options) => {
              ws.addEventListener(type, listener, options)
              if (type === "message") listener({ data: `403 at ${url}` })
            }
          }
        }
        // The second page opens later, and the handshake waits for it
        const second = {
          ...ws,
          readyState: 0,
          addEventListener: (type: string, listener: (event: Socket.WebSocketEvent) => void) => {
            if (type !== "open") return
            setTimeout(() => {
              second.readyState = 1
              listener({} as Socket.WebSocketEvent)
            }, 50)
          }
        }
        return second
      }, 2)
      assert.isTrue(Exit.isFailure(exit))
      if (Exit.isFailure(exit)) {
        const shown = (Cause.squash(exit.cause) as Error).message
        assertNamed(shown)
        assert.include(shown, "The browser sent a malformed message")
      }
      assert.deepStrictEqual(logged, [])
    }))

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
