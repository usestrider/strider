/**
 * Closing a page and removing a context through the public API, over the fake browser with its close or removal
 * replaced: `Page.close` is done once the page ends, whether or not the browser has answered, keeps its `Timeout`
 * and its refusals, and never cuts the close short; a context's scope, as it closes, waits for the context's end
 * under a budget of its own, warns, and never cuts the removal short.
 */
import { assert, describe, it } from "@effect/vitest"
import { AutoResolution, Browser, ConsoleMessage, Deadline, Dialog, DialogClose, Target } from "@usestrider/browser"
import * as Clock from "effect/Clock"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Logger from "effect/Logger"
import * as Option from "effect/Option"
import * as Scope from "effect/Scope"
import { TestClock } from "effect/testing"
import type * as Dialogs from "../src/Dialog.ts"
import * as Adapter from "../src/internal/adapter.ts"
import * as BrowserImpl from "../src/internal/browser.ts"
import * as BrowserClock from "../src/internal/browserClock.ts"
import * as Fake from "../src/internal/fake.ts"
import * as Handles from "../src/internal/handles.ts"

/** The fake browser, on Effect's clock as `Browser.layerTest`'s is, with `replace`'s methods in place of its own. */
const layer = (
  replace: (fake: Adapter.AdapterConnection, sink: Adapter.Sink) => Partial<Adapter.AdapterConnection>,
  timeline = ""
): Layer.Layer<Browser.Browser> =>
  Layer.unwrap(Clock.clockWith((clock) =>
    Effect.sync(() =>
      Layer.provideMerge(
        BrowserImpl.layer((sink) =>
          Effect.map(
            Fake.connect(Fake.parse(timeline), {
              info: new Browser.Info(Fake.info),
              capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
            })(sink),
            (fake) => ({ ...fake, ...replace(fake, sink) })
          )
        ),
        Layer.succeed(BrowserClock.CurrentClock, BrowserClock.fromClock(clock))
      )
    )
  ))

/** Sets `interrupted` if `self` is interrupted. */
const noting = (interrupted: Deferred.Deferred<void>) => <A, E>(self: Effect.Effect<A, E>) =>
  Effect.onInterrupt(self, () => Deferred.succeed(interrupted, undefined))

