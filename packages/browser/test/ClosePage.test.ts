/**
 * Deterministic `closePage` adapter unit tests across stock WebKit, Chromium (CDP), and Firefox (BiDi):
 * concurrent forced-close serialization preserving the first close's reason, unpaired-popup concurrent closes on
 * WebKit, wire target-gone mapping (`NoSuchTarget` / `NoSuchFrame` / `SessionEnded`) with `closing` rollback,
 * non-gone refusal and interruption rollback allowing a subsequent close, WebKit `runBeforeUnload: true` refusal,
 * and forced close preempting `runBeforeUnload: true` on Chromium and Firefox.
 */
import { assert, describe, it } from "@effect/vitest"
import * as Clock from "effect/Clock"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import * as Scheduler from "effect/Scheduler"
import * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import * as SubscriptionRef from "effect/SubscriptionRef"
import { TestClock } from "effect/testing"
import * as vm from "node:vm"
import type * as BrowserBidi from "../src/bidi-protocol/Browser.ts"
import type * as BrowsingContext from "../src/bidi-protocol/BrowsingContext.ts"
import type * as Adapter from "../src/internal/adapter.ts"
import * as Kit from "../src/internal/adapterKit.ts"
import * as BidiContexts from "../src/internal/bidiAdapter/contexts.ts"
import * as BidiDeclare from "../src/internal/bidiAdapter/declare.ts"
import * as BidiObligations from "../src/internal/bidiAdapter/obligations.ts"
import * as BidiState from "../src/internal/bidiAdapter/state.ts"
import * as BidiTree from "../src/internal/bidiAdapter/tree.ts"
import * as Windows from "../src/internal/bidiAdapter/windows.ts"
import * as BrowserClock from "../src/internal/browserClock.ts"
import * as CdpContexts from "../src/internal/cdpAdapter/contexts.ts"
import * as CdpNetwork from "../src/internal/cdpAdapter/network.ts"
import * as CdpResponses from "../src/internal/cdpAdapter/responses.ts"
import * as CdpState from "../src/internal/cdpAdapter/state.ts"
import * as Declarations from "../src/internal/declarations.ts"
import type * as Model from "../src/internal/model.ts"
import * as Ownership from "../src/internal/ownership.ts"
import type * as ProtocolClient from "../src/internal/protocolClient.ts"
import * as Readable from "../src/internal/readable.ts"
import * as WebKitAutomation from "../src/internal/webkitAdapter/automation.ts"
import type * as WebKitState from "../src/internal/webkitAdapter/state.ts"
import type * as WebKitProcess from "../src/internal/webkitAutomation.ts"
import * as Protocol from "../src/protocol/Protocol.ts"
import * as Target from "../src/Target.ts"
import type * as Automation from "../src/webkit-automation-protocol/Automation.ts"

const control: ProtocolClient.FoldControl = {
  sync: () => {},
  settled: () => Effect.void,
  pendingClear: () => undefined,
  session: () => undefined,
  received: () => undefined,
  end: () => {},
  failPending: () => {},
  run: (effect) => effect
}

const sessionEnded = () =>
  new Protocol.ProtocolError({
    reason: new Protocol.SessionEnded({ why: "detached" })
  })

const noSuchTarget = (method: string, description = "WindowNotFound") =>
  new Protocol.ProtocolError({
    reason: new Protocol.Rejected({ method, reason: "NoSuchTarget", code: -32000, description })
  })

const noSuchFrame = (method: string) =>
  new Protocol.ProtocolError({
    reason: new Protocol.Rejected({ method, reason: "NoSuchFrame", code: "no such frame", description: "gone" })
  })

const refused = (method: string) =>
  new Protocol.ProtocolError({
    reason: new Protocol.Rejected({
      method,
      reason: "Unrecognized",
      code: -32000,
      description: "InternalError"
    })
  })

// ── Stock WebKit ──────────────────────────────────────────────────────────────────────────────────────────

const makeWebKit = Effect.fnUntraced(function*(
  send: (
    command: Protocol.Command<string, unknown, unknown>,
    windowContext: vm.Context
  ) => Effect.Effect<unknown, Protocol.ProtocolError>,
  options: { readonly paired?: boolean } = {}
) {
  const ids = Kit.makeIds()
  const context = {
    id: ids.userContext(),
    browserContextId: "context",
    isDefault: true,
    removing: false
  } as WebKitState.ContextEntry
  const ready = yield* Deferred.make<void, Adapter.AdapterError>()
  yield* Deferred.succeed(ready, undefined)
  const window: Record<string, unknown> = {}
  window.window = window
  const windowContext = vm.createContext(window)
  const target = {
    ended: false,
    session: {
      send: (command: Protocol.Command<string, unknown, unknown>) =>
        Effect.sync(() => {
          const { expression } = command.params as { readonly expression: string }
          return { result: { value: vm.runInContext(expression, windowContext) } }
        }),
      ended: Effect.never
    }
  } as unknown as WebKitState.TargetEntry
  const page = {
    id: ids.navigable(),
    context,
    popup: options.paired === false,
    ready,
    target,
    closing: undefined,
    ended: false
  } as WebKitState.PageEntry
  const handle = "handle-1" as Automation.BrowsingContextHandle
  const process = {
    key: "context",
    anchor: "anchor" as Automation.BrowsingContextHandle,
    automation: { send: (command: Protocol.Command<string, unknown, unknown>) => send(command, windowContext) }
  } as unknown as WebKitProcess.Process
  const started: Array<Fiber.Fiber<unknown, unknown>> = []
  yield* Effect.addFinalizer(() => Fiber.interruptAll(started))
  const state = {
    ids,
    registry: Declarations.make(),
    pages: new Map([[page.id, page]]),
    endedPages: new Map(),
    pageHandles: options.paired === false ? new Map() : new Map([[page, handle]]),
    pairedHandles: options.paired === false ? new Set() : new Set([handle]),
    pairing: yield* Semaphore.make(1),
    focusPermit: yield* Semaphore.make(1),
    capabilities: yield* SubscriptionRef.make({ entries: [] }),
    automation: { process: () => process },
    buffer: {
      run: (effect: () => void) => Effect.sync(effect),
      start: (effect: Effect.Effect<unknown, unknown>) => {
        started.push(Effect.runFork(effect))
      }
    }
  } as unknown as WebKitState.State
  return { state, page, handle, window }
})

