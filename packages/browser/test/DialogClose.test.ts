/**
 * `DialogClose` over the fake browser: each close names who decided the dialog, a handler, the context's policy, or
 * something outside Strider, with the outcome the browser reported, on the page and on its context.
 */
import { assert, describe, it } from "@effect/vitest"
import { AutoResolution, Browser, Dialog, DialogClose } from "@usestrider/browser"
import * as Clock from "effect/Clock"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Semaphore from "effect/Semaphore"
import { TestClock } from "effect/testing"
import { vi } from "vitest"
import * as Adapter from "../src/internal/adapter.ts"
import * as Kit from "../src/internal/adapterKit.ts"
import * as BrowserImpl from "../src/internal/browser.ts"
import * as BrowserClock from "../src/internal/browserClock.ts"
import * as Fake from "../src/internal/fake.ts"
import * as WebKitObligations from "../src/internal/webkitAdapter/obligations.ts"
import type * as WebKitState from "../src/internal/webkitAdapter/state.ts"
import * as Protocol from "../src/protocol/Protocol.ts"

/** The fake browser playing `timeline`, its sink kept in `sinks` so a test can report what Strider didn't do. */
const withSink = (
  timeline: string,
  sinks: Array<Adapter.Sink>,
  replace: (fake: Adapter.AdapterConnection) => Partial<Adapter.AdapterConnection> = () => ({})
): Layer.Layer<Browser.Browser> =>
  Layer.unwrap(Clock.clockWith((clock) =>
    Effect.sync(() =>
      Layer.provideMerge(
        BrowserImpl.layer((sink) => {
          sinks.push(sink)
          return Fake.connect(Fake.parse(timeline), {
            info: new Browser.Info(Fake.info),
            capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
          })(sink).pipe(Effect.map((fake) => ({ ...fake, ...replace(fake) })))
        }),
        Layer.succeed(BrowserClock.CurrentClock, BrowserClock.fromClock(clock))
      )
    )
  ))

