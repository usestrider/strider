/** The browser's connection state on Firefox (`connectionState.ts`): launched, and attached to a started browser. */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { assert, it } from "@effect/vitest"
import { Browser, Deadline } from "@usestrider/browser"
import { Firefox } from "@usestrider/browser/firefox"
import { Protocol } from "@usestrider/browser/protocol"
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

// Two stretches of 5 seconds with a turn of the event loop between them: the client connects in the first, which ends
// within its command timeout of 4 seconds, and the second outlasts that timeout
const busy = `<script>
let stretches = 0
const spin = () => {
  const end = Date.now() + 5000
  while (Date.now() < end) {}
  if (++stretches < 2) setTimeout(spin, 0)
}
setTimeout(spin, 200)
</script>`

it.live(
  "a page busy for longer than the command timeout as a client connects reads as loaded afterwards",
  () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      const startable = firefoxStartable(
        (endpoint) => Firefox.layerConnect(endpoint),
        `${origin}/fixture?html=${encodeURIComponent(busy)}`
      )
      const { endpoint } = yield* startable.start
      yield* Effect.sleep("3 seconds")
      const context = yield* Layer.build(
        startable.attach(endpoint).pipe(Layer.provide(NodeSocket.layerWebSocketConstructor))
      ).pipe(Protocol.withCommandTimeout("4 seconds"))
      const pages = yield* Context.get(context, Browser.Browser).pages
      assert.strictEqual(pages.length, 1, "the connecting client lists the page")
      const page = yield* pages[0]!.control
      const main = yield* page.frameById((yield* page.frames).id)
      yield* main.status.waitFor((status) =>
        status._tag === "Attached" && Option.exists(status.document, (document) => document.readiness === "complete")
      ).pipe(Deadline.within("15 seconds"))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  60_000
)
