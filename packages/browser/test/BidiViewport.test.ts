/**
 * BiDi viewport declarations, without a browser: a scope's release restores every target it can reach, whichever
 * one rejects its command, and a user context whose setup fails doesn't stay behind.
 */
import { assert, describe, it } from "@effect/vitest"
import * as Clock from "effect/Clock"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import * as Scope from "effect/Scope"
import { TestClock } from "effect/testing"
import type * as BrowserBidi from "../src/bidi-protocol/Browser.ts"
import type * as BrowsingContext from "../src/bidi-protocol/BrowsingContext.ts"
import * as Deadline from "../src/Deadline.ts"
import type * as Adapter from "../src/internal/adapter.ts"
import * as Kit from "../src/internal/adapterKit.ts"
import * as Contexts from "../src/internal/bidiAdapter/contexts.ts"
import * as Declare from "../src/internal/bidiAdapter/declare.ts"
import * as State from "../src/internal/bidiAdapter/state.ts"
import * as Tree from "../src/internal/bidiAdapter/tree.ts"
import * as Bounded from "../src/internal/boundedAdapter.ts"
import * as BrowserClock from "../src/internal/browserClock.ts"
import * as DeclarationCleanup from "../src/internal/declarationCleanup.ts"
import * as Operation from "../src/internal/operation.ts"
import * as ProtocolClient from "../src/internal/protocolClient.ts"
import * as Protocol from "../src/protocol/Protocol.ts"
import * as Target from "../src/Target.ts"
import type * as UserContext from "../src/UserContext.ts"

interface Sent {
  readonly method: string
  readonly params: {
    readonly context?: string
    readonly userContexts?: ReadonlyArray<string>
    readonly viewport?: { readonly width: number; readonly height: number } | null
  }
}

const control: ProtocolClient.FoldControl = {
  sync: () => {},
  settled: () => Effect.void,
  caughtUpOn: () => Effect.void,
  session: () => undefined,
  received: () => undefined,
  end: () => {},
  failPending: () => {},
  run: (effect) => effect
}

const rejected = (method: string) =>
  new Protocol.ProtocolError({
    reason: new Protocol.Rejected({ method, reason: "NoSuchFrame", code: "no such frame", description: "gone" })
  })

/** A state whose session records each command, and rejects those `rejects` picks. */
const make = Effect.fnUntraced(function*() {
  const sent: Array<Sent> = []
  const facts: Array<Adapter.Fact> = []
  const session: {
    rejects: (entry: Sent) => boolean
    around: (
      entry: Sent,
      next: Effect.Effect<unknown, Protocol.ProtocolError>
    ) => Effect.Effect<unknown, Protocol.ProtocolError>
  } = { rejects: () => false, around: (_, next) => next }
  let contexts = 0
  const root = {
    key: undefined,
    send: (command: Protocol.Command<string, unknown, unknown>) =>
      Effect.suspend(() => {
        const entry = { method: command.method, params: command.params } as Sent
        sent.push(entry)
        const result = session.rejects(entry)
          ? Effect.fail(rejected(command.method))
          : Effect.succeed(
            command.method === "browser.createUserContext"
              ? { userContext: `U${++contexts}` }
              // The browser has a tab beyond the model's pages, so no page's close is of its last tab
              : command.method === "browsingContext.getTree"
              ? { contexts: [...state.navigables.keys(), "T0"].map((context) => ({ context })) }
              : {}
          )
        return session.around(entry, result)
      }),
    drainObserved: Effect.void
  } as unknown as ProtocolClient.Session
  const buffer = yield* Kit.makeFactBuffer((fact) =>
    Effect.sync(() => {
      facts.push(fact)
    })
  )
  buffer.connect(control)
  const state = State.make({
    cleanupScope: yield* Effect.scope,
    connect: { sink: () => Effect.void, ownership: "launched" },
    ids: Kit.makeIds(),
    buffer,
    control,
    root: () => root
  })
  const page = (context: string, userContext: BrowserBidi.UserContext | "default" = "default") =>
    Tree.addNavigable(state, {
      context: context as BrowsingContext.BrowsingContext,
      userContext,
      originalOpener: null,
      url: "about:blank"
    }, false)!
  return { state, sent, session, page, facts }
})

const viewport = (width: number): Adapter.Declaration => ({
  _tag: "Override",
  override: { _tag: "Viewport", width, height: 600, deviceScaleFactor: 1, mobile: false }
})

const declare = (state: State.State, scope: Adapter.DeclarationScope, width: number, lifetime: Scope.Scope) =>
  Declare.declare(state, scope, viewport(width)).pipe(Effect.provideService(Scope.Scope, lifetime))

const options: Adapter.UserContextOptions = { proxy: Option.none(), acceptInsecureCerts: false, reclaimable: false }

const widthsFor = (sent: ReadonlyArray<Sent>, target: (params: Sent["params"]) => boolean) =>
  sent
    .filter((entry) => entry.method === "browsingContext.setViewport" && target(entry.params))
    .map((entry) => entry.params.viewport?.width ?? null)

it.effect("releases a locale quietly when its page has already closed", () =>
  Effect.gen(function*() {
    const { page, session, state } = yield* make()
    const target = page("P1")
    const lifetime = yield* Scope.make()
    yield* Declare.declare(
      state,
      { _tag: "Page", page: target.id },
      { _tag: "Override", override: { _tag: "Locale", locale: "fr" } }
    ).pipe(Scope.provide(lifetime))
    Tree.removeNavigable(state, target, new Target.PageClosed({ by: "command" }), "test")
    // Firefox rejects a locale reset for a tab it no longer has with "no such frame".
    session.rejects = (entry) => entry.method === "emulation.setLocaleOverride"
    let unconfirmed = false
    yield* Scope.close(lifetime, Exit.void).pipe(
      Effect.provideService(DeclarationCleanup.Unconfirmed, () => {
        unconfirmed = true
      })
    )
    assert.isFalse(unconfirmed)
  }))

