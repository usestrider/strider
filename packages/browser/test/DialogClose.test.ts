/**
 * `DialogClose` over the fake browser: each close names who decided the dialog, a handler, the context's policy, or
 * something outside Strider, with the outcome the browser reported, on the page and on its context.
 */
import { assert, describe, it } from "@effect/vitest"
import { Browser, Dialog, DialogClose } from "@usestrider/browser"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import { TestClock } from "effect/testing"
import type * as Adapter from "../src/internal/adapter.ts"
import * as BrowserImpl from "../src/internal/browser.ts"
import * as BrowserClock from "../src/internal/browserClock.ts"
import * as Fake from "../src/internal/fake.ts"

/** The fake browser playing `timeline`, its sink kept in `sinks` so a test can report what Strider didn't do. */
const withSink = (timeline: string, sinks: Array<Adapter.Sink>): Layer.Layer<Browser.Browser> =>
  Layer.unwrap(Clock.clockWith((clock) =>
    Effect.sync(() =>
      Layer.provideMerge(
        BrowserImpl.layer((sink) => {
          sinks.push(sink)
          return Fake.connect(Fake.parse(timeline), {
            info: new Browser.Info(Fake.info),
            capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
          })(sink)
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
})
