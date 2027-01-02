/** Removing a registration from, and around, the handlers it runs. */
import { assert, it } from "@effect/vitest"
import { Binding, Browser, Dialog, FileChooser, NetworkRequest, type Page, Route, Target } from "@usestrider/browser"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Headers from "effect/http/Headers"
import * as Logger from "effect/Logger"
import * as Option from "effect/Option"
import * as Scheduler from "effect/Scheduler"
import * as Schema from "effect/Schema"
import * as Scope from "effect/Scope"
import * as TestClock from "effect/testing/TestClock"
import * as Adapter from "../src/internal/adapter.ts"
import * as BrowserImpl from "../src/internal/browser.ts"
import * as Fake from "../src/internal/fake.ts"
import * as Handles from "../src/internal/handles.ts"
import { harness } from "./utils/WebSocketHostHarness.ts"

const realm = Target.RealmId.make("realm")

/** What the page's side sends through a route's bridge. */
const fromRoute = (bridge: Adapter.HostBridge, envelope: Record<string, unknown>) =>
  assert.isTrue(bridge.receive(
    realm,
    Effect.succeed(JSON.stringify({ token: bridge.token, id: "1", ...envelope })),
    { _tag: "Worker", realm },
    { isAlive: () => true }
  ))

const connect = (bridge: Adapter.HostBridge) =>
  fromRoute(bridge, { type: "create", url: "ws://example.com/", protocols: [] })

const call = (bridge: Adapter.HostBridge) => {
  const page = Target.NavigableId.make("page")
  assert.isTrue(bridge.receive(
    realm,
    Effect.succeed(JSON.stringify(["document", 1, { type: "array", value: [] }])),
    { _tag: "Frame", page, frame: page },
    { isAlive: () => true }
  ))
}

/** A page that runs what the route's host side asks of it. */
const answers = () => Effect.succeed({ _tag: "Value" as const, value: { type: "undefined" as const } })

const schemas = { arguments: Schema.Tuple([]), result: Schema.Int }

/** A finalizer that records when it starts, and ends once `release` is completed. */
const held = Effect.gen(function*() {
  const started = yield* Deferred.make<void>()
  const release = yield* Deferred.make<void>()
  let ended = false
  return {
    started,
    release,
    ended: () => ended,
    finalizer: Deferred.succeed(started, undefined).pipe(
      Effect.andThen(Deferred.await(release)),
      Effect.andThen(Effect.sync(() => void (ended = true)))
    )
  }
})

/** Lets every fiber that can run do so. */
const settle = Effect.gen(function*() {
  for (let i = 0; i < 100; i++) yield* Effect.yieldNow
})

it.effect("returns to a caller outside a route's handlers only once their finalizers have ended", () =>
  harness((getBridge) =>
    Effect.gen(function*() {
      const context = yield* Browser.newContext()
      const running = yield* Deferred.make<void>()
      const finalizer = yield* held
      const route = yield* context.routeWebSocket("**", (socket) =>
        socket.open({}).pipe(
          Effect.tap(() => Deferred.succeed(running, undefined)),
          Effect.tap(() => Effect.never),
          Effect.ensuring(finalizer.finalizer)
        ), { implementation: "script" })
      connect(getBridge())
      yield* Deferred.await(running)
      const removal = yield* Effect.forkChild(route.remove)
      yield* Deferred.await(finalizer.started)
      yield* settle
      assert.isUndefined(removal.pollUnsafe())
      yield* Deferred.succeed(finalizer.release, undefined)
      yield* Fiber.join(removal)
      assert.isTrue(finalizer.ended())
    }), answers))