describe("stock WebKit closePageLaunched", () => {
  it.effect("reports connection loss when the session ends before the page end is recorded", () =>
    Effect.gen(function*() {
      const failure = new Protocol.ProtocolError({ reason: new Protocol.SessionEnded({ why: "connectionLost" }) })
      const { page, state } = yield* makeWebKit(() => Effect.fail(failure))
      const error = yield* WebKitAutomation.closePageLaunched(state, page.id, { runBeforeUnload: false }).pipe(
        Effect.flip
      )
      assert(error.reason._tag === "Gone")
      assert.strictEqual(error.reason.reason._tag, "ConnectionLost")
    }))

  it.effect("preserves modelUnavailable and recorded page-end precedence on session loss", () =>
    Effect.gen(function*() {
      const unavailable = new Protocol.ProtocolError({ reason: new Protocol.SessionEnded({ why: "modelUnavailable" }) })
      const first = yield* makeWebKit(() => Effect.fail(unavailable))
      const modelError = yield* WebKitAutomation.closePageLaunched(first.state, first.page.id, {
        runBeforeUnload: false
      }).pipe(Effect.flip)
      assert(modelError.reason._tag === "Gone")
      assert.strictEqual(modelError.reason.reason._tag, "ModelUnavailable")

      const lost = new Protocol.ProtocolError({ reason: new Protocol.SessionEnded({ why: "connectionLost" }) })
      const recorded = new Target.PageClosed({ by: "script" })
      const second = yield* makeWebKit(() =>
        Effect.sync(() => {
          second.state.endedPages.set(second.page.id, recorded)
        }).pipe(Effect.andThen(Effect.fail(lost)))
      )
      const recordedError = yield* WebKitAutomation.closePageLaunched(second.state, second.page.id, {
        runBeforeUnload: false
      }).pipe(Effect.flip)
      assert(recordedError.reason._tag === "Gone")
      assert.deepStrictEqual(recordedError.reason.reason, recorded)
    }))

  it.effect("serializes concurrent forced closes, sends one command, and keeps the first reason", () =>
    Effect.gen(function*() {
      const sent: Array<string> = []
      const sending = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const { page, state } = yield* makeWebKit((command) => {
        sent.push(command.method)
        return Deferred.succeed(sending, undefined).pipe(Effect.andThen(Deferred.await(release)), Effect.as({}))
      })
      const first = yield* WebKitAutomation.closePageLaunched(state, page.id, {
        runBeforeUnload: false,
        reason: "First close"
      }).pipe(Effect.forkChild)
      yield* Deferred.await(sending)
      const second = yield* WebKitAutomation.closePageLaunched(state, page.id, {
        runBeforeUnload: false,
        reason: "Second close"
      }).pipe(Effect.forkChild)
      yield* Effect.yieldNow
      assert.strictEqual(sent.length, 1)
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(first)
      yield* Fiber.join(second)
      // A follow-up close while the page's end event is still pending also returns without resending
      yield* WebKitAutomation.closePageLaunched(state, page.id, { runBeforeUnload: false, reason: "Third close" })
      assert.deepStrictEqual(sent, ["Automation.closeBrowsingContext"])
      assert.deepStrictEqual(page.closing, new Target.PageClosed({ by: "command", reason: "First close" }))
      assert.strictEqual(page.closeConfirmed, true)
    }))

  it.effect("serializes concurrent forced closes on an unpaired popup", () =>
    Effect.gen(function*() {
      const sent: Array<string> = []
      const listing = yield* Deferred.make<void>()
      const releaseListing = yield* Deferred.make<void>()
      const { page, state, window } = yield* makeWebKit(
        (command, windowContext) => {
          sent.push(command.method)
          switch (command.method) {
            case "Automation.getBrowsingContexts":
              return Deferred.succeed(listing, undefined).pipe(
                Effect.andThen(Deferred.await(releaseListing)),
                Effect.as({ contexts: [{ handle: "handle-1" }] })
              )
            case "Automation.evaluateJavaScriptFunction":
              return Effect.sync(() => {
                const params = command.params as Automation.EvaluateJavaScriptFunctionParams
                assert.strictEqual(params.browsingContextHandle, "handle-1")
                const probe = vm.runInContext(`(${params.function})`, windowContext) as () => boolean
                return { result: JSON.stringify(probe()) }
              })
            case "Automation.isShowingJavaScriptDialog":
              return Effect.succeed({ result: false })
            default:
              return Effect.succeed({})
          }
        },
        { paired: false }
      )
      const first = yield* WebKitAutomation.closePageLaunched(state, page.id, {
        runBeforeUnload: false,
        reason: "Popup first"
      }).pipe(Effect.forkChild)
      yield* Deferred.await(listing)
      const second = yield* WebKitAutomation.closePageLaunched(state, page.id, {
        runBeforeUnload: false,
        reason: "Popup second"
      }).pipe(Effect.forkChild)
      yield* Effect.yieldNow
      yield* Deferred.succeed(releaseListing, undefined)
      yield* Fiber.join(first)
      yield* Fiber.join(second)
      assert.deepStrictEqual(
        sent.filter((method) =>
          method === "Automation.getBrowsingContexts" || method === "Automation.closeBrowsingContext"
        ),
        ["Automation.getBrowsingContexts", "Automation.closeBrowsingContext"]
      )
      assert.deepStrictEqual(page.closing, new Target.PageClosed({ by: "command", reason: "Popup first" }))
      assert.strictEqual(page.closeConfirmed, true)
      assert.deepStrictEqual(Object.getOwnPropertyNames(window), ["window"])
    }))

  for (
    const wire of [
      { name: "NoSuchTarget", make: (method: string) => noSuchTarget(method) },
      { name: "SessionEnded", make: () => sessionEnded() }
    ] as const
  ) {
    it.effect(`maps ${wire.name} on Automation.closeBrowsingContext to Gone and rolls back closing`, () =>
      Effect.gen(function*() {
        const { page, state } = yield* makeWebKit((command) => Effect.fail(wire.make(command.method)))
        const error = yield* WebKitAutomation.closePageLaunched(state, page.id, {
          runBeforeUnload: false,
          reason: "Race"
        }).pipe(Effect.flip)
        assert.strictEqual(error.reason._tag, "Gone")
        assert.strictEqual(page.closing, undefined)
        assert.strictEqual(page.closeConfirmed, undefined)
      }))

    it.effect(`maps ${wire.name} during unpaired handle lookup to Gone`, () =>
      Effect.gen(function*() {
        const { page, state } = yield* makeWebKit(
          (command) => Effect.fail(wire.make(command.method)),
          { paired: false }
        )
        const error = yield* WebKitAutomation.closePageLaunched(state, page.id, {
          runBeforeUnload: false,
          reason: "Pairing race"
        }).pipe(Effect.flip)
        assert.strictEqual(error.reason._tag, "Gone")
        assert.strictEqual(page.closing, undefined)
        assert.strictEqual(page.closeConfirmed, undefined)
      }))
  }

  it.effect("rolls back closing on non-gone refusal and interruption so a subsequent close succeeds", () =>
    Effect.gen(function*() {
      let attempt = 0
      const stuck = yield* Deferred.make<void>()
      const { page, state } = yield* makeWebKit((command) => {
        attempt++
        if (attempt === 1) return Effect.fail(refused(command.method))
        if (attempt === 2) return Deferred.succeed(stuck, undefined).pipe(Effect.andThen(Effect.never))
        return Effect.succeed({})
      })
      const first = yield* WebKitAutomation.closePageLaunched(state, page.id, {
        runBeforeUnload: false,
        reason: "Refused"
      }).pipe(Effect.flip)
      assert.strictEqual(first.reason._tag, "Protocol")
      assert.strictEqual(page.closing, undefined)
      assert.strictEqual(page.closeConfirmed, undefined)

      const interrupted = yield* WebKitAutomation.closePageLaunched(state, page.id, {
        runBeforeUnload: false,
        reason: "Interrupted"
      }).pipe(Effect.forkChild)
      yield* Deferred.await(stuck)
      yield* Fiber.interrupt(interrupted)
      assert.strictEqual(page.closing, undefined)
      assert.strictEqual(page.closeConfirmed, undefined)

      yield* WebKitAutomation.closePageLaunched(state, page.id, { runBeforeUnload: false, reason: "Succeeded" })
      assert.deepStrictEqual(page.closing, new Target.PageClosed({ by: "command", reason: "Succeeded" }))
      assert.strictEqual(page.closeConfirmed, true)
    }))

  it.effect("refuses runBeforeUnload: true immediately without waiting on closeLock", () =>
    Effect.gen(function*() {
      const sent: Array<string> = []
      const sending = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const { page, state } = yield* makeWebKit((command) => {
        sent.push(command.method)
        return Deferred.succeed(sending, undefined).pipe(Effect.andThen(Deferred.await(release)), Effect.as({}))
      })
      const forced = yield* WebKitAutomation.closePageLaunched(state, page.id, {
        runBeforeUnload: false,
        reason: "Forced"
      }).pipe(Effect.forkChild)
      yield* Deferred.await(sending)
      const error = yield* WebKitAutomation.closePageLaunched(state, page.id, {
        runBeforeUnload: true
      }).pipe(Effect.flip)
      assert.strictEqual(error.reason._tag, "Unsupported")
      if (error.reason._tag === "Unsupported") assert.strictEqual(error.reason.capability, "close.runBeforeUnload")
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(forced)
      assert.deepStrictEqual(sent, ["Automation.closeBrowsingContext"])
    }))
})

// ── Chromium (CDP) ────────────────────────────────────────────────────────────────────────────────────────

const makeCdp = Effect.fnUntraced(function*(
  send: (
    session: "root" | "page",
    command: Protocol.Command<string, unknown, unknown>
  ) => Effect.Effect<unknown, Protocol.ProtocolError>,
  synced = true
) {
  const facts: Array<Adapter.Fact> = []
  const buffer = yield* Kit.makeFactBuffer((fact) => Effect.sync(() => void facts.push(fact)))
  buffer.connect(control)
  const root = {
    key: undefined,
    send: (command: Protocol.Command<string, unknown, unknown>) => send("root", command),
    drainObserved: Effect.void
  } as unknown as ProtocolClient.Session
  const pageSession = {
    key: "S1",
    send: (command: Protocol.Command<string, unknown, unknown>) => send("page", command),
    ended: Effect.never,
    drainObserved: Effect.void
  } as unknown as ProtocolClient.Session
  const state = CdpState.make({
    handlers: Kit.handlers<CdpState.Event>(),
    cleanupScope: yield* Effect.scope,
    connect: { sink: () => Effect.void, ownership: "launched" },
    ids: Kit.makeIds(),
    buffer,
    control,
    root: () => root,
    release: CdpResponses.release,
    forgetting: CdpNetwork.forgetting
  })
  const context = new CdpState.ContextEntry(state.defaultContext, undefined, true)
  state.contexts.set(context.id, context)
  const ready = yield* Deferred.make<void, Adapter.AdapterError>()
  if (synced) yield* Deferred.succeed(ready, undefined)
  const treeRead = yield* Deferred.make<void>()
  yield* Deferred.succeed(treeRead, undefined)
  const rendererChecked = yield* Deferred.make<void>()
  yield* Deferred.succeed(rendererChecked, undefined)
  const target = {
    kind: "page",
    targetId: "T1",
    session: pageSession,
    page: undefined,
    frame: undefined,
    url: "about:blank",
    realm: undefined,
    intercepts: "",
    scripts: new Map(),
    ended: false
  } as unknown as CdpState.TargetEntry
  const page: CdpState.PageEntry = {
    id: state.ids.navigable(),
    targetId: "T1",
    context,
    target,
    ready,
    treeRead,
    rendererChecked,
    closing: undefined,
    closeRequested: undefined,
    ended: false
  }
  Object.assign(target, { page })
  state.pages.set(page.id, page)
  state.targets.set(pageSession, target)
  state.targetsById.set("T1", target)
  return { state, page }
})

