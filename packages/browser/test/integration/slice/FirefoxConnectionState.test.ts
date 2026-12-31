/** The browser's connection state on Firefox (`connectionState.ts`): launched, and attached to a started browser. */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { describe, it } from "@effect/vitest"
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
