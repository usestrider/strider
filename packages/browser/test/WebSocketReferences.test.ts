import { assert, it } from "@effect/vitest"
import { Browser, Deadline, type Dialog, type Page, Target, type UserContext } from "@usestrider/browser"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Scope from "effect/Scope"
import * as TestClock from "effect/testing/TestClock"
import * as vm from "node:vm"
import type * as Adapter from "../src/internal/adapter.ts"
import * as Shim from "../src/internal/webSocketShim.ts"
import { harness } from "./utils/WebSocketHostHarness.ts"

it.effect("waits for capture, shares the reference, and releases it after the final removal", () => {
  const calls: Array<Adapter.EvaluationCall> = []
  const released: Array<Adapter.HandleId> = []
  const realm = Target.RealmId.make("R-captured")
  const handle = "holder" as Adapter.HandleId
  const duplicate = "duplicate" as Adapter.HandleId
  return harness((getBridge) =>
    Effect.gen(function*() {
      const context = yield* Browser.newContext()
      const handled = yield* Deferred.make<void>()
      const first = yield* context.routeWebSocket(
        "**",
        (socket) => Deferred.succeed(handled, undefined).pipe(Effect.andThen(socket.fail)),
        { implementation: "script" }
      )
      const bridge = getBridge()
      bridge.receive(
        realm,
        Effect.succeed(
          JSON.stringify({ token: bridge.token, type: "create", id: "1", url: "ws://example.com/", protocols: [] })
        ),
        { _tag: "Worker", realm },
        { isAlive: () => true }
      )
      yield* Effect.yieldNow
      assert.isFalse(Deferred.isDoneUnsafe(handled), "intake must wait for the installation reference")
      assert.isEmpty(calls)
      yield* bridge.captured(realm, handle)
      yield* Deferred.await(handled)
      const second = yield* context.routeWebSocket("**", (socket) => socket.fail, { implementation: "script" })
      yield* getBridge().captured(realm, duplicate)
      assert.deepStrictEqual(released, [duplicate])
      yield* first.remove
      assert.deepStrictEqual(released, [duplicate], "another registration still owns the shared holder")
      yield* second.remove
      assert.deepStrictEqual(released, [duplicate, handle])
      assert.isAbove(calls.length, 0)
      for (const call of calls) {
        assert.deepStrictEqual(call.arguments, [{ _tag: "Handle", handle }])
        assert.notInclude(call.functionDeclaration, "globalThis")
      }
      yield* getBridge().captured(realm, "late" as Adapter.HandleId)
      assert.deepStrictEqual(released, [duplicate, handle, "late"], "late captures after removal are released")
    }), (_realm, call) =>
    Effect.sync(() => {
      calls.push(call)
      return { _tag: "Value", value: { type: "undefined" } } as const
    }), {
    capture: false,
    releaseHandles: (handles) =>
      Effect.sync(() => {
        released.push(...handles)
      })
  })
})

it.effect("releases destroyed realms independently and captures the replacement realm", () => {
  const released: Array<Adapter.HandleId> = []
  const oldReleased = Deferred.makeUnsafe<void>()
  const old = Target.RealmId.make("R-before-navigation")
  const next = Target.RealmId.make("R-after-navigation")
  return harness(
    (getBridge) =>
      Effect.gen(function*() {
        const context = yield* Browser.newContext()
        const registration = yield* context.routeWebSocket("**", (socket) => socket.fail, { implementation: "script" })
        const bridge = getBridge()
        yield* bridge.captured(old, "old" as Adapter.HandleId)
        bridge.ended(old)
        bridge.ended(old)
        yield* Deferred.await(oldReleased)
        yield* bridge.captured(old, "stale" as Adapter.HandleId, () => false)
        yield* bridge.captured(next, "next" as Adapter.HandleId)
        assert.deepStrictEqual(released, ["old", "stale"])
        yield* registration.remove
        assert.deepStrictEqual(released, ["old", "stale", "next"])
      }),
    undefined,
    {
      capture: false,
      releaseHandles: (handles) =>
        Effect.sync(() => {
          released.push(...handles)
          if (handles.includes("old" as Adapter.HandleId)) Deferred.doneUnsafe(oldReleased, Effect.void)
        })
    }
  )
})

