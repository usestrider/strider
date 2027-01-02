/**
 * A real browser is another process, so its layer runs on the live clock, even built where another `BrowserClock` is in
 * force, as inside `Browser.layerTest`. Each public layer is built over stubs that note the clock of the fiber calling
 * them; no browser starts, and the build fails once it gets nothing back.
 */
import { assert, describe, it } from "@effect/vitest"
import { Browser } from "@usestrider/browser"
import { Bidi } from "@usestrider/browser/bidi"
import { Chromium } from "@usestrider/browser/chromium"
import { Firefox } from "@usestrider/browser/firefox"
import { SocketConnector } from "@usestrider/browser/protocol"
import { WebKit } from "@usestrider/browser/webkit"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as FileSystem from "effect/FileSystem"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Layer from "effect/Layer"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import * as Socket from "effect/socket/Socket"
import * as TestClock from "effect/testing/TestClock"
import * as BrowserClock from "../src/internal/browserClock.ts"

/** Every service a public layer asks for, noting the clock in force each time the layer calls one. */
const stubs = (seen: Array<BrowserClock.BrowserClock>) => {
  const note = () => {
    seen.push(Context.get(Fiber.getCurrent()!.context, BrowserClock.CurrentClock))
  }
  const service = <A>(): A =>
    new Proxy(
      {},
      {
        get: () => () => {
          note()
          return Effect.die("stub")
        }
      }
    ) as A
  const refuse = (): never => {
    note()
    throw new Error("stub")
  }
  return Layer.mergeAll(
    Layer.succeed(FileSystem.FileSystem, service<FileSystem.FileSystem>()),
    Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      service<ChildProcessSpawner.ChildProcessSpawner["Service"]>()
    ),
    Layer.succeed(SocketConnector.SocketConnector, service<SocketConnector.SocketConnector>()),
    Layer.succeed(Socket.WebSocketConstructor, refuse),
    Layer.succeed(FetchHttpClient.Fetch, refuse)
  )
}

type Services =
  | FileSystem.FileSystem
  | ChildProcessSpawner.ChildProcessSpawner
  | SocketConnector.SocketConnector
  | Socket.WebSocketConstructor

const executable = { executablePath: "/nonexistent/browser" }

const layers: Record<string, Layer.Layer<Browser.Browser, unknown, Services>> = {
  "Chromium.layer": Chromium.layer(executable),
  "Chromium.layerConnect": Chromium.layerConnect("ws://127.0.0.1:1/devtools/browser/0"),
  "Firefox.layer": Firefox.layer(executable),
  "Firefox.layerConnect": Firefox.layerConnect("ws://127.0.0.1:1"),
  "WebKit.layer": WebKit.layer(executable),
  "WebKit.layerAttach": WebKit.layerAttach("http://127.0.0.1:1"),
  "Bidi.layerConnect": Bidi.layerConnect("ws://127.0.0.1:1/session")
}

const liveLayer = Layer.empty.pipe(BrowserClock.layerLive)

describe("A real browser's layer built where another browser clock is in force", () => {
  it.effect("provides the live clock to operations inside the layer", () =>
    Effect.gen(function*() {
      const clock = yield* BrowserClock.CurrentClock.pipe(
        Effect.provide(Layer.provideMerge(liveLayer, Browser.layerTest("")))
      )
      assert.strictEqual(clock, BrowserClock.live, "the operation inherited the outer clock")
    }))

  for (const [name, layer] of Object.entries(layers)) {
    it.live(`${name} runs on the live clock`, () =>
      Effect.gen(function*() {
        const seen: Array<BrowserClock.BrowserClock> = []
        yield* Layer.build(Layer.provide(layer, stubs(seen))).pipe(
          // Another clock, which keeps real time so that nothing waiting on it hangs
          Effect.provideService(BrowserClock.CurrentClock, { ...BrowserClock.live }),
          Effect.scoped,
          Effect.exit
        )
        assert.isAbove(seen.length, 0, "the layer called no service")
        assert.isTrue(seen.every((clock) => clock === BrowserClock.live), "the layer ran on the clock around it")
      }))
  }
})

it.effect("Browser.layerTest inside a real browser's layer keeps the test clock", () =>
  Effect.gen(function*() {
    const clock = yield* BrowserClock.CurrentClock.pipe(
      Effect.provide(Layer.provideMerge(Browser.layerTest(""), liveLayer))
    )
    const start = clock.now()
    yield* TestClock.adjust(1)
    assert.strictEqual(clock.now() - start, 1_000_000)
  }))
