/** Taking a declaration back on stock WebKit, from a page that may answer no command. */
import { assert, describe, it } from "@effect/vitest"
import * as Clock from "effect/Clock"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Logger from "effect/Logger"
import * as Option from "effect/Option"
import * as Scope from "effect/Scope"
import * as SubscriptionRef from "effect/SubscriptionRef"
import { TestClock } from "effect/testing"
import * as Deadline from "../src/Deadline.ts"
import type * as Adapter from "../src/internal/adapter.ts"
import * as Kit from "../src/internal/adapterKit.ts"
import * as BrowserClock from "../src/internal/browserClock.ts"
import * as Declarations from "../src/internal/declarations.ts"
import type * as Model from "../src/internal/model.ts"
import * as Operation from "../src/internal/operation.ts"
import * as Ownership from "../src/internal/ownership.ts"
import * as ProtocolClient from "../src/internal/protocolClient.ts"
import * as Readable from "../src/internal/readable.ts"
import * as Declare from "../src/internal/webkitAdapter/declare.ts"
import * as Network from "../src/internal/webkitAdapter/network.ts"
import * as Obligations from "../src/internal/webkitAdapter/obligations.ts"
import * as State from "../src/internal/webkitAdapter/state.ts"
import type * as MonotonicInstant from "../src/MonotonicInstant.ts"
import * as Protocol from "../src/protocol/Protocol.ts"

type Send = (method: string, params?: unknown) => Effect.Effect<unknown, Protocol.ProtocolError>

const headers: Adapter.Declaration = {
  _tag: "Override",
  override: { _tag: "ExtraHeaders", headers: { "x-release": "yes" } }
}

/** Waits as the fact buffer does: until the check finds something. */
const waitFor = <A>(check: () => A | undefined): Effect.Effect<A> =>
  Effect.suspend(() => {
    const found = check()
    return found === undefined ? Effect.andThen(Effect.yieldNow, waitFor(check)) : Effect.succeed(found)
  })

const settle = Effect.forEach(Array.from({ length: 20 }), () => Effect.yieldNow, { discard: true })

const make = (send: Send = () => Effect.succeed({})) => {
  const ids = Kit.makeIds()
  const context = { id: ids.userContext() } as State.ContextEntry
  const sent: Array<string> = []
  const write = (command: Protocol.Command<string, unknown, unknown>) => {
    sent.push(command.method)
    return send(command.method, command.params)
  }
  const session = {
    send: (command: Protocol.Command<string, unknown, unknown>) => Effect.suspend(() => write(command)),
    // Written at once, its reply awaited apart
    start: (command: Protocol.Command<string, unknown, unknown>) => Effect.sync(() => write(command))
  }
  const target = {
    session,
    ended: false,
    intercepts: new Map(),
    interceptionEnabled: false
  } as unknown as State.TargetEntry
  const page = { id: ids.navigable(), context, target, ended: false } as unknown as State.PageEntry
  Object.assign(target, { page })
  const realm = { world: { _tag: "Main" }, ended: false, contextId: 1, session }
  const state = {
    ids,
    registry: Declarations.make(),
    pages: new Map([[page.id, page]]),
    endedPages: new Map(),
    contexts: new Map([[context.id, context]]),
    frames: new Map([["main", { page, removed: false, document: { realms: [realm] } }]]),
    automation: {},
    cleanupScope: Effect.runSync(Scope.make()),
    pausedRequests: new Map(),
    errorPageFor: new Map(),
    obligations: new Map(),
    buffer: { waitFor },
    capabilities: Effect.runSync(SubscriptionRef.make({ entries: [] }))
  } as unknown as State.State
  const scope: Adapter.DeclarationScope = { _tag: "Page", page: page.id }
  /** A dialog open on a page, as the adapter keeps one. */
  const dialogOn = (on: State.PageEntry) => {
    const id = ids.obligation()
    state.obligations.set(id, { _tag: "Prompt", id, page: on } as State.ObligationEntry)
    on.dialog = id
  }
  return { state, page, context, scope, sent, dialogOn }
}