it.effect("closes a route's scope from outside only once its handlers' finalizers have ended", () =>
  harness((getBridge) =>
    Effect.gen(function*() {
      const context = yield* Browser.newContext()
      const running = yield* Deferred.make<void>()
      const finalizer = yield* held
      const scope = yield* Scope.make()
      yield* context.routeWebSocket("**", (socket) =>
        socket.open({}).pipe(
          Effect.tap(() => Deferred.succeed(running, undefined)),
          Effect.tap(() => Effect.never),
          Effect.ensuring(finalizer.finalizer)
        ), { implementation: "script" }).pipe(Scope.provide(scope))
      connect(getBridge())
      yield* Deferred.await(running)
      const removal = yield* Effect.forkChild(Scope.close(scope, Exit.void))
      yield* Deferred.await(finalizer.started)
      yield* settle
      assert.isUndefined(removal.pollUnsafe())
      yield* Deferred.succeed(finalizer.release, undefined)
      yield* Fiber.join(removal)
      assert.isTrue(finalizer.ended())
    }), answers))

it.effect("returns to a caller outside a binding's handlers only once their finalizers have ended", () =>
  harness(
    (getBridge) =>
      Effect.gen(function*() {
        const context = yield* Browser.newContext()
        const running = yield* Deferred.make<void>()
        const finalizer = yield* held
        const binding = yield* context.exposeBinding("answer", schemas, () =>
          Deferred.succeed(running, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.ensuring(finalizer.finalizer)
          ))
        call(getBridge())
        yield* Deferred.await(running)
        const removal = yield* Effect.forkChild(binding.remove)
        yield* Deferred.await(finalizer.started)
        yield* settle
        assert.isUndefined(removal.pollUnsafe())
        yield* Deferred.succeed(finalizer.release, undefined)
        yield* Fiber.join(removal)
        assert.isTrue(finalizer.ended())
      }),
    undefined,
    { capture: false }
  ))

it.effect("finishes two route removals each called by the other route's handler", () =>
  harness((getBridge) =>
    Effect.gen(function*() {
      const context = yield* Browser.newContext()
      const removals = [yield* Deferred.make<Effect.Effect<void>>(), yield* Deferred.make<Effect.Effect<void>>()]
      const running = [yield* Deferred.make<void>(), yield* Deferred.make<void>()]
      const done = [yield* Deferred.make<void>(), yield* Deferred.make<void>()]
      const go = yield* Deferred.make<void>()
      const register = (own: number) =>
        context.routeWebSocket("**", (socket) =>
          socket.open({}).pipe(
            Effect.tap(() => Deferred.succeed(running[own]!, undefined)),
            Effect.tap(() => Effect.never),
            Effect.ensuring(
              Deferred.await(go).pipe(
                Effect.andThen(Effect.flatten(Deferred.await(removals[1 - own]!))),
                Effect.andThen(Deferred.succeed(done[own]!, undefined))
              )
            )
          ), { implementation: "script" })
      const first = yield* register(0)
      const firstBridge = getBridge()
      const second = yield* register(1)
      const secondBridge = getBridge()
      yield* Deferred.succeed(removals[0]!, first.remove)
      yield* Deferred.succeed(removals[1]!, second.remove)
      connect(firstBridge)
      yield* Deferred.await(running[0]!)
      fromRoute(secondBridge, { type: "create", id: "2", url: "ws://example.com/", protocols: [] })
      yield* Deferred.await(running[1]!)
      // Both handlers are in their finalizers before either removes the other's route
      const outside = yield* Effect.forkChild(Effect.all([first.remove, second.remove], { concurrency: 2 }))
      yield* settle
      yield* Deferred.succeed(go, undefined)
      yield* Deferred.await(done[0]!)
      yield* Deferred.await(done[1]!)
      yield* Fiber.join(outside)
    }), answers))

it.effect("finishes a route handler's finalizer closing the scope its route was made in", () =>
  harness((getBridge) =>
    Effect.gen(function*() {
      const context = yield* Browser.newContext()
      const scope = yield* Scope.make()
      const running = yield* Deferred.make<void>()
      const done = yield* Deferred.make<void>()
      const route = yield* context.routeWebSocket("**", (socket) =>
        socket.open({}).pipe(
          Effect.tap(() => Deferred.succeed(running, undefined)),
          Effect.tap(() => Effect.never),
          Effect.ensuring(Scope.close(scope, Exit.void).pipe(Effect.andThen(Deferred.succeed(done, undefined))))
        ), { implementation: "script" }).pipe(Scope.provide(scope))
      connect(getBridge())
      yield* Deferred.await(running)
      yield* route.remove
      yield* Deferred.await(done)
    }), answers))

