/** Stock WebKit's navigation outcomes, from the inspector's events, without a browser. */
import { assert, describe, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import type * as Adapter from "../src/internal/adapter.ts"
import * as Kit from "../src/internal/adapterKit.ts"
import * as ProtocolClient from "../src/internal/protocolClient.ts"
import * as Navigation from "../src/internal/webkitAdapter/navigation.ts"
import * as State from "../src/internal/webkitAdapter/state.ts"
import * as Tree from "../src/internal/webkitAdapter/tree.ts"
import * as WebKitWire from "../src/internal/webkitWire.ts"
import { makeBrowser } from "./utils/FakeBrowser.ts"

describe("WebKit navigation of a page attached while it loads", () => {
  // Synthetic ordering, not captured WebKit traffic: a load whose document request was sent before the adapter
  // enabled the network domain commits after a later navigation has started
  it.effect("does not supersede a later navigation when an earlier one it never saw start commits", () =>
    Effect.gen(function*() {
      const ids = Kit.makeIds()
      const facts: Array<Adapter.Fact> = []
      const buffer = yield* Kit.makeFactBuffer((fact) => Effect.sync(() => void facts.push(fact)))
      const page = { id: ids.navigable(), context: {}, ended: false } as unknown as State.PageEntry
      const session = { key: "inspector:page-1" } as unknown as State.TargetEntry["session"]
      const target = { page, session, ended: false } as State.TargetEntry
      const frame = {
        frameId: "",
        id: page.id,
        page,
        parent: undefined,
        children: new Set(),
        document: undefined,
        expected: Kit.makeExpectations(),
        navigations: new Map(),
        removed: false
      } as unknown as State.FrameEntry
      frame.frameId = State.frameKey(target, "F1")
      const state = {
        ids,
        buffer,
        frames: new Map([[frame.frameId, frame]]),
        navigables: new Map([[frame.id, frame]]),
        documents: new Map(),
        navigations: new Map(),
        errorLoaders: new Map(),
        errorPageFor: new Map()
      } as unknown as State.State
      const later = "http://later.example/"
      const earlier = "http://earlier.example/"
      // A later navigation's document request starts it, as `Network.requestWillBeSent` does
      const started = Tree.startNavigation(
        state,
        frame,
        State.loaderKey(target, "LATER"),
        later,
        "crossDocument",
        false
      )
      const handlers = Navigation.register(Kit.handlers<State.Event>())
      const navigated = (loaderId: string, url: string) =>
        handlers.apply("Page.frameNavigated", {
          frame: { id: "F1", loaderId, url, securityOrigin: new URL(url).origin, mimeType: "text/html" }
        }, { state, target } as unknown as State.Event)
      navigated("EARLIER", earlier)
      navigated("LATER", later)
      yield* buffer.flush
      const ended = facts.filter((fact): fact is Extract<Adapter.Fact, { _tag: "NavigationEnded" }> =>
        fact._tag === "NavigationEnded" && fact.navigation === started.id
      )
      assert.deepStrictEqual(ended.map((fact) => fact.outcome._tag), ["Committed"])
    }))

  it.effect("does not take a pending command for an earlier commit to the same URL", () =>
    Effect.gen(function*() {
      const ids = Kit.makeIds()
      const facts: Array<Adapter.Fact> = []
      const buffer = yield* Kit.makeFactBuffer((fact) => Effect.sync(() => void facts.push(fact)))
      const page = { id: ids.navigable(), context: {}, ended: false } as unknown as State.PageEntry
      const session = { key: "inspector:page-1" } as unknown as State.TargetEntry["session"]
      const target = { page, session, ended: false } as State.TargetEntry
      const frame = {
        frameId: "",
        id: page.id,
        page,
        parent: undefined,
        children: new Set(),
        document: undefined,
        expected: Kit.makeExpectations(),
        navigations: new Map(),
        removed: false
      } as unknown as State.FrameEntry
      frame.frameId = State.frameKey(target, "F1")
      const state = {
        ids,
        buffer,
        frames: new Map([[frame.frameId, frame]]),
        navigables: new Map([[frame.id, frame]]),
        documents: new Map(),
        navigations: new Map(),
        errorLoaders: new Map(),
        errorPageFor: new Map()
      } as unknown as State.State
      const later = "http://later.example/"
      const earlier = later
      const expected = Kit.expect(state.ids, frame.expected, later)
      const handlers = Navigation.register(Kit.handlers<State.Event>())
      const navigated = (loaderId: string, url: string) =>
        handlers.apply("Page.frameNavigated", {
          frame: { id: "F1", loaderId, url, securityOrigin: new URL(url).origin, mimeType: "text/html" }
        }, { state, target } as unknown as State.Event)
      navigated("EARLIER", earlier)
      // A later navigation's document request starts it, as `Network.requestWillBeSent` does
      Tree.startNavigation(
        state,
        frame,
        State.loaderKey(target, "LATER"),
        later,
        "crossDocument",
        false
      )
      navigated("LATER", later)
      yield* buffer.flush
      const ended = facts.filter((fact): fact is Extract<Adapter.Fact, { _tag: "NavigationEnded" }> =>
        fact._tag === "NavigationEnded" && fact.navigation === expected
      )
      assert.deepStrictEqual(ended.map((fact) => fact.outcome._tag), ["Committed"])
      const outcome = ended[0]!.outcome
      assert(outcome._tag === "Committed")
      assert.strictEqual(
        outcome.document,
        frame.document!.id,
        "the command must commit its own document, not the earlier load of the same URL"
      )
    }))

  // Stock WebKitGTK 2.54.1 commits a commanded about:blank with `Page.frameNavigated` and no
  // `Network.requestWillBeSent`: an about: URL loads as an empty document, with no resource load
  it.effect("takes the pending command for an about:blank commit, which has no request", () =>
    Effect.gen(function*() {
      const ids = Kit.makeIds()
      const facts: Array<Adapter.Fact> = []
      const buffer = yield* Kit.makeFactBuffer((fact) => Effect.sync(() => void facts.push(fact)))
      const page = { id: ids.navigable(), context: {}, ended: false } as unknown as State.PageEntry
      const session = { key: "inspector:page-1" } as unknown as State.TargetEntry["session"]
      const target = { page, session, ended: false } as State.TargetEntry
      const frame = {
        frameId: "",
        id: page.id,
        page,
        parent: undefined,
        children: new Set(),
        document: undefined,
        expected: Kit.makeExpectations(),
        navigations: new Map(),
        removed: false
      } as unknown as State.FrameEntry
      frame.frameId = State.frameKey(target, "F1")
      const state = {
        ids,
        buffer,
        frames: new Map([[frame.frameId, frame]]),
        navigables: new Map([[frame.id, frame]]),
        documents: new Map(),
        navigations: new Map(),
        errorLoaders: new Map(),
        errorPageFor: new Map()
      } as unknown as State.State
      const expected = Kit.expect(state.ids, frame.expected, "about:blank")
      const handlers = Navigation.register(Kit.handlers<State.Event>())
      handlers.apply("Page.frameNavigated", {
        frame: { id: "F1", loaderId: "BLANK", url: "about:blank", securityOrigin: "", mimeType: "text/html" }
      }, { state, target } as unknown as State.Event)
      yield* buffer.flush
      const ended = facts.filter((fact): fact is Extract<Adapter.Fact, { _tag: "NavigationEnded" }> =>
        fact._tag === "NavigationEnded" && fact.navigation === expected
      )
      assert.deepStrictEqual(ended.map((fact) => fact.outcome._tag), ["Committed"])
    }))
})

describe("WebKit worker sessions after document replacement", () => {
  const workerKey = (workerId: string) =>
    WebKitWire.workerKey(WebKitWire.route(WebKitWire.targetKey("5", "t")), workerId)!

  it.effect("releases worker sessions when navigation reports no worker termination", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const client = yield* ProtocolClient.make(browser.transport, WebKitWire.wire)
      const fromTarget = (message: unknown) =>
        browser.receive({
          pageProxyId: "5",
          method: "Target.dispatchMessageFromTarget",
          params: { targetId: "t", message: JSON.stringify(message) }
        })
      const navigated = (frame: Record<string, unknown>) =>
        fromTarget({
          method: "Page.frameNavigated",
          params: {
            frame: { loaderId: "L", url: "http://localhost/next", securityOrigin: "http://localhost", ...frame }
          }
        })
      yield* browser.receive({ method: "Envelope.pageProxyCreated", params: { pageProxyId: "5" } })
      yield* browser.receive({
        pageProxyId: "5",
        method: "Target.targetCreated",
        params: { targetInfo: { targetId: "t", type: "page" } }
      })
      yield* browser.delivered
      const target = client.session(WebKitWire.targetKey("5", "t"))!
      // WebKitGTK 2.54.1 reports each worker's creation and the main frame's commit, but no worker termination
      const retained: Array<number> = []
      for (let generation = 1; generation <= 3; generation++) {
        const workerId = `worker:${generation}`
        yield* fromTarget({ method: "Worker.workerCreated", params: { workerId, url: "http://localhost/worker.js" } })
        yield* browser.delivered
        assert.isDefined(client.session(workerKey(workerId)))
        // A child frame's document and a same-document navigation leave the worker running
        yield* navigated({ id: "child", parentId: "main" })
        yield* fromTarget({ method: "Page.navigatedWithinDocument", params: { frameId: "main", url: "#a" } })
        yield* browser.delivered
        assert.strictEqual(client.children(target).length, 1)
        yield* navigated({ id: "main" })
        yield* browser.delivered
        retained.push(client.children(target).length)
        assert.isUndefined(client.session(workerKey(workerId)))
        // What the ended worker sends later is dropped
        yield* fromTarget({
          method: "Worker.dispatchMessageFromWorker",
          params: {
            workerId,
            message: JSON.stringify({ method: "Console.messageAdded", params: { message: { text: "late" } } })
          }
        })
        yield* fromTarget({ method: "Worker.workerTerminated", params: { workerId } })
        yield* browser.delivered
        assert.isUndefined(client.session(workerKey(workerId)))
      }
      assert.deepStrictEqual(retained, [0, 0, 0], "ended worker sessions must not accumulate under the page target")
      // A worker the new document starts is attached as usual
      yield* fromTarget({
        method: "Worker.workerCreated",
        params: { workerId: "worker:4", url: "http://localhost/w.js" }
      })
      yield* browser.delivered
      assert.strictEqual(client.children(target).length, 1)
    }))
})
