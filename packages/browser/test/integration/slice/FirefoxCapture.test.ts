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
import * as Adapter from "../../../src/internal/adapter.ts"
import * as BidiAdapter from "../../../src/internal/bidiAdapter.ts"
import * as BidiWire from "../../../src/internal/bidiWire.ts"
import * as BrowserImpl from "../../../src/internal/browser.ts"
import * as FirefoxLauncher from "../../../src/internal/firefoxLauncher.ts"
import { pngRegion } from "../../pngRegion.ts"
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

const firefoxLayer = (prefs?: Record<string, boolean | string>) =>
  Firefox.layer({ executablePath: firefox.executable, ...(prefs === undefined ? {} : { prefs }) })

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
        "refuses to complete a clip while fingerprinting protection alters a canvas's pixels",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* Browser.newPage()
            // A flat canvas is left as it is, so the page is a gradient, served over HTTP
            const gradient = `<!DOCTYPE html><body style="margin:0;height:600px;` +
              `background:linear-gradient(135deg,rgb(200,30,30),rgb(30,170,90),rgb(20,70,180))">`
            yield* page.goto(`${origin}/fixture?html=${encodeURIComponent(gradient)}`)
            const error = yield* Effect.flip(page.screenshot({ area: { clip: rect(-40, 0, 100, 60) } }))
            assert(Page.isPageError(error))
            assert.deepInclude(error.reason, { _tag: "InvalidInput", input: "area" })
            assert.include(error.message, "privacy.fingerprintingProtection")
          }).pipe(
            Effect.scoped,
            Effect.provide(firefoxLayer({
              "privacy.fingerprintingProtection": true,
              "privacy.fingerprintingProtection.overrides": "+CanvasRandomization,-EfficientCanvasRandomization"
            }))
          ),
        timeout
      )

      it.effect(
        "completes what the document cuts as it resizes, and invalidates a capture replaced while completing",
        () =>
          Effect.gen(function*() {
            // Holds back the next command with this text, once
            let pause: { text: string; hold: Effect.Effect<void> } | undefined
            const holdNext = Effect.fnUntraced(function*(text: string) {
              const held = yield* Deferred.make<void>()
              const release = yield* Deferred.make<void>()
              pause = {
                text,
                hold: Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release)))
              }
              return { held: Deferred.await(held), release: Deferred.succeed(release, undefined) }
            })
            const backend = BrowserImpl.layer(Effect.fnUntraced(function*(sink) {
              // Fingerprinting protection on its own alters no canvas, so a capture still completes
              const { transport } = yield* FirefoxLauncher.launch({
                executablePath: firefox.executable,
                prefs: { "privacy.fingerprintingProtection": true }
              })
              return yield* BidiAdapter.connect({
                ...transport,
                send: (message: string) =>
                  Effect.suspend(() => {
                    if (pause === undefined || !message.includes(pause.text)) return transport.send(message)
                    const { hold } = pause
                    pause = undefined
                    return hold.pipe(Effect.andThen(transport.send(message)))
                  })
              }, { sink, ownership: "launched" })
            }))
            yield* Effect.gen(function*() {
              const page = yield* Browser.newPage({ emulation: { viewport: { width: 400, height: 300 } } })
              const resize = (end: number) =>
                page.evaluateInMainWorld((end: number) => {
                  document.querySelector("div")!.style.height = end + "px"
                }, end)
              // Change the document after the size read, before Firefox receives the screenshot command
              const resized = Effect.fnUntraced(function*(
                end: number,
                height: number,
                format: "png" | "jpeg" | "webp",
                y = 550,
                scale: "css" | "device" = "device"
              ) {
                yield* page.setContent(square)
                const command = yield* holdNext("browsingContext.captureScreenshot")
                const area = { clip: rect(10, y, 10, height) }
                const capture = yield* Effect.forkChild(
                  format === "png"
                    ? page.screenshot({ area, scale })
                    : page.screenshot({ area, scale, format, quality: 90 })
                )
                yield* command.held
                yield* resize(end)
                yield* command.release
                return yield* Fiber.join(capture)
              })
              const painted = (image: Uint8Array) => {
                const rows = new DataView(image.buffer, image.byteOffset, image.byteLength).getUint32(20)
                const column = pngRegion(image, { x: 0, y: 0, width: 1, height: rows })
                return { rows, painted: column.filter((pixel) => pixel[3] === 255).length }
              }
              // Half a column triggers a second request. Only 50 rows are on the page at the second size read.
              yield* page.setContent(square)
              const first = yield* holdNext("browsingContext.captureScreenshot")
              const growing = yield* Effect.forkChild(page.screenshot({ area: { clip: rect(399.5, 550, 10, 100) } }))
              yield* first.held
              const second = yield* holdNext("browsingContext.captureScreenshot")
              yield* first.release
              yield* second.held
              yield* resize(700)
              yield* second.release
              assert.deepStrictEqual(painted(yield* Fiber.join(growing)), { rows: 100, painted: 50 })
              assert.deepStrictEqual(painted(yield* resized(570, 40, "png")), { rows: 40, painted: 20 })
              assert.deepStrictEqual(painted(yield* resized(700, 100, "png")), { rows: 100, painted: 100 })
              // Shrinking leaves half a pixel on the page, which the image keeps as one row.
              assert.deepStrictEqual(painted(yield* resized(570, 20, "png", 569.5)), { rows: 20, painted: 1 })
              assert.deepStrictEqual(painted(yield* resized(570, 20, "png", 569.5, "css")), { rows: 20, painted: 1 })
              // Only half a pixel was on the page when measured, but Firefox can now capture all 40 rows.
              assert.deepStrictEqual(painted(yield* resized(700, 40, "png", 599.5)), { rows: 40, painted: 40 })
              // Shrunk to above the clip, Firefox refuses it, as it misses the document
              assert.deepStrictEqual(painted(yield* resized(500, 40, "png")), { rows: 40, painted: 0 })
              const jpeg = yield* resized(570, 40, "jpeg")
              assert.deepStrictEqual(Adapter.jpegSize(jpeg), { width: 10, height: 40 })
              const webp = yield* resized(570, 40, "webp")
              assert.strictEqual(Buffer.from(webp).toString("ascii", 8, 12), "WEBP")
              const size = yield* page.evaluateInMainWorld(async (data: string) => {
                const image = await createImageBitmap(await (await fetch("data:image/webp;base64," + data)).blob())
                return { width: image.width, height: image.height }
              }, Buffer.from(webp).toString("base64"))
              assert.deepStrictEqual(size, { width: 10, height: 40 })

              // The completion of a capture that came back short is the capture's last reply
              yield* page.setContent(square)
              const command = yield* holdNext("browsingContext.captureScreenshot")
              const capture = yield* Effect.forkChild(
                Effect.flip(page.screenshot({ area: { clip: rect(10, 550, 10, 40) } }))
              )
              yield* command.held
              yield* resize(570)
              const completion = yield* holdNext("createImageBitmap")
              yield* command.release
              yield* completion.held
              const { origin } = yield* site
              yield* page.goto(`${origin}/fixture?html=next`)
              yield* completion.release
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