it.effect("finishes a binding handler closing the scope its binding was made in", () =>
  harness(
    (getBridge) =>
      Effect.gen(function*() {
        const context = yield* Browser.newContext()
        const scope = yield* Scope.make()
        const done = yield* Deferred.make<void>()
        const binding = yield* context.exposeBinding("answer", schemas, () =>
          Effect.succeed(42).pipe(
            Effect.ensuring(Scope.close(scope, Exit.void).pipe(Effect.andThen(Deferred.succeed(done, undefined))))
          )).pipe(Scope.provide(scope))
        call(getBridge())
        yield* Deferred.await(done)
        yield* binding.remove
      }),
    undefined,
    { capture: false }
  ))

it.effect("finishes a route handler waiting in its finalizer for a removal as the browser closes", () =>
  Effect.gen(function*() {
    const done = yield* Deferred.make<void>()
    const asked = yield* Deferred.make<void>()
    let answering = true
    yield* harness(
      (getBridge) =>
        Effect.gen(function*() {
          const context = yield* Browser.newContext()
          const registration = yield* Deferred.make<Effect.Effect<void>>()
          const route = yield* context.routeWebSocket("**", (socket) =>
            socket.open({}).pipe(
              Effect.ensuring(
                Effect.flatten(Deferred.await(registration)).pipe(Effect.andThen(Deferred.succeed(done, undefined)))
              )
            ), { implementation: "script" })
          yield* Deferred.succeed(registration, route.remove)
          answering = false
          connect(getBridge())
          // The removal is taking the script out of the realm, which doesn't answer
          yield* Deferred.await(asked)
        }),
      () =>
        answering || Deferred.isDoneUnsafe(asked)
          ? Effect.succeed({ _tag: "Value" as const, value: { type: "undefined" as const } })
          : Effect.void.pipe(Effect.andThen(Deferred.succeed(asked, undefined)), Effect.andThen(Effect.never))
    ).pipe(Effect.scoped)
    yield* Deferred.await(done)
  }))

it.effect("ends a route handler that removes its route, and runs its finalizers", () =>
  harness((getBridge) =>
    Effect.gen(function*() {
      const context = yield* Browser.newContext()
      const registration = yield* Deferred.make<Effect.Effect<void>>()
      const done = yield* Deferred.make<void>()
      let returned = false
      const route = yield* context.routeWebSocket("**", (socket) =>
        socket.open({}).pipe(
          Effect.tap(() => Effect.flatten(Deferred.await(registration))),
          Effect.tap(() => Effect.sync(() => void (returned = true))),
          Effect.ensuring(Deferred.succeed(done, undefined))
        ), { implementation: "script" })
      yield* Deferred.succeed(registration, route.remove)
      connect(getBridge())
      yield* Deferred.await(done)
      yield* route.remove
      assert.isFalse(returned)
    }), answers))

it.effect("ends a binding handler that removes its binding, and runs its finalizers", () =>
  harness(
    (getBridge) =>
      Effect.gen(function*() {
        const context = yield* Browser.newContext()
        const registration = yield* Deferred.make<Effect.Effect<void>>()
        const done = yield* Deferred.make<void>()
        let returned = false
        const binding = yield* context.exposeBinding(
          "answer",
          schemas,
          () =>
            Effect.flatten(Deferred.await(registration)).pipe(
              Effect.andThen(Effect.sync(() => {
                returned = true
                return 42
              })),
              Effect.ensuring(Deferred.succeed(done, undefined))
            )
        )
        yield* Deferred.succeed(registration, binding.remove)
        call(getBridge())
        yield* Deferred.await(done)
        yield* binding.remove
        assert.isFalse(returned)
      }),
    undefined,
    { capture: false }
  ))