describe("Page.close", () => {
  it.effect("is done once the page ends, though the browser hasn't answered, and doesn't cut the close short", () =>
    Effect.gen(function*() {
      const reply = yield* Deferred.make<void>()
      const interrupted = yield* Deferred.make<void>()
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const closing = yield* page.close().pipe(Effect.exit, Effect.forkChild({ startImmediately: true }))
        yield* TestClock.adjust("31 seconds")
        assert.isTrue(Exit.isSuccess(yield* Fiber.join(closing)))
        assert.strictEqual((yield* page.status)._tag, "Closed")
        assert.isFalse(yield* Deferred.isDone(interrupted))
        yield* Deferred.succeed(reply, undefined)
      })).pipe(Effect.provide(layer((fake) => ({
        // The page ends at once; the reply waits until the test sends it
        closePage: (page, options) =>
          fake.closePage(page, options).pipe(Effect.andThen(Deferred.await(reply)), noting(interrupted))
      }))))
    }))

  it.effect("fails with its Timeout when the page never ends, and doesn't cut the close short", () =>
    Effect.gen(function*() {
      const interrupted = yield* Deferred.make<void>()
      let calls = 0
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const closing = yield* page.close().pipe(Effect.flip, Effect.forkChild({ startImmediately: true }))
        yield* TestClock.adjust("30 seconds")
        const error = yield* Fiber.join(closing)
        assert(Deadline.isTimeout(error), String(error))
        assert.strictEqual(error.operation, "Page.close")
        assert.strictEqual(error.phase, "dispatchedUnconfirmed")
        assert.deepStrictEqual(
          error.hint,
          Option.some("The browser was asked to close the page, and hadn't confirmed it by the deadline")
        )
        assert.strictEqual((yield* page.status)._tag, "Open")
        assert.isFalse(yield* Deferred.isDone(interrupted))
      })).pipe(Effect.provide(layer((fake) => ({
        // The scope's release, which comes second, closes it
        closePage: (page, options) =>
          calls++ === 0 ? Effect.never.pipe(noting(interrupted)) : fake.closePage(page, options)
      }))))
    }))

  it.effect("says in its Timeout that the browser answered the close, when the page never ends", () =>
    Effect.gen(function*() {
      let calls = 0
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const closing = yield* page.close().pipe(Effect.flip, Effect.forkChild({ startImmediately: true }))
        yield* TestClock.adjust("30 seconds")
        const error = yield* Fiber.join(closing)
        assert(Deadline.isTimeout(error), String(error))
        assert.strictEqual(error.operation, "Page.close")
        assert.notStrictEqual(
          Option.getOrUndefined(error.hint),
          "The browser was asked to close the page, and hadn't confirmed it by the deadline",
          "a close the browser answered gets the hint of one it never answered"
        )
        assert.strictEqual((yield* page.status)._tag, "Open")
      })).pipe(Effect.provide(layer((fake) => ({
        // The browser answers the first close, but the page doesn't end; the scope's release closes it
        closePage: (page, options) => calls++ === 0 ? Effect.void : fake.closePage(page, options)
      }))))
    }))

  it.effect("fails at once, with the page open, when the browser refuses the close", () =>
    Effect.gen(function*() {
      let calls = 0
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const error = yield* page.close().pipe(Effect.flip)
        assert(error._tag === "PageError", String(error))
        assert(error.reason._tag === "Unsupported", error.reason._tag)
        assert.strictEqual(error.reason.capability, "close")
        assert.strictEqual((yield* page.status)._tag, "Open")
      })).pipe(Effect.provide(layer((fake) => ({
        // The scope's release, which comes second, closes it
        closePage: (page, options) =>
          calls++ === 0
            ? Effect.fail(
              new Adapter.AdapterError({ reason: { _tag: "Unsupported", capability: "close", hint: "in the test" } })
            )
            : fake.closePage(page, options)
      }))))
    }))

  it.effect("reports a beforeunload accepted by the dismiss policy while closing", () =>
    Effect.gen(function*() {
      const obligation = "O-close-policy" as Adapter.ObligationId
      const prompt = "P-close-policy" as Dialogs.PromptId
      let closingPage: Parameters<Adapter.AdapterConnection["closePage"]>[0]
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const closed = yield* DialogClose.next(page.context)
        const automatic = yield* AutoResolution.next(page.context)
        yield* page.close({ runBeforeUnload: true })
        const close = yield* closed
        assert.strictEqual(close.dialog._tag, "BeforeUnload")
        assert.deepStrictEqual(close.outcome, { _tag: "Accepted", text: Option.none() })
        assert.deepStrictEqual(close.decidedBy, { _tag: "Policy", policy: (yield* automatic).policy })
      })).pipe(Effect.provide(layer((fake, sink) => ({
        closePage: (page, options) => {
          closingPage = page
          return options.runBeforeUnload
            ? sink({
              _tag: "ObligationOpened",
              obligation,
              subject: { _tag: "Prompt", prompt, page, kind: "beforeunload", message: "", defaultValue: "" }
            })
            : fake.closePage(page, options)
        },
        resolve: (decided, decision) =>
          decided === obligation
            ? Effect.gen(function*() {
              assert.strictEqual(decision._tag, "Accept")
              yield* sink({ _tag: "PromptClosed", prompt, outcome: { _tag: "Accepted", text: Option.none() } })
              yield* sink({ _tag: "ObligationEnded", obligation, reason: "resolved", evidence: "test: resolve" })
              yield* fake.closePage(closingPage, { runBeforeUnload: false })
            })
            : fake.resolve(decided, decision)
      }))))
    }))

  it.effect("fails with CloseCanceled once a handler stays, though the browser's reply waits on the prompt", () =>
    Effect.gen(function*() {
      const obligation = "O-test" as Adapter.ObligationId
      const prompt = "P-test" as Dialogs.PromptId
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        yield* Dialog.handle(page, Dialog.dismissAll)
        const closed = yield* DialogClose.next(page.context)
        const error = yield* page.close({ runBeforeUnload: true }).pipe(Effect.flip)
        assert(error._tag === "PageError", String(error))
        assert.strictEqual(error.reason._tag, "CloseCanceled")
        const close = yield* closed
        assert.strictEqual(close.dialog._tag, "BeforeUnload")
        assert.deepStrictEqual(close.outcome, { _tag: "Dismissed" })
        assert.deepStrictEqual(close.decidedBy, { _tag: "Handler" })
        assert.strictEqual((yield* page.status)._tag, "Open")
      })).pipe(Effect.provide(layer((fake, sink) => ({
        // Asked to run beforeunload, the page prompts, and the reply never comes, as a browser's whose reply waits on
        // the prompt doesn't once the prompt stays
        closePage: (page, options) =>
          options.runBeforeUnload
            ? sink({
              _tag: "ObligationOpened",
              obligation,
              subject: { _tag: "Prompt", prompt, page, kind: "beforeunload", message: "", defaultValue: "" }
            }).pipe(Effect.andThen(Effect.never))
            : fake.closePage(page, options),
        resolve: (decided, decision) =>
          decided === obligation
            ? Effect.andThen(
              sink({ _tag: "ObligationEnded", obligation, reason: "resolved", evidence: "test: resolve" }),
              sink({ _tag: "PromptClosed", prompt, outcome: { _tag: "Dismissed" } })
            )
            : fake.resolve(decided, decision)
      }))))
    }))

  it.effect("gives its reason to the page's close, which a wait the close interrupts fails with and quotes", () =>
    Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const next = yield* ConsoleMessage.next(page)
      const waiting = yield* next.pipe(Effect.flip, Effect.forkChild({ startImmediately: true }))
      yield* page.close({ reason: "The test is over" })
      const error = yield* Fiber.join(waiting)
      assert(Target.isTargetGone(error), String(error))
      assert.deepStrictEqual(error.reason, new Target.PageClosed({ by: "command", reason: "The test is over" }))
      assert.include(error.message, "The test is over")
    })).pipe(Effect.provide(layer(() => ({})))))
})

