/**
 * Stock WebKit's console messages during target synchronization, without a browser: messages WebKit replays on
 * `Console.enable` for an unpaused target, both when the target stays open through `Page.getResourceTree` and when
 * its page proxy closes before `Page.getResourceTree` or `Runtime.enable` runs.
 */
import { assert, describe, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Queue from "effect/Queue"
import type * as Adapter from "../src/internal/adapter.ts"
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
  it.effect("delivers a console message replayed on Console.enable before Page.getResourceTree completes", () =>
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
      yield* WebKitAdapter.connect(browser.transport, {
        ownership: "attached",
        sink: (fact) => Queue.offer(facts, fact).pipe(Effect.asVoid)
      })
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
      assert.strictEqual(messages[0]!.message.text, "hello")
      assert.deepStrictEqual(messages[0]!.message.origin, { _tag: "Page", page: added.page })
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
            return reply({ id: sent.id, result: { frameTree: { frame: frame("0.4", ""), resources: [] } } })
          case "Console.enable":
            // Exact WebKitGTK 2.54.1 close-immediately sequence: Console.messageAdded and Console.enable reply
            // arrive right before the page proxy disappears, before Page.getResourceTree or Runtime.enable runs.
            return fromTarget(consolePayload("hello")).pipe(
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
      yield* WebKitAdapter.connect(browser.transport, {
        ownership: "attached",
        sink: (fact) => Queue.offer(facts, fact).pipe(Effect.asVoid)
      })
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
        1,
        `expected ConsoleMessage before NavigableRemoved, saw facts: ${seen.map((f) => f._tag).join(", ")}`
      )
      assert.strictEqual(messages[0]!.message.text, "hello")
      assert.deepStrictEqual(messages[0]!.message.origin, { _tag: "Page", page: added.page })
    })))
})
