/** Decision constructors produce Effects whose results are ordinary, branded decisions. */
import { assert, describe, it } from "@effect/vitest"
import {
  AutoResolution,
  Browser,
  Diagnostics,
  Dialog,
  FileChooser,
  FileInput,
  FilePath,
  NetworkRequest,
  NetworkResponse,
  type Page,
  Route,
  type UserContext
} from "@usestrider/browser"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Headers from "effect/http/Headers"
import * as HttpBody from "effect/http/HttpBody"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientError from "effect/http/HttpClientError"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Logger from "effect/Logger"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import { TestClock } from "effect/testing"
import * as http from "node:http"
import { gzipSync } from "node:zlib"
import * as Adapter from "../src/internal/adapter.ts"
import * as BrowserImpl from "../src/internal/browser.ts"
import * as Fake from "../src/internal/fake.ts"
import * as Handles from "../src/internal/handles.ts"
import * as RouteDecision from "../src/internal/routeDecision.ts"

/** Observes the decisions sent by the real route fold to a deterministic adapter. */
const routed = (
  refuse: (decision: Adapter.Decision) => string | undefined = () => undefined,
  headers: Headers.Input = { "x-one": "1", "x-two": "2" },
  requestBody?: Uint8Array,
  launch: "attached" | "launched" | UserContext.Options = "launched"
) => {
  let send!: Adapter.Sink
  let interceptScope: Scope.Scope | undefined
  const calls: Array<Adapter.Decision> = []
  const work = { bodyReads: 0, cookieReads: 0, cookieWrites: 0 }
  const done = Deferred.makeUnsafe<void>()
  const connect = (sink: Adapter.Sink) => {
    send = sink
    return Fake.connect([], {
      info: new Browser.Info(Fake.info),
      capabilities: new Browser.CapabilitySet({
        entries: Fake.capabilities.map((entry) =>
          entry.name === "interception.auth" ? { ...entry, status: "supported", limitations: [] } : entry
        )
      })
    })(sink).pipe(Effect.map((adapter): Adapter.AdapterConnection => ({
      ...adapter,
      declare: (scope, declaration) =>
        adapter.declare(scope, declaration).pipe(
          Effect.tap(() =>
            declaration._tag === "Intercept"
              ? Effect.scope.pipe(Effect.tap((scope) =>
                Effect.sync(() => {
                  interceptScope = scope
                })
              ))
              : Effect.void
          )
        ),
      pausedRequestBody: () =>
        Effect.sync(() => {
          work.bodyReads++
          return Option.fromUndefinedOr(requestBody)
        }),
      cookies: (context) =>
        Effect.suspend(() => {
          work.cookieReads++
          return adapter.cookies(context)
        }),
      setCookies: (context, cookies) =>
        Effect.suspend(() => {
          work.cookieWrites++
          return adapter.setCookies(context, cookies)
        }),
      resolve: (_obligation: Adapter.ObligationId, decision: Adapter.Decision) => {
        calls.push(decision)
        const hint = refuse(decision)
        return hint !== undefined
          ? Effect.fail(
            new Adapter.AdapterError({
              reason: { _tag: "Unsupported", capability: "interception.continueUrl", hint }
            })
          )
          : Deferred.succeed(done, undefined).pipe(Effect.asVoid)
      }
    })))
  }
  const connection = typeof launch === "string"
    ? BrowserImpl.layer(connect, launch === "launched" ? true : undefined)
    : BrowserImpl.layerLaunched(Fake.info.product, launch, () => undefined, connect)
  const pause = Effect.fnUntraced(function*(
    page: Page.Page,
    url = "https://example.com/original",
    method: NetworkRequest.NetworkRequest["method"] = requestBody === undefined ? "GET" : "POST",
    phase: "request" | "response" = "request"
  ) {
    yield* send({
      _tag: "ObligationOpened",
      obligation: "request-contract" as Adapter.ObligationId,
      subject: {
        _tag: "PausedRequest",
        phase,
        response: phase === "request" ? Option.none() : Option.some(
          new NetworkResponse.NetworkResponse({
            hop: "Q1.0" as NetworkRequest.HopId,
            url: url as NetworkRequest.NetworkRequest["url"],
            status: 200 as NetworkResponse.StatusCode,
            statusText: "OK",
            httpVersion: Option.none(),
            serverAddress: Option.none(),
            securityDetails: Option.none(),
            headerFields: [],
            headers: Headers.empty,
            servedBy: "network",
            at: Adapter.now()
          })
        ),
        challenge: Option.none(),
        request: new NetworkRequest.NetworkRequest({
          hop: "Q1.0" as NetworkRequest.HopId,
          method,
          url: url as NetworkRequest.NetworkRequest["url"],
          headerFields: [],
          headers: Headers.fromInput(headers),
          resourceType: "fetch",
          cause: Option.none(),
          initiator: { _tag: "Document", navigable: Handles.page(page).entry.id, navigation: Option.none() },
          wallTime: 0,
          at: Adapter.now()
        })
      }
    })
    yield* Deferred.await(done)
    return calls
  })
  const interceptFinalizers = () => {
    const state = interceptScope?.state
    return state?._tag === "Open" ? state.finalizers?.size ?? Number(state.finalizer !== undefined) : 0
  }
  return { connection, pause, calls, work, interceptFinalizers }
}

