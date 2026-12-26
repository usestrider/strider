/**
 * A `newPage` interrupted or timed out while the browser is making the page ends at once, and its tab doesn't
 * stay open, whether the browser was launched or one the client attached to, which outlives the client.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { assert, describe, it, layer } from "@effect/vitest"
import { Browser, Deadline, type UserContext } from "@usestrider/browser"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import type * as Scope from "effect/Scope"
import type { Startable } from "./connectionState.ts"

const timeout = 60_000

/** How long after it starts each `newPage` is interrupted, in milliseconds. */
const delays = [0, 5, 20]

/** Runs `newPage` in `context`, interrupts it after `delay`, closes its scope, and says how long it took to end. */
const interrupted = (context: UserContext.UserContext, delay: number) =>
  Effect.scoped(Effect.gen(function*() {
    const fiber = yield* context.newPage.pipe(Effect.forkScoped)
    yield* Effect.sleep(delay)
    const started = performance.now()
    yield* Fiber.interrupt(fiber)
    return performance.now() - started
  }))

export const interruptedNewPage = (name: string, backend: Layer.Layer<Browser.Browser, unknown>) =>
  describe(`${name} interrupted newPage`, () => {
    layer(backend, { excludeTestServices: true, timeout })((it) => {
      it.effect("ends at once and leaves no page open", () =>
        Effect.gen(function*() {
          const browser = yield* Browser.Browser
          const context = yield* browser.newContext()
          for (const delay of delays) {
            const elapsed = yield* interrupted(context, delay)
            assert.isTrue(elapsed < 1000, `interrupted after ${delay} ms, ended ${Math.round(elapsed)} ms later`)
          }
          yield* context.pages.waitFor((pages) => pages.length === 0)
        }).pipe(Effect.scoped), timeout)
    })
  })

export const attachedInterruptedNewPage = (name: string, startable: Startable) => {
  const connect = (endpoint: string) =>
    Layer.build(startable.attach(endpoint).pipe(Layer.provide(NodeSocket.layerWebSocketConstructor))).pipe(
      Effect.map((context) => Context.get(context, Browser.Browser))
    )

  describe(`${name} interrupted newPage, attached`, () => {
    const check = Effect.fnUntraced(
      function*(
        attempts: ReadonlyArray<number>,
        attempt: (context: UserContext.UserContext, delay: number) => Effect.Effect<void, unknown, Scope.Scope>
      ) {
        const { endpoint } = yield* startable.start
        // One client at a time, since Firefox allows one session: each listing is a connection of its own
        const tabs = Effect.scoped(Effect.gen(function*() {
          const observer = yield* connect(endpoint)
          return (yield* observer.defaultContext.pages).length
        }))
        const before = yield* tabs
        for (const delay of attempts) {
          yield* Effect.scoped(Effect.gen(function*() {
            const client = yield* connect(endpoint)
            yield* attempt(yield* client.defaultContext.control, delay)
          }))
        }
        // A tab left open stays, so this only has to outlast a close still on its way
        yield* Effect.sleep("500 millis")
        assert.strictEqual((yield* tabs) - before, 0, "tabs left open")
      },
      Effect.scoped,
      Effect.provide(NodeServices.layer)
    )

    it.live(
      "leaves no tab in the browser once the client has left",
      () =>
        check(delays, (context, delay) =>
          Effect.gen(function*() {
            const elapsed = yield* interrupted(context, delay)
            assert.isTrue(elapsed < 1000, `interrupted after ${delay} ms, ended ${Math.round(elapsed)} ms later`)
          })),
      timeout
    )

    it.live(
      "leaves no tab when the client disconnects immediately after a timeout",
      () =>
        check([5], (context, delay) =>
          // Too short for a tab on most machines, but nothing says so: whether `newPage` timed out or made its page,
          // no tab may be left. The scripted cases (`InterruptedCreation.test.ts`) prove what a timeout does
          context.newPage.pipe(
            Deadline.within(delay),
            Effect.catchIf(Deadline.isTimeout, () => Effect.void),
            Effect.asVoid
          )),
      timeout
    )
  })
}
