/** The browser's connection state on Firefox (`connectionState.ts`): launched, and attached to a started browser. */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { assert, describe, it } from "@effect/vitest"
import { Browser, Deadline } from "@usestrider/browser"
import { Firefox } from "@usestrider/browser/firefox"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import { site } from "../adapter/harness.ts"
import { firefox } from "../browsers.ts"
import { connection } from "../failureTrace.ts"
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

/** How long each step of `openTabs` may take. */
const stepLimit = 5_000

/** How long each read that says why a step got no answer may take. */
const readLimit = 1_000

/** The start of a message, short enough for an error to hold many. */
const shortened = (message: string) => message.length > 300 ? `${message.slice(0, 300)}…` : message

const tabName = (index: number) => ["first tab", "second tab"][index] ?? `tab ${index + 1}`

/**
 * Opens each tab's document over a BiDi session of its own, and waits for the ready message of each worker it expects.
 * The first tab is the one the browser started with. The session ends before this returns, leaving what `after` ran.
 * A step that fails or gets no answer in time throws an error that names it, with the messages sent and received and,
 * for a step on a tab, what the tab showed then.
 */
const openTabs = (endpoint: string, tabs: ReadonlyArray<{ readonly url: string; readonly after?: string }>) =>
  Effect.promise(async () => {
    const record = connection("firefox-open-tabs")
    const traffic: Array<string> = []
    const note = (kind: "send" | "receive", message: string) => {
      record(kind, message)
      traffic.push(`${kind} ${shortened(message)}`)
    }
    const ws = new WebSocket(`${endpoint}/session`)
    const opened = new Promise((resolve) => ws.addEventListener("open", resolve))
    const lost = new Promise<never>((_, reject) => {
      ws.addEventListener("error", () => reject(new Error("the socket failed")))
      ws.addEventListener("close", ({ code }) => reject(new Error(`the socket closed with code ${code}`)))
    })
    // A socket that closes with no step waiting is no failure
    lost.catch(() => {})
    const pending = new Map<number, (data: any) => void>()
    ws.addEventListener("message", (message) => {
      note("receive", String(message.data))
      const data = JSON.parse(String(message.data))
      pending.get(data.id)?.(data)
    })
    const within = async <A>(step: string, limit: number, answer: Promise<A>) => {
      const started = performance.now()
      let timer: ReturnType<typeof setTimeout> | undefined
      const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("no answer")), limit)
      })
      try {
        return await Promise.race([answer, lost, late])
      } catch (cause) {
        throw new Error(`${step}: ${(cause as Error).message}, after ${Math.round(performance.now() - started)} ms`, {
          cause: cause
        })
      } finally {
        clearTimeout(timer)
      }
    }
    let next = 0
    const call = (step: string, method: string, params: object, limit = stepLimit) => {
      const id = ++next
      const answer = new Promise<any>((resolve, reject) => {
        pending.set(id, (data) => {
          if (data.type === "success") resolve(data.result)
          else reject(new Error(String(data.message)))
        })
        const message = JSON.stringify({ id, method, params })
        note("send", message)
        ws.send(message)
      })
      return within(`${step}: ${method}`, limit, answer)
    }
    /** What a tab showed when a step on it failed. A tab not yet created has only the tree to show. */
    const read = (context: string | undefined) => {
      const evaluate = (expression: string) =>
        call("read", "script.evaluate", { expression, target: { context }, awaitPromise: false }, readLimit)
      const reads = context === undefined ? [] : [
        ["worker messages noted", () => evaluate("String(window.posted)")] as const,
        ["document.readyState", () => evaluate("document.readyState")] as const
      ]
      return Promise.all(
        [...reads, ["tree", () => call("read", "browsingContext.getTree", {}, readLimit)] as const].map(
          ([name, answer]) =>
            answer().then(
              // Each long string, such as a URL, is cut by itself, so every tab in the tree shows
              (result) =>
                `${name}: ${
                  JSON.stringify(
                    result.result ?? result,
                    (_, value) => typeof value === "string" && value.length > 60 ? `${value.slice(0, 60)}…` : value
                  )
                }`,
              (error: Error) => `${name}: ${error.message}`
            )
        )
      )
    }
    let tab: { readonly context: string | undefined } | undefined
    try {
      await within("open the socket", stepLimit, opened)
      await call("session", "session.new", {
        capabilities: { alwaysMatch: { unhandledPromptBehavior: { default: "ignore" } } }
      })
      const { contexts } = await call("session", "browsingContext.getTree", {})
      for (const [index, { after, url }] of tabs.entries()) {
        const name = tabName(index)
        tab = { context: undefined }
        const context = index === 0
          ? contexts[0].context
          : (await call(name, "browsingContext.create", { type: "tab" })).context
        tab = { context }
        await call(name, "browsingContext.navigate", { context, url, wait: "complete" })
        // Waits for the document's workers to be running
        await call(name, "script.evaluate", {
          expression: "window.ready",
          target: { context },
          awaitPromise: true
        })
        if (after !== undefined) {
          await call(name, "script.evaluate", { expression: after, target: { context }, awaitPromise: false })
        }
      }
      tab = undefined
      await call("session", "session.end", {})
    } catch (cause) {
      // The messages as they stood at the failure, before the reads add theirs
      const sofar = [...traffic]
      const shown = tab === undefined ? [] : await read(tab.context)
      throw new Error([(cause as Error).message, ...shown, "messages:", ...sofar].join("\n"), { cause: cause })
    } finally {
      ws.close()
    }
  })

/**
 * A document that starts a worker, and resolves `window.ready` once it has posted a message, noting it in
 * `window.posted` by the given name.
 */
const withWorker = (name: string) =>
  `<script>window.posted = []; const w = ${worker(`postMessage("up"); ${idle}`)}; ` +
  `window.ready = new Promise((up) => w.onmessage = () => { posted.push("${name}"); up() })</script>`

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
        `<script>window.posted = []; const frameUp = new Promise((up) => ` +
          `addEventListener("message", () => { posted.push("frame"); up() }))</script>` +
          `<iframe src="${frame}"></iframe>` +
          `<script>const w = ${worker(nested)}; ` +
          `window.ready = Promise.all([frameUp, ` +
          `new Promise((up) => w.onmessage = () => { posted.push("nested"); up() })])</script>`
      )
      const second = page(origin, withWorker("second"))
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