describe("a context's removal", () => {
  it.effect("stops waiting at its own budget as its scope closes, warning, and doesn't cut the removal short", () =>
    Effect.gen(function*() {
      const interrupted = yield* Deferred.make<void>()
      const warnings: Array<string> = []
      const logger = Logger.make((options) => {
        const message = (options.message as ReadonlyArray<string>).join(" ")
        if (options.logLevel === "Warn" && message.startsWith("Context ")) warnings.push(message)
      })
      yield* Effect.gen(function*() {
        // Its finalizer is added inside Browser.newContext, here under a deadline of a second, which isn't its budget
        const removal = yield* Effect.scoped(Browser.newContext().pipe(Deadline.within("1 second"))).pipe(
          Effect.map((context) => context.id),
          Effect.forkChild({ startImmediately: true })
        )
        yield* TestClock.adjust("2 seconds")
        assert.isUndefined(removal.pollUnsafe())
        assert.deepStrictEqual(warnings, [])
        yield* TestClock.adjust("28 seconds")
        const context = yield* Fiber.join(removal)
        assert.deepStrictEqual(warnings, [
          `Context ${context} is still being removed after 15s: the browser hasn't answered the command to remove ` +
          "it; its removal waits up to 30s for the context to end",
          `Context ${context} didn't end within 30s of its removal: the browser hasn't answered the command to ` +
          "remove it; its removal stopped waiting"
        ])
        assert.isFalse(yield* Deferred.isDone(interrupted))
      }).pipe(
        Effect.provide(layer(() => ({ removeUserContext: () => Effect.never.pipe(noting(interrupted)) }))),
        Effect.provideService(Logger.CurrentLoggers, new Set([logger]))
      )
    }))
})

describe("A context's download declaration", () => {
  it.effect("is released knowing its context is removed with its scope, after the removal is decided", () =>
    Effect.gen(function*() {
      const seen: Array<boolean | undefined> = []
      yield* Effect.scoped(Browser.newContext({ downloads: "deny" })).pipe(
        Effect.provide(layer((fake) => ({
          declare: Effect.fnUntraced(function*(scope, declaration) {
            const id = yield* fake.declare(scope, declaration)
            // Added after the library's own finalizer for this declaration, so it runs before it is released
            if (declaration._tag === "Downloads") {
              yield* Effect.addFinalizer(() => Effect.sync(() => seen.push(declaration.retiring?.())))
            }
            return id
          })
        })))
      )
      assert.deepStrictEqual(seen, [true])
    }))
})