it.effect("does not reset the default context's locale when releasing a removed context's locale", () =>
  Effect.gen(function*() {
    const { state, sent } = yield* make()
    const context = yield* Contexts.createUserContext(state, options)
    yield* Declare.declare(
      state,
      { _tag: "UserContext", context: state.defaultContext },
      { _tag: "Override", override: { _tag: "Locale", locale: "de-DE" } }
    )
    const lifetime = yield* Scope.make()
    yield* Declare.declare(
      state,
      { _tag: "UserContext", context },
      { _tag: "Override", override: { _tag: "Locale", locale: "fr" } }
    ).pipe(Scope.provide(lifetime))
    yield* Contexts.removeUserContext(state, context)
    sent.length = 0
    yield* Scope.close(lifetime, Exit.void)
    assert.deepStrictEqual(sent.filter((entry) => entry.method === "emulation.setLocaleOverride"), [])
  }))

/** A context removed while what was declared for it is still held. */
const removedWith = Effect.fnUntraced(function*(declaration: Adapter.Declaration) {
  const made = yield* make()
  const context = yield* Contexts.createUserContext(made.state, options)
  const scope: Adapter.DeclarationScope = { _tag: "UserContext", context }
  const lifetime = yield* Scope.make()
  yield* Declare.declare(made.state, scope, declaration).pipe(Scope.provide(lifetime))
  yield* Contexts.removeUserContext(made.state, context)
  made.sent.length = 0
  return { ...made, scope, lifetime }
})

const downloads: Adapter.Declaration = {
  _tag: "Downloads",
  behavior: { _tag: "Allow", directory: "/downloads" }
}

const script: Extract<Adapter.Declaration, { _tag: "InitScript" }> = {
  _tag: "InitScript",
  source: "globalThis.fromRemoved = true",
  world: { _tag: "Main" },
  phase: "user",
  workers: false,
  timing: "beforeAuthorScript",
  after: []
}

it.effect("does not reset the default context's download folder when releasing a removed context's", () =>
  Effect.gen(function*() {
    const { lifetime, sent } = yield* removedWith(downloads)
    yield* Scope.close(lifetime, Exit.void)
    assert.deepStrictEqual(sent, [])
  }))

it.effect("adds no script of a removed context's to the default one at the next write", () =>
  Effect.gen(function*() {
    const { sent, state } = yield* removedWith(script)
    yield* Declare.declare(state, { _tag: "Browser" }, { ...script, source: "globalThis.fromBrowser = true" })
    const added = sent.filter((entry) => entry.method === "script.addPreloadScript")
    assert.lengthOf(added, 1)
    assert.isUndefined(added[0]!.params.userContexts)
  }))

it.effect("fails a declaration for a removed context as Gone, sending nothing", () =>
  Effect.gen(function*() {
    const { scope, sent, state } = yield* removedWith(script)
    for (const declaration of [downloads, script, { _tag: "Challenges" } as const]) {
      const error = yield* Effect.flip(Declare.declare(state, scope, declaration))
      assert.strictEqual(error.reason._tag, "Gone")
    }
    assert.deepStrictEqual(sent, [])
  }))

it.effect("releases quietly a setting whose context goes while the reset is in flight", () =>
  Effect.gen(function*() {
    const { session, state } = yield* make()
    const context = yield* Contexts.createUserContext(state, options)
    const lifetime = yield* Scope.make()
    yield* Declare.declare(state, { _tag: "UserContext", context }, downloads).pipe(Scope.provide(lifetime))
    session.around = () =>
      Effect.fail(
        new Protocol.ProtocolError({
          reason: new Protocol.Rejected({
            method: "browser.setDownloadBehavior",
            reason: "Unrecognized",
            code: "no such user context",
            description: "gone"
          })
        })
      )
    let unconfirmed = false
    yield* Scope.close(lifetime, Exit.void).pipe(
      Effect.provideService(DeclarationCleanup.Unconfirmed, () => {
        unconfirmed = true
      })
    )
    assert.isFalse(unconfirmed)
  }))

