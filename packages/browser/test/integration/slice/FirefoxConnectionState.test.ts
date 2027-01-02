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

/** A worker's script that has `report` run in the document once the worker runs. */
const reporting = (source: string, report: string) => `const w = ${worker(source)}; w.onmessage = () => { ${report} }`

/** Tells the site that a document's worker runs. */
const report = (name: string) => `fetch("/reported?worker=${name}")`

it.live(
  "lists the workers pages already had once connected",
  () =>
    Effect.gen(function*() {
      const { crossSite, origin, requested, served } = yield* site
      const page = (at: string, html: string) => `${at}/fixture?html=${encodeURIComponent(html)}`
      const up = `postMessage("up"); ${idle}`
      const frame = page(crossSite, `<script>${reporting(up, report("frame"))}</script>`)
      const first = page(
        origin,
        `<iframe src="${frame}"></iframe><script>${reporting(nested, report("nested"))}</script>`
      )
      const second = page(origin, `<script>${reporting(up, report("second"))}</script>`)
      // No WebDriver session is open while the pages load: with one, Firefox can leave a worker stuck while it starts
      // another
      const { endpoint } = yield* startable.startOn([first, second])
      yield* Effect.forEach(["frame", "nested", "second"], (name) =>
        requested(`/reported?worker=${name}`).pipe(
          Effect.timeoutOrElse({
            duration: "5 seconds",
            orElse: () => Effect.die(new Error(`the ${name} worker never reported`))
          })
        ), { concurrency: "unbounded", discard: true })
      const attach = startable.attach(endpoint).pipe(Layer.provide(NodeSocket.layerWebSocketConstructor))
      // The alert is opened from a session of its own, which can wait until Firefox reports it open, and whose end
      // leaves it open. The workers can't load under that session, so it starts once all of them run.
      yield* Effect.gen(function*() {
        const browser = Context.get(yield* Layer.build(attach), Browser.Browser)
        const tabs = yield* Effect.filter(
          yield* browser.pages,
          (each) => Effect.map(each.url, (url) => url === second)
        )
        const tab = tabs[0]!
        yield* Effect.scoped(Effect.flatMap(tab.control, (control) =>
          control.evaluateInMainWorld(() => {
            setTimeout(() => {
              alert("x")
              void fetch("/reported?worker=closed")
            }, 0)
          })))
        yield* tab.status.waitFor((status) => status._tag === "Open" && Option.isSome(status.prompt)).pipe(
          Effect.timeoutOrElse({
            duration: "5 seconds",
            orElse: () => Effect.die(new Error("the second tab never had a prompt open (status.prompt)"))
          })
        )
      }).pipe(Effect.scoped)
      const context = yield* Layer.build(attach)
      const defaultContext = yield* Context.get(context, Browser.Browser).defaultContext.control
      const listed = yield* Effect.forEach(yield* defaultContext.pages, (each) => each.workers)
      // A blob URL names the origin of the document that made it, which tells each page's workers from the other's
      const origins = listed.map((workers) => workers.map((each) => new URL(each.url).origin).sort())
      assert.deepStrictEqual(
        origins.sort((a, b) => a.length - b.length),
        [[origin], [origin, origin, crossSite].sort()]
      )
      // The script hasn't got past its alert, so neither the first connection's end nor the second's start closed it
      assert.notInclude(served.map((request) => request.path), "/reported?worker=closed")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  60_000
)
