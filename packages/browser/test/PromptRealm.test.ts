/** An evaluation waiting for the browser to make its world, on a page that shows a dialog. */
import { assert, it } from "@effect/vitest"
import { Browser, Deadline, Dialog, type Target } from "@usestrider/browser"
import * as Clock from "effect/Clock"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as TestClock from "effect/testing/TestClock"
import type * as Adapter from "../src/internal/adapter.ts"
import * as BrowserImpl from "../src/internal/browser.ts"
import * as BrowserClock from "../src/internal/browserClock.ts"
import * as Fake from "../src/internal/fake.ts"
import * as Handles from "../src/internal/handles.ts"

/**
 * Runs `page.evaluate` and `frame.evaluate` with 1 second each against a browser that makes no world, as Chromium
 * under a dialog, having opened an alert once each has asked, and gives their errors.
 */
const errors = (options: { readonly dialogs: "leaveOpen" | "handled" }) =>
  Effect.forEach(["page", "frame"] as const, (from) =>
    Effect.gen(function*() {
      const asked = yield* Deferred.make<void>()
      const clock = BrowserClock.fromClock(yield* Effect.service(Clock.Clock))
      let emit!: (fact: Adapter.Fact) => Effect.Effect<void>
      const layer = BrowserImpl.layer((sink) =>
        Fake.connect([], {
          info: new Browser.Info(Fake.info),
          capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
        })(sink).pipe(Effect.map((fake): Adapter.AdapterConnection => (emit = sink, {
          ...fake,
          realm: () => Effect.andThen(Deferred.succeed(asked, undefined), Effect.never)
        })))
      )
      return yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* (yield* Browser.newContext({ dialogs: "leaveOpen" })).newPage
        if (options.dialogs === "handled") yield* Dialog.handle(page, () => Effect.never)
        const frame = yield* page.frameById(page.id)
        const evaluation: Effect.Effect<unknown, unknown> = from === "page"
          ? page.evaluate(() => 1)
          : frame.evaluate(() => 1)
        const pending = yield* evaluation.pipe(
          Deadline.within("1 second"),
          Effect.flip,
          Effect.forkScoped
        )
        yield* Deferred.await(asked)
        yield* emit({
          _tag: "ObligationOpened",
          obligation: "dialog" as Adapter.ObligationId,
          subject: {
            _tag: "Prompt",
            prompt: "prompt" as Dialog.PromptId,
            page: Handles.page(page).entry.id as Target.NavigableId,
            kind: "alert",
            message: "blocking",
            defaultValue: ""
          }
        })
        yield* TestClock.adjust("1 second")
        return yield* Fiber.join(pending)
      })).pipe(Effect.provide(layer), Effect.provideService(BrowserClock.CurrentClock, clock))
    }))

it.effect("an evaluation that waits for its world fails with PromptBlocking when a dialog nothing decides opens", () =>
  Effect.gen(function*() {
    for (const error of yield* errors({ dialogs: "leaveOpen" })) {
      assert.include(String(error), "An open alert \"blocking\" blocks the page")
    }
  }))

it.effect("an evaluation that waits for its world past its deadline names the dialog a handler is deciding", () =>
  Effect.gen(function*() {
    const [page, frame] = yield* errors({ dialogs: "handled" })
    assert.include(String(page), "The page didn't answer before the deadline while it showed an alert dialog")
    assert.include(String(frame), "The frame didn't answer before the deadline while it showed an alert dialog")
  }))
