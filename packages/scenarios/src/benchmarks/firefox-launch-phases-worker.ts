/**
 * One arm of `firefox-launch-phases`: the `launch` scenario's program, with the time each of its boundaries passed.
 * It is copied into both measured checkouts, so it uses only the public API and resolves imports to their own code.
 */
import type * as SocketModule from "effect/socket/Socket"
import type { Marks, WireMessage } from "./firefox-launch-phases.ts"

const [library, origin, executablePath] = process.argv.slice(2) as ["strider" | "playwright", string, string]

interface Attempt {
  readonly marks: Marks
  readonly messages: Array<WireMessage>
  readonly value: string
}

// Set for the round in progress, so the socket wrapper writes into it
let current: { started: number; log: boolean; marks: Marks; messages: Array<WireMessage> }
const now = () => performance.now() - current.started
const mark = (name: keyof Marks) => {
  current.marks[name] = now()
}

const described = (direction: "send" | "receive", data: unknown): WireMessage => {
  const { id, method, type } = JSON.parse(String(data))
  return { at: now(), direction, id, method, type }
}

let prepare: (userDataDir: string) => Promise<void>

const strider = async (): Promise<() => Promise<string>> => {
  const NodeServices = await import("@effect/platform-node/NodeServices")
  const NodeSocket = await import("@effect/platform-node/NodeSocket")
  const { Browser } = await import("@usestrider/browser")
  const { Firefox } = await import("@usestrider/browser/firefox")
  const Effect = await import("effect/Effect")
  const Layer = await import("effect/Layer")
  const ManagedRuntime = await import("effect/ManagedRuntime")
  // Effect 4.0 had this module under `unstable`, and older checkouts have that Effect
  const load = (specifier: string): Promise<typeof SocketModule> => import(specifier)
  const Socket = await load("effect/socket/Socket").catch(() => load("effect/unstable/socket/Socket"))

  type Constructor = typeof SocketModule.WebSocketConstructor.Service
  const sockets = Layer.effect(Socket.WebSocketConstructor)(
    Effect.map(Socket.WebSocketConstructor, (make): Constructor => (url, options) => {
      // Strider connects once it has read the endpoint Firefox prints
      mark("endpoint")
      const socket = make(url, options)
      if (current.log) {
        const messages = current.messages
        const send = socket.send.bind(socket)
        socket.send = (data: any) => {
          messages.push(described("send", data))
          send(data)
        }
        socket.addEventListener("message", (event: any) => messages.push(described("receive", event.data)))
      }
      return socket
    })
  ).pipe(Layer.provide(NodeSocket.layerWebSocketConstructor))
  const layerWith = (userDataDir: string | undefined) =>
    Firefox.layer({ executablePath, userDataDir }).pipe(
      Layer.provide(sockets),
      Layer.provideMerge(NodeServices.layer)
    )

  // Temporary: one launch and one page on a directory that stays, quit by Firefox itself
  prepare = async (userDataDir) => {
    const runtime = ManagedRuntime.make(layerWith(userDataDir))
    try {
      await runtime.runPromise(Effect.scoped(Effect.asVoid(Browser.newPage())))
    } finally {
      await runtime.dispose()
    }
  }
  const layer = layerWith(undefined)

  return async () => {
    Object.assign(globalThis, { striderCopyMs: undefined })
    const runtime = ManagedRuntime.make(layer)
    try {
      await runtime.runPromise(Effect.void)
      mark("available")
      const copied = (globalThis as { striderCopyMs?: number }).striderCopyMs
      if (copied !== undefined) current.marks.copy = copied
      const value = await runtime.runPromise(Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        mark("pageOpen")
        yield* page.goto(`${origin}/benchmark`)
        const text = yield* page.locator("#count").readText
        mark("read")
        return text
      })))
      mark("pageClosed")
      return value
    } finally {
      await runtime.dispose()
      mark("browserClosed")
    }
  }
}

const playwright = async (): Promise<() => Promise<string>> => {
  const { firefox } = await import("playwright-core")
  return async () => {
    const browser = await firefox.launch({ executablePath, headless: true })
    mark("available")
    try {
      const page = await browser.newPage()
      mark("pageOpen")
      try {
        await page.goto(`${origin}/benchmark`)
        const value = (await page.locator("#count").textContent()) ?? ""
        mark("read")
        return value
      } finally {
        await page.close()
        mark("pageClosed")
      }
    } finally {
      await browser.close()
      mark("browserClosed")
    }
  }
}

const run = await (library === "strider" ? strider() : playwright())

process.on("message", async (message: { log: boolean } | { prepare: string } | "exit") => {
  if (message === "exit") return process.exit(0)
  if ("prepare" in message) {
    const started = performance.now()
    // The socket wrapper marks into the round in progress, so preparing is one too
    current = { started, log: false, marks: {}, messages: [] }
    try {
      await prepare(message.prepare)
      process.send!({ prepared: performance.now() - started })
    } catch (error) {
      process.send!({ error: error instanceof Error ? error.stack : String(error) })
    }
    return
  }
  current = { started: performance.now(), log: message.log, marks: {}, messages: [] }
  try {
    const value = await run()
    process.send!({ marks: current.marks, messages: current.messages, value } satisfies Attempt)
  } catch (error) {
    process.send!({ error: error instanceof Error ? error.stack : String(error) })
  }
})
process.send!({ ready: true })