describe("Route.fetch", () => {
  const original = "https://example.com/original"
  const bodyText = (request: HttpClientRequest.HttpClientRequest) => {
    assert(request.body._tag === "Uint8Array")
    return new TextDecoder().decode(request.body.body)
  }
  const run = (
    fixture: ReturnType<typeof routed>,
    client: HttpClient.HttpClient,
    check: (
      paused: Route.RequestPhase,
      context: UserContext.UserContext
    ) => Effect.Effect<void, unknown, Scope.Scope | HttpClient.HttpClient | Browser.Browser>,
    options?: UserContext.Options | "default",
    fallthrough?: (request: HttpClientRequest.HttpClientRequest) => HttpClientRequest.HttpClientRequest
  ) =>
    Effect.scoped(Effect.gen(function*() {
      const context = options === "default"
        ? yield* Effect.flatMap(Browser.Browser, (browser) => browser.defaultContext.control)
        : yield* Browser.newContext(options)
      const page = yield* context.newPage
      const checked = yield* Deferred.make<void, unknown>()
      const route = yield* page.route(original, (paused) =>
        // Route handlers report failures and fall through. Forward the full result to the test as well.
        Deferred.into(
          Effect.suspend(() => check(paused, context)),
          checked
        ).pipe(Effect.andThen(Route.abort())))
      if (fallthrough !== undefined) yield* page.route(original, () => Route.fallthroughWith(fallthrough))
      assert.deepStrictEqual(yield* fixture.pause(page, original), [{ _tag: "Fail", error: "failed" }])
      yield* Deferred.await(checked)
      assert.strictEqual(yield* route.hits, 1)
    })).pipe(Effect.provide(fixture.connection), Effect.provideService(HttpClient.HttpClient, client))

  it.effect("sends the intercepted bytes on a separate request and leaves the browser decision to the handler", () => {
    const fixture = routed(undefined, { "content-type": "application/octet-stream" }, new Uint8Array([0, 255, 42]))
    const client = HttpClient.make((request, url) => {
      assert.deepStrictEqual(fixture.calls, [])
      assert.strictEqual(url.href, original)
      assert.strictEqual(request.method, "POST")
      assert.strictEqual(request.headers["content-type"], "application/octet-stream")
      assert(request.body._tag === "Uint8Array")
      assert.deepStrictEqual(request.body.body, new Uint8Array([0, 255, 42]))
      return Effect.succeed(HttpClientResponse.fromWeb(request, new Response("host response")))
    })
    return run(fixture, client, (paused) =>
      Effect.gen(function*() {
        const response = yield* Route.fetch(paused)
        assert.strictEqual(yield* response.text, "host response")
        assert.deepStrictEqual(fixture.calls, [])
        assert.strictEqual(fixture.work.bodyReads, 1)
      }))
  })

  it.effect("applies overrides to the effective request, preserves the body on 307 and drops it on 303", () => {
    const fixture = routed(undefined, {}, new TextEncoder().encode("browser"))
    const seen: Array<unknown> = []
    const client = HttpClient.make((request, url) => {
      seen.push([
        url.pathname,
        request.method,
        request.headers["x-host-only"],
        request.body._tag === "Empty" ? undefined : bodyText(request),
        request.headers["content-length"]
      ])
      const response = url.pathname === "/override"
        ? new Response(null, { status: 307, headers: { location: "./preserve" } })
        : url.pathname === "/preserve"
        ? new Response(null, { status: 303, headers: { location: "/finish" } })
        : new Response(null, { status: 204 })
      return Effect.succeed(HttpClientResponse.fromWeb(request, response))
    })
    return run(
      fixture,
      client,
      (paused) =>
        Effect.gen(function*() {
          const response = yield* Route.fetch(paused, {
            change: (request) => {
              assert.strictEqual(bodyText(request), "earlier route")
              return request.pipe(
                HttpClientRequest.setUrl("https://example.com/override"),
                HttpClientRequest.setMethod("PUT"),
                HttpClientRequest.setHeader("x-host-only", "yes"),
                HttpClientRequest.bodyText("host")
              )
            }
          })
          assert.strictEqual(response.status, 204)
          assert.deepStrictEqual(seen, [
            ["/override", "PUT", "yes", "host", "4"],
            ["/preserve", "PUT", "yes", "host", "4"],
            ["/finish", "GET", "yes", undefined, undefined]
          ])
        }),
      undefined,
      HttpClientRequest.bodyText("earlier route")
    )
  })

  it.effect("stores each redirect cookie and prepares the next hop against its own URL", () => {
    const fixture = routed(undefined, { cookie: "browser=stale", authorization: "Bearer original-origin" })
    const seen: Array<unknown> = []
    const client = HttpClient.make((request, url) => {
      seen.push([url.href, request.headers.cookie?.split("; ").sort(), request.headers.authorization])
      const response = url.href === original
        ? new Response(null, {
          status: 302,
          headers: [
            ["location", "/app/next"],
            ["set-cookie", "session=root; Path=/; HttpOnly"],
            ["set-cookie", "session=app; Path=/app"]
          ]
        })
        : url.hostname === "example.com"
        ? new Response(null, { status: 302, headers: { location: "https://other.example.net/final" } })
        : new Response(null, { status: 204 })
      return Effect.succeed(HttpClientResponse.fromWeb(request, response))
    })
    return run(fixture, client, (paused, context) =>
      Effect.gen(function*() {
        const other = yield* Browser.newContext()
        yield* context.cookies.set({
          name: "destination",
          value: "yes",
          scope: { url: "https://other.example.net/final" }
        })
        const response = yield* Route.fetch(paused, { change: HttpClientRequest.setHeader("cookie", "explicit=first") })
        assert.strictEqual(response.status, 204)
        assert.deepStrictEqual(seen, [
          [original, ["explicit=first"], "Bearer original-origin"],
          ["https://example.com/app/next", ["session=app", "session=root"], "Bearer original-origin"],
          ["https://other.example.net/final", ["destination=yes"], undefined]
        ])
        assert.deepStrictEqual(yield* other.cookies.list, [])
      }))
  })

  const credentials = {
    origin: "https://example.com:443",
    username: "test-user",
    password: Redacted.make("test-password")
  }

  it.effect("answers a Basic challenge in scope and drops credentials on a cross-origin redirect", () => {
    const fixture = routed()
    const seen: Array<unknown> = []
    const accepted = `Basic ${btoa("test-user:test-password")}`
    const client = HttpClient.make((request, url) => {
      seen.push([url.origin, request.headers.authorization])
      const response = url.origin === "https://example.com" && request.headers.authorization === accepted
        ? new Response(null, { status: 302, headers: { location: "https://example.com:8443/challenge" } })
        : new Response(null, { status: 401, headers: { "www-authenticate": "Basic realm=\"test\"" } })
      return Effect.succeed(HttpClientResponse.fromWeb(request, response))
    })
    return run(fixture, client, (paused) =>
      Effect.gen(function*() {
        const response = yield* Route.fetch(paused)
        assert.strictEqual(response.status, 401)
        assert.deepStrictEqual(seen, [
          ["https://example.com", undefined],
          ["https://example.com", accepted],
          ["https://example.com:8443", undefined]
        ])
      }), { httpCredentials: credentials })
  })

  it.effect("refuses a client that rewrites the destination of a credential exchange", () => {
    const fixture = routed()
    const seen: Array<string> = []
    const client = HttpClient.make((request, url) => {
      seen.push(url.href)
      return Effect.succeed(HttpClientResponse.fromWeb(
        request,
        new Response(null, { status: 401, headers: { "www-authenticate": "Basic realm=\"test\"" } })
      ))
    }).pipe(HttpClient.mapRequest((request) =>
      request.headers.authorization === undefined
        ? request
        : HttpClientRequest.setUrl(request, "https://other.example.net/challenge")
    ))
    return run(fixture, client, (paused) =>
      Effect.gen(function*() {
        const error = yield* Route.fetch(paused).pipe(Effect.flip)
        assert(Route.isRouteError(error) && error.reason._tag === "InvalidInput")
        assert.deepStrictEqual(seen, [original])
      }), { httpCredentials: credentials })
  })

  for (
    const [label, url, status, header, challenge] of [
      [
        "website challenge at another port",
        "https://example.com:8443/challenge",
        401,
        "www-authenticate",
        "Basic realm=\"test\""
      ],
      ["proxy challenge", original, 407, "proxy-authenticate", "Basic realm=\"test\""],
      ["Digest challenge", original, 401, "www-authenticate", "Digest realm=\"includes, Basic realm\", nonce=\"123\""]
    ] as const
  ) {
    it.effect(`withholds website credentials from a ${label}`, () => {
      const fixture = routed()
      const sent: Array<ReadonlyArray<string | undefined>> = []
      const client = HttpClient.make((request) => {
        sent.push([request.headers.authorization, request.headers["proxy-authorization"]])
        return Effect.succeed(HttpClientResponse.fromWeb(
          request,
          new Response(null, { status, headers: { [header]: challenge } })
        ))
      })
      return run(fixture, client, (paused) =>
        Effect.gen(function*() {
          const response = yield* Route.fetch(paused, { change: HttpClientRequest.setUrl(url) })
          assert.strictEqual(response.status, status)
          assert.deepStrictEqual(sent, [[undefined, undefined]])
        }), { httpCredentials: credentials })
    })
  }

  for (
    const [name, options] of [
      ["proxy", { proxy: { server: "http://proxy.example.test:8080" } }],
      ["TLS", { acceptInsecureCerts: true }]
    ] as const
  ) {
    it.effect(`refuses an unsupported context ${name} policy before sending`, () => {
      const fixture = routed()
      let sent = 0
      const client = HttpClient.make((request) => {
        sent++
        return Effect.succeed(HttpClientResponse.fromWeb(request, new Response()))
      })
      return run(fixture, client, (paused) =>
        Effect.gen(function*() {
          const error = yield* Route.fetch(paused).pipe(Effect.flip)
          assert(Route.isRouteError(error))
          assert.strictEqual(error.reason._tag, "Unsupported")
          assert.strictEqual(sent, 0)
        }), options)
    })
  }

  for (
    const [label, maxRedirects, last, expectedStatus, expectedRequests] of [
      ["zero returns the first response", 0, 1, 302, 1],
      ["default follows twenty redirects", undefined, 20, 204, 21],
      ["default refuses a twenty-first redirect", undefined, 21, undefined, 21]
    ] as const
  ) {
    it.effect(label, () => {
      const fixture = routed()
      let sent = 0
      const client = HttpClient.make((request) => {
        const hop = sent++
        const response = hop < last
          ? new Response(null, { status: 302, headers: { location: `/hop-${hop + 1}` } })
          : new Response(null, { status: 204 })
        return Effect.succeed(HttpClientResponse.fromWeb(request, response))
      })
      return run(fixture, client, (paused) =>
        Effect.gen(function*() {
          const response = Route.fetch(paused, maxRedirects === undefined ? undefined : { maxRedirects })
          if (expectedStatus === undefined) {
            assert(Route.isRouteError(yield* response.pipe(Effect.flip)))
          } else {
            assert.strictEqual((yield* response).status, expectedStatus)
          }
          assert.strictEqual(sent, expectedRequests)
        }))
    })
  }

  it.effect("cancels an unread decoded response when the fetch scope closes", () => {
    const fixture = routed()
    const source = new Response("unread", { headers: { "content-encoding": "gzip", "content-length": "26" } })
    let signal: AbortSignal | undefined
    const client = HttpClient.make((request, _url, abort) => {
      signal = abort
      return Effect.succeed(HttpClientResponse.fromWeb(request, source))
    })
    return run(fixture, client, (paused) =>
      Effect.gen(function*() {
        yield* Effect.scoped(Effect.gen(function*() {
          const response = yield* Route.fetch(paused)
          assert.strictEqual(response.status, 200)
          assert.isUndefined(response.pipe((current) => current.headers["content-encoding"]))
          assert.isUndefined(response.headers["content-length"])
          assert.isFalse(source.bodyUsed)
          assert.isFalse(signal?.aborted)
        }))
        assert.isTrue(signal?.aborted)
        assert.deepStrictEqual(fixture.calls, [])
      }))
  })

  it.effect("returns a transport failure without retrying", () => {
    const fixture = routed()
    const failure = new HttpClientError.HttpClientError({
      reason: new HttpClientError.TransportError({ request: HttpClientRequest.get(original) })
    })
    let sent = 0
    const client = HttpClient.make(() => {
      sent++
      return Effect.fail(failure)
    })
    return run(fixture, client, (paused) =>
      Effect.gen(function*() {
        assert.strictEqual(yield* Route.fetch(paused).pipe(Effect.flip), failure)
        assert.strictEqual(sent, 1)
      }))
  })

  it.effect("closing the route interrupts the host exchange and releases the browser request", () => {
    const fixture = routed()
    return Effect.gen(function*() {
      const entered = yield* Deferred.make<AbortSignal>()
      const client = HttpClient.make((_request, _url, signal) =>
        Deferred.succeed(entered, signal).pipe(Effect.andThen(Effect.never))
      )
      const scope = yield* Scope.fork(yield* Effect.scope)
      const page = yield* Browser.newPage()
      yield* page.route(original, (paused) => Route.fetch(paused).pipe(Effect.andThen(Route.abort()))).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
        Scope.provide(scope)
      )
      const deciding = yield* fixture.pause(page, original).pipe(Effect.forkChild)
      const signal = yield* Deferred.await(entered)
      assert.isFalse(signal.aborted)
      yield* Scope.close(scope, Exit.void)
      assert.deepStrictEqual(yield* Fiber.join(deciding), [{ _tag: "Continue", overrides: Option.none() }])
      assert.isTrue(signal.aborted)
    }).pipe(Effect.provide(fixture.connection))
  })

  it.effect("releases a response at the decision and refuses to fetch from an expired handle", () => {
    const fixture = routed()
    let paused: Route.RequestPhase | undefined
    let signal: AbortSignal | undefined
    const client = HttpClient.make((request, _url, abort) => {
      signal = abort
      return Effect.succeed(HttpClientResponse.fromWeb(request, new Response("unread")))
    })
    return Effect.gen(function*() {
      const page = yield* Browser.newPage()
      let baseline: number
      yield* page.route(original, (request) =>
        Effect.gen(function*() {
          paused = request
          assert.strictEqual(fixture.interceptFinalizers(), baseline)
          const fetch = Route.fetch(request)
          assert.strictEqual(fixture.interceptFinalizers(), baseline)
          yield* fetch
          assert.isFalse(signal?.aborted)
          assert.strictEqual(fixture.interceptFinalizers(), baseline + 1)
          yield* Route.fetch(request)
          assert.strictEqual(fixture.interceptFinalizers(), baseline + 1)
          return yield* Route.abort()
        }))
      baseline = fixture.interceptFinalizers()
      assert.isAbove(baseline, 0)
      assert.deepStrictEqual(yield* fixture.pause(page, original), [{ _tag: "Fail", error: "failed" }])
      assert.isTrue(signal?.aborted)
      assert.strictEqual(fixture.interceptFinalizers(), baseline)
      assert(paused !== undefined)
      const error = yield* Route.fetch(paused).pipe(Effect.flip)
      assert(Route.isRouteError(error) && error.reason._tag === "InvalidInput")
    }).pipe(Effect.provide(fixture.connection), Effect.provideService(HttpClient.HttpClient, client))
  })

  for (
    const [label, launch] of [
      ["attached", "attached"],
      ["proxied launch", { proxy: { server: "http://proxy.example.test:8080" } }],
      ["launch accepting untrusted certificates", { acceptInsecureCerts: true }]
    ] as const
  ) {
    it.effect(`refuses the default context of an ${label} before host I/O`, () => {
      const fixture = routed(undefined, undefined, undefined, launch)
      const client = HttpClient.make(() => Effect.die("the transport was called"))
      return run(fixture, client, (paused) =>
        Effect.gen(function*() {
          const error = yield* Route.fetch(paused).pipe(Effect.flip)
          assert(Route.isRouteError(error) && error.reason._tag === "Unsupported")
          assert.strictEqual(error.reason.capability, "interception.fetch.networkPolicy")
          assert.strictEqual(fixture.work.bodyReads, 0)
        }), "default")
    })
  }

  it.effect("configures real Fetch to expose every redirect and synchronizes the loopback cookies", () =>
    Effect.gen(function*() {
      const seen: Array<readonly [string | undefined, string | undefined]> = []
      const origin = yield* Effect.acquireRelease(
        Effect.callback<{ server: http.Server; origin: string }>((resume) => {
          const server = http.createServer((request, response) => {
            seen.push([request.url, request.headers.cookie])
            if (request.url === "/login?mode=unit") {
              response.writeHead(302, {
                location: "./next?mode=manual",
                "set-cookie": ["same=root; Path=/; HttpOnly", "same=next; Path=/next"]
              }).end()
            } else {
              response.end("done")
            }
          })
          server.listen(0, "127.0.0.1", () => {
            const address = server.address()
            assert(address !== null && typeof address === "object")
            resume(Effect.succeed({ server, origin: `http://127.0.0.1:${address.port}` }))
          })
        }),
        ({ server }) =>
          Effect.callback<void>((resume) => {
            server.closeAllConnections()
            server.close(() => resume(Effect.void))
          })
      ).pipe(Effect.map(({ origin }) => origin))
      const client = yield* HttpClient.HttpClient
      yield* run(routed(), client, (paused) =>
        Effect.gen(function*() {
          const change = HttpClientRequest.setUrl(`${origin}/login?mode=unit`)
          const first = yield* Route.fetch(paused, { change, maxRedirects: 0 })
          assert.strictEqual(first.status, 302)
          assert.deepStrictEqual(seen, [["/login?mode=unit", undefined]])
          const final = yield* Route.fetch(paused, { change })
          assert.strictEqual(yield* final.text, "done")
          assert.deepStrictEqual(seen.slice(1), [
            ["/login?mode=unit", "same=root"],
            ["/next?mode=manual", "same=next; same=root"]
          ])
        }))
    }).pipe(Effect.provide(FetchHttpClient.layer)))

  it.effect("follows a redirect to the exact query its Location gives", () => {
    const fixture = routed()
    const destination = "https://example.com/file?download&name=a%20b&signature=x~y%2Fz"
    const initial = `${original}?prior=discard#old`
    const requested: Array<string> = []
    const client = HttpClient.make((request, url) =>
      Effect.sync(() => {
        requested.push(url.href)
        return HttpClientResponse.fromWeb(
          request,
          url.href === initial
            ? new Response(null, { status: 307, headers: { location: destination } })
            : new Response("done")
        )
      })
    )
    return run(fixture, client, (paused) =>
      Effect.gen(function*() {
        yield* Route.fetch(paused, {
          change: (request) =>
            request.pipe(HttpClientRequest.setUrlParam("prior", "discard"), HttpClientRequest.setHash("old"))
        })
        assert.deepStrictEqual(requested, [initial, destination])
      }))
  })

  const proto = (): Record<string, string> => Object.fromEntries([["__proto__", "value"]])
  for (
    const [tag, register] of [
      [
        "ContinueResponse",
        (page: Page.Page) => page.route(original, () => Route.continueWith({ headers: proto() }), { phase: "response" })
      ],
      [
        "Fulfill",
        (page: Page.Page) =>
          page.route(original, () => Route.fulfill(HttpServerResponse.text("ok", { headers: proto() })))
      ]
    ] as const
  ) {
    it.effect(`keeps a header named __proto__ in a ${tag} decision`, () => {
      const fixture = routed()
      return Effect.gen(function*() {
        const page = yield* Browser.newPage()
        yield* register(page)
        const phase = tag === "ContinueResponse" ? "response" : "request"
        const [decision] = yield* fixture.pause(page, original, "GET", phase)
        assert(decision?._tag === tag)
        const headers = decision._tag === "Fulfill" ? decision.headers : Option.getOrThrow(decision.headers)
        assert.deepStrictEqual(Object.entries(headers).filter(([name]) => name === "__proto__"), [
          ["__proto__", "value"]
        ])
      }).pipe(Effect.provide(fixture.connection))
    })
  }

  it.effect("normalizes a __proto__ header overriding a raw response's as it does other headers", () => {
    const fixture = routed()
    return Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const raw = new Response(null, { headers: [["__proto__", "inner"], ["x-other", "inner"]] })
      const headers = Object.fromEntries([["__proto__", "  outer  "], ["x-other", "  outer  "]])
      yield* page.route(original, () => Route.fulfill(HttpServerResponse.raw(raw, { status: 103, headers })))
      const [decision] = yield* fixture.pause(page, original)
      assert(decision?._tag === "Fulfill")
      assert.strictEqual(decision.status, 103)
      assert.strictEqual(decision.headers["x-other"], "outer")
      assert.strictEqual(decision.headers["__proto__"], "outer")
    }).pipe(Effect.provide(fixture.connection))
  })

  it.effect("refuses an invalid __proto__ header value as it does under another name", () => {
    const decided = (name: string) => {
      const fixture = routed()
      return Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const headers = Object.fromEntries([[name, "a\nb"]])
        yield* page.route(original, () => Route.fulfill(HttpServerResponse.text("ok", { headers })))
        const [decision] = yield* fixture.pause(page, original)
        return decision
      }).pipe(Effect.scoped, Effect.provide(fixture.connection))
    }
    return Effect.gen(function*() {
      const other = yield* decided("x-other")
      assert.notStrictEqual(other?._tag, "Fulfill")
      assert.deepStrictEqual(yield* decided("__proto__"), other)
    })
  })

  it.effect("keeps the bytes and headers of a client that returns a still-encoded response", () => {
    const fixture = routed()
    const bytes = Uint8Array.from(gzipSync("encoded by the server"))
    const source = new Response(bytes, {
      headers: { "content-encoding": "gzip", "content-length": String(bytes.length) }
    })
    const client = HttpClient.make((request) => Effect.succeed(HttpClientResponse.fromWeb(request, source)))
    const options = { maxRedirects: 0, responseBodyEncoding: "encoded" } as const
    return Effect.gen(function*() {
      const page = yield* Browser.newPage()
      yield* page.route(original, (paused) =>
        Route.fetch(paused, options).pipe(
          Effect.flatMap((response) => {
            assert.isFalse(source.bodyUsed)
            return Route.fulfill(HttpServerResponse.fromClientResponse(response))
          })
        ))
      const [decision] = yield* fixture.pause(page, original)
      assert(decision?._tag === "Fulfill")
      assert.strictEqual(decision.headers["content-encoding"], "gzip")
      assert.strictEqual(decision.headers["content-length"], String(bytes.length))
      assert.deepStrictEqual(decision.body, bytes)
    }).pipe(Effect.provide(fixture.connection), Effect.provideService(HttpClient.HttpClient, client))
  })

  it.effect("continues without retaining the paused handle or installing fetch cleanup", () => {
    const fixture = routed()
    return Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      let paused: Route.RequestPhase | undefined
      let during: number | undefined
      const route = yield* page.route(original, (request) => {
        paused = request
        during = fixture.interceptFinalizers()
        return Route.continue
      })
      const baseline = fixture.interceptFinalizers()
      assert.isAbove(baseline, 0)
      const weakKeys = new Set<unknown>()
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const set = WeakMap.prototype.set
          // oxlint-disable-next-line eslint/no-extend-native -- Observe writes to private registries for this decision.
          WeakMap.prototype.set = function(this: WeakMap<WeakKey, unknown>, key: WeakKey, value: unknown) {
            weakKeys.add(key)
            return set.call(this, key, value)
          }
          return set
        }),
        (set) =>
          Effect.sync(() => {
            // oxlint-disable-next-line eslint/no-extend-native -- Restore the original setter even on test failure.
            WeakMap.prototype.set = set
          })
      )
      assert.deepStrictEqual(fixture.work, { bodyReads: 0, cookieReads: 0, cookieWrites: 0 })
      assert.deepStrictEqual(yield* fixture.pause(page, original), [{ _tag: "Continue", overrides: Option.none() }])
      assert.isDefined(paused)
      assert.isFalse(weakKeys.has(paused), "the ordinary continue put its handle in a WeakMap")
      assert.strictEqual(during, baseline)
      assert.strictEqual(fixture.interceptFinalizers(), baseline)
      assert.strictEqual(yield* route.hits, 1)
      assert.deepStrictEqual(fixture.work, { bodyReads: 0, cookieReads: 0, cookieWrites: 0 })
    })).pipe(Effect.provide(fixture.connection))
  })
})

