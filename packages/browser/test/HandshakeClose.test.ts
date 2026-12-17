/** A WebSocket the browser closes during the connect handshake: the close code and reason reach `ConnectionFailed`. */
import { NodeSocket } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import type { Browser } from "@usestrider/browser"
import { Chromium } from "@usestrider/browser/chromium"
import { Firefox } from "@usestrider/browser/firefox"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { createHash } from "node:crypto"
import * as http from "node:http"
import type * as net from "node:net"

// A WebSocket server that accepts, reads the client's first frame (its first command), and closes with 4123 "Oh my!"
const closingServer = Effect.acquireRelease(
  Effect.callback<{ readonly server: http.Server; readonly sockets: Set<net.Socket>; readonly port: number }>(
    (resume) => {
      const sockets = new Set<net.Socket>()
      const server = http.createServer((_request, response) => response.writeHead(404).end())
      server.on("upgrade", (request: http.IncomingMessage, socket: net.Socket) => {
        sockets.add(socket)
        socket.on("close", () => sockets.delete(socket))
        socket.on("error", () => {})
        const key = request.headers["sec-websocket-key"]
        const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64")
        socket.write(
          `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
        )
        socket.once("data", () => {
          const reason = Buffer.from("Oh my!")
          const payload = Buffer.concat([Buffer.from([4123 >> 8, 4123 & 0xff]), reason])
          socket.end(Buffer.concat([Buffer.from([0x88, payload.length]), payload]))
        })
      })
      server.listen(0, "127.0.0.1", () => {
        const address = server.address() as net.AddressInfo
        resume(Effect.succeed({ server, sockets, port: address.port }))
      })
    }
  ),
  ({ server, sockets }) =>
    Effect.callback<void>((resume) => {
      for (const socket of sockets) socket.destroy()
      server.close(() => resume(Effect.void))
    })
)

const connectFailure = (layer: Layer.Layer<Browser.Browser, Browser.BrowserError>) =>
  Layer.build(layer).pipe(Effect.scoped, Effect.flip)

describe("A WebSocket closed during the connect handshake", () => {
  it.live("CDP: ConnectionFailed's hint carries the close code and reason", () =>
    Effect.gen(function*() {
      const { port } = yield* closingServer
      const error = yield* connectFailure(
        Chromium.layerConnect(`ws://127.0.0.1:${port}/devtools/browser/x`).pipe(
          Layer.provide(NodeSocket.layerWebSocketConstructor)
        )
      )
      assert.strictEqual(error.reason._tag, "ConnectionFailed")
      assert.include(error.message, "The WebSocket closed with code 4123: Oh my!", error.message)
    }).pipe(Effect.scoped))

  it.live("BiDi: ConnectionFailed's hint carries the close code and reason", () =>
    Effect.gen(function*() {
      const { port } = yield* closingServer
      const error = yield* connectFailure(
        Firefox.layerConnect(`ws://127.0.0.1:${port}/session`).pipe(
          Layer.provide(NodeSocket.layerWebSocketConstructor)
        )
      )
      assert.strictEqual(error.reason._tag, "ConnectionFailed")
      assert.include(error.message, "The WebSocket closed with code 4123: Oh my!", error.message)
    }).pipe(Effect.scoped))
})