describe("BidiAdapter viewports", () => {
  it.effect("restores a page override on release when another page rejects its command", () =>
    Effect.gen(function*() {
      const { page, sent, session, state } = yield* make()
      const rejecting = page("P1")
      const open = page("P2")
      const context = state.defaultContext
      const lifetime = yield* Scope.make()
      yield* declare(state, { _tag: "Page", page: rejecting.page.id }, 640, yield* Scope.make())
      yield* declare(state, { _tag: "Page", page: open.page.id }, 700, yield* Scope.make())
      yield* declare(state, { _tag: "UserContext", context }, 1000, lifetime)
      sent.length = 0
      session.rejects = (entry) => entry.params.context === "P1"
      yield* Scope.close(lifetime, Exit.void)
      assert.deepStrictEqual(widthsFor(sent, (params) => params.userContexts !== undefined), [null])
      assert.deepStrictEqual(widthsFor(sent, (params) => params.context === "P2"), [700])
    }))

  it.effect("restores the other user contexts on a browser release when one rejects its command", () =>
    Effect.gen(function*() {
      const { sent, session, state } = yield* make()
      yield* Contexts.createUserContext(state, options)
      yield* Contexts.createUserContext(state, options)
      const lifetime = yield* Scope.make()
      yield* declare(state, { _tag: "Browser" }, 1100, lifetime)
      sent.length = 0
      session.rejects = (entry) => entry.params.userContexts?.includes("U1") === true
      yield* Scope.close(lifetime, Exit.void)
      assert.deepStrictEqual(widthsFor(sent, (params) => params.userContexts?.includes("U2") === true), [null])
    }))

  it.effect("declares a context's viewport while another of its pages is closing", () =>
    Effect.gen(function*() {
      const { page, sent, session, state } = yield* make()
      const closing = page("P1")
      yield* declare(state, { _tag: "Page", page: closing.page.id }, 640, yield* Scope.make())
      yield* Contexts.closePage(state, closing.page.id, { runBeforeUnload: false })
      sent.length = 0
      session.rejects = (entry) => entry.params.context === "P1"
      const exit = yield* Effect.exit(
        declare(state, { _tag: "UserContext", context: state.defaultContext }, 1000, yield* Scope.make())
      )
      assert.isTrue(Exit.isSuccess(exit))
      assert.deepStrictEqual(widthsFor(sent, (params) => params.context === "P1"), [])
    }))

  it.effect("removes a user context whose viewport setup fails", () =>
    Effect.gen(function*() {
      const { sent, session, state } = yield* make()
      session.rejects = (entry) => entry.method === "browsingContext.setViewport"
      const exit = yield* Effect.exit(Contexts.createUserContext(state, options))
      assert.isTrue(Exit.isFailure(exit))
      assert.isTrue(sent.some((entry) => entry.method === "browser.removeUserContext"))
      assert.isFalse([...state.contexts.values()].some((context) => context.bidi === "U1"))
    }))

  it.effect("rolls back an interrupted viewport seed with detached cleanup and matching model facts", () =>
    Effect.gen(function*() {
      const { session, state, facts, page } = yield* make()
      const started = yield* Deferred.make<void>()
      let cleanupDetached = false
      session.around = (entry, next) => {
        if (entry.method === "browsingContext.setViewport") {
          page("P1", "U1" as BrowserBidi.UserContext)
          return Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never))
        }
        if (entry.method === "browser.removeUserContext") {
          return Effect.gen(function*() {
            cleanupDetached = Option.isNone(yield* Operation.current)
            return yield* next
          })
        }
        return next
      }
      const creating = yield* Contexts.createUserContext(state, options).pipe(
        Operation.named("Test.createContext"),
        Effect.forkChild
      )
      yield* Deferred.await(started)
      yield* Fiber.interrupt(creating)
      assert.isTrue(cleanupDetached)
      assert.isFalse(state.contextsByBidi.has("U1"))
      assert.isFalse(state.navigables.has("P1"))
      const added = facts.find((fact) => fact._tag === "UserContextAdded")!
      assert.deepStrictEqual(facts.filter((fact) => fact._tag === "UserContextRemoved"), [
        { _tag: "UserContextRemoved", context: added.context }
      ])
      const pageEnd = facts.findIndex((fact) => fact._tag === "NavigableRemoved")
      assert.isAtLeast(pageEnd, 0)
      assert.isBelow(pageEnd, facts.findIndex((fact) => fact._tag === "UserContextRemoved"))
    }))

  it.effect("rolls back a viewport command deadline under a fresh cleanup deadline", () =>
    Effect.gen(function*() {
      const { session, state, facts } = yield* make()
      const clock = BrowserClock.fromClock(yield* Clock.Clock)
      const started = yield* Deferred.make<void>()
      let seedDeadline = 0
      let cleanupDeadline = 0
      session.around = Effect.fnUntraced(function*(entry, next) {
        const deadline = yield* ProtocolClient.CommandDeadline
        if (entry.method === "browsingContext.setViewport") {
          assert.isTrue(Option.isSome(deadline))
          seedDeadline = Option.getOrThrow(deadline)
          yield* Deferred.succeed(started, undefined)
          yield* BrowserClock.until(Option.getOrThrow(deadline))(Effect.never)
          return yield* Effect.fail(
            new Protocol.ProtocolError({
              reason: new Protocol.NoReply({ method: entry.method, timeout: Duration.millis(10) })
            })
          )
        }
        if (entry.method === "browser.removeUserContext") cleanupDeadline = Option.getOrThrow(deadline)
        return yield* next
      })
      const adapter = Bounded.make({
        createUserContext: () => Contexts.createUserContext(state, options),
        removeUserContext: (id: UserContext.Id) => Contexts.removeUserContext(state, id)
      } as unknown as Adapter.AdapterConnection)
      yield* Effect.gen(function*() {
        const creating = yield* adapter.createUserContext(options).pipe(
          Operation.named("Test.createContext"),
          Deadline.within("10 millis"),
          Effect.exit,
          Effect.forkChild
        )
        yield* Deferred.await(started)
        yield* TestClock.adjust("10 millis")
        const result = yield* Fiber.join(creating)
        assert.isTrue(Exit.isFailure(result))
        if (Exit.isFailure(result)) assert.isTrue(Deadline.isTimeout(Option.getOrThrow(Exit.findErrorOption(result))))
        yield* state.buffer.waitFor(() => facts.some((fact) => fact._tag === "UserContextRemoved") ? true : undefined)
        assert.isAbove(cleanupDeadline, seedDeadline)
        assert.isFalse(state.contextsByBidi.has("U1"))
      }).pipe(Effect.provideService(BrowserClock.CurrentClock, clock))
    }))

  for (const failure of ["reject", "timeout"] as const) {
    it.effect(`preserves the seed error and known context when rollback ${failure}s`, () =>
      Effect.gen(function*() {
        const { session, state, facts } = yield* make()
        const clock = BrowserClock.fromClock(yield* Clock.Clock)
        const removing = yield* Deferred.make<void>()
        session.rejects = (entry) => entry.method === "browsingContext.setViewport"
        session.around = (entry, next) =>
          entry.method === "browser.removeUserContext"
            ? Deferred.succeed(removing, undefined).pipe(Effect.andThen(
              failure === "timeout" ? Effect.never : Effect.fail(rejected(entry.method))
            ))
            : next
        const creating = yield* Contexts.createUserContext(state, options).pipe(
          Effect.provideService(BrowserClock.CurrentClock, clock),
          Effect.exit,
          Effect.forkChild
        )
        yield* Effect.raceFirst(Deferred.await(removing), Fiber.await(creating).pipe(Effect.asVoid))
        assert.isTrue(yield* Deferred.isDone(removing))
        if (failure === "timeout") yield* TestClock.adjust("5 seconds")
        const result = yield* Fiber.join(creating)
        assert.isTrue(Exit.isFailure(result))
        if (Exit.isFailure(result)) {
          const error = Option.getOrThrow(Exit.findErrorOption(result)) as Adapter.AdapterError
          assert.strictEqual(error.reason._tag, "Protocol")
          if (error.reason._tag === "Protocol") {
            assert.strictEqual(error.reason.error.reason._tag, "Rejected")
            if (error.reason.error.reason._tag === "Rejected") {
              assert.strictEqual(error.reason.error.reason.method, "browsingContext.setViewport")
            }
          }
        }
        assert.isTrue(state.contextsByBidi.has("U1"))
        assert.isFalse(state.contextsByBidi.get("U1")!.removing)
        assert.lengthOf(facts.filter((fact) => fact._tag === "UserContextRemoved"), 0)
      }))
  }

  it.effect("skips removing contexts and their pages when applying a browser viewport", () =>
    Effect.gen(function*() {
      const { page, sent, session, state } = yield* make()
      const context = yield* Contexts.createUserContext(state, options)
      const closing = page("P1", "U1" as BrowserBidi.UserContext)
      yield* declare(state, { _tag: "Page", page: closing.id }, 640, yield* Scope.make())
      state.contexts.get(context)!.removing = true
      sent.length = 0
      session.rejects = (entry) => entry.params.context === "P1" || entry.params.userContexts?.includes("U1") === true
      yield* declare(state, { _tag: "Browser" }, 1000, yield* Scope.make())
      assert.deepStrictEqual(
        widthsFor(sent, (params) => params.context === "P1" || params.userContexts?.includes("U1") === true),
        []
      )
    }))

  it.effect("restores a context skipped during a removal the browser then rejects", () =>
    Effect.gen(function*() {
      const { sent, session, state } = yield* make()
      const context = yield* Contexts.createUserContext(state, options)
      const lifetime = yield* Scope.make()
      yield* declare(state, { _tag: "Browser" }, 1100, lifetime)
      const removing = yield* Deferred.make<void>()
      const answer = yield* Deferred.make<void>()
      session.rejects = (entry) => entry.method === "browser.removeUserContext"
      session.around = (entry, next) =>
        entry.method === "browser.removeUserContext"
          ? Deferred.succeed(removing, undefined).pipe(Effect.andThen(Deferred.await(answer)), Effect.andThen(next))
          : next
      const removal = yield* Contexts.removeUserContext(state, context).pipe(Effect.exit, Effect.forkChild)
      yield* Deferred.await(removing)
      // Released while the context is being removed, so its write is skipped
      yield* Scope.close(lifetime, Exit.void)
      sent.length = 0
      yield* Deferred.succeed(answer, undefined)
      assert.isTrue(Exit.isFailure(yield* Fiber.join(removal)))
      // The context lives on, and must not keep the viewport nothing declares any more
      assert.deepStrictEqual(widthsFor(sent, (params) => params.userContexts?.includes("U1") === true), [null])
    }))

  it.effect("restores a page skipped during a close the browser then rejects", () =>
    Effect.gen(function*() {
      const { page, sent, session, state } = yield* make()
      const target = page("P1")
      const lifetime = yield* Scope.make()
      yield* declare(state, { _tag: "Page", page: target.id }, 640, lifetime)
      const sending = yield* Deferred.make<void>()
      const reply = yield* Deferred.make<void>()
      const refused = new Protocol.ProtocolError({
        reason: new Protocol.Rejected({
          method: "browsingContext.close",
          reason: "Unrecognized",
          code: "unknown error",
          description: "refused"
        })
      })
      session.around = (entry, next) =>
        entry.method === "browsingContext.close"
          ? Deferred.succeed(sending, undefined).pipe(
            Effect.andThen(Deferred.await(reply)),
            Effect.andThen(Effect.fail(refused))
          )
          : next
      const closing = yield* Contexts.closePage(state, target.id, { runBeforeUnload: false }).pipe(Effect.forkChild)
      yield* Deferred.await(sending)
      yield* Scope.close(lifetime, Exit.void)
      sent.length = 0
      yield* Deferred.succeed(reply, undefined)
      const result = yield* Fiber.await(closing)
      assert.isTrue(Exit.isFailure(result))
      assert.strictEqual(target.closing, undefined)
      assert.deepStrictEqual(widthsFor(sent, (params) => params.context === "P1"), [null])
    }))

  it.effect("maps NoSuchFrame on close to Gone without viewport recovery", () =>
    Effect.gen(function*() {
      const { page, sent, session, state } = yield* make()
      const target = page("P1")
      const lifetime = yield* Scope.make()
      yield* declare(state, { _tag: "Page", page: target.id }, 640, lifetime)
      const sending = yield* Deferred.make<void>()
      const reply = yield* Deferred.make<void>()
      session.rejects = (entry) => entry.method === "browsingContext.close"
      session.around = (entry, next) =>
        entry.method === "browsingContext.close"
          ? Deferred.succeed(sending, undefined).pipe(Effect.andThen(Deferred.await(reply)), Effect.andThen(next))
          : next
      const closing = yield* Contexts.closePage(state, target.id, { runBeforeUnload: false }).pipe(Effect.forkChild)
      yield* Deferred.await(sending)
      yield* Scope.close(lifetime, Exit.void)
      sent.length = 0
      yield* Deferred.succeed(reply, undefined)
      const error = yield* Fiber.join(closing).pipe(Effect.flip)
      assert.strictEqual(error.reason._tag, "Gone")
      assert.strictEqual(target.closing, undefined)
      assert.deepStrictEqual(widthsFor(sent, (params) => params.context === "P1"), [])
    }))

  for (const prerequisite of ["browsingContext.getTree", "browsingContext.create"]) {
    it.effect(`does not dispatch a last-tab close after ${prerequisite} fails`, () =>
      Effect.gen(function*() {
        const { page, sent, session, state } = yield* make()
        const target = page("P1")
        let command = Effect.void as Effect.Effect<unknown, unknown>
        Object.assign(state.buffer, {
          start: (effect: Effect.Effect<unknown, unknown>) => {
            command = effect
          }
        })
        session.around = (entry, next) =>
          entry.method === prerequisite
            ? Effect.fail(rejected(prerequisite))
            : entry.method === "browsingContext.getTree"
            ? Effect.succeed({ contexts: [{ context: "P1" }] })
            : next
        // The close fails with the prerequisite's error, and its command is never started
        const result = yield* Effect.exit(Contexts.closePage(state, target.id, { runBeforeUnload: false }))
        yield* command
        // Without a confirmed spare tab Firefox can acknowledge this close without destroying the page.
        assert.deepStrictEqual(sent.filter((entry) => entry.method === "browsingContext.close"), [])
        assert.isTrue(Exit.isFailure(result))
        assert.strictEqual(target.closing, undefined)
      }))
  }

  it.effect("restores a context after interrupted removal without replacing the interruption", () =>
    Effect.gen(function*() {
      const { sent, session, state } = yield* make()
      const context = yield* Contexts.createUserContext(state, options)
      const lifetime = yield* Scope.make()
      yield* declare(state, { _tag: "UserContext", context }, 1100, lifetime)
      const removing = yield* Deferred.make<void>()
      session.around = (entry, next) =>
        entry.method === "browser.removeUserContext"
          ? Deferred.succeed(removing, undefined).pipe(Effect.andThen(Effect.never)) :
          next
      const removal = yield* Contexts.removeUserContext(state, context).pipe(Effect.forkChild)
      yield* Deferred.await(removing)
      yield* Scope.close(lifetime, Exit.void)
      sent.length = 0
      yield* Fiber.interrupt(removal)
      const result = yield* Fiber.await(removal)
      assert.isTrue(Exit.hasInterrupts(result))
      assert.isFalse(state.contexts.get(context)!.removing)
      assert.deepStrictEqual(widthsFor(sent, (params) => params.userContexts?.includes("U1") === true), [null])
    }))

  it.effect("resets a released viewport when Firefox refuses removal as the connection closes", () =>
    Effect.gen(function*() {
      const made = yield* make()
      const { sent, session } = made
      const connection = yield* Scope.make()
      const state = {
        ...made.state,
        options: { ...made.state.options, ownership: "attached" as const },
        cleanupScope: connection
      }
      const context = yield* Contexts.createUserContext(state, options)
      made.page("P1", "U1" as BrowserBidi.UserContext)
      const lifetime = yield* Scope.make()
      yield* declare(state, { _tag: "UserContext", context }, 1100, lifetime)
      const removing = yield* Deferred.make<void>()
      const answer = yield* Deferred.make<void>()
      session.rejects = (entry) => entry.method === "browser.removeUserContext"
      session.around = (entry, next) =>
        entry.method === "browser.removeUserContext"
          ? Deferred.succeed(removing, undefined).pipe(Effect.andThen(Deferred.await(answer)), Effect.andThen(next))
          : next
      const removal = yield* Contexts.removeUserContext(state, context).pipe(Effect.exit, Effect.forkChild)
      yield* Deferred.await(removing)
      // Released while the context is being removed, so its write is skipped
      yield* Scope.close(lifetime, Exit.void)
      sent.length = 0
      // The connection is closing but its transport still answers until the session ends.
      yield* Scope.addFinalizer(
        connection,
        Deferred.succeed(answer, undefined).pipe(Effect.andThen(Fiber.await(removal)))
      )
      yield* Scope.close(connection, Exit.void)
      assert.isTrue(Exit.isFailure(yield* Fiber.join(removal)))
      // The context lives on, and must not keep the viewport nothing declares any more
      assert.deepStrictEqual(widthsFor(sent, (params) => params.userContexts?.includes("U1") === true), [null])
    }))

  it.effect("sends nothing more for a removal interrupted by the connection closing", () =>
    Effect.gen(function*() {
      const made = yield* make()
      const { sent, session } = made
      const connection = yield* Scope.make()
      const state = { ...made.state, cleanupScope: connection }
      const context = yield* Contexts.createUserContext(state, options)
      const removing = yield* Deferred.make<void>()
      session.around = (entry, next) =>
        entry.method === "browser.removeUserContext"
          ? Deferred.succeed(removing, undefined).pipe(Effect.andThen(Effect.never)) :
          next
      const removal = yield* Contexts.removeUserContext(state, context).pipe(Effect.forkChild)
      yield* Deferred.await(removing)
      sent.length = 0
      // As the connection's scope closes: closed first, then what was forked in it is interrupted
      yield* Scope.close(connection, Exit.void)
      yield* Fiber.interrupt(removal)
      assert.deepStrictEqual(sent, [])
    }))

  it.effect("closes a context's declarations on a silent browser within five seconds each", () =>
    Effect.gen(function*() {
      const { sent, session, state } = yield* make()
      const context = yield* Contexts.createUserContext(state, options)
      const scope: Adapter.DeclarationScope = { _tag: "UserContext", context }
      const declarations: ReadonlyArray<Adapter.Declaration> = [
        { _tag: "Challenges" },
        { _tag: "Downloads", behavior: { _tag: "Allow", directory: "/downloads" } },
        {
          _tag: "Override",
          override: { _tag: "UserAgent", userAgent: "quiet", platform: Option.none(), clientHints: Option.none() }
        },
        { _tag: "Override", override: { _tag: "Locale", locale: "fr" } },
        viewport(800)
      ]
      const lifetime = yield* Scope.make()
      for (const declaration of declarations) {
        yield* Declare.declare(state, scope, declaration).pipe(Scope.provide(lifetime))
      }
      session.around = () => Effect.never
      sent.length = 0
      const clock = BrowserClock.fromClock(yield* Clock.Clock)
      const closing = yield* Scope.close(lifetime, Exit.void).pipe(
        Effect.provideService(BrowserClock.CurrentClock, clock),
        Effect.forkChild({ startImmediately: true })
      )
      yield* TestClock.adjust(Duration.seconds(5 * declarations.length))
      assert.isDefined(closing.pollUnsafe(), "the context's declarations are still closing")
      assert.sameMembers(sent.map((entry) => entry.method), [
        "network.removeIntercept",
        "browser.setDownloadBehavior",
        "emulation.setUserAgentOverride",
        "emulation.setLocaleOverride",
        "browsingContext.setViewport"
      ])
    }))

  for (const failure of ["rejected", "timeout"] as const) {
    it.effect(`preserves a removal rejection when viewport recovery ${failure}`, () =>
      Effect.gen(function*() {
        const { session, state } = yield* make()
        const context = yield* Contexts.createUserContext(state, options)
        const clock = BrowserClock.fromClock(yield* Clock.Clock)
        let unconfirmed = 0
        const restoring = yield* Deferred.make<void>()
        session.rejects = (entry) =>
          entry.method === "browser.removeUserContext" ||
          (failure === "rejected" && entry.method === "browsingContext.setViewport")
        session.around = (entry, next) =>
          entry.method === "browsingContext.setViewport" && failure === "timeout"
            ? Deferred.succeed(restoring, undefined).pipe(Effect.andThen(Effect.never)) :
            next
        yield* Effect.gen(function*() {
          const removal = yield* Contexts.removeUserContext(state, context).pipe(Effect.exit, Effect.forkChild)
          if (failure === "timeout") {
            yield* Deferred.await(restoring)
            yield* TestClock.adjust("5 seconds")
          }
          const result = yield* Fiber.join(removal)
          const error = Option.getOrThrow(Exit.findErrorOption(result))
          assert.strictEqual(error.reason._tag, "Protocol")
          if (error.reason._tag === "Protocol") {
            assert.strictEqual(error.reason.error.reason._tag, "Rejected")
            if (error.reason.error.reason._tag === "Rejected") {
              assert.strictEqual(error.reason.error.reason.method, "browser.removeUserContext")
            }
          }
          assert.strictEqual(unconfirmed, 1)
          assert.isFalse(state.contexts.get(context)!.removing)
        }).pipe(
          Effect.provideService(BrowserClock.CurrentClock, clock),
          Effect.provideService(DeclarationCleanup.Unconfirmed, () => {
            unconfirmed++
          })
        )
      }))
  }

  it.effect("returns a removal error at an expired operation while recovery remains connection-owned", () =>
    Effect.gen(function*() {
      const { session, state } = yield* make()
      const context = yield* Contexts.createUserContext(state, options)
      const clock = BrowserClock.fromClock(yield* Clock.Clock)
      const removing = yield* Deferred.make<void>()
      const answer = yield* Deferred.make<void>()
      const restoring = yield* Deferred.make<void>()
      const returned = yield* Deferred.make<void>()
      const order: Array<string> = []
      session.rejects = (entry) => entry.method === "browser.removeUserContext"
      session.around = (entry, next) =>
        entry.method === "browser.removeUserContext"
          ? Deferred.succeed(removing, undefined).pipe(Effect.andThen(Deferred.await(answer)), Effect.andThen(next))
          : entry.method === "browsingContext.setViewport"
          ? Deferred.succeed(restoring, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.ensuring(Effect.sync(() => {
              order.push("recovery")
            }))
          )
          : next
      yield* Effect.gen(function*() {
        const removal = yield* Contexts.removeUserContext(state, context).pipe(
          Operation.named("Test.removeRecovery"),
          Deadline.within("10 millis"),
          Effect.onExit(() =>
            Effect.sync(() => {
              order.push("caller")
            }).pipe(Effect.andThen(Deferred.succeed(returned, undefined)))
          ),
          Effect.exit,
          Effect.forkChild
        )
        yield* Deferred.await(removing)
        yield* TestClock.adjust("10 millis")
        yield* Deferred.succeed(answer, undefined)
        yield* Deferred.await(restoring)
        yield* Deferred.await(returned)
        assert.deepStrictEqual(order, ["caller"])
        const error = Option.getOrThrow(Exit.findErrorOption(yield* Fiber.join(removal)))
        assert(error._tag === "AdapterError", String(error))
        assert.strictEqual(error.reason._tag, "Protocol")
        yield* TestClock.adjust("5 seconds")
        assert.deepStrictEqual(order, ["caller", "recovery"])
      }).pipe(Effect.provideService(BrowserClock.CurrentClock, clock))
    }))

  it.effect("preserves install errors on active contexts", () =>
    Effect.gen(function*() {
      const { session, state } = yield* make()
      session.rejects = (entry) => entry.method === "browsingContext.setViewport"
      const result = yield* Effect.exit(
        declare(state, { _tag: "UserContext", context: state.defaultContext }, 1000, yield* Scope.make())
      )
      assert.isTrue(Exit.isFailure(result))
    }))

  it.effect("bounds each release target and continues after a command never replies", () =>
    Effect.gen(function*() {
      const { page, sent, session, state } = yield* make()
      const clock = BrowserClock.fromClock(yield* Clock.Clock)
      const stuck = yield* Deferred.make<void>()
      let unconfirmed = 0
      yield* Effect.gen(function*() {
        const first = page("P1")
        const second = page("P2")
        yield* declare(state, { _tag: "Page", page: first.id }, 640, yield* Scope.make())
        yield* declare(state, { _tag: "Page", page: second.id }, 700, yield* Scope.make())
        const lifetime = yield* Scope.make()
        yield* declare(state, { _tag: "UserContext", context: state.defaultContext }, 1000, lifetime)
        sent.length = 0
        session.around = (entry, next) =>
          entry.method === "browsingContext.setViewport" && entry.params.context === "P1"
            ? Deferred.succeed(stuck, undefined).pipe(Effect.andThen(Effect.never))
            : next
        const closing = yield* Scope.close(lifetime, Exit.void).pipe(
          Effect.provideService(DeclarationCleanup.Unconfirmed, () => {
            unconfirmed++
          }),
          Effect.forkChild
        )
        yield* Deferred.await(stuck)
        yield* TestClock.adjust("5 seconds")
        yield* Fiber.join(closing)
        assert.deepStrictEqual(widthsFor(sent, (params) => params.context === "P2"), [700])
        assert.strictEqual(unconfirmed, 1)
      }).pipe(
        Effect.provideService(BrowserClock.CurrentClock, clock),
        Effect.provideService(DeclarationCleanup.Unconfirmed, () => {
          unconfirmed++
        })
      )
    }))

  it.effect("keeps an ended-session rollback quiet and preserves the install error", () =>
    Effect.gen(function*() {
      const { session, state } = yield* make()
      let unconfirmed = 0
      session.rejects = (entry) => entry.method === "browsingContext.setViewport"
      session.around = (entry, next) =>
        entry.method === "browser.removeUserContext"
          ? Effect.fail(new Protocol.ProtocolError({ reason: new Protocol.SessionEnded({ why: "connectionLost" }) }))
          : next
      const result = yield* Effect.exit(Contexts.createUserContext(state, options)).pipe(
        Effect.provideService(DeclarationCleanup.Unconfirmed, () => {
          unconfirmed++
        })
      )
      const error = Option.getOrThrow(Exit.findErrorOption(result))
      assert.strictEqual(error.reason._tag, "Protocol")
      if (error.reason._tag === "Protocol") assert.strictEqual(error.reason.error.reason._tag, "Rejected")
      assert.strictEqual(unconfirmed, 0)
    }))

  it.effect("returns an expired scoped declaration before its connection-owned cleanup finishes", () =>
    Effect.gen(function*() {
      const { page, session, state } = yield* make()
      const target = page("P1")
      const clock = BrowserClock.fromClock(yield* Clock.Clock)
      const installed = yield* Deferred.make<void>()
      const cleaning = yield* Deferred.make<void>()
      const order: Array<string> = []
      session.around = (entry, next) =>
        entry.method !== "browsingContext.setViewport" ?
          next
          : entry.params.viewport === null
          ? Deferred.succeed(cleaning, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.ensuring(Effect.sync(() => {
              order.push("cleanup")
            }))
          )
          : Deferred.succeed(installed, undefined).pipe(Effect.andThen(Effect.never))
      const adapter = Bounded.make({
        declare: (scope: Adapter.DeclarationScope, declaration: Adapter.Declaration) =>
          Declare.declare(state, scope, declaration)
      } as unknown as Adapter.AdapterConnection)
      yield* Effect.gen(function*() {
        const waiting = yield* Effect.scoped(adapter.declare({ _tag: "Page", page: target.id }, viewport(640))).pipe(
          Operation.named("Test.scopedViewport"),
          Deadline.within("10 millis"),
          Effect.onExit(() =>
            Effect.sync(() => {
              order.push("caller")
            })
          ),
          Effect.exit,
          Effect.forkChild
        )
        yield* Deferred.await(installed)
        yield* TestClock.adjust("10 millis")
        yield* Deferred.await(cleaning)
        yield* TestClock.adjust("5 seconds")
        const result = yield* Fiber.join(waiting)
        assert.isTrue(Deadline.isTimeout(Option.getOrThrow(Exit.findErrorOption(result))))
        assert.deepStrictEqual(order, ["caller", "cleanup"])
        assert.lengthOf(state.registry.all(), 0)
      }).pipe(Effect.provideService(BrowserClock.CurrentClock, clock))
    }))
})

