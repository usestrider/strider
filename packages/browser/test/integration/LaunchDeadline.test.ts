/**
 * A launch is the `Browser.launch` operation, so it takes the deadline around it: building a backend's launch layer
 * under `Deadline.within` ends at that deadline with `Deadline.Timeout`, as any operation does.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { assert, describe, it } from "@effect/vitest"
import { Browser, Deadline } from "@usestrider/browser"
import { Chromium } from "@usestrider/browser/chromium"
import { Firefox } from "@usestrider/browser/firefox"
import { WebKit } from "@usestrider/browser/webkit"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import { chromium, firefox, webkitgtk } from "./browsers.ts"
import { socketConnector } from "./sockets.ts"
import { useXvfb } from "./stockWebKit.ts"

const timeout = 60_000

const display = Layer.effectDiscard(useXvfb()).pipe(Layer.provide(NodeServices.layer))

const backends: ReadonlyArray<readonly [string, Layer.Layer<Browser.Browser, unknown>]> = [
  ["Chromium", Chromium.layer({ executablePath: chromium.executable }).pipe(Layer.provide(NodeServices.layer))],
  [
    "Firefox",
    Firefox.layer({ executablePath: firefox.executable }).pipe(
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeSocket.layerWebSocketConstructor))
    )
  ],
  [
    "WebKit",
    WebKit.layer({ executablePath: webkitgtk.executable }).pipe(
      Layer.provide(Layer.mergeAll(NodeServices.layer, socketConnector, display))
    )
  ]
]

describe("launch deadline", () => {
  for (const [name, backend] of backends) {
    it.live(
      `${name}: a launch under Deadline.within ends at that deadline as Browser.launch`,
      () =>
        Effect.gen(function*() {
          const exit = yield* Layer.build(backend).pipe(Deadline.within("1 millis"), Effect.exit)
          assert(Exit.isFailure(exit), "the launch succeeded under a one-millisecond deadline")
          const error = Exit.findErrorOption(exit)
          assert(error._tag === "Some" && Deadline.isTimeout(error.value), String(exit.cause))
          assert.strictEqual(error.value.operation, "Browser.launch")
        }).pipe(Effect.scoped),
      timeout
    )
  }
})
