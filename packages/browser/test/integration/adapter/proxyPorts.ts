/**
 * The lifetime of the proxy fixtures' ports. Firefox keeps proxy credentials by proxy address for as long as the
 * browser runs, so a browser shared by cases must never meet two proxies at one address. Linux hands a port that was
 * just released back to the next `listen(0)`, so with this service provided, `proxy` and `socks` keep their port bound
 * until its scope closes: past their own scope they only refuse connections.
 */
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Scope from "effect/Scope"
import type * as net from "node:net"

export class ProxyPorts extends Context.Service<ProxyPorts, Scope.Scope>()("integration/ProxyPorts") {
  /** Holds the ports until the layer's scope closes, as a browser layer's does. */
  static readonly layer = Layer.effect(ProxyPorts, Effect.scope)
}

/**
 * Acquires a proxy fixture's listener and releases it with the case: its connections end, and its port is unbound
 * then, or, with `ProxyPorts` provided, when that scope closes.
 */
export const listening = Effect.fnUntraced(function*<
  A extends { readonly server: net.Server; readonly sockets: Set<net.Socket> }
>(acquire: Effect.Effect<A>) {
  const ports = yield* Effect.serviceOption(ProxyPorts)
  return yield* Effect.acquireRelease(acquire, ({ server, sockets }) =>
    Effect.gen(function*() {
      for (const socket of sockets) socket.destroy()
      if (Option.isNone(ports)) return yield* close(server)
      server.on("connection", (socket) => socket.destroy())
      yield* Scope.addFinalizer(ports.value, close(server))
    }))
})

const close = (server: net.Server) =>
  Effect.callback<void>((resume) => {
    server.close(() => resume(Effect.void))
  })