for (const kind of ["route", "observation"] as const) {
  it.effect(`does not install a WebSocket ${kind} in a loaded document after its scope has closed`, () => {
    const calls: Array<Adapter.EvaluationCall> = []
    return harness(() =>
      Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const scope = yield* Scope.make()
        yield* Scope.close(scope, Exit.void)
        const register: Effect.Effect<{ readonly remove: Effect.Effect<void> }, unknown, Scope.Scope> = kind === "route"
          ? page.routeWebSocket("**", (socket) => socket.fail, { implementation: "script" })
          : page.observeWebSockets({ implementation: "script" })
        const result = yield* register.pipe(Scope.provide(scope), Effect.exit)
        if (Exit.isSuccess(result)) yield* result.value.remove
        assert.isEmpty(calls, "the registration installed its shim after cleanup")
      }), (_realm, call) =>
      Effect.sync(() => {
        calls.push(call)
        return { _tag: "Value", value: { type: "object", handle: "shim" as Adapter.HandleId } } as const
      }), { realm: () => Effect.succeed(Target.RealmId.make("loaded")) })
  })
}

type Kind = "route" | "observation"

const observeOrRoute = (
  target: Page.Page | UserContext.UserContext,
  kind: Kind
): Effect.Effect<{ readonly remove: Effect.Effect<void> }, unknown, Scope.Scope> =>
  kind === "route"
    ? target.routeWebSocket("**", (socket) => socket.fail, { implementation: "script" })
    : target.observeWebSockets({ implementation: "script" })

/** Whether an evaluation takes a registration's script out, rather than installing it. */
const removes = (call: Adapter.EvaluationCall) =>
  call.functionDeclaration.includes("\"remove\"") && !call.functionDeclaration.includes("old ??")

const shim = { _tag: "Value", value: { type: "object", handle: "shim" as Adapter.HandleId } } as const

/** Lets what was started run until it waits. */
const settle = TestClock.adjust("1 millis")

/**
 * An adapter's evaluations, logged, whose installation in the `held`th document stays unanswered until `answer`. Each
 * document is named by the order it was first evaluated in.
 */
const unanswered = (held: number) => {
  const log: Array<string> = []
  const realms: Array<Target.RealmId> = []
  const sent = Deferred.makeUnsafe<void>()
  const answer = Deferred.makeUnsafe<void>()
  const evaluate: Adapter.AdapterConnection["evaluate"] = Effect.fnUntraced(function*(realm, call) {
    if (!realms.includes(realm)) realms.push(realm)
    const document = realms.indexOf(realm) + 1
    log.push(`${removes(call) ? "remove" : "install"} ${document}`)
    if (!removes(call) && document === held) {
      yield* Deferred.succeed(sent, undefined)
      yield* Deferred.await(answer)
    }
    return shim
  })
  return {
    log,
    sent,
    answer: Deferred.succeed(answer, undefined),
    evaluate,
    realm: ((document) => Effect.succeed(Target.RealmId.make(`realm-${document}`))) satisfies Adapter.AdapterConnection[
      "realm"
    ]
  }
}

