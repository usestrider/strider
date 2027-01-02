/** Routes in a page restored from the back/forward cache. */
import { assert, describe, layer } from "@effect/vitest"
import { type Browser, Route } from "@usestrider/browser"
import * as Effect from "effect/Effect"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import type * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import { site } from "../adapter/harness.ts"
import { framed } from "./framed.ts"
import { leaveFromPage } from "./leaveFromPage.ts"
import * as SharedContext from "./sharedContext.ts"
import { newPage } from "./sharedContext.ts"

const fixtureUrl = (origin: string, html: string) => `${origin}/fixture?html=${encodeURIComponent(html)}`
const answering = (text: string) => () => Route.fulfill(HttpServerResponse.text(text))

/** Starts a dedicated worker that fetches what it's sent and answers with the text. */
const startWorker = () =>
  new Promise<string>((resolve) => {
    const code = `onmessage = ({ data }) => fetch(data).then((response) => response.text()).then(postMessage)
      postMessage("up")`
    const worker = new Worker(URL.createObjectURL(new Blob([code])))
    worker.onmessage = () => resolve("up")
    Reflect.set(window, "worker", worker)
  })

/** What the document and its worker each get for `path`. */
const ask = (path: string) => {
  const url = location.origin + path
  const worker: Worker = Reflect.get(window, "worker")
  const inWorker = new Promise<string>((resolve) => {
    worker.onmessage = (event) => resolve(event.data)
    worker.postMessage(url)
  })
  return Promise.all([fetch(url).then((response) => response.text()), inWorker]).then((answers) =>
    // The server's own page, which no route answered
    answers.map((answer) => answer.startsWith("<title>") ? "server" : answer).join(", ")
  )
}

export const routeRestore = (name: string, backend: Layer.Layer<Browser.Browser, unknown>) =>
  describe(`${name} routes in a restored page`, () => {
    layer(SharedContext.layer(backend), { excludeTestServices: true, timeout: 60_000 })((suite) => {
      const it = SharedContext.guard(suite)

      it.effect("a restored page, its iframes, and their workers have the routes registered when it comes back", () =>
        Effect.gen(function*() {
          const { crossSite, origin } = yield* site
          const page = yield* newPage
          const removed = yield* page.route("**/removed", answering("removed"))
          const inEach = yield* framed(page, origin, crossSite)
          yield* inEach(startWorker)
          yield* leaveFromPage(page, fixtureUrl(origin, "other"))
          yield* removed.remove
          yield* page.route("**/added", answering("added"))
          assert.strictEqual(Option.getOrThrow(yield* page.back())._tag, "Restored")
          for (const [path, expected] of [["/added", "added, added"], ["/removed", "server, server"]]) {
            assert.deepStrictEqual(yield* inEach(ask, path!), [expected, expected, expected], path)
          }
        }).pipe(Effect.scoped))
    })
  })
