/** A refused Automation answer must not become the reported outcome of an outside dialog close. */
import { assert, describe, it } from "@effect/vitest"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import * as Semaphore from "effect/Semaphore"
import type * as Adapter from "../src/internal/adapter.ts"
import * as Kit from "../src/internal/adapterKit.ts"
import * as AutomationImpl from "../src/internal/webkitAdapter/automation.ts"
import * as Obligations from "../src/internal/webkitAdapter/obligations.ts"
import type * as State from "../src/internal/webkitAdapter/state.ts"
import type * as WebKitAutomation from "../src/internal/webkitAutomation.ts"
import * as Protocol from "../src/protocol/Protocol.ts"
import type * as Automation from "../src/webkit-automation-protocol/Automation.ts"

describe("WebKit dialog outcomes", () => {
  it.effect("reports Unknown when an outside close overtakes an answer that Automation rejects", () =>
    Effect.gen(function*() {
      const facts: Array<Adapter.Fact> = []
      const ids = Kit.makeIds()
      const buffer = yield* Kit.makeFactBuffer((fact) => Effect.sync(() => void facts.push(fact)))
      buffer.connect({ run: (effect: Effect.Effect<void>) => effect } as never)
      const page = {
        id: ids.navigable(),
        context: { id: ids.userContext(), browserContextId: "context" },
        ended: false,
        dialog: undefined
      } as unknown as State.PageEntry
      const state = {
        ids,
        buffer,
        obligations: new Map(),
        pairing: Semaphore.makeUnsafe(1),
        pageHandles: new Map([[page, "handle"]]),
        automation: {
          process: () => ({
            automation: {
              send: (command: Protocol.Command<string, unknown, unknown>) =>
                Effect.fail(
                  new Protocol.ProtocolError({
                    // The real Automation error for answering an absent dialog, checked by WebKitAutomation.test.ts.
                    reason: new Protocol.Rejected({
                      method: command.method,
                      reason: "Unrecognized",
                      code: -32000,
                      description: "NoJavaScriptDialog"
                    })
                  })
                )
            }
          })
        }
      } as unknown as State.State
      Obligations.promptOpened(state, page, "unknown", "Sure?", "")
      yield* buffer.flush
      const obligation = page.dialog!
      const error = yield* Obligations.resolve(state, obligation, {
        _tag: "Accept",
        promptText: Option.none()
      }).pipe(Effect.flip)
      assert.strictEqual(error.reason._tag, "Protocol")
      // A fallback still refers to the original obligation, even if its close has already been reported.
      const fallback = yield* Obligations.resolve(state, obligation, { _tag: "Dismiss" }).pipe(Effect.flip)
      assert.strictEqual(fallback.reason._tag, "Gone")
      // The rejection reported the outside close; the next dialog poll finds nothing more to close.
      Obligations.promptClosed(state, page, "webkit:Automation.isShowingJavaScriptDialog")
      yield* buffer.flush
      const closes = facts.filter((fact) => fact._tag === "PromptClosed")
      assert.strictEqual(closes.length, 1)
      const closed = closes[0]
      assert(closed?._tag === "PromptClosed")
      assert.deepStrictEqual(closed.outcome, { _tag: "Unknown" })
    }).pipe(Effect.scoped))

  it.effect("reports a new dialog that opens after NoJavaScriptDialog but before the next poll", () =>
    Effect.gen(function*() {
      const facts: Array<Adapter.Fact> = []
      const ids = Kit.makeIds()
      const buffer = yield* Kit.makeFactBuffer((fact) => Effect.sync(() => void facts.push(fact)))
      buffer.connect({ run: (effect: Effect.Effect<void>) => effect } as never)
      const page = {
        id: ids.navigable(),
        context: { id: ids.userContext(), browserContextId: "context" },
        ended: false,
        dialog: undefined
      } as unknown as State.PageEntry
      const secondPoll = yield* Deferred.make<void>()
      let polls = 0
      const process = {
        automation: {
          send: (command: Protocol.Command<string, unknown, unknown>) => {
            switch (command.method) {
              case "Automation.isShowingJavaScriptDialog":
                // A second dialog is already showing at the first poll. Pause at the next poll so all facts
                // from the first have been flushed before inspecting them, without a timed assertion.
                return ++polls === 1 ?
                  Effect.succeed({ result: true })
                  : Deferred.succeed(secondPoll, undefined).pipe(Effect.andThen(Effect.never))
              case "Automation.messageOfCurrentJavaScriptDialog":
                return Effect.succeed({ message: "Second" })
              default:
                return Effect.fail(
                  new Protocol.ProtocolError({
                    reason: new Protocol.Rejected({
                      method: command.method,
                      reason: "Unrecognized",
                      code: -32000,
                      description: "NoJavaScriptDialog"
                    })
                  })
                )
            }
          }
        }
      } as unknown as WebKitAutomation.Process
      const state = {
        ids,
        buffer,
        obligations: new Map(),
        pairing: Semaphore.makeUnsafe(1),
        pageHandles: new Map([[page, "handle"]]),
        automation: { process: () => process }
      } as unknown as State.State
      Obligations.promptOpened(state, page, "unknown", "First", "")
      yield* buffer.flush
      const first = page.dialog!
      // The user closes First. Automation sees no dialog when this answer arrives, before Second opens.
      yield* Obligations.resolve(state, first, { _tag: "Accept", promptText: Option.none() }).pipe(Effect.flip)
      yield* AutomationImpl.watchDialogs(state, page, "handle" as Automation.BrowsingContextHandle, process).pipe(
        Effect.forkScoped
      )
      yield* Deferred.await(secondPoll)
      const messages = facts.flatMap((fact) =>
        fact._tag === "ObligationOpened" && fact.subject._tag === "Prompt" ? [fact.subject.message] : []
      )
      assert.deepStrictEqual(messages, ["First", "Second"])
      assert.isFalse(state.obligations.has(first))
      const closed = facts.find((fact) => fact._tag === "PromptClosed")
      assert(closed?._tag === "PromptClosed")
      assert.deepStrictEqual(closed.outcome, { _tag: "Unknown" })
      assert.notStrictEqual(page.dialog, first)
    }).pipe(Effect.scoped))

  it.effect("does not close a replacement dialog when the previous answer succeeds late", () =>
    Effect.gen(function*() {
      const facts: Array<Adapter.Fact> = []
      const ids = Kit.makeIds()
      const buffer = yield* Kit.makeFactBuffer((fact) => Effect.sync(() => void facts.push(fact)))
      buffer.connect({ run: (effect: Effect.Effect<void>) => effect } as never)
      const page = {
        id: ids.navigable(),
        context: { id: ids.userContext(), browserContextId: "context" },
        ended: false,
        dialog: undefined
      } as unknown as State.PageEntry
      const sent = yield* Deferred.make<void>()
      const reply = yield* Deferred.make<void>()
      const state = {
        ids,
        buffer,
        obligations: new Map(),
        pairing: Semaphore.makeUnsafe(1),
        pageHandles: new Map([[page, "handle"]]),
        automation: {
          process: () => ({
            automation: {
              send: () => Deferred.succeed(sent, undefined).pipe(Effect.andThen(Deferred.await(reply)))
            }
          })
        }
      } as unknown as State.State
      Obligations.promptOpened(state, page, "unknown", "First", "")
      yield* buffer.flush
      const first = page.dialog!
      const answering = yield* Obligations.resolve(state, first, {
        _tag: "Accept",
        promptText: Option.none()
      }).pipe(Effect.forkScoped)
      yield* Deferred.await(sent)
      // The poll observes the first close before the answer's reply arrives. The next dialog is then reported.
      yield* buffer.run(() => Obligations.promptClosed(state, page, "webkit:Automation.isShowingJavaScriptDialog"))
      yield* buffer.run(() => Obligations.promptOpened(state, page, "unknown", "Second", ""))
      const second = page.dialog!
      yield* Deferred.succeed(reply, undefined)
      yield* Fiber.join(answering)
      assert.strictEqual(page.dialog, second)
      assert.isTrue(state.obligations.has(second))
      assert.strictEqual(facts.filter((fact) => fact._tag === "PromptClosed").length, 1)
    }).pipe(Effect.scoped))
})