/** The model's wait for a release, over a page whose scope is closing, or one that stays open. */
const closingWait = Effect.fnUntraced(function*(stays: "closing" | "open" = "closing") {
  const ownership = yield* Ownership.make()
  const owner = yield* Scope.make()
  if (stays === "closing") yield* Scope.close(owner, Exit.void)
  const page = {
    contextEntry: {},
    state: { getUnsafe: () => ({ owner: Option.some(owner) }) }
  } as unknown as Model.PageEntry
  const wait: Adapter.ClosingWait = (_, release, held) => ownership.whileAnswering([page], release, held)
  return wait
})

const route: Adapter.Declaration = { _tag: "Intercept", patterns: ["*/a"], phases: ["request"] }

/**
 * An inspector's interception, which takes each command as it's written and refuses a second enable, as WebKit does.
 * While it is held, no reply comes.
 */
const inspector = () => {
  const held = { replies: undefined as Deferred.Deferred<void> | undefined }
  const has = { enabled: false, patterns: 0 }
  const disabled = { times: 0 }
  const send: Send = (method) => {
    const refused = method === "Network.setInterceptionEnabled" && has.enabled && enabling
    if (method === "Network.setInterceptionEnabled") {
      has.enabled = enabling
      if (!enabling) disabled.times++
    }
    if (method === "Network.addInterception") has.patterns++
    if (method === "Network.removeInterception") has.patterns--
    const reply = refused
      ? Effect.fail(
        new Protocol.ProtocolError({
          reason: new Protocol.Rejected({
            method,
            reason: "Unrecognized",
            code: -32000,
            description: "Interception already enabled"
          })
        })
      )
      : Effect.succeed({})
    const gate = held.replies
    return gate === undefined ? reply : Effect.andThen(Deferred.await(gate), reply)
  }
  let enabling = false
  return {
    held,
    has,
    disabled,
    send: (method: string, params?: unknown) => {
      enabling = (params as { readonly enabled?: boolean } | undefined)?.enabled === true
      return send(method)
    }
  }
}

