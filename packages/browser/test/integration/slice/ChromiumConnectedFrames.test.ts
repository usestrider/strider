/**
 * A client that connects to a running Chromium sees the frames a page already has: its same-site child, its
 * cross-site child, which runs in a process of its own, and that child's own children, one in its process and one
 * back on the page's site, in another, as the client that loaded it does.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { assert, describe, it } from "@effect/vitest"
import { Browser, Deadline, Expect, type Page } from "@usestrider/browser"
import { Chromium } from "@usestrider/browser/chromium"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import { site } from "../adapter/harness.ts"
import { chromiumStartable } from "./connectionState.ts"

const timeout = 60_000

const fixtureUrl = (origin: string, html: string) => `${origin}/fixture?html=${encodeURIComponent(html)}`
const frame = (url: string) => `<iframe src="${url}"></iframe>`

/** A frame tree's URLs, in document order. */
interface Shape {
  readonly url: string
  readonly children: ReadonlyArray<Shape>
}
const shape = (tree: Page.FrameTree): Shape => ({ url: tree.url, children: tree.children.map(shape) })

const startable = chromiumStartable((endpoint) => Chromium.layerConnect(endpoint))
const connect = (endpoint: string) =>
  Layer.build(startable.attach(endpoint).pipe(Layer.provide(NodeSocket.layerWebSocketConstructor))).pipe(
    Effect.map((context) => Context.get(context, Browser.Browser))
  )

describe("Chromium connected frames", () => {
  it.live(
    "a client that connects sees a page's existing same-site, cross-site, and nested frames",
    () =>
      Effect.gen(function*() {
        const { crossSite, origin } = yield* site
        const nested = fixtureUrl(crossSite, "<p>nested</p>")
        const back = fixtureUrl(origin, "<p>back</p>")
        const outer = fixtureUrl(crossSite, `<p>outer</p>${frame(nested)}${frame(back)}`)
        const sameSite = fixtureUrl(origin, "<p>same</p>")
        const main = fixtureUrl(origin, `<h1>Frames</h1>${frame(sameSite)}${frame(outer)}`)
        const expected: Shape = {
          url: main,
          children: [{ url: sameSite, children: [] }, {
            url: outer,
            children: [{ url: nested, children: [] }, { url: back, children: [] }]
          }]
        }

        const { endpoint } = yield* startable.start
        const first = yield* connect(endpoint)
        const loaded = yield* first.newPage()
        yield* loaded.goto(main)
        const loadedAll = (tree: Page.FrameTree) => JSON.stringify(shape(tree)) === JSON.stringify(expected)
        // The client that loaded the page sees all five frames once each has committed its document
        yield* loaded.frames.waitFor(loadedAll)

        const second = yield* connect(endpoint)
        const pages = yield* second.pages
        const tabs = yield* Effect.filter(pages, (page) => Effect.map(page.url, (url) => url === main))
        assert.strictEqual(tabs.length, 1, "the connecting client lists the page once")
        const tab = tabs[0]!
        // The connecting client may still be reading the frames' trees: it has five seconds to see all five
        const settled = (page: Page.ObservedPage) =>
          page.frames.waitFor(loadedAll).pipe(Effect.timeoutOption("5 seconds"), Effect.andThen(page.frames))
        const inspected = yield* Effect.scoped(Effect.flatMap(tab.inspect, settled))
        const controlled = yield* Effect.scoped(Effect.flatMap(tab.control, settled))
        assert.deepStrictEqual(
          { inspect: shape(inspected), control: shape(controlled) },
          { inspect: expected, control: expected },
          "the client that connected"
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    timeout
  )

  it.live(
    "commits a 404 response on the first reload of an attached error document",
    () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const { endpoint } = yield* startable.start
        const first = yield* connect(endpoint)
        const loaded = yield* first.newPage()
        yield* loaded.goto(`${origin}/empty-status?status=404`)
        const errorUrl = "chrome-error://chromewebdata/"
        yield* loaded.pipe(Expect.toHaveURL(errorUrl), Deadline.within("5 seconds"))

        const second = yield* connect(endpoint)
        const pages = yield* second.pages
        const tabs = yield* Effect.filter(pages, (page) => Effect.map(page.url, (url) => url === errorUrl))
        assert.strictEqual(tabs.length, 1, "the connecting client lists the error page once")
        const page = yield* tabs[0]!.control
        const reloaded = yield* page.reload().pipe(Deadline.within("2 seconds"))
        assert(reloaded._tag === "Committed" && Option.isSome(reloaded.response), String(reloaded))
        assert.strictEqual(reloaded.response.value.status, 404)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    timeout
  )
})