describe("CDP closePage", () => {
  it.effect("returns a post-confirmation prompt close even when initial page sync is pending", () =>
    Effect.gen(function*() {
      const { page, state } = yield* makeCdp(() => Effect.succeed({}), false)
      yield* CdpContexts.closePage(state, page.id, { runBeforeUnload: false })
      const late = yield* CdpContexts.closePage(state, page.id, { runBeforeUnload: true }).pipe(
        Effect.forkChild({ startImmediately: true })
      )
      assert.isDefined(late.pollUnsafe())
    }))

  it.effect("keeps the second prompt close's reason when the first request is refused", () =>
    Effect.gen(function*() {
      const reply = yield* Deferred.make<void, Protocol.ProtocolError>()
      const sent = yield* Deferred.make<void>()
      let requests = 0
      const { page, state } = yield* makeCdp((_, command) => {
        if (command.method !== "Page.close") return Effect.succeed({ contexts: [{ context: "P1" }, { context: "T0" }] })
        if (++requests === 1) return Deferred.succeed(sent, undefined).pipe(Effect.andThen(Deferred.await(reply)))
        return Effect.succeed({})
      })
      const first = yield* CdpContexts.closePage(state, page.id, { runBeforeUnload: true, reason: "First" }).pipe(
        Effect.forkChild
      )
      yield* Deferred.await(sent)
      yield* CdpContexts.closePage(state, page.id, { runBeforeUnload: true, reason: "Second" })

      yield* Deferred.fail(reply, refused("Page.close"))
      yield* Fiber.join(first).pipe(Effect.flip)
      assert.deepStrictEqual(
        CdpState.closingReason(state, page),
        new Target.PageClosed({ by: "command", reason: "Second" })
      )
    }))

  it.effect("reports connection loss when the session ends before the page end is recorded", () =>
    Effect.gen(function*() {
      const failure = new Protocol.ProtocolError({ reason: new Protocol.SessionEnded({ why: "connectionLost" }) })
      const { page, state } = yield* makeCdp((_, command) =>
        command.method === "Target.closeTarget"
          ? Effect.fail(failure)
          : Effect.succeed({ currentIndex: 0, entries: [] })
      )
      const error = yield* CdpContexts.closePage(state, page.id, { runBeforeUnload: false }).pipe(Effect.flip)
      assert(error.reason._tag === "Gone")
      assert.strictEqual(error.reason.reason._tag, "ConnectionLost")
    }))

  it.effect("preserves modelUnavailable and recorded page-end precedence on session loss", () =>
    Effect.gen(function*() {
      const unavailable = new Protocol.ProtocolError({ reason: new Protocol.SessionEnded({ why: "modelUnavailable" }) })
      const first = yield* makeCdp((_, command) =>
        command.method === "Target.closeTarget"
          ? Effect.fail(unavailable)
          : Effect.succeed({ currentIndex: 0, entries: [] })
      )
      const modelError = yield* CdpContexts.closePage(first.state, first.page.id, {
        runBeforeUnload: false
      }).pipe(Effect.flip)
      assert(modelError.reason._tag === "Gone")
      assert.strictEqual(modelError.reason.reason._tag, "ModelUnavailable")

      const lost = new Protocol.ProtocolError({ reason: new Protocol.SessionEnded({ why: "connectionLost" }) })
      const recorded = new Target.PageClosed({ by: "script" })
      const second = yield* makeCdp((_, command) =>
        command.method === "Target.closeTarget"
          ? Effect.sync(() => {
            second.state.endedPages.set(second.page.id, recorded)
          }).pipe(Effect.andThen(Effect.fail(lost)))
          : Effect.succeed({ currentIndex: 0, entries: [] })
      )
      const recordedError = yield* CdpContexts.closePage(second.state, second.page.id, {
        runBeforeUnload: false
      }).pipe(Effect.flip)
      assert(recordedError.reason._tag === "Gone")
      assert.deepStrictEqual(recordedError.reason.reason, recorded)
    }))

  it.effect("serializes concurrent forced closes, sends one command pair, and keeps the first reason", () =>
    Effect.gen(function*() {
      const sent: Array<string> = []
      const closing = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const { page, state } = yield* makeCdp((_, command) => {
        sent.push(command.method)
        if (command.method === "Target.closeTarget") {
          return Deferred.succeed(closing, undefined).pipe(Effect.andThen(Deferred.await(release)), Effect.as({}))
        }
        return Effect.succeed({ currentIndex: 0, entries: [] })
      })
      const first = yield* CdpContexts.closePage(state, page.id, {
        runBeforeUnload: false,
        reason: "First close"
      }).pipe(Effect.forkChild)
      yield* Deferred.await(closing)
      const second = yield* CdpContexts.closePage(state, page.id, {
        runBeforeUnload: false,
        reason: "Second close"
      }).pipe(Effect.forkChild)
      yield* Effect.yieldNow
      assert.deepStrictEqual(sent, ["Page.getNavigationHistory", "Target.closeTarget"])
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(first)
      yield* Fiber.join(second)
      // Once confirmed, both forced and runBeforeUnload follow-ups return without resending
      yield* CdpContexts.closePage(state, page.id, { runBeforeUnload: true, reason: "Late prompt" })
      assert.deepStrictEqual(sent, ["Page.getNavigationHistory", "Target.closeTarget"])
      assert.deepStrictEqual(page.closing, new Target.PageClosed({ by: "command", reason: "First close" }))
      assert.strictEqual(page.closeRequested, undefined)
      assert.strictEqual(page.closeConfirmed, true)
    }))

  for (
    const wire of [
      { name: "NoSuchTarget", make: (method: string) => noSuchTarget(method, "No target with given id found") },
      { name: "SessionEnded", make: () => sessionEnded() }
    ] as const
  ) {
    it.effect(`maps ${wire.name} on Page.getNavigationHistory to Gone without sending Target.closeTarget`, () =>
      Effect.gen(function*() {
        const sent: Array<string> = []
        const { page, state } = yield* makeCdp((_, command) => {
          sent.push(command.method)
          return Effect.fail(wire.make(command.method))
        })
        const error = yield* CdpContexts.closePage(state, page.id, {
          runBeforeUnload: false,
          reason: "History race"
        }).pipe(Effect.flip)
        assert.strictEqual(error.reason._tag, "Gone")
        assert.deepStrictEqual(sent, ["Page.getNavigationHistory"])
        assert.strictEqual(page.closing, undefined)
        assert.strictEqual(page.closeConfirmed, undefined)
      }))

    it.effect(`maps ${wire.name} on Target.closeTarget to Gone and rolls back closing`, () =>
      Effect.gen(function*() {
        const { page, state } = yield* makeCdp((_, command) =>
          command.method === "Target.closeTarget"
            ? Effect.fail(wire.make(command.method))
            : Effect.succeed({ currentIndex: 0, entries: [] })
        )
        const error = yield* CdpContexts.closePage(state, page.id, {
          runBeforeUnload: false,
          reason: "Target race"
        }).pipe(Effect.flip)
        assert.strictEqual(error.reason._tag, "Gone")
        assert.strictEqual(page.closing, undefined)
        assert.strictEqual(page.closeConfirmed, undefined)
      }))

    it.effect(`maps ${wire.name} on runBeforeUnload Page.close to Gone and rolls back closeRequested`, () =>
      Effect.gen(function*() {
        const { page, state } = yield* makeCdp((_, command) => Effect.fail(wire.make(command.method)))
        const error = yield* CdpContexts.closePage(state, page.id, {
          runBeforeUnload: true,
          reason: "Prompt race"
        }).pipe(Effect.flip)
        assert.strictEqual(error.reason._tag, "Gone")
        assert.strictEqual(page.closeRequested, undefined)
      }))
  }

  it.effect("rolls back closing on non-gone refusal and interruption so a subsequent close succeeds", () =>
    Effect.gen(function*() {
      let closes = 0
      const stuck = yield* Deferred.make<void>()
      const { page, state } = yield* makeCdp((_, command) => {
        if (command.method !== "Target.closeTarget") return Effect.succeed({ currentIndex: 0, entries: [] })
        closes++
        if (closes === 1) return Effect.fail(refused(command.method))
        if (closes === 2) return Deferred.succeed(stuck, undefined).pipe(Effect.andThen(Effect.never))
        return Effect.succeed({})
      })
      const first = yield* CdpContexts.closePage(state, page.id, {
        runBeforeUnload: false,
        reason: "Refused"
      }).pipe(Effect.flip)
      assert.strictEqual(first.reason._tag, "Protocol")
      assert.strictEqual(page.closing, undefined)
      assert.strictEqual(page.closeConfirmed, undefined)

      const interrupted = yield* CdpContexts.closePage(state, page.id, {
        runBeforeUnload: false,
        reason: "Interrupted"
      }).pipe(Effect.forkChild)
      yield* Deferred.await(stuck)
      yield* Fiber.interrupt(interrupted)
      assert.strictEqual(page.closing, undefined)
      assert.strictEqual(page.closeConfirmed, undefined)

      yield* CdpContexts.closePage(state, page.id, { runBeforeUnload: false, reason: "Succeeded" })
      assert.deepStrictEqual(page.closing, new Target.PageClosed({ by: "command", reason: "Succeeded" }))
      assert.strictEqual(page.closeConfirmed, true)
    }))

  it.effect("lets a forced close preempt runBeforeUnload: true and preserves the first closeRequested", () =>
    Effect.gen(function*() {
      const sent: Array<string> = []
      const promptStarted = yield* Deferred.make<void>()
      const promptReply = yield* Deferred.make<void, Protocol.ProtocolError>()
      let pageCloses = 0
      const { page, state } = yield* makeCdp((_, command) => {
        sent.push(command.method)
        if (command.method === "Page.close") {
          pageCloses++
          if (pageCloses === 1) {
            return Deferred.succeed(promptStarted, undefined).pipe(Effect.andThen(Deferred.await(promptReply)))
          }
          return Effect.fail(refused(command.method))
        }
        return Effect.succeed({ currentIndex: 0, entries: [] })
      })
      const firstPrompt = yield* CdpContexts.closePage(state, page.id, {
        runBeforeUnload: true,
        reason: "Prompt close"
      }).pipe(Effect.forkChild)
      yield* Deferred.await(promptStarted)
      assert.deepStrictEqual(page.closeRequested, new Target.PageClosed({ by: "command", reason: "Prompt close" }))

      // A second runBeforeUnload close that fails must not clear the first call's closeRequested
      const secondError = yield* CdpContexts.closePage(state, page.id, {
        runBeforeUnload: true,
        reason: "Second prompt"
      }).pipe(Effect.flip)
      assert.strictEqual(secondError.reason._tag, "Protocol")
      assert.deepStrictEqual(page.closeRequested, new Target.PageClosed({ by: "command", reason: "Prompt close" }))

      // A forced close runs immediately without waiting for Page.close
      yield* CdpContexts.closePage(state, page.id, { runBeforeUnload: false, reason: "Forced" })
      assert.deepStrictEqual(page.closing, new Target.PageClosed({ by: "command", reason: "Forced" }))
      assert.strictEqual(page.closeConfirmed, true)
      assert.deepStrictEqual(sent, [
        "Page.close",
        "Page.close",
        "Page.getNavigationHistory",
        "Target.closeTarget"
      ])

      // When the preempted Page.close fails with SessionEnded, it maps to Gone and keeps page.closing intact
      yield* Deferred.fail(promptReply, sessionEnded())
      const promptError = yield* Fiber.join(firstPrompt).pipe(Effect.flip)
      assert.strictEqual(promptError.reason._tag, "Gone")
      assert.strictEqual(page.closeRequested, undefined)
      assert.deepStrictEqual(page.closing, new Target.PageClosed({ by: "command", reason: "Forced" }))
    }))
})

