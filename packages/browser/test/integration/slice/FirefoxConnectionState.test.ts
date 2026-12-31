/** The browser's connection state on Firefox (`connectionState.ts`): launched, and attached to a started browser. */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { describe, it } from "@effect/vitest"
import { Browser, Deadline } from "@usestrider/browser"
import { Firefox } from "@usestrider/browser/firefox"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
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
  it.live.each([false, true])(
    "succeeds on a tab showing an undecided alert (inspected before: %s)",
    (before) =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const { endpoint } = yield* startable.start
        const context = yield* Layer.build(
          startable.attach(endpoint).pipe(Layer.provide(NodeSocket.layerWebSocketConstructor))
        )
        const tab = (yield* Context.get(context, Browser.Browser).pages)[0]!
        const html = `<script>setTimeout(() => alert("x"), 1500)</script>`
        yield* Effect.scoped(
          Effect.flatMap(tab.control, (page) =>
            page.goto(`${origin}/fixture?html=${encodeURIComponent(html)}`, { waitUntil: "load" }))
        )
        if (before) {
          yield* Effect.scoped(tab.inspect)
        }
        yield* Effect.sleep("2500 millis")
        yield* Effect.scoped(tab.inspect).pipe(Deadline.within("2 seconds"))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000
  )
})
