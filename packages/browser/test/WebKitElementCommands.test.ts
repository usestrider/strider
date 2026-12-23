import { assert, describe, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Semaphore from "effect/Semaphore"
import type * as Adapter from "../src/internal/adapter.ts"
import * as Kit from "../src/internal/adapterKit.ts"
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