describe("WebKit interception declarations", () => {
  it.effect("registers a route again after its first registration was cut off", () =>
    Effect.gen(function*() {
      const webkit = inspector()
      const { state, scope } = make(webkit.send)
      Object.assign(state, { cleanupScope: yield* Effect.scope })
      const replies = yield* Deferred.make<void>()
      webkit.held.replies = replies
      const first = yield* Scope.make()
      const declaring = yield* Declare.declare(state, scope, route).pipe(Scope.provide(first), Effect.forkChild)
      yield* settle
      yield* Fiber.interrupt(declaring)
      const closing = yield* Scope.close(first, Exit.void).pipe(Effect.forkChild)
      yield* settle
      webkit.held.replies = undefined
      yield* Deferred.succeed(replies, undefined)
      yield* Fiber.join(closing)
      yield* Declare.declare(state, scope, route).pipe(Scope.provide(yield* Scope.make()))
      assert.deepStrictEqual(webkit.has, { enabled: true, patterns: 1 })
    }).pipe(Effect.scoped))

  it.effect("adds a route while interception stays enabled for a paused request", () =>
    Effect.gen(function*() {
      const webkit = inspector()
      const { state, scope } = make(webkit.send)
      const first = yield* Scope.make()
      yield* Declare.declare(state, scope, route).pipe(Scope.provide(first))
      const target = [...state.pages.values()][0]!.target!
      state.pausedRequests.set(target, 1)
      yield* Scope.close(first, Exit.void)
      assert.deepStrictEqual(webkit.has, { enabled: true, patterns: 0 })
      yield* Declare.declare(state, scope, route).pipe(Scope.provide(yield* Scope.make()))
      assert.deepStrictEqual(webkit.has, { enabled: true, patterns: 1 })
    }))

  it.effect("leaves interception enabled for a request paused before its removal is answered", () =>
    Effect.gen(function*() {
      const webkit = inspector()
      const { state, scope } = make(webkit.send)
      Object.assign(state, { cleanupScope: yield* Effect.scope })
      const first = yield* Scope.make()
      yield* Declare.declare(state, scope, route).pipe(Scope.provide(first))
      const replies = yield* Deferred.make<void>()
      webkit.held.replies = replies
      const closing = yield* Scope.close(first, Exit.void).pipe(Effect.forkChild)
      yield* settle
      state.pausedRequests.set([...state.pages.values()][0]!.target!, 1)
      yield* Deferred.succeed(replies, undefined)
      yield* Fiber.join(closing)
      assert.strictEqual(webkit.disabled.times, 0)
    }).pipe(Effect.scoped))

  it.effect("leaves interception enabled for a route declared once its removal is answered", () =>
    Effect.gen(function*() {
      const webkit = inspector()
      const { state, scope } = make(webkit.send)
      Object.assign(state, { cleanupScope: yield* Effect.scope })
      const first = yield* Scope.make()
      yield* Declare.declare(state, scope, route).pipe(Scope.provide(first))
      const replies = yield* Deferred.make<void>()
      webkit.held.replies = replies
      const closing = yield* Scope.close(first, Exit.void).pipe(Effect.forkChild)
      yield* settle
      // Holds the target's permit, so the route is registered before anything more is decided
      const lock = [...state.pages.values()][0]!.target!.interceptLock!
      yield* lock.take(1)
      webkit.held.replies = undefined
      yield* Deferred.succeed(replies, undefined)
      yield* settle
      const declaring = yield* Declare.declare(state, scope, route).pipe(
        Scope.provide(yield* Scope.make()),
        Effect.forkChild
      )
      yield* settle
      yield* lock.release(1)
      yield* Fiber.join(closing)
      yield* Fiber.join(declaring)
      assert.strictEqual(webkit.disabled.times, 0)
      assert.deepStrictEqual(webkit.has, { enabled: true, patterns: 1 })
    }).pipe(Effect.scoped))

  it.effect("leaves disabling to the reconciliation that wrote the last removal", () =>
    Effect.gen(function*() {
      const webkit = inspector()
      const { state, scope } = make(webkit.send)
      Object.assign(state, { cleanupScope: yield* Effect.scope })
      const first = yield* Scope.make()
      const second = yield* Scope.make()
      yield* Declare.declare(state, scope, route).pipe(Scope.provide(first))
      yield* Declare.declare(state, scope, { ...route, patterns: ["*/b"] }).pipe(Scope.provide(second))
      const earlier = yield* Deferred.make<void>()
      const later = yield* Deferred.make<void>()
      webkit.held.replies = earlier
      const closingFirst = yield* Scope.close(first, Exit.void).pipe(Effect.forkChild)
      yield* settle
      webkit.held.replies = later
      const closingSecond = yield* Scope.close(second, Exit.void).pipe(Effect.forkChild)
      yield* settle
      webkit.held.replies = undefined
      yield* Deferred.succeed(earlier, undefined)
      yield* Fiber.join(closingFirst)
      // A request paused by the second pattern may still be on its way
      assert.strictEqual(webkit.disabled.times, 0)
      yield* Deferred.succeed(later, undefined)
      yield* Fiber.join(closingSecond)
      assert.strictEqual(webkit.disabled.times, 1)
    }).pipe(Effect.scoped))

  it.effect("adds a route again after its removal was refused as missing", () =>
    Effect.gen(function*() {
      const webkit = inspector()
      const { state, scope } = make((method, params) =>
        method === "Network.removeInterception"
          ? Effect.fail(
            new Protocol.ProtocolError({
              reason: new Protocol.Rejected({
                method,
                reason: "Unrecognized",
                code: -32000,
                description: "Missing intercept for given url, given isRegex, and given stage"
              })
            })
          )
          : webkit.send(method, params)
      )
      Object.assign(state, { cleanupScope: yield* Effect.scope })
      const first = yield* Scope.make()
      yield* Declare.declare(state, scope, route).pipe(Scope.provide(first))
      // The inspector no longer has the pattern
      webkit.has.patterns = 0
      yield* Scope.close(first, Exit.void)
      yield* Declare.declare(state, scope, route).pipe(Scope.provide(yield* Scope.make()))
      assert.deepStrictEqual(webkit.has, { enabled: true, patterns: 1 })
    }).pipe(Effect.scoped))

  it.effect("does not restore a pattern on an old refusal after sending a newer removal", () =>
    Effect.gen(function*() {
      const webkit = inspector()
      const refused = yield* Deferred.make<void>()
      const replies = yield* Deferred.make<void>()
      const { state, scope, sent } = make((method, params) => {
        if (method === "Network.removeInterception" && webkit.has.patterns === 0) {
          return Deferred.await(refused).pipe(Effect.andThen(Effect.fail(
            new Protocol.ProtocolError({
              reason: new Protocol.Rejected({
                method,
                reason: "Unrecognized",
                code: -32000,
                description: "Missing intercept for given url, given isRegex, and given stage"
              })
            })
          )))
        }
        return webkit.send(method, params)
      })
      Object.assign(state, { cleanupScope: yield* Effect.scope })
      const first = yield* Scope.make()
      yield* Declare.declare(state, scope, route).pipe(Scope.provide(first))
      // The inspector reports the pattern missing. Its answer is still in flight when the route is replaced.
      webkit.has.patterns = 0
      const closingFirst = yield* Scope.close(first, Exit.void).pipe(Effect.forkChild)
      yield* settle
      webkit.held.replies = replies
      const second = yield* Scope.make()
      const replacing = yield* Declare.declare(state, scope, route).pipe(Scope.provide(second), Effect.forkChild)
      yield* settle
      yield* Fiber.interrupt(replacing)
      const closingSecond = yield* Scope.close(second, Exit.void).pipe(Effect.forkChild)
      yield* settle
      assert.deepStrictEqual(sent.slice(-3), [
        "Network.removeInterception",
        "Network.addInterception",
        "Network.removeInterception"
      ])
      yield* Deferred.succeed(refused, undefined)
      yield* Fiber.join(closingFirst)
      webkit.held.replies = undefined
      yield* Deferred.succeed(replies, undefined)
      yield* Fiber.join(closingSecond)
      yield* Declare.declare(state, scope, route)
      assert.deepStrictEqual(webkit.has, { enabled: true, patterns: 1 })
    }).pipe(Effect.scoped))

  it.effect("adds a route again while its removal is unanswered", () =>
    Effect.gen(function*() {
      const webkit = inspector()
      const { state, scope } = make(webkit.send)
      Object.assign(state, { cleanupScope: yield* Effect.scope })
      const first = yield* Scope.make()
      yield* Declare.declare(state, scope, route).pipe(Scope.provide(first))
      const replies = yield* Deferred.make<void>()
      webkit.held.replies = replies
      const closing = yield* Scope.close(first, Exit.void).pipe(Effect.forkChild)
      yield* settle
      const declaring = yield* Declare.declare(state, scope, route).pipe(
        Scope.provide(yield* Scope.make()),
        Effect.forkChild
      )
      yield* settle
      webkit.held.replies = undefined
      yield* Deferred.succeed(replies, undefined)
      yield* Fiber.join(closing)
      yield* Fiber.join(declaring)
      assert.deepStrictEqual(webkit.has, { enabled: true, patterns: 1 })
    }).pipe(Effect.scoped))
})