it.effect("finishes route removal called by a fromPage handler's finalizer", () =>
  harness((getBridge) =>
    Effect.gen(function*() {
      const context = yield* Browser.newContext()
      const registration = yield* Deferred.make<Effect.Effect<void>>()
      const opened = yield* Deferred.make<void>()
      const done = yield* Deferred.make<void>()
      const route = yield* context.routeWebSocket("**", (socket) =>
        socket.open({
          fromPage: () =>
            Effect.void.pipe(
              Effect.ensuring(
                Effect.flatten(Deferred.await(registration)).pipe(Effect.andThen(Deferred.succeed(done, undefined)))
              )
            )
        }).pipe(Effect.tap(() => Deferred.succeed(opened, undefined))), { implementation: "script" })
      yield* Deferred.succeed(registration, route.remove)
      const bridge = getBridge()
      connect(bridge)
      yield* Deferred.await(opened)
      fromRoute(bridge, {
        type: "message",
        direction: "page",
        sequence: 1,
        bytes: 4,
        message: { _tag: "Text", data: "ping" }
      })
      yield* Deferred.await(done)
      yield* route.remove
    }), answers))

/** A logger, and the messages it got. */
const listening = () => {
  const messages: Array<string> = []
  const logger = Logger.make((options) => void messages.push(String(options.message)))
  return { messages, loggers: new Set([logger]) }
}

const registered: Record<string, {
  readonly register: Effect.Effect<unknown, unknown, Browser.Browser | Scope.Scope>
  readonly failure: string
}> = {
  route: {
    register: Effect.flatMap(
      Browser.newContext(),
      (context) => context.routeWebSocket("**", (socket) => socket.open({}), { implementation: "script" })
    ),
    failure: "WebSocket routing unregistration failed"
  },
  binding: {
    register: Effect.flatMap(
      Browser.newContext(),
      (context) => context.exposeBinding("answer", schemas, () => Effect.succeed(42))
    ),
    failure: `Binding "answer" unregistration failed`
  }
}

for (const [kind, { failure, register }] of Object.entries(registered)) {
  it.effect(`logs a ${kind}'s failed cleanup as its registration's services say, however its scope is closed`, () => {
    const own = listening()
    const closer = listening()
    return harness(
      () =>
        Effect.gen(function*() {
          const scope = yield* Scope.make()
          yield* register.pipe(Scope.provide(scope), Effect.provideService(Logger.CurrentLoggers, own.loggers))
          yield* Scope.close(scope, Exit.void).pipe(Effect.provideService(Logger.CurrentLoggers, closer.loggers))
          assert.isTrue(own.messages.some((message) => message.includes(failure)))
          assert.isFalse(closer.messages.some((message) => message.includes(failure)))
        }),
      answers,
      { onUnregister: Effect.die("unregistration") }
    )
  })
}

/**
 * A fake connection that takes every decision, and what sends it the obligations a browser would, each with a page's
 * id.
 */
const obliging = () => {
  let send!: Adapter.Sink
  const layer = BrowserImpl.layer((sink) => {
    send = sink
    return Fake.connect([], {
      info: new Browser.Info(Fake.info),
      capabilities: new Browser.CapabilitySet({
        entries: Fake.capabilities.map((entry) =>
          entry.name === "fileChooser" ? { ...entry, status: "supported" as const, limitations: [] } : entry
        )
      })
    })(sink).pipe(Effect.map((adapter): Adapter.AdapterConnection => ({ ...adapter, resolve: () => Effect.void })))
  }, true)
  const open = (page: Page.Page, subject: (page: Target.NavigableId) => Adapter.ObligationSubject) =>
    send({
      _tag: "ObligationOpened",
      obligation: "obligation" as Adapter.ObligationId,
      subject: subject(Handles.page(page).entry.id)
    })
  return { layer, open }
}

