/**
 * Closing one launched stock WebKit page when another unpaired page in the same context shares its
 * `performance.timeOrigin` must pair and close the requested page's own Automation handle rather than closing the
 * peer as an unexpected script close (`PageClosed({ by: "script" })`).
 */
import { assert, describe, it } from "@effect/vitest"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Semaphore from "effect/Semaphore"
import * as vm from "node:vm"
import type * as Adapter from "../src/internal/adapter.ts"
import * as Kit from "../src/internal/adapterKit.ts"
import * as Declarations from "../src/internal/declarations.ts"
import type * as ProtocolClient from "../src/internal/protocolClient.ts"
import * as WebKitAutomationCommands from "../src/internal/webkitAdapter/automation.ts"
import * as State from "../src/internal/webkitAdapter/state.ts"
import * as Targets from "../src/internal/webkitAdapter/targets.ts"
import type * as WebKitAutomation from "../src/internal/webkitAutomation.ts"
import * as Protocol from "../src/protocol/Protocol.ts"
import type * as L1Target from "../src/Target.ts"
import type * as Automation from "../src/webkit-automation-protocol/Automation.ts"

const sharedTimeOrigin = 1797637656089

const makeSandbox = () => {
  const sandbox: Record<string, unknown> = {
    performance: { timeOrigin: sharedTimeOrigin }
  }
  sandbox["window"] = sandbox
  return vm.createContext(sandbox)
}

