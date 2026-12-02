import { assert, describe, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Scope from "effect/Scope"
import * as http from "node:http"
import * as net from "node:net"
import { proxy } from "./integration/adapter/proxy.ts"
import { ProxyPorts } from "./integration/adapter/proxyPorts.ts"
import { socks } from "./integration/adapter/socks.ts"

it.effect("refuses CONNECT destinations outside the fixture's proxy.test hostname", () =>
  Effect.gen(function*() {
    const local = yield* proxy()
    const port = Number(local.address.split(":")[1])
    const status = yield* Effect.callback<number>((resume) => {
      const request = http.request({ host: "127.0.0.1", port, method: "CONNECT", path: local.address })
      request.on("connect", (response, socket) => {
        socket.destroy()
        resume(Effect.succeed(response.statusCode!))
      })
      request.on("error", (error) => resume(Effect.die(error)))
      request.end()
      return Effect.sync(() => request.destroy())
    })
    assert.strictEqual(status, 502)
  }))

/** Whether a fresh listener can bind `address`'s port: false while something else holds it. */
const free = (address: string) =>
  Effect.callback<boolean>((resume) => {
    const server = net.createServer()
    server.once("error", () => resume(Effect.succeed(false)))
    server.listen(Number(address.split(":")[1]), "127.0.0.1", () => server.close(() => resume(Effect.succeed(true))))
  })

describe("proxy fixture ports", () => {
  const fixtures = [
    [
      "HTTP proxy",
      proxy({ username: "proxy-user", password: "proxy-secret" }).pipe(Effect.map((local) => local.address))
    ],
    ["SOCKS proxy", socks().pipe(Effect.map((local) => local.address))]
  ] as const
  for (const [name, fixture] of fixtures) {
    it.effect(`keeps a closed ${name}'s port bound while ProxyPorts lives, so no later proxy gets its address`, () =>
      Effect.gen(function*() {
        const ports = yield* Scope.make()
        const layer = Layer.buildWithScope(ProxyPorts.layer, ports)
        const context = yield* layer
        const address = yield* Effect.scoped(fixture).pipe(
          Effect.provideContext(context)
        )
        assert.isFalse(yield* free(address), `${address} was released before the browser's lifetime ended`)
        yield* Scope.close(ports, Exit.void)
        assert.isTrue(yield* free(address), `${address} stayed bound after ProxyPorts closed`)
      }))

    it.effect(`releases a ${name}'s port with its own scope without ProxyPorts`, () =>
      Effect.gen(function*() {
        const address = yield* Effect.scoped(fixture)
        assert.isTrue(yield* free(address))
      }))
  }
})