const request = (page: Target.NavigableId): Adapter.ObligationSubject => ({
  _tag: "PausedRequest",
  phase: "request",
  response: Option.none(),
  challenge: Option.none(),
  request: new NetworkRequest.NetworkRequest({
    hop: "Q1.0" as NetworkRequest.HopId,
    method: "GET",
    url: "https://example.com/" as NetworkRequest.NetworkRequest["url"],
    headerFields: [],
    headers: Headers.empty,
    resourceType: "fetch",
    cause: Option.none(),
    initiator: { _tag: "Document", navigable: page, navigation: Option.none() },
    wallTime: 0,
    at: Adapter.now()
  })
})

/** Each registration whose handler decides what a browser holds for it, and what has the browser ask. */
const deciding: Record<string, {
  readonly register: (
    page: Page.Page,
    asked: Effect.Effect<void>
  ) => Effect.Effect<{ readonly remove: Effect.Effect<void> }, unknown, Scope.Scope>
  readonly subject: (page: Target.NavigableId) => Adapter.ObligationSubject
}> = {
  "Page.route": {
    register: (page: Page.Page, asked: Effect.Effect<void>) =>
      page.route("**", () => asked.pipe(Effect.andThen(Route.abort()))),
    subject: request
  },
  "Dialog.handle": {
    register: (page: Page.Page, asked: Effect.Effect<void>) =>
      Dialog.handle(page, (dialog) => asked.pipe(Effect.andThen(Dialog.dismissAll(dialog)))),
    subject: (page: Target.NavigableId): Adapter.ObligationSubject => ({
      _tag: "Prompt",
      prompt: "prompt" as Dialog.PromptId,
      page,
      kind: "alert",
      message: "",
      defaultValue: ""
    })
  },
  "FileChooser.handle": {
    register: (page: Page.Page, asked: Effect.Effect<void>) =>
      FileChooser.handle(page, (chooser) => asked.pipe(Effect.andThen(chooser.cancel))),
    subject: (page: Target.NavigableId): Adapter.ObligationSubject => ({
      _tag: "FileChooser",
      navigable: page,
      multiple: false,
      element: Option.none()
    })
  }
}

for (const [name, { register, subject }] of Object.entries(deciding)) {
  it.effect(`finishes removal called by a ${name} handler's finalizer`, () => {
    const browser = obliging()
    return Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const done = yield* Deferred.make<void>()
      const registration: { readonly remove: Effect.Effect<void> } = yield* register(
        page,
        Effect.void.pipe(Effect.ensuring(
          Effect.suspend(() => registration.remove).pipe(Effect.andThen(Deferred.succeed(done, undefined)))
        ))
      )
      yield* browser.open(page, subject)
      yield* Deferred.await(done)
    }).pipe(Effect.scoped, Effect.provide(browser.layer))
  })

  it.effect(`finishes a ${name} handler's finalizer closing its registration scope`, () => {
    const browser = obliging()
    return Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const scope = yield* Scope.make()
      const done = yield* Deferred.make<void>()
      yield* register(
        page,
        Effect.void.pipe(Effect.ensuring(
          Scope.close(scope, Exit.void).pipe(Effect.andThen(Deferred.succeed(done, undefined)))
        ))
      ).pipe(Scope.provide(scope))
      yield* browser.open(page, subject)
      yield* Deferred.await(done)
    }).pipe(Effect.scoped, Effect.provide(browser.layer))
  })
}

for (const trigger of ["removal", "realm end"] as const) {
  it.effect(`finishes removal from a connection scope finalizer during ${trigger}`, () =>
    Effect.gen(function*() {
      const started = yield* Deferred.make<void>()
      const run = yield* harness((getBridge) =>
        Effect.gen(function*() {
          const context = yield* Browser.newContext()
          const ready = yield* Deferred.make<void>()
          const route: { readonly remove: Effect.Effect<void> } = yield* context.routeWebSocket(
            "**",
            (socket) =>
              socket.open({}).pipe(Effect.tap(() =>
                Effect.gen(function*() {
                  yield* Scope.addFinalizer(
                    yield* Effect.scope,
                    Deferred.succeed(started, undefined).pipe(Effect.andThen(route.remove))
                  )
                  yield* Deferred.succeed(ready, undefined)
                })
              )),
            { implementation: "script" }
          )
          connect(getBridge())
          yield* Deferred.await(ready)
          if (trigger === "realm end") {
            getBridge().ended(realm)
            yield* Deferred.await(started)
          }
          yield* route.remove
        }), answers).pipe(Effect.scoped, Effect.forkDetach)
      yield* Deferred.await(started)
      yield* settle
      assert.isDefined(run.pollUnsafe(), "the connection scope finalizer and removal are waiting for each other")
      yield* Fiber.join(run)
    }))
}

