import { assert, describe, it } from "@effect/vitest"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import * as Stream from "effect/Stream"
import * as SubscriptionRef from "effect/SubscriptionRef"
import * as TestClock from "effect/testing/TestClock"
import * as Deadline from "../src/Deadline.ts"
import type * as Adapter from "../src/internal/adapter.ts"
import * as Kit from "../src/internal/adapterKit.ts"
import * as BoundedAdapter from "../src/internal/boundedAdapter.ts"
import * as BrowserClock from "../src/internal/browserClock.ts"
import * as Declarations from "../src/internal/declarations.ts"
import * as Operation from "../src/internal/operation.ts"
import * as ProtocolClient from "../src/internal/protocolClient.ts"
import * as SetupWait from "../src/internal/setupWait.ts"
import * as WebKitAdapter from "../src/internal/webkitAdapter.ts"
import * as Focus from "../src/internal/webkitAdapter/automation.ts"
import { declare } from "../src/internal/webkitAdapter/declare.ts"
import * as State from "../src/internal/webkitAdapter/state.ts"
import * as Targets from "../src/internal/webkitAdapter/targets.ts"
import * as Tree from "../src/internal/webkitAdapter/tree.ts"
import type * as WebKitAutomation from "../src/internal/webkitAutomation.ts"
import * as Protocol from "../src/protocol/Protocol.ts"
import * as L1Target from "../src/Target.ts"
import type * as Automation from "../src/webkit-automation-protocol/Automation.ts"
import { makeBrowser, type Sent } from "./utils/FakeBrowser.ts"

const declaration: Adapter.Declaration = { _tag: "Override", override: { _tag: "FocusEmulation", enabled: true } }

const fixture = Effect.fnUntraced(function*(
  send: (command: Protocol.Command<string, unknown, unknown>) => Effect.Effect<unknown, Protocol.ProtocolError>,
  enabled = true
) {
  const ids = Kit.makeIds()
  const context = { id: ids.userContext(), browserContextId: "context" } as State.ContextEntry
  const first = { id: ids.navigable(), context, ended: false } as State.PageEntry
  const second = { id: ids.navigable(), context, ended: false } as State.PageEntry
  const handles = ["first", "second"] as Array<Automation.BrowsingContextHandle>
  const registry = Declarations.make()
  const scope: Adapter.DeclarationScope = { _tag: "UserContext", context: context.id }
  if (enabled) registry.add(scope, declaration, ids.registration())
  const process = { automation: { send } } as unknown as WebKitAutomation.Process
  const state = {
    ids,
    cleanupScope: Effect.runSync(Scope.make()),
    registry,
    contexts: new Map([[context.id, context]]),
    pages: new Map([[first.id, first], [second.id, second]]),
    pageHandles: new Map([[first, handles[0]!], [second, handles[1]!]]),
    connections: new Map(),
    errorPageFor: new Map(),
    pairing: yield* Semaphore.make(1),
    setupWait: SetupWait.make(),
    focusPermit: yield* Semaphore.make(1),
    capabilities: yield* SubscriptionRef.make({ entries: [{ name: "emulation.focus", status: "supported" }] }),
    automation: { process: () => process }
  } as unknown as State.State
  return { state, process, first, second, handles, scope }
})

const popupFixture = Effect.fnUntraced(function*(
  f: Effect.Success<ReturnType<typeof fixture>>,
  reply: (method: string) => Effect.Effect<void, Protocol.ProtocolError> = () => Effect.void
) {
  const popup = {
    ...f.second,
    popup: true,
    ready: yield* Deferred.make<void, Adapter.AdapterError>(),
    main: { id: f.second.id, children: new Set() }
  } as State.PageEntry
  const sent: Array<string> = []
  const target = {
    page: popup,
    ended: false,
    intercepts: new Map(),
    session: {
      key: "popup",
      send: () => Effect.succeed({ result: { value: 1 } }),
      start: (command: Protocol.Command<string, unknown, unknown>) =>
        Effect.sync(() => {
          sent.push(command.method)
          return Effect.suspend(() => reply(command.method)).pipe(
            Effect.as({
              result: command.method === "Page.getResourceTree"
                ? { frameTree: { frame: { id: "frame", loaderId: "loader", url: "about:blank", securityOrigin: "" } } }
                : { result: { value: "complete" } },
              received: 9
            })
          )
        })
    }
  } as unknown as State.TargetEntry
  popup.target = target
  f.state.pages.set(popup.id, popup)
  let setup: Effect.Effect<unknown, unknown> | undefined
  const emitted: Array<Parameters<State.State["buffer"]["emit"]>[0]["_tag"]> = []
  const state = {
    ...f.state,
    frames: new Map(),
    navigations: new Map(),
    documents: new Map(),
    buffer: {
      emit: (event: Parameters<State.State["buffer"]["emit"]>[0]) => emitted.push(event._tag),
      flush: Effect.void,
      start: (effect: Effect.Effect<unknown, unknown>) => {
        setup = effect
      }
    }
  } as unknown as State.State
  return { popup, target, state, sent, emitted, setup: () => setup }
})

// A created page whose inspector identity has already arrived and been paired.
const creationFixture = Effect.fnUntraced(function*(
  activate: Effect.Effect<unknown, Protocol.ProtocolError>,
  read: Effect.Effect<unknown, Protocol.ProtocolError> = Effect.succeed({ result: "true" })
) {
  const sent: Array<string> = []
  const f = yield* fixture((command) =>
    Effect.suspend(() => {
      sent.push(command.method)
      switch (command.method) {
        case "Automation.createBrowsingContext":
          state.pages.set(f.second.id, f.second)
          state.creating.set("context", 0)
          return Effect.succeed({ handle: "second" })
        case "Automation.switchToBrowsingContext":
          return activate
        case "Automation.evaluateJavaScriptFunction":
          return read
        case "Automation.closeBrowsingContext":
          f.second.ended = true
          return Effect.succeed({})
        default:
          return Effect.succeed({})
      }
    }), false)
  const state = {
    ...f.state,
    contexts: new Map([[f.second.context.id, f.second.context]]),
    pages: new Map(),
    creating: new Map(),
    root: () => ({ drainObserved: Effect.void }),
    buffer: { waitFor: (check: () => unknown) => Effect.sync(check) }
  } as unknown as State.State
  return { ...f, state, sent, create: Focus.createPageLaunched(state, f.second.context.id) }
})

