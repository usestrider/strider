/** The restore step of WebSocket routes and observations, against a page whose restores the test announces. */
import { assert, it } from "@effect/vitest"
import { Browser, type Page, Target } from "@usestrider/browser"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import type * as Scope from "effect/Scope"
import * as TestClock from "effect/testing/TestClock"
import * as Adapter from "../src/internal/adapter.ts"
import { harness } from "./utils/WebSocketHostHarness.ts"

const settle = TestClock.adjust("1 millis")

/**
 * A page whose one document gets a new realm at each restore. The first installation in `held` stays unanswered until
 * `answer`, which can say the realm has gone meanwhile.
 */
const restoring = (held: string) => {
  const state = { realm: Target.RealmId.make("loaded"), document: undefined as Target.DocumentId | undefined }
  const log: Array<string> = []
  const sent = Deferred.makeUnsafe<void>()
  const answer = Deferred.makeUnsafe<"there" | "gone">()
  const second = Deferred.makeUnsafe<void>()
  const evaluate: Adapter.AdapterConnection["evaluate"] = Effect.fnUntraced(function*(realm, call) {
    const source = call.functionDeclaration
    const what = source.includes(".retain(") ? "sweep" : source.includes("\"remove\"") &&
        !source.includes("old ??")
      ? "remove"
      : "install"
    if (what === "install" && realm === "second") yield* Deferred.await(second)
    log.push(`${what} ${realm}`)
    if (what === "install" && realm === held && !Deferred.isDoneUnsafe(sent)) {
      yield* Deferred.succeed(sent, undefined)
      if ((yield* Deferred.await(answer)) === "gone") {
        return yield* new Adapter.AdapterError({
          reason: { _tag: "Gone", target: { _tag: "Realm", id: realm }, reason: new Target.RealmDestroyed({}) }
        })
      }
    }
    return { _tag: "Value", value: { type: "object", handle: "shim" as Adapter.HandleId } }
  })
  const realm: Adapter.AdapterConnection["realm"] = (document) =>
    Effect.sync(() => {
      state.document = document
      return state.realm
    })
  const restore = Effect.fnUntraced(function*(emit: Adapter.Sink, into: string) {
    state.realm = Target.RealmId.make(into)
    yield* emit({
      _tag: "NavigationEnded",
      navigation: into as never,
      outcome: { _tag: "Restored", document: state.document! },
      evidence: "test"
    })
    yield* settle
  })
  return { log, second, sent, answer, evaluate, realm, restore }
}

const register = (
  page: Page.Page,
  kind: "route" | "observation"
): Effect.Effect<{ readonly remove: Effect.Effect<void> }, unknown, Scope.Scope> =>
  kind === "route"
    ? page.routeWebSocket("**", (socket) => socket.fail, { implementation: "script" })
    : page.observeWebSockets({ implementation: "script" })

for (const kind of ["route", "observation"] as const) {
  it.effect(`removing a WebSocket ${kind} waits for both installations already in progress`, () => {
    const page = restoring("first")
    return harness(
      (_, emit) =>
        Effect.gen(function*() {
          const registration = yield* register(yield* Browser.newPage(), kind)
          yield* page.restore(emit, "first")
          yield* Deferred.await(page.sent)
          yield* page.restore(emit, "second")
          const removing = yield* registration.remove.pipe(Effect.forkChild)
          yield* settle
          yield* Deferred.succeed(page.second, undefined)
          yield* settle
          assert.include(page.log, "install second")
          assert.isUndefined(removing.pollUnsafe())
          yield* Deferred.succeed(page.answer, "there")
          yield* Fiber.join(removing)
          assert.include(page.log, "remove first")
          assert.include(page.log, "remove second")
        }),
      page.evaluate,
      { realm: page.realm }
    )
  })

  it.effect(`a WebSocket ${kind} removed while a restored page installs it is taken out of that document`, () => {
    const page = restoring("restored")
    return harness(
      (_, emit) =>
        Effect.gen(function*() {
          const registration = yield* register(yield* Browser.newPage(), kind)
          yield* page.restore(emit, "restored")
          yield* Deferred.await(page.sent)
          const removing = yield* registration.remove.pipe(Effect.forkChild)
          yield* settle
          assert.isUndefined(removing.pollUnsafe())
          yield* Deferred.succeed(page.answer, "there")
          yield* Fiber.join(removing)
          yield* settle
          const restored = page.log.filter((each) => each.endsWith(" restored"))
          assert.strictEqual(restored[0], "install restored")
          assert.include(restored, "remove restored")
        }),
      page.evaluate,
      { realm: page.realm }
    )
  })

  it.effect(`a WebSocket ${kind} is installed again where its restored page left while it was being installed`, () => {
    const page = restoring("restored")
    return harness(
      (_, emit) =>
        Effect.gen(function*() {
          yield* register(yield* Browser.newPage(), kind)
          yield* page.restore(emit, "restored")
          yield* Deferred.await(page.sent)
          yield* Deferred.succeed(page.answer, "gone")
          yield* settle
          yield* page.restore(emit, "again")
          assert.deepStrictEqual(page.log.filter((each) => each.endsWith(" again")), ["install again", "sweep again"])
        }),
      page.evaluate,
      { realm: page.realm }
    )
  })
}

it.effect("a restored observation acknowledges lifecycle reports even for sockets from the old realm", () => {
  const page = restoring("unused")
  const acknowledgements: Array<string> = []
  return harness(
    (getBridge, emit) =>
      Effect.gen(function*() {
        const target = yield* Browser.newPage()
        yield* register(target, "observation")
        yield* page.restore(emit, "restored")
        const realm = Target.RealmId.make("restored")
        const bridge = getBridge()
        for (let i = 0; i < 64; i++) {
          const payload = JSON.stringify({ token: bridge.token, type: "socketClosed", id: String(i) })
          assert.isTrue(
            bridge.receive(
              realm,
              Effect.succeed(payload),
              { _tag: "Frame", page: target.id, frame: target.id },
              { isAlive: () => true }
            )
          )
        }
        yield* settle
        assert.lengthOf(acknowledgements, 1)
        assert.include(acknowledgements[0]!, "\"count\":64")
      }),
    (realm, call) => {
      if (call.functionDeclaration.includes("\"type\":\"observedLifecycle\"")) {
        acknowledgements.push(call.functionDeclaration)
      }
      return page.evaluate(realm, call)
    },
    { realm: page.realm, capture: false }
  )
})
