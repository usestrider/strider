/**
 * TCP ports for the tests: one nothing listens on now, whether something listens on one, and a server's own on both
 * loopback addresses.
 */
import * as Effect from "effect/Effect"
import * as net from "node:net"

/** A port nothing listens on now. */
export const freePort = Effect.callback<number>((resume) => {
  const server = net.createServer()
  server.listen(0, "127.0.0.1", () => {
    const port = (server.address() as net.AddressInfo).port
    server.close(() => resume(Effect.succeed(port)))
  })
})

/** Whether a TCP connection to the port on loopback is accepted. */
export const listening = (port: number) =>
  Effect.callback<boolean>((resume) => {
    const socket = net.connect(port, "127.0.0.1", () => {
      socket.destroy()
      resume(Effect.succeed(true))
    })
    socket.once("error", () => {
      socket.destroy()
      resume(Effect.succeed(false))
    })
  })

/** A free port a server holds, on every address, until the scope closes. */
export const heldPort = Effect.acquireRelease(
  Effect.callback<net.Server>((resume) => {
    const server = net.createServer()
    server.listen(0, () => resume(Effect.succeed(server)))
  }),
  (server) => Effect.callback<void>((resume) => void server.close(() => resume(Effect.void)))
).pipe(Effect.map((server) => (server.address() as net.AddressInfo).port))

const bind = (server: net.Server, port: number, host: string) =>
  Effect.callback<number, NodeJS.ErrnoException>((resume) => {
    const failed = (error: NodeJS.ErrnoException) => resume(Effect.fail(error))
    server.once("error", failed)
    server.listen(port, host, () => {
      server.removeListener("error", failed)
      resume(Effect.succeed((server.address() as net.AddressInfo).port))
    })
  })

/** Stops listening; a server that isn't listening is left as it is. */
const close = (server: net.Server) => Effect.callback<void>((resume) => void server.close(() => resume(Effect.void)))

/**
 * Has the server listen on `127.0.0.1` and on `::1` at one port until the scope closes, and returns the port, so that
 * `localhost` reaches this server whatever else runs. A port another process holds on either address is passed over for
 * another. A machine without IPv6 loopback serves `127.0.0.1` alone. The scope's close destroys every connection.
 */
export const listenOnLoopback = Effect.fnUntraced(function*(server: net.Server, firstCandidate?: number) {
  const connections = new Set<net.Socket>()
  server.on("connection", (socket: net.Socket) => {
    connections.add(socket)
    socket.once("close", () => connections.delete(socket))
  })
  // What `::1` accepts, the server serves as its own.
  const ipv6 = net.createServer(
    { allowHalfOpen: (server as { allowHalfOpen?: boolean }).allowHalfOpen, noDelay: true },
    (socket) => server.emit("connection", socket)
  )
  yield* Effect.addFinalizer(() =>
    Effect.suspend(() => {
      for (const socket of connections) socket.destroy()
      return Effect.all([close(server), close(ipv6)], { discard: true })
    })
  )
  let candidate = firstCandidate
  return yield* Effect.suspend(() => {
    const first = candidate ?? 0
    candidate = undefined
    return bind(server, first, "127.0.0.1")
  }).pipe(
    Effect.tap((port) =>
      bind(ipv6, port, "::1").pipe(
        Effect.catchIf(
          (error) => error.code === "EADDRNOTAVAIL" || error.code === "EAFNOSUPPORT",
          () => Effect.succeed(port)
        ),
        Effect.tapError(() => close(server))
      )
    ),
    Effect.retry({ while: (error) => error.code === "EADDRINUSE", times: 8 }),
    Effect.orDie
  )
})
