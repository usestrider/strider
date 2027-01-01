/** Firefox captures taken while the page replaces its document, which may only succeed or be invalidated. */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { assert, describe, layer } from "@effect/vitest"
import { Browser, Page } from "@usestrider/browser"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Stream from "effect/Stream"
import * as BidiAdapter from "../../../src/internal/bidiAdapter.ts"
import * as BidiWire from "../../../src/internal/bidiWire.ts"
import * as BrowserImpl from "../../../src/internal/browser.ts"
import * as FirefoxLauncher from "../../../src/internal/firefoxLauncher.ts"
import { site } from "../adapter/harness.ts"
import { firefox } from "../browsers.ts"
import { fixtures, record } from "../record.ts"

const timeout = 60_000

describe("Firefox capture during document replacement", () => {
  layer(Layer.mergeAll(NodeServices.layer, NodeSocket.layerWebSocketConstructor), { excludeTestServices: true })(
    (it) => {
      it.effect(
        "a capture while the page navigates to itself in a loop succeeds or fails as CaptureInvalidated",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const url = `${origin}/fixture?html=${
              encodeURIComponent("<p>loop</p><script>setTimeout(() => location.href = location.href, 0)</script>")
            }`
            const start = performance.now()
            const wire: Array<object> = []
            const backend = BrowserImpl.layer(Effect.fnUntraced(function*(sink) {
              const { transport: launched } = yield* FirefoxLauncher.launch({ executablePath: firefox.executable })
              const transport = record(launched, BidiWire.wire, fixtures.bidi)
              return yield* BidiAdapter.connect(
                {
                  ...transport,
                  send: (message: string) =>
                    Effect.suspend(() => {
                      wire.push({ at: performance.now() - start, direction: "send", ...JSON.parse(message) })
                      return transport.send(message)
                    }),
                  messages: transport.messages.pipe(Stream.tap((message) =>
                    Effect.sync(() => {
                      const received = JSON.parse(message)
                      // Keep the reply's metadata without the image's bytes
                      wire.push({
                        at: performance.now() - start,
                        direction: "receive",
                        ...received,
                        ...(received.result?.data ? { result: { dataLength: received.result.data.length } } : {})
                      })
                    })
                  ))
                },
                { sink, ownership: "launched" }
              )
            }))
            const outcomes: Array<string> = []
            yield* Effect.gen(function*() {
              const page = yield* Browser.newPage({ emulation: { viewport: { width: 500, height: 500 } } })
              yield* page.goto(url, { waitUntil: "commit" })
              for (const area of ["fullPage", "viewport"] as const) {
                for (let i = 0; i < 10; i++) {
                  const exit = yield* Effect.exit(
                    area === "fullPage" ? page.screenshot({ area: "fullPage" }) : page.screenshot()
                  )
                  if (Exit.isSuccess(exit)) {
                    outcomes.push(`${area} ${i}: captured`)
                    continue
                  }
                  const error = Exit.findErrorOption(exit)
                  const reason = error._tag === "Some" && Page.isPageError(error.value)
                    ? error.value.reason._tag
                    : String(exit.cause)
                  outcomes.push(`${area} ${i}: ${reason}`)
                }
              }
              const unexpected = outcomes.filter((outcome) =>
                !outcome.endsWith(": captured") && !outcome.endsWith(": CaptureInvalidated")
              )
              assert.deepStrictEqual(unexpected, [], outcomes.join("\n"))
            }).pipe(
              Effect.provide(backend),
              Effect.onExit((exit) =>
                Effect.sync(() => {
                  if (Exit.isFailure(exit)) {
                    console.log("capture outcomes", JSON.stringify(outcomes))
                    console.log("capture loop wire", JSON.stringify(wire))
                  }
                })
              )
            )
          }),
        timeout
      )
    }
  )
})