describe("WebKit declaration releases", () => {
  it.effect("sends no command to take back the file chooser request", () =>
    Effect.gen(function*() {
      const { state, scope, sent } = make()
      const declared = yield* Scope.make()
      yield* Declare.declare(state, scope, { _tag: "FileChooser" }).pipe(Scope.provide(declared))
      assert.deepStrictEqual(sent.splice(0), ["Runtime.evaluate"])
      yield* Scope.close(declared, Exit.void)
      assert.deepStrictEqual(sent, [])
      assert.strictEqual(state.registry.all().length, 0)
    }))

  for (const dialog of ["already open", "opening during the wait"] as const) {
    it.effect(`stops waiting on a closing page with a dialog ${dialog}`, () =>
      Effect.gen(function*() {
        let blocked = false
        const { state, page, scope, sent, dialogOn } = make(() => blocked ? Effect.never : Effect.succeed({}))
        Object.assign(state, { cleanupScope: yield* Effect.scope, closingWait: yield* closingWait() })
        const declared = yield* Scope.make()
        yield* Declare.declare(state, scope, headers).pipe(Scope.provide(declared))
        blocked = true
        if (dialog === "already open") dialogOn(page)
        const closing = yield* Scope.close(declared, Exit.void).pipe(Effect.forkChild)
        yield* settle
        if (dialog === "opening during the wait") {
          assert.isUndefined(closing.pollUnsafe())
          dialogOn(page)
          yield* settle
        }
        assert.isDefined(closing.pollUnsafe(), "the close still waits for the page's reply")
        assert.strictEqual(sent.length, 2, "the release was sent")
      }).pipe(Effect.scoped))
  }

  // A popup shares its opener's web process, so its dialog holds the opener's replies. Two pages Strider opened
  // don't share one
  const pairs = [
    { opened: "both pages", own: true, other: true },
    { opened: "only the closing page", own: true, other: false },
    { opened: "only the other page", own: false, other: true },
    { opened: "neither page", own: false, other: false }
  ]
  for (const { opened, own, other } of pairs) {
    const waits = own && other
    it.effect(`${waits ? "waits" : "stops waiting"} on a closing page while another shows a dialog, Strider having opened ${opened}`, () =>
      Effect.gen(function*() {
        const reply = yield* Deferred.make<unknown>()
        let blocked = false
        const { state, page, context, scope, dialogOn } = make(() =>
          blocked ? Deferred.await(reply) : Effect.succeed({})
        )
        Object.assign(state, { cleanupScope: yield* Effect.scope, closingWait: yield* closingWait() })
        page.openedByStrider = own
        const declared = yield* Scope.make()
        yield* Declare.declare(state, scope, headers).pipe(Scope.provide(declared))
        blocked = true
        dialogOn({ id: state.ids.navigable(), context, openedByStrider: other } as State.PageEntry)
        const closing = yield* Scope.close(declared, Exit.void).pipe(Effect.forkChild)
        yield* settle
        assert.strictEqual(closing.pollUnsafe() === undefined, waits)
        yield* Deferred.succeed(reply, {})
        yield* Fiber.join(closing)
      }).pipe(Effect.scoped))
  }

  for (const first of ["a declaration release", "a cleanup in the page's documents"] as const) {
    const next = first === "a declaration release" ? "a cleanup in the page's documents" : "a declaration release"
    it.effect(`doesn't wait for ${next} while ${first} is unanswered`, () =>
      Effect.gen(function*() {
        let blocked = false
        const { state, scope } = make(() => blocked ? Effect.never : Effect.succeed({}))
        const ownership = yield* Ownership.make().pipe(
          Effect.provideService(BrowserClock.CurrentClock, BrowserClock.fromClock(yield* Clock.Clock))
        )
        const owner = yield* Scope.make()
        yield* Scope.close(owner, Exit.void)
        const pageState = yield* SubscriptionRef.make({
          owner: Option.some(owner),
          navigating: [],
          dialog: Option.none()
        })
        const page = { contextEntry: {}, state: Readable.of(pageState) } as unknown as Model.PageEntry
        Object.assign(state, {
          cleanupScope: yield* Effect.scope,
          closingWait: ((_, release, held) => ownership.whileAnswering([page], release, held)) as Adapter.ClosingWait
        })
        const declared = yield* Scope.make()
        yield* Declare.declare(state, scope, headers).pipe(Scope.provide(declared))
        blocked = true
        const release = Scope.close(declared, Exit.void)
        const cleanup = ownership.inPage(page, Effect.never)
        const [one, other] = first === "a declaration release" ? [release, cleanup] : [cleanup, release]
        const waiting = yield* Effect.forkChild(one, { startImmediately: true })
        yield* settle
        yield* TestClock.adjust("2 seconds")
        yield* settle
        assert.isDefined(waiting.pollUnsafe())
        const following = yield* Effect.forkChild(other, { startImmediately: true })
        yield* settle
        assert.isDefined(following.pollUnsafe(), `${next} waited`)
      }).pipe(Effect.scoped))
  }

  it.effect("waits for a release only within the deadline of the operation closing its scope", () =>
    Effect.gen(function*() {
      const reply = yield* Deferred.make<unknown>()
      let blocked = false
      let answered = false
      const { state, scope } = make(() =>
        blocked
          ? Deferred.await(reply).pipe(Effect.tap(() => Effect.sync(() => answered = true)))
          : Effect.succeed({})
      )
      Object.assign(state, { cleanupScope: yield* Effect.scope })
      const declared = yield* Scope.make()
      yield* Declare.declare(state, scope, headers).pipe(Scope.provide(declared))
      blocked = true
      const closing = yield* Scope.close(declared, Exit.void).pipe(
        Operation.named("test"),
        Deadline.within(Duration.zero),
        Effect.forkChild
      )
      yield* settle
      assert.isDefined(closing.pollUnsafe(), "the close still waits for the page's reply")
      // The release runs on, and takes its reply
      yield* Deferred.succeed(reply, {})
      yield* settle
      assert.isTrue(answered)
    }).pipe(Effect.scoped))

  it.effect("waits for a page that stays open, dialog or not", () =>
    Effect.gen(function*() {
      const reply = yield* Deferred.make<unknown>()
      let blocked = false
      const { state, page, scope, dialogOn } = make(() => blocked ? Deferred.await(reply) : Effect.succeed({}))
      Object.assign(state, { cleanupScope: yield* Effect.scope, closingWait: yield* closingWait("open") })
      const declared = yield* Scope.make()
      yield* Declare.declare(state, scope, headers).pipe(Scope.provide(declared))
      blocked = true
      dialogOn(page)
      const closing = yield* Scope.close(declared, Exit.void).pipe(Effect.forkChild)
      yield* settle
      assert.isUndefined(closing.pollUnsafe())
      yield* Deferred.succeed(reply, {})
      yield* Fiber.join(closing)
    }).pipe(Effect.scoped))

  const settings: ReadonlyArray<[string, Adapter.Declaration]> = [
    ["a media setting", {
      _tag: "Override",
      override: { _tag: "Media", media: Option.none(), features: { "prefers-color-scheme": "dark" } }
    }],
    ["a route with two patterns", { _tag: "Intercept", patterns: ["*/a", "*/b"], phases: ["request"] }]
  ]
  for (const [setting, declaration] of settings) {
    it.effect(`takes back ${setting} after the declaring operation's deadline has passed`, () =>
      Effect.gen(function*() {
        let passed = false
        const answered: Array<string> = []
        // As the client does: a command whose deadline has passed gets no reply
        const { state, scope, sent } = make((method) =>
          Effect.flatMap(ProtocolClient.CommandDeadline, (deadline) => {
            if (passed && Option.isSome(deadline)) {
              return Effect.fail(
                new Protocol.ProtocolError({ reason: new Protocol.NoReply({ method, timeout: Duration.zero }) })
              )
            }
            answered.push(method)
            return Effect.succeed({})
          })
        )
        const declared = yield* Scope.make()
        yield* Declare.declare(state, scope, declaration).pipe(
          Scope.provide(declared),
          Effect.provideService(ProtocolClient.CommandDeadline, Option.some(0 as MonotonicInstant.MonotonicInstant))
        )
        const declaring = sent.splice(0).length
        answered.splice(0)
        passed = true
        yield* Scope.close(declared, Exit.void)
        assert.isAbove(declaring, 0)
        assert.isAbove(answered.length, 1, `only sent ${sent.join(", ")}`)
        assert.deepStrictEqual(answered, sent)
      }))
  }

  for (const ended of [false, true]) {
    it.effect(`${ended ? "doesn't report" : "reports"} a release that fails on a page that ${ended ? "ended" : "is open"}`, () =>
      Effect.gen(function*() {
        let failing = false
        const { state, page, scope } = make((method) => {
          if (!failing) return Effect.succeed({})
          if (ended) page.ended = true
          return Effect.fail(
            new Protocol.ProtocolError({
              reason: ended
                ? new Protocol.SessionEnded({ why: "targetDestroyed" })
                : new Protocol.Rejected({ method, reason: "InvalidArgument", code: -32000, description: "no" })
            })
          )
        })
        const logged: Array<unknown> = []
        const declared = yield* Scope.make()
        yield* Declare.declare(state, scope, headers).pipe(Scope.provide(declared))
        failing = true
        yield* Scope.close(declared, Exit.void).pipe(
          Effect.provideService(Logger.CurrentLoggers, new Set([Logger.make((entry) => logged.push(entry.message))]))
        )
        assert.strictEqual(logged.length, ended ? 0 : 1)
      }))
  }
})