it.effect("fails a page's declaration as gone when Firefox refuses its command because the page closed", () =>
  Effect.gen(function*() {
    const { state, session, page } = yield* make()
    const closing = page("closing")
    session.rejects = (entry) => entry.method === "network.setExtraHeaders"
    const failure = yield* Declare.declare(
      state,
      { _tag: "Page", page: closing.id },
      { _tag: "Override", override: { _tag: "ExtraHeaders", headers: { "x-gone": "yes" } } }
    ).pipe(Effect.flip)
    assert.strictEqual((failure as Adapter.AdapterError).reason?._tag, "Gone", String(failure))
  }).pipe(Effect.scoped))

for (const closed of [true, false]) {
  const name = closed
    ? "declares a context's route while another page closes"
    : "fails a context's route that a live page refuses"
  it.effect(name, () =>
    Effect.gen(function*() {
      const { state, sent, session, page } = yield* make()
      const context = yield* Contexts.createUserContext(state, options)
      // A page of the default context wants the cache the new route has the session bypass, so is set on its own
      page("closing")
      session.rejects = (entry) =>
        entry.method === "network.setCacheBehavior" &&
        (entry.params as { readonly contexts?: ReadonlyArray<string> }).contexts?.includes("closing") === true
      if (!closed) {
        session.around = (entry, next) =>
          next.pipe(Effect.mapError(() =>
            new Protocol.ProtocolError({
              reason: new Protocol.Rejected({
                method: entry.method,
                reason: "InvalidArgument",
                code: "invalid argument",
                description: "no"
              })
            })
          ))
      }
      const exit = yield* Declare.declare(
        state,
        { _tag: "UserContext", context },
        { _tag: "Intercept", patterns: ["https://example.test/*"], phases: ["response"] }
      ).pipe(Effect.exit)
      assert.isTrue(sent.some((entry) => entry.method === "network.setCacheBehavior" && "contexts" in entry.params!))
      assert.strictEqual(Exit.isSuccess(exit), closed, String(exit))
    }).pipe(Effect.scoped))
}

