/**
 * The adapter suite's site closes with its scope, whatever its WebSocket clients left open.
 */
import { assert, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Scope from "effect/Scope"
import * as net from "node:net"
import { site } from "./adapter/harness.ts"

// Upgrades `/ws` on a raw socket and resolves once the site has switched protocols.
const upgraded = (origin: string, options?: { readonly allowHalfOpen?: boolean }) =>
  new Promise<net.Socket>((resolve, reject) => {
    const { port } = new URL(origin)
    const socket = net.connect(
      { port: Number(port), host: "127.0.0.1", allowHalfOpen: options?.allowHalfOpen ?? false },
      () => {
        socket.write(
          "GET /ws HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
            "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n"
        )
      }
    )
    socket.once(
      "data",
      (data) => data.toString().startsWith("HTTP/1.1 101") ? resolve(socket) : reject(new Error(data.toString()))
    )
    socket.once("error", reject)
  })

const resetAndWait = (socket: net.Socket) =>
  new Promise<void>((resolve) => {
    socket.once("close", () => setTimeout(resolve, 50))
    socket.resetAndDestroy()
  })

const closeWithin = async (scope: Scope.Closeable, ms: number) => {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const closed = Effect.runPromise(Scope.close(scope, Exit.void)).then(() => "closed" as const)
    const deadline = new Promise<"pending">((resolve) => {
      timer = setTimeout(() => resolve("pending"), ms)
    })
    return await Promise.race([closed, deadline])
  } finally {
    clearTimeout(timer)
  }
}

it("closes with its scope after a WebSocket client leaves without a close frame", async () => {
  const scope = Effect.runSync(Scope.make())
  const { origin } = await Effect.runPromise(Scope.provide(site, scope))
  const socket = await upgraded(origin)
  // A tunnel cut under the socket: the site sees FIN, and no close frame
  socket.destroy()
  const closed = Effect.runPromise(Scope.close(scope, Exit.void)).then(() => "closed" as const)
  const deadline = new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), 1000))
  assert.strictEqual(await Promise.race([closed, deadline]), "closed")
})

it("closes with its scope while a WebSocket client is still connected", async () => {
  const scope = Effect.runSync(Scope.make())
  const { origin } = await Effect.runPromise(Scope.provide(site, scope))
  const socket = await upgraded(origin)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const closed = Effect.runPromise(Scope.close(scope, Exit.void)).then(() => "closed" as const)
    const deadline = new Promise<"pending">((resolve) => {
      timer = setTimeout(() => resolve("pending"), 1000)
    })
    assert.strictEqual(await Promise.race([closed, deadline]), "closed")
  } finally {
    clearTimeout(timer)
    socket.destroy()
  }
})

it("absorbs a peer reset on an open WebSocket connection", async () => {
  const scope = Effect.runSync(Scope.make())
  const { origin } = await Effect.runPromise(Scope.provide(site, scope))
  const socket = await upgraded(origin)
  await resetAndWait(socket)
  assert.strictEqual(await closeWithin(scope, 1000), "closed")
})

it("absorbs a peer reset after the site answers a WebSocket close frame", async () => {
  const scope = Effect.runSync(Scope.make())
  const { origin } = await Effect.runPromise(Scope.provide(site, scope))
  const socket = await upgraded(origin, { allowHalfOpen: true })
  const serverEnded = new Promise<void>((resolve) => {
    socket.once("end", resolve)
    socket.resume()
  })
  // Masked empty close frame (FIN=1, opcode=8, MASK=1, length=0): upgrade answers with socket.end().
  socket.write(Buffer.from([0x88, 0x80, 0, 0, 0, 0]))
  await serverEnded
  await resetAndWait(socket)
  assert.strictEqual(await closeWithin(scope, 1000), "closed")
})
