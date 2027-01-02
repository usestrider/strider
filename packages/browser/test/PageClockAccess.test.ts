/** A context's page clock through the handles its grants give, on the test browser. */
import { assert, describe, it } from "@effect/vitest"
import { Browser } from "@usestrider/browser"
import * as Effect from "effect/Effect"

describe("PageClock access", () => {
  it.effect("shares a clock across grants of control of the default context", () =>
    Effect.gen(function*() {
      const browser = yield* Browser.Browser
      const released = yield* Effect.scoped(browser.defaultContext.control)
      const one = yield* browser.defaultContext.control
      yield* one.clock.install({ mode: "controlled", at: 1000 })
      const two = yield* browser.defaultContext.control
      yield* two.clock.adjust(10)
      const again = yield* Effect.flip(two.clock.install({ mode: "controlled", at: 2000 }))
      assert(again._tag === "DeclarationError", again._tag)
      assert.strictEqual(again.reason._tag, "Conflict")
      const refused = yield* Effect.flip(released.clock.adjust(10))
      assert(refused._tag === "TargetGone", refused._tag)
      assert.strictEqual(refused.reason._tag, "AccessReleased")
    }).pipe(Effect.scoped, Effect.provide(Browser.layerTest(""))))

  it.effect("refuses the context's clock with control of just a page", () =>
    Effect.gen(function*() {
      const browser = yield* Browser.Browser
      // A page in the default context: its `context` doesn't give control of the context
      const context = yield* browser.defaultContext.control
      const tab = yield* context.newPage
      const clock = tab.context.clock
      for (const operation of [clock.adjust(1), clock.setTime(2000), clock.pauseAt(2000), clock.resume]) {
        const error = yield* Effect.flip(operation)
        assert(error._tag === "PageClockError", error._tag)
        assert.strictEqual(error.reason._tag, "NotInstalled")
      }
    }).pipe(Effect.scoped, Effect.provide(Browser.layerTest(""))))
})