describe("route diagnostics", () => {
  const requestUrl = "https://example.test/original?token=request-query-marker"
  const changedUrl = "http://example.test/replacement?token=changed-query-marker"
  const invalidUrl = "https://example.test:invalid-port-marker/replacement"

  for (const preset of ["strict", "local"] as const) {
    for (
      const { name, pattern, decide, diagnostic, markers } of [
        {
          name: "failed handler",
          pattern: /request-query-marker|pattern-only-marker/,
          decide: () => Effect.fail("synthetic handler failure"),
          diagnostic: "it failed",
          markers: ["request-query-marker", "pattern-only-marker"]
        },
        {
          name: "changed scheme",
          pattern: "https://example.test/**",
          decide: () => Route.continueWith(HttpClientRequest.setUrl(changedUrl)),
          diagnostic: "has another scheme",
          markers: ["request-query-marker", "changed-query-marker"]
        },
        {
          name: "unparseable rewrite",
          pattern: "https://example.test/**",
          decide: () => Route.continueWith(HttpClientRequest.setUrl(invalidUrl)),
          diagnostic: "its URL doesn't parse",
          markers: ["request-query-marker"]
        }
      ]
    ) {
      it.effect(`formats the ${name} warning under ${preset}`, () => {
        const fixture = routed()
        const reports: Array<string> = []
        return Effect.scoped(Effect.gen(function*() {
          const page = yield* Browser.newPage()
          // The model fiber handles the paused request outside the registration's preset.
          yield* page.route(pattern, decide).pipe(Diagnostics.withPreset(preset))
          assert.deepStrictEqual(yield* fixture.pause(page, requestUrl), [
            { _tag: "Continue", overrides: Option.none() }
          ])
          const report = reports.join("\n")
          assert.include(report, diagnostic)
          if (preset === "local") {
            for (const marker of markers) assert.include(report, marker)
          } else {
            assert.deepStrictEqual(
              [...markers, "invalid-port-marker"].filter((marker) => report.includes(marker)),
              [],
              report
            )
          }
        })).pipe(
          Effect.provide(fixture.connection),
          Effect.provideService(
            Logger.CurrentLoggers,
            new Set([Logger.make((entry) => reports.push(JSON.stringify(Logger.formatStructured.log(entry))))])
          )
        )
      })
    }
  }
})

