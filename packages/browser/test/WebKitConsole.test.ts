/**
 * Stock WebKit's console messages during target synchronization, without a browser: messages WebKit replays on
 * `Console.enable` for an unpaused target, both when the target stays open through `Page.getResourceTree` and when
 * its page proxy closes before `Page.getResourceTree` or `Runtime.enable` runs.
 */
import { assert, describe, it } from "@effect/vitest"
import { ConsoleMessage, type UserContext } from "@usestrider/browser"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Queue from "effect/Queue"
import type * as Adapter from "../src/internal/adapter.ts"
import * as ConsoleArguments from "../src/internal/consoleArguments.ts"
import * as Fold from "../src/internal/fold.ts"
import * as Handles from "../src/internal/handles.ts"
import type * as Runtime from "../src/internal/runtime.ts"
import * as WebKitAdapter from "../src/internal/webkitAdapter.ts"
import { makeBrowser, type Sent } from "./utils/FakeBrowser.ts"

const frame = (loaderId: string, url = "about:blank") => ({
  id: "0.3",
  loaderId,
  url,
  securityOrigin: "",
  mimeType: "text/html"
})

const consolePayload = (text: string) => ({
  method: "Console.messageAdded",
  params: {
    message: {
      source: "console-api",
      level: "log",
      text,
      type: "log",
      line: 1,
      column: 12,
      url: "",
      repeatCount: 1,
      timestamp: 1,
      parameters: [{ type: "string", value: text }]
    }
  }
})

