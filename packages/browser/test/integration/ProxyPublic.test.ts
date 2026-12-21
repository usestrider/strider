/** Proxy routing through the public context API, including independent contexts and auth routes. */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { assert, describe, layer } from "@effect/vitest"
import { Browser, Deadline, Diagnostics, Expect, Route, Trace, UserContext } from "@usestrider/browser"
import { Chromium } from "@usestrider/browser/chromium"
import { Firefox } from "@usestrider/browser/firefox"
import { WebKit } from "@usestrider/browser/webkit"
import * as Effect from "effect/Effect"
import * as Zip from "effect/encoding/Zip"
import * as Layer from "effect/Layer"
import * as Logger from "effect/Logger"
import * as Redacted from "effect/Redacted"
import * as Stream from "effect/Stream"
import * as Tracer from "effect/Tracer"
import { createHash, X509Certificate } from "node:crypto"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { selfSigned, site, tlsSite } from "./adapter/harness.ts"
import { proxy } from "./adapter/proxy.ts"
import { ProxyPorts } from "./adapter/proxyPorts.ts"
import { socks } from "./adapter/socks.ts"
import { chromium, firefox, webkitgtk } from "./browsers.ts"
import { chromiumAttachable, firefoxAttachable } from "./slice/attaching.ts"
import { supports } from "./slice/capabilities.ts"
import { socketConnector } from "./sockets.ts"
import { startMiniBrowser, useXvfb } from "./stockWebKit.ts"

const options = (
  server: string,
  bypass: ReadonlyArray<string> = [],
  password?: string,
  username = "proxy-user"
): UserContext.Options => ({
  proxy: {
    server,
    bypass,
    ...(password === undefined ? {} : { credentials: { username, password: Redacted.make(password) } })
  }
})

/** Whether `predicate` holds within five seconds, polled every 10 ms. */
const eventually = (predicate: () => boolean) =>
  Effect.callback<void>((resume) => {
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer)
        resume(Effect.void)
      }
    }, 10)
    return Effect.sync(() => clearInterval(timer))
  }).pipe(Effect.timeoutOption("5 seconds"), Effect.map((done) => done._tag === "Some"))

/** A context's creation refused for `capability`, before anything reaches the proxy. */
const refused = Effect.fnUntraced(function*(settings: UserContext.Options, capability: string) {
  const error = yield* Browser.newContext(settings).pipe(Effect.flip)
  assert(UserContext.isUserContextError(error) && error.reason._tag === "Unsupported", String(error))
  assert.strictEqual(error.reason.capability, capability)
})

const archiveText = (file: string) =>
  Stream.make(new Uint8Array(fs.readFileSync(file))).pipe(
    Stream.pipeThroughChannel(Zip.decode()),
    Stream.mapEffect((entry) =>
      entry.body.pipe(
        Stream.runCollect,
        Effect.map((chunks) => Array.from(chunks, (chunk) => new TextDecoder().decode(chunk)).join(""))
      )
    ),
    Stream.runCollect,
    Effect.map((entries) => Array.from(entries).join("\n"))
  )

