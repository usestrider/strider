import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, layer } from "@effect/vitest"
import { Browser, Deadline } from "@usestrider/browser"
import { WebKit } from "@usestrider/browser/webkit"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { createServer } from "node:http"
import { assertPinned, webkitgtk } from "./browsers.ts"
import { socketConnector } from "./sockets.ts"
import { useXvfb } from "./stockWebKit.ts"

const emptyPage = Effect.acquireRelease(
  Effect.promise(async () => {
    const server = createServer((request, response) => {
      if (request.url === "/empty.html") {
        response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end("")
      } else {
        response.writeHead(404).end()
      }
    })
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject)
      server.listen(0, resolve)
    })
    const address = server.address()
    assert.isObject(address)
    if (address === null || typeof address === "string") throw new Error("Expected an IP socket")
    return { server, url: `http://localhost:${address.port}/empty.html` }
  }),
  ({ server }) => Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve())))
)

describe("Stock WebKit 20-page navigation and close verification", () => {
  layer(NodeServices.layer, { excludeTestServices: true, timeout: 90_000 })((it) => {
    for (let round = 1; round <= 8; round++) {
      it.effect(`round ${round}`, () =>
        Effect.gen(function*() {
          yield* useXvfb()
          const { url } = yield* emptyPage
          yield* Effect.gen(function*() {
            const { info } = yield* Browser.Browser
            assert.strictEqual(info.product, "MiniBrowser (stock WebKit)")
            assertPinned(info.product, info.version, "2.54.1")
            const page = yield* Browser.newPage({ emulation: { viewport: { width: 1280, height: 720 } } })
            yield* Effect.forEach(
              Array.from({ length: 20 }),
              () => Effect.scoped(Effect.gen(function*() {
                const newPage = yield* page.context.newPage
                yield* newPage.goto(url, { waitUntil: "load" })
                yield* newPage.close()
              })),
              { concurrency: "unbounded", discard: true }
            )
            console.log(`Round ${round}: ${info.product} ${info.version}, completed 20/20 create/goto/load/close fibers`)
          }).pipe(
            Deadline.within("30 seconds"),
            Effect.provide(WebKit.layer({ executablePath: webkitgtk.executable }).pipe(
              Layer.provide(Layer.mergeAll(NodeServices.layer, socketConnector))
            ))
          )
        }), 90_000)
    }
  })
})
