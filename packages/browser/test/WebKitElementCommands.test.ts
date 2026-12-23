import { assert, describe, it } from "@effect/vitest"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Semaphore from "effect/Semaphore"
import type * as Adapter from "../src/internal/adapter.ts"
import * as Kit from "../src/internal/adapterKit.ts"
import * as Automated from "../src/internal/webkitAdapter/automation.ts"
import * as Input from "../src/internal/webkitAdapter/input.ts"
import type * as State from "../src/internal/webkitAdapter/state.ts"
import type * as WebKitAutomation from "../src/internal/webkitAutomation.ts"
import * as Protocol from "../src/protocol/Protocol.ts"
import * as Target from "../src/Target.ts"
import type * as Automation from "../src/webkit-automation-protocol/Automation.ts"

/** An element in the main frame of a page whose session ends under the first command, while the page closes. */
const element = Effect.fnUntraced(function*() {
  const pairing = yield* Semaphore.make(1)
  const ids = Kit.makeIds()
  const context = { id: ids.userContext(), browserContextId: "context", removing: false }
  const page = { id: ids.navigable(), context, ended: false } as unknown as State.PageEntry
  page.target = {
    page,
    ended: false,
    session: {
      send: () =>
        Effect.suspend(() => {
          page.closing = new Target.PageClosed({ by: "command" })
          return Effect.fail(new Protocol.ProtocolError({ reason: new Protocol.SessionEnded({ why: "detached" }) }))
        })
    }
  } as unknown as State.TargetEntry
  const document = ids.document()
  const state = {
    ids,
    pairing,
    documents: new Map([[document, { id: document, frame: { page, parent: undefined, children: new Set() } }]]),
    pages: new Map([[page.id, page]]),
    endedPages: new Map(),
    pageHandles: new Map([[page, "handle" as Automation.BrowsingContextHandle]]),
    automation: {
      process: () => ({}) as WebKitAutomation.Process,
      isFolder: () => Effect.succeed(false)
    }
  } as unknown as State.State
  return { state, node: { document, binding: "element" } as Adapter.NodeBinding }
})

describe("stock WebKit element commands on a closing page", () => {
  const commands: Record<
    string,
    (state: State.State, node: Adapter.NodeBinding) => Effect.Effect<unknown, Adapter.AdapterError>
  > = {
    contentFrame: Input.contentFrameLaunched,
    setInputFiles: (state, node) => Input.setInputFilesLaunched(state, node, ["/file"]),
    isConnected: Input.isConnectedLaunched
  }

  for (const [name, run] of Object.entries(commands)) {
    it.effect(`${name} fails as Gone with the page's reason when the page closes under it`, () =>
      Effect.gen(function*() {
        const { node, state } = yield* element()
        const error = yield* Effect.flip(run(state, node))
        assert(error.reason._tag === "Gone", `${error.reason._tag}: ${JSON.stringify(error.reason)}`)
        assert.deepStrictEqual(error.reason.reason, new Target.PageClosed({ by: "command" }))
      }))
  }
})

describe("stock WebKit refusals overlapping a close that fails", () => {
  it.effect("isConnected keeps its refusal", () =>
    Effect.gen(function*() {
      const { node, state } = yield* element()
      const page = [...state.pages.values()][0]!
      const reading = yield* Deferred.make<void>()
      const closing = yield* Deferred.make<void>()
      const refused = yield* Deferred.make<void>()
      const closeReply = yield* Deferred.make<never, Protocol.ProtocolError>()
      const refusal = new Protocol.Rejected({
        method: "Runtime.callFunctionOn",
        reason: "Unrecognized",
        code: -32000,
        description: "refused"
      })
      Object.assign(page.target!, {
        session: {
          send: () =>
            Deferred.succeed(reading, undefined).pipe(
              Effect.andThen(Deferred.await(closing)),
              Effect.andThen(Effect.fail(new Protocol.ProtocolError({ reason: refusal }))),
              Effect.tapError(() => Deferred.succeed(refused, undefined))
            )
        }
      })
      Object.assign(state.automation!, {
        process: () => ({
          automation: {
            send: () => Deferred.succeed(closing, undefined).pipe(Effect.andThen(Deferred.await(closeReply)))
          }
        })
      })
      const read = yield* Input.isConnectedLaunched(state, node).pipe(Effect.flip, Effect.forkChild)
      yield* Deferred.await(reading)
      const close = yield* Automated.closePageLaunched(state, page.id, { runBeforeUnload: false }).pipe(
        Effect.flip,
        Effect.forkChild
      )
      yield* Deferred.await(refused)
      yield* Deferred.fail(
        closeReply,
        new Protocol.ProtocolError({
          reason: new Protocol.NoReply({ method: "Automation.closeBrowsingContext", timeout: Duration.seconds(5) })
        })
      )
      yield* Fiber.join(close)
      const error = yield* Fiber.join(read)
      assert(error.reason._tag === "Protocol", JSON.stringify(error.reason))
      assert.deepStrictEqual(error.reason.error.reason, refusal)
    }))
})