describe("WebKit console messages during target sync", () => {
  it.effect("delivers a console message replayed on Console.enable after the resource tree", () =>
    Effect.scoped(Effect.gen(function*() {
      const browser = yield* makeBrowser
      const fromTarget = (message: unknown) =>
        browser.receive({
          pageProxyId: "1-4",
          method: "Target.dispatchMessageFromTarget",
          params: { targetId: "page-26", message: JSON.stringify(message) }
        })
      const answer = (
        sent: Sent,
        reply: (message: Record<string, unknown>) => Effect.Effect<void>
      ): Effect.Effect<void> => {
        const inner = () => JSON.parse(sent.params!.message as string) as Sent
        switch (sent.method) {
          case "Target.sendMessageToTarget":
            return answer(inner(), fromTarget)
          case "Console.enable":
            // WebKitGTK 2.54.1 replays buffered console messages before replying to `Console.enable`.
            return fromTarget(consolePayload("hello")).pipe(
              Effect.andThen(reply({ id: sent.id, result: {} }))
            )
          case "Page.getResourceTree":
            return reply({ id: sent.id, result: { frameTree: { frame: frame("0.4", ""), resources: [] } } })
          case "Runtime.enable":
            return fromTarget({
              method: "Runtime.executionContextCreated",
              params: { context: { id: 1, type: "normal", name: "", frameId: "0.3" } }
            }).pipe(Effect.andThen(reply({ id: sent.id, result: {} })))
          case "Runtime.evaluate":
            return reply({ id: sent.id, result: { result: { type: "string", value: "complete" } } })
          default:
            return reply({ id: sent.id, result: {} })
        }
      }
      yield* browser.next.pipe(
        Effect.flatMap((sent) =>
          answer(
            sent,
            (message) =>
              browser.receive("pageProxyId" in sent ? { pageProxyId: sent.pageProxyId, ...message } : message)
          )
        ),
        Effect.forever,
        Effect.forkScoped
      )

      const facts = yield* Queue.unbounded<Adapter.Fact>()
      const seen: Array<Adapter.Fact> = []
      const until = Effect.fnUntraced(function*<Tag extends Adapter.Fact["_tag"]>(tag: Tag) {
        while (true) {
          const fact = yield* Queue.take(facts)
          seen.push(fact)
          if (fact._tag === tag) return fact as Extract<Adapter.Fact, { _tag: Tag }>
        }
      })
      const consoleArguments = ConsoleArguments.make()
      const model = yield* Fold.make({ release: () => Effect.void, consoleArguments })
      const adapter = yield* WebKitAdapter.connect(browser.transport, {
        ownership: "attached",
        sink: (fact) => model.sink(fact).pipe(Effect.andThen(Queue.offer(facts, fact)), Effect.asVoid)
      })
      const context = yield* model.context(adapter.defaultContext, true)
      yield* adapter.declare({ _tag: "UserContext", context: adapter.defaultContext }, { _tag: "ConsoleArguments" })
      const claimant = yield* ConsoleArguments.claimant(consoleArguments, context.events.console, () => true)
      yield* browser.receive({
        method: "Envelope.pageProxyCreated",
        params: { browserContextId: "default", pageProxyId: "1-4" }
      })
      const added = yield* until("PageAdded")
      yield* browser.receive({
        pageProxyId: "1-4",
        method: "Target.targetCreated",
        params: { targetInfo: { targetId: "page-26", type: "page" } }
      })
      yield* until("PageReady")
      // Drain any facts emitted while folding held events right after PageReady.
      yield* browser.delivered
      for (const fact of yield* Queue.takeAll(facts)) seen.push(fact)

      const messages = seen.filter((fact): fact is Extract<Adapter.Fact, { _tag: "ConsoleMessage" }> =>
        fact._tag === "ConsoleMessage"
      )
      assert.strictEqual(
        messages.length,
        1,
        `expected replayed ConsoleMessage, saw facts: ${seen.map((f) => f._tag).join(", ")}`
      )
      const [fact] = messages
      assert.strictEqual(fact!.message.text, "hello")
      assert.deepStrictEqual(fact!.message.origin, { _tag: "Page", page: added.page })
      assert(Option.isSome(fact!.realm))
      assert.deepStrictEqual(fact!.args?.values, [{ type: "string", value: "hello" }])
      const kept = ConsoleArguments.take(claimant, fact!.message)
      assert.isDefined(kept)
      assert.strictEqual(kept.realm, fact!.realm.value)
      assert.deepStrictEqual(kept.args.map((arg) => arg.value), fact!.args!.values)
      for (const arg of kept.args) yield* ConsoleArguments.disown(kept, arg)
    })))

  it.effect("delivers a page console message folded without a realm when the popup closes mid-sync", () =>
    Effect.scoped(Effect.gen(function*() {
      const browser = yield* makeBrowser
      let destroyed = false
      const fromTarget = (message: unknown) =>
        browser.receive({
          pageProxyId: "1-4",
          method: "Target.dispatchMessageFromTarget",
          params: { targetId: "page-26", message: JSON.stringify(message) }
        })
      const answer = (
        sent: Sent,
        reply: (message: Record<string, unknown>) => Effect.Effect<void>
      ): Effect.Effect<void> => {
        if (destroyed && "pageProxyId" in sent && sent.pageProxyId === "1-4") return Effect.void
        const inner = () => JSON.parse(sent.params!.message as string) as Sent
        switch (sent.method) {
          case "Target.sendMessageToTarget":
            return answer(inner(), fromTarget)
          case "Page.getResourceTree":
          case "Runtime.enable":
            return Effect.void
          case "Console.enable":
            // The proxy disappears with the messages on the wire and the target sync still pending.
            return fromTarget(consolePayload("hello")).pipe(
              Effect.andThen(fromTarget({
                method: "Console.messageRepeatCountUpdated",
                params: { count: 2, timestamp: 2 }
              })),
              Effect.andThen(reply({ id: sent.id, result: {} })),
              Effect.andThen(Effect.sync(() => {
                destroyed = true
              })),
              Effect.andThen(browser.receive({
                method: "Envelope.pageProxyDestroyed",
                params: { pageProxyId: "1-4" }
              }))
            )
          default:
            return reply({ id: sent.id, result: {} })
        }
      }
      yield* browser.next.pipe(
        Effect.flatMap((sent) =>
          answer(
            sent,
            (message) =>
              browser.receive("pageProxyId" in sent ? { pageProxyId: sent.pageProxyId, ...message } : message)
          )
        ),
        Effect.forever,
        Effect.forkScoped
      )

      const facts = yield* Queue.unbounded<Adapter.Fact>()
      const seen: Array<Adapter.Fact> = []
      const until = Effect.fnUntraced(function*<Tag extends Adapter.Fact["_tag"]>(tag: Tag) {
        while (true) {
          const fact = yield* Queue.take(facts)
          seen.push(fact)
          if (fact._tag === tag) return fact as Extract<Adapter.Fact, { _tag: Tag }>
        }
      })
      const model = yield* Fold.make({ release: () => Effect.void })
      const adapter = yield* WebKitAdapter.connect(browser.transport, {
        ownership: "attached",
        sink: (fact) => model.sink(fact).pipe(Effect.andThen(Queue.offer(facts, fact)), Effect.asVoid)
      })
      const context = {} as UserContext.ObservedUserContext
      Handles.registerContext(context, {
        runtime: { model } as unknown as Runtime.Runtime,
        entry: yield* model.context(adapter.defaultContext, true),
        grant: Option.none()
      })
      const logged = yield* ConsoleMessage.next(context)
      yield* adapter.declare({ _tag: "UserContext", context: adapter.defaultContext }, { _tag: "ConsoleArguments" })
      yield* browser.receive({
        method: "Envelope.pageProxyCreated",
        params: { browserContextId: "default", pageProxyId: "1-4" }
      })
      const added = yield* until("PageAdded")
      yield* browser.receive({
        pageProxyId: "1-4",
        method: "Target.targetCreated",
        params: { targetInfo: { targetId: "page-26", type: "page" } }
      })
      yield* until("NavigableRemoved")

      const messages = seen.filter((fact): fact is Extract<Adapter.Fact, { _tag: "ConsoleMessage" }> =>
        fact._tag === "ConsoleMessage"
      )
      assert.strictEqual(
        messages.length,
        2,
        `expected both console messages before NavigableRemoved, saw facts: ${seen.map((f) => f._tag).join(", ")}`
      )
      for (const fact of messages) {
        assert.strictEqual(fact.message.text, "hello")
        assert.deepStrictEqual(fact.message.origin, { _tag: "Page", page: added.page })
        assert(Option.isNone(fact.realm))
        assert.isUndefined(fact.args)
      }
      assert.deepStrictEqual(messages.map(({ message }) => DateTime.toEpochMillis(message.timestamp)), [1000, 2000])
      assert.strictEqual(yield* logged, messages[0]!.message)
    })))
})
