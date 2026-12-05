/** Stock WebKit's navigation outcomes, from the inspector's events, without a browser. */
import { assert, describe, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import type * as Adapter from "../src/internal/adapter.ts"
import * as Kit from "../src/internal/adapterKit.ts"
import * as Navigation from "../src/internal/webkitAdapter/navigation.ts"
import * as State from "../src/internal/webkitAdapter/state.ts"
import * as Tree from "../src/internal/webkitAdapter/tree.ts"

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
