/** Temporary diagnostic, removed before delivery: one library's recorded login, in a checkout's own process. */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Browser, Expect, Route } from "@usestrider/browser"
import { Firefox } from "@usestrider/browser/firefox"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as ManagedRuntime from "effect/ManagedRuntime"
import * as Socket from "effect/socket/Socket"
import * as fs from "node:fs"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { firefox } from "playwright-core"

const [library, executablePath, har] = process.argv.slice(2) as ["strider" | "playwright", string, string]
const host = "https://the-internet.herokuapp.com"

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
  const login = Effect.gen(function*() {
    const context = yield* Browser.newContext()
    yield* context.route("**/*", yield* Route.fromHar(har))
    const page = yield* context.newPage
    yield* page.goto(`${host}/login`)
    yield* page.getByLabel("Username").fill("tomsmith")
    yield* page.getByLabel("Password").fill("SuperSecretPassword!")
    yield* page.getByRole("button", { name: "Login" }).click()
    yield* page.getByText("You logged into a secure area!").pipe(Expect.toBeVisible)
    return yield* page.getByRole("heading", { level: 2 }).readText
  })
  return { run: () => runtime.runPromise(Effect.scoped(login)), close: () => runtime.dispose() }
}

const playwright = async () => {
  const browser = await firefox.launch({ executablePath, headless: true })
  const run = async () => {
    const context = await browser.newContext()
    try {
      await context.routeFromHAR(har, { notFound: "abort" })
      const page = await context.newPage()
      await page.goto(`${host}/login`)
      await page.getByLabel("Username").fill("tomsmith")
      await page.getByLabel("Password").fill("SuperSecretPassword!")
      await page.getByRole("button", { name: "Login" }).click()
      await page.getByText("You logged into a secure area!").waitFor()
      return (await page.getByRole("heading", { level: 2 }).textContent()) ?? ""
    } finally {
      await context.close()
    }
  }
  return { run, close: () => browser.close() }
}

const measure = (all: ReadonlyArray<Frame>) => {
  const received = all.filter((f) => f.dir === "recv")
  const gaps = received.slice(1).map((f, i) => f.t - received[i]!.t).filter((gap) => gap >= 30)
  const sent = all.filter((f) => f.dir === "send").map((f) => JSON.parse(f.data) as { id: number; method: string })
  const disowns = new Set(sent.filter((c) => c.method === "network.disownData").map((c) => c.id))
  const replies = received.map((f) => JSON.parse(f.data) as { id?: number; type: string })
    .filter((m) => m.id !== undefined && disowns.has(m.id))
  return {
    commands: sent.length,
    disown: disowns.size,
    refused: replies.filter((m) => m.type === "error").length,
    unanswered: disowns.size - replies.length,
    gapCount: gaps.length,
    gapMs: gaps.reduce((a, b) => a + b, 0)
  }
}

process.chdir(path.dirname(har))
const arm = await (library === "strider" ? strider() : playwright())

process.on("message", async (request: { readonly trace: boolean; readonly expected: string }) => {
  frames = []
  let error: string | null = null
  const started = performance.now()
  try {
    const text = await arm.run()
    if (text.replace(/\s+/g, " ").trim() !== request.expected) error = `Read ${JSON.stringify(text)}`
  } catch (cause) {
    error = String(cause)
  }
  const ms = performance.now() - started
  // A reply still on its way belongs to this login, outside its time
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