const services = Layer.mergeAll(NodeServices.layer, NodeSocket.layerWebSocketConstructor)
const display = Layer.effectDiscard(useXvfb()).pipe(Layer.provide(NodeServices.layer))
for (
  const [name, backend] of [
    ["Chromium", Chromium.layer({ executablePath: chromium.executable })],
    ["Firefox", Firefox.layer({ executablePath: firefox.executable })],
    [
      "WebKit",
      WebKit.layer({ executablePath: webkitgtk.executable }).pipe(Layer.provide(Layer.merge(socketConnector, display)))
    ]
  ] as const
) {
  describe(`${name} public proxy`, () => {
    // Every case's proxy keeps its address while this browser lives: Firefox keeps proxy credentials by address.
    layer(Layer.merge(backend.pipe(Layer.provide(services)), ProxyPorts.layer), { excludeTestServices: true })((it) => {
      it.effect(
        "routes isolated contexts through different proxies, bypasses hosts and cleans up",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const a = yield* proxy()
            const b = yield* proxy()
            const url = served.origin.replace("127.0.0.1", "proxy.test")
            const closed = yield* Effect.scoped(Effect.gen(function*() {
              const first = yield* Browser.newPage(options(`http://${a.address}`))
              const second = yield* Browser.newPage(options(b.address))
              yield* first.goto(`${url}/first`)
              yield* second.goto(`${url}/second`)
              assert.isTrue(a.requests.some((request) => request.url.endsWith("/first")))
              assert.isFalse(a.requests.some((request) => request.url.endsWith("/second")))
              assert.isTrue(b.requests.some((request) => request.url.endsWith("/second")))
              const bypassed = yield* Browser.newPage(options(a.address, ["proxy.test"]))
              const error = yield* bypassed.goto(`${url}/excluded`).pipe(Deadline.within("10 seconds"), Effect.flip)
              assert.notEqual(error._tag, "Timeout")
              assert.isFalse(a.requests.some((request) => request.url.endsWith("/excluded")))
              const direct = yield* Browser.newPage()
              yield* direct.goto(`${served.origin}/direct`)
              return first
            }))
            const error = yield* closed.goto(`${served.origin}/after-close`).pipe(Effect.flip)
            assert.strictEqual(error._tag, "TargetGone")
            assert.isFalse(served.served.some((request) => request.path === "/after-close"))
          }),
        60_000
      )

      it.effect(
        "routes loopback destinations through the proxy, and sends a bypassed one direct",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const local = yield* proxy()
            const port = new URL(served.origin).port
            const page = yield* Browser.newPage(options(local.address))
            for (const host of ["localhost", "127.0.0.1", "[::1]", "sub.localhost"]) {
              const url = `http://${host}:${port}/loopback`
              // The proxy answers 502 for any host but proxy.test; only whether it was asked matters here
              yield* page.goto(url).pipe(Deadline.within("5 seconds"), Effect.exit)
              assert.isTrue(local.requests.some((request) => request.url === url), url)
            }
            const bypassed = yield* Browser.newPage(options(local.address, ["localhost"]))
            yield* bypassed.goto(`http://localhost:${port}/bypassed-loopback`)
            assert.isTrue(served.served.some((request) => request.path === "/bypassed-loopback"))
            assert.isFalse(local.requests.some((request) => request.url.endsWith("/bypassed-loopback")))
          }),
        60_000
      )

      it.effect("routes a link-local destination through the proxy", () =>
        Effect.gen(function*() {
          const local = yield* proxy()
          const page = yield* Browser.newPage(options(local.address))
          // The proxy answers 502 for any host but proxy.test; a direct connection to the address has no route
          yield* page.goto("http://169.254.3.4/link-local").pipe(Deadline.within("5 seconds"), Effect.exit)
          assert.isTrue(local.requests.some((request) => request.url === "http://169.254.3.4/link-local"))
        }), 60_000)

      it.effect("routes HTTPS through CONNECT and retains certificate verification", () =>
        Effect.gen(function*() {
          const secure = yield* tlsSite
          const local = yield* proxy()
          const page = yield* Browser.newPage(options(local.address))
          const error = yield* page.goto(secure.origin.replace("127.0.0.1", "proxy.test")).pipe(
            Deadline.within("10 seconds"),
            Effect.flip
          )
          assert.notEqual(error._tag, "Timeout")
          assert.isTrue(
            local.requests.some((request) => request.method === "CONNECT" && request.url.includes("proxy.test"))
          )
        }), 60_000)

      for (const password of ["proxy-secret", "wrong-password"]) {
        it.effect(
          `authenticates proxy separately from website routes: ${password === "proxy-secret" ? "correct" : "wrong"}`,
          () =>
            Effect.gen(function*() {
              const served = yield* site
              const local = yield* proxy({ username: "proxy-user", password: "proxy-secret" })
              if (name === "WebKit") {
                const error = yield* Browser.newContext(options(local.address, [], password)).pipe(Effect.flip)
                assert(UserContext.isUserContextError(error) && error.reason._tag === "Unsupported")
                assert.strictEqual(error.reason.capability, "userContexts.proxy.credentials")
                assert.deepStrictEqual(local.requests, [])
                return
              }
              const page = yield* Browser.newPage(options(local.address, [], password))
              let websiteChallenges = 0
              let requests = 0
              yield* page.route("**/*", () => {
                requests++
                return Route.continue
              })
              yield* page.route("**/auth", (paused) => {
                websiteChallenges++
                assert.strictEqual(paused.challenge.scheme, "basic")
                assert.strictEqual(paused.challenge.realm, "strider")
                return Route.provideCredentials({ username: "strider", password: Redacted.make("secret") })
              }, { phase: "auth" })
              const navigation = page.goto(`${served.origin.replace("127.0.0.1", "proxy.test")}/auth`).pipe(
                Deadline.within("10 seconds")
              )
              if (password === "proxy-secret") {
                yield* navigation
                assert.strictEqual(websiteChallenges, 1)
                assert.isAbove(requests, 0)
                assert.isTrue(served.served.some((request) => request.headers.authorization !== undefined))
                assert.isTrue(served.served.every((request) => request.headers["proxy-authorization"] === undefined))
              } else {
                const error = yield* navigation.pipe(Effect.flip)
                assert.notEqual(error._tag, "Timeout")
                assert.strictEqual(websiteChallenges, 0)
                assert.strictEqual(local.requests.filter((request) => request.url.endsWith("/auth")).length, 2)
                assert.isFalse(local.requests.some((request) => request.authenticated))
              }
            }),
          60_000
        )
      }

      it.effect("uses context website credentials behind an authenticated proxy", () =>
        Effect.gen(function*() {
          if (name === "WebKit") return
          const served = yield* site
          const local = yield* proxy({ username: "proxy-user", password: "proxy-secret" })
          const page = yield* Browser.newPage({
            ...options(local.address, [], "proxy-secret"),
            httpCredentials: { username: "strider", password: Redacted.make("secret") }
          })
          yield* page.goto(`${served.origin.replace("127.0.0.1", "proxy.test")}/auth`).pipe(
            Deadline.within("10 seconds")
          )
          yield* page.getByText("signed in").pipe(Expect.toBeVisible)
          assert.isTrue(served.served.every((request) => request.headers["proxy-authorization"] === undefined))
        }), 60_000)

      it.effect("keeps context website credentials separate from proxy challenges", () =>
        Effect.gen(function*() {
          if (name === "WebKit") return
          const served = yield* site
          const local = yield* proxy({ username: "strider", password: "secret" })
          const page = yield* Browser.newPage({
            proxy: { server: local.address },
            httpCredentials: { username: "strider", password: Redacted.make("secret") }
          })
          const error = yield* page.goto(`${served.origin.replace("127.0.0.1", "proxy.test")}/auth`).pipe(
            Deadline.within("10 seconds"),
            Effect.flip
          )
          assert.notEqual(error._tag, "Timeout")
          assert.isFalse(local.requests.some((request) => request.authenticated))
        }), 60_000)

      it.effect(
        "never answers a proxy challenge carrying WWW-Authenticate with context website credentials",
        () =>
          Effect.gen(function*() {
            if (name === "WebKit") return
            const served = yield* site
            const local = yield* proxy({ username: "strider", password: "secret" }, { websiteChallenge: true })
            const page = yield* Browser.newPage({
              proxy: { server: local.address },
              httpCredentials: { username: "strider", password: Redacted.make("secret") }
            })
            yield* page.goto(`${served.origin.replace("127.0.0.1", "proxy.test")}/auth`).pipe(
              Deadline.within("10 seconds"),
              Effect.ignore
            )
            assert.isFalse(local.requests.some((request) => request.authenticated))
          }),
        60_000
      )

      if (name === "Firefox") {
        it.effect(
          "refuses conflicting proxy challenge headers with both automatic credential pairs configured",
          () =>
            Effect.gen(function*() {
              const served = yield* site
              const local = yield* proxy({ username: "strider", password: "secret" }, { websiteChallenge: true })
              const page = yield* Browser.newPage({
                ...options(local.address, [], "secret", "strider"),
                httpCredentials: { username: "strider", password: Redacted.make("secret") }
              })
              yield* page.goto(`${served.origin.replace("127.0.0.1", "proxy.test")}/auth`).pipe(
                Deadline.within("10 seconds"),
                Effect.ignore
              )
              assert.isFalse(local.requests.some((request) => request.authenticated))
            }),
          60_000
        )
      }

      it.effect(
        "keeps proxy credentials out of logs, spans and strict/local trace archives on success and rejection",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const username = `username-${crypto.randomUUID()}`
            const password = `password-${crypto.randomUUID()}`
            const wrong = `wrong-${crypto.randomUUID()}`
            const websiteSecret = `website-${crypto.randomUUID()}`

            const observed: Array<unknown> = []
            const spans: Array<Tracer.NativeSpan> = []
            const tracer = Tracer.make({
              span(options) {
                const span = new Tracer.NativeSpan(options)
                spans.push(span)
                return span
              }
            })
            const logger = Logger.make((entry) => observed.push({ message: entry.message, cause: entry.cause }))
            const directory = fs.mkdtempSync(path.join(os.tmpdir(), "strider-proxy-traces-"))
            yield* Effect.addFinalizer(() => Effect.sync(() => fs.rmSync(directory, { recursive: true, force: true })))
            yield* Effect.gen(function*() {
              // Creation failures must be safe even when the caller logs the full error under the local preset.
              const invalid = yield* Browser.newContext(options(`http://${username}:${password}@localhost:8000`)).pipe(
                Effect.flip
              )
              yield* Effect.logWarning(invalid)
              for (const supplied of [password, wrong]) {
                const local = yield* proxy({ username, password })
                if (name === "WebKit") {
                  const refused = yield* Browser.newContext(options(local.address, [], supplied, username)).pipe(
                    Effect.flip
                  )
                  yield* Effect.logWarning(refused)
                  continue
                }
                yield* Effect.scoped(Effect.gen(function*() {
                  const page = yield* Browser.newPage({
                    ...options(local.address, [], supplied, username),
                    httpCredentials: { username: "strider", password: Redacted.make(websiteSecret) }
                  })
                  const recording = yield* Trace.record(page, { screenshots: "off", network: true })
                  const navigate = page.goto(`${served.origin.replace("127.0.0.1", "proxy.test")}/recorded`).pipe(
                    Deadline.within("10 seconds")
                  )
                  if (supplied === password) {
                    yield* navigate
                    yield* page.goto(`${served.origin.replace("127.0.0.1", "proxy.test")}/auth`)
                    if (name === "Firefox") {
                      const conflict = yield* Browser.newContext(options(local.address, [], wrong, username)).pipe(
                        Effect.flip
                      )
                      assert.notEqual(conflict._tag, "Timeout")
                      if (conflict._tag !== "Timeout") assert.strictEqual(conflict.reason._tag, "Unsupported")
                      yield* Effect.logWarning(conflict)
                    }
                  } else {
                    const rejected = yield* navigate.pipe(Effect.flip)
                    assert.notEqual(rejected._tag, "Timeout")
                    yield* Effect.logWarning(rejected)
                  }
                  for (const preset of ["strict", "local"] as const) {
                    const file = path.join(directory, `${supplied === password ? "success" : "wrong"}-${preset}.zip`)
                    yield* recording.exportTrace(file).pipe(Diagnostics.withPreset(preset))
                    observed.push(yield* archiveText(file))
                  }
                }))
              }
            }).pipe(
              Effect.withTracer(tracer),
              Effect.provideService(Logger.CurrentLoggers, new Set([logger])),
              Effect.provideService(Browser.TraceProtocolCommands, true),
              Diagnostics.withPreset("local")
            )
            observed.push(
              spans.map((span) => ({
                name: span.name,
                attributes: [...span.attributes],
                events: span.events,
                status: span.status
              }))
            )
            const text = JSON.stringify(observed, (_, value) => typeof value === "bigint" ? String(value) : value)
            for (
              const secret of [
                username,
                password,
                wrong,
                websiteSecret,
                Buffer.from(`strider:${websiteSecret}`).toString("base64"),
                Buffer.from(`${username}:${password}`).toString("base64"),
                Buffer.from(`${username}:${wrong}`).toString("base64")
              ]
            ) assert.isFalse(text.includes(secret), "proxy credentials must be absent from diagnostics")
            assert.isAbove(spans.length, 0)
          }),
        60_000
      )

      if (name !== "WebKit") {
        it.effect("authenticates a worker's first proxied request from a bypassed page", () =>
          Effect.gen(function*() {
            const served = yield* site
            const local = yield* proxy({ username: "proxy-user", password: "worker-proxy" })
            const page = yield* Browser.newPage(options(local.address, ["127.0.0.1"], "worker-proxy"))
            const worker = `fetch(${
              JSON.stringify(`${served.origin.replace("127.0.0.1", "proxy.test")}/worker-request`)
            }, { mode: "no-cors" }).then(() => postMessage("proxied"), () => postMessage("failed"))`
            const html = `<p id="result">pending</p><script>const w = new Worker(URL.createObjectURL(new Blob([${
              JSON.stringify(worker)
            }], { type: "text/javascript" }))); w.onmessage = e => document.getElementById("result").textContent = e.data</script>`
            yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent(html)}`)
            yield* page.locator("#result").pipe(Expect.toHaveText("proxied"), Deadline.within("10 seconds"))
            assert.isTrue(
              local.requests.some((request) => request.url.endsWith("/worker-request") && request.authenticated)
            )
          }), 60_000)
      }

      if (name !== "WebKit") {
        it.effect(
          "answers HTTPS CONNECT proxy challenges before certificate verification",
          () =>
            Effect.gen(function*() {
              const secure = yield* tlsSite
              for (const password of ["proxy-secret", "wrong-password"]) {
                const local = yield* proxy({ username: "proxy-user", password: "proxy-secret" })
                yield* Effect.scoped(Effect.gen(function*() {
                  const page = yield* Browser.newPage(options(local.address, [], password))
                  const error = yield* page.goto(secure.origin.replace("127.0.0.1", "proxy.test")).pipe(
                    Deadline.within("10 seconds"),
                    Effect.flip
                  )
                  assert.notEqual(error._tag, "Timeout")
                  const tunnels = local.requests.filter((request) =>
                    request.method === "CONNECT" && request.url.includes("proxy.test")
                  )
                  assert.isAbove(tunnels.length, 0)
                  assert.strictEqual(
                    tunnels.some((request) => request.authenticated),
                    password === "proxy-secret"
                  )
                }))
              }
            }),
          60_000
        )
      }

      if (name !== "WebKit") {
        it.effect(
          "never sends proxy credentials to a website challenge with an extra Proxy-Authenticate header",
          () =>
            Effect.gen(function*() {
              const served = yield* site
              const local = yield* proxy({ username: "proxy-user", password: "proxy-secret" })
              const page = yield* Browser.newPage(options(local.address, [], "proxy-secret"))
              const url = served.origin.replace("127.0.0.1", "proxy.test")
              yield* page.goto(`${url}/warm-proxy-cache`)
              let websiteChallenges = 0
              yield* page.route("**/auth-with-proxy-header", (paused) => {
                websiteChallenges++
                assert.strictEqual(paused.challenge.realm, "strider")
                return Route.provideCredentials({ username: "strider", password: Redacted.make("secret") })
              }, { phase: "auth" })
              yield* page.goto(`${url}/auth-with-proxy-header`).pipe(Deadline.within("10 seconds"))
              const leaked = served.served.some((request) =>
                request.headers.authorization === `Basic ${Buffer.from("proxy-user:proxy-secret").toString("base64")}`
              )
              assert.isFalse(leaked, "proxy credentials must never be supplied to the website")
              assert.strictEqual(websiteChallenges, 1)
            }),
          60_000
        )
      }

      if (name === "Firefox") {
        it.effect(
          "preserves website auth routes in an unrelated context while proxy auth is active",
          () =>
            Effect.gen(function*() {
              const served = yield* site
              const local = yield* proxy({ username: "proxy-user", password: "proxy-secret" })
              const proxied = yield* Browser.newPage(options(local.address, [], "proxy-secret"))
              const unrelated = yield* Browser.newPage()
              let directChallenges = 0
              let proxyContextChallenges = 0
              yield* unrelated.route("**/auth", () => {
                directChallenges++
                return Route.provideCredentials({ username: "strider", password: Redacted.make("secret") })
              }, { phase: "auth" })
              yield* proxied.route("**/auth", () => {
                proxyContextChallenges++
                return Route.provideCredentials({ username: "strider", password: Redacted.make("secret") })
              }, { phase: "auth" })
              yield* unrelated.goto(`${served.origin}/auth`)
              assert.strictEqual(directChallenges, 1)
              assert.strictEqual(proxyContextChallenges, 0)
              assert.isFalse(local.requests.some((request) => request.url.endsWith("/auth")))
              yield* proxied.goto(`${served.origin.replace("127.0.0.1", "proxy.test")}/auth`)
              assert.strictEqual(directChallenges, 1)
              assert.strictEqual(proxyContextChallenges, 1)
            }),
          60_000
        )
      }

      if (name === "Chromium") {
        it.effect("does not reuse another context's cached proxy credentials", () =>
          Effect.gen(function*() {
            const served = yield* site
            const local = yield* proxy({ username: "proxy-user", password: "first-proxy" })
            const url = `${served.origin.replace("127.0.0.1", "proxy.test")}/cache-isolation`
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* Browser.newPage(options(local.address, [], "first-proxy"))
              yield* page.goto(url)
            }))
            const page = yield* Browser.newPage(options(local.address, [], "wrong-proxy"))
            const error = yield* page.goto(url).pipe(Deadline.within("10 seconds"), Effect.flip)
            assert.notEqual(error._tag, "Timeout")
          }), 60_000)
      }

      if (name === "Firefox") {
        it.effect(
          "refuses conflicting proxy credentials even after their context closes",
          () =>
            Effect.gen(function*() {
              const served = yield* site
              const local = yield* proxy({ username: "proxy-user", password: "first-proxy" })
              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* Browser.newPage(options(local.address, [], "first-proxy"))
                yield* page.goto(`${served.origin.replace("127.0.0.1", "proxy.test")}/bound`)
              }))
              for (const password of ["different-proxy-password", undefined]) {
                const error = yield* Browser.newContext(options(local.address, [], password)).pipe(Effect.flip)
                assert(UserContext.isUserContextError(error) && error.reason._tag === "Unsupported")
                assert.strictEqual(error.reason.capability, "userContexts.proxy.credentials.isolation")
                assert.notInclude(String(error), "different-proxy-password")
              }
            }),
          60_000
        )
      }

      if (name !== "WebKit") {
        it.effect(
          "keeps authenticated contexts independent and preserves website wrong-password decisions",
          () =>
            Effect.gen(function*() {
              const served = yield* site
              const firstProxy = yield* proxy({ username: "proxy-user", password: "first-proxy" })
              const secondProxy = yield* proxy({ username: "proxy-user", password: "second-proxy" })
              const first = yield* Browser.newPage(options(firstProxy.address, [], "first-proxy"))
              const second = yield* Browser.newPage(options(secondProxy.address, [], "second-proxy"))
              const url = served.origin.replace("127.0.0.1", "proxy.test")
              yield* first.goto(`${url}/one`)
              yield* second.goto(`${url}/two`)
              let challenges = 0
              yield* first.route("**/auth", () =>
                ++challenges === 1
                  ? Route.provideCredentials({ username: "strider", password: Redacted.make("wrong-website-password") })
                  : Route.continue, { phase: "auth" })
              yield* first.goto(`${url}/auth`)
              assert.strictEqual(challenges, 2)
              assert.isTrue(
                firstProxy.requests.some((request) => request.url.endsWith("/one") && request.authenticated)
              )
              assert.isTrue(
                secondProxy.requests.some((request) => request.url.endsWith("/two") && request.authenticated)
              )
              assert.isFalse(firstProxy.requests.some((request) => request.url.endsWith("/two")))
              assert.isFalse(secondProxy.requests.some((request) => request.url.endsWith("/one")))
            }),
          60_000
        )
      }

      it.effect(
        "routes HTTP, HTTPS and WebSocket destinations through a SOCKS5 proxy, which resolves names",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const secure = yield* tlsSite
            const local = yield* socks()
            const page = yield* Browser.newPage(options(`socks5://${local.address}`))
            yield* page.goto(`${served.origin.replace("127.0.0.1", "proxy.test")}/socket`)
            assert.isTrue(
              yield* eventually(() =>
                local.requests.some((request) =>
                  request.remoteDns && request.sent === "GET /ws HTTP/1.1" &&
                  request.received === "HTTP/1.1 101 Switching Protocols"
                )
              )
            )
            // Certificate verification still applies: the untrusted fixture certificate fails the navigation
            const error = yield* page.goto(secure.origin.replace("127.0.0.1", "proxy.test")).pipe(
              Deadline.within("10 seconds"),
              Effect.flip
            )
            assert.notEqual(error._tag, "Timeout")
            const tlsPort = Number(new URL(secure.origin).port)
            assert.isTrue(
              local.requests.some((request) =>
                request.host === "proxy.test" && request.port === tlsPort && request.sent === "tls"
              )
            )
            yield* page.goto(`${served.origin}/socks5-loopback`)
            assert.isTrue(served.served.some((request) => request.path === "/socks5-loopback"))
            assert.isTrue(local.requests.some((request) => request.host === "127.0.0.1"))
            yield* refused(
              options(`socks5://${local.address}`, [], "socks-secret"),
              "userContexts.proxy.socksCredentials"
            )
          }),
        60_000
      )

      it.effect("routes through a SOCKS4 proxy that resolves names, or refuses it", () =>
        Effect.gen(function*() {
          const served = yield* site
          const local = yield* socks()
          if (!(yield* supports("userContexts.proxy.socks4"))) {
            return yield* refused(options(`socks4://${local.address}`), "userContexts.proxy.socks4")
          }
          const page = yield* Browser.newPage(options(`socks4://${local.address}`))
          yield* page.goto(`${served.origin.replace("127.0.0.1", "proxy.test")}/socks4`)
          assert.isTrue(served.served.some((request) => request.path === "/socks4"))
          assert.isTrue(
            local.requests.some((request) => request.version === "socks4a" && request.host === "proxy.test")
          )
          yield* page.goto(`${served.origin}/socks4-loopback`)
          assert.isTrue(local.requests.some((request) => request.host === "127.0.0.1"))
        }), 60_000)

      it.effect("bypasses a domain's subdomains for a leading-dot entry, or refuses it", () =>
        Effect.gen(function*() {
          const served = yield* site
          const local = yield* socks()
          const settings = options(`socks5://${local.address}`, [".proxy.test"])
          if (!(yield* supports("userContexts.proxy.bypassSuffix"))) {
            return yield* refused(settings, "userContexts.proxy.bypassSuffix")
          }
          const page = yield* Browser.newPage(settings)
          const port = new URL(served.origin).port
          yield* page.goto(`http://proxy.test:${port}/apex`)
          assert.isTrue(served.served.some((request) => request.path === "/apex"))
          // sub.proxy.test resolves only inside the proxy, so going direct fails to resolve it
          const error = yield* page.goto(`http://sub.proxy.test:${port}/subdomain`).pipe(
            Deadline.within("10 seconds"),
            Effect.flip
          )
          assert.notEqual(error._tag, "Timeout")
          assert.isFalse(local.requests.some((request) => request.host === "sub.proxy.test"))
        }), 60_000)

      it.effect(
        "reaches an https:// proxy over TLS and verifies its certificate, or refuses it",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const local = yield* proxy(undefined, { tls: yield* selfSigned })
            if (!(yield* supports("userContexts.proxy.https"))) {
              return yield* refused(options(`https://${local.address}`), "userContexts.proxy.https")
            }
            const page = yield* Browser.newPage(options(`https://${local.address}`))
            const error = yield* page.goto(`${served.origin.replace("127.0.0.1", "proxy.test")}/over-tls`).pipe(
              Deadline.within("10 seconds"),
              Effect.flip
            )
            assert.notEqual(error._tag, "Timeout")
            assert.isTrue(local.handshakes.count > 0)
            assert.deepStrictEqual(local.requests, [])
          }),
        60_000
      )

      it.effect("rejects invalid proxy settings without reflecting embedded secrets", () =>
        Effect.gen(function*() {
          for (
            const server of [
              "http://user:embedded-secret@localhost:8000",
              "ftp://localhost:8000",
              "http://localhost:8000/path"
            ]
          ) {
            const error = yield* Browser.newContext(options(server)).pipe(Effect.flip)
            assert(UserContext.isUserContextError(error))
            assert.notInclude(String(error), "embedded-secret")
            assert.include(["InvalidInput", "Unsupported"], error.reason._tag)
          }
        }), 60_000)
    })
  })
}