const makeFixture = Effect.fnUntraced(function*() {
  const ids = Kit.makeIds()
  const context: State.ContextEntry = {
    id: ids.userContext(),
    browserContextId: "context-1",
    isDefault: false,
    removing: false
  }
  const handles: ReadonlyArray<Automation.BrowsingContextHandle> = [
    "handle-first" as Automation.BrowsingContextHandle,
    "handle-second" as Automation.BrowsingContextHandle
  ]
  const vmContexts = [makeSandbox(), makeSandbox()]
  const closedHandles: Array<Automation.BrowsingContextHandle> = []
  const background: Array<Fiber.Fiber<unknown, unknown>> = []

  const state = {
    ids,
    registry: Declarations.make(),
    contexts: new Map([[context.id, context]]),
    contextsByWk: new Map([[context.browserContextId!, context]]),
    pages: new Map(),
    pagesByProxy: new Map(),
    endedPages: new Map(),
    pageHandles: new Map(),
    pairedHandles: new Set(),
    naturalWindows: new Map(),
    frames: new Map(),
    navigables: new Map(),
    documents: new Map(),
    realms: new Map(),
    realmsByContext: new Map(),
    targets: new Map(),
    workers: new Map(),
    requests: new Map(),
    hops: new Map(),
    obligations: new Map(),
    webSocketUrls: new Map(),
    pausedRequests: new Set(),
    creating: new Map(),
    pairing: yield* Semaphore.make(1),
    focusPermit: yield* Semaphore.make(1),
    buffer: {
      emit: () => {},
      later: () => {},
      run: (effect: () => void) => Effect.sync(effect),
      start: (effect: Effect.Effect<unknown, unknown>) => {
        background.push(Effect.runFork(effect))
      }
    }
  } as unknown as State.State

  const pages: Array<State.PageEntry> = []
  for (let index = 0; index < 2; index++) {
    const pageId = ids.navigable()
    const proxyId = `1-${index + 1}`
    const vmContext = vmContexts[index]!
    const targetSession = {
      key: `target-${index}`,
      ended: Effect.never,
      send: (command: Protocol.Command<string, unknown, unknown>) =>
        Effect.sync(() => {
          const { expression } = command.params as { readonly expression: string }
          const value = vm.runInContext(expression, vmContext)
          return { result: { value } }
        })
    } as unknown as ProtocolClient.Session
    const proxySession = {
      key: `proxy-${index}`,
      ended: Effect.never
    } as unknown as ProtocolClient.Session
    const ready = yield* Deferred.make<void, Adapter.AdapterError>()
    yield* Deferred.succeed(ready, undefined)
    const page: State.PageEntry = {
      event: undefined as unknown as State.Event,
      id: pageId,
      pageProxyId: proxyId,
      session: proxySession,
      context,
      popup: false,
      ready,
      retaining: new Set(),
      target: undefined,
      provisional: undefined,
      main: undefined as unknown as State.FrameEntry,
      dialog: undefined,
      closing: undefined,
      ended: false
    }
    const target: State.TargetEntry = {
      event: undefined as unknown as State.Event,
      targetId: `page-${index + 1}`,
      session: targetSession,
      page,
      mainFrameId: `frame-${index + 1}`,
      intercepts: [],
      lastConsole: undefined,
      ended: false
    }
    const main: State.FrameEntry = {
      frameId: `frame-${index + 1}`,
      id: pageId,
      page,
      parent: undefined,
      children: new Set(),
      document: undefined,
      expected: Kit.makeExpectations(),
      navigations: new Map(),
      removed: false
    }
    const document: State.DocumentEntry = {
      id: ids.document(),
      frame: main,
      loaderId: `loader-${index + 1}`,
      url: "about:blank",
      realms: new Set(),
      interactive: true,
      complete: true,
      generation: 0
    }
    const realm: State.RealmEntry = {
      id: ids.realm(),
      session: targetSession,
      contextId: index + 1,
      target,
      document,
      world: { _tag: "Main" },
      ended: false,
      pending: false,
      held: []
    }
    document.realms.add(realm)
    main.document = document
    page.target = target
    ;(page as { main: State.FrameEntry }).main = main
    page.event = State.eventContext(state, proxySession, page, undefined, undefined)
    target.event = State.eventContext(state, targetSession, page, target, undefined)
    state.pages.set(page.id, page)
    state.pagesByProxy.set(proxyId, page)
    state.frames.set(main.frameId, main)
    state.navigables.set(main.id, main)
    state.documents.set(document.id, document)
    state.realms.set(realm.id, realm)
    pages.push(page)
  }

  const process = {
    anchor: "anchor" as Automation.BrowsingContextHandle,
    automation: {
      send: (command: Protocol.Command<string, unknown, unknown>) =>
        Effect.sync(() => {
          switch (command.method) {
            case "Automation.getBrowsingContexts":
              return { contexts: handles.map((handle) => ({ handle })) }
            case "Automation.evaluateJavaScriptFunction": {
              const params = command.params as Automation.EvaluateJavaScriptFunctionParams
              const index = handles.indexOf(params.browsingContextHandle)
              const args = (params.arguments ?? []).map((arg) => JSON.parse(arg) as unknown)
              const value = vm.runInContext(`(${params.function})`, vmContexts[index]!)(...args)
              return { result: JSON.stringify(value) ?? "" }
            }
            case "Automation.closeBrowsingContext": {
              const { handle } = command.params as Automation.CloseBrowsingContextParams
              closedHandles.push(handle)
              const index = handles.indexOf(handle)
              const page = pages[index]
              if (page !== undefined) {
                Targets.endedEvent(page.event, new Protocol.SessionEnded({ why: "targetDestroyed" }))
              }
              return {}
            }
            case "Automation.isShowingJavaScriptDialog":
              return { result: false }
            default:
              return {}
          }
        })
    }
  } as unknown as WebKitAutomation.Process
  ;(state as { automation: unknown }).automation = { process: () => process }
  yield* Effect.addFinalizer(() => Fiber.interruptAll(background))
  return { state, first: pages[0]!, second: pages[1]!, closedHandles }
})

describe("WebKit page close identity", () => {
  it.effect("closes the requested page instead of a peer sharing its performance.timeOrigin", () =>
    Effect.scoped(
      Effect.gen(function*() {
        const { closedHandles, first, second, state } = yield* makeFixture()
        yield* WebKitAutomationCommands.closePageLaunched(state, second.id, { runBeforeUnload: false })
        assert.isFalse(
          first.ended,
          `closing the second page must not destroy the first page (${
            JSON.stringify(state.endedPages.get(first.id) as L1Target.CloseReason | undefined)
          })`
        )
        assert.deepStrictEqual(closedHandles, ["handle-second"])
        assert.isTrue(second.ended)
        const secondReason = state.endedPages.get(second.id)
        assert.strictEqual(secondReason?._tag, "PageClosed")
        if (secondReason?._tag === "PageClosed") assert.strictEqual(secondReason.by, "command")
      })
    ))
})
