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

/**
 * A page gone back to, up to where `back()` and `PageNavigation.next` wait for the restored page's frame tree, which
 * `listTree` answers with.
 */
const restoring = Effect.fnUntraced(function*(loader: string) {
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
        "Page.getFrameTree": {
          frameTree: { frame: frame(command.sessionId === "Q" ? "T2" : "T1", "L1", url) }
        },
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
  // A second page, which the first's being left or closed has no part in
  yield* browser.receive({
    method: "Target.attachedToTarget",
    params: {
      sessionId: "Q",
      waitingForDebugger: false,
      targetInfo: { targetId: "T2", type: "page", title: "", url, attached: true }
    }
  })
  yield* browser.delivered
  yield* Effect.sleep(20)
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
  const listTree = (childFrames = tree.childFrames) =>
    browser.receive({ id: read, sessionId: "P", result: { frameTree: { ...tree, childFrames } } })
  return { browser, emit, tree, back, waited, controlled, listTree }
})

/**
 * As the frame tree is read, an iframe the restored page, or the second page, added commits before the `ExtraInfo` its response promised,
 * which keeps what the adapter reports from there on out of the model.
 */
const withheld = Effect.fnUntraced(function*(sessionId: "P" | "Q") {
  const restore = yield* restoring("L1")
  const { back, browser, listTree, tree } = restore
  const parentId = sessionId === "P" ? "T1" : "T2"
  const emit = (method: string, params: object) => browser.receive({ method, params, sessionId })
  const added = { ...frame("added", "N1", `${url}added`), parentId }
  const request = { requestId: "N1", loaderId: "N1", frameId: "added", type: "Document" }
  yield* emit("Page.frameAttached", { frameId: "added", parentFrameId: parentId })
  yield* emit("Page.frameStartedNavigating", {
    frameId: "added",
    loaderId: "N1",
    url: added.url,
    navigationType: "differentDocument"
  })
  yield* emit("Network.requestWillBeSent", {
    ...request,
    documentURL: added.url,
    timestamp: 1,
    wallTime: 1,
    redirectHasExtraInfo: false,
    hasUserGesture: false,
    initiator: { type: "script" },
    request: {
      url: added.url,
      method: "GET",
      headers: {},
      initialPriority: "High",
      referrerPolicy: "no-referrer"
    }
  })
  yield* emit("Network.responseReceived", {
    ...request,
    timestamp: 2,
    hasExtraInfo: true,
    response: {
      url: added.url,
      status: 200,
      statusText: "OK",
      headers: {},
      mimeType: "text/html",
      charset: "",
      connectionReused: false,
      connectionId: 1,
      encodedDataLength: 1,
      securityState: "secure",
      fromDiskCache: false
    }
  })
  yield* emit("Page.frameNavigated", { frame: added, type: "Navigation" })
  yield* listTree(sessionId === "P" ? [...tree.childFrames, { frame: added }] : tree.childFrames)
  yield* browser.delivered
  yield* Effect.sleep(50)
  assert.isUndefined(back.pollUnsafe())
  const answerExtraInfo = emit("Network.responseReceivedExtraInfo", {
    requestId: "N1",
    associatedCookies: [],
    blockedCookies: [],
    exemptedCookies: [],
    headers: {},
    resourceIPAddressSpace: "Public",
    statusCode: 200
  })
  return { ...restore, answerExtraInfo }
})

describe("CDP history calls over a restored page", () => {
  for (const [which, loader] of [["seen", "L1"], ["never seen", "L9"]] as const) {
    it.live(`back() and PageNavigation.next return a document ${which} with its frames listed, complete`, () =>
      Effect.gen(function*() {
        const { back, browser, controlled, listTree, waited } = yield* restoring(loader)
        yield* listTree()
        assert.strictEqual(Option.getOrThrow(yield* Fiber.join(back))._tag, "Restored")
        assert.lengthOf((yield* controlled.frames).children, 1)
        assert.strictEqual((yield* Fiber.join(waited))._tag, "Restored")
        const status = yield* controlled.status
        assert.strictEqual(status._tag, "Open")
        if (status._tag === "Open") assert.strictEqual(status.document.readiness, "complete")
        yield* browser.lose("test finished")
      }).pipe(Effect.scoped))
  }

  it.live("back() returns only once the frames are in the model, behind a response still waiting for ExtraInfo", () =>
    Effect.gen(function*() {
      const { answerExtraInfo, back, browser, controlled } = yield* withheld("P")
      yield* answerExtraInfo
      assert.strictEqual(Option.getOrThrow(yield* Fiber.join(back))._tag, "Restored")
      assert.deepStrictEqual((yield* controlled.frames).children.map((child) => child.url).sort(), [
        `${url}added`,
        `${url}child`
      ])
      yield* browser.lose("test finished")
    }).pipe(Effect.scoped))

  // Leaving or closing a page releases what its own responses hold, so those two are held by the second page's
  const stops = {
    "the page is left": ["Q", [
      ["Page.frameStartedNavigating", {
        frameId: "T1",
        loaderId: "L3",
        url: `${url}next`,
        navigationType: "differentDocument"
      }],
      ["Page.frameNavigated", { frame: frame("T1", "L3", `${url}next`), type: "Navigation" }]
    ]],
    "the page closes": ["Q", [["Target.detachedFromTarget", { sessionId: "P", targetId: "T1" }]]],
    "a dialog opens": ["P", [["Page.javascriptDialogOpening", {
      url,
      frameId: "T1",
      message: "restored",
      type: "alert",
      hasBrowserHandler: false,
      defaultPrompt: ""
    }]]]
  } as const
  for (const [when, [holder, events]] of Object.entries(stops)) {
    it.live(`back() stops waiting for the frames to reach the model when ${when}`, () =>
      Effect.gen(function*() {
        const { back, browser } = yield* withheld(holder)
        const emit = (method: string, params: object) => browser.receive({ method, params, sessionId: "P" })
        // A target's detach is reported on the browser's session, not the page's
        for (const [method, params] of events) {
          yield* method === "Target.detachedFromTarget" ? browser.receive({ method, params }) : emit(method, params)
        }
        const ended = yield* Fiber.await(back).pipe(Effect.timeoutOption("1 second"))
        assert.isTrue(Option.isSome(ended))
        yield* browser.lose("test finished")
      }).pipe(Effect.scoped))
  }
})