describe("Chromium proxy implicit bypass replacement", () => {
  layer(services, { excludeTestServices: true })((it) => {
    for (const mode of ["context", "launch"] as const) {
      it.effect(
        `proxies every loopback form and IPv6 link-local through the ${mode} proxy`,
        () =>
          Effect.gen(function*() {
            const local = yield* proxy()
            const served = yield* site
            const port = new URL(served.origin).port
            yield* Effect.gen(function*() {
              const page = mode === "context"
                ? yield* Browser.newPage(options(local.address))
                : yield* (yield* (yield* Browser.Browser).defaultContext.control).newPage
              const direct: Array<string> = []
              for (
                const host of [
                  "localhost",
                  "sub.localhost",
                  "127.0.0.2",
                  "[::1]",
                  "localhost.",
                  "sub.localhost.",
                  "[::ffff:127.0.0.1]"
                ]
              ) {
                const url = new URL(`http://${host}:${port}/loopback`).href
                yield* page.goto(url).pipe(Deadline.within("5 seconds"), Effect.exit)
                if (!local.requests.some((request) => request.url === url)) direct.push(host)
              }
              for (const host of ["[fe80::1234]", "[febf::1234]"]) {
                const url = `http://${host}/link-local`
                yield* page.goto(url).pipe(Deadline.within("5 seconds"), Effect.exit)
                assert.isTrue(local.requests.some((request) => request.url === url), url)
              }
              assert.deepStrictEqual(direct, [], "loopback destinations kept from the proxy")
            }).pipe(Effect.provide(
              Chromium.layer({
                executablePath: chromium.executable,
                ...(mode === "launch" ? { defaultContext: options(local.address) } : {})
              }).pipe(Layer.provide(services))
            ))
          }),
        60_000
      )
    }
  })
})

