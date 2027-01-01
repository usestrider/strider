/**
 * Firefox's captures that are its own: taken while the page replaces its document, which may only succeed or be
 * invalidated, and completed by Strider past the document's edge.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { assert, describe, layer } from "@effect/vitest"
import { Browser, Page, Pixels } from "@usestrider/browser"
import { Firefox } from "@usestrider/browser/firefox"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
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

const rect = (x: number, y: number, width: number, height: number) => ({
  x: Pixels.Css.make(x),
  y: Pixels.Css.make(y),
  width: Pixels.Css.make(width),
  height: Pixels.Css.make(height)
})

const firefoxLayer = (prefs?: Record<string, boolean>) =>
  Firefox.layer({ executablePath: firefox.executable, ...(prefs === undefined ? {} : { prefs }) })

const pngSize = (png: Uint8Array) => {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength)
  return { width: view.getUint32(16), height: view.getUint32(20) }
}

/** A 100 by 100 pixel blue page, and no scrollbar. */
const square = `<!DOCTYPE html><style>html { scrollbar-width: none } body { margin: 0 }
  div { width: 100vw; height: 600px; background: rgb(20,70,180) }</style><div></div>`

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
              return yield* BidiAdapter.connect({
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
              }, { sink, ownership: "launched" })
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

      it.effect("completes a JPEG past the document's edge, black where there's no page", () =>
        Effect.gen(function*() {
          const page = yield* Browser.newPage({ emulation: { viewport: { width: 500, height: 500 } } })
          yield* page.setContent(square)
          const jpeg = yield* page.screenshot({ area: { clip: rect(450, 10, 100, 20) }, format: "jpeg", quality: 90 })
          assert.deepStrictEqual(Array.from(jpeg.subarray(0, 3)), [255, 216, 255])
          const seen = yield* page.evaluateInMainWorld(async (data: string) => {
            const image = await createImageBitmap(await (await fetch("data:image/jpeg;base64," + data)).blob())
            const context = new OffscreenCanvas(image.width, image.height).getContext("2d")!
            context.drawImage(image, 0, 0)
            const at = (x: number) => Array.from(context.getImageData(x, 10, 1, 1).data)
            return { width: image.width, height: image.height, inside: at(20), outside: at(80) }
          }, Buffer.from(jpeg).toString("base64"))
          assert.deepStrictEqual([seen.width, seen.height], [100, 20])
          // JPEG's loss moves each channel a little
          assert.isBelow(Math.abs(seen.inside[2]! - 180), 8)
          assert.isBelow(Math.max(...seen.outside.slice(0, 3)), 8)
        }).pipe(Effect.scoped, Effect.provide(firefoxLayer())), timeout)

      it.effect("rounds a clip it completes as Firefox rounds one it takes whole", () =>
        Effect.gen(function*() {
          const page = yield* Browser.newPage({
            emulation: { viewport: { width: 500, height: 500, deviceScaleFactor: 1.5 } }
          })
          yield* page.setContent(square)
          const size = (x: number) => Effect.map(page.screenshot({ area: { clip: rect(x, 10, 10.75, 11.5) } }), pngSize)
          assert.deepStrictEqual(yield* size(495), yield* size(10))
        }).pipe(Effect.scoped, Effect.provide(firefoxLayer())), timeout)

      it.effect("refuses to complete an image too large for Firefox to make", () =>
        Effect.gen(function*() {
          const page = yield* Browser.newPage()
          yield* page.setContent(square)
          // Past the side Firefox takes, and within it but past what a canvas holds
          for (const clip of [rect(-10, 0, 70_000, 10), rect(-10, 0, 60_000, 60_000)]) {
            const error = yield* Effect.flip(page.screenshot({ area: { clip } }))
            assert(Page.isPageError(error))
            assert.deepInclude(error.reason, { _tag: "InvalidInput", input: "area" })
          }
        }).pipe(Effect.scoped, Effect.provide(firefoxLayer())), timeout)

      it.effect(
        "refuses to complete a clip while privacy.resistFingerprinting scrambles canvases",
        () =>
          Effect.gen(function*() {
            const page = yield* Browser.newPage()
            yield* page.setContent(square)
            // A clip inside the document needs no canvas
            yield* page.screenshot({ area: { clip: rect(0, 0, 10, 10) } })
            const error = yield* Effect.flip(page.screenshot({ area: { clip: rect(-10, 0, 20, 10) } }))
            assert(Page.isPageError(error))
            assert.deepInclude(error.reason, { _tag: "InvalidInput", input: "area" })
            assert.include(error.message, "privacy.resistFingerprinting")
          }).pipe(Effect.scoped, Effect.provide(firefoxLayer({ "privacy.resistFingerprinting": true }))),
        timeout
      )

      it.effect(
        "invalidates a capture whose document is replaced while its image is completed",
        () =>
          Effect.gen(function*() {
            const held = yield* Deferred.make<void>()
            const release = yield* Deferred.make<void>()
            const backend = BrowserImpl.layer(Effect.fnUntraced(function*(sink) {
              const { transport } = yield* FirefoxLauncher.launch({ executablePath: firefox.executable })
              return yield* BidiAdapter.connect({
                ...transport,
                send: (message: string) =>
                  message.includes("createImageBitmap")
                    ? Deferred.succeed(held, undefined).pipe(
                      Effect.andThen(Deferred.await(release)),
                      Effect.andThen(transport.send(message))
                    )
                    : transport.send(message)
              }, { sink, ownership: "launched" })
            }))
            yield* Effect.gen(function*() {
              const page = yield* Browser.newPage()
              yield* page.setContent(square)
              const capture = yield* Effect.forkChild(
                Effect.flip(page.screenshot({ area: { clip: rect(-10, 0, 20, 10) } }))
              )
              yield* Deferred.await(held)
              const { origin } = yield* site
              yield* page.goto(`${origin}/fixture?html=next`)
              yield* Deferred.succeed(release, undefined)
              const error = yield* Fiber.join(capture)
              assert(Page.isPageError(error))
              assert.strictEqual(error.reason._tag, "CaptureInvalidated")
            }).pipe(Effect.scoped, Effect.provide(backend))
          }),
        timeout
      )
    }
  )
})
