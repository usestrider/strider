/** What stock WebKit's launch refuses before any browser starts. */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { assert, describe, it } from "@effect/vitest"
import { WebKit } from "@usestrider/browser/webkit"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as SocketConnector from "../src/protocol/SocketConnector.ts"

describe("WebKit launch", () => {
  const services = Layer.mergeAll(
    NodeServices.layer,
    NodeSocket.layerWebSocketConstructor,
    Layer.succeed(SocketConnector.SocketConnector, { connect: () => Effect.die("must not connect") })
  )

  it.effect("refuses a fractional device scale factor for the default context before launching", () =>
    Effect.gen(function*() {
      // The executable doesn't exist, so a launch would fail as a BrowserError rather than this refusal
      const error = yield* Layer.build(
        WebKit.layer({
          executablePath: "/unused/MiniBrowser",
          defaultContext: { emulation: { viewport: { width: 375, height: 300, deviceScaleFactor: 1.5 } } }
        }).pipe(Layer.provide(services))
      ).pipe(Effect.flip)
      assert.strictEqual(error._tag, "UserContextError")
      if (error._tag === "UserContextError") {
        assert.strictEqual(error.reason._tag, "Unsupported")
        if (error.reason._tag === "Unsupported") {
          assert.strictEqual(error.reason.capability, "emulation.viewport.deviceScaleFactor")
        }
      }
    }).pipe(Effect.scoped))

  it.effect("refuses unsupported default context media before launching", () =>
    Effect.gen(function*() {
      for (
        const [media, capability] of [
          [{ forcedColors: "active" }, "emulation.media.forcedColors"],
          [{ contrast: "less" }, "emulation.media.contrast"],
          [{ contrast: "custom" }, "emulation.media.contrast"]
        ] as const
      ) {
        const error = yield* Layer.build(
          WebKit.layer({
            executablePath: "/unused/MiniBrowser",
            defaultContext: { emulation: { media } }
          }).pipe(Layer.provide(services))
        ).pipe(Effect.flip)
        assert(error._tag === "UserContextError" && error.reason._tag === "Unsupported", String(error))
        assert.strictEqual(error.reason.capability, capability)
      }
    }).pipe(Effect.scoped))
})
