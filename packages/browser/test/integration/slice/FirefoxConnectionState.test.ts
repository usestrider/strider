/** The browser's connection state on Firefox (`connectionState.ts`): launched, and attached to a started browser. */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { assert, describe, it } from "@effect/vitest"
import { Browser, Deadline, PageNavigation } from "@usestrider/browser"
import { Firefox } from "@usestrider/browser/firefox"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import { site } from "../adapter/harness.ts"
import { firefox } from "../browsers.ts"
import { connectionState, firefoxStartable } from "./connectionState.ts"

connectionState(
  "Firefox",
  Firefox.layer({ executablePath: firefox.executable }).pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeSocket.layerWebSocketConstructor))
  ),
  firefoxStartable((endpoint) => Firefox.layerConnect(endpoint))
)

const startable = firefoxStartable((endpoint) => Firefox.layerConnect(endpoint))

describe("Firefox inspect under a dialog", () => {
  it.live(
    "succeeds on a tab showing an undecided alert, inspected before it or not",
    () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const { endpoint } = yield* startable.start
        const context = yield* Layer.build(
          startable.attach(endpoint).pipe(Layer.provide(NodeSocket.layerWebSocketConstructor))
        )
        const browser = Context.get(context, Browser.Browser)
        const known = new Set((yield* browser.pages).map((page) => page.id))
        const opener = yield* (yield* browser.pages)[0]!.control
        for (const before of [false, true]) {
          const url = `${origin}/fixture?html=${before}`
          yield* opener.evaluateInMainWorld((url: string) => {
            window.open(url)
          }, url)
          const listed = yield* browser.pages.waitFor((pages) => pages.some((page) => !known.has(page.id)))
          const tab = listed.find((page) => !known.has(page.id))!
          known.add(tab.id)
          yield* tab.status.waitFor((status) =>
            status._tag === "Open" && status.url === url && status.document.readiness === "complete"
          )
          if (before) yield* Effect.scoped(tab.inspect)
          // Opens an alert nothing will decide, without making the page's isolated world
          yield* Effect.scoped(Effect.flatMap(tab.control, (page) =>
            page.evaluateInMainWorld(() => {
              setTimeout(() => alert("x"), 0)
            })))
          yield* tab.status.waitFor((status) => status._tag === "Open" && Option.isSome(status.prompt))
          yield* Effect.scoped(tab.inspect).pipe(Deadline.within("2 seconds"))
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000
  )
})

const worker = (source: string) => `new Worker(URL.createObjectURL(new Blob([${JSON.stringify(source)}])))`

const idle = "onmessage = () => {}"

/** A worker that starts a worker, and says so once that one runs. */
const nested = `const inner = ${worker(`postMessage("up"); ${idle}`)}; inner.onmessage = () => postMessage("up")`

/**
 * Opens each tab's document over a BiDi session of its own, and waits for the ready message of each worker it expects.
 * The first tab is the one the browser started with. The session ends before this returns, leaving what `after` ran.
 * The page itself then goes to each of `next`, as Firefox before 161 can drop a page a command leaves from its
 * back/forward cache (`leaveFromPage.ts`).
 */
const openTabs = (
  endpoint: string,
  tabs: ReadonlyArray<{ readonly url: string; readonly next?: ReadonlyArray<string>; readonly after?: string }>
) =>
  Effect.promise(async () => {
    const ws = new WebSocket(`${endpoint}/session`)
    await new Promise((resolve) => (ws.onopen = resolve))
    let next = 0
    const call = (method: string, params: object) =>
      new Promise<any>((resolve, reject) => {
        const id = ++next
        const listener = (message: MessageEvent) => {
          const data = JSON.parse(String(message.data))
          if (data.id !== id) return
          ws.removeEventListener("message", listener)
          if (data.type === "success") resolve(data.result)
          else reject(new Error(`${method}: ${data.message}`))
        }
        ws.addEventListener("message", listener)
        ws.send(JSON.stringify({ id, method, params }))
      })
    await call("session.new", { capabilities: { alwaysMatch: { unhandledPromptBehavior: { default: "ignore" } } } })
    const { contexts } = await call("browsingContext.getTree", {})
    for (const [index, tab] of tabs.entries()) {
      const context = index === 0
        ? contexts[0].context
        : (await call("browsingContext.create", { type: "tab" })).context
      await call("browsingContext.navigate", { context, url: tab.url, wait: "complete" })
      // Waits for the document's workers to be running
      await call("script.evaluate", {
        expression: "window.ready",
        target: { context },
        awaitPromise: true
      })
      for (const url of tab.next ?? []) {
        await call("session.subscribe", { events: ["browsingContext.load"], contexts: [context] })
        const loaded = new Promise<void>((resolve) => {
          const listener = (message: MessageEvent) => {
            const data = JSON.parse(String(message.data))
            if (data.method !== "browsingContext.load" || data.params.url !== url) return
            ws.removeEventListener("message", listener)
            resolve()
          }
          ws.addEventListener("message", listener)
        })
        const expression = `setTimeout(() => { location.href = ${JSON.stringify(url)} })`
        await call("script.evaluate", { expression, target: { context }, awaitPromise: false })
        await loaded
      }
      if (tab.after !== undefined) {
        await call("script.evaluate", { expression: tab.after, target: { context }, awaitPromise: false })
      }
    }
    await call("session.end", {})
    ws.close()
  })

/** A document that starts a worker, and resolves `window.ready` once it has posted a message. */
const withWorker = `<script>const w = ${worker(`postMessage("up"); ${idle}`)}; ` +
  `window.ready = new Promise((up) => w.onmessage = up)</script>`

it.live(
  "follows the page's own history.back() to an about:blank that was in the tab's history when connected",
  () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      const { endpoint } = yield* startable.start
      const page = (html: string) => `${origin}/fixture?html=${encodeURIComponent(html)}`
      // A new tab's first about:blank is replaced, not kept in history
      yield* openTabs(endpoint, [{ url: page("<p>first</p>"), next: ["about:blank", page("<p>second</p>")] }])
      const context = yield* Layer.build(
        startable.attach(endpoint).pipe(Layer.provide(NodeSocket.layerWebSocketConstructor))
      )
      const tab = yield* (yield* Context.get(context, Browser.Browser).pages)[0]!.control
      const ended = yield* PageNavigation.next(tab, { url: "**" })
      yield* tab.evaluateInMainWorld(() => history.back())
      const navigation = yield* ended.pipe(Deadline.within("10 seconds"))
      assert.strictEqual(navigation._tag, "Restored")
      assert.strictEqual(yield* tab.url, "about:blank")
      assert.strictEqual(yield* tab.evaluateInMainWorld(() => document.body.textContent), "")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  60_000
)

it.live(
  "lists the workers pages already had once connected",
  () =>
    Effect.gen(function*() {
      const { crossSite, origin } = yield* site
      const { endpoint } = yield* startable.start
      const page = (at: string, html: string) => `${at}/fixture?html=${encodeURIComponent(html)}`
      // The frame loads before the page's load event, and reports its worker to the page
      const frame = page(
        crossSite,
        `<script>const w = ${worker(`postMessage("up"); ${idle}`)}; w.onmessage = () => parent.postMessage("up", "*")` +
          `</script>`
      )
      const first = page(
        origin,
        `<script>const frameUp = new Promise((up) => addEventListener("message", up))</script>` +
          `<iframe src="${frame}"></iframe>` +
          `<script>const w = ${worker(nested)}; ` +
          `window.ready = Promise.all([frameUp, new Promise((up) => w.onmessage = up)])</script>`
      )
      const second = page(origin, withWorker)
      yield* openTabs(endpoint, [{ url: first }, { url: second, after: `setTimeout(() => alert("x"), 0)` }])
      const context = yield* Layer.build(
        startable.attach(endpoint).pipe(Layer.provide(NodeSocket.layerWebSocketConstructor))
      )
      const defaultContext = yield* Context.get(context, Browser.Browser).defaultContext.control
      const listed = yield* Effect.forEach(yield* defaultContext.pages, (each) => each.workers)
      // A blob URL names the origin of the document that made it, which tells each page's workers from the other's
      const origins = listed.map((workers) => workers.map((each) => new URL(each.url).origin).sort())
      assert.deepStrictEqual(
        origins.sort((a, b) => a.length - b.length),
        [[origin], [origin, origin, crossSite].sort()]
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  60_000
)