describe("a paused request WebKit reports failed", () => {
  const paused = Effect.fnUntraced(function*(reply: Effect.Effect<object, Protocol.ProtocolError>) {
    const written = yield* Deferred.make<void>()
    const webkit = inspector()
    const world = make((method, params) => webkit.send(method, params))
    const facts: Array<Adapter.Fact> = []
    Object.assign(world.state, {
      cleanupScope: yield* Effect.scope,
      requests: new Map(),
      buffer: {
        waitFor,
        emit: (fact: Adapter.Fact) => void facts.push(fact),
        run: (step: () => void) => Effect.sync(step)
      }
    })
    const target = [...world.state.pages.values()][0]!.target!
    const session = target.session
    Object.assign(session, {
      send: (command: Protocol.Command<string, unknown, unknown>) =>
        command.method === "Network.interceptRequestWithError"
          ? Effect.sync(() => void world.sent.push(command.method)).pipe(
            Effect.andThen(Deferred.succeed(written, undefined)),
            Effect.andThen(reply)
          )
          : Effect.suspend(() => {
            world.sent.push(command.method)
            return webkit.send(command.method, command.params)
          })
    })
    const scope = yield* Scope.make()
    yield* Declare.declare(world.state, world.scope, route).pipe(Scope.provide(scope))
    const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
    const event = State.eventContext(world.state, session, target.page, target, undefined)
    handlers.apply("Network.requestIntercepted", {
      requestId: "R1",
      request: { url: "https://example.test/a", method: "GET", headers: {} }
    }, event)
    const [obligation] = [...world.state.obligations.values()]
    const fail = Effect.sync(() =>
      handlers.apply("Network.loadingFailed", {
        requestId: "R1",
        timestamp: 1,
        errorText: "cancelled",
        canceled: true
      }, event)
    )
    const resolve = Obligations.resolve(world.state, obligation!.id, { _tag: "Fail", error: "failed" })
    const ended = () => facts.flatMap((fact) => fact._tag === "ObligationEnded" ? [fact.reason] : [])
    return {
      id: obligation!.id,
      written,
      fail,
      resolve,
      ended,
      sent: world.sent,
      disabled: webkit.disabled,
      remove: Scope.close(scope, Exit.void)
    }
  })

  const refusal = (description: string) =>
    new Protocol.ProtocolError({
      reason: new Protocol.Rejected({
        method: "Network.interceptRequestWithError",
        reason: "Unrecognized",
        code: -32000,
        description
      })
    })

  const replies = [
    { name: "accepted", reply: Effect.succeed({}), exit: "resolved" },
    {
      name: "refused as not held",
      reply: Effect.fail(refusal("Unable to abort request, it has already been processed")),
      exit: "gone"
    },
    { name: "refused otherwise", reply: Effect.fail(refusal("Another refusal")), exit: "held" }
  ] as const

  for (const { exit: expected, name, reply } of replies) {
    for (const when of ["before", "during"] as const) {
      // WebKit accepts some answers for a request it has reported failed, so the answer's reply decides
      it.effect(`sends the answer once, ${name}, when the failure arrives ${when} it`, () =>
        Effect.gen(function*() {
          const gate = yield* Deferred.make<void>()
          const request = yield* paused(Deferred.await(gate).pipe(Effect.andThen(reply)))
          if (when === "before") yield* request.fail
          const answering = yield* Effect.forkChild(Effect.exit(request.resolve))
          yield* Deferred.await(request.written)
          if (when === "during") yield* request.fail
          yield* Deferred.succeed(gate, undefined)
          const exit = yield* Fiber.join(answering)
          assert.strictEqual(request.sent.filter((method) => method === "Network.interceptRequestWithError").length, 1)
          if (expected === "resolved") {
            assert.deepStrictEqual(exit, Exit.succeed(undefined))
            assert.deepStrictEqual(request.ended(), ["resolved"])
          } else if (expected === "gone") {
            assert.deepStrictEqual(exit, Exit.fail(Kit.ended({ _tag: "Obligation", id: request.id })))
            assert.deepStrictEqual(request.ended(), ["targetGone"])
          } else {
            assert.deepStrictEqual(exit, Exit.fail(Kit.protocolError(refusal("Another refusal"))))
            assert.deepStrictEqual(request.ended(), [])
          }
          // Interception goes off once nothing is held
          yield* request.remove
          assert.strictEqual(request.disabled.times, expected === "held" ? 0 : 1)
        }).pipe(Effect.scoped))
    }
  }
})