describe("A page and the context created with it", () => {
  it.effect("are closed by one removal, the page ending before the context's end", () =>
    Effect.gen(function*() {
      const sent: Array<string> = []
      const page = yield* Effect.scoped(Browser.newPage()).pipe(
        Effect.provide(layer((fake) => ({
          closePage: (id, options) =>
            Effect.sync(() => void sent.push("closePage")).pipe(Effect.andThen(fake.closePage(id, options))),
          removeUserContext: (id) =>
            Effect.sync(() => void sent.push("removeUserContext")).pipe(Effect.andThen(fake.removeUserContext(id)))
        })))
      )
      assert.deepStrictEqual(sent, ["removeUserContext"])
      assert.strictEqual((yield* page.status)._tag, "Closed")
    }))

  it.effect("still close a page of a context that outlives its scope through the page's own close", () =>
    Effect.gen(function*() {
      const sent: Array<string> = []
      yield* Effect.scoped(Effect.gen(function*() {
        const context = yield* Browser.newContext()
        yield* Effect.scoped(context.newPage)
      })).pipe(
        Effect.provide(layer((fake) => ({
          closePage: (id, options) =>
            Effect.sync(() => void sent.push("closePage")).pipe(Effect.andThen(fake.closePage(id, options))),
          removeUserContext: (id) =>
            Effect.sync(() => void sent.push("removeUserContext")).pipe(Effect.andThen(fake.removeUserContext(id)))
        })))
      )
      // The page's scope is an inner one: it closes the page itself, then the context's scope removes the context
      assert.deepStrictEqual(sent, ["closePage", "removeUserContext"])
    }))
})

describe("A scope with several pages, closing", () => {
  /** Closes `scope`, and asserts that it is done `seconds` later and not before. */
  const closesAfter = Effect.fnUntraced(function*(scope: Scope.Closeable, seconds: number) {
    const closing = yield* Scope.close(scope, Exit.void).pipe(Effect.forkChild({ startImmediately: true }))
    yield* TestClock.adjust(`${seconds - 1} seconds`)
    assert.isUndefined(closing.pollUnsafe(), `done before ${seconds} s`)
    yield* TestClock.adjust("1 second")
    assert.isDefined(closing.pollUnsafe(), `not done after ${seconds} s`)
  })

  const unanswered = layer(() => ({ closePage: () => Effect.never }))

  it.effect("waits 60 s for three pages whose closes are never answered", () =>
    Effect.gen(function*() {
      const context = yield* (yield* Browser.Browser).newContext()
      const scope = yield* Scope.make()
      for (let index = 0; index < 3; index++) yield* context.newPage.pipe(Scope.provide(scope))
      yield* closesAfter(scope, 60)
    }).pipe(Effect.scoped, Effect.provide(unanswered)))

  it.effect("shares that wait with a popup of one of them", () =>
    Effect.gen(function*() {
      const context = yield* (yield* Browser.Browser).newContext()
      const scope = yield* Scope.make()
      // The first page plays the timeline, which opens the popup
      for (let index = 0; index < 2; index++) yield* context.newPage.pipe(Scope.provide(scope))
      yield* TestClock.adjust("1 second")
      assert.strictEqual((yield* context.pages).length, 3)
      yield* closesAfter(scope, 60)
    }).pipe(Effect.scoped, Effect.provide(layer(() => ({ closePage: () => Effect.never }), "-popup"))))

  it.effect("shares that wait among pages transferred to it", () =>
    Effect.gen(function*() {
      const context = yield* (yield* Browser.Browser).newContext()
      const scope = yield* Scope.make()
      for (let index = 0; index < 3; index++) {
        const page = yield* context.newPage
        yield* Handles.page(page).runtime.model.transfer(page.id, scope)
      }
      yield* closesAfter(scope, 60)
    }).pipe(Effect.scoped, Effect.provide(unanswered)))

  it.effect("runs a finalizer added between two pages once the later page ended, before the earlier's close", () => {
    const steps: Array<string> = []
    return Effect.gen(function*() {
      const context = yield* (yield* Browser.Browser).newContext()
      const scope = yield* Scope.make()
      const first = yield* context.newPage.pipe(Scope.provide(scope))
      let second: typeof first | undefined
      yield* Scope.addFinalizer(
        scope,
        Effect.suspend(() => second!.status).pipe(
          Effect.map((status) => void steps.push(`finalizer: later page ${status._tag}`))
        )
      )
      second = yield* context.newPage.pipe(Scope.provide(scope))
      yield* Scope.close(scope, Exit.void)
      assert.deepStrictEqual(steps, [`close ${second.id}`, "finalizer: later page Closed", `close ${first.id}`])
    }).pipe(
      Effect.scoped,
      Effect.provide(layer((fake) => ({
        closePage: (page, options) =>
          Effect.suspend(() => {
            steps.push(`close ${page}`)
            return fake.closePage(page, options)
          })
      })))
    )
  })
})