it.effect("releases queued binding calls when removal interrupts the first call's release", () =>
  harness(
    (getBridge) =>
      Effect.gen(function*() {
        const context = yield* Browser.newContext()
        const binding = yield* context.exposeBinding("answer", schemas, () => Effect.succeed(42))
        const first = yield* held
        const released: Array<number> = []
        const page = Target.NavigableId.make("page")
        // WebKit sends the call inline and keeps an object to release for each one.
        for (const id of [1, 2, 3]) {
          assert.isTrue(
            getBridge().receive(
              realm,
              Effect.succeed(JSON.stringify(["document", id, { type: "array", value: [] }])),
              { _tag: "Frame", page, frame: page },
              {
                isAlive: () => true,
                release: Effect.sync(() => void released.push(id)).pipe(
                  Effect.andThen(id === 1 ? first.finalizer : Effect.void)
                )
              }
            )
          )
        }
        yield* Deferred.await(first.started)
        const removing = yield* Effect.forkChild(binding.remove)
        yield* settle
        yield* Deferred.succeed(first.release, undefined)
        yield* Fiber.join(removing)
        assert.deepStrictEqual(released.sort(), [1, 2, 3])
      }),
    answers,
    { capture: false }
  ))

it.effect("frees the name after interrupting binding registration and closing its scope", () =>
  harness(
    () =>
      Effect.gen(function*() {
        const context = yield* Browser.newContext()
        const base = yield* Scheduler.Scheduler
        const register = context.exposeBinding("answer", schemas, () => Effect.succeed(42))
        // Yield once at each successive step of registration, up to its first asynchronous wait.
        for (let step = 1; step <= 256; step++) {
          let checks = 0
          const scheduler: Scheduler.Scheduler = {
            executionMode: base.executionMode,
            makeDispatcher: () => base.makeDispatcher(),
            shouldYield: () => ++checks === step
          }
          const scope = yield* Scope.make()
          const caller = yield* register.pipe(
            Scope.provide(scope),
            Effect.provideService(Scheduler.Scheduler, scheduler),
            Effect.forkChild({ startImmediately: true })
          )
          const yielded = checks >= step
          yield* Fiber.interrupt(caller)
          yield* Scope.close(scope, Exit.void)
          yield* Effect.scoped(register)
          if (!yielded) break
        }
      }),
    answers,
    { capture: false }
  ))

it.effect("finishes removal from a connection scope finalizer as the browser closes during a removal", () =>
  Effect.gen(function*() {
    const done = yield* Deferred.make<void>()
    const asked = yield* Deferred.make<void>()
    const ready = yield* Deferred.make<void>()
    const run = yield* harness(
      (getBridge) =>
        Effect.gen(function*() {
          const context = yield* Browser.newContext()
          const route: { readonly remove: Effect.Effect<void> } = yield* context.routeWebSocket(
            "**",
            (socket) =>
              socket.open({}).pipe(Effect.tap(() =>
                Effect.gen(function*() {
                  yield* Scope.addFinalizer(
                    yield* Effect.scope,
                    Effect.suspend(() => route.remove).pipe(Effect.andThen(Deferred.succeed(done, undefined)))
                  )
                  yield* Deferred.succeed(ready, undefined)
                })
              )),
            { implementation: "script" }
          )
          connect(getBridge())
          yield* Deferred.await(ready)
          yield* Effect.forkChild(route.remove, { startImmediately: true })
          // The removal is taking the script out of the realm, which doesn't answer
          yield* Deferred.await(asked)
        }),
      () =>
        Deferred.isDoneUnsafe(ready)
          ? Effect.void.pipe(Effect.andThen(Deferred.succeed(asked, undefined)), Effect.andThen(Effect.never))
          : Effect.succeed({ _tag: "Value" as const, value: { type: "undefined" as const } })
    ).pipe(Effect.scoped, Effect.forkDetach)
    yield* Deferred.await(asked)
    yield* settle
    assert.isDefined(run.pollUnsafe(), "the connection scope finalizer and removal are waiting for each other")
    yield* Fiber.join(run)
    yield* Deferred.await(done)
  }))