describe("DialogClose", () => {
  it.effect("names a handler that decided, with the text a prompt was answered with", () =>
    Effect.gen(function*() {
      const page = yield* Browser.newPage()
      yield* Dialog.handle(
        page,
        (dialog) => dialog._tag === "Prompt" ? dialog.respond("Ada") : Dialog.acceptAll(dialog)
      )
      const opened = yield* Dialog.next(page)
      const closed = yield* DialogClose.next(page)
      yield* TestClock.adjust("20 millis")
      const close = yield* closed
      assert.strictEqual(close.dialog.id, (yield* opened).id)
      assert.strictEqual(close.dialog._tag, "Prompt")
      assert.deepStrictEqual(close.outcome, { _tag: "Accepted", text: Option.some("Ada") })
      assert.deepStrictEqual(close.decidedBy, { _tag: "Handler" })
    }).pipe(Effect.scoped, Effect.provide(Browser.layerTest("-dialog(prompt)"))))

  it.effect("names the context's policy when no handler decided, on the page and its context", () =>
    Effect.gen(function*() {
      const page = yield* Browser.newPage({ dialogs: "accept" })
      const onPage = yield* DialogClose.next(page)
      const inContext = yield* DialogClose.next(page.context)
      yield* TestClock.adjust("20 millis")
      const close = yield* onPage
      assert.deepStrictEqual(yield* inContext, close)
      assert.deepStrictEqual(close.outcome, { _tag: "Accepted", text: Option.none() })
      assert.deepStrictEqual(close.decidedBy, {
        _tag: "Policy",
        policy: { _tag: "ContextOption", name: "dialogs", value: "accept" }
      })
    }).pipe(Effect.scoped, Effect.provide(Browser.layerTest("-dialog(confirm)"))))

  it.effect("names the policy when the handler fails", () =>
    Effect.gen(function*() {
      const page = yield* Browser.newPage()
      yield* Dialog.handle(page, () => Effect.fail("no"))
      const closed = yield* DialogClose.next(page)
      yield* TestClock.adjust("20 millis")
      const close = yield* closed
      assert.deepStrictEqual(close.outcome, { _tag: "Dismissed" })
      assert.deepStrictEqual(close.decidedBy, {
        _tag: "Policy",
        policy: { _tag: "ContextOption", name: "dialogs", value: "dismiss" }
      })
      const history = yield* DialogClose.history(page, { decidedBy: "Handler" })
      assert.strictEqual(history.entries.length, 0)
    }).pipe(Effect.scoped, Effect.provide(Browser.layerTest("-dialog(confirm)"))))

  it.effect("names something outside Strider for a dialog it left open", () => {
    const sinks: Array<Adapter.Sink> = []
    return Effect.gen(function*() {
      const page = yield* Browser.newPage({ dialogs: "leaveOpen" })
      const opened = yield* Dialog.next(page)
      const closed = yield* DialogClose.next(page)
      yield* TestClock.adjust("20 millis")
      const dialog = yield* opened
      yield* sinks[0]!({ _tag: "PromptClosed", prompt: dialog.id, outcome: { _tag: "Unknown" } })
      const close = yield* closed
      assert.strictEqual(close.dialog.id, dialog.id)
      assert.deepStrictEqual(close.outcome, { _tag: "Unknown" })
      assert.deepStrictEqual(close.decidedBy, { _tag: "Outside" })
    }).pipe(Effect.scoped, Effect.provide(withSink("-dialog(alert)", sinks)))
  })

  it.effect("names the policy after the browser refuses a handler's decision", () => {
    let attempts = 0
    return Effect.gen(function*() {
      const page = yield* Browser.newPage()
      yield* Dialog.handle(page, Dialog.acceptAll)
      const closed = yield* DialogClose.next(page)
      const automatic = yield* AutoResolution.next(page)
      yield* TestClock.adjust("20 millis")
      const close = yield* closed
      assert.deepStrictEqual(close.outcome, { _tag: "Dismissed" })
      assert.deepStrictEqual(close.decidedBy, { _tag: "Policy", policy: (yield* automatic).policy })
      assert.strictEqual(attempts, 2)
    }).pipe(
      Effect.scoped,
      Effect.provide(withSink("-dialog(confirm)", [], (fake) => ({
        resolve: (obligation, decision) =>
          ++attempts === 1
            ? Effect.fail(
              new Adapter.AdapterError({
                reason: { _tag: "Unsupported", capability: "accept", hint: "decision refused" }
              })
            )
            : fake.resolve(obligation, decision)
      })))
    )
  })

  it.effect("does not attribute an outside close to a policy decision the browser refused", () => {
    const sinks: Array<Adapter.Sink> = []
    let attempts = 0
    return Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const opened = yield* Dialog.next(page)
      const closed = yield* DialogClose.next(page)
      yield* TestClock.adjust("20 millis")
      assert.strictEqual(attempts, 1)
      yield* sinks[0]!({
        _tag: "PromptClosed",
        prompt: (yield* opened).id,
        outcome: { _tag: "Accepted", text: Option.none() }
      })
      assert.deepStrictEqual((yield* closed).decidedBy, { _tag: "Outside" })
    }).pipe(
      Effect.scoped,
      Effect.provide(withSink("-dialog(confirm)", sinks, () => ({
        resolve: () => {
          attempts++
          return Effect.fail(
            new Adapter.AdapterError({
              reason: { _tag: "Unsupported", capability: "dismiss", hint: "decision refused" }
            })
          )
        }
      })))
    )
  })

  it.effect("does not name the fallback policy when WebKit reports Gone after rejecting the handler", () => {
    const sinks: Array<Adapter.Sink> = []
    let attempts = 0
    return Effect.gen(function*() {
      const page = yield* Browser.newPage()
      yield* Dialog.handle(page, Dialog.acceptAll)
      const opened = yield* Dialog.next(page)
      const closed = yield* DialogClose.next(page)
      yield* TestClock.adjust("20 millis")
      assert.strictEqual(attempts, 2)
      yield* sinks[0]!({
        _tag: "PromptClosed",
        prompt: (yield* opened).id,
        outcome: { _tag: "Unknown" }
      })
      assert.deepStrictEqual((yield* closed).decidedBy, { _tag: "Outside" })
    }).pipe(
      Effect.scoped,
      Effect.provide(withSink("-dialog(confirm)", sinks, () => ({
        // WebKitDialogs.test.ts exercises the adapter that produces this sequence before its next dialog poll.
        resolve: (id) =>
          Effect.fail(
            ++attempts === 1
              ? Kit.protocolError(
                new Protocol.ProtocolError({
                  reason: new Protocol.Rejected({
                    method: "Automation.acceptCurrentJavaScriptDialog",
                    reason: "Unrecognized",
                    code: -32000,
                    description: "NoJavaScriptDialog"
                  })
                })
              )
              : Kit.ended({ _tag: "Obligation", id })
          )
      })))
    )
  })

  it.effect("forgets open prompts and their deciders when the page ends", () =>
    Effect.gen(function*() {
      const page = yield* Browser.newPage()
      yield* Dialog.handle(page, Dialog.acceptAll)
      const opened = yield* Dialog.next(page)
      // Observe retention directly: ended pages intentionally emit no DialogClose, so the event API cannot
      // distinguish a released prompt from one still retained in the browser's private maps.
      const retained: Array<Map<unknown, unknown>> = []
      const original = Map.prototype.set
      const spy = vi.spyOn(Map.prototype, "set").mockImplementation(function(
        this: Map<unknown, unknown>,
        key: unknown,
        value: unknown
      ) {
        if (
          typeof value === "object" && value !== null && "_tag" in value &&
          (value._tag === "Handler" ||
            (value._tag === "Prompt" && "prompt" in value && value.prompt === key))
        ) {
          retained.push(this)
        }
        return original.call(this, key, value)
      })
      yield* TestClock.adjust("20 millis").pipe(Effect.ensuring(Effect.sync(() => spy.mockRestore())))
      const dialog = yield* opened
      const maps = retained.filter((map) => map.has(dialog.id))
      assert.strictEqual(maps.length, 2)
      yield* page.close()
      assert.deepStrictEqual(maps.map((map) => map.has(dialog.id)), [false, false])
    }).pipe(
      Effect.scoped,
      Effect.provide(withSink("-dialog(confirm)", [], () => ({
        // The command's reply arrives, but the page ends before a PromptClosed fact does.
        resolve: () => Effect.void
      })))
    ))

  it.effect("names Outside when the WebKit rejection itself reports the close", () => {
    const sinks: Array<Adapter.Sink> = []
    return Effect.gen(function*() {
      const openedPrompt = yield* Deferred.make<Dialog.Dialog>()
      const ids = Kit.makeIds()
      const buffer = yield* Kit.makeFactBuffer((fact) =>
        fact._tag === "PromptClosed"
          ? Deferred.await(openedPrompt).pipe(Effect.flatMap((dialog) => sinks[0]!({ ...fact, prompt: dialog.id })))
          : Effect.void
      )
      buffer.connect({ run: (effect: Effect.Effect<void>) => effect } as never)
      const adapterPage = {
        id: ids.navigable(),
        context: { id: ids.userContext(), browserContextId: "context" },
        ended: false,
        dialog: undefined
      } as unknown as WebKitState.PageEntry
      const state = {
        ids,
        buffer,
        obligations: new Map(),
        pairing: Semaphore.makeUnsafe(1),
        pageHandles: new Map([[adapterPage, "handle"]]),
        automation: {
          process: () => ({
            automation: {
              send: (command: Protocol.Command<string, unknown, unknown>) =>
                Effect.fail(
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
          })
        }
      } as unknown as WebKitState.State
      WebKitObligations.promptOpened(state, adapterPage, "unknown", "Sure?", "")
      const obligation = adapterPage.dialog!
      yield* Effect.gen(function*() {
        const page = yield* Browser.newPage()
        yield* Dialog.handle(page, Dialog.acceptAll)
        const opened = yield* Dialog.next(page)
        const closed = yield* DialogClose.next(page)
        yield* TestClock.adjust("20 millis")
        yield* Deferred.succeed(openedPrompt, yield* opened)
        const close = yield* closed
        assert.deepStrictEqual(close.outcome, { _tag: "Unknown" })
        assert.deepStrictEqual(close.decidedBy, { _tag: "Outside" })
      }).pipe(Effect.provide(withSink("-dialog(confirm)", sinks, () => ({
        // Use the real adapter's rejection path, including its close delivery before resolve fails.
        resolve: (_id, decision) => WebKitObligations.resolve(state, obligation, decision)
      }))))
    }).pipe(Effect.scoped)
  })
})
