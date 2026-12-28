/** Temporary diagnostic, removed before delivery: one library's recorded TinyMCE scenario, in a checkout's own process. */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Browser } from "@usestrider/browser"
import { Firefox } from "@usestrider/browser/firefox"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as ManagedRuntime from "effect/ManagedRuntime"
import * as Socket from "effect/socket/Socket"
import * as fs from "node:fs"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { firefox } from "playwright-core"
import { scenarios } from "./scenarios.ts"

const [library, executablePath, har] = process.argv.slice(2) as ["strider" | "playwright", string, string]
const scenario = scenarios.find((s) => s.name === "the-internet-iframe")!
const files = { temporary: (name: string) => name, recording: () => har }

interface Frame {
  readonly dir: "send" | "recv"
  readonly t: number
  readonly data: string
}
let frames: Array<Frame> = []
const push = (dir: Frame["dir"], data: unknown) => frames.push({ dir, t: performance.now(), data: String(data) })
const sockets = Layer.succeed(Socket.WebSocketConstructor)((url, options) => {
  const init = options === undefined || typeof options === "string" || Array.isArray(options)
    ? options
    : {
      ...(options.protocols === undefined ? {} : { protocols: options.protocols }),
      ...(options.headers === undefined ? {} : { headers: options.headers })
    }
  const socket = new globalThis.WebSocket(url, init as never)
  const send = socket.send.bind(socket)
  socket.send = (data) => {
    push("send", data)
    send(data)
  }
  socket.addEventListener("message", (event) => push("recv", event.data))
  return socket
})

const strider = async () => {
  const runtime = ManagedRuntime.make(
    Firefox.layer({ executablePath }).pipe(Layer.provide(sockets), Layer.provideMerge(NodeServices.layer))
  )
  await runtime.runPromise(Browser.Browser)
  return {
    run: () => runtime.runPromise(Effect.scoped(scenario.strider("", files))),
    close: () => runtime.dispose()
  }
}

const playwright = async () => {
  const browser = await firefox.launch({ executablePath, headless: true })
  const run = () => scenario.playwright!(browser, "", files)
  return { run, close: () => browser.close() }
}

const measure = (all: ReadonlyArray<Frame>) => {
  const received = all.filter((f) => f.dir === "recv")
  const sent = all.filter((f) => f.dir === "send").map((f) => JSON.parse(f.data) as { id: number; method: string })
  const methods = new Map(sent.map((c) => [c.id, c.method]))
  const describe = (frame: Frame) => {
    const message = JSON.parse(frame.data) as { id?: number; type: string; method?: string }
    return message.id === undefined ? message.method ?? message.type : `reply to ${methods.get(message.id)}`
  }
  const gaps = received.slice(1)
    .map((f, i) => ({ ms: f.t - received[i]!.t, previous: received[i]!, next: f }))
    .filter((gap) => gap.ms >= 30)
    .map((gap) => ({ ms: gap.ms, between: `${describe(gap.previous)} -> ${describe(gap.next)}` }))
  return {
    commands: sent.length,
    gapCount: gaps.length,
    gapMs: gaps.reduce((a, gap) => a + gap.ms, 0),
    gaps
  }
}

process.chdir(path.dirname(har))
const arm = await (library === "strider" ? strider() : playwright())

process.on("message", async (request: { readonly trace: boolean }) => {
  frames = []
  let error: string | null = null
  const started = performance.now()
  try {
    const text = await arm.run()
    if (text !== scenario.expected) error = `Read ${JSON.stringify(text)}`
  } catch (cause) {
    error = String(cause)
  }
  const ms = performance.now() - started
  // A reply still on its way belongs to this run, outside its time
  await new Promise((resolve) => setTimeout(resolve, 100))
  process.send!({
    ms,
    error,
    ...(library === "strider" ? measure(frames) : {}),
    frames: request.trace ? frames.map((f) => ({ ...f, data: f.data.slice(0, 3000) })) : null
  })
})
process.on("disconnect", async () => {
  await arm.close()
  process.exit(0)
})
process.send!({ ready: true, resolved: fs.realpathSync(fileURLToPath(import.meta.resolve("@usestrider/browser"))) })
