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
        errorPageFor: new Map(),
        workers: new Map()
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
        errorPageFor: new Map(),
        workers: new Map()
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
        errorPageFor: new Map(),
        workers: new Map()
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
  it.effect("releases worker sessions when navigation reports no worker termination", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const client = yield* ProtocolClient.make(browser.transport, WebKitWire.wire)
      const ids = Kit.makeIds()
      const buffer = yield* Kit.makeFactBuffer(() => Effect.void)
      const page = { id: ids.navigable() } as State.PageEntry
      const frame = {
        id: page.id,
        page,
        parent: undefined,
        children: new Set(),
        document: undefined
      } as unknown as State.FrameEntry
      const state = {
        ids,
        buffer,
        documents: new Map(),
        workers: new Map()
      } as unknown as State.State
      yield* browser.receive({ method: "Envelope.pageProxyCreated", params: { pageProxyId: "5" } })
      yield* browser.receive({
        pageProxyId: "5",
        method: "Target.targetCreated",
        params: { targetInfo: { targetId: "t", type: "page" } }
      })
      yield* browser.delivered
      const session = client.session(WebKitWire.targetKey("5", "t"))!
      const target = { page, session } as State.TargetEntry
      const commit = (generation: number) =>
        Tree.commit(
          state,
          frame,
          { loaderId: String(generation), url: "http://localhost/next", origin: "http://localhost" },
          { _tag: "Adopted" },
          "webkit:Page.frameNavigated"
        )
      commit(0)
      // WebKitGTK 2.54.1 reports creation and a main-document commit, but no worker termination.
      // Exercise the real wire/client session ownership and the adapter's document replacement together.
      const retained: Array<number> = []
      for (let generation = 1; generation <= 3; generation++) {
        const workerId = `worker:${generation}`
        yield* browser.receive({
          pageProxyId: "5",
          method: "Target.dispatchMessageFromTarget",
          params: {
            targetId: "t",
            message: JSON.stringify({
              method: "Worker.workerCreated",
              params: { workerId, url: "http://localhost/worker.js" }
            })
          }
        })
        yield* browser.delivered
        const workerSession = client.session(WebKitWire.workerKey("5", "t", workerId))!
        assert.isDefined(workerSession)
        // Realm removal is separate from ownership of the protocol session.
        state.workers.set(workerSession, { target, session: workerSession, realm: undefined } as State.WorkerEntry)
        commit(generation)
        assert.strictEqual(state.workers.size, 0)
        retained.push(client.children(session).length)
      }
      assert.deepStrictEqual(
        retained,
        [0, 0, 0],
        "retired worker sessions must not accumulate under the live page target"
      )
    }))
})
