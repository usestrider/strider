/**
 * The browser's connection state on stock WebKit (`connectionState.ts`): the MiniBrowser launched in automation
 * mode, and one started with its inspector server and attached to.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, it } from "@effect/vitest"
import { Browser, BrowserWorker, Ledger } from "@usestrider/browser"
import { WebKit } from "@usestrider/browser/webkit"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { site } from "../adapter/harness.ts"
import { webkitgtk } from "../browsers.ts"
import { socketConnector } from "../sockets.ts"
import { startMiniBrowser, useXvfb } from "../stockWebKit.ts"
import { connectionState } from "./connectionState.ts"

const display = Layer.effectDiscard(useXvfb()).pipe(Layer.provide(NodeServices.layer))

const launched = WebKit.layer({ executablePath: webkitgtk.executable }).pipe(
  Layer.provide(Layer.mergeAll(NodeServices.layer, socketConnector, display))
)

connectionState(
  "WebKit",
  launched,
  {
    executable: webkitgtk.executable,
    start: Effect.map(
      startMiniBrowser("data:text/html,<title>Attached</title>"),
      ({ endpoint, process }) => ({ endpoint, process })
    ),
    attach: (endpoint) => WebKit.layerAttach(endpoint)
  }
)

it.live("an externally killed MiniBrowser ends only its independent context and held targets", () => {
  const pids: Array<number> = []
  const ledger: Ledger.Ledger = {
    add: (item) =>
      Effect.sync(() => {
        if (item._tag === "Browser" && item.executable === webkitgtk.executable) pids.push(item.pid)
      }),
    remove: () => Effect.void
  }
  return Effect.gen(function*() {
    const browser = yield* Browser.Browser
    const fixture = yield* site
    const main = yield* browser.defaultContext.control
    const mainPage = yield* main.newPage
    const independent = yield* browser.newContext()
    const page = yield* independent.newPage
    const nextWorker = yield* BrowserWorker.next(page)
    yield* page.goto(`${fixture.origin}/worker`)
    const worker = yield* nextWorker
    assert.lengthOf(pids, 2, "the default and independent contexts have separate processes")
    yield* Effect.sync(() => process.kill(pids[1]!, "SIGKILL"))
    const reasons = yield* Effect.all([independent.closed, page.closed, worker.closed], {
      concurrency: "unbounded"
    }).pipe(Effect.timeout("5 seconds"))
    assert.deepStrictEqual(reasons.map((reason) => reason._tag), ["BrowserCrashed", "BrowserCrashed", "BrowserCrashed"])
    assert.isTrue(yield* browser.isConnected)
    assert.deepStrictEqual((yield* browser.contexts).map((context) => context.id), [main.id])
    yield* mainPage.goto(`${fixture.origin}/hello`)
    assert.strictEqual((yield* mainPage.status)._tag, "Open")
  }).pipe(Effect.scoped, Effect.provide(launched.pipe(Layer.provide(Layer.succeed(Ledger.CurrentLedger, ledger)))))
}, 60_000)
