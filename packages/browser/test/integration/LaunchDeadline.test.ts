/**
 * A launch is the `Browser.launch` operation, so it takes the deadline around it: building a backend's launch layer
 * under `Deadline.within` ends at that deadline with `Deadline.Timeout`, as any operation does.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { assert, describe, it } from "@effect/vitest"
import { Browser, Deadline, Ledger } from "@usestrider/browser"
import { Chromium } from "@usestrider/browser/chromium"
import { Firefox } from "@usestrider/browser/firefox"
import { WebKit } from "@usestrider/browser/webkit"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as BrowserClock from "../../src/internal/browserClock.ts"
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
  it.live(
    "WebKit: a new context gets its own deadline after the launch deadline has passed",
    () =>
      Effect.gen(function*() {
        const processes: Array<number> = []
        const ledger: Ledger.Ledger = {
          add: (item) =>
            Effect.sync(() => {
              if (item._tag === "Browser") processes.push(item.pid)
            }),
          remove: () => Effect.void
        }
        const backend = backends[2]![1].pipe(Layer.provide(Layer.succeed(Ledger.CurrentLedger, ledger)))
        const [services, at] = yield* Effect.gen(function*() {
          const at = Option.getOrThrow(yield* Deadline.CurrentDeadline)
          return [yield* Layer.build(backend), at] as const
        }).pipe(Deadline.within("3 seconds"))
        assert.isAbove(processes.length, 0, "the launch must record its processes")
        const beforeContext = processes.length
        // Wait for the launch budget to end before beginning an independent operation.
        yield* BrowserClock.sleep(BrowserClock.millisLeft(BrowserClock.live, at))
        yield* Browser.newContext().pipe(Effect.provide(services), Deadline.within("5 seconds"))
        assert.isAbove(
          processes.length,
          beforeContext,
          "the new context must record its process in the launch layer's ledger"
        )
      }).pipe(Effect.scoped),
    timeout
  )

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