describe("Chromium trusted TLS proxy", () => {
  layer(services, { excludeTestServices: true })((it) => {
    for (const authenticated of [false, true]) {
      it.effect(
        `routes through a trusted TLS proxy with credentials ${authenticated ? "configured" : "omitted"}`,
        () =>
          Effect.gen(function*() {
            const tls = yield* selfSigned
            const spki = new X509Certificate(tls.cert).publicKey.export({ type: "spki", format: "der" })
            const hash = createHash("sha256").update(spki).digest("base64")
            const served = yield* site
            const local = yield* proxy(authenticated ? { username: "proxy-user", password: "tls-secret" } : undefined, {
              tls
            })
            yield* Effect.gen(function*() {
              assert.isTrue(yield* supports("userContexts.proxy.https"))
              const page = yield* Browser.newPage(
                options(`https://${local.address}`, [], authenticated ? "tls-secret" : undefined)
              )
              yield* page.goto(`${served.origin.replace("127.0.0.1", "proxy.test")}/trusted-proxy`)
              assert.isTrue(served.served.some((request) => request.path === "/trusted-proxy"))
              assert.isTrue(
                local.requests.some((request) => request.url.endsWith("/trusted-proxy") && request.authenticated)
              )
              yield* page.goto(`${served.origin}/tls-proxy-loopback`)
              assert.isTrue(local.requests.some((request) => request.url.endsWith("/tls-proxy-loopback")))
              if (authenticated) {
                const secure = yield* tlsSite
                const combinedProxy = yield* proxy({ username: "proxy-user", password: "tls-secret" }, { tls })
                const accepting = yield* Browser.newPage({
                  ...options(`https://${combinedProxy.address}`, [], "tls-secret"),
                  acceptInsecureCerts: true
                })
                yield* accepting.goto(secure.origin.replace("127.0.0.1", "proxy.test"))
                assert.isTrue(
                  combinedProxy.requests.some((request) => request.method === "CONNECT" && request.authenticated)
                )
              }
            }).pipe(Effect.provide(
              Chromium.layer({
                executablePath: chromium.executable,
                args: [`--ignore-certificate-errors-spki-list=${hash}`]
              }).pipe(Layer.provide(services))
            ))
          }),
        60_000
      )
    }
  })
})

