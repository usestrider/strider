import { assert, describe, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Scope from "effect/Scope"
import * as http from "node:http"
import * as net from "node:net"
import * as os from "node:os"
import { vi } from "vitest"
import { site, siteFrom } from "./integration/adapter/harness.ts"

// The harness names the integration environment's OpenSSL, which nothing here runs.
vi.mock("./integration/browsers.ts", () => ({ openssl: "openssl" }))

const hasIPv6 = Object.values(os.networkInterfaces()).some((addresses) =>
  addresses?.some((each) => each.address === "::1")
)

/** Another process's server on `::1`, for the scope; its port. */
const squatter = Effect.acquireRelease(
  Effect.callback<http.Server>((resume) => {
    const server = http.createServer((_request, response) => response.end("another listener answered"))
    server.listen(0, "::1", () => resume(Effect.succeed(server)))
  }),
  (server) =>
    Effect.callback<void>((resume) => {
      server.closeAllConnections()
      server.close(() => resume(Effect.void))
    })
).pipe(Effect.map((server) => (server.address() as net.AddressInfo).port))

const get = (url: string) => Effect.promise(() => fetch(url).then((response) => response.text()))

/** A connection to `::1` left open, and its closing. */
const connect = (port: number) =>
  Effect.promise(() =>
    new Promise<{ closed: Promise<void> }>((resolve, reject) => {
      const socket = net.connect(port, "::1", () => resolve({ closed }))
      const closed = new Promise<void>((done) => socket.once("close", () => done()))
      socket.on("error", reject)
      socket.resume()
    })
  )

describe.skipIf(!hasIPv6)("the test site on IPv6 loopback", () => {
  it.effect("takes another port when a process already holds its first one on ::1", () =>
    Effect.gen(function*() {
      const taken = yield* squatter
      const served = yield* siteFrom(taken)
      assert.include(yield* get(`${served.crossSite}/page`), "<p>/page</p>")
      assert.notStrictEqual(Number(new URL(served.origin).port), taken)
    }))

  it.effect("holds its port on ::1 until its scope closes", () =>
    Effect.gen(function*() {
      const served = yield* site
      const outcome = yield* Effect.callback<string>((resume) => {
        const server = net.createServer()
        server.once("error", (error: NodeJS.ErrnoException) => resume(Effect.succeed(error.code ?? error.message)))
        server.listen(Number(new URL(served.origin).port), "::1", () => {
          server.close(() => resume(Effect.succeed("bound")))
        })
      })
      assert.strictEqual(outcome, "EADDRINUSE")
    }))

  it.live("serves requests and WebSockets over localhost, and closes with connections open on ::1", () =>
    Effect.gen(function*() {
      const scope = yield* Scope.make()
      const served = yield* Scope.provide(site, scope)
      const port = Number(new URL(served.origin).port)
      assert.include(yield* get(`${served.crossSite}/page`), "<p>/page</p>")
      const webSocket = new WebSocket(`${served.crossSite.replace("http", "ws")}/ws`)
      const webSocketClosed = new Promise<void>((done) => webSocket.addEventListener("close", () => done()))
      yield* Effect.promise(() =>
        new Promise((resolve, reject) => {
          webSocket.addEventListener("open", resolve)
          webSocket.addEventListener("error", reject)
        })
      )
      const open = yield* connect(port)
      yield* Scope.close(scope, Exit.void).pipe(Effect.timeout("5 seconds"))
      yield* Effect.promise(() => Promise.all([open.closed, webSocketClosed])).pipe(Effect.timeout("5 seconds"))
    }))
})
