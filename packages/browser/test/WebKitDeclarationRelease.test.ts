/** Taking a declaration back on stock WebKit, from a page that may answer no command. */
import { assert, describe, it } from "@effect/vitest"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Scope from "effect/Scope"
import * as SubscriptionRef from "effect/SubscriptionRef"
import type * as Adapter from "../src/internal/adapter.ts"
import * as Kit from "../src/internal/adapterKit.ts"
import * as Declarations from "../src/internal/declarations.ts"
import * as Declare from "../src/internal/webkitAdapter/declare.ts"
import type * as State from "../src/internal/webkitAdapter/state.ts"
import type * as Protocol from "../src/protocol/Protocol.ts"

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
    pausedRequests: new Map(),
    buffer: { waitFor },
    capabilities: Effect.runSync(SubscriptionRef.make({ entries: [] }))
  } as unknown as State.State
  const scope: Adapter.DeclarationScope = { _tag: "Page", page: page.id }
  return { state, page, scope, sent }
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
        const { state, page, scope, sent } = make(() => blocked ? Effect.never : Effect.succeed({}))
        Object.assign(state, { cleanupScope: yield* Effect.scope, pageClosing: () => true })
        const declared = yield* Scope.make()
        yield* Declare.declare(state, scope, headers).pipe(Scope.provide(declared))
        blocked = true
        if (dialog === "already open") page.dialog = state.ids.obligation()
        const closing = yield* Scope.close(declared, Exit.void).pipe(Effect.forkChild)
        yield* settle
        if (dialog === "opening during the wait") {
          assert.isUndefined(closing.pollUnsafe())
          page.dialog = state.ids.obligation()
          yield* settle
        }
        assert.isDefined(closing.pollUnsafe(), "the close still waits for the page's reply")
        assert.strictEqual(sent.length, 2, "the release was sent")
      }).pipe(Effect.scoped))
  }

  it.effect("waits for a page that stays open, dialog or not", () =>
    Effect.gen(function*() {
      const reply = yield* Deferred.make<unknown>()
      let blocked = false
      const { state, page, scope } = make(() => blocked ? Deferred.await(reply) : Effect.succeed({}))
      Object.assign(state, { cleanupScope: yield* Effect.scope, pageClosing: () => false })
      const declared = yield* Scope.make()
      yield* Declare.declare(state, scope, headers).pipe(Scope.provide(declared))
      blocked = true
      page.dialog = state.ids.obligation()
      const closing = yield* Scope.close(declared, Exit.void).pipe(Effect.forkChild)
      yield* settle
      assert.isUndefined(closing.pollUnsafe())
      yield* Deferred.succeed(reply, {})
      yield* Fiber.join(closing)
    }).pipe(Effect.scoped))
})