for (const kind of ["route", "observation"] as const) {
  for (const how of ["its scope closes", "its caller is interrupted"] as const) {
    it.effect(`takes a WebSocket ${kind} out of a document it is installing in as ${how}`, () => {
      const adapter = unanswered(1)
      return harness(
        () =>
          Effect.gen(function*() {
            const page = yield* Browser.newPage()
            const scope = yield* Scope.make()
            const fiber = yield* observeOrRoute(page, kind).pipe(Scope.provide(scope), Effect.forkChild)
            yield* Deferred.await(adapter.sent)
            const ending = yield* (how === "its scope closes"
              ? Scope.close(scope, Exit.void)
              : Fiber.interrupt(fiber)).pipe(Effect.forkChild)
            yield* settle
            yield* adapter.answer
            yield* Fiber.await(ending)
            yield* Fiber.await(fiber)
            assert.deepStrictEqual(adapter.log, ["install 1", "remove 1"])
          }),
        adapter.evaluate,
        { realm: adapter.realm }
      )
    })
  }

  it.effect(`installs a WebSocket ${kind} in no further document once its scope closes`, () => {
    const adapter = unanswered(2)
    return harness(
      () =>
        Effect.gen(function*() {
          const context = yield* Browser.newContext()
          yield* context.newPage
          yield* context.newPage
          yield* context.newPage
          const scope = yield* Scope.make()
          const fiber = yield* observeOrRoute(context, kind).pipe(Scope.provide(scope), Effect.forkChild)
          yield* Deferred.await(adapter.sent)
          const ending = yield* Scope.close(scope, Exit.void).pipe(Effect.forkChild)
          yield* settle
          yield* adapter.answer
          yield* Fiber.await(ending)
          yield* Fiber.await(fiber)
          assert.deepStrictEqual(adapter.log, ["install 1", "install 2", "remove 1", "remove 2"])
        }),
      adapter.evaluate,
      { realm: adapter.realm }
    )
  })

  it.effect(`waits for a WebSocket ${kind}'s declaration before taking it out of new documents`, () => {
    const adapter = unanswered(0)
    const sent = Deferred.makeUnsafe<Adapter.HostBridge>()
    const answer = Deferred.makeUnsafe<void>()
    return harness(
      () =>
        Effect.gen(function*() {
          const page = yield* Browser.newPage()
          const scope = yield* Scope.make()
          const fiber = yield* observeOrRoute(page, kind).pipe(Scope.provide(scope), Effect.forkChild)
          const bridge = yield* Deferred.await(sent)
          const ending = yield* Scope.close(scope, Exit.void).pipe(Effect.forkChild)
          yield* settle
          // A document opened meanwhile has run the init script
          yield* bridge.captured(Target.RealmId.make("opened"), "shim" as Adapter.HandleId)
          yield* Deferred.succeed(answer, undefined)
          yield* Fiber.await(ending)
          yield* Fiber.await(fiber)
          assert.deepStrictEqual(adapter.log, ["remove 1"])
        }),
      adapter.evaluate,
      {
        realm: adapter.realm,
        onDeclare: (declaration) =>
          declaration._tag === "InitScript" && declaration.hostBridge !== undefined
            ? Deferred.succeed(sent, declaration.hostBridge).pipe(Effect.andThen(Deferred.await(answer)))
            : Effect.void
      }
    )
  })

  it.effect(`takes a WebSocket ${kind} out of a document that answers after its removal stopped waiting`, () => {
    const adapter = unanswered(1)
    return harness(
      () =>
        Effect.gen(function*() {
          const page = yield* Browser.newPage()
          const scope = yield* Scope.make()
          const fiber = yield* observeOrRoute(page, kind).pipe(Scope.provide(scope), Effect.forkChild)
          yield* Deferred.await(adapter.sent)
          const ending = yield* Scope.close(scope, Exit.void).pipe(Effect.forkChild)
          yield* settle
          yield* TestClock.adjust("31 seconds")
          yield* Fiber.await(ending)
          yield* Fiber.await(fiber)
          assert.deepStrictEqual(adapter.log, ["install 1"])
          yield* adapter.answer
          yield* settle
          assert.deepStrictEqual(adapter.log, ["install 1", "remove 1", "release"])
        }),
      adapter.evaluate,
      {
        realm: adapter.realm,
        releaseHandles: () =>
          Effect.sync(() => {
            adapter.log.push("release")
          }),
        // The page that didn't answer isn't asked for what the browser has sent
        settled: () =>
          Effect.sync(() => {
            adapter.log.push("round trip")
          })
      }
    )
  })

  it.effect(`doesn't wait to remove a WebSocket ${kind} for a document with a dialog open`, () => {
    const adapter = unanswered(1)
    return harness(
      (_bridge, emit) =>
        Effect.gen(function*() {
          const page = yield* Browser.newPage()
          const scope = yield* Scope.make()
          const fiber = yield* observeOrRoute(page, kind).pipe(Scope.provide(scope), Effect.forkChild)
          yield* Deferred.await(adapter.sent)
          // Installing opened it, so the document answers only once it is closed
          yield* emit({
            _tag: "ObligationOpened",
            obligation: "installing" as Adapter.ObligationId,
            subject: {
              _tag: "Prompt",
              prompt: "installing" as Dialog.PromptId,
              page: page.id,
              kind: "alert",
              message: "",
              defaultValue: ""
            }
          })
          yield* settle
          const ending = yield* Scope.close(scope, Exit.void).pipe(Effect.forkChild)
          yield* settle
          assert.isDefined(ending.pollUnsafe(), "the removal waited for the document")
          yield* adapter.answer
          yield* Fiber.await(fiber)
          yield* settle
          assert.deepStrictEqual(adapter.log, ["install 1", "remove 1"])
        }),
      adapter.evaluate,
      { realm: adapter.realm }
    )
  })

  it.effect(`installs a WebSocket ${kind} in another page while an abandoned installation is unanswered`, () => {
    const adapter = unanswered(1)
    return harness(
      () =>
        Effect.gen(function*() {
          const context = yield* Browser.newContext()
          const first = yield* context.newPage
          const second = yield* context.newPage
          const fiber = yield* observeOrRoute(first, kind).pipe(Effect.forkChild)
          yield* Deferred.await(adapter.sent)
          yield* Fiber.interrupt(fiber).pipe(Effect.forkChild)
          yield* settle
          yield* observeOrRoute(second, kind)
          assert.include(adapter.log, "install 2")
          yield* adapter.answer
        }),
      adapter.evaluate,
      { realm: adapter.realm }
    )
  })
}