// A created page whose handle the creation has yet to pair, in a context that emulates focus or keeps the system's.
// With `another`, the first page is another creation's in the same context, which this one's search comes to first.
const unpairedCreationFixture = Effect.fnUntraced(function*(
  { another = false, emulated = true, gate, overlapping = false }: {
    readonly another?: boolean
    readonly emulated?: boolean
    /** Two creations in turn make the two pages, and the first's never finishes its setup, unless `gate` is given. */
    readonly overlapping?: boolean
    /** Holds an Automation command, named with its window's handle, until the effect ends. */
    readonly gate?: (command: string) => Effect.Effect<void>
  } = {}
) {
  const unfinished = yield* Deferred.make<void, Adapter.AdapterError>()
  let made = 0
  const sent: Array<string> = []
  let markedHandle: string | undefined
  const f = yield* fixture((command) => {
    const params = (command.params ?? {}) as { handle?: string; browsingContextHandle?: string; function?: string }
    const handle = params.browsingContextHandle ?? params.handle
    const name = `${command.method} ${handle ?? ""}`.trim()
    const answer = Effect.sync((): unknown => {
      sent.push(name)
      switch (command.method) {
        case "Automation.createBrowsingContext":
          if (overlapping) {
            const page: State.PageEntry = made++ === 0 ? f.first : f.second
            state.pages.set(page.id, page)
            state.creating.set("context", 0)
            return { handle: made === 1 ? "first" : "second" }
          }
          if (another) state.pages.set(f.first.id, f.first)
          state.pages.set(f.second.id, f.second)
          state.creating.set("context", 0)
          return { handle: "second" }
        case "Automation.getBrowsingContexts":
          // A window whose page has ended is listed no more
          return {
            contexts: [...f.first.ended ? [] : [{ handle: "first" }], ...f.second.ended ? [] : [{ handle: "second" }]]
          }
        case "Automation.evaluateJavaScriptFunction":
          // Whether the page has focus or its window carries the pairing mark.
          return {
            result: params.function?.includes("hasFocus")
              ? "true"
              : JSON.stringify(handle === markedHandle)
          }
        case "Automation.closeBrowsingContext":
          // Closing the unfinished page ends it, which fails the wait for its setup
          if (overlapping && handle === "first") {
            f.first.ended = true
            Deferred.doneUnsafe(
              unfinished,
              Effect.fail(Kit.gone({ _tag: "Page", id: f.first.id }, new L1Target.Vanished({})))
            )
            return {}
          }
          f.second.ended = true
          return {}
        default:
          return { result: false }
      }
    })
    return gate === undefined ? answer : Effect.andThen(gate(name), answer)
  }, emulated)
  for (const [index, page] of [f.first, f.second].entries()) {
    const ready = yield* Deferred.make<void, Adapter.AdapterError>()
    yield* Deferred.succeed(ready, undefined)
    Object.assign(page, {
      ready,
      target: {
        ended: false,
        session: {
          send: (command: Protocol.Command<string, { readonly expression: string }, unknown>) =>
            Effect.sync(() => {
              markedHandle = command.params.expression.startsWith("delete ") ? undefined : f.handles[index]
              return { result: { value: true } }
            }),
          ended: Effect.never
        }
      }
    })
  }
  if (overlapping && gate === undefined) Object.assign(f.first, { ready: unfinished })
  const state = {
    ...f.state,
    contexts: new Map([[f.second.context.id, f.second.context]]),
    pages: new Map(),
    pageHandles: new Map(),
    pairedHandles: new Set(),
    creating: new Map(),
    root: () => ({ drainObserved: Effect.void }),
    buffer: {
      waitFor: (check: () => unknown) => Effect.sync(check),
      run: (effect: () => void) => Effect.sync(effect),
      // Work in the connection's scope, which has no operation's deadline
      start: (effect: Effect.Effect<unknown, unknown>) => {
        scope.push(Effect.runFork(effect))
      }
    }
  } as unknown as State.State
  const scope: Array<Fiber.Fiber<unknown, unknown>> = []
  yield* Effect.addFinalizer(() => Fiber.interruptAll(scope))
  return { ...f, state, sent, create: Focus.createPageLaunched(state, f.second.context.id) }
})

/** The error of a creation given 50 milliseconds, through the bounded adapter. */
const timedOut = (
  f: { readonly create: Effect.Effect<L1Target.NavigableId, unknown>; readonly second: State.PageEntry }
) =>
  BoundedAdapter.make({
    createPage: () => f.create,
    closePage: () => Effect.void
  } as unknown as Adapter.AdapterConnection).createPage(f.second.context.id).pipe(
    Operation.named("UserContext.newPage"),
    Deadline.within("50 millis"),
    Effect.flip
  )

/** Real time for what a timed-out creation leaves running, since its deadline is on the live clock. */
const settle = Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 50)))

// Execute commands and deliver their replies independently: receiving an activation reply is
// not the instant the display gave that window focus. Replay every runnable choice to cover
// all command/read/reply interleavings, including replies delayed past another confirmation.
// The two-popup case has no remaining opener (it closed); both popups are still live.
const focusOrderings = Effect.fnUntraced(function*(movesFocus: boolean, applying: boolean) {
  const remaining: Array<ReadonlyArray<number>> = [[]]
  const unsafe: Array<string> = []
  let completed = 0
  while (remaining.length > 0) {
    const prefix = remaining.pop()!
    yield* Effect.scoped(Effect.gen(function*() {
      const pending: Array<{ label: string; run: () => void }> = []
      const focused = new Set<string>(applying ? ["first"] : [])
      const trace: Array<string> = []
      const f = yield* fixture((command) =>
        Effect.gen(function*() {
          const reply = yield* Deferred.make<unknown>()
          const handle = (command.params as { browsingContextHandle: string }).browsingContextHandle
          const activating = command.method === "Automation.switchToBrowsingContext"
          const label = `${activating ? "activate" : "read"} ${handle}`
          pending.push({
            label,
            run: () => {
              let result: unknown = {}
              if (activating) {
                if (movesFocus) focused.clear()
                focused.add(handle)
              } else {
                result = { result: JSON.stringify(focused.has(handle)) }
              }
              pending.push({ label: `reply ${label}`, run: () => Deferred.doneUnsafe(reply, Effect.succeed(result)) })
            }
          })
          return yield* Deferred.await(reply)
        }), !applying)
      f.first.setup = yield* Deferred.make<void, Adapter.AdapterError>()
      f.second.setup = yield* Deferred.make<void, Adapter.AdapterError>()
      if (applying) {
        f.first.setup = undefined
        f.state.pages.delete(f.second.id)
      }
      const first = yield* Effect.forkChild(Effect.exit(
        applying
          ? declare(f.state, f.scope, declaration)
          : Focus.focusPage(f.state, f.first, f.handles[0]!, f.process).pipe(
            Effect.ensuring(Deferred.succeed(f.first.setup!, undefined))
          )
      ))
      yield* Effect.yieldNow
      if (applying) f.state.pages.set(f.second.id, f.second)
      const second = yield* Effect.forkChild(Effect.exit(
        Focus.focusPage(f.state, f.second, f.handles[1]!, f.process).pipe(
          Effect.ensuring(Deferred.succeed(f.second.setup!, undefined))
        )
      ))
      yield* Effect.yieldNow
      const choices: Array<number> = []
      while (pending.length > 0) {
        const depth = choices.length
        const choice = prefix[depth] ?? 0
        if (depth >= prefix.length) {
          for (let alternative = 1; alternative < pending.length; alternative++) {
            remaining.push([...choices, alternative])
          }
        }
        choices.push(choice)
        const next = pending.splice(choice, 1)[0]!
        trace.push(next.label)
        next.run()
        yield* Effect.yieldNow
      }
      assert.isDefined(first.pollUnsafe(), "first setup must finish after all replies")
      assert.isDefined(second.pollUnsafe(), "second setup must finish after all replies")
      const results = [yield* Fiber.join(first), yield* Fiber.join(second)]
      const refusals = results.filter((exit) => exit._tag === "Failure")
      for (const refusal of refusals) {
        assert.include(JSON.stringify(refusal), "window manager")
        assert.include(JSON.stringify(refusal), "emulation.focus")
      }
      if (movesFocus ? refusals.length === 0 : refusals.length !== 0) unsafe.push(trace.join(" -> "))
      completed++
    }))
  }
  // Focus is given and confirmed one page at a time per context, so each command waits for the one before it to
  // reply, and an ordering may be the only one
  assert.isAtLeast(completed, 1)
  assert.deepStrictEqual(unsafe, [], `${completed} orderings checked; ${unsafe.length} violated the focus contract`)
})