describe("Attached browser proxy refusals", () => {
  layer(services, { excludeTestServices: true })((it) => {
    for (const backend of ["Chromium", "Firefox", "WebKit"] as const) {
      it.effect(
        `${backend} refuses unsupported proxy options according to its capability table`,
        () =>
          Effect.gen(function*() {
            const attached = backend === "Chromium"
              ? (yield* chromiumAttachable(Chromium.layerConnect).start("about:blank", "about:blank")).layer
              : backend === "Firefox"
              ? (yield* firefoxAttachable(Firefox.layerConnect).start("about:blank", "about:blank")).layer
              : WebKit.layerAttach((yield* startMiniBrowser("about:blank")).endpoint).pipe(Layer.provide(services))
            yield* Effect.gen(function*() {
              const createsContexts = yield* supports("userContexts")
              for (
                const [settings, capability] of [
                  [options("https://127.0.0.1:8080"), "userContexts.proxy.https"],
                  [options("socks4://127.0.0.1:8080"), "userContexts.proxy.socks4"],
                  [options("http://127.0.0.1:8080", [".example.com"]), "userContexts.proxy.bypassSuffix"],
                  [options("http://127.0.0.1:8080", [], "secret"), "userContexts.proxy.credentials"]
                ] as const
              ) {
                if (!(yield* supports(capability))) {
                  yield* refused(settings, createsContexts ? capability : "userContexts")
                }
              }
              assert.isFalse(yield* supports("userContexts.proxy.socksCredentials"))
              yield* refused(options("socks5://127.0.0.1:8080", [], "secret"), "userContexts.proxy.socksCredentials")
            }).pipe(Effect.provide(attached))
          }),
        60_000
      )
    }
  })
})
