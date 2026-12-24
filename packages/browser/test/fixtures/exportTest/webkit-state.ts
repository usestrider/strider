// Exported from the strider session shop. Each statement is one command the session ran.
import * as NodeServices from "@effect/platform-node/NodeServices"
import { describe, layer } from "@effect/vitest"
import { Browser, StorageState } from "@usestrider/browser"
import { WebKit } from "@usestrider/browser/webkit"
import { Effect, FileSystem, Layer, Schema } from "effect"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { SocketConnector } from "@usestrider/browser/protocol"

const browser = WebKit.layer({ executablePath: "/bin/MiniBrowser" }).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, SocketConnector.layer((endpoint) => NodeSocket.makeNet({ host: endpoint.host, port: endpoint.port })))))

describe("shop", () => {
  layer(browser, { excludeTestServices: true })((it) => {
    it.effect("shop", () =>
      Effect.scoped(Effect.gen(function*() {
        const saved = yield* (yield* FileSystem.FileSystem).readFileString("/tmp/state.json")
        const context = yield* Browser.newContext({ storageState: yield* Schema.decodeEffect(StorageState.Json)(saved) })
        const main = yield* context.newPage
        yield* main.goto("about:blank", { waitUntil: "domContentLoaded" })
      })))
  })
})