it.effect("fails a page route as gone when its own cache command finds no page", () =>
  Effect.gen(function*() {
    const { state, session, page, sent } = yield* make()
    const closing = page("closing")
    session.rejects = (entry) => entry.method === "network.setCacheBehavior" && "contexts" in entry.params
    const exit = yield* Declare.declare(
      state,
      { _tag: "Page", page: closing.id },
      { _tag: "Intercept", patterns: ["https://example.test/*"], phases: ["response"] }
    ).pipe(Effect.exit)
    assert.isTrue(sent.some(session.rejects))
    assert.strictEqual(Option.getOrUndefined(Exit.findErrorOption(exit))?.reason._tag, "Gone")
  }).pipe(Effect.scoped))

for (const kind of ["viewport", "preload", "bridge preload"] as const) {
  for (const closed of [true, false]) {
    it.effect(`reapplies a ${kind} to a page that ${closed ? "closes" : "refuses while live"} during another declaration`, () =>
      Effect.gen(function*() {
        const { state, session, page } = yield* make()
        const first = page("first")
        const second = page("second")
        const setting: Adapter.Declaration = kind === "viewport" ? viewport(640) : kind === "preload" ? script : {
          ...script,
          hostBridge: {
            name: "bridge",
            token: "token",
            scope: yield* Effect.scope,
            captured: () => Effect.void,
            receive: () => false,
            ended: () => {},
            failed: () => {}
          }
        }
        state.registry.add({ _tag: "Page", page: first.id }, setting, state.ids.registration())
        let refused = false
        session.around = (entry, next) => {
          const matches = kind === "viewport" ?
            entry.params?.context === "first" :
            entry.method === "script.addPreloadScript" &&
            (entry.params as { contexts?: Array<string> }).contexts?.includes("first")
          if (!matches || refused) return next
          refused = true
          if (closed) {
            Tree.removeNavigable(state, first, new Target.PageClosed({ by: "command" }), "test")
            return Effect.fail(rejected(entry.method))
          }
          return Effect.fail(
            new Protocol.ProtocolError({
              reason: new Protocol.Rejected({
                method: entry.method,
                reason: "InvalidArgument",
                code: "invalid argument",
                description: "refused"
              })
            })
          )
        }
        const exit = yield* (kind === "viewport"
          ? Declare.declare(state, { _tag: "UserContext", context: state.defaultContext }, viewport(800))
          : Declare.declare(state, { _tag: "Page", page: second.id }, script)).pipe(Effect.exit)
        assert.isTrue(refused)
        assert.strictEqual(Exit.isSuccess(exit), closed, String(exit))
        if (kind !== "viewport" && Exit.isSuccess(exit)) {
          assert.isTrue(state.preloads.some((entry) => entry.declaration === exit.value))
        }
      }).pipe(Effect.scoped))
  }
}
