// Exported from the strider session shop. Each statement is one command the session ran.
import * as NodeServices from "@effect/platform-node/NodeServices"
import { describe, layer } from "@effect/vitest"
import { Browser } from "@usestrider/browser"
import { Firefox } from "@usestrider/browser/firefox"
import { Effect, Layer } from "effect"
import * as NodeSocket from "@effect/platform-node/NodeSocket"

const browser = Firefox.layer({ executablePath: "/usr/bin/firefox" }).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeSocket.layerWebSocketConstructor)))

describe("shop", () => {
  layer(browser, { excludeTestServices: true })((it) => {
    it.effect("shop", () =>
      Effect.scoped(Effect.gen(function*() {
        const context = yield* Browser.newContext()
        const main = yield* context.newPage
        yield* main.goto("about:blank", { waitUntil: "domContentLoaded" })
      })))
  })
})