// Two emulated contexts, each a MiniBrowser process of its own on one display: a window manager moves focus across
// both, so the page given focus last must check the other context's page too. Either context's setup may start
// first, and every interleaving of commands and replies after that is replayed. With `applying`, the first context's
// page is given focus by its declaration rather than by its own setup.
const crossContextOrderings = Effect.fnUntraced(function*(movesFocus: boolean, applying: boolean) {
  const unsafe: Array<string> = []
  let completed = 0
  for (const firstStarts of [true, false]) {
    const remaining: Array<ReadonlyArray<number>> = [[]]
    while (remaining.length > 0) {
      const prefix = remaining.pop()!
      yield* Effect.scoped(Effect.gen(function*() {
        const pending: Array<{ label: string; run: () => void }> = []
        const focused = new Set<string>()
        const trace: Array<string> = []
        const f = yield* fixture((command) =>
          Effect.gen(function*() {
            const reply = yield* Deferred.make<unknown>()
            const handle = (command.params as { browsingContextHandle: string }).browsingContextHandle
            const activating = command.method === "Automation.switchToBrowsingContext"
            const label = `${activating ? "activate" : "read"} ${handle}`
            pending.push({
              label,
              run: () => {
                let result: unknown = {}
                if (activating) {
                  if (movesFocus) focused.clear()
                  focused.add(handle)
                } else {
                  result = { result: JSON.stringify(focused.has(handle)) }
                }
                pending.push({ label: `reply ${label}`, run: () => Deferred.doneUnsafe(reply, Effect.succeed(result)) })
              }
            })
            return yield* Deferred.await(reply)
          }), !applying)
        const other = { id: f.state.ids.userContext(), browserContextId: "other" } as State.ContextEntry
        Object.assign(f.second, { context: other })
        f.state.registry.add({ _tag: "UserContext", context: other.id }, declaration, f.state.ids.registration())
        f.second.setup = yield* Deferred.make<void, Adapter.AdapterError>()
        if (!applying) f.first.setup = yield* Deferred.make<void, Adapter.AdapterError>()
        const setups = [
          applying
            ? declare(f.state, f.scope, declaration)
            : Focus.focusPage(f.state, f.first, f.handles[0]!, f.process).pipe(
              Effect.ensuring(Deferred.succeed(f.first.setup!, undefined))
            ),
          Focus.focusPage(f.state, f.second, f.handles[1]!, f.process).pipe(
            Effect.ensuring(Deferred.succeed(f.second.setup!, undefined))
          )
        ]
        const fibers: Array<Fiber.Fiber<Exit.Exit<unknown, unknown>>> = []
        for (const setup of firstStarts ? setups : [...setups].reverse()) {
          fibers.push(yield* Effect.forkChild(Effect.exit(setup)))
          yield* Effect.yieldNow
        }
        const choices: Array<number> = []
        while (pending.length > 0) {
          const depth = choices.length
          const choice = prefix[depth] ?? 0
          if (depth >= prefix.length) {
            for (let alternative = 1; alternative < pending.length; alternative++) {
              remaining.push([...choices, alternative])
            }
          }
          choices.push(choice)
          const next = pending.splice(choice, 1)[0]!
          trace.push(next.label)
          next.run()
          yield* Effect.yieldNow
        }
        for (const fiber of fibers) assert.isDefined(fiber.pollUnsafe(), "every setup must finish after all replies")
        const results: Array<Exit.Exit<unknown, unknown>> = []
        for (const fiber of fibers) results.push(yield* Fiber.join(fiber))
        const refusals = results.filter((exit) => exit._tag === "Failure")
        for (const refusal of refusals) {
          assert.include(JSON.stringify(refusal), "window manager")
          assert.include(JSON.stringify(refusal), "emulation.focus")
        }
        if (movesFocus ? refusals.length === 0 : refusals.length !== 0) {
          unsafe.push(`${firstStarts ? "first" : "second"} starts: ${trace.join(" -> ")}`)
        }
        completed++
      }))
    }
  }
  // One permit for the whole browser gives and confirms focus one page at a time, across contexts: each start order
  // leaves one ordering, so a count above two means the contexts' setups interleaved
  assert.deepStrictEqual(unsafe, [], `${completed} orderings checked; ${unsafe.length} violated the focus contract`)
  assert.strictEqual(completed, 2, "one ordering for each context starting first")
})