describe("decision Effects", () => {
  it.effect("resolves every Route constructor to its wire decision", () =>
    Effect.gen(function*() {
      const cases = [
        [Route.continue, "Continue"],
        [Route.fallthrough, "Fallthrough"],
        [Route.fallthroughWith(HttpClientRequest.setHeader("x-test", "yes")), "FallthroughWith"],
        [Route.abort(), "Abort"],
        [Route.fulfill(HttpServerResponse.text("ok")), "Fulfill"],
        [Route.continueWith(HttpClientRequest.setHeader("x-test", "yes")), "ContinueWith"],
        [Route.continueWith({ status: 201 }), "ContinueResponse"],
        [Route.provideCredentials({ username: "user", password: Redacted.make("secret") }), "ProvideCredentials"]
      ] as const
      for (const [effect, tag] of cases) {
        assert.isTrue(Effect.isEffect(effect))
        const decision = yield* effect
        assert.isTrue(Route.isDecision(decision))
        assert.isFalse(Effect.isEffect(decision))
        assert.strictEqual(RouteDecision.data(decision)?._tag, tag)
      }
    }))

  for (
    const [label, change, expected] of [
      ["unchanged copied headers", HttpClientRequest.setHeaders({ "x-two": "2", "x-one": "1" }), undefined],
      ["changed header values", HttpClientRequest.setHeader("x-one", "changed"), { "x-one": "changed", "x-two": "2" }],
      ["removed headers", HttpClientRequest.removeHeader("x-one"), { "x-two": "2" }]
    ] as const
  ) {
    it.effect(`diffs ${label} against the paused request`, () => {
      const fixture = routed()
      return Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        yield* page.route("https://example.com/**", () => Route.continueWith(change))
        yield* page.route("https://example.com/**", () => Route.fallthroughWith((request) => request))
        const calls = yield* fixture.pause(page)
        assert.strictEqual(calls.length, 1)
        const decision = calls[0]!
        assert(decision._tag === "Continue")
        assert.deepStrictEqual(Option.getOrThrow(decision.overrides).headers, expected)
      })).pipe(Effect.provide(fixture.connection))
    })
  }

  for (
    const [label, routes, expected] of [
      ["leaves the browser's body alone", [(request) => request], undefined],
      ["clears the browser's body", [HttpClientRequest.setBody(HttpBody.empty)], 0],
      ["sends a body set above", [
        (request) => request,
        (request) => request.pipe(HttpClientRequest.setMethod("POST"), HttpClientRequest.bodyText("set"))
      ], 3]
    ] as ReadonlyArray<
      readonly [
        string,
        ReadonlyArray<(request: HttpClientRequest.HttpClientRequest) => HttpClientRequest.HttpClientRequest>,
        number | undefined
      ]
    >
  ) {
    it.effect(`${label} with fallthroughWith`, () => {
      const fixture = routed()
      return Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        for (const change of routes) {
          yield* page.route("https://example.com/**", () => Route.fallthroughWith(change))
        }
        const calls = yield* fixture.pause(page)
        const decision = calls[0]!
        assert(decision._tag === "Continue")
        assert.strictEqual(Option.getOrThrow(decision.overrides).body?.length, expected)
      })).pipe(Effect.provide(fixture.connection))
    })
  }

  for (const method of ["GET", "HEAD"] as const) {
    it.effect(`sends a body continueWith sets on a ${method}`, () => {
      const fixture = routed()
      return Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        yield* page.route(
          "https://example.com/**",
          () => Route.continueWith(HttpClientRequest.setBody(HttpBody.text("x")))
        )
        const calls = yield* fixture.pause(page, undefined, method)
        const decision = calls[0]!
        assert(decision._tag === "Continue")
        assert.strictEqual(new TextDecoder().decode(Option.getOrThrow(decision.overrides).body), "x")
      })).pipe(Effect.provide(fixture.connection))
    })

    it.effect(`shows a route below the body fallthroughWith sets on a ${method}`, () => {
      const fixture = routed()
      return Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        let seen: Option.Option<Uint8Array> | undefined
        yield* page.route("https://example.com/**", ({ requestBody }) =>
          Effect.gen(function*() {
            seen = yield* requestBody
            return yield* Route.continue
          }))
        yield* page.route(
          "https://example.com/**",
          () => Route.fallthroughWith(HttpClientRequest.setBody(HttpBody.text("x")))
        )
        const calls = yield* fixture.pause(page, undefined, method)
        const decision = calls[0]!
        assert(decision._tag === "Continue")
        assert.strictEqual(new TextDecoder().decode(Option.getOrThrow(seen!)), "x")
        assert.strictEqual(new TextDecoder().decode(Option.getOrThrow(decision.overrides).body), "x")
      })).pipe(Effect.provide(fixture.connection))
    })
  }

  for (const [variant, body] of [["FormData", HttpBody.formData], ["Raw", HttpBody.raw]] as const) {
    it.effect(`sends a ${variant} form with the content type its serialization chose`, () => {
      const fixture = routed()
      return Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const form = new FormData()
        form.set("field", "value")
        yield* page.route(
          "https://example.com/**",
          () => Route.continueWith(HttpClientRequest.setBody(body(form)))
        )
        const calls = yield* fixture.pause(page)
        const decision = calls[0]!
        assert(decision._tag === "Continue")
        const overrides = Option.getOrThrow(decision.overrides)
        const contentType = overrides.headers?.["content-type"] ?? ""
        const boundary = /^multipart\/form-data; boundary=(.+)$/.exec(contentType)?.[1]
        assert(boundary !== undefined, contentType)
        const text = new TextDecoder().decode(overrides.body)
        assert(text.startsWith(`--${boundary}\r\n`), text)
        assert(text.includes(`name="field"\r\n\r\nvalue\r\n`), text)
      })).pipe(Effect.provide(fixture.connection))
    })
  }

  it.effect("sends a raw body's declared type when the request has no content-type header", () => {
    const fixture = routed()
    return Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const body = HttpBody.raw("{\"ok\":true}", { contentType: "application/json" })
      yield* page.route(
        "https://example.com/**",
        () =>
          Route.continueWith((request) =>
            HttpClientRequest.makeWith(
              request.method,
              request.url,
              request.urlParams,
              request.hash,
              request.headers,
              body
            )
          )
      )
      const [decision] = yield* fixture.pause(page)
      assert(decision?._tag === "Continue")
      const overrides = Option.getOrThrow(decision.overrides)
      assert.strictEqual(new TextDecoder().decode(overrides.body), "{\"ok\":true}")
      assert.strictEqual(overrides.headers?.["content-type"], "application/json")
    })).pipe(Effect.provide(fixture.connection))
  })

  it.effect("keeps the form boundary visible to the next route and on the continued request", () => {
    const fixture = routed()
    return Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const form = new FormData()
      form.set("field", "value")
      let seen: string | undefined
      yield* page.route("https://example.com/**", ({ request }) => {
        seen = request.headers["content-type"]
        return Route.continueWith(HttpClientRequest.setHeader("x-next", "yes"))
      })
      yield* page.route(
        "https://example.com/**",
        () => Route.fallthroughWith(HttpClientRequest.setBody(HttpBody.formData(form)))
      )
      const [decision] = yield* fixture.pause(page)
      assert(decision?._tag === "Continue")
      const overrides = Option.getOrThrow(decision.overrides)
      const boundary = /^--([^\r\n]+)\r\n/.exec(new TextDecoder().decode(overrides.body))?.[1]
      assert.isDefined(boundary)
      const expected = `multipart/form-data; boundary=${boundary}`
      assert.deepStrictEqual([seen, overrides.headers?.["content-type"]], [expected, expected])
    })).pipe(Effect.provide(fixture.connection))
  })

  it.effect("sends the content type a later route sets over a kept form's", () => {
    const fixture = routed()
    return Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const form = new FormData()
      form.set("field", "value")
      yield* page.route(
        "https://example.com/**",
        () => Route.continueWith(HttpClientRequest.setHeader("content-type", "text/plain"))
      )
      yield* page.route(
        "https://example.com/**",
        () => Route.fallthroughWith(HttpClientRequest.setBody(HttpBody.formData(form)))
      )
      const [decision] = yield* fixture.pause(page)
      assert(decision?._tag === "Continue")
      const overrides = Option.getOrThrow(decision.overrides)
      assert.include(new TextDecoder().decode(overrides.body), `name="field"`)
      assert.strictEqual(overrides.headers?.["content-type"], "text/plain")
    })).pipe(Effect.provide(fixture.connection))
  })

  it.effect("reads a POST stream body only once when continuing it", () => {
    const fixture = routed()
    return Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      let reads = 0
      const stream = Stream.fromEffect(Effect.promise(async () => Uint8Array.of(++reads)))
      yield* page.route(
        "https://example.com/**",
        () => Route.continueWith(HttpClientRequest.setBody(HttpBody.stream(stream)))
      )
      const [decision] = yield* fixture.pause(page, undefined, "POST")
      assert(decision?._tag === "Continue")
      assert.strictEqual(reads, 1)
      assert.deepStrictEqual(Option.getOrThrow(decision.overrides).body, Uint8Array.of(1))
    })).pipe(Effect.provide(fixture.connection))
  })

  it.effect("continues a raw stream body after a later route changes a POST header", () => {
    const fixture = routed()
    return Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const stream = new Blob(["payload"]).stream()
      yield* page.route(
        "https://example.com/**",
        () => Route.continueWith(HttpClientRequest.setHeader("x-next", "yes"))
      )
      yield* page.route(
        "https://example.com/**",
        () => Route.fallthroughWith(HttpClientRequest.setBody(HttpBody.raw(stream)))
      )
      const [decision] = yield* fixture.pause(page, undefined, "POST")
      assert(decision?._tag === "Continue")
      const overrides = Option.getOrThrow(decision.overrides)
      assert.strictEqual(new TextDecoder().decode(overrides.body), "payload")
      assert.strictEqual(overrides.headers?.["x-next"], "yes")
    })).pipe(Effect.provide(fixture.connection))
  })

  it.effect("sends a stream continueWith sets as its collected bytes", () => {
    const fixture = routed()
    return Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const encoder = new TextEncoder()
      yield* page.route(
        "https://example.com/**",
        () =>
          Route.continueWith(HttpClientRequest.setBody(
            HttpBody.stream(Stream.make(encoder.encode("ab"), encoder.encode("c")), "text/plain")
          ))
      )
      const calls = yield* fixture.pause(page)
      const decision = calls[0]!
      assert(decision._tag === "Continue")
      const overrides = Option.getOrThrow(decision.overrides)
      assert.strictEqual(new TextDecoder().decode(overrides.body), "abc")
      assert.strictEqual(overrides.headers?.["content-type"], "text/plain")
    })).pipe(Effect.provide(fixture.connection))
  })

  const toFile = HttpClientRequest.setUrl("file:///tmp/foo")
  for (
    const [label, routes] of [
      ["continueWith", [Route.continueWith(toFile)]],
      ["continue after fallthroughWith", [Route.continue, Route.fallthroughWith(toFile)]]
    ] as const
  ) {
    it.effect(`continues the request unchanged when ${label} changes its URL's scheme`, () => {
      const fixture = routed()
      return Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        let asked = 0
        for (const decision of routes) {
          yield* page.route("**", () => {
            asked++
            return decision
          })
        }
        const calls = yield* fixture.pause(page)
        assert.strictEqual(asked, routes.length)
        assert.deepStrictEqual(calls, [{ _tag: "Continue", overrides: Option.none() }])
      })).pipe(Effect.provide(fixture.connection))
    })
  }

  for (const [preset, otherPreset] of [["strict", "local"], ["local", "strict"]] as const) {
    it.effect(`warns under the ${preset} rewrite preset and continues unchanged after a pending scheme change`, () => {
      const requestUrl = "https://example.com/original?token=request-query-marker"
      const changedUrl = "http://example.com/changed?token=changed-query-marker"
      const shownRequest = preset === "strict" ? "https://example.com/original?token=REDACTED" : requestUrl
      const shownChange = preset === "strict" ? "http://example.com/changed?token=REDACTED" : changedUrl
      const reports: Array<unknown> = []
      const fixture = routed()
      return Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const passed = yield* page.route(changedUrl, () => Route.fallthrough).pipe(Diagnostics.withPreset(otherPreset))
        const rewritten = yield* page.route(
          requestUrl,
          () => Route.fallthroughWith(HttpClientRequest.setUrl(changedUrl))
        ).pipe(Diagnostics.withPreset(preset))
        assert.deepStrictEqual(yield* fixture.pause(page, requestUrl), [{ _tag: "Continue", overrides: Option.none() }])
        assert.strictEqual(yield* rewritten.hits, 1)
        assert.strictEqual(yield* passed.hits, 1)
        assert.deepStrictEqual(
          reports.filter((report) => typeof report === "string" && report.startsWith("The changes routes made to")),
          [
            `The changes routes made to "${shownRequest}" couldn't be applied, so it continues unchanged: its new URL, "${shownChange}", has another scheme than the request's, "${shownRequest}"`
          ]
        )
      })).pipe(
        Effect.provide(fixture.connection),
        Diagnostics.withPreset(otherPreset),
        Effect.provideService(
          Logger.CurrentLoggers,
          new Set([Logger.make((entry) => reports.push(Logger.formatStructured.log(entry).message))])
        )
      )
    })
  }

  it.effect("lets a route below fulfill a URL of another scheme that fallthroughWith set", () => {
    const fixture = routed()
    return Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      yield* page.route("file:///tmp/**", ({ request }) => {
        assert.strictEqual(request.url, "file:///tmp/foo")
        return Route.fulfill(HttpServerResponse.text("ok"))
      })
      yield* page.route("https://example.com/**", () => Route.fallthroughWith(toFile))
      const calls = yield* fixture.pause(page)
      assert.deepStrictEqual(calls.map((decision) => decision._tag), ["Fulfill"])
    })).pipe(Effect.provide(fixture.connection))
  })

  for (
    const [name, decide] of [["continueWith", Route.continueWith], ["fallthroughWith", Route.fallthroughWith]] as const
  ) {
    it.effect(`preserves the original content type with a header-only ${name}`, () => {
      const fixture = routed(undefined, { "content-type": "application/json" })
      return Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        yield* page.route("https://example.com/**", () => decide(HttpClientRequest.setHeader("x-added", "yes")))
        const calls = yield* fixture.pause(page)
        const decision = calls[0]!
        assert(decision._tag === "Continue")
        assert.deepStrictEqual(Option.getOrThrow(decision.overrides).headers, {
          "content-type": "application/json",
          "x-added": "yes"
        })
      })).pipe(Effect.provide(fixture.connection))
    })
  }

  it.effect("matches later routes after a fragment-only rewrite without sending a URL override", () => {
    const fixture = routed()
    return Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const url = "https://example.com/original"
      const seen: Array<string> = []
      yield* page.route(url, ({ request }) => {
        seen.push(request.url)
        return Route.continueWith(HttpClientRequest.setUrl(`${url}#last`))
      })
      yield* page.route(url, () => Route.fallthroughWith(HttpClientRequest.setUrl(`${url}#first`)))
      assert.deepStrictEqual(yield* fixture.pause(page), [{ _tag: "Continue", overrides: Option.some({}) }])
      assert.deepStrictEqual(seen, [url])
    })).pipe(Effect.provide(fixture.connection))
  })

  for (const pendingRefused of [false, true]) {
    it.effect(`preserves pending changes after a refusal, with pending changes refused: ${pendingRefused}`, () => {
      const requestUrl = "https://example.com/original?token=request-query-marker"
      const strictUrl = "https://example.com/original?token=REDACTED"
      const refusalUrl = "https://example.com/refused?token=adapter-query-marker"
      const strictRefusalUrl = "https://example.com/refused?token=REDACTED"
      const reports: Array<unknown> = []
      const fixture = routed((decision) =>
        decision._tag === "Continue" && Option.isSome(decision.overrides) &&
          (pendingRefused || decision.overrides.value.url !== undefined)
          ? `refused by test adapter for ${refusalUrl}`
          : undefined
      )
      return Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const missed = yield* page.route("https://example.com/miss", () => Route.abort())
        yield* page.route(
          requestUrl,
          () => Route.continueWith(HttpClientRequest.setUrl("https://example.com/changed"))
        ).pipe(Diagnostics.withPreset(pendingRefused ? "local" : "strict"))
        const passed = yield* page.route(requestUrl, () => Route.fallthrough).pipe(Diagnostics.withPreset("local"))
        yield* page.route(
          requestUrl,
          () => Route.fallthroughWith(HttpClientRequest.setHeader("x-pending", "yes"))
        ).pipe(Diagnostics.withPreset(pendingRefused ? "strict" : "local"))
        const calls = yield* fixture.pause(page, requestUrl)
        assert.strictEqual(calls.length, pendingRefused ? 3 : 2)
        const retry = calls[1]!
        assert(retry._tag === "Continue")
        assert.deepStrictEqual(Option.getOrThrow(retry.overrides), {
          headers: { "x-one": "1", "x-two": "2", "x-pending": "yes" }
        })
        if (pendingRefused) assert.deepStrictEqual(calls[2], { _tag: "Continue", overrides: Option.none() })
        assert.strictEqual(yield* passed.hits, 1)
        assert.strictEqual(yield* missed.hits, 0)
        assert.strictEqual((yield* AutoResolution.history(page)).entries.length, 1)

        const warnings = reports.filter((report) =>
          typeof report === "string" &&
          (report.startsWith("A route's decision for") || report.startsWith("The changes routes made to"))
        )
        const refusal = (url: string) => `Unsupported: interception.continueUrl (refused by test adapter for ${url})`
        const expected = [
          `A route's decision for "${pendingRefused ? requestUrl : strictUrl}" couldn't be applied, so it continues: ${
            refusal(pendingRefused ? refusalUrl : strictRefusalUrl)
          }`
        ]
        if (pendingRefused) {
          expected.push(
            `The changes routes made to "${strictUrl}" couldn't be applied, so it continues unchanged: ${
              refusal(strictRefusalUrl)
            }`
          )
        }
        assert.deepStrictEqual(warnings, expected)
      })).pipe(
        Effect.provide(fixture.connection),
        Diagnostics.withPreset("local"),
        Effect.provideService(
          Logger.CurrentLoggers,
          new Set([Logger.make((entry) => reports.push(Logger.formatStructured.log(entry).message))])
        )
      )
    })
  }

  it.effect("does not count or publish an automatic decision for unmatched routes", () => {
    const fixture = routed()
    return Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const missed = yield* page.route("https://example.com/miss", () => Route.abort())
      assert.deepStrictEqual(yield* fixture.pause(page), [{ _tag: "Continue", overrides: Option.none() }])
      assert.strictEqual(yield* missed.hits, 0)
      assert.strictEqual((yield* AutoResolution.history(page)).entries.length, 0)
    })).pipe(Effect.provide(fixture.connection))
  })

  for (const kind of ["alert", "confirm", "prompt", "beforeunload", "unknown"] as const) {
    it.effect(`resolves every pending ${kind} decision and convenience handler`, () => {
      let send!: Adapter.Sink
      const connection = BrowserImpl.layer((sink) => {
        send = sink
        return Fake.connect([], {
          info: new Browser.Info(Fake.info),
          capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
        })(sink)
      })
      return Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const captured = yield* Deferred.make<Dialog.Pending>()
        const handler = yield* Dialog.handle(
          page,
          (pending) => Deferred.succeed(captured, pending).pipe(Effect.andThen(Dialog.dismissAll(pending)))
        )
        if (kind === "unknown") {
          yield* send({
            _tag: "ObligationOpened",
            obligation: "dialog-contract" as Adapter.ObligationId,
            subject: {
              _tag: "Prompt",
              prompt: "prompt-contract" as Dialog.PromptId,
              page: Handles.page(page).entry.id,
              kind,
              message: "question",
              defaultValue: "default"
            }
          })
          yield* Effect.yieldNow
        } else yield* TestClock.adjust("10 millis")
        const pending = yield* Deferred.await(captured)
        const effects = pending._tag === "BeforeUnload" ?
          [pending.leave, pending.stay]
          : pending._tag === "Alert" ?
          [pending.accept]
          : pending._tag === "Confirm" ?
          [pending.accept, pending.dismiss]
          : [pending.accept, pending.dismiss, pending.respond("answer")]
        for (const effect of effects) {
          assert.isTrue(Effect.isEffect(effect))
          assert.isTrue(Dialog.isDecision(yield* effect))
        }
        assert.isTrue(Dialog.isDecision(yield* Dialog.acceptAll(pending)))
        assert.isTrue(Dialog.isDecision(yield* Dialog.dismissAll(pending)))
        if (kind !== "unknown") assert.strictEqual(yield* handler.handled, 1)
      })).pipe(Effect.provide(kind === "unknown" ? connection : Browser.layerTest(`-dialog(${kind})`)))
    })
  }

  for (const multiple of [false, true]) {
    it.effect(`resolves selection and cancellation for a ${multiple ? "multiple" : "single"} chooser`, () => {
      let send!: Adapter.Sink
      const connection = BrowserImpl.layer((sink) => {
        send = sink
        return Fake.connect([], {
          info: new Browser.Info(Fake.info),
          capabilities: new Browser.CapabilitySet({
            entries: Fake.capabilities.map((entry) =>
              entry.name === "fileChooser" ? { ...entry, status: "supported", limitations: [] } : entry
            )
          })
        })(sink)
      })
      return Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const captured = yield* Deferred.make<FileChooser.Pending>()
        yield* FileChooser.handle(
          page,
          (pending) => Deferred.succeed(captured, pending).pipe(Effect.andThen(Effect.never))
        )
        yield* send({
          _tag: "ObligationOpened",
          obligation: "chooser-contract" as Adapter.ObligationId,
          subject: { _tag: "FileChooser", navigable: Handles.page(page).entry.id, multiple, element: Option.none() }
        })
        const pending = yield* Deferred.await(captured)
        const file = FileInput.local("/tmp/decision-contract")
        const select = pending._tag === "Single" ? pending.select(file) : pending.select([file])
        for (
          const effect of [
            select,
            pending.cancel,
            FileChooser.choose(file)(pending),
            FileChooser.choose([])(pending)
          ]
        ) {
          assert.isTrue(Effect.isEffect(effect))
          assert.isTrue(FileChooser.isDecision(yield* effect))
        }
      })).pipe(Effect.provide(connection))
    })
  }

  for (const multiple of [false, true]) {
    it.effect(`refuses choose([]) on an unidentified ${multiple ? "multiple" : "single"} chooser`, () => {
      let send!: Adapter.Sink
      const calls: Array<Adapter.Decision> = []
      const reports: Array<string> = []
      const connection = BrowserImpl.layer((sink) => {
        send = sink
        return Fake.connect([], {
          info: new Browser.Info(Fake.info),
          capabilities: new Browser.CapabilitySet({
            entries: Fake.capabilities.map((entry) =>
              entry.name === "fileChooser" ? { ...entry, status: "supported", limitations: [] } : entry
            )
          })
        })(sink).pipe(Effect.map((adapter) => ({
          ...adapter,
          resolve: (_obligation: Adapter.ObligationId, decision: Adapter.Decision) => {
            calls.push(decision)
            return Effect.void
          }
        })))
      })
      return Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const registration = yield* FileChooser.handle(page, FileChooser.choose([]))
        const resolution = yield* AutoResolution.next(page, { subject: "FileChooser" })
        yield* send({
          _tag: "ObligationOpened",
          obligation: "chooser-unidentified" as Adapter.ObligationId,
          subject: { _tag: "FileChooser", navigable: Handles.page(page).entry.id, multiple, element: Option.none() }
        })
        assert.strictEqual((yield* resolution).decision, "cancel")
        assert.deepStrictEqual(calls.map((call) => call._tag), ["Cancel"])
        assert.strictEqual(yield* registration.handled, 0)
        assert.isTrue(reports.some((report) => report.includes("Unsupported")))
        assert.isTrue(
          reports.some((report) => report.includes("The browser didn't say which input opened the chooser"))
        )
      })).pipe(
        Effect.provide(connection),
        Effect.provideService(
          Logger.CurrentLoggers,
          new Set([
            Logger.make((entry) => reports.push(JSON.stringify(Logger.formatStructured.log(entry))))
          ])
        )
      )
    })
  }

  it.effect("cancels a chooser whose handler's files the backend refuses, and reports it", () => {
    let send!: Adapter.Sink
    const calls: Array<Adapter.Decision> = []
    const connection = BrowserImpl.layer((sink) => {
      send = sink
      return Fake.connect([], {
        info: new Browser.Info(Fake.info),
        capabilities: new Browser.CapabilitySet({
          entries: Fake.capabilities.map((entry) =>
            entry.name === "fileChooser" ? { ...entry, status: "supported", limitations: [] } : entry
          )
        })
      })(sink).pipe(Effect.map((adapter) => ({
        ...adapter,
        resolve: (_obligation: Adapter.ObligationId, decision: Adapter.Decision) => {
          calls.push(decision)
          return decision._tag === "SetFiles"
            ? Effect.fail(
              new Adapter.AdapterError({
                reason: { _tag: "Unsupported", capability: "fileChooser", hint: "refused by test adapter" }
              })
            )
            : Effect.void
        }
      })))
    })
    return Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      yield* FileChooser.handle(page, FileChooser.choose(FileInput.remote(FilePath.Remote.make("/remote/file"))))
      const resolution = yield* AutoResolution.next(page, { subject: "FileChooser" })
      yield* send({
        _tag: "ObligationOpened",
        obligation: "chooser-refused" as Adapter.ObligationId,
        subject: {
          _tag: "FileChooser",
          navigable: Handles.page(page).entry.id,
          multiple: false,
          element: Option.none()
        }
      })
      assert.strictEqual((yield* resolution).decision, "cancel")
      assert.deepStrictEqual(calls.map((call) => call._tag), ["SetFiles", "Cancel"])
    })).pipe(Effect.provide(connection))
  })
})
