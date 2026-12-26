import * as NodeServices from "@effect/platform-node/NodeServices"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { assert, it } from "@effect/vitest"
import { Browser } from "@usestrider/browser"
import { Chromium } from "@usestrider/browser/chromium"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Scope from "effect/Scope"
import * as TestClock from "effect/testing/TestClock"
import { chromiumStartable } from "./connectionState.ts"

it.live(
  "keeps a real browser's abandoned page wait on live time when built inside Browser.layerTest",
  () =>
    Effect.gen(function*() {
      const startable = chromiumStartable((endpoint) => Chromium.layerConnect(endpoint))
      const started = yield* startable.start
      const backend = startable.attach(started.endpoint).pipe(Layer.provide(NodeSocket.layerWebSocketConstructor))
      const clock = yield* TestClock.make()
      const fake = yield* Layer.build(Browser.layerTest("")).pipe(Effect.provideService(Clock.Clock, clock))
      const services = yield* Layer.build(backend).pipe(Effect.provideContext(fake))
      const browser = Context.get(services, Browser.Browser)
      const context = yield* browser.defaultContext.control
      const processId = Number(started.process.pid)
      yield* Effect.acquireRelease(
        Effect.sync(() => process.kill(processId, "SIGSTOP")),
        () => Effect.sync(() => process.kill(processId, "SIGCONT"))
      )
      const scope = yield* Scope.make()
      const creating = yield* context.newPage.pipe(Scope.provide(scope), Effect.forkScoped({ startImmediately: true }))
      yield* Fiber.interrupt(creating)
      const closing = yield* Scope.close(scope, Exit.void).pipe(Effect.forkScoped({ startImmediately: true }))
      const before = closing.pollUnsafe()
      yield* clock.adjust("31 seconds")
      const early = closing.pollUnsafe()
      process.kill(processId, "SIGCONT")
      yield* Fiber.join(closing)
      assert.isUndefined(before, "the scope must be waiting before advancing TestClock")
      assert.isUndefined(early, "advancing TestClock ended a real browser's wait")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  60000
)