// ── Firefox (BiDi) ────────────────────────────────────────────────────────────────────────────────────────

interface BidiSent {
  readonly method: string
  readonly params: Record<string, unknown>
}

const makeBidi = Effect.fnUntraced(function*(
  send: (command: BidiSent) => Effect.Effect<unknown, Protocol.ProtocolError>
) {
  const sent: Array<BidiSent> = []
  const started: Array<Fiber.Fiber<unknown, unknown>> = []
  yield* Effect.addFinalizer(() => Fiber.interruptAll(started))
  const root = {
    key: undefined,
    send: (command: Protocol.Command<string, unknown, unknown>) =>
      Effect.suspend(() => {
        const entry: BidiSent = { method: command.method, params: (command.params ?? {}) as Record<string, unknown> }
        sent.push(entry)
        return send(entry)
      }),
    drainObserved: Effect.void
  } as unknown as ProtocolClient.Session
  const buffer = yield* Kit.makeFactBuffer(() => Effect.void)
  buffer.connect(control)
  Object.assign(buffer, {
    start: (effect: Effect.Effect<unknown, unknown>) => {
      started.push(Effect.runFork(effect))
    }
  })
  const state = BidiState.make({
    cleanupScope: yield* Effect.scope,
    connect: { sink: () => Effect.void, ownership: "launched" },
    ids: Kit.makeIds(),
    buffer,
    control,
    root: () => root
  })
  const page = BidiTree.addNavigable(state, {
    context: "P1" as BrowsingContext.BrowsingContext,
    userContext: "default" as BrowserBidi.UserContext,
    originalOpener: null,
    url: "about:blank"
  }, false)!
  return { state, page, sent, started }
})

