/** Taking a declaration back on stock WebKit, from a page that may answer no command. */
import { assert, describe, it } from "@effect/vitest"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Logger from "effect/Logger"
import * as Option from "effect/Option"
import * as Scope from "effect/Scope"
import * as SubscriptionRef from "effect/SubscriptionRef"
import * as Deadline from "../src/Deadline.ts"
import type * as Adapter from "../src/internal/adapter.ts"
import * as Kit from "../src/internal/adapterKit.ts"
import * as Declarations from "../src/internal/declarations.ts"
import * as Operation from "../src/internal/operation.ts"
import * as ProtocolClient from "../src/internal/protocolClient.ts"
import * as Declare from "../src/internal/webkitAdapter/declare.ts"
import type * as State from "../src/internal/webkitAdapter/state.ts"
import type * as MonotonicInstant from "../src/MonotonicInstant.ts"
import * as Protocol from "../src/protocol/Protocol.ts"

type Send = (method: string) => Effect.Effect<unknown, Protocol.ProtocolError>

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
  const session = {
    send: (command: Protocol.Command<string, unknown, unknown>) =>
      Effect.suspend(() => {
        sent.push(command.method)
        return send(command.method)
      })
  }
  const target = { session, ended: false, intercepts: [] } as unknown as State.TargetEntry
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
        Object.assign(state, { cleanupScope: yield* Effect.scope, pageClosing: () => true })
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
        Object.assign(state, { cleanupScope: yield* Effect.scope, pageClosing: () => true })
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
      Object.assign(state, { cleanupScope: yield* Effect.scope, pageClosing: () => false })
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