describe("WebKit focus confirmation", () => {
  it.live("finishes a creation whose search waited on another's page, closed as its own creation timed out", () =>
    Effect.gen(function*() {
      const f = yield* unpairedCreationFixture({ overlapping: true })
      const create = (deadline: "100 millis" | "2 seconds") =>
        BoundedAdapter.make({
          createPage: () => Focus.createPageLaunched(f.state, f.second.context.id),
          closePage: () => Effect.void
        } as unknown as Adapter.AdapterConnection).createPage(f.second.context.id).pipe(
          Operation.named("UserContext.newPage"),
          Deadline.within(deadline),
          Effect.exit
        )
      const unanswered = yield* Effect.forkChild(create("100 millis"), { startImmediately: true })
      const other = yield* create("2 seconds")
      const first = Exit.findErrorOption(yield* Fiber.join(unanswered))
      assert(Option.isSome(first) && Deadline.isTimeout(first.value), "the unanswered creation didn't time out")
      assert.include(f.sent, "Automation.closeBrowsingContext first")
      assert.deepStrictEqual(other, Exit.succeed(f.second.id))
    }).pipe(Effect.scoped))

  it.live("leaves another creation's page to be set up after a creation is interrupted while pairing it", () =>
    Effect.gen(function*() {
      const firstLoad = yield* Deferred.make<void>()
      const pairing = yield* Deferred.make<void>()
      let held = false
      const f = yield* unpairedCreationFixture({
        overlapping: true,
        // The first creation waits on its window's load while the second pairs its page, whose check goes unanswered
        gate: (command) => {
          if (command === "Automation.waitForNavigationToComplete first") return Deferred.await(firstLoad)
          if (command !== "Automation.evaluateJavaScriptFunction first" || held) return Effect.void
          held = true
          return Deferred.succeed(pairing, undefined).pipe(Effect.andThen(Effect.never))
        }
      })
      const create = BoundedAdapter.make({
        createPage: () => Focus.createPageLaunched(f.state, f.second.context.id),
        closePage: () => Effect.void
      } as unknown as Adapter.AdapterConnection).createPage(f.second.context.id).pipe(
        Operation.named("UserContext.newPage"),
        Deadline.within("2 seconds"),
        Effect.exit
      )
      const own = yield* Effect.forkChild(create, { startImmediately: true })
      const interrupted = yield* Effect.forkChild(create, { startImmediately: true })
      yield* Deferred.await(pairing)
      yield* Fiber.interrupt(interrupted)
      yield* Deferred.succeed(firstLoad, undefined)
      assert.deepStrictEqual(yield* Fiber.join(own), Exit.succeed(f.first.id))
      assert.strictEqual(f.state.pageHandles.get(f.first), "first")
      assert.isTrue((yield* Effect.exit(Focus.pairedSetup(f.first)))._tag === "Success")
      yield* settle
      assert.include(f.sent, "Automation.closeBrowsingContext second")
      assert.notInclude(f.sent, "Automation.closeBrowsingContext first")
    }).pipe(Effect.scoped))

  it.live("fails a creation with its own page's end while another's page stays open", () =>
    Effect.gen(function*() {
      const f = yield* unpairedCreationFixture({ another: true })
      const ready = yield* Deferred.make<void, Adapter.AdapterError>()
      Object.assign(f.second, { ready })
      const creating = yield* Effect.forkChild(Effect.flip(f.create))
      yield* BrowserClock.live.sleep(100)
      f.second.ended = true
      const gone = Kit.gone({ _tag: "Page", id: f.second.id }, new L1Target.Vanished({}))
      yield* Deferred.fail(ready, gone)
      assert.strictEqual(yield* Fiber.join(creating), gone)
      assert.notInclude(f.sent, "Automation.closeBrowsingContext first")
    }).pipe(Effect.scoped), 15_000)

  it.effect("closes a created page and preserves its activation rejection", () =>
    Effect.gen(function*() {
      const error = new Protocol.ProtocolError({
        reason: new Protocol.Rejected({
          method: "Automation.switchToBrowsingContext",
          reason: "Unrecognized",
          code: -32000,
          description: "InternalError"
        })
      })
      const f = yield* creationFixture(Effect.fail(error))
      const result = yield* f.create.pipe(Effect.flip)
      assert.strictEqual(result.reason._tag, "Protocol")
      if (result.reason._tag === "Protocol") assert.strictEqual(result.reason.error, error)
      assert.isTrue(f.second.ended)
      assert.include(f.sent, "Automation.closeBrowsingContext")
      assert.isTrue(Option.isSome(yield* f.state.focusPermit.withPermitsIfAvailable(1)(Effect.void)))
    }))

  it.effect("closes a created page when interrupted during activation or while waiting for the focus permit", () =>
    Effect.gen(function*() {
      for (const queued of [false, true]) {
        const started = yield* Deferred.make<void>()
        const f = yield* creationFixture(Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)))
        if (queued) yield* f.state.focusPermit.take(1)
        const creating = yield* Effect.forkChild(f.create)
        if (queued) yield* Effect.yieldNow
        else yield* Deferred.await(started)
        yield* Fiber.interrupt(creating)
        assert.isTrue(f.second.ended)
        assert.include(f.sent, "Automation.closeBrowsingContext")
        if (queued) yield* f.state.focusPermit.release(1)
        assert.isTrue(Option.isSome(yield* f.state.focusPermit.withPermitsIfAvailable(1)(Effect.void)))
      }
    }))

  it.effect("waits for an emulated context's confirmation before activating a system-focus page", () =>
    Effect.gen(function*() {
      const reading = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const f = yield* creationFixture(
        Effect.succeed({}),
        Deferred.succeed(reading, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.as({ result: "true" })
        )
      )
      const emulated = { id: f.state.ids.userContext(), browserContextId: "emulated" } as State.ContextEntry
      Object.assign(f.first, { context: emulated, focusGiven: true })
      const popup = { id: f.state.ids.navigable(), context: emulated, ended: false } as State.PageEntry
      f.state.pages.set(f.first.id, f.first)
      f.state.pages.set(popup.id, popup)
      f.state.pageHandles.set(popup, "popup" as Automation.BrowsingContextHandle)
      f.state.registry.add({ _tag: "UserContext", context: emulated.id }, declaration, f.state.ids.registration())
      const confirming = yield* Effect.forkChild(
        Focus.focusPage(f.state, popup, "popup" as Automation.BrowsingContextHandle, f.process)
      )
      yield* Deferred.await(reading)
      const creating = yield* Effect.forkChild(f.create)
      yield* Effect.yieldNow
      assert.strictEqual(f.sent.filter((method) => method === "Automation.switchToBrowsingContext").length, 1)
      assert.isUndefined(creating.pollUnsafe())
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(confirming)
      assert.strictEqual(yield* Fiber.join(creating), f.second.id)
      assert.strictEqual(f.sent.filter((method) => method === "Automation.switchToBrowsingContext").length, 2)
      assert.strictEqual(f.sent.filter((method) => method === "Automation.evaluateJavaScriptFunction").length, 1)
    }))

  it.effect("cleans up a created page at its deadline while another focus check holds the permit", () =>
    Effect.gen(function*() {
      const f = yield* creationFixture(Effect.succeed({}))
      // A popup's focus confirmation can hold this permit while its page has an open dialog.
      yield* f.state.focusPermit.take(1)
      const adapter = BoundedAdapter.make({
        createPage: () => f.create,
        closePage: () => Effect.void
      } as unknown as Adapter.AdapterConnection)
      yield* Effect.gen(function*() {
        const result = yield* adapter.createPage(f.second.context.id).pipe(
          Operation.named("UserContext.newPage"),
          Deadline.within("50 millis"),
          Effect.flip
        )
        assert.isTrue(Deadline.isTimeout(result), "the caller receives its timeout")
        yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 50)))
        assert.include(
          f.sent,
          "Automation.closeBrowsingContext",
          "an already paired page must not stay open behind the permit after its deadline"
        )
      }).pipe(Effect.ensuring(f.state.focusPermit.release(1)))
    }))

  it.effect("does not activate when the focus deadline has already passed", () =>
    Effect.gen(function*() {
      const f = yield* creationFixture(Effect.succeed({}))
      const deadline = yield* BrowserClock.after(-1)
      const result = yield* Focus.withFocusPermit(
        f.state,
        Focus.activateWindow(f.handles[1]!, f.process)
      ).pipe(
        Effect.provideService(ProtocolClient.CommandDeadline, Option.some(deadline)),
        Effect.exit
      )
      assert.notInclude(f.sent, "Automation.switchToBrowsingContext")
      assert.strictEqual(result._tag, "Failure")
      assert.isTrue(Option.isSome(yield* f.state.focusPermit.withPermitsIfAvailable(1)(Effect.void)))
    }))

  it.effect("does not activate background setup after its creation times out and starts closing the page", () =>
    Effect.gen(function*() {
      const f = yield* unpairedCreationFixture()
      const closing = yield* Deferred.make<void>()
      const closed = yield* Deferred.make<void>()
      const send = f.process.automation.send
      Object.assign(f.process.automation, {
        send: (command: Protocol.Command<string, unknown, unknown>) =>
          command.method === "Automation.closeBrowsingContext"
            ? Deferred.succeed(closing, undefined).pipe(
              Effect.andThen(Deferred.await(closed)),
              Effect.andThen(send(command))
            )
            : send(command)
      })
      // Another creation has paired this page and started its setup in the connection's scope.
      f.state.pageHandles.set(f.second, f.handles[1]!)
      const setup = yield* Deferred.make<void, Adapter.AdapterError>()
      f.second.setup = setup
      yield* f.state.focusPermit.take(1)
      f.state.buffer.start(
        Focus.afterPairing(f.state, f.second, f.handles[1]!, f.process).pipe(
          Effect.ensuring(Deferred.succeed(setup, undefined))
        )
      )
      yield* Effect.gen(function*() {
        assert.isTrue(Deadline.isTimeout(yield* timedOut(f)))
        yield* Deferred.await(closing)
        yield* f.state.focusPermit.release(1)
        yield* settle
        assert.notInclude(f.sent, "Automation.switchToBrowsingContext second")
      }).pipe(Effect.ensuring(Deferred.succeed(closed, undefined)))
    }))

  it.effect("cleans up an emulated-focus page at its deadline while another focus check holds the permit", () =>
    Effect.gen(function*() {
      const f = yield* unpairedCreationFixture()
      yield* f.state.focusPermit.take(1)
      yield* Effect.gen(function*() {
        assert.isTrue(Deadline.isTimeout(yield* timedOut(f)), "the caller receives its timeout")
        yield* settle
        assert.include(f.sent, "Automation.closeBrowsingContext second")
      }).pipe(Effect.ensuring(f.state.focusPermit.release(1)))
    }))

  for (const emulated of [false, true]) {
    it.effect(`never activates a page whose ${emulated ? "emulated" : "system"}-focus creation gave up in the queue`, () =>
      Effect.gen(function*() {
        const f = yield* unpairedCreationFixture({ emulated })
        yield* f.state.focusPermit.take(1)
        yield* timedOut(f)
        yield* settle
        yield* f.state.focusPermit.release(1)
        yield* settle
        assert.notInclude(f.sent, "Automation.switchToBrowsingContext second")
        assert.isTrue(Option.isSome(yield* f.state.focusPermit.withPermitsIfAvailable(1)(Effect.void)))
      }))
  }

  it.effect("cleans up a page at its deadline while the setup another creation started for it is queued", () =>
    Effect.gen(function*() {
      const f = yield* unpairedCreationFixture()
      // Paired by another creation's search, whose setup of it has yet to finish
      f.state.pageHandles.set(f.second, f.handles[1]!)
      f.second.setup = yield* Deferred.make<void, Adapter.AdapterError>()
      assert.isTrue(Deadline.isTimeout(yield* timedOut(f)))
      yield* settle
      assert.include(f.sent, "Automation.closeBrowsingContext second")
    }))

  it.effect("fails a creation whose page another creation's setup found it couldn't keep focused", () =>
    Effect.gen(function*() {
      const f = yield* unpairedCreationFixture()
      f.state.pageHandles.set(f.second, f.handles[1]!)
      const setup = yield* Deferred.make<void, Adapter.AdapterError>()
      f.second.setup = setup
      const creating = yield* Effect.forkChild(Effect.flip(f.create))
      yield* settle
      assert.isUndefined(creating.pollUnsafe())
      const refusal = Kit.unsupported("emulation.focus", "the display cannot keep every page focused")
      f.second.focusFailure = refusal
      yield* Deferred.succeed(setup, undefined)
      assert.strictEqual(yield* Fiber.join(creating), refusal)
      assert.include(f.sent, "Automation.closeBrowsingContext second")
    }))

  it.effect("fails the one of two overlapping creations whose page a display that moves focus refuses", () =>
    Effect.gen(function*() {
      const f = yield* unpairedCreationFixture()
      const loaded = yield* Deferred.make<void>()
      const background = yield* Deferred.make<void>()
      const opened = [{ handle: "first", page: f.first }, { handle: "second", page: f.second }]
      const creations = [...opened]
      let focused: string | undefined
      const send = f.process.automation.send
      Object.assign(f.process.automation, {
        send: (command: Protocol.Command<string, unknown, unknown>) =>
          Effect.suspend(() => {
            const params = (command.params ?? {}) as {
              handle?: string
              browsingContextHandle?: string
              function?: string
            }
            const handle = params.browsingContextHandle ?? params.handle
            switch (command.method) {
              case "Automation.createBrowsingContext": {
                const created = creations.shift()!
                f.state.pages.set(created.page.id, created.page)
                return Effect.succeed({ handle: created.handle })
              }
              // The first creation's document loads only once the second's search has paired its page
              case "Automation.waitForNavigationToComplete":
                return handle === "first" ? Effect.as(Deferred.await(loaded), {}) : Effect.succeed({})
              case "Automation.switchToBrowsingContext":
                focused = handle
                return send(command)
              case "Automation.evaluateJavaScriptFunction":
                return params.function?.includes("hasFocus")
                  ? Effect.succeed({ result: JSON.stringify(focused === handle) })
                  : send(command)
              case "Automation.closeBrowsingContext":
                f.sent.push(`${command.method} ${handle}`)
                opened.find((each) => each.handle === handle)!.page.ended = true
                return Effect.succeed({})
              default:
                return send(command)
            }
          })
      })
      // The connection's scope gets to the first page's setup after the second creation has given its own page focus
      const start = f.state.buffer.start
      Object.assign(f.state.buffer, {
        start: (effect: Effect.Effect<unknown, unknown>) => start(Effect.andThen(Deferred.await(background), effect))
      })
      const first = yield* Effect.forkChild(Effect.flip(f.create))
      yield* Effect.yieldNow
      assert.strictEqual(yield* f.create, f.second.id, "nothing had focus to lose when the second page took it")
      assert.strictEqual(
        f.state.pageHandles.get(f.first),
        "first",
        "the second creation's search paired the first page"
      )
      yield* Deferred.succeed(loaded, undefined)
      yield* settle
      assert.isUndefined(first.pollUnsafe(), "the first creation waits for its page's setup")
      yield* Deferred.succeed(background, undefined)
      const refusal = yield* Fiber.join(first)
      assert(refusal.reason._tag === "Unsupported", String(refusal))
      assert.strictEqual(refusal.reason.capability, "emulation.focus")
      assert.deepStrictEqual(
        f.sent.filter((command) => command.startsWith("Automation.closeBrowsingContext")),
        ["Automation.closeBrowsingContext first"]
      )
    }))

  it.effect("leaves another creation's page to be set up after the creation that paired it times out", () =>
    Effect.gen(function*() {
      const f = yield* unpairedCreationFixture({ another: true })
      yield* f.state.focusPermit.take(1)
      assert.isTrue(Deadline.isTimeout(yield* timedOut(f)))
      yield* settle
      yield* f.state.focusPermit.release(1)
      yield* settle
      assert.strictEqual(f.state.pageHandles.get(f.first), "first", "the search paired the other page too")
      assert.isTrue((yield* Effect.exit(Focus.pairedSetup(f.first)))._tag === "Success")
      assert.isUndefined(f.first.focusFailure, "one creation's deadline is no failure of another's page")
      assert.include(f.sent, "Automation.switchToBrowsingContext first")
    }))

  for (const applying of [false, true]) {
    for (const movesFocus of [false, true]) {
      it.effect(`checks every ordering of ${applying ? "applyFocus and a popup" : "two popups"} on a display that ${movesFocus ? "moves" : "keeps"} focus`, () =>
        focusOrderings(movesFocus, applying))
    }
  }

  for (const applying of [false, true]) {
    for (const movesFocus of [false, true]) {
      it.effect(`checks every ordering of ${applying ? "applyFocus and a popup" : "two popups"} in two contexts on a display that ${movesFocus ? "moves" : "keeps"} focus`, () =>
        crossContextOrderings(movesFocus, applying))
    }
  }

  it.effect("closes a paired popup while its focus setup is still waiting for a reply", () =>
    Effect.gen(function*() {
      const focusing = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const sent: Array<string> = []
      const f = yield* fixture((command) => {
        sent.push(command.method)
        switch (command.method) {
          case "Automation.getBrowsingContexts":
            return Effect.succeed({ contexts: [{ handle: "second" }] })
          case "Automation.evaluateJavaScriptFunction":
            return Effect.succeed({ result: "true" })
          case "Automation.switchToBrowsingContext":
            return Deferred.succeed(focusing, undefined).pipe(Effect.andThen(Deferred.await(release)), Effect.as({}))
          default:
            return Effect.succeed({})
        }
      })
      f.second.target = {
        ended: false,
        session: { send: () => Effect.succeed({ result: { value: true } }) }
      } as unknown as State.TargetEntry
      f.state.pageHandles.delete(f.second)
      const state = { ...f.state, pairedHandles: new Set() } as State.State
      yield* Focus.pageHandleOf(state, f.second).pipe(Effect.forkChild)
      yield* Deferred.await(focusing)
      assert.strictEqual(state.pageHandles.get(f.second), "second", "the popup's identity is already known")
      yield* Focus.closePageLaunched(state, f.second.id, { runBeforeUnload: false }).pipe(Effect.forkChild)
      yield* Effect.yieldNow
      assert.include(sent, "Automation.closeBrowsingContext", "closing must not wait for focus setup to finish")
    }))

  it.effect("closes a popup when closing starts before pairing discovers its handle", () =>
    Effect.gen(function*() {
      const pairing = yield* Deferred.make<void>()
      const paired = yield* Deferred.make<void>()
      const focusing = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const sent: Array<string> = []
      const f = yield* fixture((command) => {
        sent.push(command.method)
        switch (command.method) {
          case "Automation.getBrowsingContexts":
            return Deferred.succeed(pairing, undefined).pipe(
              Effect.andThen(Deferred.await(paired)),
              Effect.as({ contexts: [{ handle: "second" }] })
            )
          case "Automation.evaluateJavaScriptFunction":
            return Effect.succeed({ result: "true" })
          case "Automation.switchToBrowsingContext":
            return Deferred.succeed(focusing, undefined).pipe(Effect.andThen(Deferred.await(release)), Effect.as({}))
          default:
            return Effect.succeed({})
        }
      })
      f.second.target = {
        ended: false,
        session: { send: () => Effect.succeed({ result: { value: true } }) }
      } as unknown as State.TargetEntry
      f.state.pageHandles.delete(f.second)
      const state = { ...f.state, pairedHandles: new Set() } as State.State
      yield* Focus.pageHandleOf(state, f.second).pipe(Effect.forkChild)
      yield* Deferred.await(pairing)
      yield* Focus.closePageLaunched(state, f.second.id, { runBeforeUnload: false }).pipe(Effect.forkChild)
      yield* Effect.yieldNow
      yield* Deferred.succeed(paired, undefined)
      yield* Deferred.await(focusing)
      yield* Effect.yieldNow
      assert.strictEqual(state.pageHandles.get(f.second), "second", "the popup's identity is now known")
      assert.include(sent, "Automation.closeBrowsingContext", "closing must not wait for focus setup to finish")
    }))

  it.effect("keeps a popup pairing failure when its initialization gate settles", () =>
    Effect.gen(function*() {
      const error = new Protocol.ProtocolError({
        reason: new Protocol.Rejected({
          method: "Automation.getBrowsingContexts",
          reason: "Unrecognized",
          code: -32000,
          description: "InternalError"
        })
      })
      const f = yield* fixture(() => Effect.fail(error))
      const { popup, state, target, setup } = yield* popupFixture(f)
      const snapshot = yield* Targets.snapshot(state, target, true, false)
      yield* snapshot.apply
      assert.isDefined(setup())
      const pairing = yield* Effect.exit(setup()!)
      assert.strictEqual(pairing._tag, "Failure", "the Automation pairing command was rejected")
      assert.include(JSON.stringify(pairing), "InternalError")
      const settled = yield* Deferred.isDone(popup.initialization!)
      assert.isTrue(settled, "failure must settle the gate")
      const operation = yield* State.pageOf(state, popup.id).pipe(Effect.exit)
      assert.strictEqual(operation._tag, "Failure", "settling the gate must preserve the pairing failure")
    }))

  it.effect("starts pairing a popup with a declared viewport under system focus", () =>
    Effect.gen(function*() {
      const f = yield* fixture(() => Effect.never, false)
      f.state.registry.add(f.scope, {
        _tag: "Override",
        override: { _tag: "Viewport", width: 400, height: 500, deviceScaleFactor: 1, mobile: false }
      }, f.state.ids.registration())
      const { popup, setup, state, target } = yield* popupFixture(f)
      assert.isFalse(Focus.focusEmulated(state, popup))
      const snapshot = yield* Targets.snapshot(state, target, true)
      yield* snapshot.apply
      assert.isDefined(setup())
      assert.isDefined(popup.initialization)
      assert.isFalse(yield* Deferred.isDone(popup.initialization!))
    }))

  it.effect("writes a popup's initial-load declarations while the page proxy's pause reply is pending", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const connecting = yield* WebKitAdapter.connect(browser.transport, {
        ownership: "launched",
        sink: () => Effect.void,
        automation: {
          first: {
            browserName: "MiniBrowser",
            browserVersion: "2.54.1",
            classifyDisconnect: Effect.succeed(new L1Target.ConnectionLost({})),
            automation: { subscribe: () => Effect.succeed(Stream.empty) }
          }
        } as unknown as WebKitAutomation.Group
      }).pipe(Effect.forkChild)
      const enable = yield* browser.next
      assert.strictEqual(enable.method, "Envelope.enable")
      yield* browser.receive({ id: enable.id, result: {} })
      const connection = yield* Fiber.join(connecting)
      const scope = { _tag: "UserContext", context: connection.defaultContext } as const
      yield* connection.declare(scope, {
        _tag: "Override",
        override: { _tag: "ExtraHeaders", headers: { foo: "bar" } }
      })
      yield* connection.declare(scope, {
        _tag: "InitScript",
        source: "window.injected = 123",
        world: { _tag: "Main" },
        phase: "user",
        timing: "beforeAuthorScript",
        workers: false,
        after: []
      })
      yield* connection.declare(scope, { _tag: "Intercept", patterns: ["*"], phases: ["request"] })
      yield* browser.receive({
        method: "Envelope.pageProxyCreated",
        params: { pageProxyId: "5", browserContextId: "default" }
      })
      const pause = yield* browser.next
      assert.strictEqual(pause.method, "Target.setPauseOnStart")
      yield* browser.receive({
        pageProxyId: "5",
        method: "Target.targetCreated",
        params: { targetInfo: { targetId: "popup", type: "page" } }
      })
      const methods = [
        "Page.enable",
        "Page.getResourceTree",
        "Network.enable",
        "Network.setExtraHTTPHeaders",
        "Page.setBootstrapScript",
        "Network.setInterceptionEnabled",
        "Network.addInterception",
        "Runtime.enable",
        "Console.enable",
        "Worker.enable",
        "Runtime.evaluate"
      ]
      yield* TestClock.adjust(0)
      const pending = yield* browser.pending
      const sentCommands = yield* Effect.replicateEffect(browser.next, pending)
      yield* browser.lose("End of scripted inspector traffic")
      yield* connection.closed
      assert.deepStrictEqual(
        sentCommands.map((sent) => {
          assert.strictEqual(sent.method, "Target.sendMessageToTarget")
          assert.strictEqual(sent.params?.targetId, "popup")
          return (JSON.parse(sent.params!.message as string) as Sent).method
        }),
        methods,
        "all setup writes must precede every reply"
      )
    }))

  for (const reject of [false, true]) {
    it.effect(`pipelines popup declarations before runtime and console replay (declaration rejection: ${reject})`, () =>
      Effect.gen(function*() {
        const f = yield* fixture(() => Effect.never, false)
        f.state.registry.add(f.scope, {
          _tag: "Override",
          override: { _tag: "ExtraHeaders", headers: { foo: "bar" } }
        }, f.state.ids.registration())
        f.state.registry.add(f.scope, {
          _tag: "InitScript",
          source: "window.injected = 123",
          world: { _tag: "Main" },
          phase: "user",
          timing: "beforeAuthorScript",
          workers: false,
          after: []
        }, f.state.ids.registration())
        f.state.registry.add(f.scope, {
          _tag: "Intercept",
          patterns: ["*"],
          phases: ["request"]
        }, f.state.ids.registration())
        const error = new Protocol.ProtocolError({
          reason: new Protocol.Rejected({
            method: "Page.setBootstrapScript",
            reason: "Unrecognized",
            code: -32000,
            description: "InternalError"
          })
        })
        const { emitted, popup, sent, state, target } = yield* popupFixture(f, (method) => {
          assert.strictEqual(sent.at(-1), "Runtime.evaluate", "setup must write every command before awaiting replies")
          return reject && method === "Page.setBootstrapScript" ? Effect.fail(error) : Effect.void
        })
        const snapshot = yield* Targets.snapshot(state, target, true)
        assert.strictEqual(snapshot.through, 9)
        assert.deepStrictEqual(sent, [
          "Page.enable",
          "Page.getResourceTree",
          "Network.enable",
          "Network.setExtraHTTPHeaders",
          "Page.setBootstrapScript",
          "Network.setInterceptionEnabled",
          "Network.addInterception",
          "Runtime.enable",
          "Console.enable",
          "Worker.enable",
          "Runtime.evaluate"
        ])
        yield* snapshot.apply
        assert.include(emitted, reject ? "PageInitializationFailed" : "PageReady")
        assert.notInclude(emitted, reject ? "PageReady" : "PageInitializationFailed")
        const readiness = yield* Deferred.await(popup.ready).pipe(Effect.exit)
        assert.strictEqual(readiness._tag, reject ? "Failure" : "Success")
      }))
  }

  it.effect("fails an operation waiting on a popup's setup once the popup closes", () =>
    Effect.gen(function*() {
      const f = yield* fixture(() => Effect.never)
      const popup = {
        ...f.second,
        popup: true,
        initialization: yield* Deferred.make<void>(),
        ready: yield* Deferred.make<void, Adapter.AdapterError>()
      } as State.PageEntry
      Object.assign(popup, { main: { id: popup.id, page: popup, children: new Set(), navigations: new Map() } })
      const state = {
        ...f.state,
        pages: new Map([[popup.id, popup]]),
        frames: new Map(),
        navigables: new Map(),
        endedPages: new Map(),
        pagesByProxy: new Map(),
        requests: new Map(),
        obligations: new Map(),
        buffer: { emit: () => {}, later: () => {} }
      } as unknown as State.State
      const waiting = yield* Effect.forkChild(State.pageOf(state, popup.id))
      yield* Effect.yieldNow
      assert.strictEqual(waiting.pollUnsafe(), undefined, "the operation waits for the popup's setup")
      Tree.endPage(state, popup, new L1Target.PageClosed({ by: "command" }), "closed")
      yield* Effect.yieldNow
      const exit = waiting.pollUnsafe()
      assert.isDefined(exit, "the popup's closing ends the wait, whatever its setup is doing")
      assert.strictEqual(exit!._tag, "Failure")
      assert.include(JSON.stringify(exit), "PageClosed")
    }))

  it.effect("ends a wait on paired setup when the page ends after initialization", () =>
    Effect.gen(function*() {
      const f = yield* fixture(() => Effect.never)
      const popup = {
        ...f.second,
        setup: yield* Deferred.make<void, Adapter.AdapterError>(),
        ready: yield* Deferred.make<void, Adapter.AdapterError>()
      } as State.PageEntry
      Object.assign(popup, { main: { id: popup.id, page: popup, children: new Set(), navigations: new Map() } })
      const state = {
        ...f.state,
        pages: new Map([[popup.id, popup]]),
        pageHandles: new Map([[popup, f.handles[1]!]]),
        frames: new Map(),
        navigables: new Map(),
        endedPages: new Map(),
        pagesByProxy: new Map(),
        requests: new Map(),
        obligations: new Map(),
        buffer: { emit: () => {}, later: () => {} }
      } as unknown as State.State
      const waiting = yield* Effect.forkChild(Focus.pageHandleOf(state, popup))
      yield* Effect.yieldNow
      assert.strictEqual(waiting.pollUnsafe(), undefined)
      Tree.endPage(state, popup, new L1Target.PageClosed({ by: "command" }), "closed")
      yield* Effect.yieldNow
      const exit = waiting.pollUnsafe()
      assert.isDefined(exit, "ending the page must settle its paired setup gate too")
      assert.strictEqual(exit!._tag, "Failure")
      assert.include(JSON.stringify(exit), "PageClosed")
    }))

  it.effect("settles paired setup when the fiber giving focus is interrupted", () =>
    Effect.gen(function*() {
      const focusing = yield* Deferred.make<void>()
      const f = yield* fixture((command) => {
        switch (command.method) {
          case "Automation.getBrowsingContexts":
            return Effect.succeed({ contexts: [{ handle: "second" }] })
          case "Automation.evaluateJavaScriptFunction":
            return Effect.succeed({ result: "true" })
          case "Automation.switchToBrowsingContext":
            return Deferred.succeed(focusing, undefined).pipe(Effect.andThen(Effect.never))
          default:
            return Effect.succeed({})
        }
      })
      f.second.target = {
        ended: false,
        session: { send: () => Effect.succeed({ result: { value: true } }) }
      } as unknown as State.TargetEntry
      f.state.pageHandles.delete(f.second)
      const state = { ...f.state, pairedHandles: new Set() } as State.State
      const pairing = yield* Effect.forkChild(Focus.pageHandleOf(state, f.second))
      yield* Deferred.await(focusing)
      yield* Fiber.interrupt(pairing)
      const exit = yield* Effect.exit(Focus.pairedSetup(f.second))
      assert.strictEqual(exit._tag, "Failure")
      assert.include(JSON.stringify(exit), "Vanished")
    }))

  it.effect("does not gate ordinary lookups outside an emulated context or when attached", () =>
    Effect.gen(function*() {
      const f = yield* fixture(() => Effect.never, false)
      assert.strictEqual(yield* State.pageOf(f.state, f.first.id), f.first)
      const attached = { ...f.state, automation: undefined } as State.State
      assert.strictEqual(yield* State.pageOf(attached, f.first.id), f.first)
      assert.isUndefined(f.first.initialization)
      assert.isUndefined(f.first.setup)
    }))

  it.effect("ignores a page that ends while its focus read is pending", () =>
    Effect.gen(function*() {
      const reading = yield* Deferred.make<void>()
      const reply = yield* Deferred.make<void>()
      const f = yield* fixture(() =>
        Deferred.succeed(reading, undefined).pipe(
          Effect.andThen(Deferred.await(reply)),
          Effect.as({ result: "false" })
        )
      )
      const checking = yield* Effect.forkChild(Focus.confirmFocus(f.state, [f.first]))
      yield* Deferred.await(reading)
      f.first.ended = true
      yield* Deferred.succeed(reply, undefined)
      yield* Fiber.join(checking)
    }))

  it.effect("preserves an evaluation failure while checking another live page", () =>
    Effect.gen(function*() {
      const error = new Protocol.ProtocolError({
        reason: new Protocol.Rejected({
          method: "Automation.evaluateJavaScriptFunction",
          reason: "Unrecognized",
          code: -32000,
          description: "JavaScriptError"
        })
      })
      const f = yield* fixture((command) =>
        command.method === "Automation.switchToBrowsingContext"
          ? Effect.succeed({})
          : Effect.fail(error)
      )
      f.first.focusGiven = true
      const exit = yield* Focus.focusPage(f.state, f.second, f.handles[1]!, f.process).pipe(Effect.exit)
      assert.strictEqual(exit._tag, "Failure", "a failed measurement does not confirm focus")
    }))

  it.effect("does not accept an evaluation without a boolean focus result", () =>
    Effect.gen(function*() {
      const f = yield* fixture(() => Effect.succeed({ result: "" }))
      f.first.focusGiven = true
      const exit = yield* Focus.focusPage(f.state, f.second, f.handles[1]!, f.process).pipe(Effect.exit)
      assert.strictEqual(exit._tag, "Failure", "an absent result does not confirm focus")
    }))

  it.effect("surfaces a popup's recorded focus refusal on its next activation", () =>
    Effect.gen(function*() {
      const f = yield* fixture(() => Effect.succeed({}))
      f.second.focusFailure = Kit.unsupported("emulation.focus", "the display cannot keep every page focused")
      const exit = yield* Focus.activatePageLaunched(f.state, f.second.id).pipe(Effect.exit)
      assert.strictEqual(exit._tag, "Failure", "popup initialization must not fail only in a warning")
    }))

  it.effect("holds an operation on a popup until its setup settles, then fails it with the refusal", () =>
    Effect.gen(function*() {
      const sent: Array<string> = []
      const f = yield* fixture((command) => Effect.sync(() => sent.push(command.method)).pipe(Effect.as({})))
      const initialization = yield* Deferred.make<void>()
      f.second.initialization = initialization
      const activating = yield* Effect.forkChild(Focus.activatePageLaunched(f.state, f.second.id))
      yield* Effect.yieldNow
      assert.strictEqual(activating.pollUnsafe(), undefined, "the operation waits for the popup's setup")
      f.second.focusFailure = Kit.unsupported("emulation.focus", "the display cannot keep every page focused")
      yield* Deferred.succeed(initialization, undefined)
      const exit = yield* Fiber.await(activating)
      assert(exit._tag === "Failure", "the operation fails with the setup's refusal")
      assert.deepStrictEqual(sent, [], "nothing is sent to a page whose setup failed")
    }))

  it.effect("closes a page whose setup failed", () =>
    Effect.gen(function*() {
      const sent: Array<string> = []
      const f = yield* fixture((command) => Effect.sync(() => sent.push(command.method)).pipe(Effect.as({})))
      f.second.focusFailure = Kit.unsupported("emulation.focus", "the display cannot keep every page focused")
      yield* Focus.closePageLaunched(f.state, f.second.id, { runBeforeUnload: false })
      assert.deepStrictEqual(sent, ["Automation.closeBrowsingContext"])
    }))

  it.effect("focuses all existing pages before testing that they retained focus", () =>
    Effect.gen(function*() {
      const focused = new Set<string>()
      const f = yield* fixture((command) =>
        Effect.sync(() => {
          const handle = (command.params as { browsingContextHandle: string }).browsingContextHandle
          if (command.method === "Automation.switchToBrowsingContext") {
            focused.add(handle)
            return {}
          }
          return { result: JSON.stringify(focused.has(handle)) }
        }), false)
      // On a display without a window manager, each window keeps focus once activated.
      const exit = yield* declare(f.state, f.scope, declaration).pipe(Effect.scoped, Effect.exit)
      assert.strictEqual(exit._tag, "Success")
      assert.strictEqual(focused.size, 2)
      assert.strictEqual(f.state.registry.all().length, 0, "release removes the focus declaration")
    }))
})
