/** A declaration on a page or context that has gone, or whose page closes before answering it. */
import { assert, describe, it } from "@effect/vitest"
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as SubscriptionRef from "effect/SubscriptionRef"
import type * as Adapter from "../src/internal/adapter.ts"
import * as Kit from "../src/internal/adapterKit.ts"
import * as Declarations from "../src/internal/declarations.ts"
import * as Declare from "../src/internal/webkitAdapter/declare.ts"
import type * as State from "../src/internal/webkitAdapter/state.ts"
import * as Protocol from "../src/protocol/Protocol.ts"
import * as Target from "../src/Target.ts"

const headers: Adapter.Declaration = {
  _tag: "Override",
  override: { _tag: "ExtraHeaders", headers: { "x-gone": "yes" } }
}

const make = () => {
  const ids = Kit.makeIds()
  const context = { id: ids.userContext() } as State.ContextEntry
  const state = {
    ids,
    registry: Declarations.make(),
    pages: new Map(),
    endedPages: new Map(),
    contexts: new Map([[context.id, context]]),
    capabilities: Effect.runSync(SubscriptionRef.make({ entries: [] }))
  } as unknown as State.State
  const sent: Array<string> = []
  const page = (send: (method: string) => Effect.Effect<unknown, Protocol.ProtocolError>) => {
    const session = {
      send: (command: Protocol.Command<string, unknown, unknown>) =>
        Effect.suspend(() => {
          sent.push(command.method)
          return send(command.method)
        })
    }
    const target = { session, ended: false } as unknown as State.TargetEntry
    const entry = { id: ids.navigable(), context, target, ended: false } as unknown as State.PageEntry
    state.pages.set(entry.id, entry)
    return entry
  }
  const close = (entry: State.PageEntry) => {
    entry.ended = true
    entry.target!.ended = true
    state.pages.delete(entry.id)
    state.endedPages.set(entry.id, new Target.PageClosed({ by: "command" }))
  }
  return { state, context, page, close, sent }
}

const reason = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit) ? (Cause.squash(exit.cause) as Adapter.AdapterError).reason?._tag : "none"

describe("WebKit declarations on a page or context that has gone", () => {
  for (const scope of ["page", "context"] as const) {
    it.effect(`refuses a declaration on a ${scope} that has gone, registering and sending nothing`, () =>
      Effect.gen(function*() {
        const { state, context, page, close, sent } = make()
        const gone = page(() => Effect.succeed({}))
        close(gone)
        if (scope === "context") state.contexts.delete(context.id)
        const exit = yield* Declare.declare(
          state,
          scope === "page" ? { _tag: "Page", page: gone.id } : { _tag: "UserContext", context: context.id },
          headers
        ).pipe(Effect.exit)
        const registered = state.registry.all().length
        assert.deepStrictEqual(
          { failure: reason(exit), registered, sent },
          { failure: "Gone", registered: 0, sent: [] }
        )
      }).pipe(Effect.scoped))

    it.effect(`settles a ${scope}'s declaration when a page closes before answering it`, () =>
      Effect.gen(function*() {
        const { state, context, page, close, sent } = make()
        const started = yield* Deferred.make<void>()
        const reply = yield* Deferred.make<unknown, Protocol.ProtocolError>()
        let answered = 0
        // Listed first, so it's written before the other page's command is waited on
        if (scope === "context") page(() => Effect.sync(() => ({ answered: ++answered })))
        const closing = page(() => Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(reply))))
        const declaring = yield* Declare.declare(
          state,
          scope === "page" ? { _tag: "Page", page: closing.id } : { _tag: "UserContext", context: context.id },
          headers
        ).pipe(Effect.exit, Effect.forkChild)
        yield* Deferred.await(started)
        close(closing)
        yield* Deferred.fail(
          reply,
          new Protocol.ProtocolError({ reason: new Protocol.SessionEnded({ why: "targetDestroyed" }) })
        )
        const exit = yield* Fiber.join(declaring)
        assert.strictEqual(reason(exit), scope === "page" ? "Gone" : "none", `sent ${sent.join(", ")}`)
        if (scope === "context") assert.strictEqual(answered, 1)
      }).pipe(Effect.scoped))
  }

  it.effect("fails a context's declaration that a live page refuses", () =>
    Effect.gen(function*() {
      const { state, context, page } = make()
      page(() => Effect.succeed({}))
      page((method) =>
        Effect.fail(
          new Protocol.ProtocolError({
            reason: new Protocol.Rejected({ method, reason: "InvalidArgument", code: -32000, description: "no" })
          })
        )
      )
      const exit = yield* Declare.declare(state, { _tag: "UserContext", context: context.id }, headers).pipe(
        Effect.exit
      )
      assert.strictEqual(reason(exit), "Protocol")
    }).pipe(Effect.scoped))
})