/** Runs the scripts as sent, holding the first evaluation's reply after the page has run it. */
const loadedDocument = () => {
  const sent = Deferred.makeUnsafe<void>()
  const answer = Deferred.makeUnsafe<void>()
  class Native extends EventTarget {
    send() {}
  }
  const context = vm.createContext({ WebSocket: Native, EventTarget, queueMicrotask, Blob })
  const handles = new Map<Adapter.HandleId, unknown>()
  const evaluate: Adapter.AdapterConnection["evaluate"] = Effect.fnUntraced(function*(_realm, call) {
    const run = vm.runInContext(`(${call.functionDeclaration})`, context)
    const result = run(...call.arguments.map((arg) => arg._tag === "Handle" ? handles.get(arg.handle) : undefined))
    if (call.awaitPromise) {
      yield* Effect.promise(() => Promise.resolve(result))
      return { _tag: "Value", value: { type: "undefined" } } as const
    }
    const handle = String(handles.size) as Adapter.HandleId
    handles.set(handle, result)
    // The constructor has changed in the page, but the host has yet to receive its reference.
    if (!Deferred.isDoneUnsafe(sent)) {
      yield* Deferred.succeed(sent, undefined)
      yield* Deferred.await(answer)
    }
    return { _tag: "Value", value: { type: "object", handle } } as const
  })
  return { context, Native, handles, evaluate, sent, answer }
}

