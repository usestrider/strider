/**
 * The browser's connection state on stock WebKit (`connectionState.ts`): the MiniBrowser launched in automation
 * mode, and one started with its inspector server and attached to.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { assert, it } from "@effect/vitest"
import { Browser, BrowserWorker, Deadline, Ledger } from "@usestrider/browser"
import { Protocol } from "@usestrider/browser/protocol"
import { WebKit } from "@usestrider/browser/webkit"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import * as Random from "effect/Random"
import * as Redacted from "effect/Redacted"
import { site } from "../adapter/harness.ts"
import { webkitgtk } from "../browsers.ts"
import { silentListener } from "../silentListener.ts"
import { socketConnector } from "../sockets.ts"
import { startMiniBrowser, useXvfb } from "../stockWebKit.ts"
import { connectionState, ownedProcesses } from "./connectionState.ts"

const display = Layer.effectDiscard(useXvfb()).pipe(Layer.provide(NodeServices.layer))

const webkit = WebKit.layer({ executablePath: webkitgtk.executable })
const platform = Layer.mergeAll(NodeServices.layer, socketConnector, display)

const launched = webkit.pipe(Layer.provide(platform))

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
  const { ledger, pids } = ownedProcesses(webkitgtk.executable)
  return Effect.gen(function*() {
    const taken = yield* silentListener(() => {})
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const random = yield* Random.Random
    // Armed before each launch, so that its first draw is the taken port
    let takeNext = true
    const scripted: typeof random = {
      nextIntUnsafe: () => random.nextIntUnsafe(),
      nextDoubleUnsafe: () => {
        if (!takeNext) return random.nextDoubleUnsafe()
        takeNext = false
        // nextIntBetween includes both ends of 49152–65535.
        return (taken - 49152 + 0.5) / 16384
      }
    }
    const ports: Array<number> = []
    const observing = ChildProcessSpawner.make(Effect.fnUntraced(function*(command) {
      if (command._tag === "StandardCommand") {
        const endpoint = command.options.env?.["WEBKIT_INSPECTOR_SERVER"]
        if (endpoint !== undefined) {
          const value = Redacted.isRedacted(endpoint) ? Redacted.value(endpoint) : endpoint
          ports.push(Number(value.split(":")[1]))
        }
      }
      return yield* spawner.spawn(command)
    }))
    const colliding = webkit.pipe(
      Layer.provide(Layer.mergeAll(
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, observing),
        Layer.succeed(Random.Random, scripted),
        Layer.succeed(Ledger.CurrentLedger, ledger)
      )),
      Layer.provide(platform)
    )
    yield* Effect.gen(function*() {
      const browser = yield* Browser.Browser
      const fixture = yield* site
      const main = yield* browser.defaultContext.control
      const mainPage = yield* main.newPage
      const secondLaunch = ports.length
      takeNext = true
      const independent = yield* browser.newContext()
      const page = yield* independent.newPage
      const nextWorker = yield* BrowserWorker.next(page)
      yield* page.goto(`${fixture.origin}/worker`)
      const worker = yield* nextWorker
      // Each launch's first MiniBrowser was given the taken port, and its last another one. A port picked in between may
      // be in use too, so the number of attempts isn't fixed.
      assert.deepStrictEqual(
        [ports[0], ports[secondLaunch - 1], ports[secondLaunch], ports.at(-1)].map((port) => port === taken),
        [true, false, true, false]
      )
      assert.lengthOf(pids, 2, "the default and independent contexts have separate processes")
      yield* Effect.sync(() => process.kill(pids[1]!, "SIGKILL"))
      const reasons = yield* Effect.all([independent.closed, page.closed, worker.closed], {
        concurrency: "unbounded"
      }).pipe(Effect.timeout("5 seconds"))
      assert.deepStrictEqual(reasons.map((reason) => reason._tag), [
        "BrowserCrashed",
        "BrowserCrashed",
        "BrowserCrashed"
      ])
      assert.isTrue(yield* browser.isConnected)
      assert.deepStrictEqual((yield* browser.contexts).map((context) => context.id), [main.id])
      yield* mainPage.goto(`${fixture.origin}/hello`)
      assert.strictEqual((yield* mainPage.status)._tag, "Open")
    }).pipe(Effect.provide(colliding))
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
}, 60_000)

it.live("a page busy for longer than the command timeout as a client connects answers afterwards", () => {
  const busy = `<script>
setTimeout(() => {
  const end = Date.now() + 6000
  while (Date.now() < end) {}
}, 1000)
</script>`
  return Effect.gen(function*() {
    const { origin } = yield* site
    const { endpoint } = yield* startMiniBrowser(`${origin}/fixture?html=${encodeURIComponent(busy)}`)
    yield* Effect.sleep("2 seconds")
    const context = yield* Layer.build(
      WebKit.layerAttach(endpoint).pipe(Layer.provide(NodeSocket.layerWebSocketConstructor))
    ).pipe(
      Protocol.withCommandTimeout("1 second")
    )
    const pages = yield* Context.get(context, Browser.Browser).pages
    assert.strictEqual(pages.length, 1, "the connecting client lists the page")
    const page = yield* pages[0]!.control
    const unanswered = <A, E, R>(call: Effect.Effect<A, E, R>) =>
      call.pipe(
        Deadline.within("500 millis"),
        Effect.flip,
        Effect.map((error) => assert.match(String(error), /hasn't answered since Strider attached/))
      )
    yield* unanswered(page.evaluateInMainWorld(() => 1))
    yield* unanswered(page.goto(origin, { waitUntil: "load" }))
    assert.strictEqual(
      yield* page.evaluateInMainWorld(() => document.readyState).pipe(Deadline.within("10 seconds")),
      "complete"
    )
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
}, 60_000)