describe("BiDi closePage", () => {
  it.effect("waits for a reused page to end when another window never answers its blank tab creation", () =>
    Effect.gen(function*() {
      const ended = yield* Deferred.make<Target.CloseReason>()
      const { page, sent, state } = yield* makeBidi(({ method, params }) => {
        if (method === "browsingContext.create") {
          const timeout = Duration.seconds(30)
          return Effect.sleep(timeout).pipe(
            Effect.andThen(
              Effect.fail(new Protocol.ProtocolError({ reason: new Protocol.NoReply({ method, timeout }) }))
            )
          )
        }
        if (method === "browsingContext.close" && params.context === "P1") {
          return Effect.sleep("1 second").pipe(
            Effect.andThen(Deferred.succeed(ended, new Target.PageClosed({ by: "command" })))
          )
        }
        return Effect.succeed({})
      })
      const owner = yield* Scope.make()
      const ownership = yield* Ownership.make().pipe(
        Effect.provideService(BrowserClock.CurrentClock, BrowserClock.fromClock(yield* Clock.Clock))
      )
      yield* ownership.attach({
        closePage: (id: Target.NavigableId, options: Adapter.ClosePage) => BidiContexts.closePage(state, id, options)
      } as unknown as Adapter.AdapterConnection)
      yield* ownership.closesIn(owner)
      const windows = Windows.of(state)
      windows.blanks.add("blank")
      // P3 times out first. P2 needs a blank tab, but P1 already has one behind it.
      for (const context of ["P1", "P2", "P3"]) {
        const tab = context === "P1" ? page : BidiTree.addNavigable(state, {
          context: context as BrowsingContext.BrowsingContext,
          userContext: page.context.bidi,
          originalOpener: null,
          url: "about:blank"
        }, false)!
        windows.pages.set(context, tab === page ? "blank" : undefined)
        const entry = {
          id: tab.id,
          state: Readable.of(yield* SubscriptionRef.make({ status: { _tag: "Open" }, owner: Option.some(owner) })),
          closed: tab === page ? ended : yield* Deferred.make<Target.CloseReason>()
        } as unknown as Model.PageEntry
        yield* Scope.addFinalizer(owner, ownership.release(entry, owner))
      }
      const closing = yield* Scope.close(owner, Exit.void).pipe(
        Effect.andThen(Deferred.isDone(ended)),
        Effect.provideService(BrowserClock.CurrentClock, BrowserClock.fromClock(yield* Clock.Clock)),
        Effect.forkChild({ startImmediately: true })
      )
      yield* TestClock.adjust("61 seconds")
      assert.isTrue(sent.some(({ method, params }) => method === "browsingContext.close" && params.context === "P1"))
      assert.isTrue(yield* Deferred.isDone(ended), "the reused page did not end")
      assert.isDefined(closing.pollUnsafe())
      assert.isTrue(yield* Fiber.join(closing), "the scope finished before the reused page ended")
    }))

  /** Adds a second page, whose window Strider opened when `owned`. */
  const addPage = (state: BidiState.State, context: string) =>
    BidiTree.addNavigable(state, {
      context: context as BrowsingContext.BrowsingContext,
      userContext: "default" as BrowserBidi.UserContext,
      originalOpener: null,
      url: "about:blank"
    }, false)!

  const closeSent = (sent: ReadonlyArray<BidiSent>, context: string) =>
    sent.some(({ method, params }) => method === "browsingContext.close" && params.context === context)

  const creations = (sent: ReadonlyArray<BidiSent>) =>
    sent.filter(({ method }) => method === "browsingContext.create").length

  const settle = Effect.forEach(Array.from({ length: 20 }), () => Effect.yieldNow, { discard: true })

  it.effect("closes the other pages of a refused context removal while one page's blank tab is never answered", () =>
    Effect.gen(function*() {
      const ended = new Map<string, Deferred.Deferred<Target.CloseReason>>()
      const { sent, state } = yield* makeBidi(({ method, params }) => {
        if (method === "browser.removeUserContext") return Effect.fail(refused(method))
        if (method === "browsingContext.create") {
          return params.referenceContext === "R1"
            ? Effect.never
            : Effect.succeed({ context: `blank-${String(params.referenceContext)}` })
        }
        if (method === "browsingContext.close") {
          return Effect.as(
            Deferred.succeed(ended.get(String(params.context))!, new Target.PageClosed({ by: "command" })),
            {}
          )
        }
        return Effect.succeed({})
      })
      const tabs = ["R1", "R2", "R3"].map((context) =>
        BidiTree.addNavigable(state, {
          context: context as BrowsingContext.BrowsingContext,
          userContext: "removed" as BrowserBidi.UserContext,
          originalOpener: null,
          url: "about:blank"
        }, false)!
      )
      const context = {
        id: tabs[0]!.context.id,
        state: Readable.of(yield* SubscriptionRef.make({ pages: [] })),
        closed: yield* Deferred.make<Target.CloseReason>()
      } as unknown as Model.ContextEntry
      const owner = yield* Scope.make()
      const ownership = yield* Ownership.make().pipe(
        Effect.provideService(BrowserClock.CurrentClock, BrowserClock.fromClock(yield* Clock.Clock))
      )
      yield* ownership.attach({
        closePage: (id: Target.NavigableId, options: Adapter.ClosePage) => BidiContexts.closePage(state, id, options),
        removeUserContext: (id: Parameters<Adapter.AdapterConnection["removeUserContext"]>[0]) =>
          BidiContexts.removeUserContext(state, id)
      } as unknown as Adapter.AdapterConnection)
      ownership.removedWith(context, owner, () => true)
      for (const tab of tabs) {
        // Alone in a window Strider opened, which gets a blank tab before the page closes
        Windows.of(state).pages.set(tab.bidi, undefined)
        const closed = yield* Deferred.make<Target.CloseReason>()
        ended.set(tab.bidi, closed)
        yield* ownership.release({
          id: tab.id,
          state: Readable.of(yield* SubscriptionRef.make({ status: { _tag: "Open" }, owner: Option.some(owner) })),
          closed,
          contextEntry: context
        } as unknown as Model.PageEntry, owner)
      }
      const removal = yield* ownership.remove(context).pipe(
        Effect.provideService(BrowserClock.CurrentClock, BrowserClock.fromClock(yield* Clock.Clock)),
        Effect.forkChild({ startImmediately: true })
      )
      yield* settle
      for (const page of ["R2", "R3"]) {
        assert.isTrue(yield* Deferred.isDone(ended.get(page)!), `${page} waits for another page's blank tab`)
      }
      assert.isFalse(closeSent(sent, "R1"))
      assert.isUndefined(removal.pollUnsafe(), "the unanswered page is still waited for")
      yield* TestClock.adjust("30 seconds")
      yield* Fiber.join(removal)
    }))

  it.effect("clears the blank tab reservation when interrupted before creation starts", () =>
    Effect.gen(function*() {
      const { page, sent, state } = yield* makeBidi(({ method }) =>
        Effect.succeed(method === "browsingContext.create" ? { context: "blank" } : {})
      )
      const windows = Windows.of(state)
      windows.pages.set("P1", undefined)
      const parent = yield* Scheduler.Scheduler
      let yielded = false
      const first = yield* BidiContexts.closePage(state, page.id, { runBeforeUnload: true }).pipe(
        Effect.provideService(Scheduler.Scheduler, {
          executionMode: parent.executionMode,
          makeDispatcher: () => parent.makeDispatcher(),
          shouldYield: () => {
            if (yielded || !windows.adding.has("P1")) return false
            yielded = true
            return true
          }
        }),
        Effect.forkChild({ startImmediately: true })
      )
      yield* Fiber.interrupt(first)
      assert.isTrue(yielded)
      const second = yield* BidiContexts.closePage(state, page.id, { runBeforeUnload: false }).pipe(
        Effect.forkChild({ startImmediately: true })
      )
      yield* settle
      assert.isTrue(closeSent(sent, "P1"), "a later close is still waiting for the interrupted creation")
      assert.isDefined(second.pollUnsafe())
    }))

  it.effect("leaves no blank tab creation counted when interrupted before the command is sent", () =>
    Effect.gen(function*() {
      const { page, state } = yield* makeBidi(({ method }) =>
        method === "browsingContext.create" ? Effect.never : Effect.succeed({})
      )
      const windows = Windows.of(state)
      windows.pages.set("P1", undefined)
      const parent = yield* Scheduler.Scheduler
      let yielded = false
      const close = yield* BidiContexts.closePage(state, page.id, { runBeforeUnload: false }).pipe(
        Effect.provideService(Scheduler.Scheduler, {
          executionMode: parent.executionMode,
          makeDispatcher: () => parent.makeDispatcher(),
          shouldYield: () => {
            if (yielded || windows.pending === 0) return false
            yielded = true
            return true
          }
        }),
        Effect.forkChild({ startImmediately: true })
      )
      yield* Fiber.interrupt(close)
      assert.isTrue(yielded)
      // A creation left counted would hold back new default-context tabs for good
      assert.strictEqual(windows.pending, 0)
      assert.strictEqual(windows.creating.size, 0)
      assert.strictEqual(windows.adding.size, 0)
    }))

  it.effect("closes a page that needs its own blank tab while another window's creation is unanswered", () =>
    Effect.gen(function*() {
      const { page, sent, state } = yield* makeBidi(({ method, params }) =>
        method !== "browsingContext.create"
          ? Effect.succeed({})
          : params.referenceContext === "P2"
          ? Effect.never
          : Effect.succeed({ context: "blank" })
      )
      const other = addPage(state, "P2")
      Windows.of(state).pages.set("P1", undefined).set("P2", undefined)
      const hung = yield* BidiContexts.closePage(state, other.id, { runBeforeUnload: false }).pipe(
        Effect.forkChild({ startImmediately: true })
      )
      yield* BidiContexts.closePage(state, page.id, { runBeforeUnload: false })
      assert.isTrue(closeSent(sent, "P1"))
      assert.isFalse(closeSent(sent, "P2"))
      yield* Fiber.interrupt(hung)
    }))

  it.effect("adds one blank tab between two closes of a page, the second waiting for the first's", () =>
    Effect.gen(function*() {
      const release = yield* Deferred.make<void>()
      const { page, sent, state } = yield* makeBidi(({ method }) =>
        method === "browsingContext.create"
          ? Effect.as(Deferred.await(release), { context: "blank" })
          : Effect.succeed({})
      )
      Windows.of(state).pages.set("P1", undefined)
      const first = yield* BidiContexts.closePage(state, page.id, { runBeforeUnload: true }).pipe(
        Effect.forkChild({ startImmediately: true })
      )
      const second = yield* BidiContexts.closePage(state, page.id, { runBeforeUnload: false }).pipe(
        Effect.forkChild({ startImmediately: true })
      )
      yield* settle
      assert.strictEqual(creations(sent), 1)
      assert.isFalse(closeSent(sent, "P1"))
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(first)
      yield* Fiber.join(second)
      assert.strictEqual(creations(sent), 1)
      assert.isTrue(closeSent(sent, "P1"))
    }))

  it.effect("counts a page adding a blank tab as leaving one, so another page adds none", () =>
    Effect.gen(function*() {
      const release = yield* Deferred.make<void>()
      const { page, sent, state } = yield* makeBidi(({ method }) =>
        method === "browsingContext.getTree"
          ? Effect.succeed({ contexts: [{ context: "P1" }, { context: "P2" }] })
          : method === "browsingContext.create"
          ? Effect.as(Deferred.await(release), { context: "blank" })
          : Effect.succeed({})
      )
      const other = addPage(state, "P2")
      // P2 is already closing when P1 counts, so P1 is the browser's last tab
      other.closePreparing = true
      const first = yield* BidiContexts.closePage(state, page.id, { runBeforeUnload: false }).pipe(
        Effect.forkChild({ startImmediately: true })
      )
      yield* settle
      other.closePreparing = undefined
      yield* BidiContexts.closePage(state, other.id, { runBeforeUnload: false })
      assert.isTrue(closeSent(sent, "P2"))
      assert.strictEqual(creations(sent), 1)
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(first)
    }))

  it.effect("adds no second blank tab on a tree read before the first one was created", () =>
    Effect.gen(function*() {
      const counts = [yield* Deferred.make<void>(), yield* Deferred.make<void>()]
      let counted = 0
      const closed = yield* Deferred.make<void>()
      const { page, sent, state } = yield* makeBidi(({ method, params }) =>
        method === "browsingContext.getTree"
          ? Effect.as(Deferred.await(counts[counted++]!), { contexts: [{ context: "P1" }, { context: "P2" }] })
          : method === "browsingContext.create"
          ? Effect.succeed({ context: "blank" })
          // P1's close stays unanswered, so it is still a page when the older tree is read
          : params.context === "P1"
          ? Effect.as(Deferred.await(closed), {})
          : Effect.succeed({})
      )
      const other = addPage(state, "P2")
      const first = yield* BidiContexts.closePage(state, page.id, { runBeforeUnload: false }).pipe(
        Effect.forkChild({ startImmediately: true })
      )
      const second = yield* BidiContexts.closePage(state, other.id, { runBeforeUnload: false }).pipe(
        Effect.forkChild({ startImmediately: true })
      )
      yield* settle
      yield* Deferred.succeed(counts[0]!, undefined)
      yield* settle
      yield* Deferred.succeed(counts[1]!, undefined)
      yield* Fiber.join(second)
      assert.strictEqual(creations(sent), 1)
      yield* Deferred.succeed(closed, undefined)
      yield* Fiber.join(first)
    }))

  for (const how of ["fails", "is interrupted"] as const) {
    it.effect(`lets a later close add the blank tab after its creation ${how}`, () =>
      Effect.gen(function*() {
        let attempts = 0
        const release = yield* Deferred.make<void>()
        const { page, sent, state } = yield* makeBidi(({ method }) => {
          if (method !== "browsingContext.create") return Effect.succeed({})
          if (attempts++ > 0) return Effect.succeed({ context: "blank" })
          return Deferred.await(release).pipe(Effect.andThen(Effect.fail(refused(method))))
        })
        Windows.of(state).pages.set("P1", undefined)
        const first = yield* BidiContexts.closePage(state, page.id, { runBeforeUnload: true }).pipe(
          Effect.forkChild({ startImmediately: true })
        )
        const second = yield* BidiContexts.closePage(state, page.id, { runBeforeUnload: false }).pipe(
          Effect.forkChild({ startImmediately: true })
        )
        yield* settle
        if (how === "fails") {
          yield* Deferred.succeed(release, undefined)
          assert.strictEqual((yield* Effect.flip(Fiber.join(first))).reason._tag, "Protocol")
        } else yield* Fiber.interrupt(first)
        yield* Fiber.join(second)
        assert.strictEqual(creations(sent), 2)
        assert.isTrue(closeSent(sent, "P1"))
      }))
  }

  it.effect("keeps a blank tab that ends while another creation is unanswered out of the model", () =>
    Effect.gen(function*() {
      const answers = { P1: yield* Deferred.make<void>(), P2: yield* Deferred.make<void>() }
      const { page, state } = yield* makeBidi(({ method, params }) => {
        if (method !== "browsingContext.create") return Effect.succeed({})
        const reference = params.referenceContext as "P1" | "P2"
        return Effect.as(Deferred.await(answers[reference]), { context: `blank-${reference}` })
      })
      const other = addPage(state, "P2")
      Windows.of(state).pages.set("P1", undefined).set("P2", undefined)
      const events = BidiContexts.register(Kit.handlers<BidiState.Event>())
      const first = yield* BidiContexts.closePage(state, page.id, { runBeforeUnload: false }).pipe(
        Effect.forkChild({ startImmediately: true })
      )
      const second = yield* BidiContexts.closePage(state, other.id, { runBeforeUnload: false }).pipe(
        Effect.forkChild({ startImmediately: true })
      )
      yield* settle
      const blank = "blank-P1" as BrowsingContext.BrowsingContext
      events.apply(
        "browsingContext.contextCreated",
        {
          context: blank,
          userContext: "default" as BrowserBidi.UserContext,
          originalOpener: null,
          url: "about:blank",
          children: null,
          clientWindow: "window" as BrowserBidi.ClientWindow,
          parent: null
        },
        { state }
      )
      yield* Deferred.succeed(answers.P1, undefined)
      yield* Fiber.join(first)
      // Dropped as its own creation answered, not left held until the last one does
      assert.deepStrictEqual(Windows.of(state).parked, [])
      events.apply("browsingContext.contextDestroyed", { context: blank }, { state })
      yield* Deferred.succeed(answers.P2, undefined)
      yield* Fiber.join(second)
      yield* settle
      assert.isFalse(state.navigables.has(blank))
    }))

  for (const how of ["event", "tree"]) {
    it.effect(`forgets a spare seen in a rebuild and removed by ${how} while another creation is pending`, () =>
      Effect.gen(function*() {
        const reply = yield* Deferred.make<void>()
        const { page, state } = yield* makeBidi(({ method, params }) => {
          if (method !== "browsingContext.create") return Effect.succeed({})
          return params.referenceContext === "P1"
            ? Effect.succeed({ context: "blank-P1" })
            : Effect.as(Deferred.await(reply), { context: "blank-P2" })
        })
        const other = addPage(state, "P2")
        Windows.of(state).pages.set("P1", undefined).set("P2", undefined)
        const events = BidiContexts.register(Kit.handlers<BidiState.Event>())
        yield* BidiContexts.closePage(state, page.id, { runBeforeUnload: false })
        events.apply("browsingContext.contextDestroyed", { context: page.bidi }, { state })
        const second = yield* BidiContexts.closePage(state, other.id, { runBeforeUnload: false }).pipe(
          Effect.forkChild({ startImmediately: true })
        )
        yield* settle
        const info = (context: string) => ({
          context: context as BrowsingContext.BrowsingContext,
          userContext: "default" as BrowserBidi.UserContext,
          originalOpener: null,
          url: "about:blank",
          children: null,
          clientWindow: context as BrowserBidi.ClientWindow,
          parent: null
        })
        const blank = info("blank-P1")
        BidiTree.reconcile(state, { contexts: [blank, info("P2")] })
        if (how === "event") {
          events.apply("browsingContext.contextDestroyed", { context: blank.context }, { state })
        } else {
          BidiTree.reconcile(state, { contexts: [info("P2")] })
        }
        yield* Deferred.succeed(reply, undefined)
        yield* Fiber.join(second)
        assert.isFalse(state.navigables.has(blank.context), "the ended spare entered the model")
        assert.isUndefined(Windows.take(state), "a window whose blank tab ended remained reusable")
      }))
  }

  it.effect("records an external page end during the last-tab check before sending the close", () =>
    Effect.gen(function*() {
      const counting = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const { page, state } = yield* makeBidi(() =>
        Deferred.succeed(counting, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.as({ contexts: [{ context: "P1" }, { context: "T0" }] })
        )
      )
      const close = yield* BidiContexts.closePage(state, page.id, { runBeforeUnload: false, reason: "Requested" }).pipe(
        Effect.forkChild
      )
      yield* Deferred.await(counting)
      BidiContexts.register(Kit.handlers<BidiState.Event>()).apply(
        "browsingContext.contextDestroyed",
        { context: page.bidi },
        { state }
      )
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.await(close)
      assert.deepStrictEqual(state.endedPages.get(page.id), new Target.PageClosed({ by: "script" }))
    }))

  for (const scoped of ["page", "context"] as const) {
    it.effect(`stops waiting on a closing page's release of a ${scoped}'s declaration`, () =>
      Effect.gen(function*() {
        const reply = yield* Deferred.make<object>()
        const { page, state } = yield* makeBidi((command) =>
          command.method === "script.removePreloadScript" ? Deferred.await(reply) : Effect.succeed({ script: "1" })
        )
        const ownership = yield* Ownership.make().pipe(
          Effect.provideService(BrowserClock.CurrentClock, BrowserClock.fromClock(yield* Clock.Clock))
        )
        const lifetime = yield* Scope.make()
        const closingPage = {
          contextEntry: {},
          state: { getUnsafe: () => ({ owner: Option.some(lifetime) }) }
        } as unknown as Model.PageEntry
        const waited: Array<ReadonlyArray<Target.NavigableId>> = []
        state.closingWait = (pages, release, held) => {
          waited.push(pages)
          return ownership.whileAnswering([closingPage], release, held)
        }
        yield* BidiDeclare.declare(
          state,
          scoped === "page"
            ? { _tag: "Page", page: page.id }
            : { _tag: "UserContext", context: page.context.id },
          {
            _tag: "InitScript",
            source: "1",
            world: { _tag: "Main" },
            phase: "environment",
            workers: false,
            timing: "beforeAuthorScript",
            after: []
          }
        ).pipe(Effect.provideService(Scope.Scope, lifetime))
        const closing = yield* Scope.close(lifetime, Exit.void).pipe(Effect.forkChild({ startImmediately: true }))
        yield* settle
        yield* TestClock.adjust("2 seconds")
        yield* settle
        assert.isDefined(closing.pollUnsafe(), "the close still waits for the page's reply")
        assert.deepStrictEqual(waited, [[page.id]])
        yield* Deferred.succeed(reply, {})
        yield* settle
      }))
  }

  it.effect("restores JavaScript on a surviving page when its override expires during close preparation", () =>
    Effect.gen(function*() {
      const counting = yield* Deferred.make<void>()
      const reply = yield* Deferred.make<void, Protocol.ProtocolError>()
      const { page, state } = yield* makeBidi((command) => {
        if (command.method === "browsingContext.getTree") {
          return Deferred.succeed(counting, undefined).pipe(Effect.andThen(Deferred.await(reply)))
        }
        if (command.method === "script.evaluate") {
          const enabled = String(command.params.expression).includes("bc.allowJavascript = true")
          return Effect.succeed({ type: "success", result: { type: "boolean", value: enabled } })
        }
        return Effect.succeed({})
      })
      state.systemAccess = { _tag: "Present", chrome: "chrome" as BrowsingContext.BrowsingContext }
      const lifetime = yield* Scope.make()
      yield* BidiDeclare.declare(
        state,
        { _tag: "Page", page: page.id },
        { _tag: "Override", override: { _tag: "JavaScriptEnabled", enabled: false } }
      ).pipe(Effect.provideService(Scope.Scope, lifetime))
      assert.strictEqual(page.scriptsWritten, false)
      const close = yield* BidiContexts.closePage(state, page.id, { runBeforeUnload: false }).pipe(Effect.forkChild)
      yield* Deferred.await(counting)
      yield* Scope.close(lifetime, Exit.void)
      yield* Deferred.fail(reply, refused("browsingContext.getTree"))
      const error = yield* Fiber.join(close).pipe(Effect.flip)
      assert.strictEqual(error.reason._tag, "Protocol")
      assert.strictEqual(page.scriptsWritten, true)
    }))

  it.effect("restores an observer-configured new tab when its context override expires during close", () =>
    Effect.gen(function*() {
      const counting = yield* Deferred.make<void>()
      const reply = yield* Deferred.make<void, Protocol.ProtocolError>()
      const { page, sent, state } = yield* makeBidi((command) => {
        if (command.method === "browsingContext.getTree") {
          return Deferred.succeed(counting, undefined).pipe(Effect.andThen(Deferred.await(reply)))
        }
        if (command.method !== "script.evaluate") return Effect.succeed({})
        const expression = String(command.params.expression)
        const value = expression.includes("if (true)") || expression.includes("outcomes.delete(bc)") ||
          expression.includes("bc.allowJavascript = true")
        return Effect.succeed({ type: "success", result: { type: "boolean", value } })
      })
      state.systemAccess = { _tag: "Present", chrome: "chrome" as BrowsingContext.BrowsingContext }
      const lifetime = yield* Scope.make()
      yield* BidiDeclare.declare(
        state,
        { _tag: "UserContext", context: page.context.id },
        { _tag: "Override", override: { _tag: "JavaScriptEnabled", enabled: false } }
      ).pipe(Effect.provideService(Scope.Scope, lifetime))
      const tab = BidiTree.addNavigable(state, {
        context: "P2" as BrowsingContext.BrowsingContext,
        userContext: page.context.bidi,
        originalOpener: null,
        url: "about:blank"
      }, false)!
      yield* state.buffer.flush
      yield* Deferred.await(tab.confirmation!)
      const close = yield* BidiContexts.closePage(state, tab.id, { runBeforeUnload: false }).pipe(Effect.forkChild)
      yield* Deferred.await(counting)
      yield* Scope.close(lifetime, Exit.void)
      yield* Deferred.fail(reply, refused("browsingContext.getTree"))
      yield* Fiber.join(close).pipe(Effect.flip)
      assert.isTrue(
        sent.some(({ params }) => {
          const expression = String(params.expression)
          return expression.includes("getBrowsingContextById(\"P2\")") &&
            expression.includes("bc.allowJavascript = true")
        }),
        "the surviving tab must receive its default setting"
      )
    }))

  it.effect("orders a scoped JavaScript override release after the pending recovery write", () =>
    Effect.gen(function*() {
      const counting = yield* Deferred.make<void>()
      const reply = yield* Deferred.make<void, Protocol.ProtocolError>()
      const writing = yield* Deferred.make<void>()
      const finish = yield* Deferred.make<void>()
      const { page, state } = yield* makeBidi((command) => {
        if (command.method === "browsingContext.getTree") {
          return Deferred.succeed(counting, undefined).pipe(Effect.andThen(Deferred.await(reply)))
        }
        const expression = String(command.params.expression)
        if (expression.includes("bc.allowJavascript = false")) {
          return Deferred.succeed(writing, undefined).pipe(
            Effect.andThen(Deferred.await(finish)),
            Effect.as({ type: "success", result: { type: "boolean", value: false } })
          )
        }
        return Effect.succeed({ type: "success", result: { type: "boolean", value: true } })
      })
      state.systemAccess = { _tag: "Present", chrome: "chrome" as BrowsingContext.BrowsingContext }
      const close = yield* BidiContexts.closePage(state, page.id, { runBeforeUnload: false }).pipe(Effect.forkChild)
      yield* Deferred.await(counting)
      const lifetime = yield* Scope.make()
      yield* BidiDeclare.declare(
        state,
        { _tag: "Page", page: page.id },
        { _tag: "Override", override: { _tag: "JavaScriptEnabled", enabled: false } }
      ).pipe(Effect.provideService(Scope.Scope, lifetime))
      yield* Deferred.fail(reply, refused("browsingContext.getTree"))
      yield* Deferred.await(writing)
      const release = yield* Scope.close(lifetime, Exit.void).pipe(Effect.forkChild({ startImmediately: true }))
      yield* Deferred.succeed(finish, undefined)
      yield* Fiber.join(close).pipe(Effect.flip)
      yield* Fiber.join(release)
      assert.strictEqual(page.scriptsWritten, true)
    }))

  it.effect("keeps the last tab's spare when a prompt stays during a forced close", () =>
    Effect.gen(function*() {
      const prompted = yield* Deferred.make<void>()
      const forced = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const { page, state } = yield* makeBidi((command) => {
        if (command.method === "browsingContext.getTree") return Effect.succeed({ contexts: [{ context: "P1" }] })
        if (command.method === "browsingContext.create") return Effect.succeed({ context: "blank" })
        if (command.method !== "browsingContext.close") return Effect.succeed({})
        const sent = command.params.promptUnload === true ? prompted : forced
        return Deferred.succeed(sent, undefined).pipe(Effect.andThen(Deferred.await(release)))
      })
      const events = BidiObligations.register(Kit.handlers<BidiState.Event>())
      yield* BidiContexts.closePage(state, page.id, { runBeforeUnload: true })
      yield* Deferred.await(prompted)
      events.apply(
        "browsingContext.userPromptOpened",
        { context: page.bidi, type: "beforeunload", message: "" },
        { state }
      )
      const close = yield* BidiContexts.closePage(state, page.id, { runBeforeUnload: false }).pipe(Effect.forkChild)
      yield* Deferred.await(forced)
      assert.isDefined(page.closing)
      assert.strictEqual(state.obligations.size, 1)
      events.apply("browsingContext.userPromptClosed", { context: page.bidi, accepted: false }, { state })
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(close)
      assert.strictEqual(Windows.of(state).pages.get(page.bidi), "blank")
    }))

  it.effect("takes back a blank tab added for a forced close the live page refused", () =>
    Effect.gen(function*() {
      const { page, sent, state } = yield* makeBidi((command) => {
        if (command.method === "browsingContext.getTree") return Effect.succeed({ contexts: [{ context: "P1" }] })
        if (command.method === "browsingContext.create") return Effect.succeed({ context: "blank" })
        if (command.params.context === "P1") return Effect.fail(refused(command.method))
        return Effect.succeed({})
      })
      const error = yield* BidiContexts.closePage(state, page.id, { runBeforeUnload: false }).pipe(Effect.flip)
      assert.strictEqual(error.reason._tag, "Protocol")
      assert.isFalse(Windows.of(state).added.has(page.bidi))
      assert.isTrue(sent.some((cmd) => cmd.method === "browsingContext.close" && cmd.params.context === "blank"))
    }))

  for (const runBeforeUnload of [false, true]) {
    it.effect(`releases the blank tab when the page ends before its creation reply (runBeforeUnload=${runBeforeUnload})`, () =>
      Effect.gen(function*() {
        const creating = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const { page, sent, state } = yield* makeBidi((command) => {
          if (command.method === "browsingContext.getTree") return Effect.succeed({ contexts: [{ context: "P1" }] })
          if (command.method === "browsingContext.create") {
            return Deferred.succeed(creating, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.as({ context: "blank" })
            )
          }
          return Effect.succeed({})
        })
        const close = yield* BidiContexts.closePage(state, page.id, { runBeforeUnload }).pipe(Effect.forkChild)
        yield* Deferred.await(creating)
        BidiContexts.register(Kit.handlers<BidiState.Event>()).apply(
          "browsingContext.contextDestroyed",
          { context: page.bidi },
          { state }
        )
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.await(close)
        assert.deepStrictEqual(
          sent.filter((cmd) => cmd.method === "browsingContext.close" && cmd.params.context === page.bidi),
          []
        )
        assert.deepStrictEqual(state.endedPages.get(page.id), new Target.PageClosed({ by: "script" }))
        assert.isFalse(Windows.of(state).pages.has(page.bidi))
        assert.isTrue(
          Windows.of(state).idle.includes("blank") ||
            sent.some((cmd) => cmd.method === "browsingContext.close" && cmd.params.context === "blank")
        )
      }))
  }

  it.effect("keeps the second prompt close's reason when the first request is refused", () =>
    Effect.gen(function*() {
      const reply = yield* Deferred.make<void, Protocol.ProtocolError>()
      const sent = yield* Deferred.make<void>()
      let requests = 0
      const { page, state, started } = yield* makeBidi((command) => {
        if (command.method !== "browsingContext.close") {
          return Effect.succeed({ contexts: [{ context: "P1" }, { context: "T0" }] })
        }
        if (++requests === 1) return Deferred.succeed(sent, undefined).pipe(Effect.andThen(Deferred.await(reply)))
        return Effect.succeed({})
      })
      yield* BidiContexts.closePage(state, page.id, { runBeforeUnload: true, reason: "First" })
      yield* Deferred.await(sent)
      yield* BidiContexts.closePage(state, page.id, { runBeforeUnload: true, reason: "Second" })
      yield* Fiber.join(started[1]!)
      yield* Deferred.fail(reply, refused("browsingContext.close"))
      yield* Fiber.join(started[0]!).pipe(Effect.flip)
      assert.deepStrictEqual(
        BidiState.closingReason(state, page),
        new Target.PageClosed({ by: "command", reason: "Second" })
      )
    }))

  it.effect("reports connection loss when the session ends before the page end is recorded", () =>
    Effect.gen(function*() {
      const failure = new Protocol.ProtocolError({ reason: new Protocol.SessionEnded({ why: "connectionLost" }) })
      const { page, state } = yield* makeBidi((command) =>
        command.method === "browsingContext.close"
          ? Effect.fail(failure)
          : Effect.succeed({ contexts: [{ context: "P1" }, { context: "T0" }] })
      )
      const error = yield* BidiContexts.closePage(state, page.id, { runBeforeUnload: false }).pipe(Effect.flip)
      assert(error.reason._tag === "Gone")
      assert.strictEqual(error.reason.reason._tag, "ConnectionLost")
    }))

  it.effect("preserves modelUnavailable and recorded page-end precedence on session loss", () =>
    Effect.gen(function*() {
      const unavailable = new Protocol.ProtocolError({ reason: new Protocol.SessionEnded({ why: "modelUnavailable" }) })
      const first = yield* makeBidi((command) =>
        command.method === "browsingContext.close"
          ? Effect.fail(unavailable)
          : Effect.succeed({ contexts: [{ context: "P1" }, { context: "T0" }] })
      )
      const modelError = yield* BidiContexts.closePage(first.state, first.page.id, {
        runBeforeUnload: false
      }).pipe(Effect.flip)
      assert(modelError.reason._tag === "Gone")
      assert.strictEqual(modelError.reason.reason._tag, "ModelUnavailable")

      const lost = new Protocol.ProtocolError({ reason: new Protocol.SessionEnded({ why: "connectionLost" }) })
      const recorded = new Target.PageClosed({ by: "script" })
      const second = yield* makeBidi((command) =>
        command.method === "browsingContext.close"
          ? Effect.sync(() => {
            second.state.endedPages.set(second.page.id, recorded)
          }).pipe(Effect.andThen(Effect.fail(lost)))
          : Effect.succeed({ contexts: [{ context: "P1" }, { context: "T0" }] })
      )
      const recordedError = yield* BidiContexts.closePage(second.state, second.page.id, {
        runBeforeUnload: false
      }).pipe(Effect.flip)
      assert(recordedError.reason._tag === "Gone")
      assert.deepStrictEqual(recordedError.reason.reason, recorded)
    }))

  it.effect("serializes concurrent forced closes, sends one close, and keeps the first reason", () =>
    Effect.gen(function*() {
      const closing = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const { page, sent, state } = yield* makeBidi((command) => {
        if (command.method === "browsingContext.getTree") {
          return Effect.succeed({ contexts: [{ context: "P1" }, { context: "T0" }] })
        }
        if (command.method === "browsingContext.close") {
          return Deferred.succeed(closing, undefined).pipe(Effect.andThen(Deferred.await(release)), Effect.as({}))
        }
        return Effect.succeed({})
      })
      const first = yield* BidiContexts.closePage(state, page.id, {
        runBeforeUnload: false,
        reason: "First close"
      }).pipe(Effect.forkChild)
      yield* Deferred.await(closing)
      const second = yield* BidiContexts.closePage(state, page.id, {
        runBeforeUnload: false,
        reason: "Second close"
      }).pipe(Effect.forkChild)
      yield* Effect.yieldNow
      assert.deepStrictEqual(
        sent.map((entry) => entry.method),
        ["browsingContext.getTree", "browsingContext.close"]
      )
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(first)
      yield* Fiber.join(second)
      // Once confirmed, a runBeforeUnload follow-up returns early too
      yield* BidiContexts.closePage(state, page.id, { runBeforeUnload: true, reason: "Late prompt" })
      assert.deepStrictEqual(
        sent.map((entry) => entry.method),
        ["browsingContext.getTree", "browsingContext.close"]
      )
      assert.deepStrictEqual(page.closing, new Target.PageClosed({ by: "command", reason: "First close" }))
      assert.strictEqual(page.closeRequested, undefined)
      assert.strictEqual(page.closeConfirmed, true)
    }))

  for (
    const wire of [
      { name: "NoSuchFrame", make: (method: string) => noSuchFrame(method) },
      { name: "SessionEnded", make: () => sessionEnded() }
    ] as const
  ) {
    for (const step of ["browsingContext.getTree", "browsingContext.create", "browsingContext.close"] as const) {
      it.effect(`maps ${wire.name} on ${step} to Gone without viewport recovery and rolls back closing`, () =>
        Effect.gen(function*() {
          const { page, sent, state } = yield* makeBidi((command) => {
            if (command.method === step) return Effect.fail(wire.make(command.method))
            if (command.method === "browsingContext.getTree") {
              // Single tab so browsingContext.create is exercised when step === "browsingContext.create"
              return Effect.succeed({
                contexts: step === "browsingContext.create"
                  ? [{ context: "P1" }]
                  : [{ context: "P1" }, { context: "T0" }]
              })
            }
            return Effect.succeed({ context: "BLANK" })
          })
          const lifetime = yield* Scope.make()
          yield* BidiDeclare.declare(
            state,
            { _tag: "Page", page: page.id },
            {
              _tag: "Override",
              override: { _tag: "Viewport", width: 640, height: 480, deviceScaleFactor: 1, mobile: false }
            }
          ).pipe(Effect.provideService(Scope.Scope, lifetime))
          sent.length = 0
          const error = yield* BidiContexts.closePage(state, page.id, {
            runBeforeUnload: false,
            reason: "Gone race"
          }).pipe(Effect.flip)
          assert.strictEqual(error.reason._tag, "Gone")
          assert.strictEqual(page.closing, undefined)
          assert.strictEqual(page.closeConfirmed, undefined)
          assert.deepStrictEqual(sent.filter((entry) => entry.method === "browsingContext.setViewport"), [])
          yield* Scope.close(lifetime, Exit.void)
        }))
    }

    it.effect(`maps ${wire.name} on before during runBeforeUnload: true to Gone without touching closing or viewport`, () =>
      Effect.gen(function*() {
        const { page, sent, state } = yield* makeBidi((command) =>
          command.method === "browsingContext.getTree"
            ? Effect.fail(wire.make(command.method))
            : Effect.succeed({})
        )
        const error = yield* BidiContexts.closePage(state, page.id, {
          runBeforeUnload: true,
          reason: "Prompt before race"
        }).pipe(Effect.flip)
        assert.strictEqual(error.reason._tag, "Gone")
        assert.strictEqual(page.closeRequested, undefined)
        assert.strictEqual(page.closing, undefined)
        assert.deepStrictEqual(sent.filter((entry) => entry.method === "browsingContext.setViewport"), [])
      }))
  }

  it.effect("rolls back closing on non-gone refusal and interruption so a subsequent close succeeds", () =>
    Effect.gen(function*() {
      let closes = 0
      const stuck = yield* Deferred.make<void>()
      const { page, state } = yield* makeBidi((command) => {
        if (command.method === "browsingContext.getTree") {
          return Effect.succeed({ contexts: [{ context: "P1" }, { context: "T0" }] })
        }
        if (command.method === "browsingContext.close") {
          closes++
          if (closes === 1) return Effect.fail(refused(command.method))
          if (closes === 2) return Deferred.succeed(stuck, undefined).pipe(Effect.andThen(Effect.never))
          return Effect.succeed({})
        }
        return Effect.succeed({})
      })
      const first = yield* BidiContexts.closePage(state, page.id, {
        runBeforeUnload: false,
        reason: "Refused"
      }).pipe(Effect.flip)
      assert.strictEqual(first.reason._tag, "Protocol")
      assert.strictEqual(page.closing, undefined)
      assert.strictEqual(page.closeConfirmed, undefined)

      const interrupted = yield* BidiContexts.closePage(state, page.id, {
        runBeforeUnload: false,
        reason: "Interrupted"
      }).pipe(Effect.forkChild)
      yield* Deferred.await(stuck)
      yield* Fiber.interrupt(interrupted)
      assert.strictEqual(page.closing, undefined)
      assert.strictEqual(page.closeConfirmed, undefined)

      yield* BidiContexts.closePage(state, page.id, { runBeforeUnload: false, reason: "Succeeded" })
      assert.deepStrictEqual(page.closing, new Target.PageClosed({ by: "command", reason: "Succeeded" }))
      assert.strictEqual(page.closeConfirmed, true)
    }))

  it.effect("lets a forced close preempt runBeforeUnload: true and preserves the first closeRequested", () =>
    Effect.gen(function*() {
      const promptStarted = yield* Deferred.make<void>()
      const promptReply = yield* Deferred.make<void, Protocol.ProtocolError>()
      let promptCloses = 0
      const { page, sent, started, state } = yield* makeBidi((command) => {
        if (command.method === "browsingContext.getTree") {
          return Effect.succeed({ contexts: [{ context: "P1" }, { context: "T0" }] })
        }
        if (command.method === "browsingContext.close" && command.params.promptUnload === true) {
          promptCloses++
          if (promptCloses === 1) {
            return Deferred.succeed(promptStarted, undefined).pipe(Effect.andThen(Deferred.await(promptReply)))
          }
          return Effect.fail(refused(command.method))
        }
        return Effect.succeed({})
      })
      yield* BidiContexts.closePage(state, page.id, { runBeforeUnload: true, reason: "Prompt close" })
      yield* Deferred.await(promptStarted)
      assert.deepStrictEqual(page.closeRequested, new Target.PageClosed({ by: "command", reason: "Prompt close" }))

      // A second runBeforeUnload close whose background close fails must not clear the first closeRequested or recover viewport
      yield* BidiContexts.closePage(state, page.id, { runBeforeUnload: true, reason: "Second prompt" })
      yield* Fiber.await(started[1]!)
      assert.deepStrictEqual(page.closeRequested, new Target.PageClosed({ by: "command", reason: "Prompt close" }))
      assert.strictEqual(page.closing, undefined)
      assert.deepStrictEqual(sent.filter((entry) => entry.method === "browsingContext.setViewport"), [])

      // A forced close runs immediately without waiting for the promptUnload: true command
      yield* BidiContexts.closePage(state, page.id, { runBeforeUnload: false, reason: "Forced" })
      assert.deepStrictEqual(page.closing, new Target.PageClosed({ by: "command", reason: "Forced" }))
      assert.strictEqual(page.closeConfirmed, true)

      // When the preempted promptUnload: true close fails, it clears closeRequested without touching closing or viewport
      yield* Deferred.fail(promptReply, noSuchFrame("browsingContext.close"))
      yield* Fiber.await(started[0]!)
      assert.strictEqual(page.closeRequested, undefined)
      assert.deepStrictEqual(page.closing, new Target.PageClosed({ by: "command", reason: "Forced" }))
      assert.deepStrictEqual(sent.filter((entry) => entry.method === "browsingContext.setViewport"), [])
    }))
})
