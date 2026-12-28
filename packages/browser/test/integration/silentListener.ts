/** Listeners holding loopback ports for a test, such as the one a launch is to find taken. */
import * as Effect from "effect/Effect"
import * as Random from "effect/Random"
import { createServer, type Server, type Socket } from "node:net"

/** Register cleanup before binding, including failed or interrupted binds. */
export const listen = Effect.fnUntraced(function*(server: Server, port: number) {
  yield* Effect.addFinalizer(() => Effect.sync(() => server.close()))
  yield* Effect.callback<void, Error>((resume) => {
    server.once("error", (error) => resume(Effect.fail(error)))
    server.listen(port, "127.0.0.1", () => resume(Effect.void))
  })
})

/** Acquire a fixture port before launch; only an occupied candidate permits another allocation. */
export const silentListener = Effect.fnUntraced(function*(
  onConnection: (socket: Socket) => void,
  firstCandidate?: number
) {
  let first = firstCandidate
  return yield* Effect.suspend(() =>
    Effect.gen(function*() {
      const port = first ?? (yield* Random.nextIntBetween(49152, 65535))
      first = undefined
      const sockets = new Set<Socket>()
      const server = createServer((socket) => {
        sockets.add(socket)
        socket.on("close", () => sockets.delete(socket))
        socket.on("error", () => {})
        onConnection(socket)
      })
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const socket of sockets) socket.destroy()
        })
      )
      yield* listen(server, port)
      return port
    })
  ).pipe(Effect.retry({
    while: (error) => "code" in error && error.code === "EADDRINUSE",
    times: 8
  }))
})
