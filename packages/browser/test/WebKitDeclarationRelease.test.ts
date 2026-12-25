/** Taking a declaration back on stock WebKit, from a page that may answer no command. */
import { assert, describe, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import * as Scope from "effect/Scope"
import * as SubscriptionRef from "effect/SubscriptionRef"
import type * as Adapter from "../src/internal/adapter.ts"
import * as Kit from "../src/internal/adapterKit.ts"
import * as Declarations from "../src/internal/declarations.ts"
import * as Declare from "../src/internal/webkitAdapter/declare.ts"
import type * as State from "../src/internal/webkitAdapter/state.ts"
import * as Protocol from "../src/protocol/Protocol.ts"

type Send = (method: string) => Effect.Effect<unknown, Protocol.ProtocolError>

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
})
