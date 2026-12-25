/**
 * Temporary: one launch, page load and read of Firefox over a bare WebDriver BiDi client, under the Gecko profiler,
 * which writes its profile when the browser quits by itself. Run from the checkout whose launcher it takes the
 * preferences from. Arguments: the executable, the profile directory and the file for the Gecko profile.
 */
import { spawn } from "node:child_process"
import * as fs from "node:fs"
import * as http from "node:http"
import * as os from "node:os"
import * as path from "node:path"

const [executable, profile, output] = process.argv.slice(2) as [string, string, string]
const launcher = await import(path.join(process.cwd(), "packages/browser/src/internal/firefoxLauncher.ts"))
fs.writeFileSync(
  path.join(profile, "user.js"),
  launcher.profileUserJs("", launcher.prefsFor({}), { ...launcher.untaggedPdfPrefs, ...launcher.startupPagePrefs })
)
const server = http.createServer((_, response) => {
  response.setHeader("content-type", "text/html")
  response.end("<p id=count>0</p>")
})
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
const { port } = server.address() as { port: number }
const home = fs.mkdtempSync(path.join(os.tmpdir(), "trace-home-"))

const epoch = Date.now()
const started = performance.now()
const marks: Record<string, unknown> = { epoch }
const mark = (name: string) => {
  marks[name] = Math.round(performance.now() - started)
}
const child = spawn(executable, ["--headless", "--remote-debugging-port=0", "--no-remote", "--profile", profile], {
  stdio: ["ignore", "ignore", "pipe"],
  env: {
    PATH: process.env["PATH"],
    HOME: home,
    LANG: "C.UTF-8",
    TZ: "UTC",
    MOZ_CRASHREPORTER_DISABLE: "1",
    MOZ_PROFILER_STARTUP: "1",
    MOZ_PROFILER_STARTUP_FEATURES: "js,stackwalk,cpu",
    MOZ_PROFILER_STARTUP_FILTERS: "GeckoMain",
    MOZ_PROFILER_STARTUP_ENTRIES: "8000000",
    MOZ_PROFILER_SHUTDOWN: output
  }
})
let text = ""
const url = await new Promise<string>((resolve) =>
  child.stderr.on("data", (data) => {
    text += data
    const match = text.match(/listening on (ws:\S+)/)
    if (match) resolve(match[1]!)
  })
)
mark("endpoint")
const socket = new WebSocket(`${url}/session`)
await new Promise((resolve) => socket.addEventListener("open", resolve))
let id = 0
const pending = new Map<number, (message: any) => void>()
socket.addEventListener("message", (event) => {
  const message = JSON.parse(String(event.data))
  pending.get(message.id)?.(message)
  pending.delete(message.id)
})
const command = (method: string, params: object) =>
  new Promise<any>((resolve) => {
    pending.set(++id, resolve)
    socket.send(JSON.stringify({ id, method, params }))
  })
await command("session.new", { capabilities: {} })
mark("available")
const userContext = (await command("browser.createUserContext", {})).result.userContext
const context = (await command("browsingContext.create", { type: "tab", userContext })).result.context
mark("pageOpen")
await command("browsingContext.navigate", { context, url: `http://127.0.0.1:${port}/`, wait: "complete" })
mark("loaded")
await command("script.evaluate", {
  expression: "document.querySelector('#count').textContent",
  target: { context },
  awaitPromise: false
})
mark("read")
void command("browser.close", {})
if (child.exitCode === null && child.signalCode === null) await new Promise((resolve) => child.on("exit", resolve))
mark("closed")
server.close()
fs.rmSync(home, { recursive: true, force: true })
console.log(JSON.stringify(marks))
process.exit(0)