it.effect("restores the native constructor when an observation starts before a route's handle arrives", () => {
  const { context, Native, evaluate, sent, answer } = loadedDocument()
  return harness(
    () =>
      Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const route = yield* observeOrRoute(page, "route").pipe(Effect.forkChild)
        yield* Deferred.await(sent)
        const observation = yield* observeOrRoute(page, "observation").pipe(Effect.forkChild)
        yield* settle
        yield* Deferred.succeed(answer, undefined)
        const first = yield* Fiber.join(route)
        const second = yield* Fiber.join(observation)
        yield* first.remove
        yield* second.remove
        assert.strictEqual(context.WebSocket, Native)
      }),
    evaluate,
    { realm: () => Effect.succeed(Target.RealmId.make("loaded")) }
  )
})

for (const kind of ["route", "observation"] as const) {
  it.effect(`removes a WebSocket ${kind} from a document that also ran its init script`, () => {
    const { context, Native, handles, evaluate, answer } = loadedDocument()
    const realm = Target.RealmId.make("loaded")
    return harness(
      () =>
        Effect.gen(function*() {
          const page = yield* Browser.newPage()
          const scope = yield* Scope.make()
          const registration = yield* observeOrRoute(page, kind).pipe(Scope.provide(scope), Effect.forkChild)
          yield* settle
          const closing = yield* Scope.close(scope, Exit.void).pipe(Effect.forkChild)
          yield* settle
          yield* Deferred.succeed(answer, undefined)
          yield* Fiber.join(closing)
          yield* Fiber.join(registration)
          assert.strictEqual(context.WebSocket, Native)
        }),
      evaluate,
      {
        realm: () => Effect.succeed(realm),
        onDeclare: Effect.fnUntraced(function*(declaration) {
          if (declaration._tag !== "InitScript" || declaration.hostBridge === undefined) return
          const handle = "preload" as Adapter.HandleId
          context.console = { debug: (_message: string, holder: unknown) => handles.set(handle, holder) }
          vm.runInContext(`{ let ${Shim.holder}; ${declaration.source} }`, context)
          assert.isTrue(handles.has(handle))
          yield* declaration.hostBridge.captured(realm, handle)
        })
      }
    )
  })
}

const orders = ["the first removed first", "the second removed first"] as const
for (const [first, second] of [["observation", "observation"], ["observation", "route"]] as const) {
  for (const order of orders) {
    it.effect(`shares one shim between an ${first} and a later ${second}, ${order}`, () => {
      const { context, Native, evaluate, answer } = loadedDocument()
      return harness(
        () =>
          Effect.gen(function*() {
            yield* Deferred.succeed(answer, undefined)
            const page = yield* Browser.newPage()
            const registrations = [yield* observeOrRoute(page, first), yield* observeOrRoute(page, second)]
            if (order === "the second removed first") registrations.reverse()
            for (const registration of registrations) yield* registration.remove
            assert.strictEqual(context.WebSocket, Native)
          }),
        evaluate,
        { realm: () => Effect.succeed(Target.RealmId.make("loaded")) }
      )
    })
  }
}

for (const kind of ["route", "observation"] as const) {
  it.effect(`gives up a WebSocket ${kind} at its deadline while another's installation is unanswered`, () => {
    const adapter = unanswered(1)
    return harness(
      () =>
        Effect.gen(function*() {
          const page = yield* Browser.newPage()
          const first = yield* observeOrRoute(page, "route").pipe(Effect.forkChild)
          yield* Deferred.await(adapter.sent)
          yield* Fiber.interrupt(first).pipe(Effect.forkChild)
          yield* settle
          const second = yield* observeOrRoute(page, kind).pipe(
            Deadline.within("1 second"),
            Effect.flip,
            Effect.forkChild
          )
          yield* settle
          assert.isUndefined(second.pollUnsafe())
          yield* TestClock.adjust("1 second")
          assert.isTrue(Deadline.isTimeout(yield* Fiber.join(second)))
          yield* adapter.answer
          yield* settle
          assert.deepStrictEqual(adapter.log, ["install 1", "remove 1"])
        }),
      adapter.evaluate,
      { realm: adapter.realm }
    )
  })
}
