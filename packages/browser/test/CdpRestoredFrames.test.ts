/**
 * The public calls that traverse history, over Chromium's messages for a restore from the back/forward cache: they
 * return once the restored page's frames are listed, though the navigation is reported as it commits.
 */
import { assert, describe, it } from "@effect/vitest"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Queue from "effect/Queue"
import * as Browser from "../src/Browser.ts"
import * as BrowserImpl from "../src/internal/browser.ts"
import * as CdpAdapter from "../src/internal/cdpAdapter.ts"
import * as PageNavigation from "../src/PageNavigation.ts"
import { makeBrowser } from "./utils/FakeBrowser.ts"

const url = "https://page.test/"
const frame = (id: string, loaderId: string, address: string) => ({
  id,
  loaderId,
  url: address,
  securityOrigin: "https://page.test",
  mimeType: "text/html"
})

describe("CDP history calls over a restored page", () => {
  for (const [which, loader] of [["seen", "L1"], ["never seen", "L9"]] as const) {
    it.live(`back() and PageNavigation.next return a document ${which} with its frames listed, complete`, () =>
      Effect.gen(function*() {
        const browser = yield* makeBrowser
        const reads = yield* Queue.unbounded<number>()
        const traversals = yield* Queue.unbounded<void>()
        let held = false
        const tree = { frame: frame("T1", loader, url), childFrames: [{ frame: frame("child", "C1", `${url}child`) }] }
        const emit = (method: string, params: object) => browser.receive({ method, params, sessionId: "P" })
        yield* Effect.gen(function*() {
          while (true) {
            const command = yield* browser.next
            if (command.method === "Page.getFrameTree" && held) {
              yield* Queue.offer(reads, command.id)
              continue
            }
            const results: Record<string, object> = {
              "Browser.getVersion": {
                protocolVersion: "1.3",
                product: "Chrome/155.0.8059.79",
                revision: "test",
                userAgent: "HeadlessChrome",
                jsVersion: "test"
              },
              "Target.getBrowserContexts": { browserContextIds: [] },
              "Page.getFrameTree": { frameTree: { frame: frame("T1", "L1", url) } },
              "Page.getNavigationHistory": {
                currentIndex: 1,
                entries: [url, `${url}away`].map((address, id) => ({
                  id,
                  url: address,
                  userTypedURL: address,
                  title: "",
                  transitionType: "typed"
                }))
              }
            }
            yield* browser.receive({
              id: command.id,
              sessionId: command.sessionId,
              result: results[command.method] ?? {}
            })
            if (command.method === "Page.navigateToHistoryEntry") yield* Queue.offer(traversals, undefined)
          }
        }).pipe(Effect.forkScoped)
        const services = yield* Layer.build(
          BrowserImpl.layer((sink) => CdpAdapter.connect(browser.transport, { ownership: "attached", sink }))
        )
        yield* browser.receive({
          method: "Target.attachedToTarget",
          params: {
            sessionId: "P",
            waitingForDebugger: false,
            targetInfo: { targetId: "T1", type: "page", title: "", url, attached: true }
          }
        })
        yield* browser.delivered
        yield* Effect.sleep(20)
        const [page] = yield* Context.get(services, Browser.Browser).pages
        yield* emit("Page.frameNavigated", { frame: frame("T1", "L2", `${url}away`), type: "Navigation" })
        yield* browser.delivered
        held = true
        const next = yield* PageNavigation.next(page!, { url })
        const waited = yield* next.pipe(Effect.forkScoped)
        const controlled = yield* page!.control
        const back = yield* controlled.back().pipe(Effect.forkScoped)
        yield* Queue.take(traversals)
        yield* emit("Page.frameStartedNavigating", {
          frameId: "T1",
          loaderId: "traversal",
          url,
          navigationType: "historyDifferentDocument"
        })
        yield* emit("Runtime.executionContextsCleared", {})
        yield* emit("Page.frameNavigated", { frame: tree.frame, type: "BackForwardCacheRestore" })
        const read = yield* Queue.take(reads)
        yield* Effect.sleep(50)
        assert.isUndefined(back.pollUnsafe())
        assert.isUndefined(waited.pollUnsafe())
        yield* browser.receive({ id: read, sessionId: "P", result: { frameTree: tree } })
        assert.strictEqual(Option.getOrThrow(yield* Fiber.join(back))._tag, "Restored")
        assert.lengthOf((yield* controlled.frames).children, 1)
        assert.strictEqual((yield* Fiber.join(waited))._tag, "Restored")
        const status = yield* controlled.status
        assert.strictEqual(status._tag, "Open")
        if (status._tag === "Open") assert.strictEqual(status.document.readiness, "complete")
        yield* browser.lose("test finished")
      }).pipe(Effect.scoped))
  }
})