it.effect("keeps a replacement binding's name when browser shutdown interrupts the old binding's removal", () =>
  Effect.gen(function*() {
    const started = yield* Deferred.make<void>()
    const check = yield* Deferred.make<Effect.Effect<void, unknown, Scope.Scope>>()
    const unregister = Effect.suspend(() =>
      Deferred.isDoneUnsafe(started)
        ? Effect.void
        : Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.interruptible(Effect.never)))
    )
    // The registrations live in the test's scope. Leaving the harness closes only the browser layer.
    yield* harness(
      () =>
        Effect.gen(function*() {
          const context = yield* Browser.newContext()
          const register = context.exposeBinding("answer", schemas, () => Effect.succeed(42))
          const old = yield* register
          yield* Effect.forkChild(old.remove)
          yield* Deferred.await(started)
          yield* register
          yield* Deferred.succeed(
            check,
            Effect.gen(function*() {
              yield* old.remove
              const error = yield* Effect.flip(register)
              assert.isTrue(Binding.isBindingError(error) && error.reason._tag === "NameTaken")
            })
          )
        }),
      answers,
      { capture: false, onUnregister: unregister }
    )
    yield* Effect.flatten(Deferred.await(check))
  }))

it.effect("allows only one of two concurrent registrations to take a binding name", () =>
  harness(
    () =>
      Effect.gen(function*() {
        const context = yield* Browser.newContext()
        const register = context.exposeBinding("answer", schemas, () => Effect.succeed(42))
        const results = yield* Effect.all([Effect.exit(register), Effect.exit(register)], { concurrency: 2 })
        assert.lengthOf(results.filter(Exit.isSuccess), 1)
        const conflict = results.find(Exit.isFailure)
        assert.isDefined(conflict)
        const error = yield* Effect.flip(conflict)
        assert.isTrue(Binding.isBindingError(error) && error.reason._tag === "NameTaken")
      }),
    answers,
    { capture: false }
  ))

it.effect("starts every binding call's release once even if another stalls or dies", () =>
  harness(
    (getBridge) =>
      Effect.gen(function*() {
        const context = yield* Browser.newContext()
        const binding = yield* context.exposeBinding("answer", schemas, () => Effect.succeed(42))
        const reading = yield* Deferred.make<void>()
        const released: Array<number> = []
        const page = Target.NavigableId.make("page")
        for (const id of [1, 2, 3, 4, 5]) {
          assert.isTrue(
            getBridge().receive(
              realm,
              id === 2
                ? Deferred.succeed(reading, undefined).pipe(Effect.andThen(Effect.never))
                : Effect.succeed(JSON.stringify(["document", id, { type: "array", value: [] }])),
              { _tag: "Frame", page, frame: page },
              {
                isAlive: () => true,
                release: Effect.suspend(() => {
                  released.push(id)
                  if (id === 3) return Effect.never
                  if (id === 4) return Effect.die("release failed")
                  return Effect.void
                })
              }
            )
          )
        }
        yield* Deferred.await(reading)
        const removal = yield* Effect.forkChild(binding.remove)
        yield* settle
        const beforeTimeout = [...released]
        yield* TestClock.adjust("1 minute")
        yield* Fiber.join(removal)
        yield* binding.remove
        assert.deepStrictEqual(beforeTimeout.sort(), [1, 2, 3, 4, 5])
        assert.deepStrictEqual(released.sort(), [1, 2, 3, 4, 5])
      }),
    answers,
    { capture: false }
  ))
