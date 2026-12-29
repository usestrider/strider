/**
 * The CDP adapter's state, without a browser: a page that ended takes its input state with it, and an operation
 * that names it after gets `Gone` with the page's reason, never `Foreign`; a redirect's hops each get the headers
 * the network received for them, in whatever order the browser's events come; a realm that ended takes its handles.
 */
import { assert, describe, it } from "@effect/vitest"
import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Headers from "effect/http/Headers"
import * as Logger from "effect/Logger"
import * as Option from "effect/Option"
import * as Queue from "effect/Queue"
import * as Redacted from "effect/Redacted"
import * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import { TestClock } from "effect/testing"
import { runInNewContext } from "node:vm"
import type * as CdpRuntime from "../src/cdp/Runtime.ts"
import * as Deadline from "../src/Deadline.ts"
import type * as Adapter from "../src/internal/adapter.ts"
import * as Kit from "../src/internal/adapterKit.ts"
import * as BoundedAdapter from "../src/internal/boundedAdapter.ts"
import * as BrowserClock from "../src/internal/browserClock.ts"
import * as Capture from "../src/internal/cdpAdapter/capture.ts"
import * as Contexts from "../src/internal/cdpAdapter/contexts.ts"
import * as Declare from "../src/internal/cdpAdapter/declare.ts"
import * as Evaluation from "../src/internal/cdpAdapter/evaluation.ts"
import * as Geometry from "../src/internal/cdpAdapter/geometry.ts"
import * as CdpInput from "../src/internal/cdpAdapter/input.ts"
import * as Navigation from "../src/internal/cdpAdapter/navigation.ts"
import * as Network from "../src/internal/cdpAdapter/network.ts"
import * as Obligations from "../src/internal/cdpAdapter/obligations.ts"
import * as Responses from "../src/internal/cdpAdapter/responses.ts"
import * as State from "../src/internal/cdpAdapter/state.ts"
import * as Targets from "../src/internal/cdpAdapter/targets.ts"
import * as Tree from "../src/internal/cdpAdapter/tree.ts"
import * as CdpWire from "../src/internal/cdpWire.ts"
import * as Cleanup from "../src/internal/declarationCleanup.ts"
import * as Fold from "../src/internal/fold.ts"
import * as Handles from "../src/internal/handles.ts"
import * as Handoff from "../src/internal/handoff.ts"
import * as HeaderFields from "../src/internal/headerFields.ts"
import * as Ingestion from "../src/internal/ingestion.ts"
import * as Input from "../src/internal/input.ts"
import * as Matrix from "../src/internal/matrix.ts"
import type * as Model from "../src/internal/model.ts"
import * as Groups from "../src/internal/objectGroups.ts"
import * as Operation from "../src/internal/operation.ts"
import * as Ownership from "../src/internal/ownership.ts"
import * as ProtocolClient from "../src/internal/protocolClient.ts"
import * as Retired from "../src/internal/retired.ts"
import type * as Runtime from "../src/internal/runtime.ts"
import * as Serialization from "../src/internal/serialization.ts"
import * as Request from "../src/NetworkRequest.ts"
import type * as Page from "../src/Page.ts"
import * as Protocol from "../src/protocol/Protocol.ts"
import * as Target from "../src/Target.ts"
import * as Url from "../src/Url.ts"
import { viewportTap } from "./integration/viewportProbe.ts"
import { makeBrowser } from "./utils/FakeBrowser.ts"
import { onTestClock, withProtocolScheduler } from "./utils/ProtocolScheduler.ts"

const session = {
  key: "S1",
  send: () => Effect.succeed({}),
  // Through the fake's own `send`, which a test may replace; its replies come with no events before them
  sendSequenced(this: ProtocolClient.Session, command: Protocol.Command<string, unknown, unknown>) {
    return this.send(command).pipe(Effect.map((result) => ({ result, received: 0 })))
  },
  sendOrdered(
    this: ProtocolClient.Session,
    commands: ReadonlyArray<Protocol.Command<string, unknown, void>>,
    onWritten?: (() => void) | undefined
  ) {
    return Effect.forEach(commands, (command) => this.send(command), { discard: true }).pipe(
      Effect.tap(() => Effect.sync(() => onWritten?.()))
    )
  }
} as unknown as ProtocolClient.Session

const control: ProtocolClient.FoldControl = {
  sync: () => {},
  settled: () => Effect.void,
  session: () => undefined,
  received: () => undefined,
  end: () => {},
  failPending: () => {},
  run: (effect) => effect
}

/** A state with one page in the default context, and the facts it reports once flushed. */
const withPage = Effect.fnUntraced(function*(protocolSession = session, requestTiming = false, requestSizes = false) {
  const facts: Array<Adapter.Fact> = []
  const buffer = yield* Kit.makeFactBuffer((fact) => Effect.sync(() => void facts.push(fact)))
  buffer.connect(control)
  const state = State.make({
    handlers: Kit.handlers<State.Event>(),
    cleanupScope: yield* Effect.scope,
    connect: { sink: () => Effect.void, ownership: "launched" },
    ids: Kit.makeIds(),
    buffer,
    control,
    root: () => protocolSession,
    release: Responses.release
  })
  const context = new State.ContextEntry(state.defaultContext, undefined, true)
  if (requestTiming) context.requestTiming = new Map()
  if (requestSizes) context.requestSizes = new Map()
  state.contexts.set(context.id, context)
  const target: State.TargetEntry = {
    event: undefined as unknown as State.DispatchContext,
    kind: "page",
    targetId: "T1",
    session: protocolSession,
    page: undefined,
    frame: undefined,
    url: "about:blank",
    realm: undefined,
    intercepts: "",
    scripts: new Map(),
    ended: false
  }
  target.event = State.dispatchContext(state, target)
  const page: State.PageEntry = {
    id: state.ids.navigable(),
    targetId: "T1",
    context,
    target,
    ready: Deferred.makeUnsafe(),
    treeRead: Deferred.makeUnsafe(),
    rendererChecked: Deferred.makeUnsafe(),
    closing: undefined,
    closeRequested: undefined,
    ended: false
  }
  // An initialized page: its initial sync has been applied
  Deferred.doneUnsafe(page.ready, Effect.void)
  Deferred.doneUnsafe(page.treeRead, Effect.void)
  state.pages.set(page.id, page)
  const main = Tree.newFrame({ frameId: "T1", id: page.id, page, parent: undefined, owner: target })
  state.frames.set("T1", main)
  state.navigables.set(page.id, main)
  return { state, page, target, facts }
})

const heldBodies = (maxBytes: number): Adapter.Declaration => ({
  _tag: "BodyCollection",
  bodies: ["response"],
  maxBytes
})

const durableLimit = (limit: number) => ({ maxTotalBufferSize: 10 * limit, maxResourceBufferSize: limit })
const durableCommand = "Network.configureDurableMessages"
const crashedReply = new Protocol.ProtocolError({ reason: new Protocol.SessionEnded({ why: "crashed" }) })

const bodyWire = (
  write: (params: unknown) => Effect.Effect<void, Protocol.ProtocolError>,
  commands?: Array<string>
) =>
  ({
    ...session,
    send: (command: Protocol.Command<string, unknown, unknown>) =>
      Effect.suspend(() => {
        commands?.push(command.method)
        return command.method === durableCommand ? write(command.params).pipe(Effect.as({})) : Effect.succeed({})
      })
  }) as unknown as ProtocolClient.Session

const recordDurable = (writes: Array<unknown>) => (params: unknown) => Effect.sync(() => void writes.push(params))

const withBodyTarget = Effect.fnUntraced(function*(
  kind: "page" | "iframe" | "service_worker" | "shared_worker",
  wire: ProtocolClient.Session
) {
  const { page, state, target: parent } = yield* withPage()
  const frame = kind === "iframe" ? Tree.addFrame(state, "child", state.frames.get("T1")!, parent) : undefined
  const target: State.TargetEntry & { durableMessages?: number | "unknown" | undefined } = {
    ...parent,
    kind,
    targetId: kind === "page" ? "T1" : "child",
    session: wire,
    frame,
    page: kind === "page" || kind === "iframe" ? page : undefined,
    configured: true,
    rendererChecked: Deferred.makeUnsafe()
  }
  Deferred.doneUnsafe(target.rendererChecked!, Effect.void)
  if (frame !== undefined) frame.owner = target
  if (target.page === undefined) state.workerContexts.set(target, page.context)
  state.targets.set(wire, target)
  state.targetsById.set(target.targetId, target)
  const where: Adapter.DeclarationScope = { _tag: "UserContext", context: page.context.id }
  return { state, page, target, where }
})

describe("CDP durable response collection", () => {
  const collectingWorkerBodies = Effect.fnUntraced(function*(skipScripts = false) {
    const { state, target, page, facts } = yield* withPage()
    Object.assign(target, { page })
    state.targets.set(target.session, target)
    state.registry.add({ _tag: "Page", page: page.id }, {
      _tag: "BodyCollection",
      bodies: ["response"],
      maxBytes: 1024,
      ...(skipScripts ? { skipResponses: ["script" as const] } : {})
    }, state.ids.registration())
    const commands: Array<string> = []
    target.durableMessages = 1024
    target.bodyMirror = {
      ...session,
      send: (command: Protocol.Command<string, unknown, unknown>) =>
        Effect.sync(() => {
          commands.push(command.method)
          return { body: "made by the worker", base64Encoded: false }
        })
    } as ProtocolClient.Session
    return { state, target, facts, commands }
  })

  const workerResponse = (state: State.State, target: State.TargetEntry, type = "Fetch") => {
    const event = { state, target, received: 0 }
    const handlers = Network.register(Kit.handlers<State.Event>())
    handlers.apply("Network.requestWillBeSent", { ...sent(landed.response.url), type }, event)
    handlers.apply("Network.responseReceived", {
      ...landed,
      type,
      hasExtraInfo: false,
      response: { ...landed.response, fromServiceWorker: true }
    }, event)
    handlers.apply("Network.loadingFinished", { requestId: "R1", timestamp: 1, encodedDataLength: 0 }, event)
  }

  it.effect("reads a finished service-worker response while its finish fact is still being delivered", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const { commands, state, target } = yield* collectingWorkerBodies()
        const delivering = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const buffer = yield* Kit.makeFactBuffer((fact) =>
          fact._tag === "RequestFinished"
            ? Deferred.succeed(delivering, undefined).pipe(Effect.andThen(Deferred.await(release)))
            : Effect.void
        )
        workerResponse({ ...state, buffer }, target)
        const flush = yield* buffer.flush.pipe(Effect.forkChild)
        yield* Deferred.await(delivering)
        yield* drain
        const sentDuringDelivery = commands.slice()
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(flush)
        assert.deepStrictEqual(sentDuringDelivery, ["Network.getResponseBody"])
      })
    ))

  it.effect("keeps a streamed service-worker body independent of other reads", () =>
    Effect.gen(function*() {
      const { facts, state, target } = yield* collectingWorkerBodies()
      workerResponse(state, target)
      yield* state.buffer.flush
      const response = facts.find((fact) => fact._tag === "ResponseReceived")!.response
      yield* Network.responseBodyChunks(state, response.hop).pipe(
        Stream.runForEach((chunk) => Effect.sync(() => chunk.fill(0)))
      )
      assert.strictEqual(
        new TextDecoder().decode(yield* Network.responseBody(state, response.hop)),
        "made by the worker"
      )
    }))

  it.effect("leaves a service-worker script body unread when every collection excludes scripts", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const { commands, state, target } = yield* collectingWorkerBodies(true)
        workerResponse(state, target, "Script")
        yield* state.buffer.flush
        yield* drain
        assert.deepStrictEqual(commands, [])
      })
    ))

  it.effect("covers a collecting page when a worker starts before the page's staged durable reply", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const writes: Array<string> = []
        const fixture = yield* withBodyTarget("page", session)
        const wire = (name: string): ProtocolClient.Session =>
          ({
            ...session,
            key: name as Protocol.SessionKey,
            send: (command: Protocol.Command<string, unknown, unknown>) =>
              Effect.sync(() => {
                writes.push(`${name} ${command.method}`)
                return {}
              })
          }) as ProtocolClient.Session
        const mirror = wire("mirror")
        const root = {
          ...session,
          send: () => Effect.succeed({ sessionId: "mirror" })
        } as ProtocolClient.Session
        const state = { ...fixture.state, root: () => root, control: { ...control, received: () => mirror } }
        state.registry.add(fixture.where, heldBodies(1024), state.ids.registration())
        const pageGate = yield* Scope.make()
        let acknowledge: (() => void) | undefined
        const setup: Declare.Setup = {
          send: (command, receive) =>
            Effect.sync(() => {
              if (command.method === durableCommand) acknowledge = () => receive?.(undefined as never)
            }),
          read: () => Effect.void
        }
        yield* Declare.configureTarget(state, fixture.target, fixture.page, setup).pipe(Scope.provide(pageGate))
        assert.isDefined(acknowledge)

        const { target: worker } = yield* withBodyTarget("service_worker", wire("worker"))
        state.workerContexts.set(worker, fixture.page.context)
        state.targets.set(worker.session, worker)
        const starting = yield* fixture.page.context.workerGate(state, worker, true).pipe(Effect.forkChild)
        yield* drain
        acknowledge!()
        yield* Scope.close(pageGate, Exit.void)
        yield* Fiber.join(starting)
        assert.include(writes, "worker Runtime.runIfWaitingForDebugger")
        assert.strictEqual(fixture.target.durableMessages, 1024)
        assert.include(
          writes,
          "mirror Network.enable",
          "the page needs a mirror even if its durable reply came during worker startup"
        )
        assert.isBelow(
          writes.indexOf("mirror Network.enable"),
          writes.indexOf("worker Runtime.runIfWaitingForDebugger")
        )
      })
    ))

  it.effect("detaches the mirror a worker gave a page whose staged durable write was refused", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const writes: Array<string> = []
        const wire = (name: string): ProtocolClient.Session =>
          ({
            ...session,
            key: name as Protocol.SessionKey,
            send: (command: Protocol.Command<string, unknown, unknown>) =>
              Effect.sync(() => {
                writes.push(`${name} ${command.method}`)
                return command.method === "Target.attachToTarget" ? { sessionId: "mirror" } : {}
              })
          }) as ProtocolClient.Session
        const fixture = yield* withBodyTarget("page", wire("page"))
        const mirror = wire("mirror")
        const root = wire("root")
        const state = { ...fixture.state, root: () => root, control: { ...control, received: () => mirror } }
        // The collection is declared before the page attaches, so the page's setup writes it
        state.targets.delete(fixture.target.session)
        const collection = yield* Scope.make()
        yield* Declare.declare(state, fixture.where, heldBodies(1024)).pipe(Scope.provide(collection))
        state.targets.set(fixture.target.session, fixture.target)
        // The browser refuses the staged durable write: its reply fails, so its success callback never runs
        const refusals: Array<Effect.Effect<void, Protocol.ProtocolError>> = []
        const setup: Declare.Setup = {
          send: (command, receive) =>
            Effect.sync(() => {
              if (command.method !== durableCommand) return
              refusals.push(
                Effect.fail(
                  new Protocol.ProtocolError({ reason: new Protocol.Unsupported({ method: durableCommand }) })
                ).pipe(
                  Effect.tap(() => Effect.sync(() => receive?.(undefined as never)))
                )
              )
            }),
          read: () => Effect.void
        }
        const pageGate = yield* Scope.make()
        yield* Declare.configureTarget(state, fixture.target, fixture.page, setup).pipe(Scope.provide(pageGate))
        assert.lengthOf(refusals, 1)

        const { target: worker } = yield* withBodyTarget("service_worker", wire("worker"))
        state.workerContexts.set(worker, fixture.page.context)
        state.targets.set(worker.session, worker)
        const starting = yield* fixture.page.context.workerGate(state, worker, true).pipe(Effect.forkChild)
        yield* drain
        yield* Effect.flip(refusals[0]!)
        yield* Scope.close(pageGate, Exit.void)
        yield* Fiber.join(starting)
        assert.strictEqual(fixture.target.durableMessages, "unknown")
        assert.include(writes, "mirror Network.enable")
        assert.notInclude(writes, "root Target.detachFromTarget")

        yield* Scope.close(collection, Exit.void)
        assert.include(writes, "root Target.detachFromTarget", "closing the collection detaches the mirror")
        assert.isUndefined(fixture.target.bodyMirror)
      })
    ))

  it.effect("attaches no body mirror in a context where no service worker has attached", () =>
    Effect.gen(function*() {
      const fixture = yield* withBodyTarget("page", session)
      const sent: Array<string> = []
      const root = {
        ...session,
        send: (command: Protocol.Command<string, unknown, unknown>) =>
          Effect.sync(() => {
            sent.push(command.method)
            return {}
          })
      } as ProtocolClient.Session
      const state: State.State = { ...fixture.state, root: () => root }
      yield* Effect.scoped(Declare.declare(state, fixture.where, heldBodies(1024)))
      assert.deepStrictEqual(sent, [])
      assert.isUndefined(fixture.target.bodyMirror)
    }))

  it.effect("recognizes both mirror attaches when collection reopens before their events fold", () =>
    Effect.gen(function*() {
      const fixture = yield* withBodyTarget("page", session)
      // Pages get a mirror only in a context where a service worker has attached
      fixture.page.context.serviceWorker = true
      const mirrors = new Map<Protocol.SessionKey, ProtocolClient.Session>()
      const root = {
        ...session,
        send: (command: Protocol.Command<string, unknown, unknown>) =>
          Effect.sync(() => {
            if (command.method !== "Target.attachToTarget") return {}
            const key = `mirror-${mirrors.size}` as Protocol.SessionKey
            mirrors.set(key, { ...session, key })
            return { sessionId: key }
          })
      } as ProtocolClient.Session
      const state: State.State = {
        ...fixture.state,
        root: () => root,
        control: { ...control, received: (key) => mirrors.get(key), session: (key) => mirrors.get(key) }
      }
      const collect = Declare.declare(state, fixture.where, heldBodies(1024))
      yield* Effect.scoped(collect)
      yield* collect
      assert.strictEqual(mirrors.size, 2)
      // The reader already received both attach events and command replies while the fold delivered earlier facts.
      const handlers = Targets.register(Kit.handlers<State.Event>())
      for (const key of mirrors.keys()) {
        handlers.apply("Target.attachedToTarget", {
          sessionId: key,
          waitingForDebugger: false,
          targetInfo: { targetId: fixture.target.targetId, type: "page", url: "about:blank", attached: true }
        }, { state, target: undefined, received: 0 })
      }
      assert.strictEqual(state.pages.size, 1, "the two sessions belong to the existing page")
    }))

  it.effect("detaches a mirror when collection is interrupted between its attach event and reply", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const fixture = yield* withBodyTarget("page", session)
        fixture.page.context.serviceWorker = true
        const attached = yield* Deferred.make<void>()
        const reply = yield* Deferred.make<void>()
        const mirror = { ...session, key: "mirror" as Protocol.SessionKey }
        const detached: Array<unknown> = []
        const handlers = Targets.register(Kit.handlers<State.Event>())
        const root = {
          ...session,
          send: (command: Protocol.Command<string, unknown, unknown>) =>
            Effect.suspend(() => {
              if (command.method === "Target.detachFromTarget") detached.push(command.params)
              if (command.method !== "Target.attachToTarget") return Effect.succeed({})
              handlers.apply("Target.attachedToTarget", {
                sessionId: mirror.key,
                waitingForDebugger: false,
                targetInfo: { targetId: fixture.target.targetId, type: "page", url: "about:blank", attached: true }
              }, { state, target: undefined, received: 0 })
              return Deferred.succeed(attached, undefined).pipe(
                Effect.andThen(Deferred.await(reply)),
                Effect.as({ sessionId: mirror.key })
              )
            })
        } as ProtocolClient.Session
        const state: State.State = {
          ...fixture.state,
          root: () => root,
          control: { ...control, session: () => mirror, received: () => mirror }
        }
        const scope = yield* Scope.make()
        const acquire = yield* Declare.declare(state, fixture.where, heldBodies(1024)).pipe(
          Scope.provide(scope),
          Effect.forkChild
        )
        yield* Deferred.await(attached)
        const interrupt = yield* Fiber.interrupt(acquire).pipe(Effect.forkChild({ startImmediately: true }))
        yield* drain
        yield* Deferred.succeed(reply, undefined)
        yield* Fiber.join(interrupt)
        yield* Scope.close(scope, Exit.void)
        assert.deepStrictEqual(detached, [{ sessionId: mirror.key }])
      })
    ))

  for (const kind of ["page", "iframe", "service_worker", "shared_worker"] as const) {
    it.effect(`tracks the largest held response limit and disables it on release for a ${kind}`, () =>
      Effect.gen(function*() {
        const writes: Array<unknown> = []
        const { page, state, target, where } = yield* withBodyTarget(kind, bodyWire(recordDurable(writes)))
        for (
          const declaration of [
            { _tag: "BodyCollection", bodies: ["request"], maxBytes: 50 },
            { _tag: "BodyCollection", bodies: ["response"], maxBytes: 50, streamed: true }
          ] as const
        ) {
          yield* Effect.scoped(Effect.gen(function*() {
            yield* Declare.declare(state, where, declaration)
            if ("streamed" in declaration) assert.isTrue(state.bodyStreams.has(target.page ?? page.context))
          }))
        }
        assert.isFalse(state.bodyStreams.has(target.page ?? page.context))
        yield* Effect.scoped(Effect.gen(function*() {
          yield* Declare.declare(state, where, heldBodies(20))
          yield* Effect.scoped(Effect.gen(function*() {
            yield* Declare.declare(state, where, heldBodies(20))
            yield* Declare.declare(state, where, heldBodies(10))
          }))
          yield* Effect.scoped(Declare.declare(state, where, heldBodies(30)))
        }))
        assert.deepStrictEqual(writes, [durableLimit(20), durableLimit(30), durableLimit(20), {}])
      }))
  }

  for (const kind of ["service_worker", "shared_worker"] as const) {
    for (const active of [false, true]) {
      it.effect(`configures held bodies before resuming a ${kind} when active (${active})`, () =>
        Effect.gen(function*() {
          const writes: Array<unknown> = []
          const commands: Array<string> = []
          const { page, state, target, where } = yield* withBodyTarget(kind, bodyWire(recordDurable(writes), commands))
          if (active) state.registry.add(where, heldBodies(20), state.ids.registration())
          yield* page.context.workerGate(state, target, true)
          const resume = commands.indexOf("Runtime.runIfWaitingForDebugger")
          assert.isAtLeast(resume, 0)
          assert.deepStrictEqual(writes, active ? [durableLimit(20)] : [])
          if (active) assert.isBelow(commands.indexOf(durableCommand), resume)
          assert.strictEqual(target.durableMessages, active ? 20 : undefined)
        }))
    }
  }

  for (const succeeds of [false, true]) {
    it.effect(`holds staged body writes through gate close with reply success ${succeeds}`, () =>
      withProtocolScheduler((drain) =>
        Effect.gen(function*() {
          const writes: Array<unknown> = []
          const { state, page, target, where } = yield* withBodyTarget("page", bodyWire(recordDurable(writes)))
          state.registry.add(where, heldBodies(20), state.ids.registration())
          const gate = yield* Scope.make()
          let settle: (() => void) | undefined
          const setup: Declare.Setup = {
            send: (command, receive) =>
              Effect.sync(() => {
                if (command.method === durableCommand) {
                  writes.push(command.params)
                  settle = () => receive?.(undefined as never)
                }
              }),
            read: () => Effect.void
          }
          yield* Declare.configureTarget(state, target, page, setup).pipe(Scope.provide(gate))
          const beforeReply = target.durableMessages
          const acquired = yield* Declare.declare(state, where, heldBodies(30)).pipe(Effect.forkChild)
          yield* drain
          if (succeeds) settle?.()
          const afterReply = target.durableMessages
          const beforeClose = [...writes]
          const blocked = acquired.pollUnsafe() === undefined
          yield* Scope.close(gate, succeeds ? Exit.void : Exit.fail(crashedReply))
          yield* Fiber.join(acquired)
          assert.deepStrictEqual(beforeClose, [durableLimit(20)])
          assert.isTrue(blocked)
          assert.strictEqual(beforeReply, "unknown")
          assert.strictEqual(afterReply, succeeds ? 20 : "unknown")
          assert.deepStrictEqual(writes, [durableLimit(20), durableLimit(30)])
          assert.strictEqual(target.durableMessages, 30)
        })
      ))
  }

  it.effect("serializes acquire and release and reads the current limits after taking the permit", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const writes: Array<unknown> = []
        const started = yield* Deferred.make<void>()
        const reply = yield* Deferred.make<void>()
        const wire = bodyWire((params) =>
          Effect.gen(function*() {
            writes.push(params)
            if (writes.length === 3) {
              yield* Deferred.succeed(started, undefined)
              yield* Deferred.await(reply)
            }
          })
        )
        const { state, where } = yield* withBodyTarget("page", wire)
        const acquire = (limit: number) => Declare.declare(state, where, heldBodies(limit))
        const low = yield* Scope.make()
        const high = yield* Scope.make()
        yield* acquire(10).pipe(Scope.provide(low))
        yield* acquire(40).pipe(Scope.provide(high))
        const closing = yield* Scope.close(high, Exit.void).pipe(Effect.forkChild)
        yield* Deferred.await(started)
        const middle = yield* acquire(20).pipe(Effect.forkChild)
        yield* drain
        const higher = yield* acquire(30).pipe(Effect.forkChild)
        const releasing = yield* Scope.close(low, Exit.void).pipe(Effect.forkChild)
        yield* drain
        const beforeReply = [...writes]
        yield* Deferred.succeed(reply, undefined)
        yield* Fiber.join(closing)
        yield* Fiber.join(middle)
        yield* Fiber.join(higher)
        yield* Fiber.join(releasing)
        assert.deepStrictEqual(beforeReply, [durableLimit(10), durableLimit(40), durableLimit(10)])
        assert.deepStrictEqual(writes, [...beforeReply, durableLimit(30)])
      })
    ))

  for (const unanswered of [false, true]) {
    it.effect(`reissues an unconfirmed durable configuration (unanswered: ${unanswered})`, () =>
      Effect.gen(function*() {
        const writes: Array<unknown> = []
        const started = yield* Deferred.make<void>()
        const wire = bodyWire((params) =>
          Effect.gen(function*() {
            writes.push(params)
            if (writes.length === 1 || writes.length === 3) {
              yield* Deferred.succeed(started, undefined)
              if (unanswered && writes.length === 1) return yield* Effect.never
              return yield* Effect.fail(crashedReply)
            }
          })
        )
        const { state, target, where } = yield* withBodyTarget("page", wire)
        const first = yield* Scope.make()
        const acquire = Declare.declare(state, where, heldBodies(20))
        const acquiring = yield* acquire.pipe(Scope.provide(first), Effect.forkChild)
        yield* Deferred.await(started)
        if (unanswered) yield* Fiber.interrupt(acquiring)
        assert.isTrue(Exit.isFailure(yield* Fiber.await(acquiring)))
        const unconfirmed = target.durableMessages
        yield* Scope.close(first, Exit.void)
        assert.deepStrictEqual(writes, [durableLimit(20), {}])
        assert.strictEqual(unconfirmed, "unknown")
        assert.isUndefined(target.durableMessages)

        const second = yield* Scope.make()
        assert.isTrue(Exit.isFailure(yield* acquire.pipe(Scope.provide(second), Effect.exit)))
        assert.strictEqual(target.durableMessages, "unknown")
        yield* acquire
        yield* Scope.close(second, Exit.void)
        assert.deepStrictEqual(writes, [durableLimit(20), {}, durableLimit(20), durableLimit(20)])
        assert.strictEqual(target.durableMessages, 20)
      }))
  }

  for (const released of [false, true]) {
    it.effect(`reconciles durable messages after an iframe crash (released: ${released})`, () =>
      Effect.gen(function*() {
        const writes: Array<unknown> = []
        let fail = false
        const wire = bodyWire((params) =>
          recordDurable(writes)(params).pipe(Effect.andThen(Effect.suspend(() =>
            fail
              ? Effect.fail(crashedReply)
              : Effect.void
          )))
        )
        const { state, page, target, where } = yield* withBodyTarget("iframe", wire)
        const collection = yield* Scope.make()
        yield* Declare.declare(state, where, heldBodies(20)).pipe(Scope.provide(collection))
        Targets.register(Kit.handlers<State.Event>()).apply(
          "Inspector.targetCrashed",
          {},
          { state, target, received: 1 }
        )
        if (released) {
          yield* Scope.close(collection, Exit.void)
          assert.isTrue(target.missedBodyCollection)
        }
        target.gone = undefined
        fail = true
        const failed = yield* Declare.reconcileTarget(state, target, page).pipe(Effect.exit)
        const missed = target.missedBodyCollection
        const unconfirmed = target.durableMessages
        fail = false
        yield* Declare.reconcileTarget(state, target, page)
        const desired = released ? {} : durableLimit(20)
        assert.deepStrictEqual(writes, [durableLimit(20), desired, desired])
        assert.isTrue(Exit.isFailure(failed))
        assert.strictEqual(missed, released ? true : undefined)
        assert.strictEqual(unconfirmed, "unknown")
        assert.isUndefined(target.missedBodyCollection)
        assert.strictEqual(target.durableMessages, released ? undefined : 20)
        yield* Scope.close(collection, Exit.void)
      }))
  }
})

describe("CDP input into an iframe that goes away", () => {
  const modifiers = { alt: false, control: false, meta: false, shift: false }
  const mouse = (type: "move" | "down" | "up", buttons: number): Adapter.InputEvent => ({
    _tag: "Mouse",
    type,
    x: 10,
    y: 10,
    button: type === "move" ? "none" : "left",
    buttons,
    clickCount: type === "move" ? 0 : 1,
    modifiers
  })
  const click = [mouse("move", 0), mouse("down", 1), mouse("up", 0), mouse("down", 1), mouse("up", 0)]

  // "crashed" has the session detach once the renderer is gone, "crashes" has the crash itself fail the command, with the
  // session left open, "unmodelled" ends a live frame's session because the model can't follow it, and "unanswered"
  // leaves the command without a reply in time
  type FrameState = "removed" | "stays" | "crashed" | "crashes" | "unmodelled" | "unanswered"

  /** A page with an out-of-process iframe, whose session ends under its first command of the type `endsAt`. */
  const setup = Effect.fnUntraced(function*(
    endsAt: string,
    goes: FrameState,
    reply: boolean | "deadline" | "never" = true,
    // A key the page takes once the frame has ended and never answers, or doesn't answer in time
    unanswered?: { readonly key: string; readonly how: "deadline" | "never" },
    // The command, by its session and type, that is written and not answered, once
    stallAt?: string,
    // How many of them are answered first
    answeredFirst = 0
  ) {
    let matching = 0
    const stalls = (name: string) => name === stallAt && matching++ === answeredFirst
    const sent: Array<string> = []
    // Where each mouse command put the pointer, in the coordinates of the session it went on
    const points: Array<string> = []
    const waiting = Deferred.makeUnsafe<void>()
    let ended = false
    // The frame's target, once its session has detached and the model has folded that
    let detach: () => void = () => {}
    const stall = Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Effect.never))
    const noReply = (method: string) =>
      Effect.fail(
        new Protocol.ProtocolError({ reason: new Protocol.NoReply({ method, timeout: Duration.millis(350) }) })
      )
    let ends: () => void = () => {}
    let flush: Effect.Effect<void> = Effect.void
    const record = (on: string, command: Protocol.Command<string, unknown, unknown>) => {
      const params = command.params as { readonly type?: string; readonly x?: number } | undefined
      const name = `${on} ${params?.type ?? command.method}`
      if (params?.type?.startsWith("mouse") === true) points.push(`${name} ${params.x}`)
      return name
    }
    const main = {
      ...session,
      key: "main",
      // A command is written before its reply says anything
      sendOrdered(
        this: ProtocolClient.Session,
        commands: ReadonlyArray<Protocol.Command<string, unknown, void>>,
        onWritten?: (() => void) | undefined
      ) {
        return Effect.suspend(() => {
          onWritten?.()
          return Effect.forEach(commands, (command) => this.send(command), { discard: true })
        })
      },
      send: (command: Protocol.Command<string, unknown, unknown>) =>
        Effect.suspend(() => {
          // A frameless point from x = 100 on hits the iframe, and one short of it the next iframe, where there is one
          if (command.method === "DOM.getNodeForLocation") {
            return Effect.succeed({ backendNodeId: (command.params as { readonly x: number }).x >= 100 ? 99 : 77 })
          }
          if (command.method === "DOM.describeNode") {
            const { backendNodeId } = command.params as { readonly backendNodeId: number }
            return Effect.succeed({ node: { frameId: backendNodeId === 99 ? "child" : "next" } })
          }
          if (command.method === "DOM.getBoxModel") {
            const box = [0, 0, 100, 0, 100, 100, 0, 100]
            return Effect.succeed({ model: { content: box, border: box, width: 100, height: 100 } })
          }
          // What is asked of the page once a frame has ended is no input of the gesture's
          if (command.method === "Runtime.evaluate") {
            if (reply === "never") return stall
            if (reply === "deadline") return noReply(command.method)
            return reply
              ? Effect.succeed({})
              : Effect.fail(new Protocol.ProtocolError({ reason: new Protocol.SessionEnded({ why: "detached" }) }))
          }
          const name = record("page", command)
          sent.push(name)
          if (stalls(name)) return stall
          // The page can answer the interception command after the source renderer has crashed.
          if (name === "page Input.setInterceptDrags" && endsAt === "interception") detach()
          const key = (command.params as { readonly key?: string } | undefined)?.key
          if (ended && unanswered !== undefined && `${name.slice(5)} ${key}` === unanswered.key) {
            return unanswered.how === "never" ? stall : noReply(command.method)
          }
          return Effect.succeed({})
        })
    } as unknown as ProtocolClient.Session
    const childSession = {
      ...session,
      key: "child",
      // Done once what the browser said before the end has reached the model
      ended: Effect.suspend(() => goes === "crashes" ? Effect.never : flush),
      // A command is written before its reply says anything, the session's end included
      sendOrdered(
        this: ProtocolClient.Session,
        commands: ReadonlyArray<Protocol.Command<string, unknown, void>>,
        onWritten?: (() => void) | undefined
      ) {
        return Effect.suspend(() => {
          onWritten?.()
          return Effect.forEach(commands, (command) => this.send(command), { discard: true })
        })
      },
      send: (command: Protocol.Command<string, unknown, unknown>) =>
        Effect.suspend(() => {
          const name = record("child", command)
          sent.push(name)
          if (stalls(name)) return stall
          const detached = Effect.fail(
            new Protocol.ProtocolError({ reason: new Protocol.SessionEnded({ why: "detached" }) })
          )
          if (child.ended) return detached
          const leave = name === "child mouseMoved" && (command.params as { readonly x: number }).x === -1
          // The session detaches, or the renderer crashes, once the command has its reply
          if (name === `child ${endsAt.replace(/^after /, "")}` && endsAt.startsWith("after ")) {
            detach()
            return Effect.succeed({})
          }
          if (name !== `child ${endsAt}` && !(endsAt === "leave" && leave)) return Effect.succeed({})
          ended = true
          ends()
          if (goes === "unanswered") return noReply(command.method)
          const why = goes === "crashes" ? "crashed" : goes === "unmodelled" ? "modelUnavailable" : "detached"
          return Effect.fail(new Protocol.ProtocolError({ reason: new Protocol.SessionEnded({ why }) }))
        })
    } as unknown as ProtocolClient.Session
    const { state, page, target: parent } = yield* withPage(main)
    Object.assign(parent, { page })
    state.targets.set(main, parent)
    const frame = Tree.addFrame(state, "child", state.frames.get("T1")!, parent)
    const child: State.TargetEntry = {
      ...parent,
      kind: "iframe",
      targetId: "child",
      session: childSession,
      frame,
      page
    }
    frame.owner = child
    state.targets.set(childSession, child)
    state.targetsById.set("child", child)
    flush = state.buffer.flush
    yield* flush
    if (goes === "removed") {
      ends = () => Tree.removeFrame(state, frame, new Target.FrameDetached({}), "test")
    } else if (goes === "crashes") {
      const handlers = Targets.register(Kit.handlers<State.Event>())
      ends = () => handlers.apply("Inspector.targetCrashed", {}, { state, target: child, received: 1 })
    } else if (goes === "crashed") {
      const gone = Deferred.makeUnsafe<void>()
      Deferred.doneUnsafe(gone, Effect.void)
      ends = () => void Object.assign(child, { gone })
    }
    detach = () => {
      ends()
      // A crash leaves the session open
      if (goes === "crashes") return
      child.ended = true
      state.targets.delete(childSession)
    }
    const identity = Matrix.translation(0, 0)
    const dispatch = (events: ReadonlyArray<Adapter.InputEvent>, guarded: boolean) =>
      CdpInput.dispatchInput(
        state,
        page.id,
        events,
        { frame: frame.id, matrix: identity, path: [{ frame: frame.id, matrix: identity }] },
        [frame.id],
        guarded
      )
    return { state, page, sent, points, child, frame, dispatch, waiting }
  })

  const assertCleared = (state: State.State, page: State.PageEntry) => {
    assert.isFalse(state.heldButtons.has(page.id))
    assert.isFalse(state.pressedOn.has(page.id))
    assert.isFalse(state.pressedAt.has(page.id))
  }

  // The page's button is held, and the point lands in an out-of-process iframe: the held move and the release are
  // written on the page's session, which hears nothing of the iframe going and is never answered for them
  describe("a held move or release on a session above the frame under its point", () => {
    type Stalls = "mouseMoved" | "mouseReleased"
    type End = "detaches" | "crashes"

    const held = Effect.fnUntraced(function*(
      stalls: Stalls,
      input: "names its frames" | "names no frame" | "names the sibling at the last step",
      // What happens to which frames as a command of this type is written
      at: Readonly<Record<string, () => void>> = {},
      source: "the page" | "a sibling iframe's session" = "the page",
      // Run as the hit test is asked
      lookup: () => void | "stall" = () => {},
      stallKeyUp?: Deferred.Deferred<void>
    ) {
      const sent: Array<string> = []
      const lookups: Array<string> = []
      const written = Deferred.makeUnsafe<void>()
      // The frame whose element the hit test finds
      let under = "child"
      let state: State.State
      const wire = (on: string) =>
        ({
          ...session,
          key: on,
          sendOrdered(
            this: ProtocolClient.Session,
            commands: ReadonlyArray<Protocol.Command<string, unknown, void>>,
            onWritten?: (() => void) | undefined
          ) {
            return Effect.suspend(() => {
              const replies = commands.map((command) => this.send(command))
              onWritten?.()
              // What the hooks did is published, as the model publishes what the browser says
              return state.buffer.flush.pipe(Effect.andThen(Effect.all(replies, { discard: true })))
            })
          },
          send: (command: Protocol.Command<string, unknown, unknown>) => {
            const type = (command.params as { readonly type?: string } | undefined)?.type ?? command.method
            if (command.method === "DOM.getNodeForLocation") {
              lookups.push(command.method)
              if (lookup() === "stall") return Effect.never
              return Effect.succeed({ backendNodeId: 99 })
            }
            if (command.method === "DOM.describeNode") return Effect.succeed({ node: { frameId: under } })
            if (command.method === "DOM.getBoxModel") {
              const box = [0, 0, 100, 0, 100, 100, 0, 100]
              return Effect.succeed({ model: { content: box, border: box, width: 100, height: 100 } })
            }
            if (command.method !== "Input.dispatchMouseEvent") {
              if (type === "keyUp" && stallKeyUp !== undefined) {
                return Deferred.succeed(stallKeyUp, undefined).pipe(Effect.andThen(Effect.never))
              }
              at[type]?.()
              return type === "Input.setInterceptDrags"
                ? state.buffer.flush.pipe(Effect.as({}))
                : Effect.succeed({})
            }
            sent.push(`${on} ${type}`)
            // Written as it is sent: what follows is the wait for its answer
            at[type]?.()
            if (type !== stalls) return Effect.succeed({})
            Deferred.doneUnsafe(written, Effect.void)
            return Effect.never
          }
        }) as unknown as ProtocolClient.Session
      const harness = yield* withPage(wire("page"))
      state = harness.state
      const { page, target: parent } = harness
      Object.assign(parent, { page })
      state.targets.set(parent.session, parent)
      const attach = (id: string) => {
        const frame = Tree.addFrame(state, id, state.frames.get("T1")!, parent)
        const target: State.TargetEntry = {
          ...parent,
          kind: "iframe",
          targetId: id,
          session: wire(id),
          frame,
          page
        }
        target.event = State.dispatchContext(state, target)
        frame.owner = target
        state.targets.set(target.session, target)
        state.targetsById.set(id, target)
        return { frame, target }
      }
      const child = attach("child")
      const sibling = attach("sibling")
      yield* state.buffer.flush
      const end = (which: { readonly frame: State.FrameEntry; readonly target: State.TargetEntry }, how: End) => {
        if (how === "crashes") {
          const handlers = Targets.register(Kit.handlers<State.Event>())
          return handlers.apply("Inspector.targetCrashed", {}, { state, target: which.target, received: 1 })
        }
        Tree.removeFrame(state, which.frame, new Target.FrameDetached({}), "test")
        which.target.ended = true
        state.targets.delete(which.target.session)
      }
      // Another iframe takes the old one's place, under the point
      const replace = () => {
        end(child, "detaches")
        under = "next"
        return attach("next")
      }
      state.heldButtons.set(page.id, 1)
      const holder = source === "the page" ? parent : sibling.target
      state.pressedOn.set(page.id, { target: holder, x: 0, y: 0 })
      const event = (type: "move" | "up", x = 50): Adapter.InputEvent => ({
        _tag: "Mouse",
        type,
        x,
        y: 50,
        button: type === "move" ? "none" : "left",
        buttons: type === "move" ? 1 : 0,
        clickCount: type === "move" ? 0 : 1,
        modifiers
      })
      const dispatch = CdpInput.dispatchInput(
        state,
        page.id,
        input === "names the sibling at the last step"
          ? [event("move"), event("move", 150), event("up", 150)]
          : [event("move"), event("up")],
        undefined,
        input === "names its frames" ?
          [child.frame.id] :
          input === "names the sibling at the last step"
          ? [sibling.frame.id]
          : undefined
      )
      // Whether the call still waits for the stalled command's answer, once `then` has happened
      const stillWaits = Effect.fnUntraced(function*(then: () => void) {
        const fiber = yield* Effect.forkChild(dispatch)
        yield* Deferred.await(written)
        then()
        yield* state.buffer.flush
        for (let i = 0; i < 20; i++) yield* Effect.yieldNow
        const waits = fiber.pollUnsafe() === undefined
        yield* Fiber.interrupt(fiber)
        return waits
      })
      const call = (type: "move" | "up") => CdpInput.dispatchInput(state, page.id, [event(type)])
      return { state, page, sent, lookups, child, sibling, end, replace, dispatch, stillWaits, call }
    })

    it.effect("waits for a drag's first step over one iframe when the destination iframe goes away", () =>
      Effect.gen(function*() {
        const { sibling, end, stillWaits, sent } = yield* held("mouseMoved", "names the sibling at the last step")
        // The first point (50, 50) hits child. Only the next point (150, 50) is in the named sibling.
        yield* stillWaits(() => end(sibling, "detaches"))
        assert.deepStrictEqual(sent, ["page mouseMoved"])
      }).pipe(Effect.scoped))

    it.effect("sends a release over an iframe with no lookup, while the page answers none", () =>
      Effect.gen(function*() {
        let answers = true
        const harness: Effect.Success<ReturnType<typeof held>> = yield* held(
          "mouseReleased",
          "names no frame",
          {
            mouseMoved: () => {
              answers = false
            }
          },
          "the page",
          () => answers ? undefined : "stall"
        )
        assert.isTrue(yield* harness.stillWaits(() => {}))
        assert.deepStrictEqual(harness.sent, ["page mouseMoved", "page mouseReleased"])
        assert.lengthOf(harness.lookups, 1)
      }).pipe(Effect.scoped))

    it.effect("goes on past a release whose held move an earlier call sent", () =>
      Effect.gen(function*() {
        const harness: Effect.Success<ReturnType<typeof held>> = yield* held("mouseReleased", "names no frame", {
          mouseReleased: () => harness.end(harness.child, "detaches")
        })
        yield* harness.call("move")
        yield* harness.call("up")
        assert.deepStrictEqual(harness.sent, ["page mouseMoved", "page mouseReleased"])
        assert.isFalse(harness.state.heldOver.has(harness.page.id))
      }).pipe(Effect.scoped))

    it.effect("forgets the press once a release is counted as sent with its iframe gone", () =>
      Effect.gen(function*() {
        const harness: Effect.Success<ReturnType<typeof held>> = yield* held("mouseReleased", "names no frame", {
          mouseReleased: () => harness.end(harness.child, "detaches")
        })
        const { page, state } = harness
        state.pressedAt.set(page.id, { x: 50, y: 50, id: 1, watched: false })
        state.pressedIn.set(page.id, [])
        yield* harness.call("move")
        // Succeeding, it leaves nothing for the caller to record as owed
        yield* harness.call("up")
        for (const kept of [state.pressedOn, state.pressedAt, state.pressedIn, state.heldOver]) {
          assert.isFalse(kept.has(page.id))
        }
      }).pipe(Effect.scoped))

    it.effect("owes only Shift when its release times out after the drag's destination iframe goes away", () =>
      Effect.gen(function*() {
        const keyUp = Deferred.makeUnsafe<void>()
        const harness: Effect.Success<ReturnType<typeof held>> = yield* held(
          "mouseReleased",
          "names its frames",
          { mouseReleased: () => harness.replace() },
          "the page",
          undefined,
          keyUp
        )
        const { child, page, sent, state } = harness
        // This call includes the press on the page as well as the move into the iframe and the release there.
        state.heldButtons.delete(page.id)
        state.pressedOn.delete(page.id)
        const input = Input.make()
        const drag = Input.drag(input, { x: 10, y: 10 }, { x: 50, y: 50 }, 1, ["Shift"])
        const running = yield* Effect.forkChild(
          CdpInput.dispatchInput(state, page.id, drag, undefined, [child.frame.id], true)
        )
        yield* Deferred.await(keyUp)
        yield* Fiber.interrupt(running)
        assert.deepStrictEqual(sent, ["page mouseMoved", "page mousePressed", "page mouseMoved", "page mouseReleased"])
        assert.deepStrictEqual(owedAfter(input, drag), [releaseShift])
      }).pipe(Effect.scoped))

    it.effect("waits for the answer to a release sent again after one left unanswered", () =>
      Effect.gen(function*() {
        let releases = 0
        const harness: Effect.Success<ReturnType<typeof held>> = yield* held("mouseReleased", "names no frame", {
          mouseReleased: () => {
            if (++releases === 2) harness.end(harness.child, "detaches")
          }
        })
        const { page, state } = harness
        yield* harness.call("move")
        const first = yield* Effect.forkChild(harness.call("up"))
        for (let i = 0; i < 20; i++) yield* Effect.yieldNow
        yield* Fiber.interrupt(first)
        assert.isTrue(state.pressedOn.has(page.id))
        const again = yield* Effect.forkChild(harness.call("up"))
        for (let i = 0; i < 20; i++) yield* Effect.yieldNow
        yield* state.buffer.flush
        for (let i = 0; i < 20; i++) yield* Effect.yieldNow
        assert.strictEqual(releases, 2)
        assert.isUndefined(again.pollUnsafe())
        yield* Fiber.interrupt(again)
      }).pipe(Effect.scoped))

    it.effect("waits for a release's answer where the iframe was replaced since the held move", () =>
      Effect.gen(function*() {
        let next: ReturnType<Effect.Success<ReturnType<typeof held>>["replace"]> | undefined
        const harness: Effect.Success<ReturnType<typeof held>> = yield* held("mouseReleased", "names no frame", {
          mouseMoved: () => {
            next = harness.replace()
          }
        })
        assert.isTrue(yield* harness.stillWaits(() => harness.end(next!, "detaches")))
      }).pipe(Effect.scoped))

    for (const input of ["names its frames", "names no frame"] as const) {
      for (const stalls of ["mouseMoved", "mouseReleased"] as const) {
        const what = stalls === "mouseMoved" ? "a held move" : "a release"
        for (const how of ["detaches", "crashes"] as const) {
          it.effect(`goes on past ${what} where the iframe ${how} under input that ${input}`, () =>
            Effect.gen(function*() {
              const harness: Effect.Success<ReturnType<typeof held>> = yield* held(stalls, input, {
                [stalls]: () => harness.end(harness.child, how)
              })
              const { state, page, sent, lookups, dispatch } = harness
              assert.isUndefined(yield* dispatch)
              assert.deepStrictEqual(sent, ["page mouseMoved", "page mouseReleased"])
              assert.strictEqual(state.heldButtons.get(page.id), 0)
              // Input that names its frames asks nothing more of the page while they are there
              if (input === "names its frames") assert.deepStrictEqual(lookups, [])
            }).pipe(Effect.scoped))
        }

        it.effect(`waits for ${what}'s answer as an unrelated iframe ends, under input that ${input}`, () =>
          Effect.gen(function*() {
            const { sibling, end, stillWaits } = yield* held(stalls, input)
            assert.isTrue(yield* stillWaits(() => end(sibling, "detaches")))
          }).pipe(Effect.scoped))

        it.effect(
          `waits for ${what}'s answer as a frame not below its session ends, under input that ${input}`,
          () =>
            Effect.gen(function*() {
              const { child, end, stillWaits } = yield* held(stalls, input, {}, "a sibling iframe's session")
              assert.isTrue(yield* stillWaits(() => end(child, "detaches")))
            }).pipe(Effect.scoped)
        )
      }

      it.effect(`waits for the answer where the iframe went before the write, under input that ${input}`, () =>
        Effect.gen(function*() {
          // The iframe goes while drag interception is enabled, ahead of the held move
          const harness: Effect.Success<ReturnType<typeof held>> = yield* held("mouseMoved", input, {
            "Input.setInterceptDrags": () => harness.end(harness.child, "detaches")
          })
          assert.isTrue(yield* harness.stillWaits(() => {}))
        }).pipe(Effect.scoped))

      it.effect(`stops waiting as the iframe that replaced one goes too, under input that ${input}`, () =>
        Effect.gen(function*() {
          let next: ReturnType<Effect.Success<ReturnType<typeof held>>["replace"]> | undefined
          const harness: Effect.Success<ReturnType<typeof held>> = yield* held("mouseMoved", input, {
            "Input.setInterceptDrags": () => {
              next = harness.replace()
            },
            mouseMoved: () => harness.end(next!, "detaches")
          })
          assert.isUndefined(yield* harness.dispatch)
          assert.deepStrictEqual(harness.sent, ["page mouseMoved", "page mouseReleased"])
        }).pipe(Effect.scoped))
    }
  })

  it.effect("ends a guarded gesture whose press the session ended under, and leaves the answer to the guard", () =>
    Effect.gen(function*() {
      const { state, page, sent, dispatch } = yield* setup("mousePressed", "removed")
      assert.deepStrictEqual(yield* dispatch(click, true), { presses: 1 })
      assert.deepStrictEqual(sent, ["child mouseMoved", "child mousePressed"])
      assertCleared(state, page)
    }).pipe(Effect.scoped))

  it.effect("says no press was written where the session ends before one", () =>
    Effect.gen(function*() {
      const { sent, dispatch } = yield* setup("mouseMoved", "removed")
      assert.deepStrictEqual(yield* dispatch(click, true), { presses: 0 })
      assert.deepStrictEqual(sent, ["child mouseMoved"])
    }).pipe(Effect.scoped))

  it.effect("sends the keys after the pointer input to the page once the frame has ended", () =>
    Effect.gen(function*() {
      const { sent, dispatch } = yield* setup("mousePressed", "removed")
      const key = (type: "down" | "up", name: string): Adapter.InputEvent => ({
        _tag: "Key",
        type,
        key: name,
        code: `${name}Left`,
        text: Option.none(),
        autoRepeat: false,
        modifiers
      })
      // A gesture that names Shift with Control held lifts Control around it
      const events = [key("up", "Control"), key("down", "Shift"), ...click, key("up", "Shift"), key("down", "Control")]
      assert.deepStrictEqual(yield* dispatch(events, true), { presses: 1 })
      assert.deepStrictEqual(sent, [
        "page keyUp",
        "page rawKeyDown",
        "child mouseMoved",
        "child mousePressed",
        "page keyUp",
        "page rawKeyDown"
      ])
    }).pipe(Effect.scoped))

  it.effect("sends no more pointer input where the session ends between a press and its release", () =>
    Effect.gen(function*() {
      const { state, page, sent, dispatch } = yield* setup("mouseReleased", "removed")
      assert.deepStrictEqual(yield* dispatch(click, false), { presses: 1 })
      assert.deepStrictEqual(sent, ["child mouseMoved", "child mousePressed", "child mouseReleased"])
      assertCleared(state, page)
    }).pipe(Effect.scoped))

  it.effect("ends a held move whose session ends under it", () =>
    Effect.gen(function*() {
      const { state, page, sent, child, dispatch } = yield* setup("mouseMoved", "removed")
      state.heldButtons.set(page.id, 1)
      state.pressedOn.set(page.id, { target: child, x: 0, y: 0 })
      assert.deepStrictEqual(yield* dispatch([mouse("move", 1), mouse("up", 0)], false), { presses: 0 })
      assert.deepStrictEqual(sent.filter((each) => !each.startsWith("page Input.setInterceptDrags")), [
        "child mouseMoved"
      ])
      assertCleared(state, page)
    }).pipe(Effect.scoped))

  it.effect("ends a touch whose session ends under its end", () =>
    Effect.gen(function*() {
      const { state, page, sent, dispatch } = yield* setup("touchEnd", "removed")
      const events: ReadonlyArray<Adapter.InputEvent> = [
        { _tag: "Touch", type: "start", points: [{ id: 1, x: 10, y: 10 }], modifiers },
        { _tag: "Touch", type: "end", points: [], modifiers },
        { _tag: "Touch", type: "start", points: [{ id: 1, x: 10, y: 10 }], modifiers }
      ]
      assert.deepStrictEqual(yield* dispatch(events, false), { presses: 1 })
      assert.deepStrictEqual(sent, ["child touchStart", "child touchEnd"])
      assert.isFalse(state.touchCapture.has(page.id))
    }).pipe(Effect.scoped))

  for (
    const [title, endsAt, goes, guarded] of [
      ["fails unguarded input whose press was never answered", "mousePressed", "removed", false],
      // Its renderer is gone, not the frame
      ["fails as before where the frame crashed", "mouseReleased", "crashed", true]
    ] as const
  ) {
    it.effect(title, () =>
      Effect.gen(function*() {
        const { dispatch } = yield* setup(endsAt, goes)
        const error = yield* Effect.flip(dispatch(click, guarded))
        assert.strictEqual(error.reason._tag, "Protocol")
      }).pipe(Effect.scoped))
  }

  // Shift pressed for a double-click, and the held Control lifted around it
  const modified = () => {
    const input = Input.make()
    input.keys.push({ key: "Control", code: "ControlLeft", text: undefined })
    return { input, events: Input.click(input, { x: 10, y: 10 }, "left", 2, ["Shift"]) }
  }
  const releaseShift = { _tag: "Key", type: "up", key: "Shift", code: "ShiftLeft" } as const
  const pressControl = { _tag: "Key", type: "down", key: "Control", code: "ControlLeft" } as const

  /** What the next gesture sends first, recorded as a caller does when the dispatch fails or is cut short. */
  const owedAfter = (input: Input.State, events: ReadonlyArray<Adapter.InputEvent>) => {
    Input.uncertain(input, "the gesture didn't finish", events)
    return Option.match(input.broken, { onNone: () => [], onSome: (broken) => broken.release })
  }

  it.effect("owes nothing after a gesture whose frame ended completes", () =>
    Effect.gen(function*() {
      const { dispatch } = yield* setup("mousePressed", "removed")
      const { events, input } = modified()
      assert.deepStrictEqual(yield* dispatch(events, true), { presses: 1 })
      assert.deepStrictEqual(owedAfter(input, events), [])
    }).pipe(Effect.scoped))

  for (
    const [title, endsAt, guarded, reply] of [
      ["the page is gone at the check", "mouseReleased", true, false],
      ["the page doesn't answer the check in time", "mouseReleased", true, "deadline"],
      ["an unguarded press was never answered", "mousePressed", false, true]
    ] as const
  ) {
    it.effect(`owes only the keys where ${title}`, () =>
      Effect.gen(function*() {
        const { dispatch, page, state } = yield* setup(endsAt, "removed", reply)
        const { events, input } = modified()
        yield* Effect.flip(dispatch(events, guarded))
        assert.deepStrictEqual(owedAfter(input, events), [releaseShift, pressControl])
        assertCleared(state, page)
      }).pipe(Effect.scoped))
  }

  for (
    const [title, unanswered, owed] of [
      ["the pressed modifier's release", "keyUp Shift", [releaseShift, pressControl]],
      ["the lifted modifier's press", "rawKeyDown Control", [pressControl]]
    ] as const
  ) {
    it.effect(`owes what is outstanding where ${title} isn't answered in time`, () =>
      Effect.gen(function*() {
        const { dispatch } = yield* setup("mousePressed", "removed", true, { key: unanswered, how: "deadline" })
        const { events, input } = modified()
        yield* Effect.flip(dispatch(events, true))
        assert.deepStrictEqual(owedAfter(input, events), owed)
      }).pipe(Effect.scoped))
  }

  for (
    const [title, reply, unanswered, owed] of [
      ["the page check", "never", undefined, [releaseShift, pressControl]],
      ["the pressed modifier's release", true, "keyUp Shift", [releaseShift, pressControl]],
      ["the lifted modifier's press", true, "rawKeyDown Control", [pressControl]]
    ] as const
  ) {
    it.effect(`owes what is outstanding where the gesture is interrupted at ${title}`, () =>
      Effect.gen(function*() {
        const { dispatch, waiting } = yield* setup(
          "mousePressed",
          "removed",
          reply,
          unanswered === undefined ? undefined : { key: unanswered, how: "never" }
        )
        const { events, input } = modified()
        const running = yield* Effect.forkChild(dispatch(events, true))
        yield* Deferred.await(waiting)
        yield* Fiber.interrupt(running)
        assert.deepStrictEqual(owedAfter(input, events), owed)
      }).pipe(Effect.scoped))
  }

  for (
    const [title, goes] of [
      ["a crashed frame's session detaches", "crashed"],
      ["the frame's crash fails the command", "crashes"]
    ] as const
  ) {
    it.effect(`owes only the keys where ${title}`, () =>
      Effect.gen(function*() {
        const { dispatch } = yield* setup("mouseReleased", goes)
        const { events, input } = modified()
        yield* Effect.flip(dispatch(events, true))
        assert.deepStrictEqual(owedAfter(input, events), [releaseShift, pressControl])
      }).pipe(Effect.scoped))
  }

  for (
    const [title, goes] of [
      ["detaches", "removed"],
      ["crashes", "crashes"]
    ] as const
  ) {
    it.effect(`moves on to a live sibling where the iframe the mouse leaves ${title}`, () =>
      withProtocolScheduler((drain) =>
        Effect.gen(function*() {
          const { dispatch, frame, page, sent, state } = yield* setup("leave", goes)
          // Hover the first iframe, which goes as it answers the move outside its viewport
          yield* dispatch([mouse("move", 0)], false)
          const sibling = Tree.addFrame(state, "next", state.frames.get("T1")!, page.target)
          const moved: Array<string> = []
          const next = {
            ...session,
            key: "next",
            ended: Effect.never,
            sendOrdered: (commands: ReadonlyArray<Protocol.Command<string, unknown, void>>, onWritten?: () => void) =>
              Effect.sync(() => {
                onWritten?.()
                for (const command of commands) moved.push((command.params as { readonly type: string }).type)
              })
          } as unknown as ProtocolClient.Session
          sibling.owner = { ...page.target, kind: "iframe", targetId: "next", session: next, frame: sibling, page }
          state.targets.set(next, sibling.owner)
          state.targetsById.set("next", sibling.owner)
          yield* state.buffer.flush
          const move = yield* Effect.forkChild(CdpInput.dispatchInput(state, page.id, [mouse("move", 0)]))
          yield* drain
          assert.deepStrictEqual(sent, ["child mouseMoved", "child mouseMoved"])
          assert.strictEqual(frame.removed, goes === "removed")
          assert.isFalse(sibling.removed)
          assert.deepStrictEqual(moved, ["mouseMoved"])
          yield* state.buffer.flush
          yield* Fiber.join(move)
        })
      ).pipe(Effect.scoped))
  }

  it.effect("fails a move back to the page when the page closes during the iframe leave", () =>
    Effect.gen(function*() {
      const { dispatch, page, sent, state } = yield* setup("leave", "removed", false)
      yield* dispatch([mouse("move", 0)], false)
      // Chromium detaches the iframe first. The client writes the move, then the page detaches before
      // Chromium rejects the move with "Session with given id not found", so the client sees SessionEnded.
      Object.assign(page.target.session, {
        sendOrdered: (_commands: ReadonlyArray<unknown>, onWritten?: () => void) =>
          Effect.suspend(() => {
            onWritten?.()
            const reason = new Protocol.SessionEnded({ why: "detached" })
            Targets.ended(state, page.target.session, reason)
            return Effect.fail(new Protocol.ProtocolError({ reason }))
          })
      })
      const result = yield* Effect.exit(CdpInput.dispatchInput(state, page.id, [mouse("move", 0)]))
      assert.deepStrictEqual(sent, ["child mouseMoved", "child mouseMoved"])
      assert.isTrue(Exit.isFailure(result))
    }).pipe(Effect.scoped))

  it.effect("fails the move where the iframe the mouse leaves doesn't answer in time", () =>
    Effect.gen(function*() {
      const { dispatch, page, sent, state } = yield* setup("leave", "unanswered")
      yield* dispatch([mouse("move", 0)], false)
      const error = yield* Effect.flip(CdpInput.dispatchInput(state, page.id, [mouse("move", 0)]))
      assert.strictEqual(error.reason._tag === "Protocol" && error.reason.error.reason._tag, "NoReply")
      // Nothing is sent on once the leave has failed
      assert.deepStrictEqual(sent, ["child mouseMoved", "child mouseMoved"])
    }).pipe(Effect.scoped))

  it.effect("does not capture the mouse for a hold cut short while leaving an iframe", () =>
    Effect.gen(function*() {
      const { dispatch, page, sent, state } = yield* setup("leave", "unanswered")
      // The iframe no longer takes pointer events, so a hold at the same point would press on the page.
      yield* dispatch([mouse("move", 0)], false)
      const input = Input.make()
      input.position = { x: 10, y: 10 }
      const hold = [Input.buttonDown(input, "left")]
      const send = (events: ReadonlyArray<Adapter.InputEvent>) => CdpInput.dispatchInput(state, page.id, events)
      const error = yield* Effect.flip(send(hold))
      assert.strictEqual(error.reason._tag === "Protocol" && error.reason.error.reason._tag, "NoReply")
      Input.uncertain(input, "the leave timed out", hold)
      yield* Input.recover(input, send)
      // Only the move and the leave were sent. No press reached the page to capture the next move.
      assert.deepStrictEqual(sent, ["child mouseMoved", "child mouseMoved"])
      yield* send(Input.click(input, { x: 100, y: 10 }, "left", 1))
      assert.deepStrictEqual(sent.slice(2), ["child mouseMoved", "child mousePressed", "child mouseReleased"])
    }).pipe(Effect.scoped))

  for (const prior of ["fresh page", "crash", "interrupted detach"] as const) {
    it.effect(`rejects an unwritten mouse hold without an earlier held button (${prior})`, () =>
      withProtocolScheduler((drain) =>
        Effect.gen(function*() {
          const { child, dispatch, page, state } = yield* setup(
            "mousePressed",
            prior === "crash" ? "crashes" : "removed"
          )
          const input = Input.make()
          const events = click.slice()
          if (prior === "crash") {
            yield* Effect.flip(dispatch(events, true))
          } else if (prior === "interrupted detach") {
            const release = state.buffer.hold()
            const running = yield* Effect.forkChild(dispatch(events, true))
            yield* drain
            assert.isUndefined(running.pollUnsafe())
            Targets.ended(state, child.session, new Protocol.SessionEnded({ why: "detached" }))
            yield* Fiber.interrupt(running)
            release(() => {})
            yield* state.buffer.flush
          }
          if (prior !== "fresh page") assert.deepStrictEqual(owedAfter(input, events), [])

          // The iframe now under the pointer detaches after hit testing but before the hold is written.
          const frame = Tree.addFrame(state, "next", state.frames.get("T1")!, page.target)
          let attempted = false
          const next = {
            ...session,
            key: "next",
            ended: state.buffer.flush,
            sendOrdered: () =>
              Effect.suspend(() => {
                attempted = true
                Tree.removeFrame(state, frame, new Target.FrameDetached({}), "test")
                return Effect.fail(
                  new Protocol.ProtocolError({ reason: new Protocol.SessionEnded({ why: "detached" }) })
                )
              })
          } as unknown as ProtocolClient.Session
          frame.owner = { ...page.target, kind: "iframe", targetId: "next", session: next, frame, page }
          state.targets.set(next, frame.owner)
          state.targetsById.set("next", frame.owner)
          yield* state.buffer.flush
          const hold = yield* Effect.exit(CdpInput.dispatchInput(state, page.id, [Input.buttonDown(input, "left")]))
          assert.isTrue(attempted)
          assert.isTrue(Exit.isFailure(hold))
        })
      ).pipe(Effect.scoped))
  }

  for (
    const [title, goes] of [
      ["detaches", "removed"],
      ["crashes", "crashes"]
    ] as const
  ) {
    it.effect(`keeps the page's press and drag where the iframe under the move ${title}`, () =>
      Effect.gen(function*() {
        const { page, sent, state } = yield* setup("dragEnter", goes)
        const at = (type: "down" | "move", x: number): Adapter.InputEvent => ({
          _tag: "Mouse",
          type,
          x,
          y: 10,
          button: "left",
          buttons: 1,
          clickCount: 1,
          modifiers
        })
        const events = [at("down", 10), at("move", 200)]
        state.drags.set(page.id, {
          data: { items: [], dragOperationsMask: 1 },
          entered: false,
          at: undefined,
          stale: false
        })
        const input = Input.make()
        const error = yield* Effect.flip(CdpInput.dispatchInput(state, page.id, events))
        assert.strictEqual(error.reason._tag, "Protocol")
        assert.deepStrictEqual(sent.slice(-2), ["page mousePressed", "child dragEnter"])
        assert.isTrue(state.drags.has(page.id))
        assert.strictEqual(state.heldButtons.get(page.id), 1)
        assert.isTrue(owedAfter(input, events).some((each) => each._tag === "Mouse" && each.type === "up"))
      }).pipe(Effect.scoped))
  }

  it.effect("still owes the button where a live frame's session ends for want of its model", () =>
    Effect.gen(function*() {
      const { dispatch } = yield* setup("mouseReleased", "unmodelled")
      const { events, input } = modified()
      yield* Effect.flip(dispatch(events, true))
      assert.isTrue(owedAfter(input, events).some((each) => each._tag === "Mouse" && each.type === "up"))
    }).pipe(Effect.scoped))

  it.effect("owes only the keys where a crashed frame's gesture is interrupted waiting for model delivery", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const { child, dispatch, state } = yield* setup("mouseReleased", "crashed")
        const { events, input } = modified()
        const release = state.buffer.hold()
        const running = yield* Effect.forkChild(dispatch(events, true))
        yield* drain
        assert.isTrue(State.rendererGone(child))
        assert.isUndefined(running.pollUnsafe())
        yield* Fiber.interrupt(running)
        release(() => {})
        yield* state.buffer.flush
        assert.deepStrictEqual(owedAfter(input, events), [releaseShift, pressControl])
      })
    ).pipe(Effect.scoped))

  for (
    const [input, first, second] of [
      ["a wheel", "mouseMoved", { _tag: "Wheel", x: 10, y: 10, deltaX: 0, deltaY: 10, modifiers }],
      ["a touch end", "touchStart", { _tag: "Touch", type: "end", points: [], modifiers }]
    ] as const
  ) {
    it.effect(`writes ${input} to no frame that has crashed`, () =>
      Effect.gen(function*() {
        const { dispatch, sent, state, page } = yield* setup(`after ${first}`, "crashes")
        const start: Adapter.InputEvent = first === "mouseMoved"
          ? mouse("move", 0)
          : { _tag: "Touch", type: "start", points: [{ id: 1, x: 10, y: 10 }], modifiers }
        const error = yield* Effect.flip(dispatch([start, second], true))
        assert.strictEqual(error.reason._tag, "Protocol")
        assert.deepStrictEqual(sent, [`child ${first}`])
        assert.isFalse(state.touchCapture.has(page.id))
      }).pipe(Effect.scoped))
  }

  /** A gesture cut short, as by its deadline, while `stallAt` waits for its reply, and what sends what it left owed. */
  const cutShort = Effect.fnUntraced(function*(
    stallAt: string,
    events: ReadonlyArray<Adapter.InputEvent>,
    input: Input.State = Input.make(),
    framed = true,
    answeredFirst = 0
  ) {
    const harness = yield* setup("never", "stays", true, undefined, stallAt, answeredFirst)
    const { child, frame, page, state } = harness
    const send = (each: ReadonlyArray<Adapter.InputEvent>) => CdpInput.dispatchInput(state, page.id, each)
    const running = yield* Effect.forkChild(framed ? harness.dispatch(events, true) : send(events))
    yield* Deferred.await(harness.waiting)
    yield* Fiber.interrupt(running)
    Input.uncertain(input, "the gesture was cut short", events)
    // Sends what the gesture left owed, and answers what that wrote
    const recover = Effect.suspend(() => {
      const before = harness.sent.length
      return Input.recover(input, send).pipe(
        Effect.map((unknown) => {
          assert.isTrue(Option.isNone(unknown))
          assert.isTrue(Option.isNone(input.broken))
          return harness.sent.slice(before)
        })
      )
    })
    const handlers = Targets.register(Kit.handlers<State.Event>())
    // Each of the ways an iframe goes, as the model hears it
    const gone = {
      removed: () => Tree.removeFrame(state, frame, new Target.FrameDetached({}), "test"),
      detached: () => Targets.ended(state, child.session, new Protocol.SessionEnded({ why: "detached" })),
      crashed: () => handlers.apply("Inspector.targetCrashed", {}, { state, target: child, received: 1 })
    }
    return { ...harness, input, recover, send, gone }
  })

  const single = [mouse("move", 0), mouse("down", 1), mouse("up", 0)]

  it.effect("does not send a mouse release at the source after an intercepted drop was interrupted", () =>
    Effect.gen(function*() {
      const { page, sent, state, waiting } = yield* setup("never", "stays", true, undefined, "page drop")
      const input = Input.make()
      const send = (events: ReadonlyArray<Adapter.InputEvent>) => CdpInput.dispatchInput(state, page.id, events)
      const handlers = CdpInput.register(Kit.handlers<State.Event>())
      const session = page.target.session
      const original = session.send
      // Chromium takes the pointer away from the source as the first held move starts the HTML drag.
      Object.assign(session, {
        send: (command: Protocol.Command<string, unknown, unknown>) =>
          original(command).pipe(Effect.tap(() =>
            Effect.sync(() => {
              const params = command.params as { readonly type?: string; readonly buttons?: number }
              if (params.type !== "mouseMoved" || params.buttons !== 1) return
              handlers.apply("Input.dragIntercepted", { data: { items: [], dragOperationsMask: 1 } }, {
                state,
                target: page.target,
                received: 1
              })
            })
          ))
      })
      const drag = Input.drag(input, { x: 10, y: 10 }, { x: 50, y: 10 }, 2)
      const running = yield* Effect.forkChild(send(drag))
      yield* Deferred.await(waiting)
      yield* Fiber.interrupt(running)
      assert.deepStrictEqual(sent.slice(-2), ["page dragEnter", "page drop"])
      Input.uncertain(input, "drop interrupted", drag)
      yield* Input.recover(input, send)
      assert.notInclude(sent, "page mouseReleased")
    }).pipe(Effect.scoped))

  it.effect("sends both events of the next Escape after a drag cancellation was interrupted", () =>
    Effect.gen(function*() {
      const { page, sent, state, waiting } = yield* setup("never", "stays", true, undefined, "page dragCancel")
      const input = Input.make()
      const send = (events: ReadonlyArray<Adapter.InputEvent>) => CdpInput.dispatchInput(state, page.id, events)
      yield* send([Input.buttonDown(input, "left")])
      input.buttons.add("left")
      state.drags.set(page.id, {
        data: { items: [], dragOperationsMask: 1 },
        entered: true,
        at: { target: page.target, x: 20, y: 10 },
        stale: false
      })
      const escape = Input.type(input, "Escape", "us")!
      const running = yield* Effect.forkChild(send(escape))
      yield* Deferred.await(waiting)
      yield* Fiber.interrupt(running)
      Input.uncertain(input, "drag cancellation interrupted", escape)
      yield* send([Input.buttonUp(input, "left")])
      input.buttons.delete("left")
      yield* Input.recover(input, send)
      assert.deepStrictEqual(sent, ["page mousePressed", "page dragOver", "page dragCancel", "page mouseReleased"])
      yield* send(Input.type(input, "Escape", "us")!)
      assert.deepStrictEqual(sent.slice(4), ["page rawKeyDown", "page keyUp"])
    }).pipe(Effect.scoped))

  for (
    const [during, goes] of [
      ["mouseMoved", "removed"],
      ["mousePressed", "detached"],
      ["mousePressed", "removed"],
      ["mouseReleased", "crashed"]
    ] as const
  ) {
    it.effect(`sends no release after a gesture cut short at ${during} whose iframe was ${goes}`, () =>
      Effect.gen(function*() {
        const { gone, page, recover, state } = yield* cutShort(`child ${during}`, single)
        gone[goes]()
        yield* state.buffer.flush
        assert.deepStrictEqual(yield* recover, [])
        assert.strictEqual(state.heldButtons.get(page.id) ?? 0, 0)
      }).pipe(Effect.scoped))
  }

  it.effect("sends no release to the document an iframe that keeps its session has loaded since", () =>
    Effect.gen(function*() {
      const { frame, page, recover, state } = yield* cutShort("child mousePressed", single)
      const load = (loaderId: string) =>
        Tree.commit(
          state,
          frame,
          { loaderId, url: "https://child.test/", origin: "https://child.test" },
          () => ({ _tag: "Adopted" }),
          undefined,
          "test"
        )
      // The document the press went to, as far as the model has one, and the one that replaces it
      load("pressed")
      load("next")
      yield* state.buffer.flush
      assert.deepStrictEqual(yield* recover, [])
      assert.strictEqual(state.heldButtons.get(page.id) ?? 0, 0)
    }).pipe(Effect.scoped))

  it.effect("sends the next click to the page after the iframe that was pressed loads another document", () =>
    Effect.gen(function*() {
      const { frame, page, recover, send, sent, state } = yield* cutShort("child mousePressed", single)
      const load = (loaderId: string) =>
        Tree.commit(
          state,
          frame,
          { loaderId, url: "https://child.test/", origin: "https://child.test" },
          () => ({ _tag: "Adopted" }),
          undefined,
          "test"
        )
      load("pressed")
      // Where a held move before it had gone
      state.heldOver.set(page.id, { x: 10, y: 10, target: state.pressedOn.get(page.id)!.target })
      load("next")
      yield* state.buffer.flush
      assert.isFalse(state.heldOver.has(page.id))
      yield* recover
      const before = sent.length
      yield* send(single)
      // The iframe, which the pointer was over, hears it leave
      assert.deepStrictEqual(sent.slice(before), [
        "child mouseMoved",
        "page mouseMoved",
        "page mousePressed",
        "page mouseReleased"
      ])
    }).pipe(Effect.scoped))

  // The fake's hit test puts the point on the page, as though the iframe had been hidden or moved since
  it.effect("releases in the iframe after an unanswered release, wherever its point is now", () =>
    Effect.gen(function*() {
      const { page, recover, state } = yield* cutShort("child mouseReleased", single)
      assert.deepStrictEqual((yield* recover).filter((each) => each.endsWith("mouseReleased")), [
        "child mouseReleased"
      ])
      assert.isFalse(state.pressedOn.has(page.id))
    }).pipe(Effect.scoped))

  it.effect("releases on the page after an unanswered release there, with an iframe under the point since", () =>
    Effect.gen(function*() {
      const { page, recover, sent, state } = yield* cutShort("page mouseReleased", single, Input.make(), false)
      // The fake's hit test puts the point on a second iframe once there is one
      const next = Tree.addFrame(state, "next", state.frames.get("T1")!, page.target)
      const record = (command: Protocol.Command<string, unknown, unknown>) =>
        void sent.push(`next ${(command.params as { readonly type: string }).type}`)
      const nextSession = {
        ...page.target.session,
        key: "next",
        send: (command: Protocol.Command<string, unknown, unknown>) => Effect.sync(() => record(command)),
        sendOrdered: (commands: ReadonlyArray<Protocol.Command<string, unknown, void>>, onWritten?: () => void) =>
          Effect.sync(() => {
            onWritten?.()
            commands.forEach(record)
          })
      } as unknown as ProtocolClient.Session
      next.owner = { ...page.target, kind: "iframe", targetId: "next", session: nextSession, frame: next, page }
      state.targets.set(nextSession, next.owner)
      state.targetsById.set("next", next.owner)
      yield* state.buffer.flush
      assert.deepStrictEqual((yield* recover).filter((each) => each.endsWith("mouseReleased")), [
        "page mouseReleased"
      ])
      assert.isFalse(state.pressedOn.has(page.id))
    }).pipe(Effect.scoped))

  it.effect("owes no release for a key that was never sent", () =>
    Effect.gen(function*() {
      const input = Input.make()
      const events = [...Input.type(input, "a", "us")!, ...Input.type(input, "b", "us")!]
      const { recover } = yield* cutShort("page keyDown", events, input, false)
      assert.deepStrictEqual(Option.getOrThrow(input.broken).release.map((each) => each._tag === "Key" && each.code), [
        "KeyA"
      ])
      assert.deepStrictEqual(yield* recover, ["page keyUp"])
    }).pipe(Effect.scoped))

  it.effect("owes no release for a press that was never sent", () =>
    Effect.gen(function*() {
      const { recover } = yield* cutShort("child mouseMoved", single)
      assert.deepStrictEqual(yield* recover, [])
    }).pipe(Effect.scoped))

  it.effect("releases once, in the iframe still there, after a gesture cut short at its press", () =>
    Effect.gen(function*() {
      const { recover } = yield* cutShort("child mousePressed", single)
      assert.deepStrictEqual(yield* recover, ["child mouseReleased"])
      assert.deepStrictEqual(yield* recover, [])
    }).pipe(Effect.scoped))

  const owedBy = (input: Input.State) =>
    Option.match(input.broken, { onNone: () => [], onSome: (each) => each.release })

  it.effect("owes only the key whose press is unanswered of those typed before it", () =>
    Effect.gen(function*() {
      const input = Input.make()
      const events = ["a", "b", "c"].flatMap((typed) => Input.type(input, typed, "us")!)
      yield* cutShort("page keyDown", events, input, false, 2)
      assert.deepStrictEqual(owedBy(input), [{ _tag: "Key", type: "up", key: "c", code: "KeyC" }])
    }).pipe(Effect.scoped))

  it.effect("owes the second click's release alone where its press is unanswered", () =>
    Effect.gen(function*() {
      const input = Input.make()
      const events = Input.click(input, { x: 10, y: 10 }, "left", 2)
      yield* cutShort("child mousePressed", events, input, true, 1)
      assert.deepStrictEqual(owedBy(input).map((each) => each._tag === "Mouse" && each.clickCount), [2])
    }).pipe(Effect.scoped))

  for (
    const [title, stallAt] of [
      ["lift is", "page keyUp"],
      ["press again is", "page rawKeyDown"]
    ] as const
  ) {
    it.effect(`presses a modifier again, and releases nothing, where its ${title} unanswered`, () =>
      Effect.gen(function*() {
        const input = Input.make()
        input.keys.push({ key: "Control", code: "ControlLeft", text: undefined })
        const events = Input.click(input, { x: 10, y: 10 }, "left", 1, [])
        yield* cutShort(stallAt, events, input)
        assert.deepStrictEqual(owedBy(input), [{ _tag: "Key", type: "down", key: "Control", code: "ControlLeft" }])
      }).pipe(Effect.scoped))
  }

  it.effect("releases a press on the page itself after an iframe was removed", () =>
    Effect.gen(function*() {
      const { gone, recover, state } = yield* cutShort("page mousePressed", single, Input.make(), false)
      gone.removed()
      yield* state.buffer.flush
      assert.deepStrictEqual(yield* recover, ["page mouseReleased"])
    }).pipe(Effect.scoped))

  it.effect("still releases an owed Shift beside a button whose iframe went", () =>
    Effect.gen(function*() {
      const input = Input.make()
      const events = Input.click(input, { x: 10, y: 10 }, "left", 1, ["Shift"])
      const { gone, recover, state } = yield* cutShort("child mousePressed", events, input)
      gone.removed()
      yield* state.buffer.flush
      assert.deepStrictEqual(Option.getOrThrow(input.broken).release.map((each) => each._tag), ["Mouse", "Key"])
      const owed = Input.owedEvents(input, Option.getOrThrow(input.broken).release.slice(1))
      assert.deepStrictEqual(owed.map((each) => each._tag === "Key" && [each.type, each.modifiers.shift]), [
        ["up", false]
      ])
      assert.deepStrictEqual(yield* recover, ["page keyUp"])
    }).pipe(Effect.scoped))

  it.effect("takes the click after a dropped release as a fresh press", () =>
    Effect.gen(function*() {
      const { gone, page, recover, send, sent, state } = yield* cutShort("child mousePressed", single)
      gone.removed()
      gone.detached()
      yield* state.buffer.flush
      yield* recover
      assert.strictEqual(state.heldButtons.get(page.id) ?? 0, 0)
      const before = sent.length
      yield* send(single)
      assert.deepStrictEqual(sent.slice(before), ["page mouseMoved", "page mousePressed", "page mouseReleased"])
    }).pipe(Effect.scoped))

  // A drag from a cross-site iframe, to an element of the page or of a second cross-site iframe
  for (const to of ["the page", "a second cross-site iframe"] as const) {
    const drag = Effect.fnUntraced(function*(endsAt: string, goes: FrameState = "removed") {
      const harness = yield* setup(endsAt, goes)
      const { state, page, frame } = harness
      const parent = state.frames.get("T1")!.owner
      let destination = state.frames.get("T1")!
      if (to !== "the page") {
        const nextSession = {
          ...parent.session,
          key: "next",
          sendOrdered(
            this: ProtocolClient.Session,
            commands: ReadonlyArray<Protocol.Command<string, unknown, void>>,
            onWritten?: (() => void) | undefined
          ) {
            return Effect.suspend(() => {
              onWritten?.()
              return Effect.forEach(commands, (command) => this.send(command), { discard: true })
            })
          },
          send: (command: Protocol.Command<string, unknown, unknown>) =>
            Effect.sync(() => {
              harness.sent.push(`next ${(command.params as { readonly type?: string }).type ?? command.method}`)
              return {}
            })
        } as unknown as ProtocolClient.Session
        destination = Tree.addFrame(state, "next", state.frames.get("T1")!, parent)
        destination.owner = {
          ...parent,
          kind: "iframe",
          targetId: "next",
          session: nextSession,
          frame: destination,
          page
        }
        state.targets.set(nextSession, destination.owner)
        yield* state.buffer.flush
      }
      const matrix = Matrix.translation(4, 0)
      const at = (type: "move" | "down" | "up", x: number, buttons: number): Adapter.InputEvent => ({
        _tag: "Mouse",
        type,
        x,
        y: 10,
        button: type === "move" ? "none" : "left",
        buttons,
        clickCount: type === "move" ? 0 : 1,
        modifiers
      })
      const send = (events: ReadonlyArray<Adapter.InputEvent>) =>
        CdpInput.dispatchInput(
          state,
          page.id,
          events,
          { frame: frame.id, matrix, path: [{ frame: frame.id, matrix }] },
          [frame.id, destination.id],
          true
        )
      const dispatch = send([at("move", 10, 0), at("down", 10, 1), at("move", 200, 1), at("up", 200, 0)])
      const pointer = () => harness.sent.filter((each) => !each.endsWith("Input.setInterceptDrags"))
      return { ...harness, dispatch, send, pointer }
    })

    describe(`a drag from a cross-site iframe to ${to}`, () => {
      it.effect("hovers, presses, holds, and releases on the source's session, in its coordinates", () =>
        Effect.gen(function*() {
          const { dispatch, points, pointer } = yield* drag("nothing")
          assert.isUndefined(yield* dispatch)
          assert.deepStrictEqual(pointer(), [
            "child mouseMoved",
            "child mousePressed",
            "child mouseMoved",
            "child mouseReleased"
          ])
          assert.deepStrictEqual(points, [
            "child mouseMoved 6",
            "child mousePressed 6",
            "child mouseMoved 196",
            "child mouseReleased 196"
          ])
        }).pipe(Effect.scoped))

      it.effect("writes no press where the iframe ends on the hover", () =>
        Effect.gen(function*() {
          const { dispatch, pointer, state, page } = yield* drag("mouseMoved")
          assert.deepStrictEqual(yield* dispatch, { presses: 0 })
          assert.deepStrictEqual(pointer(), ["child mouseMoved"])
          assertCleared(state, page)
        }).pipe(Effect.scoped))

      it.effect("counts the press the iframe ends under", () =>
        Effect.gen(function*() {
          const { dispatch, pointer, state, page } = yield* drag("mousePressed")
          assert.deepStrictEqual(yield* dispatch, { presses: 1 })
          assert.deepStrictEqual(pointer(), ["child mouseMoved", "child mousePressed"])
          assertCleared(state, page)
        }).pipe(Effect.scoped))

      it.effect("sends the page nothing and owes no release where the iframe ends after the press", () =>
        Effect.gen(function*() {
          const { dispatch, pointer, state, page } = yield* drag("after mousePressed")
          assert.deepStrictEqual(yield* dispatch, { presses: 1 })
          // The held move fails on the ended session, unwritten
          assert.deepStrictEqual(pointer(), ["child mouseMoved", "child mousePressed", "child mouseMoved"])
          assertCleared(state, page)
        }).pipe(Effect.scoped))

      it.effect("does not press a source that crashed after answering the hover", () =>
        Effect.gen(function*() {
          const { dispatch, pointer, state, page } = yield* drag("after mouseMoved", "crashes")
          const exit = yield* Effect.exit(dispatch)
          assert.deepStrictEqual(pointer(), ["child mouseMoved"])
          assert.isTrue(Exit.isFailure(exit))
          assertCleared(state, page)
        }).pipe(Effect.scoped))

      it.effect("does not send a held move to a source that crashed while enabling drag interception", () =>
        Effect.gen(function*() {
          const { dispatch, pointer, state, page } = yield* drag("interception", "crashes")
          const exit = yield* Effect.exit(dispatch)
          assert.deepStrictEqual(pointer(), ["child mouseMoved", "child mousePressed"])
          assert.isTrue(Exit.isFailure(exit))
          assertCleared(state, page)
        }).pipe(Effect.scoped))

      it.effect("fails with nothing more sent where the iframe crashes after the press, owing only the keys", () =>
        Effect.gen(function*() {
          const { send, pointer, state, page } = yield* drag("after mousePressed", "crashes")
          const input = Input.make()
          input.keys.push({ key: "Control", code: "ControlLeft", text: undefined })
          const events = Input.drag(input, { x: 10, y: 10 }, { x: 200, y: 10 }, 1, ["Shift"])
          const error = yield* Effect.flip(send(events))
          assert.strictEqual(error.reason._tag, "Protocol")
          if (error.reason._tag === "Protocol") {
            const reason = error.reason.error.reason
            assert.strictEqual(reason._tag === "SessionEnded" && reason.why, "crashed")
          }
          assert.deepStrictEqual(pointer(), ["page keyUp", "page rawKeyDown", "child mouseMoved", "child mousePressed"])
          // The drag the held move could have started is dropped, should Chromium announce it late
          assert.strictEqual(state.pendingDrag.get(page.id)?.dead, true)
          assert.deepStrictEqual(owedAfter(input, events), [releaseShift, pressControl])
          assertCleared(state, page)
        }).pipe(Effect.scoped))
    })
  }

  // A navigation detaches the session with the frame still in the model
  it.effect("ends a gesture whose session ends with its frame still there", () =>
    Effect.gen(function*() {
      const { state, page, sent, dispatch } = yield* setup("mouseReleased", "stays")
      assert.deepStrictEqual(yield* dispatch(click, true), { presses: 1 })
      assert.deepStrictEqual(sent, ["child mouseMoved", "child mousePressed", "child mouseReleased"])
      assertCleared(state, page)
    }).pipe(Effect.scoped))

  it.effect("fails as before where the page doesn't answer after the frame went", () =>
    Effect.gen(function*() {
      const { dispatch } = yield* setup("mouseReleased", "removed", false)
      const error = yield* Effect.flip(dispatch(click, true))
      assert.strictEqual(error.reason._tag, "Protocol")
    }).pipe(Effect.scoped))

  it.effect("preserves the command deadline when the page is busy after the frame detaches", () =>
    Effect.gen(function*() {
      const { dispatch } = yield* setup("mouseReleased", "removed", "deadline")
      const error = yield* Effect.flip(dispatch(click, true))
      assert.strictEqual(error.reason._tag, "Protocol")
      if (error.reason._tag === "Protocol") assert.strictEqual(error.reason.error.reason._tag, "NoReply")
    }).pipe(Effect.scoped))

  it.effect("fails as before where the page is closing", () =>
    Effect.gen(function*() {
      const { page, dispatch } = yield* setup("mouseReleased", "removed")
      page.closing = new Target.PageClosed({ by: "command" })
      const error = yield* Effect.flip(dispatch(click, true))
      assert.strictEqual(error.reason._tag, "Protocol")
    }).pipe(Effect.scoped))
})

describe("CDP iframe crash lifetime", () => {
  it.effect("keeps a crashed iframe's target until its detach, and ends only its renderer's realms", () =>
    Effect.gen(function*() {
      const { state, page, target: parent, facts } = yield* withPage()
      const handlers = Targets.register(Kit.handlers<State.Event>())
      const childSession = { ...session, key: "child" } as ProtocolClient.Session
      const frame = Tree.addFrame(state, "child", state.frames.get("T1")!, parent)
      const child: State.TargetEntry = {
        ...parent,
        kind: "iframe",
        targetId: "child",
        session: childSession,
        frame,
        page,
        rendererChecked: Deferred.makeUnsafe()
      }
      frame.owner = child
      state.targets.set(childSession, child)
      state.targetsById.set("child", child)
      const realm = Tree.addRealm(state, {
        uniqueId: "child-main",
        contextId: 2,
        target: child,
        frame,
        world: { _tag: "Main" },
        origin: "https://child.test"
      })
      handlers.apply("Target.targetCrashed", { targetId: "child", status: "crashed", errorCode: 1 }, {
        state,
        target: undefined,
        received: 0
      })
      yield* state.buffer.flush
      assert.isFalse(page.ended)
      assert.isTrue(state.pages.has(page.id))
      // The session stays attached, so the target keeps handling its events until Chromium detaches it
      assert.isFalse(child.ended)
      assert.strictEqual(state.targets.get(childSession), child)
      assert.strictEqual(state.targetsById.get("child"), child)
      assert.strictEqual(frame.owner, parent)
      assert.isFalse(frame.removed)
      assert.isTrue(realm.ended)
      assert.isFalse(state.realms.has(realm.id))
      assert.isTrue(Deferred.isDoneUnsafe(child.rendererChecked!))
      const beforeDetach = facts.slice()
      Targets.ended(state, childSession, new Protocol.SessionEnded({ why: "targetDestroyed" }))
      assert.isTrue(child.ended)
      assert.isFalse(state.targets.has(childSession))
      assert.isFalse(state.targetsById.has("child"))
      handlers.apply("Target.targetCrashed", { targetId: "child", status: "crashed", errorCode: 1 }, {
        state,
        target: undefined,
        received: 0
      })
      yield* state.buffer.flush
      assert.deepStrictEqual(facts, beforeDetach)
      assert.isFalse(page.ended)
    }).pipe(Effect.scoped))
})

describe("CDP iframe snapshot lifetime", () => {
  it.effect("settles page declarations when an iframe reports its crash during the inspector write", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const fixture = yield* withPage()
        const writing = yield* Deferred.make<void>()
        const written = yield* Deferred.make<void>()
        const child = {
          ...session,
          key: "child",
          start: () =>
            Deferred.succeed(writing, undefined).pipe(
              Effect.andThen(Deferred.await(written)),
              Effect.as(Effect.succeed({ result: {}, received: 3 }))
            )
        } as unknown as ProtocolClient.Session
        let gate!: Effect.Effect<ProtocolClient.Synced, unknown>
        const state = {
          ...fixture.state,
          control: {
            ...control,
            session: () => child,
            sync: (_session: ProtocolClient.Session, work: typeof gate) => {
              gate = work
            }
          }
        }
        const handlers = Targets.register(Kit.handlers<State.Event>())
        handlers.apply("Target.attachedToTarget", {
          sessionId: child.key,
          waitingForDebugger: false,
          targetInfo: {
            targetId: "child",
            type: "iframe",
            title: "",
            url: "https://child.test/",
            attached: true,
            parentFrameId: "T1"
          }
        }, { state, target: fixture.target, received: 1 })
        const target = state.targets.get(child)!
        const syncing = yield* gate.pipe(Effect.forkChild)
        yield* Deferred.await(writing)
        handlers.apply("Inspector.targetCrashed", {}, { state, target, received: 2 })
        yield* state.buffer.flush
        yield* Deferred.succeed(written, undefined)
        yield* (yield* Fiber.join(syncing)).apply
        const declaring = yield* Declare.declare(state, { _tag: "Page", page: fixture.page.id }, {
          _tag: "Override",
          override: { _tag: "ExtraHeaders", headers: { "x-adopted": "yes" } }
        }).pipe(Effect.forkChild)
        yield* drain
        assert.isDefined(declaring.pollUnsafe(), "the declaration is still waiting on the crashed renderer")
        yield* Fiber.join(declaring)
        assert.isTrue(target.missedOverrides?.has("ExtraHeaders"))
      }).pipe(Effect.scoped)
    ))

  it.effect("does not reinstall an iframe snapshot after its renderer has crashed", () =>
    Effect.gen(function*() {
      const { state, page, target: parent } = yield* withPage()
      const handlers = Targets.register(Kit.handlers<State.Event>())
      const childSession = {
        ...session,
        key: "child",
        start: () => Effect.succeed(Effect.succeed({ result: {}, received: 1 })),
        sendSequenced: () =>
          Effect.succeed({
            result: {
              frameTree: {
                frame: {
                  id: "child",
                  loaderId: "child-loader",
                  url: "https://child.test/",
                  securityOrigin: "https://child.test",
                  mimeType: "text/html"
                }
              }
            },
            received: 2
          })
      } as unknown as ProtocolClient.Session
      const frame = Tree.addFrame(state, "child", state.frames.get("T1")!, parent)
      const child: State.TargetEntry = {
        ...parent,
        kind: "iframe",
        targetId: "child",
        session: childSession,
        frame,
        page
      }
      frame.owner = child
      state.targets.set(childSession, child)
      state.targetsById.set("child", child)
      const snapshot = yield* page.context.gate(state, child, page, false, false)
      // The crash is folded before the queued snapshot is installed by the worker.
      handlers.apply("Target.targetCrashed", { targetId: "child", status: "crashed", errorCode: 1 }, {
        state,
        target: undefined,
        received: 0
      })
      assert.strictEqual(frame.owner, parent)
      yield* snapshot.apply
      assert.strictEqual(frame.owner, parent, "the late snapshot must not restore the crashed iframe target as owner")
      assert.isUndefined(frame.document, "the late snapshot must not commit a crashed target's document")
    }).pipe(Effect.scoped))
})

describe("CDP beforeunload refusal", () => {
  const refusalHarness = Effect.fnUntraced(function*(protocolSession = session) {
    const { facts, page, state, target } = yield* withPage({
      ...protocolSession,
      send: (command: Protocol.Command<string, unknown, unknown>) =>
        command.method === "Page.close"
          ? protocolSession.send(command).pipe(Effect.tap(Effect.gen(function*() {
            const onReceipt = yield* ProtocolClient.ReplyReceived
            const onOutcome = yield* ProtocolClient.ReplyOutcome
            onReceipt?.(0)
            onOutcome?.("success")
          })))
          : protocolSession.send(command)
    } as ProtocolClient.Session)
    Object.assign(target, { page })
    const handlers = Contexts.register(
      Network.register(Navigation.register(Obligations.register(Kit.handlers<State.Event>())))
    )
    const apply = (method: string, params: object, received = 0) =>
      handlers.apply(method, params, { state, target, received })
    const url = "https://example.test/"
    const start = (frameId: string, loaderId: string, navigationType: string, received?: number) => {
      apply("Page.frameStartedNavigating", { frameId, loaderId, url, navigationType }, received)
      return state.frames.get(frameId)!.navigations.get(loaderId)!
    }
    const open = (frameId: string, received?: number) =>
      apply("Page.javascriptDialogOpening", {
        frameId,
        url,
        type: "beforeunload",
        message: "",
        hasBrowserHandler: true
      }, received)
    const close = (frameId: string, result: boolean, received?: number) => {
      const prompt = [...state.obligations.values()].find((obligation) => obligation._tag === "Prompt")
      apply("Page.javascriptDialogClosed", { frameId, result, userInput: "" }, received)
      return prompt?.beforeUnload?.confirmation
    }
    const stop = (frameId: string, received?: number) => apply("Page.frameStoppedLoading", { frameId }, received)
    const outcomes = () =>
      facts.flatMap((fact) => fact._tag === "NavigationEnded" ? [[fact.navigation, fact.outcome] as const] : [])
    return { apply, close, open, outcomes, page, start, state, stop }
  })

  it.effect("ends an ancestor navigation when a child refuses it and the ancestor stops loading", () =>
    Effect.gen(function*() {
      const { apply, close, open, outcomes, start, state, stop } = yield* refusalHarness()
      apply("Page.frameAttached", { frameId: "prompting", parentFrameId: "T1" })
      apply("Page.frameAttached", { frameId: "sibling", parentFrameId: "T1" })
      const main = start("T1", "main", "differentDocument")
      const sibling = start("sibling", "sibling", "differentDocument")
      open("prompting")
      const confirmation = close("prompting", false)!
      stop("prompting")
      yield* state.buffer.flush
      yield* Deferred.await(confirmation)
      assert.deepStrictEqual(outcomes(), [])
      stop("T1")
      yield* state.buffer.flush
      assert.deepStrictEqual(outcomes(), [[main.id, { _tag: "Canceled", reason: "beforeunload" }]])
      assert.strictEqual(state.navigations.get(sibling.loaderId), sibling)
    }).pipe(Effect.scoped))

  it.effect("refuses a replacement navigation and reports the traversal it replaced as superseded", () =>
    Effect.gen(function*() {
      const { close, open, outcomes, page, start, state, stop } = yield* refusalHarness()
      const history = start("T1", "history", "historyDifferentDocument")
      open("T1")
      const replacement = start("T1", "replacement", "differentDocument")
      const laterClose = new Target.PageClosed({ by: "command", reason: "later close" })
      State.addCloseRequest(page, { reason: laterClose })
      stop("T1")
      const confirmation = close("T1", false)!
      yield* state.buffer.flush
      yield* Deferred.await(confirmation)
      assert.deepStrictEqual(outcomes(), [
        [history.id, { _tag: "Superseded", by: replacement.id }],
        [replacement.id, { _tag: "Canceled", reason: "beforeunload" }]
      ])
      assert.strictEqual(page.closeRequested, laterClose)
    }).pipe(Effect.scoped))

  it.effect("refuses a navigation that joins a page close's attempt", () =>
    Effect.gen(function*() {
      const { close, open, outcomes, page, start, state, stop } = yield* refusalHarness()
      const first = { reason: new Target.PageClosed({ by: "command", reason: "first close" }), acknowledged: 0 }
      const later = { reason: new Target.PageClosed({ by: "command", reason: "later close" }) }
      State.addCloseRequest(page, first)
      open("T1")
      const confirmation = close("T1", false)!
      const navigation = start("T1", "later", "differentDocument")
      State.addCloseRequest(page, later)
      stop("T1")
      yield* state.buffer.flush
      yield* Deferred.await(confirmation)
      assert.deepStrictEqual(outcomes(), [[navigation.id, { _tag: "Canceled", reason: "beforeunload" }]])
      assert.deepStrictEqual(page.closeRequests, [later])
      assert.strictEqual(page.closeRequested, later.reason)
    }).pipe(Effect.scoped))

  it.effect("refuses a close acknowledged after the prompt closes and before the renderer confirms", () =>
    Effect.gen(function*() {
      const answered = yield* Deferred.make<void>()
      const closeSent = yield* Deferred.make<void>()
      const closeReply = yield* Deferred.make<void>()
      const renderer = yield* Deferred.make<void>()
      const { close, open, outcomes, page, start, state, stop } = yield* refusalHarness({
        ...session,
        send: (command: Protocol.Command<string, unknown, unknown>) =>
          command.method === "Page.handleJavaScriptDialog"
            ? Deferred.succeed(answered, undefined).pipe(Effect.as({}))
            : command.method === "Page.close"
            ? Deferred.succeed(closeSent, undefined).pipe(Effect.andThen(Deferred.await(closeReply)), Effect.as({}))
            : command.method === "Runtime.getIsolateId"
            ? Deferred.await(renderer).pipe(Effect.as({ id: "main" }))
            : Effect.succeed({})
      } as ProtocolClient.Session)
      const reload = start("T1", "reload", "reload")
      open("T1")
      const refusal = yield* Deferred.make<void>()
      const unrelated = {
        reason: new Target.PageClosed({ by: "command", reason: "unrelated close" }),
        acknowledged: 1,
        refusal: yield* Deferred.make<void>()
      }
      const obligation = [...state.obligations.keys()][0]!
      const closing = yield* Contexts.closePage(state, page.id, {
        runBeforeUnload: true,
        reason: "close during reload",
        refusal
      }).pipe(Effect.forkChild)
      yield* Deferred.await(closeSent)
      const resolving = yield* Obligations.resolve(state, obligation, { _tag: "Dismiss" }).pipe(Effect.forkChild)
      stop("T1")
      yield* Deferred.await(answered)
      close("T1", false)
      yield* Deferred.succeed(closeReply, undefined)
      yield* Fiber.join(closing)
      State.addCloseRequest(page, unrelated)
      assert.isFalse(yield* Deferred.isDone(refusal))
      yield* Deferred.succeed(renderer, undefined)
      assert.strictEqual(yield* Fiber.join(resolving), "CloseRequestsResolved")
      yield* state.buffer.flush
      assert.isTrue(yield* Deferred.isDone(refusal))
      assert.isFalse(yield* Deferred.isDone(unrelated.refusal))
      assert.strictEqual(page.closeRequested, unrelated.reason)
      assert.deepStrictEqual(outcomes(), [[reload.id, { _tag: "Canceled", reason: "beforeunload" }]])
    }).pipe(Effect.scoped))

  it.effect("settles the refusal before folding a start received after the renderer's reply", () =>
    Effect.gen(function*() {
      const received = yield* Deferred.make<void>()
      const reply = yield* Deferred.make<void>()
      const { close, open, outcomes, start, state, stop } = yield* refusalHarness({
        ...session,
        send: Effect.fnUntraced(function*() {
          const onReceipt = yield* ProtocolClient.ReplyReceived
          const onOutcome = yield* ProtocolClient.ReplyOutcome
          onReceipt?.(10)
          onOutcome?.("success")
          yield* Deferred.succeed(received, undefined)
          yield* Deferred.await(reply)
          return { id: "main" }
        })
      } as ProtocolClient.Session)
      const reload = start("T1", "reload", "reload")
      open("T1")
      stop("T1")
      const confirmation = close("T1", false)!
      yield* state.buffer.flush
      yield* Deferred.await(received)
      const separate = start("T1", "separate", "differentDocument", 11)
      stop("T1")
      yield* Deferred.succeed(reply, undefined)
      yield* Deferred.await(confirmation)
      assert.deepStrictEqual(outcomes(), [[reload.id, { _tag: "Canceled", reason: "beforeunload" }]])
      assert.strictEqual(state.navigations.get(separate.loaderId), separate)
    }).pipe(Effect.scoped))

  /**
   * The renderer's reply is received at 10 once `renderer` lets it, and its command resumes once `resume` does. A later
   * attempt's reply is received at 20.
   */
  const heldRenderer = Effect.gen(function*() {
    const asked = yield* Deferred.make<void>()
    const renderer = yield* Deferred.make<void>()
    const replied = yield* Deferred.make<void>()
    const resume = yield* Deferred.make<void>()
    let received = 0
    const harness = yield* refusalHarness({
      ...session,
      send: Effect.fnUntraced(function*(command: Protocol.Command<string, unknown, unknown>) {
        if (command.method !== "Runtime.getIsolateId") return {}
        const onReceipt = yield* ProtocolClient.ReplyReceived
        const onOutcome = yield* ProtocolClient.ReplyOutcome
        yield* Deferred.succeed(asked, undefined)
        yield* Deferred.await(renderer)
        onReceipt?.(received += 10)
        onOutcome?.("success")
        yield* Deferred.succeed(replied, undefined)
        yield* Deferred.await(resume)
        return { id: "main" }
      })
    } as ProtocolClient.Session)
    return { ...harness, asked, renderer, replied, resume }
  })

  it.effect("keeps a close sent after the renderer was asked to confirm out of the earlier refusal", () =>
    Effect.gen(function*() {
      const { asked, close, open, page, renderer, resume, start, state, stop } = yield* heldRenderer
      start("T1", "reload", "reload")
      open("T1")
      stop("T1")
      const confirmation = close("T1", false)!
      yield* state.buffer.flush
      yield* Deferred.await(asked)
      // The browser acknowledges a close at once, ahead of the renderer's reply to the command sent before it. The
      // reload's attempt is over, so the close gets a prompt of its own
      const refusal = yield* Deferred.make<void>()
      const closing = yield* Contexts.closePage(state, page.id, { runBeforeUnload: true, reason: "later", refusal })
        .pipe(
          Effect.forkChild({ startImmediately: true })
        )
      const beforeReply = page.closeRequested
      assert.isUndefined(beforeReply, "the later close waits to dispatch")
      yield* Deferred.succeed(renderer, undefined)
      yield* Deferred.succeed(resume, undefined)
      yield* Deferred.await(confirmation)
      yield* Fiber.join(closing)
      open("T1")
      close("T1", true)
      yield* state.buffer.flush
      assert.isFalse(yield* Deferred.isDone(refusal))
      assert.strictEqual(page.closeRequested?.reason, "later")
    }).pipe(Effect.scoped))

  it.effect("ends a refused reload when a later close opens its prompt before the renderer confirms", () =>
    Effect.gen(function*() {
      const { close, open, outcomes, page, renderer, resume, start, state, stop } = yield* heldRenderer
      const reload = start("T1", "reload", "reload")
      open("T1")
      stop("T1")
      close("T1", false)
      yield* state.buffer.flush
      // The later close starts an attempt of its own, whose prompt keeps the renderer from answering the first one's
      // confirmation. The frame has already stopped loading, and doesn't again
      State.addCloseRequest(page, {
        reason: new Target.PageClosed({ by: "command", reason: "later" }),
        acknowledged: 5
      })
      open("T1")
      const second = close("T1", false)!
      yield* state.buffer.flush
      yield* Deferred.succeed(renderer, undefined)
      yield* Deferred.succeed(resume, undefined)
      yield* Deferred.await(second)
      yield* state.buffer.flush
      assert.deepStrictEqual(outcomes(), [[reload.id, { _tag: "Canceled", reason: "beforeunload" }]])
    }).pipe(Effect.scoped))

  it.effect("leaves a close to the prompt it opened when it was sent before the earlier dialog's close was read", () =>
    Effect.gen(function*() {
      const { close, open, outcomes, page, renderer, resume, start, state, stop } = yield* heldRenderer
      const reload = start("T1", "reload", "reload", 1)
      open("T1", 2)
      const joinedRefusal = yield* Deferred.make<void>()
      State.addCloseRequest(page, {
        reason: new Target.PageClosed({ by: "command", reason: "joined" }),
        refusal: joinedRefusal,
        acknowledged: 3
      })
      // A busy client sends the close once Chromium has ended the reload's attempt, and before it reads that the
      // dialog closed
      const refusal = yield* Deferred.make<void>()
      const later: State.PageCloseRequest = {
        reason: new Target.PageClosed({ by: "command", reason: "later" }),
        refusal
      }
      State.addCloseRequest(page, later)
      stop("T1", 4)
      close("T1", false, 5)
      yield* state.buffer.flush
      later.acknowledged = 6
      // No navigation is pending, so only the close can have opened this prompt
      open("T1", 7)
      yield* state.buffer.flush
      assert.deepStrictEqual(outcomes(), [[reload.id, { _tag: "Canceled", reason: "beforeunload" }]])
      assert.isTrue(yield* Deferred.isDone(joinedRefusal))
      close("T1", true, 8)
      yield* Deferred.succeed(renderer, undefined)
      yield* Deferred.succeed(resume, undefined)
      yield* state.buffer.flush
      assert.isFalse(yield* Deferred.isDone(refusal))
      assert.strictEqual(page.closeRequested, later.reason)
    }).pipe(Effect.scoped))

  /**
   * A close that opened the second prompt, with a navigation that started before the prompt did. Chromium
   * 155.0.8059.79 sends this order when the page takes a while in its second `beforeunload`: the close's attempt is
   * already under way, so the navigation joins it, and accepting the prompt closes the page. A close refused with the
   * reload, before the navigation opened the prompt itself, sends the same events up to the answer: there, accepting
   * commits the navigation instead.
   */
  const closePromptJoined = Effect.gen(function*() {
    const harness = yield* heldRenderer
    const { close, open, page, start, state, stop } = harness
    Tree.commit(
      state,
      state.frames.get("T1")!,
      { loaderId: "source", url: "https://example.test/", origin: "https://example.test" },
      () => ({ _tag: "Adopted" }),
      undefined,
      "test"
    )
    start("T1", "reload", "reload", 1)
    open("T1", 2)
    const refusal = yield* Deferred.make<void>()
    const closing: State.PageCloseRequest = {
      reason: new Target.PageClosed({ by: "command", reason: "later" }),
      refusal
    }
    // Sent once Chromium has ended the reload's attempt, and before the client reads that the dialog closed
    State.addCloseRequest(page, closing)
    stop("T1", 3)
    close("T1", false, 4)
    yield* state.buffer.flush
    closing.acknowledged = 5
    const joined = start("T1", "joined", "differentDocument", 6)
    open("T1", 7)
    yield* state.buffer.flush
    return { ...harness, closing, joined, refusal }
  })

  it.effect("keeps the reason of a close whose prompt a navigation joined before it opened", () =>
    Effect.gen(function*() {
      const { close, closing, page, refusal, renderer, resume, state } = yield* closePromptJoined
      close("T1", true, 8)
      yield* Deferred.succeed(renderer, undefined)
      yield* Deferred.succeed(resume, undefined)
      state.targets.set(page.target.session, page.target)
      Targets.ended(state, page.target.session, new Protocol.SessionEnded({ why: "targetDestroyed" }))
      yield* state.buffer.flush
      assert.isFalse(yield* Deferred.isDone(refusal), "the accepted close was reported as refused")
      assert.strictEqual(state.endedPages.get(page.id), closing.reason)
    }).pipe(Effect.scoped))

  it.effect("refuses a close and the navigation that joined its prompt only once that prompt is dismissed", () =>
    Effect.gen(function*() {
      const { close, joined, outcomes, page, refusal, renderer, resume, state, stop } = yield* closePromptJoined
      const early = yield* Deferred.isDone(refusal)
      stop("T1", 8)
      const confirmation = close("T1", false, 9)!
      yield* state.buffer.flush
      yield* Deferred.succeed(renderer, undefined)
      yield* Deferred.succeed(resume, undefined)
      yield* Deferred.await(confirmation)
      yield* state.buffer.flush
      assert.deepStrictEqual(outcomes().at(-1), [joined.id, { _tag: "Canceled", reason: "beforeunload" }])
      assert.isTrue(yield* Deferred.isDone(refusal))
      assert.isUndefined(page.closeRequested)
      assert.isFalse(early, "the close was refused while its prompt was open")
    }).pipe(Effect.scoped))

  it.effect("refuses a close acknowledged after the first dialog closed when accepting the next prompt navigates", () =>
    Effect.gen(function*() {
      const { apply, close, joined, outcomes, page, refusal, renderer, resume, state } = yield* closePromptJoined
      close("T1", true, 8)
      yield* Deferred.succeed(renderer, undefined)
      yield* Deferred.succeed(resume, undefined)
      yield* state.buffer.flush
      assert.isFalse(yield* Deferred.isDone(refusal), "acceptance alone does not settle the close")
      const later = {
        reason: new Target.PageClosed({ by: "command", reason: "after acceptance" }),
        refusal: yield* Deferred.make<void>(),
        acknowledged: 11
      }
      State.addCloseRequest(page, later)
      apply("Page.frameNavigated", {
        frame: {
          id: "T1",
          loaderId: joined.loaderId,
          url: joined.url,
          securityOrigin: "null",
          mimeType: "text/html"
        },
        type: "Navigation"
      }, 12)
      yield* state.buffer.flush
      assert.strictEqual(outcomes().at(-1)?.[1]._tag, "Committed")
      assert.isTrue(yield* Deferred.isDone(refusal), "the page stayed open, and the close was left waiting")
      assert.isFalse(yield* Deferred.isDone(later.refusal))
      assert.strictEqual(page.closeRequested, later.reason)
    }).pipe(Effect.scoped))

  it.effect("refuses a carried close when the accepted navigation ends without committing", () =>
    Effect.gen(function*() {
      const { close, joined, outcomes, page, refusal, renderer, resume, state, stop } = yield* closePromptJoined
      close("T1", true, 8)
      yield* Deferred.succeed(renderer, undefined)
      yield* Deferred.succeed(resume, undefined)
      yield* state.buffer.flush
      // The document request went ahead, so the prompt was the navigation's, then it was aborted before a response
      joined.announced = true
      joined.failed = "net::ERR_ABORTED"
      stop("T1", 9)
      yield* state.buffer.flush
      assert.strictEqual(outcomes().at(-1)?.[1]._tag, "Failed")
      assert.isTrue(yield* Deferred.isDone(refusal), "the page stayed open, and the close was left waiting")
      assert.isUndefined(page.closeRequested)
    }).pipe(Effect.scoped))

  it.effect("refuses a carried close when the accepted navigation becomes a download", () =>
    Effect.gen(function*() {
      const { apply, close, joined, outcomes, page, refusal, renderer, resume, state } = yield* closePromptJoined
      close("T1", true, 8)
      yield* Deferred.succeed(renderer, undefined)
      yield* Deferred.succeed(resume, undefined)
      yield* state.buffer.flush
      const document = joined.frame.document
      apply("Browser.downloadWillBegin", {
        frameId: "T1",
        guid: "download",
        url: joined.url,
        suggestedFilename: "download.txt"
      }, 9)
      yield* state.buffer.flush
      assert.strictEqual(outcomes().at(-1)?.[1]._tag, "Download")
      assert.isTrue(yield* Deferred.isDone(refusal))
      assert.isUndefined(page.closeRequested)
      assert.strictEqual(joined.frame.document, document)
    }).pipe(Effect.scoped))

  it.effect("refuses a carried close when the accepted navigation receives no content", () =>
    Effect.gen(function*() {
      const { apply, close, joined, outcomes, page, refusal, renderer, resume, state } = yield* closePromptJoined
      close("T1", true, 8)
      yield* Deferred.succeed(renderer, undefined)
      yield* Deferred.succeed(resume, undefined)
      yield* state.buffer.flush
      const document = joined.frame.document
      const request = { loaderId: joined.loaderId, requestId: joined.loaderId, type: "Document" }
      apply("Network.requestWillBeSent", { ...sent(joined.url), ...request }, 9)
      apply("Network.responseReceived", {
        ...landed,
        ...request,
        hasExtraInfo: false,
        response: { ...landed.response, url: joined.url, status: 204, statusText: "No Content" }
      }, 10)
      apply("Network.loadingFailed", {
        ...request,
        timestamp: 1,
        errorText: "net::ERR_ABORTED",
        canceled: true
      }, 11)
      yield* state.buffer.flush
      assert.isDefined(joined.documentHop)
      assert.deepStrictEqual(outcomes().at(-1), [joined.id, {
        _tag: "NoContent",
        status: 204,
        response: Option.fromUndefinedOr(joined.documentHop)
      }])
      assert.isTrue(yield* Deferred.isDone(refusal))
      assert.isUndefined(page.closeRequested)
      assert.strictEqual(joined.frame.document, document)
    }).pipe(Effect.scoped))

  it.effect("refuses a carried close when another navigation replaces the accepted one and commits", () =>
    Effect.gen(function*() {
      const { apply, close, joined, outcomes, page, refusal, renderer, resume, start, state } = yield* closePromptJoined
      close("T1", true, 8)
      yield* Deferred.succeed(renderer, undefined)
      yield* Deferred.succeed(resume, undefined)
      yield* state.buffer.flush
      joined.announced = true
      const replacement = start("T1", "replacement", "differentDocument", 9)
      apply("Page.frameNavigated", {
        frame: {
          id: "T1",
          loaderId: replacement.loaderId,
          url: replacement.url,
          securityOrigin: "null",
          mimeType: "text/html"
        },
        type: "Navigation"
      }, 10)
      yield* state.buffer.flush
      assert.deepStrictEqual(outcomes().slice(-2).map(([, outcome]) => outcome._tag), ["Superseded", "Committed"])
      assert.isTrue(yield* Deferred.isDone(refusal), "the page stayed open, and the close was left waiting")
      assert.isUndefined(page.closeRequested)
    }).pipe(Effect.scoped))

  /** A navigation started as the reload's dialog closed, whose own prompt is open and holds the frame. */
  const secondPrompt = Effect.gen(function*() {
    const harness = yield* heldRenderer
    const { close, open, renderer, resume, start, state, stop } = harness
    start("T1", "reload", "reload", 1)
    open("T1", 2)
    stop("T1", 3)
    const confirmation = close("T1", false, 4)!
    yield* state.buffer.flush
    start("T1", "second", "differentDocument", 5)
    yield* Deferred.succeed(renderer, undefined)
    yield* Deferred.succeed(resume, undefined)
    yield* Deferred.await(confirmation)
    open("T1", 11)
    return harness
  })

  it.effect("refuses a navigation that joins the prompt of one started as the earlier dialog closed", () =>
    Effect.gen(function*() {
      const { close, outcomes, start, state, stop } = yield* secondPrompt
      const third = start("T1", "third", "differentDocument", 12)
      stop("T1", 13)
      const confirmation = close("T1", false, 14)!
      yield* state.buffer.flush
      yield* Deferred.await(confirmation).pipe(Effect.timeoutOption("1 second"), TestClock.withLive)
      yield* state.buffer.flush
      assert.deepStrictEqual(outcomes().at(-1), [third.id, { _tag: "Canceled", reason: "beforeunload" }])
    }).pipe(Effect.scoped))

  it.effect("refuses a close that joins the prompt of a navigation started as the earlier dialog closed", () =>
    Effect.gen(function*() {
      const { close, page, state, stop } = yield* secondPrompt
      const refusal = yield* Deferred.make<void>()
      State.addCloseRequest(page, {
        reason: new Target.PageClosed({ by: "command", reason: "joined" }),
        refusal,
        acknowledged: 13
      })
      stop("T1", 12)
      const confirmation = close("T1", false, 14)!
      yield* state.buffer.flush
      yield* Deferred.await(confirmation).pipe(Effect.timeoutOption("1 second"), TestClock.withLive)
      yield* state.buffer.flush
      assert.isTrue(yield* Deferred.isDone(refusal))
      assert.isUndefined(page.closeRequested)
    }).pipe(Effect.scoped))

  it.effect("ends a refused reload when the prompting frame is removed after the renderer's reply", () =>
    Effect.gen(function*() {
      const { apply, close, open, outcomes, renderer, replied, resume, start, state, stop } = yield* heldRenderer
      apply("Page.frameAttached", { frameId: "child", parentFrameId: "T1" })
      const reload = start("T1", "reload", "reload")
      open("child")
      const confirmation = close("child", false)!
      stop("T1")
      yield* state.buffer.flush
      yield* Deferred.succeed(renderer, undefined)
      yield* Deferred.await(replied)
      apply("Page.frameDetached", { frameId: "child", reason: "remove" }, 11)
      yield* Deferred.succeed(resume, undefined)
      yield* state.buffer.flush
      yield* Deferred.await(confirmation)
      assert.deepStrictEqual(outcomes(), [[reload.id, { _tag: "Canceled", reason: "beforeunload" }]])
    }).pipe(Effect.scoped))

  it.effect("lets the reload continue when the prompting frame was removed before the renderer's reply", () =>
    Effect.gen(function*() {
      const { apply, close, open, outcomes, renderer, replied, resume, start, state, stop } = yield* heldRenderer
      apply("Page.frameAttached", { frameId: "child", parentFrameId: "T1" })
      const reload = start("T1", "reload", "reload")
      open("child")
      const confirmation = close("child", false)!
      stop("T1")
      yield* state.buffer.flush
      yield* Deferred.succeed(renderer, undefined)
      yield* Deferred.await(replied)
      // The reader has the reply already. The fold handles the earlier removal first.
      apply("Page.frameDetached", { frameId: "child", reason: "remove" }, 9)
      yield* Deferred.succeed(resume, undefined)
      const error = yield* Effect.flip(Deferred.await(confirmation))
      assert.strictEqual(error.reason._tag, "Gone")
      yield* state.buffer.flush
      assert.deepStrictEqual(outcomes(), [])
      assert.strictEqual(state.navigations.get(reload.loaderId), reload)
    }).pipe(Effect.scoped))

  it.effect("accepts the prompt for a replacement navigation and lets it commit", () =>
    Effect.gen(function*() {
      const { apply, close, open, outcomes, start, state, stop } = yield* refusalHarness()
      const reload = start("T1", "reload", "reload")
      open("T1")
      const replacement = start("T1", "replacement", "differentDocument")
      close("T1", true)
      stop("T1")
      yield* state.buffer.flush
      assert.deepStrictEqual(outcomes(), [[reload.id, { _tag: "Superseded", by: replacement.id }]])
      apply("Page.frameNavigated", {
        frame: {
          id: "T1",
          loaderId: replacement.loaderId,
          url: replacement.url,
          securityOrigin: "null",
          mimeType: "text/html"
        },
        type: "Navigation"
      })
      yield* state.buffer.flush
      const committed = outcomes().at(-1)
      assert.strictEqual(committed?.[0], replacement.id)
      assert.strictEqual(committed?.[1]._tag, "Committed")
    }).pipe(Effect.scoped))

  it.effect("leaves the page close pending when a subframe navigation is refused", () =>
    Effect.gen(function*() {
      const { apply, close, open, outcomes, page, start, state, stop } = yield* refusalHarness()
      apply("Page.frameAttached", { frameId: "child", parentFrameId: "T1" })
      const navigation = start("child", "loader", "differentDocument")
      open("child")
      yield* Contexts.closePage(state, page.id, { runBeforeUnload: true })
      const confirmation = close("child", false)!
      stop("child")
      yield* state.buffer.flush
      yield* Deferred.await(confirmation)
      assert.deepStrictEqual(outcomes(), [[navigation.id, { _tag: "Canceled", reason: "beforeunload" }]])
      assert.strictEqual(page.closeRequested?.by, "command")
    }).pipe(Effect.scoped))

  /** A page with an out-of-process iframe whose `beforeunload` prompt is open, each session answering with `reply`. */
  const iframePrompt = Effect.fnUntraced(function*(
    reply: (key: string, method: string) => Effect.Effect<unknown, Protocol.ProtocolError>
  ) {
    const commands: Array<readonly [string, string]> = []
    const recordingSession = (key: string): ProtocolClient.Session =>
      ({
        ...session,
        key,
        send: (command: Protocol.Command<string, unknown, unknown>) =>
          Effect.suspend(() => {
            commands.push([key, command.method])
            return reply(key, command.method)
          })
      }) as unknown as ProtocolClient.Session
    const mainSession = recordingSession("main")
    const childSession = recordingSession("child")
    const { state, target, page } = yield* withPage(mainSession)
    Object.assign(target, { page })
    const child = { ...target, session: childSession, targetId: "F2", kind: "iframe" as const }
    const frame = Tree.newFrame({
      frameId: "F2",
      id: state.ids.navigable(),
      page,
      parent: state.frames.get("T1")!,
      owner: child
    })
    Object.assign(child, { frame })
    state.frames.set("F2", frame)
    state.navigables.set(frame.id, frame)
    state.targets.set(mainSession, target)
    state.targets.set(childSession, child)
    state.targetsById.set("F2", child)
    const handlers = Obligations.register(Kit.handlers<State.Event>())
    // Chromium reports every dialog on the top-level session; frameId identifies its source renderer.
    handlers.apply("Page.javascriptDialogOpening", {
      url: "http://other.test/form",
      frameId: "F2",
      type: "beforeunload",
      message: "",
      hasBrowserHandler: true
    }, { state, target, received: 0 })
    const obligation = Array.from(state.obligations.values())[0]!
    return { state, target, frame, childSession, commands, obligation }
  })

  const answer = (key: string, method: string) => Effect.succeed(method === "Runtime.getIsolateId" ? { id: key } : {})

  const detached = new Protocol.SessionEnded({ why: "detached" })

  it.effect("fails a refused close when the prompting frame is removed before its live renderer replies", () =>
    Effect.gen(function*() {
      const sent = yield* Deferred.make<void>()
      const reply = yield* Deferred.make<{ id: string }>()
      const { state, page, target } = yield* withPage({
        ...session,
        send: (command: Protocol.Command<string, unknown, unknown>) =>
          command.method === "Runtime.getIsolateId"
            ? Deferred.succeed(sent, undefined).pipe(Effect.andThen(Deferred.await(reply)))
            : Effect.succeed({})
      } as ProtocolClient.Session)
      Object.assign(target, { page })
      const handlers = Navigation.register(Obligations.register(Kit.handlers<State.Event>()))
      const event = { state, target, received: 0 }
      handlers.apply("Page.frameAttached", { frameId: "F2", parentFrameId: "T1" }, event)
      const frame = state.frames.get("F2")!
      handlers.apply("Page.javascriptDialogOpening", {
        frameId: "F2",
        url: "about:blank",
        type: "beforeunload",
        message: "",
        hasBrowserHandler: true
      }, event)
      const obligation = Array.from(state.obligations.values())[0]!
      const resolving = yield* Effect.forkChild(Obligations.resolve(state, obligation.id, { _tag: "Dismiss" }))
      yield* Deferred.await(sent)
      // Removing a same-process iframe leaves its page's session able to answer the isolate command.
      handlers.apply("Page.frameDetached", { frameId: "F2", reason: "remove" }, event)
      assert.isTrue(frame.removed)
      assert.isFalse(target.ended)
      yield* Deferred.succeed(reply, { id: "page-isolate" })
      const result = yield* Fiber.await(resolving)
      assert(Exit.isFailure(result), "the live page session confirmed a stay for a removed iframe")
      assert.deepStrictEqual(Cause.squash(result.cause), Kit.ended({ _tag: "Frame", id: frame.id }))
    }).pipe(Effect.scoped))

  it.effect("orders an iframe refusal against the renderer that opened the prompt", () =>
    Effect.gen(function*() {
      const { state, commands, obligation } = yield* iframePrompt(answer)
      yield* Obligations.resolve(state, obligation.id, { _tag: "Dismiss" })
      assert.deepStrictEqual(commands, [
        ["main", "Page.handleJavaScriptDialog"],
        ["child", "Runtime.getIsolateId"]
      ])
    }).pipe(Effect.scoped))

  it.effect("does not confirm a refused close through the parent after its iframe session ends", () =>
    Effect.gen(function*() {
      let childEnded = false
      const { state, target, frame, childSession, obligation } = yield* iframePrompt((key, method) =>
        key === "child" && childEnded
          ? Effect.fail(new Protocol.ProtocolError({ reason: detached }))
          : answer(key, method)
      )
      // Session teardown can precede frame removal. It is not the renderer's beforeunload answer.
      childEnded = true
      Targets.ended(state, childSession, detached)
      assert.isFalse(frame.removed)
      assert.strictEqual(frame.owner, target)
      const result = yield* Effect.exit(Obligations.resolve(state, obligation.id, { _tag: "Dismiss" }))
      assert.isTrue(Exit.isFailure(result), "a round trip to the parent cannot confirm the child's refusal")
    }).pipe(Effect.scoped))

  it.effect("fails a refused close with the frame's Gone when its iframe session ends before answering", () =>
    Effect.gen(function*() {
      const sent = yield* Deferred.make<void>()
      const reply = yield* Deferred.make<never, Protocol.ProtocolError>()
      const { state, frame, obligation } = yield* iframePrompt((key, method) =>
        key === "child"
          ? Deferred.succeed(sent, undefined).pipe(Effect.andThen(Deferred.await(reply)))
          : answer(key, method)
      )
      const resolving = yield* Effect.forkChild(Obligations.resolve(state, obligation.id, { _tag: "Dismiss" }))
      yield* Deferred.await(sent)
      // The pending command fails as the session ends, which can be before the adapter has folded the end
      yield* Deferred.fail(reply, new Protocol.ProtocolError({ reason: detached }))
      const error = yield* Effect.flip(Fiber.join(resolving))
      assert.deepStrictEqual(error, Kit.ended({ _tag: "Frame", id: frame.id }))
    }).pipe(Effect.scoped))

  it.effect("fails a refused close with the protocol's error when its live iframe session rejects the command", () =>
    Effect.gen(function*() {
      const rejected = new Protocol.ProtocolError({
        reason: new Protocol.Unsupported({ method: "Runtime.getIsolateId" })
      })
      const { state, obligation } = yield* iframePrompt((key, method) =>
        key === "child" ? Effect.fail(rejected) : answer(key, method)
      )
      const error = yield* Effect.flip(Obligations.resolve(state, obligation.id, { _tag: "Dismiss" }))
      assert.deepStrictEqual(error, Kit.protocolError(rejected))
    }).pipe(Effect.scoped))
})

describe("CDP crash session cleanup", () => {
  it.effect("keeps PageCrashed when a child worker's session ends with its page", () =>
    Effect.gen(function*() {
      const { state, target, page, facts } = yield* withPage()
      const worker: State.TargetEntry = {
        ...target,
        page,
        kind: "worker",
        targetId: "worker-target",
        ownerFrameId: "T1",
        session: { ...session, key: "worker" as Protocol.SessionKey }
      }
      state.targets.set(worker.session, worker)
      state.targetsById.set(worker.targetId, worker)
      const realm = Tree.addRealm(state, {
        uniqueId: "worker-realm",
        contextId: 1,
        target: worker,
        frame: undefined,
        world: { _tag: "Main" },
        origin: "https://example.test"
      })
      const failure = new Protocol.ProtocolError({ reason: new Protocol.SessionEnded({ why: "crashed" }) })
      const failed = Kit.realmFailure(realm, State.closingOf(state, realm))
      state.endedPages.set(state.ids.navigable(), new Target.PageCrashed({}))
      const unrelated = failed(failure)
      assert(unrelated.reason._tag === "Gone")
      assert.strictEqual(unrelated.reason.reason._tag, "RealmDestroyed")
      // The page end is delivered before the client's recursive session end reaches its children.
      Tree.endPage(state, page, new Target.PageCrashed({}), "cdp:Inspector.targetCrashed")
      yield* state.buffer.flush
      assert.isFalse(realm.ended)
      const beforeRemoval = failed(failure)
      assert(beforeRemoval.reason._tag === "Gone")
      assert.strictEqual(beforeRemoval.reason.reason._tag, "PageCrashed")
      Targets.ended(state, worker.session, new Protocol.SessionEnded({ why: "crashed" }))
      yield* state.buffer.flush
      const removed = facts.find((fact) => fact._tag === "RealmRemoved" && fact.realm === realm.id)
      assert(removed?._tag === "RealmRemoved")
      assert.strictEqual(removed.reason._tag, "PageCrashed")
      const error = failed(failure)
      assert(error.reason._tag === "Gone")
      assert.strictEqual(error.reason.reason._tag, "PageCrashed")

      assert.isFalse(state.crashedTargets.has(worker.targetId), "a dedicated worker cannot be a popup opener")
    }).pipe(Effect.scoped))

  // Chromium ends a page's session on crash, keeps an iframe's session open while failing pending commands so it can
  // reload, and leaves a service worker's session alone since it stops and restarts on the same session
  for (
    const [kind, expectedEnd, expectedFailPending] of [
      ["page", true, false],
      ["iframe", false, true],
      ["service_worker", false, false]
    ] as const
  ) {
    it.effect(
      `${
        expectedEnd ? "ends" : expectedFailPending ? "fails pending commands on" : "keeps"
      } a ${kind} session on Inspector.targetCrashed`,
      () =>
        Effect.gen(function*() {
          const fixture = yield* withPage()
          const ended: Array<readonly [string | undefined, string]> = []
          const failedPending: Array<readonly [string | undefined, string]> = []
          const state: State.State = {
            ...fixture.state,
            control: {
              ...control,
              end: (session, why) => void ended.push([session.key, why]),
              failPending: (session, why) => void failedPending.push([session.key, why])
            }
          }
          const target: State.TargetEntry = kind === "page" ? fixture.target : {
            ...fixture.target,
            kind,
            targetId: "T2",
            page: kind === "iframe" ? fixture.page : undefined,
            session: { ...session, key: "S2" as Protocol.SessionKey }
          }
          state.targets.set(target.session, target)
          const handlers = Kit.handlers<State.Event>()
          Targets.register(handlers)
          handlers.apply("Inspector.targetCrashed", {}, { state, target, received: 0 })
          yield* state.buffer.flush
          yield* Effect.yieldNow
          assert.deepStrictEqual(ended, expectedEnd ? [[target.session.key, "crashed"]] : [])
          assert.deepStrictEqual(failedPending, expectedFailPending ? [[target.session.key, "crashed"]] : [])
        }).pipe(Effect.scoped)
    )
  }

  it.effect("resets an override released while an iframe is crashed when it reloads", () =>
    Effect.gen(function*() {
      const sent: Array<{ readonly method: string; readonly params: unknown }> = []
      const childSession = {
        ...session,
        key: "child",
        send: (command: Protocol.Command<string, unknown, unknown>) =>
          Effect.sync(() => {
            sent.push({ method: command.method, params: command.params })
            return {}
          })
      } as unknown as ProtocolClient.Session
      const { state, page, target: parent } = yield* withPage()
      const handlers = Targets.register(Kit.handlers<State.Event>())
      const frame = Tree.addFrame(state, "child", state.frames.get("T1")!, parent)
      const child: State.TargetEntry = {
        ...parent,
        kind: "iframe",
        targetId: "child",
        session: childSession,
        frame,
        page,
        configured: true,
        rendererChecked: Deferred.makeUnsafe()
      }
      Deferred.doneUnsafe(child.rendererChecked!, Effect.void)
      frame.owner = child
      state.targets.set(childSession, child)
      state.targetsById.set("child", child)
      const headerScope = yield* Scope.make()
      yield* Declare.declare(state, { _tag: "Page", page: page.id }, {
        _tag: "Override",
        override: { _tag: "ExtraHeaders", headers: { "x-before": "1" } }
      }).pipe(Scope.provide(headerScope))
      sent.length = 0
      // Crash the iframe, then release the header while its renderer is gone
      handlers.apply("Inspector.targetCrashed", {}, { state, target: child, received: 10 })
      yield* state.buffer.flush
      yield* Scope.close(headerScope, Exit.void)
      assert.deepStrictEqual(sent, [])
      assert.isTrue(child.missedOverrides?.has("ExtraHeaders"))
      // On reload, reconcileTarget resets the released override to empty headers
      child.gone = undefined
      yield* Declare.reconcileTarget(state, child, page)
      assert.deepStrictEqual(sent, [{ method: "Network.setExtraHTTPHeaders", params: { headers: {} } }])
      assert.isFalse(child.missedOverrides?.has("ExtraHeaders"))
    }).pipe(Effect.scoped))

  it.effect("records an in-flight declaration cut off by an iframe crash without failing the live page", () =>
    Effect.gen(function*() {
      const started = yield* Deferred.make<void>()
      const reply = yield* Deferred.make<unknown, Protocol.ProtocolError>()
      const sent: Array<{ readonly method: string; readonly params: unknown }> = []
      const childSession = {
        ...session,
        key: "child",
        send: (command: Protocol.Command<string, unknown, unknown>) => {
          sent.push({ method: command.method, params: command.params })
          return command.method === "Network.setExtraHTTPHeaders"
            ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(reply)))
            : Effect.succeed({})
        }
      } as unknown as ProtocolClient.Session
      const { state, page, target: parent } = yield* withPage()
      const handlers = Targets.register(Kit.handlers<State.Event>())
      const frame = Tree.addFrame(state, "child", state.frames.get("T1")!, parent)
      const child: State.TargetEntry = {
        ...parent,
        kind: "iframe",
        targetId: "child",
        session: childSession,
        frame,
        page,
        configured: true,
        rendererChecked: Deferred.makeUnsafe()
      }
      Deferred.doneUnsafe(child.rendererChecked!, Effect.void)
      frame.owner = child
      state.targets.set(childSession, child)
      state.targetsById.set("child", child)
      const declaring = yield* Declare.declare(state, { _tag: "Page", page: page.id }, {
        _tag: "Override",
        override: { _tag: "ExtraHeaders", headers: { "x-inflight": "yes" } }
      }).pipe(Effect.forkChild)
      yield* Deferred.await(started)
      // Crash arrives while Network.setExtraHTTPHeaders is in flight, and failPending settles it with crashed
      handlers.apply("Inspector.targetCrashed", {}, { state, target: child, received: 5 })
      yield* Deferred.fail(reply, new Protocol.ProtocolError({ reason: new Protocol.SessionEnded({ why: "crashed" }) }))
      yield* Fiber.join(declaring)
      assert.isTrue(child.missedOverrides?.has("ExtraHeaders"))
    }).pipe(Effect.scoped))

  it.effect("reconciles missed init scripts without duplication and leaves unchanged scripts untouched", () =>
    Effect.gen(function*() {
      let nextId = 1
      const sent: Array<{ readonly method: string; readonly params: unknown }> = []
      const childSession = {
        ...session,
        key: "child",
        send: (command: Protocol.Command<string, unknown, unknown>) =>
          Effect.sync(() => {
            sent.push({ method: command.method, params: command.params })
            if (command.method === "Page.addScriptToEvaluateOnNewDocument") {
              return { identifier: `id-${nextId++}` }
            }
            return {}
          })
      } as unknown as ProtocolClient.Session
      const { state, page, target: parent } = yield* withPage()
      const handlers = Targets.register(Kit.handlers<State.Event>())
      const frame = Tree.addFrame(state, "child", state.frames.get("T1")!, parent)
      const child: State.TargetEntry = {
        ...parent,
        kind: "iframe",
        targetId: "child",
        session: childSession,
        frame,
        page,
        configured: true,
        scripts: new Map(),
        rendererChecked: Deferred.makeUnsafe()
      }
      Deferred.doneUnsafe(child.rendererChecked!, Effect.void)
      frame.owner = child
      state.targets.set(childSession, child)
      state.targetsById.set("child", child)
      // Install first init script while live
      yield* Declare.declare(state, { _tag: "Page", page: page.id }, {
        _tag: "InitScript",
        source: "window.__a = 1",
        world: { _tag: "Main" },
        phase: "user",
        workers: false,
        timing: "beforeAuthorScript",
        after: []
      })
      assert.strictEqual(child.scripts.size, 1)
      const firstIdentifier = [...child.scripts.values()][0]!
      sent.length = 0
      // Crash and reload with no script changes -> unchanged scripts are left untouched
      handlers.apply("Inspector.targetCrashed", {}, { state, target: child, received: 1 })
      child.gone = undefined
      yield* Declare.reconcileTarget(state, child, page)
      assert.deepStrictEqual(
        sent.filter((command) => command.method.includes("ScriptToEvaluateOnNewDocument")),
        []
      )
      // Crash again, declare a second script while crashed -> reload removes the old bundle and installs the new one
      handlers.apply("Inspector.targetCrashed", {}, { state, target: child, received: 2 })
      yield* Declare.declare(state, { _tag: "Page", page: page.id }, {
        _tag: "InitScript",
        source: "window.__b = 2",
        world: { _tag: "Main" },
        phase: "user",
        workers: false,
        timing: "beforeAuthorScript",
        after: []
      })
      assert.isTrue(child.missedScripts)
      sent.length = 0
      child.gone = undefined
      yield* Declare.reconcileTarget(state, child, page)
      assert.isUndefined(child.missedScripts)
      assert.deepStrictEqual(
        sent.filter((command) => command.method.includes("ScriptToEvaluateOnNewDocument")).map((c) => c.method),
        ["Page.removeScriptToEvaluateOnNewDocument", "Page.addScriptToEvaluateOnNewDocument"]
      )
      assert.deepStrictEqual(sent[0]!.params, { identifier: firstIdentifier })
      assert.strictEqual(child.scripts.size, 1)
    }).pipe(Effect.scoped))

  it.effect("preserves unapplied missed declarations when a second crash hits mid-reload", () =>
    Effect.gen(function*() {
      const sent: Array<string> = []
      const childSession = {
        ...session,
        key: "child",
        send: (command: Protocol.Command<string, unknown, unknown>) =>
          Effect.suspend(() => {
            sent.push(command.method)
            if (command.method === "Emulation.setTimezoneOverride") {
              return Effect.fail(new Protocol.ProtocolError({ reason: new Protocol.SessionEnded({ why: "crashed" }) }))
            }
            return Effect.succeed({})
          })
      } as unknown as ProtocolClient.Session
      const { state, page, target: parent } = yield* withPage()
      const frame = Tree.addFrame(state, "child", state.frames.get("T1")!, parent)
      const child: State.TargetEntry = {
        ...parent,
        kind: "iframe",
        targetId: "child",
        session: childSession,
        frame,
        page,
        configured: true,
        missedOverrides: new Set(["ExtraHeaders", "TimeZone"]),
        missedScripts: true,
        missedFileChooser: true,
        missedBodyCollection: true
      }
      const exit = yield* Declare.reconcileTarget(state, child, page).pipe(Effect.exit)
      assert(Exit.isFailure(exit))
      // ExtraHeaders succeeded before the crash and was cleared; TimeZone and later stages stay pending
      assert.isFalse(child.missedOverrides?.has("ExtraHeaders"))
      assert.isTrue(child.missedOverrides?.has("TimeZone"))
      assert.isTrue(child.missedScripts)
      assert.isTrue(child.missedFileChooser)
      assert.isTrue(child.missedBodyCollection)
    }).pipe(Effect.scoped))

  it.effect("treats a snapshot command failed by failPending after gone as an empty snapshot rather than SyncFailed", () =>
    Effect.gen(function*() {
      const { state, page, target: parent } = yield* withPage()
      const handlers = Targets.register(Kit.handlers<State.Event>())
      const frame = Tree.addFrame(state, "child", state.frames.get("T1")!, parent)
      const frameTreeStarted = yield* Deferred.make<void>()
      const frameTreeReply = yield* Deferred.make<never, Protocol.ProtocolError>()
      const childSession = {
        ...session,
        key: "child",
        start: () => Effect.succeed(Effect.never),
        sendSequenced: (command: Protocol.Command<string, unknown, unknown>) =>
          command.method === "Page.getFrameTree"
            ? Deferred.succeed(frameTreeStarted, undefined).pipe(Effect.andThen(Deferred.await(frameTreeReply)))
            : Effect.succeed({ result: {}, received: 1 })
      } as unknown as ProtocolClient.Session
      const child: State.TargetEntry = {
        ...parent,
        kind: "iframe",
        targetId: "child",
        session: childSession,
        frame,
        page
      }
      frame.owner = child
      state.targets.set(childSession, child)
      state.targetsById.set("child", child)
      const syncing = yield* page.context.gate(state, child, page, false, false).pipe(Effect.forkChild)
      yield* Deferred.await(frameTreeStarted)
      // Simulate crash completing `gone` with receive seq 42, and `failPending` failing `Page.getFrameTree` first
      handlers.apply("Inspector.targetCrashed", {}, { state, target: child, received: 42 })
      yield* Deferred.fail(
        frameTreeReply,
        new Protocol.ProtocolError({ reason: new Protocol.SessionEnded({ why: "crashed" }) })
      )
      const synced = yield* Fiber.join(syncing)
      assert.strictEqual(synced.through, 42)
      yield* synced.apply
      assert.isUndefined(frame.document)
    }).pipe(Effect.scoped))

  it.effect(
    "applies Fetch.enable and Fetch.disable immediately for Intercept and Challenges on a crashed iframe without Runtime.evaluate",
    () =>
      Effect.gen(function*() {
        const sent: Array<{ readonly method: string; readonly params: unknown }> = []
        const childSession = {
          ...session,
          key: "child",
          send: (command: Protocol.Command<string, unknown, unknown>) =>
            Effect.sync(() => {
              sent.push({ method: command.method, params: command.params })
              return {}
            })
        } as unknown as ProtocolClient.Session
        const { state, page, target: parent } = yield* withPage()
        const handlers = Targets.register(Kit.handlers<State.Event>())
        const frame = Tree.addFrame(state, "child", state.frames.get("T1")!, parent)
        const child: State.TargetEntry = {
          ...parent,
          kind: "iframe",
          targetId: "child",
          session: childSession,
          frame,
          page,
          configured: true,
          rendererChecked: Deferred.makeUnsafe()
        }
        Deferred.doneUnsafe(child.rendererChecked!, Effect.void)
        frame.owner = child
        state.targets.set(childSession, child)
        state.targetsById.set("child", child)
        handlers.apply("Inspector.targetCrashed", {}, { state, target: child, received: 1 })
        yield* state.buffer.flush
        const interceptScope = yield* Scope.make()
        yield* Declare.declare(state, { _tag: "Page", page: page.id }, {
          _tag: "Intercept",
          patterns: ["https://child.test/*"],
          phases: ["request"]
        }).pipe(Scope.provide(interceptScope))
        assert.deepStrictEqual(sent.map((command) => command.method), ["Fetch.enable"])
        assert.isTrue(child.intercepts.length > 0 && child.intercepts !== "pending")
        assert.isTrue(child.missedOverrides?.has("CacheDisabled"))
        const afterIntercept = child.intercepts
        sent.length = 0
        child.missedOverrides?.clear()
        const challengeScope = yield* Scope.make()
        yield* Declare.declare(state, { _tag: "Page", page: page.id }, {
          _tag: "Challenges"
        }).pipe(Scope.provide(challengeScope))
        assert.deepStrictEqual(sent.map((command) => command.method), ["Fetch.enable"])
        assert.notStrictEqual(child.intercepts, afterIntercept)
        assert.isFalse(child.missedOverrides?.has("CacheDisabled"))
        sent.length = 0
        yield* Scope.close(interceptScope, Exit.void)
        assert.deepStrictEqual(sent.map((command) => command.method), ["Fetch.enable"])
        assert.isTrue(child.missedOverrides?.has("CacheDisabled"))
        sent.length = 0
        yield* Scope.close(challengeScope, Exit.void)
        assert.deepStrictEqual(sent.map((command) => command.method), ["Fetch.disable"])
      }).pipe(Effect.scoped)
  )

  it.effect("keeps a replacement route enabled on a crashed iframe while its previous route is being released", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const { state, target: parent, page } = yield* withPage()
        const disabling = yield* Deferred.make<void>()
        const disabled = yield* Deferred.make<void>()
        const writes: Array<string> = []
        const childSession = {
          ...session,
          key: "child",
          send: Effect.fnUntraced(function*(command: Protocol.Command<string, unknown, unknown>) {
            writes.push(command.method)
            if (command.method === "Fetch.disable") {
              yield* Deferred.succeed(disabling, undefined)
              yield* Deferred.await(disabled)
            }
            return {}
          })
        } as unknown as ProtocolClient.Session
        const frame = Tree.addFrame(state, "child", state.frames.get("T1")!, parent)
        const child: State.TargetEntry = {
          ...parent,
          kind: "iframe",
          targetId: "child",
          session: childSession,
          frame,
          page,
          configured: true
        }
        frame.owner = child
        state.targets.set(childSession, child)
        state.targetsById.set("child", child)
        const handlers = Targets.register(Kit.handlers<State.Event>())
        handlers.apply("Inspector.targetCrashed", {}, { state, target: child, received: 1 })
        yield* state.buffer.flush
        const route = Declare.declare(state, { _tag: "Page", page: page.id }, {
          _tag: "Intercept",
          patterns: ["https://child.test/*"],
          phases: ["request"]
        })
        const previous = yield* Scope.make()
        yield* route.pipe(Scope.provide(previous))
        const releasing = yield* Scope.close(previous, Exit.void).pipe(Effect.forkChild)
        yield* Deferred.await(disabling)
        const replacing = yield* route.pipe(Effect.forkChild)
        yield* drain
        yield* Deferred.succeed(disabled, undefined)
        yield* Fiber.join(releasing)
        yield* Fiber.join(replacing)
        assert.deepStrictEqual(writes, ["Fetch.enable", "Fetch.disable", "Fetch.enable"])
      }).pipe(Effect.scoped)
    ))

  it.effect("does not send Fetch.enable to a crashed page whose session end is still held by afterDelivery", () =>
    Effect.gen(function*() {
      const sent: Array<string> = []
      const pageSession = {
        ...session,
        key: "page",
        send: (command: Protocol.Command<string, unknown, unknown>) =>
          Effect.sync(() => {
            sent.push(command.method)
            return {}
          })
      } as unknown as ProtocolClient.Session
      const { state, page, target } = yield* withPage(pageSession)
      const pageTarget: State.TargetEntry = { ...target, page }
      pageTarget.event.target = pageTarget
      state.targets.set(pageSession, pageTarget)
      state.targetsById.set("T1", pageTarget)
      const handlers = Targets.register(Kit.handlers<State.Event>())
      // Fold the crash without flushing the buffer, so afterDelivery has not ended the session yet
      handlers.apply("Inspector.targetCrashed", {}, { state, target: pageTarget, received: 1 })
      assert.isFalse(pageTarget.ended)
      assert.isTrue(State.rendererGone(pageTarget))
      const failure = yield* Declare.declare(state, { _tag: "Page", page: page.id }, {
        _tag: "Intercept",
        patterns: ["https://example.test/*"],
        phases: ["request"]
      }).pipe(Effect.flip)
      assert.strictEqual((failure as Adapter.AdapterError).reason?._tag, "Gone")
      assert.deepStrictEqual(sent, [])
    }).pipe(Effect.scoped))

  it.effect("completes rendererChecked when a second crash arrives after reloaded clears it", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const fixture = yield* withPage()
        const state: State.State = {
          ...fixture.state,
          control: {
            ...control,
            // Hold the reload sync before snapshot starts so the second crash folds while rendererChecked is cleared
            sync: () => {}
          }
        }
        const childSession = { ...session, key: "child" } as ProtocolClient.Session
        const frame = Tree.addFrame(state, "child", state.frames.get("T1")!, fixture.target)
        const child: State.TargetEntry = {
          ...fixture.target,
          kind: "iframe",
          targetId: "child",
          session: childSession,
          frame,
          page: fixture.page,
          configured: true,
          rendererChecked: Deferred.makeUnsafe()
        }
        Deferred.doneUnsafe(child.rendererChecked!, Effect.void)
        frame.owner = child
        state.targets.set(childSession, child)
        state.targetsById.set("child", child)
        const handlers = Targets.register(Kit.handlers<State.Event>())
        handlers.apply("Inspector.targetCrashed", {}, { state, target: child, received: 1 })
        handlers.apply("Inspector.targetReloadedAfterCrash", {}, { state, target: child, received: 2 })
        assert.isUndefined(child.rendererChecked)
        handlers.apply("Inspector.targetCrashed", {}, { state, target: child, received: 3 })
        assert.isDefined(child.rendererChecked)
        assert.isTrue(Deferred.isDoneUnsafe(child.rendererChecked!))
        const declaring = yield* Declare.declare(state, { _tag: "Page", page: fixture.page.id }, {
          _tag: "Override",
          override: { _tag: "ExtraHeaders", headers: { "x-double-crash": "yes" } }
        }).pipe(Effect.forkChild)
        yield* drain
        assert.isDefined(declaring.pollUnsafe(), "declaration must not strand after a double crash")
        yield* Fiber.join(declaring)
        assert.isTrue(child.missedOverrides?.has("ExtraHeaders"))
      }).pipe(Effect.scoped)
    ))

  it.effect(
    "skips renderer commands on a crashed iframe across collectGarbage, releaseHandles, input, and beforeunload refusal",
    () =>
      Effect.gen(function*() {
        const parentSent: Array<string> = []
        const childSent: Array<string> = []
        const mainSession = {
          ...session,
          key: "main",
          send: (command: Protocol.Command<string, unknown, unknown>) =>
            Effect.sync(() => {
              parentSent.push(command.method)
              return {}
            })
        } as unknown as ProtocolClient.Session
        let gcStarted: Deferred.Deferred<void> | undefined
        let gcReply: Deferred.Deferred<unknown, Protocol.ProtocolError> | undefined
        const childSession = {
          ...session,
          key: "child",
          send: (command: Protocol.Command<string, unknown, unknown>) =>
            Effect.suspend(() => {
              childSent.push(command.method)
              if (
                command.method === "HeapProfiler.collectGarbage" && gcStarted !== undefined && gcReply !== undefined
              ) {
                return Deferred.succeed(gcStarted, undefined).pipe(Effect.andThen(Deferred.await(gcReply)))
              }
              return Effect.succeed({})
            })
        } as unknown as ProtocolClient.Session
        const { state, page, target: parent } = yield* withPage(mainSession)
        Object.assign(parent, { page })
        state.targets.set(mainSession, parent)
        state.targetsById.set("T1", parent)
        const handlers = Obligations.register(Targets.register(Kit.handlers<State.Event>()))
        const frame = Tree.addFrame(state, "child", state.frames.get("T1")!, parent)
        const child: State.TargetEntry = {
          ...parent,
          kind: "iframe",
          targetId: "child",
          session: childSession,
          frame,
          page,
          configured: true
        }
        frame.owner = child
        state.targets.set(childSession, child)
        state.targetsById.set("child", child)

        // Mid-collection crash: an iframe crashing while HeapProfiler.collectGarbage is in flight settles cleanly.
        gcStarted = yield* Deferred.make<void>()
        gcReply = yield* Deferred.make<unknown, Protocol.ProtocolError>()
        const collecting = yield* Contexts.collectGarbage(state, page.id).pipe(Effect.forkChild)
        yield* Deferred.await(gcStarted)
        // Register a beforeunload prompt and pointer state before the crash so all call sites observe the crashed child.
        handlers.apply("Page.javascriptDialogOpening", {
          url: "https://child.test/form",
          frameId: "child",
          type: "beforeunload",
          message: "",
          hasBrowserHandler: true
        }, { state, target: parent, received: 1 })
        const promptObligation = [...state.obligations.values()][0]!
        state.pressedOn.set(page.id, { target: child, x: 0, y: 0 })
        state.pointerOn.set(page.id, child)
        handlers.apply("Inspector.targetCrashed", {}, { state, target: child, received: 2 })
        yield* Deferred.fail(
          gcReply,
          new Protocol.ProtocolError({ reason: new Protocol.SessionEnded({ why: "crashed" }) })
        )
        yield* Fiber.join(collecting)
        assert.isFalse(child.ended)
        assert.isTrue(State.rendererGone(child))

        // Reset logs and verify none of the four call sites sends renderer commands to the crashed iframe's open session.
        gcStarted = undefined
        gcReply = undefined
        parentSent.length = 0
        childSent.length = 0

        // 1. collectGarbage skips already-crashed iframes while still collecting on the live page.
        yield* Contexts.collectGarbage(state, page.id)
        assert.deepStrictEqual(parentSent, ["HeapProfiler.collectGarbage"])
        assert.deepStrictEqual(childSent, [])

        // 2. releaseHandles skips Runtime.releaseObject* on a crashed iframe's open session.
        const handleId = state.ids.handle()
        const realm = Tree.addRealm(state, {
          uniqueId: "child-stale",
          contextId: 9,
          target: child,
          frame,
          world: { _tag: "Main" },
          origin: "https://child.test"
        })
        state.handles.set(handleId, { target: child, realm, objectId: "obj-1", group: undefined })
        yield* Evaluation.releaseHandles(state, [handleId])
        assert.deepStrictEqual(childSent, [])

        // 3. captured and leaveSessions drop a crashed iframe rather than sending Input.dispatchMouseEvent to it.
        yield* state.buffer.flush
        yield* CdpInput.dispatchInput(state, page.id, [{
          _tag: "Mouse",
          type: "move",
          x: 10,
          y: 10,
          button: "none",
          buttons: 0,
          clickCount: 0,
          modifiers: { alt: false, control: false, meta: false, shift: false }
        }])
        assert.isFalse(state.pressedOn.has(page.id))
        assert.strictEqual(state.pointerOn.get(page.id), parent)
        assert.deepStrictEqual(childSent, [])

        // 4. beforeunload refusal fails as frame ended without sending Runtime.getIsolateId to the crashed iframe.
        const refusal = yield* Obligations.resolve(state, promptObligation.id, { _tag: "Dismiss" }).pipe(Effect.flip)
        assert.deepStrictEqual(refusal, Kit.ended({ _tag: "Frame", id: frame.id }))
        assert.deepStrictEqual(childSent, [])
      }).pipe(Effect.scoped)
  )

  for (const ending of ["reply", "interrupt", "dialog", "iframe crash", "page crash", "disable", "no reply"] as const) {
    it.effect(`waits past a navigation that starts during the evaluate on a second session (${ending})`, () =>
      Effect.gen(function*() {
        const sent: Array<string> = []
        const evaluating = yield* Deferred.make<void>()
        const waiting = yield* Deferred.make<void>()
        const reply = yield* Deferred.make<void, Protocol.ProtocolError>()
        const pageSession = {
          ...session,
          send: (command: Protocol.Command<string, unknown, unknown>) =>
            Effect.suspend(() => {
              sent.push(command.method)
              return command.method === "Runtime.evaluate"
                ? Deferred.succeed(evaluating, undefined).pipe(Effect.andThen(Effect.never))
                : Effect.succeed({})
            }),
          // What the navigation's own handling reads once the declaration has gone on
          start: () => Effect.succeed(Effect.never)
        } as unknown as ProtocolClient.Session
        const side = {
          ...session,
          key: "side",
          send: (command: Protocol.Command<string, unknown, unknown>) =>
            Effect.suspend(() => {
              sent.push(`side ${command.method}`)
              return Deferred.succeed(waiting, undefined).pipe(
                Effect.andThen(Deferred.await(reply)),
                Effect.as({})
              )
            })
        } as unknown as ProtocolClient.Session
        let inheritedDeadline = false
        const root = {
          ...session,
          send: Effect.fnUntraced(function*(command: Protocol.Command<string, unknown, unknown>) {
            if (command.method === "Target.detachFromTarget") {
              inheritedDeadline = Option.isSome(yield* ProtocolClient.CommandDeadline)
            }
            sent.push(command.method)
            return command.method === "Target.attachToTarget" ? { sessionId: "side" } : {}
          })
        } as ProtocolClient.Session
        const fixture = yield* withPage(ending === "iframe crash" ? session : pageSession)
        const state: State.State = {
          ...fixture.state,
          root: () => root,
          control: { ...control, received: () => side }
        }
        Object.assign(fixture.target, { page: fixture.page })
        let target = fixture.target
        if (ending === "iframe crash") {
          const frame = Tree.addFrame(state, "child", state.frames.get("T1")!, target)
          target = {
            ...target,
            kind: "iframe",
            targetId: "child",
            session: pageSession,
            frame,
            configured: true,
            rendererChecked: Deferred.makeUnsafe()
          }
          Deferred.doneUnsafe(target.rendererChecked!, Effect.void)
          frame.owner = target
          state.targetsById.set("child", target)
        }
        state.targets.set(pageSession, target)
        const routeScope = yield* Scope.make()
        const handlers = Navigation.register(Kit.handlers<State.Event>())
        const declaring = yield* Declare.declare(state, { _tag: "Page", page: fixture.page.id }, {
          _tag: "Intercept",
          patterns: ["https://page.test/*"],
          phases: ["request"]
        }).pipe(
          Scope.provide(routeScope),
          Effect.provideService(
            ProtocolClient.CommandDeadline,
            ending === "interrupt" ? Option.some(yield* BrowserClock.after(1000)) : Option.none()
          ),
          Effect.forkScoped
        )
        yield* Deferred.await(evaluating)
        handlers.apply("Page.frameStartedNavigating", {
          frameId: target.targetId,
          loaderId: "next",
          url: "https://page.test/next",
          navigationType: "differentDocument"
        }, { state, target, received: 1 })
        yield* state.buffer.flush
        yield* Deferred.await(waiting)
        assert.isUndefined(declaring.pollUnsafe())
        if (ending === "interrupt") {
          yield* Fiber.interrupt(declaring)
        } else if (ending === "no reply") {
          yield* Deferred.fail(
            reply,
            new Protocol.ProtocolError({
              reason: new Protocol.NoReply({ method: "Target.setAutoAttach", timeout: Duration.seconds(1) })
            })
          )
          const result = yield* Fiber.await(declaring)
          assert.isTrue(Exit.isFailure(result), "a live page never confirmed the interceptor")
        } else {
          if (ending === "reply") {
            yield* Deferred.succeed(reply, undefined)
          } else if (ending === "dialog") {
            Obligations.register(Kit.handlers<State.Event>()).apply("Page.javascriptDialogOpening", {
              frameId: "T1",
              url: "https://page.test/",
              type: "alert",
              message: "",
              hasBrowserHandler: true
            }, { state, target, received: 2 })
            yield* state.buffer.flush
          } else if (ending === "iframe crash" || ending === "page crash") {
            Targets.register(Kit.handlers<State.Event>()).apply("Inspector.targetCrashed", {}, {
              state,
              target,
              received: 2
            })
            yield* state.buffer.flush
          } else {
            yield* Scope.close(routeScope, Exit.void)
            assert.include(sent, "Fetch.disable")
          }
          if (ending === "page crash") {
            const error = yield* Effect.flip(Fiber.join(declaring))
            // The crash ended the page, so its declaration fails as any other operation on it does
            assert.strictEqual(error.reason._tag, "Gone")
            if (error.reason._tag === "Gone") assert.deepStrictEqual(error.reason.reason, new Target.PageCrashed({}))
          } else {
            yield* Fiber.join(declaring)
          }
        }
        assert.deepStrictEqual(sent.slice(0, 4), [
          "Fetch.enable",
          "Runtime.evaluate",
          "Target.attachToTarget",
          "side Target.setAutoAttach"
        ])
        assert.deepStrictEqual(sent.filter((method) => method === "Target.detachFromTarget"), [
          "Target.detachFromTarget"
        ])
        assert.isFalse(inheritedDeadline, "cleanup must run outside the declaration's deadline")
        yield* Scope.close(routeScope, Exit.void)
      }).pipe(Effect.scoped))
  }

  const routeBrowser = Effect.fnUntraced(function*() {
    const browser = yield* makeBrowser
    const wire = { ...session, start: () => Effect.succeed(Effect.never) } as ProtocolClient.Session
    const fixture = yield* withPage(wire)
    const { page, target } = fixture
    const handlers = Targets.register(Kit.handlers<State.Event>())
    let state!: State.State
    const clock = yield* Clock.Clock
    const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire, {
      replyClock: clock,
      fold: (control) => {
        state = { ...fixture.state, control, root: () => client.root }
        return {
          events: handlers.events,
          apply: (_session, method, params, received) =>
            Effect.suspend(() => {
              handlers.apply(method, params, { state, target: undefined, received })
              return state.buffer.flush
            }),
          lost: () => Effect.void,
          ended: () => Effect.void
        }
      }
    })
    Object.assign(target, { page })
    return { browser, clock, handlers, page, state, target, wire }
  })

  for (const outcome of ["refused", "accepted"] as const) {
    it.effect(`keeps a replacement iframe's pending route session when the old attach is ${outcome}`, () =>
      withProtocolScheduler((drain) =>
        Effect.gen(function*() {
          const { browser, handlers, page, state, target: parent } = yield* routeBrowser()
          const info = {
            targetId: "child",
            parentFrameId: "T1",
            type: "iframe",
            url: "https://child.test/",
            title: "",
            attached: true
          }
          const attach = Effect.fnUntraced(function*(key: string) {
            const child = {
              ...session,
              key: key as Protocol.SessionKey,
              start: () => Effect.succeed(Effect.never)
            } as ProtocolClient.Session
            handlers.apply("Target.attachedToTarget", { sessionId: key, targetInfo: info, waitingForDebugger: false }, {
              state: { ...state, control: { ...state.control, session: () => child, sync: () => {} } },
              target: parent,
              received: 1
            })
            const target = state.targets.get(child)!
            target.configured = true
            Deferred.doneUnsafe(target.rendererChecked ??= Deferred.makeUnsafe(), Effect.void)
            Navigation.register(Kit.handlers<State.Event>()).apply("Page.frameStartedNavigating", {
              frameId: "child",
              loaderId: key,
              url: "https://child.test/next",
              navigationType: "differentDocument"
            }, { state, target, received: 2 })
            yield* state.buffer.flush
            yield* Declare.declare(state, { _tag: "Page", page: page.id }, {
              _tag: "Intercept",
              patterns: [`https://child.test/${key}`],
              phases: ["request"]
            }).pipe(Effect.forkScoped)
            yield* drain
            assert.strictEqual(yield* browser.pending, 1)
            const command = yield* browser.next
            assert.strictEqual(command.method, "Target.attachToTarget")
            return { child, command }
          })
          const first = yield* attach("first")
          Targets.ended(state, first.child, new Protocol.SessionEnded({ why: "detached" }))
          yield* state.buffer.flush
          const second = yield* attach("second")
          if (outcome === "refused") {
            yield* browser.receive({
              id: first.command.id,
              error: { code: -32602, message: "No target with given id found" }
            })
          } else {
            yield* browser.receive({
              method: "Target.attachedToTarget",
              params: { sessionId: "oldSide", targetInfo: info, waitingForDebugger: false }
            })
            yield* browser.receive({ id: first.command.id, result: { sessionId: "oldSide" } })
          }
          yield* drain
          yield* browser.receive({
            method: "Target.attachedToTarget",
            params: { sessionId: "newSide", targetInfo: info, waitingForDebugger: false }
          })
          yield* browser.receive({ id: second.command.id, result: { sessionId: "newSide" } })
          yield* drain
          const owner = state.targetsById.get("child")?.session.key
          const pending = state.sidesAttaching.size
          yield* browser.lose("test finished")
          yield* drain
          Targets.ended(state, second.child, new Protocol.SessionEnded({ why: "detached" }))
          assert.strictEqual(owner, second.child.key)
          assert.strictEqual(pending, 0)
        })
      ).pipe(Effect.scoped))
  }

  for (const ending of ["refusal", "context refusal", "late", "concurrent"] as const) {
    it.effect(
      ending === "context refusal"
        ? "fails a context route when its second session is refused on a live page"
        : ending === "refusal"
        ? "reports a refused route attach as a detached session and clears the pending count"
        : `keeps a route's late session attach from creating a second page after the deadline (${ending})`,
      () =>
        withProtocolScheduler((drain) =>
          Effect.gen(function*() {
            const { browser, clock, page, state, target, wire } = yield* routeBrowser()
            state.targets.set(wire, target)
            Navigation.register(Kit.handlers<State.Event>()).apply("Page.frameStartedNavigating", {
              frameId: "T1",
              loaderId: "next",
              url: "https://page.test/next",
              navigationType: "differentDocument"
            }, { state, target, received: 1 })
            yield* state.buffer.flush
            const at = yield* BrowserClock.after(100).pipe(
              Effect.provideService(BrowserClock.CurrentClock, BrowserClock.fromClock(clock))
            )
            const declaring = yield* Declare.declare(
              state,
              ending === "context refusal"
                ? { _tag: "UserContext", context: page.context.id }
                : { _tag: "Page", page: page.id },
              {
                _tag: "Intercept",
                patterns: ["https://page.test/*"],
                phases: ["request"]
              }
            ).pipe(Effect.provideService(ProtocolClient.CommandDeadline, Option.some(at)), Effect.forkScoped)
            const attach = yield* browser.next
            assert.strictEqual(attach.method, "Target.attachToTarget")
            yield* drain
            assert.strictEqual(state.sidesAttaching.get("T1"), 1)
            if (ending === "refusal" || ending === "context refusal") {
              yield* browser.receive({
                id: attach.id,
                error: { code: -32602, message: "No target with given id found" }
              })
              yield* drain
              assert.isFalse(target.ended)
              assert.isFalse(page.ended)
              const result = yield* Fiber.await(declaring)
              assert.isTrue(Exit.isFailure(result), "the refused second session must fail the declaration")
              const error = Option.getOrThrow(Exit.findErrorOption(result))
              assert.strictEqual(error.reason._tag, "Protocol")
              if (error.reason._tag === "Protocol") {
                assert.deepStrictEqual(error.reason.error.reason, new Protocol.SessionEnded({ why: "detached" }))
              }
              assert.strictEqual(state.sidesAttaching.size, 0)
              assert.strictEqual(yield* browser.pending, 0)
              return
            }
            yield* TestClock.adjust("101 millis")
            const interrupt = yield* Fiber.interrupt(declaring).pipe(Effect.forkChild)
            if (ending === "late") {
              yield* drain
            }
            yield* browser.receive({
              method: "Target.attachedToTarget",
              params: {
                sessionId: "late",
                waitingForDebugger: false,
                targetInfo: { targetId: "T1", type: "page", url: "about:blank", title: "", attached: true }
              }
            })
            yield* browser.receive({ id: attach.id, result: { sessionId: "late" } })
            yield* drain
            const detach = yield* browser.next
            assert.strictEqual(detach.method, "Target.detachFromTarget")
            assert.strictEqual(detach.params?.sessionId, "late")
            yield* browser.receive({ id: detach.id, result: {} })
            yield* Fiber.join(interrupt)
            yield* drain
            assert.strictEqual(yield* browser.pending, 0)
            assert.strictEqual(state.sidesAttaching.size, 0)
            assert.strictEqual(state.pages.size, 1)
          })
        ).pipe(Effect.scoped)
    )
  }

  it.effect("skips Runtime.evaluate and Network.setCacheDisabled when an iframe crashes after Fetch.enable replies", () =>
    Effect.gen(function*() {
      const childSent: Array<string> = []
      const { state, page, target: parent } = yield* withPage()
      const handlers = Targets.register(Kit.handlers<State.Event>())
      const frame = Tree.addFrame(state, "child", state.frames.get("T1")!, parent)
      let child!: State.TargetEntry
      const childSession = {
        ...session,
        key: "child",
        send: (command: Protocol.Command<string, unknown, unknown>) =>
          Effect.sync(() => {
            childSent.push(command.method)
            if (command.method === "Fetch.enable") {
              handlers.apply("Inspector.targetCrashed", {}, { state, target: child, received: 5 })
            }
            return {}
          }),
        start: (command: Protocol.Command<string, unknown, unknown>) =>
          Effect.sync(() => {
            childSent.push(command.method)
            return Effect.succeed({ result: {}, received: 6 })
          })
      } as unknown as ProtocolClient.Session
      child = {
        ...parent,
        kind: "iframe",
        targetId: "child",
        session: childSession,
        frame,
        page,
        configured: true,
        rendererChecked: Deferred.makeUnsafe()
      }
      Deferred.doneUnsafe(child.rendererChecked!, Effect.void)
      frame.owner = child
      state.targets.set(childSession, child)
      state.targetsById.set("child", child)

      const interceptScope = yield* Scope.make()
      yield* Declare.declare(state, { _tag: "Page", page: page.id }, {
        _tag: "Intercept",
        patterns: ["https://child.test/*"],
        phases: ["request"]
      }).pipe(Scope.provide(interceptScope))
      assert.deepStrictEqual(childSent.slice(), ["Fetch.enable"])
      assert.strictEqual(child.cacheDisabled, "unknown")
      assert.isTrue(child.missedOverrides?.has("CacheDisabled"))
    }).pipe(Effect.scoped))

  it.effect(
    "skips renderer commands when declarations queued on withOverrides or scriptLock wake after an iframe crash",
    () =>
      withProtocolScheduler((drain) =>
        Effect.gen(function*() {
          const overrideSent: Array<string> = []
          const overrideStarted = yield* Deferred.make<void>()
          const overrideReply = yield* Deferred.make<unknown, Protocol.ProtocolError>()
          const overrideSession = {
            ...session,
            key: "child-override",
            send: (command: Protocol.Command<string, unknown, unknown>) =>
              Effect.suspend(() => {
                overrideSent.push(command.method)
                return command.method === "Network.setExtraHTTPHeaders"
                  ? Deferred.succeed(overrideStarted, undefined).pipe(Effect.andThen(Deferred.await(overrideReply)))
                  : Effect.succeed({})
              })
          } as unknown as ProtocolClient.Session
          const { state, page, target: parent } = yield* withPage()
          const handlers = Targets.register(Kit.handlers<State.Event>())
          const overrideFrame = Tree.addFrame(state, "child-override", state.frames.get("T1")!, parent)
          const overrideChild: State.TargetEntry = {
            ...parent,
            kind: "iframe",
            targetId: "child-override",
            session: overrideSession,
            frame: overrideFrame,
            page,
            configured: true,
            rendererChecked: Deferred.makeUnsafe()
          }
          Deferred.doneUnsafe(overrideChild.rendererChecked!, Effect.void)
          overrideFrame.owner = overrideChild
          state.targets.set(overrideSession, overrideChild)
          state.targetsById.set("child-override", overrideChild)

          const firstOverride = yield* Declare.declare(state, { _tag: "Page", page: page.id }, {
            _tag: "Override",
            override: { _tag: "ExtraHeaders", headers: { "x-one": "1" } }
          }).pipe(Effect.forkChild)
          yield* Deferred.await(overrideStarted)
          const queuedOverride = yield* Declare.declare(state, { _tag: "Page", page: page.id }, {
            _tag: "Override",
            override: { _tag: "TimeZone", timeZone: "UTC" }
          }).pipe(Effect.forkChild)
          yield* drain
          handlers.apply("Inspector.targetCrashed", {}, { state, target: overrideChild, received: 10 })
          yield* Deferred.fail(
            overrideReply,
            new Protocol.ProtocolError({ reason: new Protocol.SessionEnded({ why: "crashed" }) })
          )
          yield* Fiber.join(firstOverride)
          yield* Fiber.join(queuedOverride)
          assert.deepStrictEqual(overrideSent.slice(), ["Network.setExtraHTTPHeaders"])
          assert.isTrue(overrideChild.missedOverrides?.has("ExtraHeaders"))
          assert.isTrue(overrideChild.missedOverrides?.has("TimeZone"))

          // Queued script add on scriptLock (empty target.scripts -> hits writeScripts add guard directly)
          const addSent: Array<string> = []
          const addStarted = yield* Deferred.make<void>()
          const addReply = yield* Deferred.make<unknown, Protocol.ProtocolError>()
          const addSession = {
            ...session,
            key: "child-script-add",
            send: (command: Protocol.Command<string, unknown, unknown>) =>
              Effect.suspend(() => {
                addSent.push(command.method)
                if (command.method === "Page.addScriptToEvaluateOnNewDocument" && addSent.length === 1) {
                  return Deferred.succeed(addStarted, undefined).pipe(Effect.andThen(Deferred.await(addReply)))
                }
                return Effect.succeed({ identifier: "unexpected" })
              })
          } as unknown as ProtocolClient.Session
          const addFrame = Tree.addFrame(state, "child-script-add", state.frames.get("T1")!, parent)
          const addChild: State.TargetEntry = {
            ...parent,
            kind: "iframe",
            targetId: "child-script-add",
            session: addSession,
            frame: addFrame,
            page,
            configured: true,
            scripts: new Map(),
            rendererChecked: Deferred.makeUnsafe()
          }
          Deferred.doneUnsafe(addChild.rendererChecked!, Effect.void)
          addFrame.owner = addChild
          state.targets.set(addSession, addChild)
          state.targetsById.set("child-script-add", addChild)

          const firstAdd = yield* Declare.declare(state, { _tag: "Page", page: page.id }, {
            _tag: "InitScript",
            source: "window.__first = 1",
            world: { _tag: "Main" },
            phase: "user",
            workers: false,
            timing: "beforeAuthorScript",
            after: []
          }).pipe(Effect.forkChild)
          yield* Deferred.await(addStarted)
          const queuedAdd = yield* Declare.declare(state, { _tag: "Page", page: page.id }, {
            _tag: "InitScript",
            source: "window.__second = 2",
            world: { _tag: "Main" },
            phase: "user",
            workers: false,
            timing: "beforeAuthorScript",
            after: []
          }).pipe(Effect.forkChild)
          yield* drain
          handlers.apply("Inspector.targetCrashed", {}, { state, target: addChild, received: 15 })
          yield* Deferred.fail(
            addReply,
            new Protocol.ProtocolError({ reason: new Protocol.SessionEnded({ why: "crashed" }) })
          )
          yield* Fiber.join(firstAdd)
          yield* Fiber.join(queuedAdd)
          assert.deepStrictEqual(addSent.slice(), ["Page.addScriptToEvaluateOnNewDocument"])
          assert.strictEqual(addChild.scripts.size, 0)
          assert.isTrue(addChild.missedScripts)

          // Queued script removal on scriptLock (existing script -> hits removeScript guard and keeps target.scripts)
          let nextId = 1
          const removeSent: Array<string> = []
          const removeStarted = yield* Deferred.make<void>()
          const removeReply = yield* Deferred.make<unknown, Protocol.ProtocolError>()
          const removeSession = {
            ...session,
            key: "child-script-remove",
            send: (command: Protocol.Command<string, unknown, unknown>) =>
              Effect.suspend(() => {
                removeSent.push(command.method)
                if (
                  command.method === "Page.addScriptToEvaluateOnNewDocument" &&
                  (command.params as { worldName?: string }).worldName !== undefined
                ) {
                  return Deferred.succeed(removeStarted, undefined).pipe(Effect.andThen(Deferred.await(removeReply)))
                }
                if (command.method === "Page.addScriptToEvaluateOnNewDocument") {
                  return Effect.succeed({ identifier: `id-${nextId++}` })
                }
                return Effect.succeed({})
              })
          } as unknown as ProtocolClient.Session
          const removeFrame = Tree.addFrame(state, "child-script-remove", state.frames.get("T1")!, parent)
          const removeChild: State.TargetEntry = {
            ...parent,
            kind: "iframe",
            targetId: "child-script-remove",
            session: removeSession,
            frame: removeFrame,
            page,
            configured: true,
            scripts: new Map(),
            rendererChecked: Deferred.makeUnsafe()
          }
          Deferred.doneUnsafe(removeChild.rendererChecked!, Effect.void)
          removeFrame.owner = removeChild
          state.targets.set(removeSession, removeChild)
          state.targetsById.set("child-script-remove", removeChild)

          const existingScope = yield* Scope.make()
          yield* Declare.declare(state, { _tag: "Page", page: page.id }, {
            _tag: "InitScript",
            source: "window.__existing = 1",
            world: { _tag: "Main" },
            phase: "user",
            workers: false,
            timing: "beforeAuthorScript",
            after: []
          }).pipe(Scope.provide(existingScope))

          const blockingScript = yield* Declare.declare(state, { _tag: "Page", page: page.id }, {
            _tag: "InitScript",
            source: "window.__isolated = 1",
            world: { _tag: "Isolated", name: "extra" },
            phase: "user",
            workers: false,
            timing: "beforeAuthorScript",
            after: []
          }).pipe(Effect.forkChild)
          yield* Deferred.await(removeStarted)
          const existingEntries = [...removeChild.scripts.entries()]
          assert.strictEqual(existingEntries.length, 1)
          removeSent.length = 0
          const queuedRelease = yield* Scope.close(existingScope, Exit.void).pipe(Effect.forkChild)
          yield* drain
          handlers.apply("Inspector.targetCrashed", {}, { state, target: removeChild, received: 20 })
          yield* Deferred.fail(
            removeReply,
            new Protocol.ProtocolError({ reason: new Protocol.SessionEnded({ why: "crashed" }) })
          )
          yield* Fiber.join(blockingScript)
          yield* Fiber.join(queuedRelease)
          assert.deepStrictEqual(removeSent.slice(), [])
          assert.deepStrictEqual([...removeChild.scripts.entries()], existingEntries)
          assert.isTrue(removeChild.missedScripts)
        }).pipe(Effect.scoped)
      )
  )

  it.effect(
    "clears input capture and pointer state on iframe crash so reload does not route stale input back to the iframe",
    () =>
      Effect.gen(function*() {
        const parentSent: Array<string> = []
        const childSent: Array<string> = []
        const mainSession = {
          ...session,
          key: "main",
          send: (command: Protocol.Command<string, unknown, unknown>) =>
            Effect.sync(() => {
              parentSent.push(command.method)
              if (command.method === "DOM.getNodeForLocation") return { backendNodeId: 1 }
              if (command.method === "DOM.describeNode") return { node: { frameId: "T1" } }
              return {}
            })
        } as unknown as ProtocolClient.Session
        const childSession = {
          ...session,
          key: "child",
          send: (command: Protocol.Command<string, unknown, unknown>) =>
            Effect.sync(() => {
              childSent.push(command.method)
              return {}
            })
        } as unknown as ProtocolClient.Session
        const fixture = yield* withPage(mainSession)
        const state: State.State = {
          ...fixture.state,
          control: { ...control, sync: () => {} }
        }
        const { page, target: parent } = fixture
        Object.assign(parent, { page })
        state.targets.set(mainSession, parent)
        state.targetsById.set("T1", parent)
        const mainFrame = state.frames.get("T1")!
        const frame = Tree.addFrame(state, "child", mainFrame, parent)
        const child: State.TargetEntry = {
          ...parent,
          kind: "iframe",
          targetId: "child",
          session: childSession,
          frame,
          page,
          configured: true
        }
        frame.owner = child
        state.targets.set(childSession, child)
        state.targetsById.set("child", child)

        state.pressedAt.set(page.id, { x: 40, y: 50, id: 1, watched: false })
        state.pressedOn.set(page.id, { target: child, x: 10, y: 10 })
        state.touchCapture.set(page.id, { target: child, x: 10, y: 10 })
        state.pointerOn.set(page.id, child)
        state.pressedIn.set(page.id, [mainFrame, frame])

        const handlers = Targets.register(Kit.handlers<State.Event>())
        handlers.apply("Inspector.targetCrashed", {}, { state, target: child, received: 1 })
        assert.isFalse(state.pressedOn.has(page.id))
        assert.isFalse(state.pressedAt.has(page.id), "the next held move must not hit-test the lost press")
        assert.isFalse(state.touchCapture.has(page.id))
        assert.isFalse(state.pointerOn.has(page.id))
        assert.deepStrictEqual(state.pressedIn.get(page.id), [mainFrame])

        handlers.apply("Inspector.targetReloadedAfterCrash", {}, { state, target: child, received: 2 })
        assert.isFalse(State.rendererGone(child))
        yield* state.buffer.flush
        parentSent.length = 0
        childSent.length = 0

        const modifiers = { alt: false, control: false, meta: false, shift: false }
        yield* CdpInput.dispatchInput(state, page.id, [{
          _tag: "Mouse",
          type: "up",
          x: 10,
          y: 10,
          button: "left",
          buttons: 0,
          clickCount: 1,
          modifiers
        }])
        yield* CdpInput.dispatchInput(state, page.id, [
          { _tag: "Touch", type: "move", points: [{ id: 1, x: 10, y: 10 }], modifiers },
          { _tag: "Touch", type: "end", points: [], modifiers }
        ])
        yield* CdpInput.dispatchInput(state, page.id, [{
          _tag: "Mouse",
          type: "move",
          x: 15,
          y: 15,
          button: "none",
          buttons: 0,
          clickCount: 0,
          modifiers
        }])
        assert.deepStrictEqual(childSent, [])
        assert.deepStrictEqual(
          parentSent.filter((method) => method.startsWith("Input.")),
          [
            "Input.dispatchMouseEvent",
            "Input.dispatchTouchEvent",
            "Input.dispatchTouchEvent",
            "Input.dispatchMouseEvent"
          ]
        )
      }).pipe(Effect.scoped)
  )

  it.effect(
    "restores frame.owner immediately on Inspector.targetReloadedAfterCrash before snapshot completes",
    () =>
      Effect.gen(function*() {
        let syncStarted: Effect.Effect<ProtocolClient.Synced, unknown> | undefined
        const frameTreeStarted = yield* Deferred.make<void>()
        const frameTreeReply = yield* Deferred.make<never, Protocol.ProtocolError>()
        const childSession = {
          ...session,
          key: "child",
          start: () => Effect.succeed(Effect.never),
          sendSequenced: (command: Protocol.Command<string, unknown, unknown>) =>
            command.method === "Page.getFrameTree"
              ? Deferred.succeed(frameTreeStarted, undefined).pipe(Effect.andThen(Deferred.await(frameTreeReply)))
              : Effect.succeed({ result: {}, received: 1 })
        } as unknown as ProtocolClient.Session
        const fixture = yield* withPage()
        const state: State.State = {
          ...fixture.state,
          control: {
            ...control,
            sync: (_, run) => {
              syncStarted = run
            }
          }
        }
        const { page, target: parent } = fixture
        Object.assign(parent, { page })
        state.targets.set(parent.session, parent)
        state.targetsById.set("T1", parent)
        const frame = Tree.addFrame(state, "child", state.frames.get("T1")!, parent)
        const child: State.TargetEntry = {
          ...parent,
          kind: "iframe",
          targetId: "child",
          session: childSession,
          frame,
          page,
          configured: true
        }
        frame.owner = child
        state.targets.set(childSession, child)
        state.targetsById.set("child", child)

        const handlers = Network.register(Targets.register(Kit.handlers<State.Event>()))
        handlers.apply("Inspector.targetCrashed", {}, { state, target: child, received: 1 })
        assert.strictEqual(frame.owner, parent)

        // Start a document navigation request while crashed (owned by parent) to confirm handOver on reload too.
        handlers.apply("Network.requestWillBeSent", {
          ...sent("https://child.test/recovered"),
          requestId: "doc-reload",
          loaderId: "doc-reload",
          frameId: "child",
          type: "Document"
        }, { state, target: parent, received: 2 })
        const docRequest = state.requests.get(State.requestKey(parent, "doc-reload"))
        assert.isDefined(docRequest)
        assert.strictEqual(docRequest!.target, parent)

        handlers.apply("Inspector.targetReloadedAfterCrash", {}, { state, target: child, received: 3 })
        assert.isDefined(syncStarted)
        const syncing = yield* syncStarted!.pipe(Effect.forkChild)
        yield* Deferred.await(frameTreeStarted)
        assert.strictEqual(frame.owner, child)
        assert.strictEqual(docRequest!.target, child)
        yield* Fiber.interrupt(syncing)
      }).pipe(Effect.scoped)
  )

  it.effect(
    "clears an HTML drag started in a crashed iframe so Escape dispatches a normal key event on the parent",
    () =>
      Effect.gen(function*() {
        const parentSent: Array<{ readonly method: string; readonly params: unknown }> = []
        const childSent: Array<{ readonly method: string; readonly params: unknown }> = []
        const mainSession = {
          ...session,
          key: "main",
          send: (command: Protocol.Command<string, unknown, unknown>) =>
            Effect.sync(() => {
              parentSent.push({ method: command.method, params: command.params })
              return {}
            })
        } as unknown as ProtocolClient.Session
        const childSession = {
          ...session,
          key: "child",
          send: (command: Protocol.Command<string, unknown, unknown>) =>
            Effect.sync(() => {
              childSent.push({ method: command.method, params: command.params })
              return {}
            })
        } as unknown as ProtocolClient.Session
        const fixture = yield* withPage(mainSession)
        const state: State.State = {
          ...fixture.state,
          control: { ...control, sync: () => {} }
        }
        const { page, target: parent } = fixture
        Object.assign(parent, { page })
        state.targets.set(mainSession, parent)
        state.targetsById.set("T1", parent)
        const frame = Tree.addFrame(state, "child", state.frames.get("T1")!, parent)
        const child: State.TargetEntry = {
          ...parent,
          kind: "iframe",
          targetId: "child",
          session: childSession,
          frame,
          page,
          configured: true
        }
        frame.owner = child
        state.targets.set(childSession, child)
        state.targetsById.set("child", child)

        state.drags.set(page.id, {
          data: { items: [], dragOperationsMask: 1 },
          source: child,
          entered: true,
          at: { target: child, x: 10, y: 10 },
          stale: false
        })

        const handlers = Targets.register(Kit.handlers<State.Event>())
        handlers.apply("Inspector.targetCrashed", {}, { state, target: child, received: 1 })
        assert.isFalse(state.drags.has(page.id))

        handlers.apply("Inspector.targetReloadedAfterCrash", {}, { state, target: child, received: 2 })
        yield* state.buffer.flush
        assert.isFalse(state.drags.has(page.id))
        parentSent.length = 0
        childSent.length = 0

        const modifiers = { alt: false, control: false, meta: false, shift: false }
        yield* CdpInput.dispatchInput(state, page.id, [
          {
            _tag: "Key",
            type: "down",
            key: "Escape",
            code: "Escape",
            text: Option.none(),
            modifiers,
            autoRepeat: false
          },
          { _tag: "Key", type: "up", key: "Escape", code: "Escape", text: Option.none(), modifiers, autoRepeat: false }
        ])
        assert.deepStrictEqual(childSent, [])
        assert.deepStrictEqual(
          parentSent.map((command) => command.method),
          ["Input.dispatchKeyEvent", "Input.dispatchKeyEvent"]
        )
      }).pipe(Effect.scoped)
  )

  it.effect(
    "preserves a parent-owned HTML drag when a hovered or unrelated iframe crashes and cancels on the live parent",
    () =>
      Effect.gen(function*() {
        const parentSent: Array<{ readonly method: string; readonly params: unknown }> = []
        const childSent: Array<{ readonly method: string; readonly params: unknown }> = []
        const otherChildSent: Array<{ readonly method: string; readonly params: unknown }> = []
        const mainSession = {
          ...session,
          key: "main",
          send: (command: Protocol.Command<string, unknown, unknown>) =>
            Effect.sync(() => {
              parentSent.push({ method: command.method, params: command.params })
              return {}
            })
        } as unknown as ProtocolClient.Session
        const childSession = {
          ...session,
          key: "child",
          send: (command: Protocol.Command<string, unknown, unknown>) =>
            Effect.sync(() => {
              childSent.push({ method: command.method, params: command.params })
              return {}
            })
        } as unknown as ProtocolClient.Session
        const otherChildSession = {
          ...session,
          key: "other-child",
          send: (command: Protocol.Command<string, unknown, unknown>) =>
            Effect.sync(() => {
              otherChildSent.push({ method: command.method, params: command.params })
              return {}
            })
        } as unknown as ProtocolClient.Session
        const fixture = yield* withPage(mainSession)
        const state: State.State = {
          ...fixture.state,
          control: { ...control, sync: () => {} }
        }
        const { page, target: parent } = fixture
        Object.assign(parent, { page })
        state.targets.set(mainSession, parent)
        state.targetsById.set("T1", parent)
        const mainFrame = state.frames.get("T1")!
        const childFrame = Tree.addFrame(state, "child", mainFrame, parent)
        const child: State.TargetEntry = {
          ...parent,
          kind: "iframe",
          targetId: "child",
          session: childSession,
          frame: childFrame,
          page,
          configured: true
        }
        childFrame.owner = child
        state.targets.set(childSession, child)
        state.targetsById.set("child", child)

        const otherFrame = Tree.addFrame(state, "other-child", mainFrame, parent)
        const otherChild: State.TargetEntry = {
          ...parent,
          kind: "iframe",
          targetId: "other-child",
          session: otherChildSession,
          frame: otherFrame,
          page,
          configured: true
        }
        otherFrame.owner = otherChild
        state.targets.set(otherChildSession, otherChild)
        state.targetsById.set("other-child", otherChild)

        const handlers = Targets.register(Kit.handlers<State.Event>())
        const modifiers = { alt: false, control: false, meta: false, shift: false }

        // Parent-owned drag hovering over a child iframe that crashes
        state.drags.set(page.id, {
          data: { items: [], dragOperationsMask: 1 },
          source: parent,
          entered: true,
          at: { target: child, x: 10, y: 10 },
          stale: false
        })
        handlers.apply("Inspector.targetCrashed", {}, { state, target: child, received: 1 })
        const hovered = state.drags.get(page.id)
        assert.isDefined(hovered)
        assert.strictEqual(hovered!.source, parent)
        assert.isUndefined(hovered!.at)
        assert.isFalse(hovered!.entered)
        yield* state.buffer.flush
        parentSent.length = 0
        childSent.length = 0
        yield* CdpInput.dispatchInput(state, page.id, [
          {
            _tag: "Key",
            type: "down",
            key: "Escape",
            code: "Escape",
            text: Option.none(),
            modifiers,
            autoRepeat: false
          },
          { _tag: "Key", type: "up", key: "Escape", code: "Escape", text: Option.none(), modifiers, autoRepeat: false }
        ])
        assert.deepStrictEqual(childSent, [])
        assert.deepStrictEqual(parentSent, [{
          method: "Input.dispatchDragEvent",
          params: { type: "dragCancel", x: -1, y: -1, data: { items: [], dragOperationsMask: 1 } }
        }])
        assert.isFalse(state.drags.has(page.id))

        // Parent-owned drag wholly on the parent is untouched when an unrelated child iframe crashes
        state.drags.set(page.id, {
          data: { items: [], dragOperationsMask: 1 },
          source: parent,
          entered: true,
          at: { target: parent, x: 20, y: 30 },
          stale: false
        })
        handlers.apply("Inspector.targetCrashed", {}, { state, target: otherChild, received: 2 })
        const onParent = state.drags.get(page.id)
        assert.isDefined(onParent)
        assert.strictEqual(onParent!.source, parent)
        assert.isTrue(onParent!.entered)
        assert.deepStrictEqual(onParent!.at, { target: parent, x: 20, y: 30 })
        yield* state.buffer.flush
        parentSent.length = 0
        otherChildSent.length = 0
        yield* CdpInput.dispatchInput(state, page.id, [
          {
            _tag: "Key",
            type: "down",
            key: "Escape",
            code: "Escape",
            text: Option.none(),
            modifiers,
            autoRepeat: false
          },
          { _tag: "Key", type: "up", key: "Escape", code: "Escape", text: Option.none(), modifiers, autoRepeat: false }
        ])
        assert.deepStrictEqual(otherChildSent, [])
        assert.deepStrictEqual(parentSent, [
          {
            method: "Input.dispatchDragEvent",
            params: { type: "dragOver", x: -1, y: -1, data: { items: [], dragOperationsMask: 1 } }
          },
          {
            method: "Input.dispatchDragEvent",
            params: { type: "dragCancel", x: 20, y: 30, data: { items: [], dragOperationsMask: 1 } }
          }
        ])
      }).pipe(Effect.scoped)
  )

  it.effect("clears carried redirect-header entries for a crashed iframe without disturbing live targets", () =>
    Effect.gen(function*() {
      const childSent: Array<string> = []
      const mainSession = {
        ...session,
        key: "main",
        start: () => Effect.succeed(Effect.succeed({ result: {}, received: 1 }))
      } as unknown as ProtocolClient.Session
      const childSession = {
        ...session,
        key: "child",
        send: (command: Protocol.Command<string, unknown, unknown>) =>
          Effect.sync(() => {
            childSent.push(command.method)
            return {}
          }),
        start: (command: Protocol.Command<string, unknown, unknown>) =>
          Effect.sync(() => {
            childSent.push(command.method)
            return Effect.succeed({ result: {}, received: 1 })
          })
      } as unknown as ProtocolClient.Session
      const { state, page, target: parent } = yield* withPage(mainSession)
      Object.assign(parent, { page })
      state.targets.set(mainSession, parent)
      state.targetsById.set("T1", parent)
      const frame = Tree.addFrame(state, "child", state.frames.get("T1")!, parent)
      const child: State.TargetEntry = {
        ...parent,
        kind: "iframe",
        targetId: "child",
        session: childSession,
        frame,
        page,
        configured: true,
        rendererChecked: Deferred.makeUnsafe()
      }
      Deferred.doneUnsafe(child.rendererChecked!, Effect.void)
      frame.owner = child
      state.targets.set(childSession, child)
      state.targetsById.set("child", child)

      const routeScope = yield* Scope.make()
      yield* Declare.declare(state, { _tag: "Page", page: page.id }, {
        _tag: "Intercept",
        patterns: ["https://child.test/*"],
        phases: ["request"]
      }).pipe(Scope.provide(routeScope))
      state.carried.set("child-req", { target: child, change: { set: { "x-carried": "1" }, removed: [] } })
      state.carried.set("parent-req", { target: parent, change: { set: { "x-parent": "1" }, removed: [] } })
      yield* Declare.carryIntercepts(state, child)

      const handlers = Targets.register(Kit.handlers<State.Event>())
      handlers.apply("Inspector.targetCrashed", {}, { state, target: child, received: 1 })
      assert.isFalse(state.carried.has("child-req"))
      assert.isTrue(state.carried.has("parent-req"))

      yield* state.buffer.flush
      childSent.length = 0
      yield* Scope.close(routeScope, Exit.void)
      assert.deepStrictEqual(childSent, ["Fetch.disable"])
    }).pipe(Effect.scoped))

  it.effect(
    "runs failPending before carryIntercepts re-syncs Fetch after an iframe crashes",
    () =>
      withProtocolScheduler((drain) =>
        Effect.gen(function*() {
          const order: Array<string> = []
          const inFlight: Array<Deferred.Deferred<unknown, Protocol.ProtocolError>> = []
          let deferFetch = false
          const mainSession = {
            ...session,
            key: "main",
            start: () => Effect.succeed(Effect.succeed({ result: {}, received: 1 }))
          } as unknown as ProtocolClient.Session
          const childSession = {
            ...session,
            key: "child",
            send: (command: Protocol.Command<string, unknown, unknown>) =>
              Effect.suspend(() => {
                if (command.method === "Fetch.disable" || command.method === "Fetch.enable") {
                  order.push(command.method)
                  if (deferFetch) {
                    const reply = Deferred.makeUnsafe<unknown, Protocol.ProtocolError>()
                    inFlight.push(reply)
                    return Deferred.await(reply)
                  }
                }
                return Effect.succeed({})
              }),
            start: (command: Protocol.Command<string, unknown, unknown>) =>
              Effect.sync(() => {
                if (command.method === "Fetch.disable" || command.method === "Fetch.enable") {
                  order.push(command.method)
                }
                return Effect.succeed({ result: {}, received: 1 })
              })
          } as unknown as ProtocolClient.Session
          const fixture = yield* withPage(mainSession)
          const state: State.State = {
            ...fixture.state,
            control: {
              ...control,
              failPending: (targetSession, why) => {
                if (targetSession !== childSession) return
                order.push(`failPending:${why}`)
                const error = new Protocol.ProtocolError({ reason: new Protocol.SessionEnded({ why }) })
                for (const reply of inFlight.splice(0)) Deferred.doneUnsafe(reply, Exit.fail(error))
              }
            }
          }
          const { page, target: parent } = fixture
          Object.assign(parent, { page })
          state.targets.set(mainSession, parent)
          state.targetsById.set("T1", parent)
          const frame = Tree.addFrame(state, "child", state.frames.get("T1")!, parent)
          const child: State.TargetEntry = {
            ...parent,
            kind: "iframe",
            targetId: "child",
            session: childSession,
            frame,
            page,
            configured: true,
            rendererChecked: Deferred.makeUnsafe()
          }
          Deferred.doneUnsafe(child.rendererChecked!, Effect.void)
          frame.owner = child
          state.targets.set(childSession, child)
          state.targetsById.set("child", child)

          state.carried.set("child-req", { target: child, change: { set: { "x-carried": "1" }, removed: [] } })
          yield* Declare.carryIntercepts(state, child)

          order.length = 0
          deferFetch = true
          const handlers = Targets.register(Kit.handlers<State.Event>())
          handlers.apply("Inspector.targetCrashed", {}, { state, target: child, received: 1 })
          yield* state.buffer.flush
          yield* drain
          for (const reply of inFlight.splice(0)) Deferred.doneUnsafe(reply, Exit.succeed({}))
          yield* drain

          assert.deepStrictEqual(order, ["failPending:crashed", "Fetch.disable"])
          assert.notStrictEqual(child.intercepts, "pending")
        }).pipe(Effect.scoped)
      )
  )

  it.effect(
    "clears credential holds, unroutedAuthPauses, and open auth obligations and narrows Fetch.enable after failPending when an iframe crashes",
    () =>
      withProtocolScheduler((drain) =>
        Effect.gen(function*() {
          const order: Array<string> = []
          const childFetchCalls: Array<{ readonly method: string; readonly params: unknown }> = []
          const inFlight: Array<Deferred.Deferred<unknown, Protocol.ProtocolError>> = []
          let deferFetch = false
          const mainSession = {
            ...session,
            key: "main",
            start: () => Effect.succeed(Effect.succeed({ result: {}, received: 1 }))
          } as unknown as ProtocolClient.Session
          const childSession = {
            ...session,
            key: "child",
            send: (command: Protocol.Command<string, unknown, unknown>) =>
              Effect.suspend(() => {
                if (command.method === "Fetch.disable" || command.method === "Fetch.enable") {
                  order.push(command.method)
                  childFetchCalls.push({ method: command.method, params: command.params })
                  if (deferFetch) {
                    const reply = Deferred.makeUnsafe<unknown, Protocol.ProtocolError>()
                    inFlight.push(reply)
                    return Deferred.await(reply)
                  }
                }
                return Effect.succeed({})
              }),
            start: (command: Protocol.Command<string, unknown, unknown>) =>
              Effect.sync(() => {
                if (command.method === "Fetch.disable" || command.method === "Fetch.enable") {
                  order.push(command.method)
                  childFetchCalls.push({ method: command.method, params: command.params })
                }
                return Effect.succeed({ result: {}, received: 1 })
              })
          } as unknown as ProtocolClient.Session
          const fixture = yield* withPage(mainSession)
          const state: State.State = {
            ...fixture.state,
            control: {
              ...control,
              failPending: (targetSession, why) => {
                if (targetSession !== childSession) return
                order.push(`failPending:${why}`)
                const error = new Protocol.ProtocolError({ reason: new Protocol.SessionEnded({ why }) })
                for (const reply of inFlight.splice(0)) Deferred.doneUnsafe(reply, Exit.fail(error))
              }
            }
          }
          const { facts, page, target: parent } = fixture
          Object.assign(parent, { page })
          state.targets.set(mainSession, parent)
          state.targetsById.set("T1", parent)
          const frame = Tree.addFrame(state, "child", state.frames.get("T1")!, parent)
          const child: State.TargetEntry = {
            ...parent,
            kind: "iframe",
            targetId: "child",
            session: childSession,
            frame,
            page,
            intercepts: "",
            interceptWrites: undefined,
            unroutedAuthPauses: undefined,
            configured: true,
            rendererChecked: Deferred.makeUnsafe()
          }
          child.event = State.dispatchContext(state, child)
          Deferred.doneUnsafe(child.rendererChecked!, Effect.void)
          frame.owner = child
          state.targets.set(childSession, child)
          state.targetsById.set("child", child)

          const url = `${origin}/iframe-auth-crash`
          yield* Declare.declare(state, { _tag: "Page", page: page.id }, {
            _tag: "Intercept",
            patterns: [url],
            phases: ["auth"]
          })
          assert.isFalse(child.catchesAllRequests ?? false)

          const handlers = Targets.register(Obligations.register(Network.register(Kit.handlers<State.Event>())))
          const childEvent = { state, target: child, received: 0 }
          const first = { ...sent(url), requestId: "R1", frameId: "child" }
          handlers.apply("Network.requestWillBeSent", first, childEvent)
          handlers.apply("Fetch.requestPaused", {
            requestId: "F1",
            networkId: "R1",
            frameId: "child",
            resourceType: "Fetch",
            request: first.request
          }, childEvent)
          handlers.apply("Fetch.authRequired", {
            requestId: "F1",
            frameId: "child",
            resourceType: "Fetch",
            request: first.request,
            authChallenge: { source: "Server", origin, scheme: "basic", realm: "iframe" }
          }, childEvent)
          const firstObligation = [...state.obligations.values()][0]!
          yield* Obligations.resolve(state, firstObligation.id, {
            _tag: "ProvideCredentials",
            username: "user",
            password: "secret",
            once: true
          })
          yield* state.buffer.flush
          yield* drain

          const scope = State.credentialsScope(child)
          assert.strictEqual(state.credentialsAttempted.get(scope)?.get("R1"), child)
          assert.isTrue(child.catchesAllRequests)

          const unrouted = { ...sent(`${origin}/unrouted`), requestId: "R2", frameId: "child" }
          handlers.apply("Network.requestWillBeSent", unrouted, childEvent)
          handlers.apply("Fetch.requestPaused", {
            requestId: "F2",
            networkId: "R2",
            frameId: "child",
            resourceType: "Fetch",
            request: unrouted.request
          }, childEvent)
          assert.isTrue(child.unroutedAuthPauses?.has("F2"))

          const second = { ...sent(url), requestId: "R3", frameId: "child" }
          handlers.apply("Network.requestWillBeSent", second, childEvent)
          handlers.apply("Fetch.requestPaused", {
            requestId: "F3",
            networkId: "R3",
            frameId: "child",
            resourceType: "Fetch",
            request: second.request
          }, childEvent)
          handlers.apply("Fetch.authRequired", {
            requestId: "F3",
            frameId: "child",
            resourceType: "Fetch",
            request: second.request,
            authChallenge: { source: "Server", origin, scheme: "basic", realm: "iframe" }
          }, childEvent)
          yield* state.buffer.flush
          yield* drain
          const openObligation = [...state.obligations.values()][0]!

          order.length = 0
          childFetchCalls.length = 0
          deferFetch = true
          handlers.apply("Inspector.targetCrashed", {}, { state, target: child, received: 1 })
          yield* state.buffer.flush
          yield* drain
          assert.isTrue(child.catchesAllRequests)
          deferFetch = false
          for (const reply of inFlight.splice(0)) Deferred.doneUnsafe(reply, Exit.succeed({}))
          yield* drain

          assert.isFalse(child.ended)
          assert.isFalse(state.obligations.has(openObligation.id))
          const endedFacts = facts.filter((fact) =>
            fact._tag === "ObligationEnded" && fact.obligation === openObligation.id
          )
          assert.strictEqual(endedFacts.length, 1)
          assert.strictEqual(
            endedFacts[0]!._tag === "ObligationEnded" ? endedFacts[0]!.reason : undefined,
            "targetGone"
          )
          assert.strictEqual(
            endedFacts[0]!._tag === "ObligationEnded" ? endedFacts[0]!.evidence : undefined,
            "cdp: the iframe's renderer crashed"
          )
          assert.strictEqual(child.unroutedAuthPauses?.size ?? 0, 0)
          assert.strictEqual(state.credentialsAttempted.get(scope)?.size ?? 0, 0)
          assert.deepStrictEqual(order, ["failPending:crashed", "Fetch.enable"])
          assert.deepStrictEqual(childFetchCalls, [{
            method: "Fetch.enable",
            params: {
              patterns: [{ urlPattern: url, requestStage: "Request" }],
              handleAuthRequests: true
            }
          }])
          assert.isFalse(child.catchesAllRequests)
          assert.notStrictEqual(child.intercepts, "pending")
        }).pipe(Effect.scoped)
      )
  )

  it.effect(
    "releases the mouse normally after an intercepted drag source crashes during DOM.describeNode",
    () =>
      withProtocolScheduler((drain) =>
        Effect.gen(function*() {
          const describing = yield* Deferred.make<void>()
          const describeReply = yield* Deferred.make<unknown, Protocol.ProtocolError>()
          const released: Array<string> = []
          const parentInput: Array<string> = []
          const mainSession = {
            ...session,
            key: "main",
            send: (command: Protocol.Command<string, { readonly type?: string }, unknown>) =>
              Effect.sync(() => {
                if (command.params.type !== undefined) parentInput.push(command.params.type)
                return {}
              })
          } as unknown as ProtocolClient.Session
          const childSession = {
            ...session,
            key: "child",
            send: (command: Protocol.Command<string, unknown, unknown>) =>
              Effect.suspend(() => {
                if (command.method === "Runtime.callFunctionOn") {
                  return Effect.succeed({ result: { type: "undefined" } })
                }
                if (command.method === "Runtime.evaluate") {
                  return Effect.succeed({ result: { type: "object", objectId: "drag-source-1" } })
                }
                if (command.method === "DOM.describeNode") {
                  Deferred.doneUnsafe(describing, Exit.void)
                  return Deferred.await(describeReply)
                }
                if (command.method === "Runtime.releaseObject") {
                  released.push((command.params as { readonly objectId: string }).objectId)
                  return Effect.succeed({})
                }
                return Effect.succeed({})
              })
          } as unknown as ProtocolClient.Session
          const fixture = yield* withPage(mainSession)
          const state: State.State = {
            ...fixture.state,
            control: {
              ...control,
              failPending: (targetSession, why) => {
                if (targetSession !== childSession) return
                Deferred.doneUnsafe(
                  describeReply,
                  Exit.fail(new Protocol.ProtocolError({ reason: new Protocol.SessionEnded({ why }) }))
                )
              }
            }
          }
          const { page, target: parent } = fixture
          Object.assign(parent, { page })
          state.targets.set(mainSession, parent)
          state.targetsById.set("T1", parent)
          const frame = Tree.addFrame(state, "child", state.frames.get("T1")!, parent)
          const child: State.TargetEntry = {
            ...parent,
            kind: "iframe",
            targetId: "child",
            session: childSession,
            frame,
            page,
            configured: true
          }
          frame.owner = child
          state.targets.set(childSession, child)
          state.targetsById.set("child", child)
          const document = Tree.commit(
            state,
            frame,
            { loaderId: "child-doc", url: "https://child.test/", origin: "https://child.test" },
            () => ({ _tag: "InitialBlank" }),
            undefined,
            "test"
          )
          const realm = Tree.addRealm(state, {
            uniqueId: "child-utility",
            contextId: 2,
            target: child,
            frame,
            world: CdpInput.utilityWorld,
            origin: "https://child.test"
          })
          document.realms.add(realm)
          yield* state.buffer.flush

          const modifiers = { alt: false, control: false, meta: false, shift: false }
          const moving = yield* CdpInput.dispatchInput(
            state,
            page.id,
            [{
              _tag: "Mouse",
              type: "move",
              x: 10,
              y: 10,
              button: "left",
              buttons: 1,
              clickCount: 0,
              modifiers
            }],
            {
              frame: frame.id,
              matrix: Matrix.translation(0, 0),
              path: [{ frame: frame.id, matrix: Matrix.translation(0, 0) }]
            },
            [frame.id]
          ).pipe(Effect.forkChild)
          yield* drain
          yield* Deferred.await(describing)

          const handlers = CdpInput.register(Targets.register(Kit.handlers<State.Event>()))
          handlers.apply("Input.dragIntercepted", { data: { items: [], dragOperationsMask: 1 } }, {
            state,
            target: parent,
            received: 1
          })
          handlers.apply("Inspector.targetCrashed", {}, { state, target: child, received: 2 })
          yield* state.buffer.flush
          yield* drain
          yield* Fiber.join(moving)
          yield* drain

          assert.deepStrictEqual(released, [])
          yield* CdpInput.dispatchInput(state, page.id, [{
            _tag: "Mouse",
            type: "up",
            x: 10,
            y: 10,
            button: "left",
            buttons: 0,
            clickCount: 1,
            modifiers
          }], { frame: page.id, matrix: Matrix.translation(0, 0), path: [] })
          assert.deepStrictEqual(parentInput, ["mouseReleased"])
        }).pipe(Effect.scoped)
      )
  )

  it.effect(
    "preserves a live parent drag when an unrelated iframe crashes during dragStarted",
    () =>
      withProtocolScheduler((drain) =>
        Effect.gen(function*() {
          const childEvaluating = yield* Deferred.make<void>()
          const childEvalReply = yield* Deferred.make<unknown, Protocol.ProtocolError>()
          const parentInput: Array<string> = []
          const mainSession = {
            ...session,
            key: "main",
            send: (command: Protocol.Command<string, { readonly type?: string }, unknown>) =>
              Effect.sync(() => {
                if (command.method === "Runtime.callFunctionOn") {
                  return { result: { type: "undefined" } }
                }
                if (command.method === "Runtime.evaluate") {
                  return { result: { type: "object", objectId: "parent-drag-1" } }
                }
                if (command.method === "DOM.describeNode") {
                  return { node: { shadowRoots: [] } }
                }
                if (command.params.type !== undefined) parentInput.push(command.params.type)
                return {}
              })
          } as unknown as ProtocolClient.Session
          const childSession = {
            ...session,
            key: "child",
            send: (command: Protocol.Command<string, unknown, unknown>) =>
              Effect.suspend(() => {
                if (command.method === "Runtime.callFunctionOn") {
                  return Effect.succeed({ result: { type: "undefined" } })
                }
                if (command.method === "Runtime.evaluate") {
                  Deferred.doneUnsafe(childEvaluating, Exit.void)
                  return Deferred.await(childEvalReply)
                }
                return Effect.succeed({})
              })
          } as unknown as ProtocolClient.Session
          const fixture = yield* withPage(mainSession)
          const state: State.State = {
            ...fixture.state,
            control: {
              ...control,
              failPending: (targetSession, why) => {
                if (targetSession !== childSession) return
                Deferred.doneUnsafe(
                  childEvalReply,
                  Exit.fail(new Protocol.ProtocolError({ reason: new Protocol.SessionEnded({ why }) }))
                )
              }
            }
          }
          const { page, target: parent } = fixture
          Object.assign(parent, { page })
          state.targets.set(mainSession, parent)
          state.targetsById.set("T1", parent)
          const mainFrame = state.frames.get("T1")!
          const mainDoc = Tree.commit(
            state,
            mainFrame,
            { loaderId: "main-doc", url: "https://example.test/", origin: "https://example.test" },
            () => ({ _tag: "InitialBlank" }),
            undefined,
            "test"
          )
          const mainRealm = Tree.addRealm(state, {
            uniqueId: "main-utility",
            contextId: 10,
            target: parent,
            frame: mainFrame,
            world: CdpInput.utilityWorld,
            origin: "https://example.test"
          })
          mainDoc.realms.add(mainRealm)
          const frame = Tree.addFrame(state, "child", mainFrame, parent)
          const child: State.TargetEntry = {
            ...parent,
            kind: "iframe",
            targetId: "child",
            session: childSession,
            frame,
            page,
            configured: true
          }
          frame.owner = child
          state.targets.set(childSession, child)
          state.targetsById.set("child", child)
          const childDoc = Tree.commit(
            state,
            frame,
            { loaderId: "child-doc", url: "https://child.test/", origin: "https://child.test" },
            () => ({ _tag: "InitialBlank" }),
            undefined,
            "test"
          )
          const childRealm = Tree.addRealm(state, {
            uniqueId: "child-utility",
            contextId: 2,
            target: child,
            frame,
            world: CdpInput.utilityWorld,
            origin: "https://child.test"
          })
          childDoc.realms.add(childRealm)
          state.pressedIn.set(page.id, [mainFrame])
          state.pressedOn.set(page.id, { target: parent, x: 0, y: 0 })
          yield* state.buffer.flush

          const modifiers = { alt: false, control: false, meta: false, shift: false }
          const moving = yield* CdpInput.dispatchInput(
            state,
            page.id,
            [{
              _tag: "Mouse",
              type: "move",
              x: 10,
              y: 10,
              button: "left",
              buttons: 1,
              clickCount: 0,
              modifiers
            }],
            {
              frame: frame.id,
              matrix: Matrix.translation(0, 0),
              path: [{ frame: frame.id, matrix: Matrix.translation(0, 0) }]
            },
            [frame.id]
          ).pipe(Effect.forkChild)
          yield* drain
          yield* Deferred.await(childEvaluating)

          const handlers = CdpInput.register(Targets.register(Kit.handlers<State.Event>()))
          handlers.apply("Input.dragIntercepted", { data: { items: [], dragOperationsMask: 1 } }, {
            state,
            target: parent,
            received: 1
          })
          handlers.apply("Inspector.targetCrashed", {}, { state, target: child, received: 2 })
          yield* state.buffer.flush
          yield* drain
          yield* Fiber.join(moving)
          yield* drain

          assert.strictEqual(state.drags.get(page.id)?.source, parent)
          parentInput.length = 0
          yield* CdpInput.dispatchInput(state, page.id, [{
            _tag: "Mouse",
            type: "up",
            x: 10,
            y: 10,
            button: "left",
            buttons: 0,
            clickCount: 1,
            modifiers
          }], { frame: page.id, matrix: Matrix.translation(0, 0), path: [] })
          assert.deepStrictEqual(parentInput, ["dragEnter", "drop"])
        }).pipe(Effect.scoped)
      )
  )

  const lateAnnouncement = (moveAgain: boolean) => () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const describing = yield* Deferred.make<void>()
        const describeReply = yield* Deferred.make<unknown, Protocol.ProtocolError>()
        const parentInput: Array<string> = []
        const mainSession = {
          ...session,
          key: "main",
          send: (command: Protocol.Command<string, { readonly type?: string }, unknown>) =>
            Effect.sync(() => {
              if (command.method === "Runtime.callFunctionOn") return { result: { type: "undefined" } }
              if (command.method === "Runtime.evaluate") return { result: { type: "object", subtype: "null" } }
              if (command.params.type !== undefined) parentInput.push(command.params.type)
              return {}
            })
        } as unknown as ProtocolClient.Session
        const childSession = {
          ...session,
          key: "child",
          send: (command: Protocol.Command<string, unknown, unknown>) =>
            Effect.suspend(() => {
              if (command.method === "Runtime.callFunctionOn") {
                return Effect.succeed({ result: { type: "undefined" } })
              }
              if (command.method === "Runtime.evaluate") {
                return Effect.succeed({ result: { type: "object", objectId: "drag-source-late" } })
              }
              if (command.method === "DOM.describeNode") {
                Deferred.doneUnsafe(describing, Exit.void)
                return Deferred.await(describeReply)
              }
              return Effect.succeed({})
            })
        } as unknown as ProtocolClient.Session
        const fixture = yield* withPage(mainSession)
        const state: State.State = {
          ...fixture.state,
          control: {
            ...control,
            failPending: (targetSession, why) => {
              if (targetSession !== childSession) return
              Deferred.doneUnsafe(
                describeReply,
                Exit.fail(new Protocol.ProtocolError({ reason: new Protocol.SessionEnded({ why }) }))
              )
            }
          }
        }
        const { page, target: parent } = fixture
        Object.assign(parent, { page })
        state.targets.set(mainSession, parent)
        state.targetsById.set("T1", parent)
        const mainFrame = state.frames.get("T1")!
        const mainDocument = Tree.commit(
          state,
          mainFrame,
          { loaderId: "main-doc", url: "https://example.test/", origin: "https://example.test" },
          () => ({ _tag: "InitialBlank" }),
          undefined,
          "test"
        )
        mainDocument.realms.add(Tree.addRealm(state, {
          uniqueId: "main-utility",
          contextId: 10,
          target: parent,
          frame: mainFrame,
          world: CdpInput.utilityWorld,
          origin: "https://example.test"
        }))
        const frame = Tree.addFrame(state, "child", mainFrame, parent)
        const child: State.TargetEntry = {
          ...parent,
          kind: "iframe",
          targetId: "child",
          session: childSession,
          frame,
          page,
          configured: true
        }
        frame.owner = child
        state.targets.set(childSession, child)
        state.targetsById.set("child", child)
        const document = Tree.commit(
          state,
          frame,
          { loaderId: "child-doc", url: "https://child.test/", origin: "https://child.test" },
          () => ({ _tag: "InitialBlank" }),
          undefined,
          "test"
        )
        const realm = Tree.addRealm(state, {
          uniqueId: "child-utility",
          contextId: 2,
          target: child,
          frame,
          world: CdpInput.utilityWorld,
          origin: "https://child.test"
        })
        document.realms.add(realm)
        yield* state.buffer.flush

        const modifiers = { alt: false, control: false, meta: false, shift: false }
        const moving = yield* CdpInput.dispatchInput(
          state,
          page.id,
          [{
            _tag: "Mouse",
            type: "move",
            x: 10,
            y: 10,
            button: "left",
            buttons: 1,
            clickCount: 0,
            modifiers
          }],
          {
            frame: frame.id,
            matrix: Matrix.translation(0, 0),
            path: [{ frame: frame.id, matrix: Matrix.translation(0, 0) }]
          },
          [frame.id]
        ).pipe(Effect.forkChild)
        yield* drain
        yield* Deferred.await(describing)

        const handlers = CdpInput.register(Targets.register(Kit.handlers<State.Event>()))
        handlers.apply("Inspector.targetCrashed", {}, { state, target: child, received: 1 })
        yield* state.buffer.flush
        yield* drain
        yield* Fiber.join(moving)
        yield* drain

        if (moveAgain) {
          yield* CdpInput.dispatchInput(state, page.id, [{
            _tag: "Mouse",
            type: "move",
            x: 20,
            y: 20,
            button: "left",
            buttons: 1,
            clickCount: 0,
            modifiers
          }], { frame: page.id, matrix: Matrix.translation(0, 0), path: [] })
          assert.deepStrictEqual(parentInput, ["mouseMoved"])
          parentInput.length = 0
        }

        // Late dragIntercepted arrives after the crash while the mouse button is still held
        handlers.apply("Input.dragIntercepted", { data: { items: [], dragOperationsMask: 1 } }, {
          state,
          target: parent,
          received: 2
        })
        yield* state.buffer.flush
        const announced = state.drags.get(page.id)
        const pending = state.pendingDrag.get(page.id)

        yield* CdpInput.dispatchInput(state, page.id, [{
          _tag: "Mouse",
          type: "up",
          x: 10,
          y: 10,
          button: "left",
          buttons: 0,
          clickCount: 1,
          modifiers
        }], { frame: page.id, matrix: Matrix.translation(0, 0), path: [] })
        assert.deepStrictEqual(parentInput, ["mouseReleased"])
        assert.isUndefined(announced)
        assert.isUndefined(pending)
      }).pipe(Effect.scoped)
    )

  it.effect(
    "drops a late Input.dragIntercepted arriving after the source iframe crashes during DOM.describeNode",
    lateAnnouncement(false)
  )

  it.effect(
    "releases normally when a held move on the parent precedes the crashed iframe's late drag announcement",
    lateAnnouncement(true)
  )

  it.effect(
    "drops a late dead Input.dragIntercepted arriving during an intervening held move on the parent",
    () =>
      withProtocolScheduler((drain) =>
        Effect.gen(function*() {
          const describing = yield* Deferred.make<void>()
          const describeReply = yield* Deferred.make<unknown, Protocol.ProtocolError>()
          const parentMoving = yield* Deferred.make<void>()
          const parentMoveReply = yield* Deferred.make<unknown, Protocol.ProtocolError>()
          const parentInput: Array<string> = []
          const mainSession = {
            ...session,
            key: "main",
            send: (command: Protocol.Command<string, { readonly type?: string }, unknown>) =>
              Effect.suspend(() => {
                if (command.method === "Runtime.callFunctionOn") {
                  return Effect.succeed({ result: { type: "undefined" } })
                }
                if (command.method === "Runtime.evaluate") {
                  return Effect.succeed({ result: { type: "object", subtype: "null" } })
                }
                if (command.params.type !== undefined) parentInput.push(command.params.type)
                if (command.method === "Input.dispatchMouseEvent" && command.params.type === "mouseMoved") {
                  Deferred.doneUnsafe(parentMoving, Exit.void)
                  return Deferred.await(parentMoveReply)
                }
                return Effect.succeed({})
              })
          } as unknown as ProtocolClient.Session
          const childSession = {
            ...session,
            key: "child",
            send: (command: Protocol.Command<string, unknown, unknown>) =>
              Effect.suspend(() => {
                if (command.method === "Runtime.callFunctionOn") {
                  return Effect.succeed({ result: { type: "undefined" } })
                }
                if (command.method === "Runtime.evaluate") {
                  return Effect.succeed({ result: { type: "object", objectId: "drag-source-during" } })
                }
                if (command.method === "DOM.describeNode") {
                  Deferred.doneUnsafe(describing, Exit.void)
                  return Deferred.await(describeReply)
                }
                return Effect.succeed({})
              })
          } as unknown as ProtocolClient.Session
          const fixture = yield* withPage(mainSession)
          const state: State.State = {
            ...fixture.state,
            control: {
              ...control,
              failPending: (targetSession, why) => {
                if (targetSession !== childSession) return
                Deferred.doneUnsafe(
                  describeReply,
                  Exit.fail(new Protocol.ProtocolError({ reason: new Protocol.SessionEnded({ why }) }))
                )
              }
            }
          }
          const { page, target: parent } = fixture
          Object.assign(parent, { page })
          state.targets.set(mainSession, parent)
          state.targetsById.set("T1", parent)
          const mainFrame = state.frames.get("T1")!
          const mainDocument = Tree.commit(
            state,
            mainFrame,
            { loaderId: "main-doc", url: "https://example.test/", origin: "https://example.test" },
            () => ({ _tag: "InitialBlank" }),
            undefined,
            "test"
          )
          mainDocument.realms.add(Tree.addRealm(state, {
            uniqueId: "main-utility",
            contextId: 10,
            target: parent,
            frame: mainFrame,
            world: CdpInput.utilityWorld,
            origin: "https://example.test"
          }))
          const frame = Tree.addFrame(state, "child", mainFrame, parent)
          const child: State.TargetEntry = {
            ...parent,
            kind: "iframe",
            targetId: "child",
            session: childSession,
            frame,
            page,
            configured: true
          }
          frame.owner = child
          state.targets.set(childSession, child)
          state.targetsById.set("child", child)
          const document = Tree.commit(
            state,
            frame,
            { loaderId: "child-doc", url: "https://child.test/", origin: "https://child.test" },
            () => ({ _tag: "InitialBlank" }),
            undefined,
            "test"
          )
          document.realms.add(Tree.addRealm(state, {
            uniqueId: "child-utility",
            contextId: 2,
            target: child,
            frame,
            world: CdpInput.utilityWorld,
            origin: "https://child.test"
          }))
          yield* state.buffer.flush

          const modifiers = { alt: false, control: false, meta: false, shift: false }
          const move1 = yield* CdpInput.dispatchInput(
            state,
            page.id,
            [{
              _tag: "Mouse",
              type: "move",
              x: 10,
              y: 10,
              button: "left",
              buttons: 1,
              clickCount: 0,
              modifiers
            }],
            {
              frame: frame.id,
              matrix: Matrix.translation(0, 0),
              path: [{ frame: frame.id, matrix: Matrix.translation(0, 0) }]
            },
            [frame.id]
          ).pipe(Effect.forkChild)
          yield* drain
          yield* Deferred.await(describing)

          const handlers = CdpInput.register(Targets.register(Kit.handlers<State.Event>()))
          handlers.apply("Inspector.targetCrashed", {}, { state, target: child, received: 1 })
          yield* state.buffer.flush
          yield* drain
          yield* Fiber.join(move1)
          yield* drain

          const move2 = yield* CdpInput.dispatchInput(
            state,
            page.id,
            [{
              _tag: "Mouse",
              type: "move",
              x: 20,
              y: 20,
              button: "left",
              buttons: 1,
              clickCount: 0,
              modifiers
            }],
            { frame: page.id, matrix: Matrix.translation(0, 0), path: [] }
          ).pipe(Effect.forkChild)
          yield* drain
          yield* Deferred.await(parentMoving)

          // Late dragIntercepted from the crashed iframe arrives while the intervening parent move is in flight
          handlers.apply("Input.dragIntercepted", { data: { items: [], dragOperationsMask: 1 } }, {
            state,
            target: parent,
            received: 2
          })
          yield* state.buffer.flush
          assert.isUndefined(state.drags.get(page.id))
          assert.strictEqual(state.pendingDrag.get(page.id)?.holding?.length, 1)

          Deferred.doneUnsafe(parentMoveReply, Exit.succeed({}))
          yield* drain
          yield* Fiber.join(move2)
          yield* drain
          assert.isUndefined(state.drags.get(page.id))
          assert.isUndefined(state.pendingDrag.get(page.id))
          assert.deepStrictEqual(parentInput, ["mouseMoved"])
          parentInput.length = 0

          yield* CdpInput.dispatchInput(state, page.id, [{
            _tag: "Mouse",
            type: "up",
            x: 20,
            y: 20,
            button: "left",
            buttons: 0,
            clickCount: 1,
            modifiers
          }], { frame: page.id, matrix: Matrix.translation(0, 0), path: [] })
          assert.deepStrictEqual(parentInput, ["mouseReleased"])
        }).pipe(Effect.scoped)
      )
  )

  const liveDragAfterDeadPending = (timing: "during" | "after") => () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const describing = yield* Deferred.make<void>()
        const describeReply = yield* Deferred.make<unknown, Protocol.ProtocolError>()
        const parentMoving = yield* Deferred.make<void>()
        const parentMoveReply = yield* Deferred.make<unknown, Protocol.ProtocolError>()
        const parentDescribed = yield* Deferred.make<void>()
        const parentInput: Array<string> = []
        let parentStartsDrag = false
        const mainSession = {
          ...session,
          key: "main",
          send: (command: Protocol.Command<string, { readonly type?: string }, unknown>) =>
            Effect.suspend(() => {
              if (command.method === "Runtime.callFunctionOn") {
                return Effect.succeed({ result: { type: "undefined" } })
              }
              if (command.method === "Runtime.evaluate") {
                return Effect.succeed(
                  parentStartsDrag
                    ? { result: { type: "object", objectId: "parent-drag-source" } }
                    : { result: { type: "object", subtype: "null" } }
                )
              }
              if (command.method === "DOM.describeNode") {
                Deferred.doneUnsafe(parentDescribed, Exit.void)
                return Effect.succeed({ node: { shadowRoots: [] } })
              }
              if (command.params.type !== undefined) parentInput.push(command.params.type)
              if (
                timing === "during" &&
                parentStartsDrag &&
                command.method === "Input.dispatchMouseEvent" &&
                command.params.type === "mouseMoved"
              ) {
                Deferred.doneUnsafe(parentMoving, Exit.void)
                return Deferred.await(parentMoveReply)
              }
              return Effect.succeed({})
            })
        } as unknown as ProtocolClient.Session
        const childSession = {
          ...session,
          key: "child",
          send: (command: Protocol.Command<string, unknown, unknown>) =>
            Effect.suspend(() => {
              if (command.method === "Runtime.callFunctionOn") {
                return Effect.succeed({ result: { type: "undefined" } })
              }
              if (command.method === "Runtime.evaluate") {
                return Effect.succeed({ result: { type: "object", objectId: "child-drag-source" } })
              }
              if (command.method === "DOM.describeNode") {
                Deferred.doneUnsafe(describing, Exit.void)
                return Deferred.await(describeReply)
              }
              return Effect.succeed({})
            })
        } as unknown as ProtocolClient.Session
        const fixture = yield* withPage(mainSession)
        const state: State.State = {
          ...fixture.state,
          control: {
            ...control,
            failPending: (targetSession, why) => {
              if (targetSession !== childSession) return
              Deferred.doneUnsafe(
                describeReply,
                Exit.fail(new Protocol.ProtocolError({ reason: new Protocol.SessionEnded({ why }) }))
              )
            }
          }
        }
        const { page, target: parent } = fixture
        Object.assign(parent, { page })
        state.targets.set(mainSession, parent)
        state.targetsById.set("T1", parent)
        const mainFrame = state.frames.get("T1")!
        const mainDocument = Tree.commit(
          state,
          mainFrame,
          { loaderId: "main-doc", url: "https://example.test/", origin: "https://example.test" },
          () => ({ _tag: "InitialBlank" }),
          undefined,
          "test"
        )
        mainDocument.realms.add(Tree.addRealm(state, {
          uniqueId: "main-utility",
          contextId: 10,
          target: parent,
          frame: mainFrame,
          world: CdpInput.utilityWorld,
          origin: "https://example.test"
        }))
        const frame = Tree.addFrame(state, "child", mainFrame, parent)
        const child: State.TargetEntry = {
          ...parent,
          kind: "iframe",
          targetId: "child",
          session: childSession,
          frame,
          page,
          configured: true
        }
        frame.owner = child
        state.targets.set(childSession, child)
        state.targetsById.set("child", child)
        const document = Tree.commit(
          state,
          frame,
          { loaderId: "child-doc", url: "https://child.test/", origin: "https://child.test" },
          () => ({ _tag: "InitialBlank" }),
          undefined,
          "test"
        )
        document.realms.add(Tree.addRealm(state, {
          uniqueId: "child-utility",
          contextId: 2,
          target: child,
          frame,
          world: CdpInput.utilityWorld,
          origin: "https://child.test"
        }))
        yield* state.buffer.flush

        const modifiers = { alt: false, control: false, meta: false, shift: false }
        const move1 = yield* CdpInput.dispatchInput(
          state,
          page.id,
          [{
            _tag: "Mouse",
            type: "move",
            x: 10,
            y: 10,
            button: "left",
            buttons: 1,
            clickCount: 0,
            modifiers
          }],
          {
            frame: frame.id,
            matrix: Matrix.translation(0, 0),
            path: [{ frame: frame.id, matrix: Matrix.translation(0, 0) }]
          },
          [frame.id]
        ).pipe(Effect.forkChild)
        yield* drain
        yield* Deferred.await(describing)

        const handlers = CdpInput.register(Targets.register(Kit.handlers<State.Event>()))
        handlers.apply("Inspector.targetCrashed", {}, { state, target: child, received: 1 })
        yield* state.buffer.flush
        yield* drain
        yield* Fiber.join(move1)
        yield* drain
        assert.strictEqual(state.pendingDrag.get(page.id)?.dead, true)

        parentStartsDrag = true
        const move2 = yield* CdpInput.dispatchInput(
          state,
          page.id,
          [{
            _tag: "Mouse",
            type: "move",
            x: 20,
            y: 20,
            button: "left",
            buttons: 1,
            clickCount: 0,
            modifiers
          }],
          { frame: page.id, matrix: Matrix.translation(0, 0), path: [] },
          [page.id]
        ).pipe(Effect.forkChild)
        yield* drain
        if (timing === "during") {
          yield* Deferred.await(parentMoving)
          handlers.apply("Input.dragIntercepted", { data: { items: [], dragOperationsMask: 1 } }, {
            state,
            target: parent,
            received: 2
          })
          yield* state.buffer.flush
          assert.strictEqual(state.pendingDrag.get(page.id)?.holding?.length, 1)
          Deferred.doneUnsafe(parentMoveReply, Exit.succeed({}))
        } else {
          yield* Deferred.await(parentDescribed)
          yield* drain
          assert.isUndefined(state.pendingDrag.get(page.id))
          handlers.apply("Input.dragIntercepted", { data: { items: [], dragOperationsMask: 1 } }, {
            state,
            target: parent,
            received: 2
          })
          yield* state.buffer.flush
        }
        yield* drain
        yield* Fiber.join(move2)
        yield* drain

        assert.strictEqual(state.drags.get(page.id)?.source, parent)
        assert.isUndefined(state.pendingDrag.get(page.id))
        assert.deepStrictEqual(parentInput, ["mouseMoved", "dragEnter"])
        parentInput.length = 0

        yield* CdpInput.dispatchInput(state, page.id, [{
          _tag: "Mouse",
          type: "up",
          x: 20,
          y: 20,
          button: "left",
          buttons: 0,
          clickCount: 1,
          modifiers
        }], { frame: page.id, matrix: Matrix.translation(0, 0), path: [] })
        assert.deepStrictEqual(parentInput, ["drop"])
      }).pipe(Effect.scoped)
    )

  it.effect(
    "starts a live parent drag when Input.dragIntercepted arrives during the move after an earlier dead pendingDrag",
    liveDragAfterDeadPending("during")
  )

  it.effect(
    "starts a live parent drag when Input.dragIntercepted arrives during waitFor after an earlier dead pendingDrag",
    liveDragAfterDeadPending("after")
  )

  const closedShadowPendingAcrossMove = (
    outcome: "announcedDuring" | "announcedAfter" | "crashedBeforeAnnouncement"
  ) =>
  () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const parentMoving = yield* Deferred.make<void>()
        const parentMoveReply = yield* Deferred.make<unknown, Protocol.ProtocolError>()
        const parentInput: Array<string> = []
        let childDragStarted = true
        const mainSession = {
          ...session,
          key: "main",
          send: (command: Protocol.Command<string, { readonly type?: string }, unknown>) =>
            Effect.suspend(() => {
              if (command.method === "Runtime.callFunctionOn") {
                return Effect.succeed({ result: { type: "undefined" } })
              }
              if (command.method === "Runtime.evaluate") {
                return Effect.succeed({ result: { type: "object", subtype: "null" } })
              }
              if (command.params.type !== undefined) parentInput.push(command.params.type)
              if (
                outcome === "announcedDuring" &&
                command.method === "Input.dispatchMouseEvent" &&
                command.params.type === "mouseMoved"
              ) {
                Deferred.doneUnsafe(parentMoving, Exit.void)
                return Deferred.await(parentMoveReply)
              }
              return Effect.succeed({})
            })
        } as unknown as ProtocolClient.Session
        const childSession = {
          ...session,
          key: "child",
          send: (command: Protocol.Command<string, unknown, unknown>) =>
            Effect.suspend(() => {
              if (command.method === "Runtime.callFunctionOn") {
                return Effect.succeed({ result: { type: "undefined" } })
              }
              if (command.method === "Runtime.evaluate") {
                if (childDragStarted) {
                  childDragStarted = false
                  return Effect.succeed({ result: { type: "object", objectId: "closed-shadow-source" } })
                }
                return Effect.succeed({ result: { type: "object", subtype: "null" } })
              }
              if (command.method === "DOM.describeNode") {
                return Effect.succeed({ node: { shadowRoots: [{ shadowRootType: "closed" }] } })
              }
              return Effect.succeed({})
            })
        } as unknown as ProtocolClient.Session
        const fixture = yield* withPage(mainSession)
        const { page, state, target: parent } = fixture
        Object.assign(parent, { page })
        state.targets.set(mainSession, parent)
        state.targetsById.set("T1", parent)
        const mainFrame = state.frames.get("T1")!
        const mainDocument = Tree.commit(
          state,
          mainFrame,
          { loaderId: "main-doc", url: "https://example.test/", origin: "https://example.test" },
          () => ({ _tag: "InitialBlank" }),
          undefined,
          "test"
        )
        mainDocument.realms.add(Tree.addRealm(state, {
          uniqueId: "main-utility",
          contextId: 10,
          target: parent,
          frame: mainFrame,
          world: CdpInput.utilityWorld,
          origin: "https://example.test"
        }))
        const frame = Tree.addFrame(state, "child", mainFrame, parent)
        const child: State.TargetEntry = {
          ...parent,
          kind: "iframe",
          targetId: "child",
          session: childSession,
          frame,
          page,
          configured: true
        }
        frame.owner = child
        state.targets.set(childSession, child)
        state.targetsById.set("child", child)
        const document = Tree.commit(
          state,
          frame,
          { loaderId: "child-doc", url: "https://child.test/", origin: "https://child.test" },
          () => ({ _tag: "InitialBlank" }),
          undefined,
          "test"
        )
        document.realms.add(Tree.addRealm(state, {
          uniqueId: "child-utility",
          contextId: 2,
          target: child,
          frame,
          world: CdpInput.utilityWorld,
          origin: "https://child.test"
        }))
        yield* state.buffer.flush

        const modifiers = { alt: false, control: false, meta: false, shift: false }
        // Move #1 starts a closed-shadow drag in child without an announcement yet
        yield* CdpInput.dispatchInput(
          state,
          page.id,
          [{
            _tag: "Mouse",
            type: "move",
            x: 10,
            y: 10,
            button: "left",
            buttons: 1,
            clickCount: 0,
            modifiers
          }],
          {
            frame: frame.id,
            matrix: Matrix.translation(0, 0),
            path: [{ frame: frame.id, matrix: Matrix.translation(0, 0) }]
          },
          [frame.id]
        )
        assert.strictEqual(state.pendingDrag.get(page.id)?.source, child)
        assert.strictEqual(state.pendingDrag.get(page.id)?.dead, false)

        const handlers = CdpInput.register(Targets.register(Kit.handlers<State.Event>()))
        // Move #2 on the parent starts no drag
        const move2 = yield* CdpInput.dispatchInput(
          state,
          page.id,
          [{
            _tag: "Mouse",
            type: "move",
            x: 20,
            y: 20,
            button: "left",
            buttons: 1,
            clickCount: 0,
            modifiers
          }],
          { frame: page.id, matrix: Matrix.translation(0, 0), path: [] },
          [page.id]
        ).pipe(Effect.forkChild)
        yield* drain

        if (outcome === "announcedDuring") {
          yield* Deferred.await(parentMoving)
          handlers.apply("Input.dragIntercepted", { data: { items: [], dragOperationsMask: 1 } }, {
            state,
            target: parent,
            received: 1
          })
          yield* state.buffer.flush
          assert.isUndefined(state.drags.get(page.id))
          assert.strictEqual(state.pendingDrag.get(page.id)?.holding?.length, 1)
          Deferred.doneUnsafe(parentMoveReply, Exit.succeed({}))
          yield* drain
          yield* Fiber.join(move2)
          yield* drain
          assert.strictEqual(state.drags.get(page.id)?.source, child)
          assert.isUndefined(state.pendingDrag.get(page.id))
        } else {
          yield* Fiber.join(move2)
          yield* drain
          assert.strictEqual(state.pendingDrag.get(page.id)?.source, child)
          assert.strictEqual(state.pendingDrag.get(page.id)?.dead, false)
          assert.isUndefined(state.pendingDrag.get(page.id)?.holding)
          if (outcome === "crashedBeforeAnnouncement") {
            handlers.apply("Inspector.targetCrashed", {}, { state, target: child, received: 1 })
            yield* state.buffer.flush
            assert.strictEqual(state.pendingDrag.get(page.id)?.dead, true)
          }
          handlers.apply("Input.dragIntercepted", { data: { items: [], dragOperationsMask: 2 } }, {
            state,
            target: parent,
            received: 2
          })
          yield* state.buffer.flush
          assert.isUndefined(state.pendingDrag.get(page.id))
          if (outcome === "announcedAfter") {
            assert.strictEqual(state.drags.get(page.id)?.source, child)
          } else {
            assert.isUndefined(state.drags.get(page.id))
          }
        }

        assert.deepStrictEqual(parentInput, ["mouseMoved"])
        parentInput.length = 0

        yield* CdpInput.dispatchInput(state, page.id, [{
          _tag: "Mouse",
          type: "up",
          x: 20,
          y: 20,
          button: "left",
          buttons: 0,
          clickCount: 1,
          modifiers
        }], { frame: page.id, matrix: Matrix.translation(0, 0), path: [] })
        assert.deepStrictEqual(
          parentInput,
          outcome === "crashedBeforeAnnouncement" ? ["mouseReleased"] : ["dragEnter", "drop"]
        )
      }).pipe(Effect.scoped)
    )

  it.effect(
    "attaches a live closed-shadow pendingDrag announced during an intervening held move on the parent",
    closedShadowPendingAcrossMove("announcedDuring")
  )

  it.effect(
    "attaches a live closed-shadow pendingDrag announced after an intervening held move on the parent",
    closedShadowPendingAcrossMove("announcedAfter")
  )

  it.effect(
    "drops a closed-shadow pendingDrag when the source iframe crashes after an intervening held move",
    closedShadowPendingAcrossMove("crashedBeforeAnnouncement")
  )

  const closedShadowPendingAcrossUnrelatedCrash = (
    outcome: "announcedDuring" | "announcedAfter" | "bothCrashed"
  ) =>
  () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const childAMoving = yield* Deferred.make<void>()
        const childAMoveReply = yield* Deferred.make<unknown, Protocol.ProtocolError>()
        const parentInput: Array<string> = []
        let childADragStarted = true
        let childAEvalCount = 0
        const mainSession = {
          ...session,
          key: "main",
          send: (command: Protocol.Command<string, { readonly type?: string }, unknown>) =>
            Effect.sync(() => {
              if (command.method === "Runtime.callFunctionOn") {
                return { result: { type: "undefined" } }
              }
              if (command.method === "Runtime.evaluate") {
                return { result: { type: "object", subtype: "null" } }
              }
              if (command.params.type !== undefined) parentInput.push(command.params.type)
              return {}
            })
        } as unknown as ProtocolClient.Session
        const childASession = {
          ...session,
          key: "childA",
          send: (
            command: Protocol.Command<string, { readonly type?: string; readonly returnByValue?: boolean }, unknown>
          ) =>
            Effect.suspend(() => {
              if (command.method === "Runtime.callFunctionOn") {
                return Effect.succeed({ result: { type: "undefined" } })
              }
              if (command.method === "Runtime.evaluate") {
                if (command.params.returnByValue) return Effect.succeed({ result: { type: "undefined" } })
                childAEvalCount += 1
                if (childADragStarted) {
                  childADragStarted = false
                  return Effect.succeed({ result: { type: "object", objectId: "closed-shadow-source-a" } })
                }
                if (outcome === "bothCrashed" && childAEvalCount === 2) {
                  return Effect.fail(
                    new Protocol.ProtocolError({
                      reason: new Protocol.SessionEnded({ why: "crashed" })
                    })
                  )
                }
                return Effect.succeed({ result: { type: "object", subtype: "null" } })
              }
              if (command.method === "DOM.describeNode") {
                return Effect.succeed({ node: { shadowRoots: [{ shadowRootType: "closed" }] } })
              }
              if (
                outcome === "announcedDuring" &&
                command.method === "Input.dispatchMouseEvent" &&
                command.params.type === "mouseMoved" &&
                !childADragStarted
              ) {
                Deferred.doneUnsafe(childAMoving, Exit.void)
                return Deferred.await(childAMoveReply)
              }
              return Effect.succeed({})
            })
        } as unknown as ProtocolClient.Session
        const childBSession = {
          ...session,
          key: "childB",
          send: (command: Protocol.Command<string, unknown, unknown>) =>
            Effect.suspend(() => {
              if (command.method === "Runtime.callFunctionOn") {
                return Effect.succeed({ result: { type: "undefined" } })
              }
              if (command.method === "Runtime.evaluate") {
                return Effect.fail(
                  new Protocol.ProtocolError({
                    reason: new Protocol.SessionEnded({ why: "crashed" })
                  })
                )
              }
              return Effect.succeed({})
            })
        } as unknown as ProtocolClient.Session
        const fixture = yield* withPage(mainSession)
        const { page, state, target: parent } = fixture
        Object.assign(parent, { page })
        state.targets.set(mainSession, parent)
        state.targetsById.set("T1", parent)
        const mainFrame = state.frames.get("T1")!
        const mainDocument = Tree.commit(
          state,
          mainFrame,
          { loaderId: "main-doc", url: "https://example.test/", origin: "https://example.test" },
          () => ({ _tag: "InitialBlank" }),
          undefined,
          "test"
        )
        mainDocument.realms.add(Tree.addRealm(state, {
          uniqueId: "main-utility",
          contextId: 10,
          target: parent,
          frame: mainFrame,
          world: CdpInput.utilityWorld,
          origin: "https://example.test"
        }))
        const frameA = Tree.addFrame(state, "childA", mainFrame, parent)
        const childA: State.TargetEntry = {
          ...parent,
          kind: "iframe",
          targetId: "childA",
          session: childASession,
          frame: frameA,
          page,
          configured: true
        }
        frameA.owner = childA
        state.targets.set(childASession, childA)
        state.targetsById.set("childA", childA)
        const documentA = Tree.commit(
          state,
          frameA,
          { loaderId: "childA-doc", url: "https://child-a.test/", origin: "https://child-a.test" },
          () => ({ _tag: "InitialBlank" }),
          undefined,
          "test"
        )
        documentA.realms.add(Tree.addRealm(state, {
          uniqueId: "childA-utility",
          contextId: 2,
          target: childA,
          frame: frameA,
          world: CdpInput.utilityWorld,
          origin: "https://child-a.test"
        }))
        const frameB = Tree.addFrame(state, "childB", mainFrame, parent)
        const childB: State.TargetEntry = {
          ...parent,
          kind: "iframe",
          targetId: "childB",
          session: childBSession,
          frame: frameB,
          page,
          configured: true
        }
        frameB.owner = childB
        state.targets.set(childBSession, childB)
        state.targetsById.set("childB", childB)
        const documentB = Tree.commit(
          state,
          frameB,
          { loaderId: "childB-doc", url: "https://child-b.test/", origin: "https://child-b.test" },
          () => ({ _tag: "InitialBlank" }),
          undefined,
          "test"
        )
        documentB.realms.add(Tree.addRealm(state, {
          uniqueId: "childB-utility",
          contextId: 3,
          target: childB,
          frame: frameB,
          world: CdpInput.utilityWorld,
          origin: "https://child-b.test"
        }))
        yield* state.buffer.flush

        const modifiers = { alt: false, control: false, meta: false, shift: false }
        // Press and Move #1 start a live closed-shadow drag in childA without an announcement yet
        yield* CdpInput.dispatchInput(
          state,
          page.id,
          [
            {
              _tag: "Mouse",
              type: "down",
              x: 10,
              y: 10,
              button: "left",
              buttons: 1,
              clickCount: 1,
              modifiers
            },
            {
              _tag: "Mouse",
              type: "move",
              x: 15,
              y: 15,
              button: "left",
              buttons: 1,
              clickCount: 0,
              modifiers
            }
          ],
          {
            frame: frameA.id,
            matrix: Matrix.translation(0, 0),
            path: [{ frame: frameA.id, matrix: Matrix.translation(0, 0) }]
          },
          [frameA.id]
        )
        assert.deepStrictEqual(state.pressedIn.get(page.id), [frameA])
        assert.strictEqual(state.pressedOn.get(page.id)?.target, childA)
        assert.strictEqual(state.pendingDrag.get(page.id)?.source, childA)
        assert.strictEqual(state.pendingDrag.get(page.id)?.dead, false)

        const handlers = CdpInput.register(Targets.register(Kit.handlers<State.Event>()))
        // Move #2 hovers over childB, which crashes during dragStarted
        const move2 = yield* CdpInput.dispatchInput(
          state,
          page.id,
          [{
            _tag: "Mouse",
            type: "move",
            x: 20,
            y: 20,
            button: "left",
            buttons: 1,
            clickCount: 0,
            modifiers
          }],
          {
            frame: frameB.id,
            matrix: Matrix.translation(0, 0),
            path: [{ frame: frameB.id, matrix: Matrix.translation(0, 0) }]
          },
          [frameB.id]
        ).pipe(Effect.forkChild)
        yield* drain

        if (outcome === "announcedDuring") {
          yield* Deferred.await(childAMoving)
          handlers.apply("Input.dragIntercepted", { data: { items: [], dragOperationsMask: 1 } }, {
            state,
            target: parent,
            received: 1
          })
          yield* state.buffer.flush
          assert.isUndefined(state.drags.get(page.id))
          assert.strictEqual(state.pendingDrag.get(page.id)?.holding?.length, 1)
          Deferred.doneUnsafe(childAMoveReply, Exit.succeed({}))
          yield* drain
          yield* Fiber.join(move2)
          yield* drain
          assert.strictEqual(state.drags.get(page.id)?.source, childA)
          assert.isUndefined(state.pendingDrag.get(page.id))
        } else if (outcome === "announcedAfter") {
          yield* Fiber.join(move2)
          yield* drain
          assert.strictEqual(state.pendingDrag.get(page.id)?.source, childA)
          assert.strictEqual(state.pendingDrag.get(page.id)?.dead, false)
          assert.isUndefined(state.pendingDrag.get(page.id)?.holding)
          handlers.apply("Input.dragIntercepted", { data: { items: [], dragOperationsMask: 2 } }, {
            state,
            target: parent,
            received: 1
          })
          yield* state.buffer.flush
          assert.isUndefined(state.pendingDrag.get(page.id))
          assert.strictEqual(state.drags.get(page.id)?.source, childA)
        } else {
          yield* Fiber.join(move2)
          yield* drain
          assert.strictEqual(state.pendingDrag.get(page.id)?.source, childA)
          assert.strictEqual(state.pendingDrag.get(page.id)?.dead, true)
          handlers.apply("Inspector.targetCrashed", {}, { state, target: childA, received: 1 })
          handlers.apply("Input.dragIntercepted", { data: { items: [], dragOperationsMask: 3 } }, {
            state,
            target: parent,
            received: 2
          })
          yield* state.buffer.flush
          assert.isUndefined(state.pendingDrag.get(page.id))
          assert.isUndefined(state.drags.get(page.id))
        }

        parentInput.length = 0
        yield* CdpInput.dispatchInput(state, page.id, [{
          _tag: "Mouse",
          type: "up",
          x: 20,
          y: 20,
          button: "left",
          buttons: 0,
          clickCount: 1,
          modifiers
        }], { frame: page.id, matrix: Matrix.translation(0, 0), path: [] })
        assert.deepStrictEqual(
          parentInput,
          outcome === "bothCrashed" ? ["mouseReleased"] : ["dragEnter", "drop"]
        )
      }).pipe(Effect.scoped)
    )

  it.effect(
    "preserves a live closed-shadow pendingDrag announced during a held move when an unrelated iframe crashes",
    closedShadowPendingAcrossUnrelatedCrash("announcedDuring")
  )

  it.effect(
    "preserves a live closed-shadow pendingDrag announced after a held move when an unrelated iframe crashes",
    closedShadowPendingAcrossUnrelatedCrash("announcedAfter")
  )

  it.effect(
    "marks pendingDrag dead when both the closed-shadow source and hovered iframe crash during a held move",
    closedShadowPendingAcrossUnrelatedCrash("bothCrashed")
  )

  const framelessDragMove = (announce: "beforeDispatch" | "duringDispatch") =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const dispatchPoint = yield* Deferred.make<void>()
        const resume = yield* Deferred.make<unknown, Protocol.ProtocolError>()
        const parentInput: Array<{ readonly type: string; readonly x: number; readonly y: number }> = []
        const childInput: Array<string> = []
        const mainSession = {
          ...session,
          key: "main",
          send: (
            command: Protocol.Command<
              string,
              { readonly type?: string; readonly x?: number; readonly y?: number; readonly returnByValue?: boolean },
              unknown
            >
          ) =>
            Effect.sync(() => {
              if (command.method === "Runtime.callFunctionOn") {
                return { result: { type: "undefined" } }
              }
              if (command.method === "Runtime.evaluate") {
                return command.params.returnByValue
                  ? { result: { type: "object", value: [1, [100, 100, 200, 200]] } }
                  : { result: { type: "object", subtype: "null" } }
              }
              if (command.params.type !== undefined) {
                parentInput.push({
                  type: command.params.type,
                  x: command.params.x ?? -1,
                  y: command.params.y ?? -1
                })
              }
              return {}
            })
        } as unknown as ProtocolClient.Session
        const childSession = {
          ...session,
          key: "child",
          send: (command: Protocol.Command<string, { readonly type?: string }, unknown>) =>
            Effect.suspend(() => {
              if (command.params.type !== undefined) childInput.push(command.params.type)
              if (command.method === "Runtime.callFunctionOn") {
                if (announce === "beforeDispatch") {
                  Deferred.doneUnsafe(dispatchPoint, Exit.void)
                  return Deferred.await(resume)
                }
                return Effect.succeed({ result: { type: "undefined" } })
              }
              if (command.params.type === "mouseMoved" && announce === "duringDispatch") {
                Deferred.doneUnsafe(dispatchPoint, Exit.void)
                return Deferred.await(resume)
              }
              if (command.method === "Runtime.evaluate") {
                return Effect.succeed({ result: { type: "object", objectId: "drag-source" } })
              }
              if (command.method === "DOM.describeNode") return Effect.succeed({ node: {} })
              return Effect.succeed({})
            })
        } as unknown as ProtocolClient.Session
        const fixture = yield* withPage(mainSession)
        const { page, state, target: parent } = fixture
        Object.assign(parent, { page })
        state.targets.set(mainSession, parent)
        state.targetsById.set("T1", parent)
        const mainFrame = state.frames.get("T1")!
        const mainDocument = Tree.commit(
          state,
          mainFrame,
          { loaderId: "main-doc", url: "https://example.test/", origin: "https://example.test" },
          () => ({ _tag: "InitialBlank" }),
          undefined,
          "test"
        )
        mainDocument.realms.add(Tree.addRealm(state, {
          uniqueId: "main-utility",
          contextId: 10,
          target: parent,
          frame: mainFrame,
          world: CdpInput.utilityWorld,
          origin: "https://example.test"
        }))
        const frame = Tree.addFrame(state, "child", mainFrame, parent)
        const child: State.TargetEntry = {
          ...parent,
          kind: "iframe",
          targetId: "child",
          session: childSession,
          frame,
          page,
          configured: true
        }
        frame.owner = child
        state.targets.set(childSession, child)
        state.targetsById.set("child", child)
        const document = Tree.commit(
          state,
          frame,
          { loaderId: "child-doc", url: "https://child.test/", origin: "https://child.test" },
          () => ({ _tag: "InitialBlank" }),
          undefined,
          "test"
        )
        document.realms.add(Tree.addRealm(state, {
          uniqueId: "child-utility",
          contextId: 2,
          target: child,
          frame,
          world: CdpInput.utilityWorld,
          origin: "https://child.test"
        }))
        yield* state.buffer.flush

        const handlers = CdpInput.register(Targets.register(Kit.handlers<State.Event>()))
        const modifiers = { alt: false, control: false, meta: false, shift: false }
        const matrix = Matrix.translation(100, 100)
        yield* CdpInput.dispatchInput(state, page.id, [{
          _tag: "Mouse",
          type: "down",
          x: 110,
          y: 110,
          button: "left",
          buttons: 1,
          clickCount: 1,
          modifiers
        }], { frame: frame.id, matrix, path: [{ frame: frame.id, matrix }] })
        const move = yield* CdpInput.dispatchInput(state, page.id, [{
          _tag: "Mouse",
          type: "move",
          x: 20,
          y: 20,
          button: "left",
          buttons: 1,
          clickCount: 0,
          modifiers
        }]).pipe(Effect.forkChild)
        yield* drain
        yield* Deferred.await(dispatchPoint)
        handlers.apply("Input.dragIntercepted", { data: { items: [], dragOperationsMask: 1 } }, {
          state,
          target: parent,
          received: 1
        })
        yield* state.buffer.flush
        Deferred.doneUnsafe(
          resume,
          Exit.succeed(announce === "beforeDispatch" ? { result: { type: "undefined" } } : {})
        )
        yield* drain
        yield* Fiber.join(move)
        yield* drain

        assert.deepStrictEqual(
          childInput,
          announce === "beforeDispatch" ? ["mousePressed"] : ["mousePressed", "mouseMoved"]
        )
        assert.deepStrictEqual(parentInput, [{ type: "dragEnter", x: 20, y: 20 }])
      }).pipe(Effect.scoped)
    )

  it.effect(
    "aims a frameless held move at its point when an intercepted drag arrives before dispatch",
    () => framelessDragMove("beforeDispatch")
  )

  it.effect(
    "aims the first drag enter at the parent when a frameless held move starts a drag in the captured iframe",
    () => framelessDragMove("duringDispatch")
  )

  it.effect(
    "aims the first drag enter at an out-of-process iframe when a frameless held move starts a drag on the parent",
    () =>
      withProtocolScheduler((drain) =>
        Effect.gen(function*() {
          const dispatchPoint = yield* Deferred.make<void>()
          const resume = yield* Deferred.make<unknown, Protocol.ProtocolError>()
          const parentInput: Array<{ readonly type: string; readonly x: number; readonly y: number }> = []
          const childInput: Array<{ readonly type: string; readonly x: number; readonly y: number }> = []
          const mainSession = {
            ...session,
            key: "main",
            send: (
              command: Protocol.Command<
                string,
                {
                  readonly type?: string
                  readonly x?: number
                  readonly y?: number
                  readonly returnByValue?: boolean
                  readonly backendNodeId?: number
                },
                unknown
              >
            ) =>
              Effect.suspend(() => {
                if (command.method === "Runtime.callFunctionOn") {
                  return Effect.succeed({ result: { type: "undefined" } })
                }
                if (command.method === "Runtime.evaluate") {
                  return Effect.succeed(
                    command.params.returnByValue
                      ? { result: { type: "object", value: [1, [100, 100, 200, 200]] } }
                      : { result: { type: "object", objectId: "drag-source" } }
                  )
                }
                if (command.method === "DOM.getNodeForLocation") {
                  return Effect.succeed({ backendNodeId: 77 })
                }
                if (command.method === "DOM.describeNode") {
                  return Effect.succeed(
                    command.params.backendNodeId === 77 ? { node: { frameId: "child" } } : { node: {} }
                  )
                }
                if (command.method === "DOM.getBoxModel") {
                  return Effect.succeed({
                    model: {
                      content: [100, 100, 200, 100, 200, 200, 100, 200],
                      border: [100, 100, 200, 100, 200, 200, 100, 200],
                      width: 100,
                      height: 100
                    }
                  })
                }
                if (command.params.type !== undefined) {
                  parentInput.push({
                    type: command.params.type,
                    x: command.params.x ?? -1,
                    y: command.params.y ?? -1
                  })
                }
                if (command.params.type === "mouseMoved") {
                  Deferred.doneUnsafe(dispatchPoint, Exit.void)
                  return Deferred.await(resume)
                }
                return Effect.succeed({})
              })
          } as unknown as ProtocolClient.Session
          const childSession = {
            ...session,
            key: "child",
            send: (
              command: Protocol.Command<
                string,
                { readonly type?: string; readonly x?: number; readonly y?: number },
                unknown
              >
            ) =>
              Effect.sync(() => {
                if (command.method === "Runtime.callFunctionOn") {
                  return { result: { type: "undefined" } }
                }
                if (command.method === "Runtime.evaluate") {
                  return { result: { type: "object", subtype: "null" } }
                }
                if (command.params.type !== undefined) {
                  childInput.push({
                    type: command.params.type,
                    x: command.params.x ?? -1,
                    y: command.params.y ?? -1
                  })
                }
                return {}
              })
          } as unknown as ProtocolClient.Session
          const fixture = yield* withPage(mainSession)
          const { page, state, target: parent } = fixture
          Object.assign(parent, { page })
          state.targets.set(mainSession, parent)
          state.targetsById.set("T1", parent)
          const mainFrame = state.frames.get("T1")!
          const mainDocument = Tree.commit(
            state,
            mainFrame,
            { loaderId: "main-doc", url: "https://example.test/", origin: "https://example.test" },
            () => ({ _tag: "InitialBlank" }),
            undefined,
            "test"
          )
          mainDocument.realms.add(Tree.addRealm(state, {
            uniqueId: "main-utility",
            contextId: 10,
            target: parent,
            frame: mainFrame,
            world: CdpInput.utilityWorld,
            origin: "https://example.test"
          }))
          const frame = Tree.addFrame(state, "child", mainFrame, parent)
          const child: State.TargetEntry = {
            ...parent,
            kind: "iframe",
            targetId: "child",
            session: childSession,
            frame,
            page,
            configured: true
          }
          frame.owner = child
          state.targets.set(childSession, child)
          state.targetsById.set("child", child)
          const document = Tree.commit(
            state,
            frame,
            { loaderId: "child-doc", url: "https://child.test/", origin: "https://child.test" },
            () => ({ _tag: "InitialBlank" }),
            undefined,
            "test"
          )
          document.realms.add(Tree.addRealm(state, {
            uniqueId: "child-utility",
            contextId: 2,
            target: child,
            frame,
            world: CdpInput.utilityWorld,
            origin: "https://child.test"
          }))
          yield* state.buffer.flush

          const handlers = CdpInput.register(Targets.register(Kit.handlers<State.Event>()))
          const modifiers = { alt: false, control: false, meta: false, shift: false }
          yield* CdpInput.dispatchInput(state, page.id, [{
            _tag: "Mouse",
            type: "down",
            x: 20,
            y: 20,
            button: "left",
            buttons: 1,
            clickCount: 1,
            modifiers
          }])
          const move = yield* CdpInput.dispatchInput(state, page.id, [{
            _tag: "Mouse",
            type: "move",
            x: 115,
            y: 125,
            button: "left",
            buttons: 1,
            clickCount: 0,
            modifiers
          }]).pipe(Effect.forkChild)
          yield* drain
          yield* Deferred.await(dispatchPoint)
          handlers.apply("Input.dragIntercepted", { data: { items: [], dragOperationsMask: 1 } }, {
            state,
            target: parent,
            received: 1
          })
          yield* state.buffer.flush
          Deferred.doneUnsafe(resume, Exit.succeed({}))
          yield* drain
          yield* Fiber.join(move)
          yield* drain

          assert.deepStrictEqual(parentInput, [
            { type: "mousePressed", x: 20, y: 20 },
            { type: "mouseMoved", x: 115, y: 125 }
          ])
          assert.deepStrictEqual(childInput, [{ type: "dragEnter", x: 15, y: 25 }])
        }).pipe(Effect.scoped)
      )
  )

  it.effect(
    "drops the drag and sends no dragEnter when the source crashes while aiming the first drag enter",
    () =>
      withProtocolScheduler((drain) =>
        Effect.gen(function*() {
          const moved = yield* Deferred.make<void>()
          const moveResume = yield* Deferred.make<unknown, Protocol.ProtocolError>()
          const aiming = yield* Deferred.make<void>()
          const aimResume = yield* Deferred.make<unknown, Protocol.ProtocolError>()
          const parentInput: Array<{ readonly type: string; readonly x: number; readonly y: number }> = []
          const childInput: Array<string> = []
          const mainSession = {
            ...session,
            key: "main",
            send: (
              command: Protocol.Command<
                string,
                { readonly type?: string; readonly x?: number; readonly y?: number; readonly returnByValue?: boolean },
                unknown
              >
            ) =>
              Effect.suspend(() => {
                if (command.method === "Runtime.callFunctionOn") {
                  return Effect.succeed({ result: { type: "undefined" } })
                }
                if (command.method === "Runtime.evaluate") {
                  if (command.params.returnByValue) {
                    Deferred.doneUnsafe(aiming, Exit.void)
                    return Deferred.await(aimResume)
                  }
                  return Effect.succeed({ result: { type: "object", subtype: "null" } })
                }
                if (command.params.type !== undefined) {
                  parentInput.push({
                    type: command.params.type,
                    x: command.params.x ?? -1,
                    y: command.params.y ?? -1
                  })
                }
                return Effect.succeed({})
              })
          } as unknown as ProtocolClient.Session
          const childSession = {
            ...session,
            key: "child",
            send: (command: Protocol.Command<string, { readonly type?: string }, unknown>) =>
              Effect.suspend(() => {
                if (command.params.type !== undefined) childInput.push(command.params.type)
                if (command.method === "Runtime.callFunctionOn") {
                  return Effect.succeed({ result: { type: "undefined" } })
                }
                if (command.params.type === "mouseMoved") {
                  Deferred.doneUnsafe(moved, Exit.void)
                  return Deferred.await(moveResume)
                }
                if (command.method === "Runtime.evaluate") {
                  return Effect.succeed({ result: { type: "object", objectId: "drag-source" } })
                }
                if (command.method === "DOM.describeNode") return Effect.succeed({ node: {} })
                return Effect.succeed({})
              })
          } as unknown as ProtocolClient.Session
          const fixture = yield* withPage(mainSession)
          const { page, state, target: parent } = fixture
          Object.assign(parent, { page })
          state.targets.set(mainSession, parent)
          state.targetsById.set("T1", parent)
          const mainFrame = state.frames.get("T1")!
          const mainDocument = Tree.commit(
            state,
            mainFrame,
            { loaderId: "main-doc", url: "https://example.test/", origin: "https://example.test" },
            () => ({ _tag: "InitialBlank" }),
            undefined,
            "test"
          )
          mainDocument.realms.add(Tree.addRealm(state, {
            uniqueId: "main-utility",
            contextId: 10,
            target: parent,
            frame: mainFrame,
            world: CdpInput.utilityWorld,
            origin: "https://example.test"
          }))
          const frame = Tree.addFrame(state, "child", mainFrame, parent)
          const child: State.TargetEntry = {
            ...parent,
            kind: "iframe",
            targetId: "child",
            session: childSession,
            frame,
            page,
            configured: true
          }
          frame.owner = child
          state.targets.set(childSession, child)
          state.targetsById.set("child", child)
          const document = Tree.commit(
            state,
            frame,
            { loaderId: "child-doc", url: "https://child.test/", origin: "https://child.test" },
            () => ({ _tag: "InitialBlank" }),
            undefined,
            "test"
          )
          document.realms.add(Tree.addRealm(state, {
            uniqueId: "child-utility",
            contextId: 2,
            target: child,
            frame,
            world: CdpInput.utilityWorld,
            origin: "https://child.test"
          }))
          yield* state.buffer.flush

          const handlers = CdpInput.register(Targets.register(Kit.handlers<State.Event>()))
          const modifiers = { alt: false, control: false, meta: false, shift: false }
          const matrix = Matrix.translation(100, 100)
          yield* CdpInput.dispatchInput(state, page.id, [{
            _tag: "Mouse",
            type: "down",
            x: 110,
            y: 110,
            button: "left",
            buttons: 1,
            clickCount: 1,
            modifiers
          }], { frame: frame.id, matrix, path: [{ frame: frame.id, matrix }] })
          const move = yield* CdpInput.dispatchInput(state, page.id, [{
            _tag: "Mouse",
            type: "move",
            x: 20,
            y: 20,
            button: "left",
            buttons: 1,
            clickCount: 0,
            modifiers
          }]).pipe(Effect.forkChild)
          yield* drain
          yield* Deferred.await(moved)
          handlers.apply("Input.dragIntercepted", { data: { items: [], dragOperationsMask: 1 } }, {
            state,
            target: parent,
            received: 1
          })
          yield* state.buffer.flush
          Deferred.doneUnsafe(moveResume, Exit.succeed({}))
          yield* drain
          yield* Deferred.await(aiming)
          assert.strictEqual(state.drags.get(page.id)?.source, child)

          handlers.apply("Inspector.targetCrashed", {}, { state, target: child, received: 2 })
          yield* state.buffer.flush
          Deferred.doneUnsafe(aimResume, Exit.succeed({ result: { type: "object", value: [1, [100, 100, 200, 200]] } }))
          yield* drain
          yield* Fiber.join(move)
          yield* drain

          assert.isUndefined(state.drags.get(page.id))
          assert.deepStrictEqual(childInput, ["mousePressed", "mouseMoved"])
          assert.deepStrictEqual(parentInput, [])
        }).pipe(Effect.scoped)
      )
  )

  it.effect(
    "keeps pendingDrag armed across a chorded button press and clears it on a fresh press",
    () =>
      Effect.gen(function*() {
        const mainSession = {
          ...session,
          key: "main",
          send: () => Effect.succeed({})
        } as unknown as ProtocolClient.Session
        const fixture = yield* withPage(mainSession)
        const { page, state, target: parent } = fixture
        Object.assign(parent, { page })
        state.targets.set(mainSession, parent)
        state.targetsById.set("T1", parent)
        state.heldButtons.set(page.id, 1)
        const pending: State.PendingDrag = { source: parent, dead: true }
        state.pendingDrag.set(page.id, pending)

        const modifiers = { alt: false, control: false, meta: false, shift: false }
        // Chorded press while another button is already held leaves pendingDrag armed
        yield* CdpInput.dispatchInput(state, page.id, [{
          _tag: "Mouse",
          type: "down",
          x: 10,
          y: 10,
          button: "right",
          buttons: 3,
          clickCount: 1,
          modifiers
        }], { frame: page.id, matrix: Matrix.translation(0, 0), path: [] })
        assert.strictEqual(state.pendingDrag.get(page.id), pending)

        // Release all buttons, then a fresh press clears pendingDrag
        yield* CdpInput.dispatchInput(state, page.id, [{
          _tag: "Mouse",
          type: "up",
          x: 10,
          y: 10,
          button: "left",
          buttons: 0,
          clickCount: 1,
          modifiers
        }], { frame: page.id, matrix: Matrix.translation(0, 0), path: [] })
        assert.strictEqual(state.pendingDrag.get(page.id), pending)

        yield* CdpInput.dispatchInput(state, page.id, [{
          _tag: "Mouse",
          type: "down",
          x: 10,
          y: 10,
          button: "left",
          buttons: 1,
          clickCount: 1,
          modifiers
        }], { frame: page.id, matrix: Matrix.translation(0, 0), path: [] })
        assert.isUndefined(state.pendingDrag.get(page.id))
      }).pipe(Effect.scoped)
  )

  it.effect(
    "clears an announced drag when the source iframe crashes during mouseMoved",
    () =>
      withProtocolScheduler((drain) =>
        Effect.gen(function*() {
          const moved = yield* Deferred.make<void>()
          const moveReply = yield* Deferred.make<unknown, Protocol.ProtocolError>()
          const parentInput: Array<string> = []
          const mainSession = {
            ...session,
            key: "main",
            send: (command: Protocol.Command<string, { readonly type?: string }, unknown>) =>
              Effect.sync(() => {
                if (command.params.type !== undefined) parentInput.push(command.params.type)
                return {}
              })
          } as unknown as ProtocolClient.Session
          const childSession = {
            ...session,
            key: "child",
            send: (command: Protocol.Command<string, { readonly type?: string }, unknown>) =>
              Effect.suspend(() => {
                if (command.method === "Runtime.callFunctionOn") {
                  return Effect.succeed({ result: { type: "undefined" } })
                }
                if (command.method === "Input.dispatchMouseEvent" && command.params.type === "mouseMoved") {
                  Deferred.doneUnsafe(moved, Exit.void)
                  return Deferred.await(moveReply)
                }
                return Effect.succeed({})
              })
          } as unknown as ProtocolClient.Session
          const fixture = yield* withPage(mainSession)
          const state: State.State = {
            ...fixture.state,
            control: {
              ...control,
              failPending: (targetSession, why) => {
                if (targetSession !== childSession) return
                Deferred.doneUnsafe(
                  moveReply,
                  Exit.fail(new Protocol.ProtocolError({ reason: new Protocol.SessionEnded({ why }) }))
                )
              }
            }
          }
          const { page, target: parent } = fixture
          Object.assign(parent, { page })
          state.targets.set(mainSession, parent)
          state.targetsById.set("T1", parent)
          const frame = Tree.addFrame(state, "child", state.frames.get("T1")!, parent)
          const child: State.TargetEntry = {
            ...parent,
            kind: "iframe",
            targetId: "child",
            session: childSession,
            frame,
            page,
            configured: true
          }
          frame.owner = child
          state.targets.set(childSession, child)
          state.targetsById.set("child", child)
          const document = Tree.commit(
            state,
            frame,
            { loaderId: "child-doc", url: "https://child.test/", origin: "https://child.test" },
            () => ({ _tag: "InitialBlank" }),
            undefined,
            "test"
          )
          const realm = Tree.addRealm(state, {
            uniqueId: "child-utility",
            contextId: 2,
            target: child,
            frame,
            world: CdpInput.utilityWorld,
            origin: "https://child.test"
          })
          document.realms.add(realm)
          yield* state.buffer.flush

          const modifiers = { alt: false, control: false, meta: false, shift: false }
          const moving = yield* CdpInput.dispatchInput(
            state,
            page.id,
            [{
              _tag: "Mouse",
              type: "move",
              x: 10,
              y: 10,
              button: "left",
              buttons: 1,
              clickCount: 0,
              modifiers
            }],
            {
              frame: frame.id,
              matrix: Matrix.translation(0, 0),
              path: [{ frame: frame.id, matrix: Matrix.translation(0, 0) }]
            },
            [frame.id]
          ).pipe(Effect.exit, Effect.forkChild)
          yield* drain
          yield* Deferred.await(moved)

          const handlers = CdpInput.register(Targets.register(Kit.handlers<State.Event>()))
          handlers.apply("Input.dragIntercepted", { data: { items: [], dragOperationsMask: 1 } }, {
            state,
            target: parent,
            received: 1
          })
          handlers.apply("Inspector.targetCrashed", {}, { state, target: child, received: 2 })
          yield* state.buffer.flush
          yield* drain
          const exit = yield* Fiber.join(moving)
          assert.isTrue(Exit.isFailure(exit))
          assert.isUndefined(state.drags.get(page.id))

          yield* CdpInput.dispatchInput(state, page.id, [{
            _tag: "Mouse",
            type: "up",
            x: 10,
            y: 10,
            button: "left",
            buttons: 0,
            clickCount: 1,
            modifiers
          }], { frame: page.id, matrix: Matrix.translation(0, 0), path: [] })
          assert.deepStrictEqual(parentInput, ["mouseReleased"])
        }).pipe(Effect.scoped)
      )
  )

  it.effect(
    "skips an already-crashed out-of-process iframe in dragDocuments without calling Page.createIsolatedWorld on parent",
    () =>
      Effect.gen(function*() {
        const isolatedWorlds: Array<string> = []
        const mainSession = {
          ...session,
          key: "main",
          send: (command: Protocol.Command<string, { readonly frameId?: string }, unknown>) =>
            Effect.sync(() => {
              if (command.method === "Page.createIsolatedWorld" && command.params.frameId !== undefined) {
                isolatedWorlds.push(command.params.frameId)
              }
              if (command.method === "Runtime.callFunctionOn") return { result: { type: "undefined" } }
              if (command.method === "Runtime.evaluate") return { result: { type: "object", subtype: "null" } }
              return {}
            })
        } as unknown as ProtocolClient.Session
        const childSession = { ...session, key: "child" } as unknown as ProtocolClient.Session
        const fixture = yield* withPage(mainSession)
        const { page, state, target: parent } = fixture
        Object.assign(parent, { page })
        state.targets.set(mainSession, parent)
        state.targetsById.set("T1", parent)
        const mainFrame = state.frames.get("T1")!
        const mainDoc = Tree.commit(
          state,
          mainFrame,
          { loaderId: "main-doc", url: "https://example.test/", origin: "https://example.test" },
          () => ({ _tag: "InitialBlank" }),
          undefined,
          "test"
        )
        const mainRealm = Tree.addRealm(state, {
          uniqueId: "main-utility",
          contextId: 10,
          target: parent,
          frame: mainFrame,
          world: CdpInput.utilityWorld,
          origin: "https://example.test"
        })
        mainDoc.realms.add(mainRealm)
        const frame = Tree.addFrame(state, "child", mainFrame, parent)
        const child: State.TargetEntry = {
          ...parent,
          kind: "iframe",
          targetId: "child",
          session: childSession,
          frame,
          page,
          configured: true
        }
        frame.owner = child
        state.targets.set(childSession, child)
        state.targetsById.set("child", child)
        Tree.commit(
          state,
          frame,
          { loaderId: "child-doc", url: "https://child.test/", origin: "https://child.test" },
          () => ({ _tag: "InitialBlank" }),
          undefined,
          "test"
        )
        yield* state.buffer.flush

        const handlers = Targets.register(Kit.handlers<State.Event>())
        handlers.apply("Inspector.targetCrashed", {}, { state, target: child, received: 1 })
        yield* state.buffer.flush
        assert.strictEqual(frame.owner, parent)

        const modifiers = { alt: false, control: false, meta: false, shift: false }
        yield* CdpInput.dispatchInput(
          state,
          page.id,
          [{
            _tag: "Mouse",
            type: "move",
            x: 10,
            y: 10,
            button: "left",
            buttons: 1,
            clickCount: 0,
            modifiers
          }],
          { frame: page.id, matrix: Matrix.translation(0, 0), path: [] },
          [page.id]
        )
        assert.deepStrictEqual(isolatedWorlds, [])
      }).pipe(Effect.scoped)
  )

  it.effect("registers page.target as the same target entry stored in state.targets", () =>
    Effect.gen(function*() {
      const fixture = yield* withPage()
      const pageSession = { ...session, key: "page-2" } as ProtocolClient.Session
      const state: State.State = {
        ...fixture.state,
        control: { ...control, session: () => pageSession, sync: () => {} }
      }
      const handlers = Targets.register(Kit.handlers<State.Event>())
      handlers.apply("Target.attachedToTarget", {
        sessionId: pageSession.key,
        waitingForDebugger: false,
        targetInfo: {
          targetId: "T2",
          type: "page",
          title: "",
          url: "about:blank",
          attached: true
        }
      }, { state, target: undefined, received: 1 })
      const registered = state.targets.get(pageSession)
      assert.isDefined(registered)
      assert.isDefined(registered!.page)
      assert.strictEqual(registered!.page!.target, registered)
      assert.strictEqual(state.frames.get("T2")?.owner, registered)
    }).pipe(Effect.scoped))
})

for (
  const [change, status, location] of [
    ["keeps its Location", Option.none<number>(), "/original"],
    ["keeps its status and Location", Option.some(302), "/original"]
  ] as const
) {
  it.effect(`sends Fetch.continueResponse when a route on a redirect ${change}`, () =>
    Effect.gen(function*() {
      const commands: Array<string> = []
      const wire = {
        ...session,
        send: (command: { method: string }) => {
          commands.push(command.method)
          return Effect.succeed({})
        }
      } as unknown as ProtocolClient.Session
      const { state, target } = yield* withPage(wire)
      Obligations.register(Kit.handlers<State.Event>()).apply("Fetch.requestPaused", {
        requestId: "F1",
        networkId: "R1",
        frameId: "T1",
        resourceType: "Fetch",
        request: sent(`${origin}/redirect`).request,
        responseStatusCode: 302,
        responseStatusText: "Found",
        responseHeaders: [{ name: "Location", value: "/original" }]
      }, { state, target, received: 0 })
      yield* Obligations.resolve(state, [...state.obligations.keys()][0]!, {
        _tag: "ContinueResponse",
        status,
        headers: Option.some({ location, "x-route": "1" })
      })
      assert.deepStrictEqual(commands, ["Fetch.continueResponse"])
    }))
}

// The body Fetch.getResponseBody gives: `{"hello":"world"}`
const pausedBody = "eyJoZWxsbyI6IndvcmxkIn0="

/** The headers a response pauses with: a redirect's carry its `Location`. */
const pausedHeaders = (status: number) => [
  { name: "content-type", value: "application/json" },
  { name: "Set-Cookie", value: "kept=1" },
  ...(status === 302 ? [{ name: "Location", value: "/landed" }] : [])
]

for (
  const [change, method, pausedStatus, status, headers, expected] of [
    [
      "adds a cookie to a 200",
      "GET",
      200,
      Option.none<number>(),
      { "content-type": "application/json", "Set-Cookie": "routed=1; Path=/" },
      { command: "Fetch.fulfillRequest", body: pausedBody, read: true }
    ],
    [
      "adds a cookie to a HEAD response",
      "HEAD",
      200,
      Option.none<number>(),
      { "content-type": "application/json", "set-cookie": "routed=1; Path=/" },
      { command: "Fetch.fulfillRequest", body: "", read: false }
    ],
    [
      "adds a cookie to a 204",
      "GET",
      204,
      Option.none<number>(),
      { "content-type": "application/json", "set-cookie": "routed=1; Path=/" },
      { command: "Fetch.fulfillRequest", body: "", read: false }
    ],
    [
      "turns a 200 into a 302",
      "GET",
      200,
      Option.some(302),
      { "content-type": "application/json", location: "/echo?x=1" },
      { command: "Fetch.fulfillRequest", body: "", read: false }
    ],
    [
      "turns a 302 into a 200 with a cookie",
      "GET",
      302,
      Option.some(200),
      { "content-type": "application/json", "set-cookie": "routed=1; Path=/" },
      { command: "Fetch.fulfillRequest", body: "", read: false }
    ],
    [
      "turns a 302 into a 200",
      "GET",
      302,
      Option.some(200),
      undefined,
      { command: "Fetch.fulfillRequest", body: "", read: false }
    ],
    [
      "changes a 302 to a 307 at the same Location",
      "POST",
      302,
      Option.some(307),
      undefined,
      { command: "Fetch.fulfillRequest", body: "", read: false }
    ],
    [
      "changes a 302 to a 303 with its Location among new headers",
      "POST",
      302,
      Option.some(303),
      { "content-type": "application/json", location: "/landed" },
      { command: "Fetch.fulfillRequest", body: "", read: false }
    ],
    [
      "leaves a 302 as it is",
      "POST",
      302,
      Option.some(302),
      undefined,
      { command: "Fetch.continueResponse", body: undefined, read: false }
    ],
    [
      "adds a cookie to a 301 without Location",
      "GET",
      301,
      Option.none<number>(),
      { "content-type": "application/json", "set-cookie": "routed=1; Path=/" },
      { command: "Fetch.fulfillRequest", body: pausedBody, read: true }
    ],
    [
      "changes a header but no cookie",
      "GET",
      200,
      Option.none<number>(),
      { "content-type": "application/json", "set-cookie": "kept=1", "x-route": "1" },
      { command: "Fetch.continueResponse", body: undefined, read: false }
    ]
  ] as const
) {
  it.effect(`answers a route that ${change} with ${expected.command}`, () =>
    Effect.gen(function*() {
      const commands: Array<{ readonly method: string; readonly params: Record<string, unknown> }> = []
      const wire = {
        ...session,
        send: (command: { method: string; params: Record<string, unknown> }) => {
          commands.push(command)
          return Effect.succeed(
            command.method === "Fetch.getResponseBody" ? { body: pausedBody, base64Encoded: true } : {}
          )
        }
      } as unknown as ProtocolClient.Session
      const { state, target } = yield* withPage(wire)
      Obligations.register(Kit.handlers<State.Event>()).apply("Fetch.requestPaused", {
        requestId: "F1",
        networkId: "R1",
        frameId: "T1",
        resourceType: "Fetch",
        request: { ...sent(`${origin}/json`).request, method },
        responseStatusCode: pausedStatus,
        responseStatusText: pausedStatus === 200 ? "OK" : pausedStatus === 302 ? "Found" : "No Content",
        responseHeaders: pausedHeaders(pausedStatus)
      }, { state, target, received: 0 })
      const id = [...state.obligations.keys()][0]!
      const decision = {
        _tag: "ContinueResponse",
        status,
        headers: Option.fromUndefinedOr(headers)
      } as const
      // The body is read before the decision is sent, as a route reads it within its budget
      const body = yield* Obligations.continuedResponseBody(state, id, decision)
      assert.strictEqual(Option.isSome(body), expected.read)
      yield* Obligations.resolve(state, id, { ...decision, body: Option.getOrUndefined(body) })
      assert.deepStrictEqual(
        commands.map((command) => command.method),
        [...(expected.read ? ["Fetch.getResponseBody"] : []), expected.command]
      )
      const answer = commands.at(-1)!.params
      assert.strictEqual(answer.body, expected.body)
      assert.strictEqual(answer.responseCode, Option.getOrElse(status, () => pausedStatus))
      assert.deepStrictEqual(
        answer.responseHeaders,
        headers === undefined
          ? pausedHeaders(pausedStatus)
          : Object.entries(headers).map(([name, value]) => ({ name, value }))
      )
    }))
}

it.effect("refuses a response change that needs the server's body when the decision comes without it", () =>
  Effect.gen(function*() {
    const commands: Array<string> = []
    const wire = {
      ...session,
      send: (command: { method: string }) => {
        commands.push(command.method)
        return Effect.succeed(
          command.method === "Fetch.getResponseBody" ? { body: pausedBody, base64Encoded: true } : {}
        )
      }
    } as unknown as ProtocolClient.Session
    const { state, target } = yield* withPage(wire)
    Obligations.register(Kit.handlers<State.Event>()).apply("Fetch.requestPaused", {
      requestId: "F1",
      networkId: "R1",
      frameId: "T1",
      resourceType: "Fetch",
      request: sent(`${origin}/json`).request,
      responseStatusCode: 200,
      responseStatusText: "OK",
      responseHeaders: pausedHeaders(200)
    }, { state, target, received: 0 })
    const answered = yield* Effect.exit(Obligations.resolve(state, [...state.obligations.keys()][0]!, {
      _tag: "ContinueResponse",
      status: Option.none(),
      headers: Option.some({ "content-type": "application/json", "set-cookie": "routed=1; Path=/" })
    }))
    assert.isTrue(Exit.isFailure(answered))
    // Nothing is read outside the caller's deadline, and nothing is sent
    assert.deepStrictEqual(commands, [])
  }))

it.effect("refuses a status-only response change when the response pause has only a network error", () =>
  Effect.gen(function*() {
    const { state, target } = yield* withPage()
    const handlers = Obligations.register(Kit.handlers<State.Event>())
    handlers.apply("Fetch.requestPaused", {
      requestId: "F1",
      networkId: "R1",
      frameId: "T1",
      resourceType: "Fetch",
      request: sent(`${origin}/failed`).request,
      responseErrorReason: "ConnectionRefused"
    }, { state, target, received: 0 })
    const obligation = [...state.obligations.values()][0]!
    assert.strictEqual(obligation._tag, "PausedRequest")
    const result = yield* Obligations.resolve(state, obligation.id, {
      _tag: "ContinueResponse",
      status: Option.some(430),
      headers: Option.none()
    }).pipe(Effect.exit)
    assert.isTrue(Exit.isFailure(result), "a requested change must not silently resolve as an unchanged response")
  }))

describe("CDP closed-shadow drag watching", () => {
  const modifiers = { alt: false, control: false, meta: false, shift: false }

  it.effect("waits for dragIntercepted and enters without DOM.describeNode when dragStarted returns true", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const evaluated = yield* Deferred.make<void>()
        const parentInput: Array<{ readonly type: string; readonly x: number; readonly y: number }> = []
        let described = false
        const mainSession = {
          ...session,
          key: "main",
          send: (
            command: Protocol.Command<
              string,
              { readonly type?: string; readonly x?: number; readonly y?: number; readonly returnByValue?: boolean },
              unknown
            >
          ) =>
            Effect.sync(() => {
              if (command.method === "Runtime.callFunctionOn") return { result: { type: "undefined" } }
              if (command.method === "Runtime.evaluate") {
                if (command.params.returnByValue) return { result: { type: "undefined" } }
                Deferred.doneUnsafe(evaluated, Exit.void)
                return { result: { type: "boolean", value: true } }
              }
              if (command.method === "DOM.describeNode") {
                described = true
                return { node: { shadowRoots: [{ shadowRootType: "closed" }] } }
              }
              if (
                command.params.type !== undefined && command.params.x !== undefined && command.params.y !== undefined
              ) {
                parentInput.push({ type: command.params.type, x: command.params.x, y: command.params.y })
              }
              return {}
            })
        } as unknown as ProtocolClient.Session
        const { page, state, target } = yield* withPage(mainSession)
        Object.assign(target, { page })
        state.targets.set(mainSession, target)
        state.targetsById.set("T1", target)
        const mainFrame = state.frames.get("T1")!
        const doc = Tree.commit(
          state,
          mainFrame,
          { loaderId: "main-doc", url: "https://example.test/", origin: "https://example.test" },
          () => ({ _tag: "InitialBlank" }),
          undefined,
          "test"
        )
        doc.realms.add(Tree.addRealm(state, {
          uniqueId: "main-utility",
          contextId: 10,
          target,
          frame: mainFrame,
          world: CdpInput.utilityWorld,
          origin: "https://example.test"
        }))
        yield* state.buffer.flush

        const handlers = CdpInput.register(Kit.handlers<State.Event>())
        const move = yield* CdpInput.dispatchInput(
          state,
          page.id,
          [{
            _tag: "Mouse",
            type: "move",
            x: 120,
            y: 45,
            button: "left",
            buttons: 1,
            clickCount: 0,
            modifiers
          }],
          { frame: page.id, matrix: Matrix.translation(0, 0), path: [] },
          [page.id]
        ).pipe(Effect.forkChild)
        yield* drain
        yield* Deferred.await(evaluated)
        assert.isUndefined(move.pollUnsafe(), "must wait for Input.dragIntercepted on the watched fast path")
        handlers.apply("Input.dragIntercepted", { data: { items: [], dragOperationsMask: 1 } }, {
          state,
          target,
          received: 1
        })
        yield* state.buffer.flush
        yield* drain
        yield* Fiber.join(move)
        assert.isFalse(described, "watched fast path must skip DOM.describeNode")
        assert.strictEqual(state.drags.get(page.id)?.source, target)
        assert.deepStrictEqual(parentInput, [
          { type: "mouseMoved", x: 120, y: 45 },
          { type: "dragEnter", x: 120, y: 45 }
        ])

        parentInput.length = 0
        yield* CdpInput.dispatchInput(
          state,
          page.id,
          [{
            _tag: "Mouse",
            type: "up",
            x: 120,
            y: 45,
            button: "left",
            buttons: 0,
            clickCount: 1,
            modifiers
          }],
          { frame: page.id, matrix: Matrix.translation(0, 0), path: [] }
        )
        assert.deepStrictEqual(parentInput, [{ type: "drop", x: 120, y: 45 }])
      }).pipe(Effect.scoped)
    ))

  it.effect("watches pressed shadow roots once per press with scroll offset, includes the hit frame, and clears on release or endPage", () =>
    Effect.gen(function*() {
      const hitQueries: Array<Record<string, unknown>> = []
      const resolvedCalls: Array<Record<string, unknown>> = []
      const watchCalls: Array<{ readonly objectId?: string; readonly pressId?: unknown }> = []
      const released: Array<string> = []
      const evaluatedContexts: Array<number> = []
      const childSession = {
        ...session,
        key: "child",
        send: (command: Protocol.Command<string, Record<string, unknown>, unknown>) =>
          Effect.sync(() => {
            if (command.method === "Runtime.evaluate") {
              if (command.params.returnByValue) return { result: { type: "object", value: [100, 200] } }
              evaluatedContexts.push(command.params.contextId as number)
              return { result: { type: "object", subtype: "null" } }
            }
            if (command.method === "DOM.getNodeForLocation") {
              hitQueries.push(command.params)
              return { backendNodeId: 77, frameId: "child-sub" }
            }
            if (command.method === "DOM.resolveNode") {
              resolvedCalls.push(command.params)
              return { object: { type: "object", objectId: "hit-node-77" } }
            }
            if (command.method === "Runtime.callFunctionOn") {
              if (command.params.objectId !== undefined) {
                const args = command.params.arguments as ReadonlyArray<{ readonly value?: unknown }> | undefined
                watchCalls.push({ objectId: command.params.objectId as string, pressId: args?.[0]?.value })
              }
              return { result: { type: "undefined" } }
            }
            if (command.method === "Runtime.releaseObject") {
              released.push(command.params.objectId as string)
              return {}
            }
            return {}
          })
      } as unknown as ProtocolClient.Session
      const { page, state, target: parent } = yield* withPage()
      Object.assign(parent, { page })
      state.targets.set(parent.session, parent)
      state.targetsById.set("T1", parent)
      const mainFrame = state.frames.get("T1")!
      const childFrame = Tree.addFrame(state, "child", mainFrame, parent)
      const childTarget: State.TargetEntry = {
        ...parent,
        kind: "iframe",
        targetId: "child",
        session: childSession,
        frame: childFrame,
        page,
        configured: true
      }
      childFrame.owner = childTarget
      state.targets.set(childSession, childTarget)
      state.targetsById.set("child", childTarget)
      const childDoc = Tree.commit(
        state,
        childFrame,
        { loaderId: "child-doc", url: "https://child.test/", origin: "https://child.test" },
        () => ({ _tag: "InitialBlank" }),
        undefined,
        "test"
      )
      childDoc.realms.add(Tree.addRealm(state, {
        uniqueId: "child-utility",
        contextId: 2,
        target: childTarget,
        frame: childFrame,
        world: CdpInput.utilityWorld,
        origin: "https://child.test"
      }))
      const subFrame = Tree.addFrame(state, "child-sub", childFrame, childTarget)
      const subDoc = Tree.commit(
        state,
        subFrame,
        { loaderId: "sub-doc", url: "https://child.test/sub", origin: "https://child.test" },
        () => ({ _tag: "InitialBlank" }),
        undefined,
        "test"
      )
      subDoc.realms.add(Tree.addRealm(state, {
        uniqueId: "sub-utility",
        contextId: 3,
        target: childTarget,
        frame: subFrame,
        world: CdpInput.utilityWorld,
        origin: "https://child.test"
      }))
      yield* state.buffer.flush

      const childInputFrame: Adapter.InputFrame = {
        frame: childFrame.id,
        matrix: Matrix.translation(10, 20),
        path: [{ frame: childFrame.id, matrix: Matrix.translation(10, 20) }]
      }
      // Primary press at (40.7, 50.9) followed by secondary button press: keeps the primary press point and id
      yield* CdpInput.dispatchInput(
        state,
        page.id,
        [
          { _tag: "Mouse", type: "down", x: 40.7, y: 50.9, button: "left", buttons: 1, clickCount: 1, modifiers },
          { _tag: "Mouse", type: "down", x: 99, y: 99, button: "right", buttons: 3, clickCount: 1, modifiers }
        ],
        childInputFrame,
        [childFrame.id]
      )
      const firstPress = state.pressedAt.get(page.id)
      assert.isDefined(firstPress)
      assert.strictEqual(firstPress!.x, 40.7)
      assert.strictEqual(firstPress!.y, 50.9)
      assert.strictEqual(firstPress!.id, 1)
      assert.isFalse(firstPress!.watched)

      // First held move runs watchPressedShadowRoots with floor(press - captured + scroll) and checks subFrame too
      yield* CdpInput.dispatchInput(
        state,
        page.id,
        [{ _tag: "Mouse", type: "move", x: 60, y: 70, button: "left", buttons: 3, clickCount: 0, modifiers }],
        childInputFrame,
        [childFrame.id]
      )
      assert.deepStrictEqual(hitQueries, [{
        x: 130,
        y: 230,
        includeUserAgentShadowDOM: false,
        ignorePointerEventsNone: false
      }])
      assert.deepStrictEqual(resolvedCalls, [{ backendNodeId: 77, executionContextId: 3 }])
      assert.deepStrictEqual(watchCalls, [{ objectId: "hit-node-77", pressId: 1 }])
      assert.deepStrictEqual(released, ["hit-node-77"])
      assert.deepStrictEqual(evaluatedContexts.slice().sort(), [2, 3])
      assert.isTrue(state.pressedAt.get(page.id)?.watched)

      evaluatedContexts.length = 0
      // Second held move during the same press does not re-run watchPressedShadowRoots
      yield* CdpInput.dispatchInput(
        state,
        page.id,
        [{ _tag: "Mouse", type: "move", x: 65, y: 75, button: "left", buttons: 3, clickCount: 0, modifiers }],
        childInputFrame,
        [childFrame.id]
      )
      assert.deepStrictEqual(
        evaluatedContexts.slice().sort(),
        [2, 3],
        "the hit frame can start the drag on a later move"
      )
      assert.strictEqual(hitQueries.length, 1)

      // Releasing primary button (even while secondary stays held) clears pressedAt
      yield* CdpInput.dispatchInput(
        state,
        page.id,
        [{ _tag: "Mouse", type: "up", x: 65, y: 75, button: "left", buttons: 2, clickCount: 1, modifiers }],
        childInputFrame,
        [childFrame.id]
      )
      assert.isUndefined(state.pressedAt.get(page.id))

      // Fresh primary press gets a monotonic id and is cleared by releasePress
      yield* CdpInput.dispatchInput(
        state,
        page.id,
        [{ _tag: "Mouse", type: "down", x: 40, y: 50, button: "left", buttons: 3, clickCount: 1, modifiers }],
        childInputFrame,
        [childFrame.id]
      )
      assert.strictEqual(state.pressedAt.get(page.id)?.id, 2)
      assert.isFalse(state.pressedAt.get(page.id)?.watched)
      CdpInput.releasePress(state, page)
      assert.isUndefined(state.pressedAt.get(page.id))

      // endPage clears pressedAt too
      yield* CdpInput.dispatchInput(
        state,
        page.id,
        [
          { _tag: "Mouse", type: "up", x: 40, y: 50, button: "right", buttons: 0, clickCount: 1, modifiers },
          { _tag: "Mouse", type: "down", x: 40, y: 50, button: "left", buttons: 1, clickCount: 1, modifiers }
        ],
        childInputFrame,
        [childFrame.id]
      )
      assert.strictEqual(state.pressedAt.get(page.id)?.id, 3)
      Tree.endPage(state, page, new Target.PageClosed({ by: "command" }), "test")
      assert.isUndefined(state.pressedAt.get(page.id))
    }).pipe(Effect.scoped))

  it.effect("catches benign getNodeForLocation rejections while propagating NoReply and connectionLost", () =>
    Effect.gen(function*() {
      let mode: "rejected" | "noReply" | "connectionLost" = "rejected"
      const mainSession = {
        ...session,
        key: "main",
        send: (command: Protocol.Command<string, { readonly returnByValue?: boolean }, unknown>) =>
          Effect.suspend(() => {
            if (command.method === "Runtime.callFunctionOn") return Effect.succeed({ result: { type: "undefined" } })
            if (command.method === "Runtime.evaluate") {
              return Effect.succeed(
                command.params.returnByValue
                  ? { result: { type: "object", value: [0, 0] } }
                  : { result: { type: "object", subtype: "null" } }
              )
            }
            if (command.method === "DOM.getNodeForLocation") {
              if (mode === "rejected") {
                return Effect.fail(
                  new Protocol.ProtocolError({
                    reason: new Protocol.Rejected({
                      method: "DOM.getNodeForLocation",
                      reason: "NoSuchNode",
                      code: -32000,
                      description: "No node found at given location"
                    })
                  })
                )
              }
              if (mode === "noReply") {
                return Effect.fail(
                  new Protocol.ProtocolError({
                    reason: new Protocol.NoReply({
                      method: "DOM.getNodeForLocation",
                      timeout: Duration.seconds(1)
                    })
                  })
                )
              }
              return Effect.fail(
                new Protocol.ProtocolError({
                  reason: new Protocol.SessionEnded({ why: "connectionLost" })
                })
              )
            }
            return Effect.succeed({})
          })
      } as unknown as ProtocolClient.Session
      const { page, state, target } = yield* withPage(mainSession)
      Object.assign(target, { page })
      state.targets.set(mainSession, target)
      state.targetsById.set("T1", target)
      const mainFrame = state.frames.get("T1")!
      const doc = Tree.commit(
        state,
        mainFrame,
        { loaderId: "main-doc", url: "https://example.test/", origin: "https://example.test" },
        () => ({ _tag: "InitialBlank" }),
        undefined,
        "test"
      )
      doc.realms.add(Tree.addRealm(state, {
        uniqueId: "main-utility",
        contextId: 10,
        target,
        frame: mainFrame,
        world: CdpInput.utilityWorld,
        origin: "https://example.test"
      }))
      yield* state.buffer.flush

      // Rejected miss is benign and lets the held move proceed
      yield* CdpInput.dispatchInput(state, page.id, [
        { _tag: "Mouse", type: "down", x: 10, y: 10, button: "left", buttons: 1, clickCount: 1, modifiers },
        { _tag: "Mouse", type: "move", x: 30, y: 30, button: "left", buttons: 1, clickCount: 0, modifiers }
      ])
      assert.isTrue(state.pressedAt.get(page.id)?.watched)

      // NoReply deadline propagates without marking the press watched
      mode = "noReply"
      yield* CdpInput.dispatchInput(state, page.id, [
        { _tag: "Mouse", type: "up", x: 30, y: 30, button: "left", buttons: 0, clickCount: 1, modifiers },
        { _tag: "Mouse", type: "down", x: 10, y: 10, button: "left", buttons: 1, clickCount: 1, modifiers }
      ])
      const noReplyError = yield* CdpInput.dispatchInput(state, page.id, [
        { _tag: "Mouse", type: "move", x: 30, y: 30, button: "left", buttons: 1, clickCount: 0, modifiers }
      ]).pipe(Effect.flip)
      assert.strictEqual(noReplyError.reason._tag, "Protocol")
      if (noReplyError.reason._tag === "Protocol") {
        assert.strictEqual(noReplyError.reason.error.reason._tag, "NoReply")
      }
      assert.isFalse(state.pressedAt.get(page.id)?.watched)

      // ConnectionLost propagates instead of being swallowed
      mode = "connectionLost"
      const lostError = yield* CdpInput.dispatchInput(state, page.id, [
        { _tag: "Mouse", type: "move", x: 30, y: 30, button: "left", buttons: 1, clickCount: 0, modifiers }
      ]).pipe(Effect.flip)
      assert.strictEqual(lostError.reason._tag, "Protocol")
      if (lostError.reason._tag === "Protocol") {
        assert.strictEqual(lostError.reason.error.reason._tag, "SessionEnded")
        if (lostError.reason.error.reason._tag === "SessionEnded") {
          assert.strictEqual(lostError.reason.error.reason.why, "connectionLost")
        }
      }
    }).pipe(Effect.scoped))

  for (const arrival of ["inDrags", "inHeldAnnouncements"] as const) {
    it.effect(`dispatches dragEnter in the ClosedShadow fallback when dragIntercepted already arrived (${arrival})`, () =>
      withProtocolScheduler((drain) =>
        Effect.gen(function*() {
          const moved = yield* Deferred.make<void>()
          const moveReply = yield* Deferred.make<unknown, Protocol.ProtocolError>()
          const parentInput: Array<{ readonly type: string; readonly x: number; readonly y: number }> = []
          const childInput: Array<string> = []
          const mainSession = {
            ...session,
            key: "main",
            send: (
              command: Protocol.Command<
                string,
                { readonly type?: string; readonly x?: number; readonly y?: number; readonly returnByValue?: boolean },
                unknown
              >
            ) =>
              Effect.sync(() => {
                if (command.method === "Runtime.callFunctionOn") return { result: { type: "undefined" } }
                if (command.method === "Runtime.evaluate") {
                  return command.params.returnByValue
                    ? { result: { type: "object", value: [1, [100, 100, 200, 200]] } }
                    : { result: { type: "object", subtype: "null" } }
                }
                if (
                  command.params.type !== undefined && command.params.x !== undefined && command.params.y !== undefined
                ) {
                  parentInput.push({ type: command.params.type, x: command.params.x, y: command.params.y })
                }
                return {}
              })
          } as unknown as ProtocolClient.Session
          const childSession = {
            ...session,
            key: "child",
            send: (
              command: Protocol.Command<string, { readonly type?: string; readonly returnByValue?: boolean }, unknown>
            ) =>
              Effect.suspend(() => {
                if (command.method === "Runtime.callFunctionOn") {
                  return Effect.succeed({ result: { type: "undefined" } })
                }
                if (command.method === "Runtime.evaluate") {
                  if (command.params.returnByValue) return Effect.succeed({ result: { type: "undefined" } })
                  return Effect.succeed({ result: { type: "object", objectId: "unwatched-closed-host" } })
                }
                if (command.method === "DOM.describeNode") {
                  return Effect.succeed({ node: { shadowRoots: [{ shadowRootType: "closed" }] } })
                }
                if (command.params.type !== undefined) childInput.push(command.params.type)
                if (command.method === "Input.dispatchMouseEvent" && command.params.type === "mouseMoved") {
                  Deferred.doneUnsafe(moved, Exit.void)
                  return Deferred.await(moveReply)
                }
                return Effect.succeed({})
              })
          } as unknown as ProtocolClient.Session
          const { page, state, target: parent } = yield* withPage(mainSession)
          Object.assign(parent, { page })
          state.targets.set(mainSession, parent)
          state.targetsById.set("T1", parent)
          const mainFrame = state.frames.get("T1")!
          const mainDoc = Tree.commit(
            state,
            mainFrame,
            { loaderId: "main-doc", url: "https://example.test/", origin: "https://example.test" },
            () => ({ _tag: "InitialBlank" }),
            undefined,
            "test"
          )
          mainDoc.realms.add(Tree.addRealm(state, {
            uniqueId: "main-utility",
            contextId: 10,
            target: parent,
            frame: mainFrame,
            world: CdpInput.utilityWorld,
            origin: "https://example.test"
          }))
          const childFrame = Tree.addFrame(state, "child", mainFrame, parent)
          const child: State.TargetEntry = {
            ...parent,
            kind: "iframe",
            targetId: "child",
            session: childSession,
            frame: childFrame,
            page,
            configured: true
          }
          childFrame.owner = child
          state.targets.set(childSession, child)
          state.targetsById.set("child", child)
          const childDoc = Tree.commit(
            state,
            childFrame,
            { loaderId: "child-doc", url: "https://child.test/", origin: "https://child.test" },
            () => ({ _tag: "InitialBlank" }),
            undefined,
            "test"
          )
          childDoc.realms.add(Tree.addRealm(state, {
            uniqueId: "child-utility",
            contextId: 2,
            target: child,
            frame: childFrame,
            world: CdpInput.utilityWorld,
            origin: "https://child.test"
          }))
          state.pressedIn.set(page.id, [childFrame])
          state.pressedOn.set(page.id, { target: child, x: 100, y: 100 })
          if (arrival === "inHeldAnnouncements") {
            state.pendingDrag.set(page.id, { source: child, dead: false })
          }
          yield* state.buffer.flush

          const handlers = CdpInput.register(Kit.handlers<State.Event>())
          // Frameless held move leaves the captured iframe and lands at (20, 20) on the parent
          const move = yield* CdpInput.dispatchInput(state, page.id, [{
            _tag: "Mouse",
            type: "move",
            x: 20,
            y: 20,
            button: "left",
            buttons: 1,
            clickCount: 0,
            modifiers
          }]).pipe(Effect.forkChild)
          yield* drain
          yield* Deferred.await(moved)
          handlers.apply("Input.dragIntercepted", { data: { items: [], dragOperationsMask: 1 } }, {
            state,
            target: parent,
            received: 1
          })
          yield* state.buffer.flush
          if (arrival === "inHeldAnnouncements") {
            assert.strictEqual(state.pendingDrag.get(page.id)?.holding?.length, 1)
          }
          Deferred.doneUnsafe(moveReply, Exit.succeed({}))
          yield* drain
          yield* Fiber.join(move)
          yield* drain

          assert.isUndefined(state.pendingDrag.get(page.id))
          assert.strictEqual(state.drags.get(page.id)?.source, child)
          assert.isTrue(state.drags.get(page.id)?.entered)
          assert.deepStrictEqual(childInput, ["mouseMoved"])
          assert.deepStrictEqual(parentInput, [{ type: "dragEnter", x: 20, y: 20 }])
        }).pipe(Effect.scoped)
      ))
  }

  it.effect("evicts pressedAt lazily in pressTarget when the captured session is gone without hit-testing the parent", () =>
    Effect.gen(function*() {
      const parentHitTests: Array<unknown> = []
      const mainSession = {
        ...session,
        key: "main",
        send: (command: Protocol.Command<string, { readonly returnByValue?: boolean }, unknown>) =>
          Effect.sync(() => {
            if (command.method === "Runtime.callFunctionOn") return { result: { type: "undefined" } }
            if (command.method === "Runtime.evaluate") {
              return command.params.returnByValue
                ? { result: { type: "object", value: [0, 0] } }
                : { result: { type: "object", subtype: "null" } }
            }
            if (command.method === "DOM.getNodeForLocation") {
              parentHitTests.push(command.params)
              return { backendNodeId: 1, frameId: "T1" }
            }
            return {}
          })
      } as unknown as ProtocolClient.Session
      const childSession = { ...session, key: "child" } as ProtocolClient.Session
      const { page, state, target: parent } = yield* withPage(mainSession)
      Object.assign(parent, { page })
      state.targets.set(mainSession, parent)
      state.targetsById.set("T1", parent)
      const mainFrame = state.frames.get("T1")!
      const mainDoc = Tree.commit(
        state,
        mainFrame,
        { loaderId: "main-doc", url: "https://example.test/", origin: "https://example.test" },
        () => ({ _tag: "InitialBlank" }),
        undefined,
        "test"
      )
      mainDoc.realms.add(Tree.addRealm(state, {
        uniqueId: "main-utility",
        contextId: 10,
        target: parent,
        frame: mainFrame,
        world: CdpInput.utilityWorld,
        origin: "https://example.test"
      }))
      const childFrame = Tree.addFrame(state, "child", mainFrame, parent)
      const child: State.TargetEntry = {
        ...parent,
        kind: "iframe",
        targetId: "child",
        session: childSession,
        frame: childFrame,
        page,
        configured: true
      }
      childFrame.owner = child
      // Simulate a stale pressedOn entry whose target was already removed from state.targets
      state.pressedOn.set(page.id, { target: child, x: 100, y: 100 })
      state.pressedAt.set(page.id, { x: 120, y: 130, id: 1, watched: false })
      state.heldButtons.set(page.id, 1)
      yield* state.buffer.flush

      yield* CdpInput.dispatchInput(
        state,
        page.id,
        [{ _tag: "Mouse", type: "move", x: 20, y: 20, button: "left", buttons: 1, clickCount: 0, modifiers }],
        { frame: page.id, matrix: Matrix.translation(0, 0), path: [] },
        [page.id]
      )
      assert.isFalse(state.pressedOn.has(page.id))
      assert.isFalse(state.pressedAt.has(page.id))
      assert.deepStrictEqual(parentHitTests, [], "evicted press must not hit-test on the surviving parent session")
    }).pipe(Effect.scoped))

  it.effect("preserves pressedAt when an unrelated iframe crashes or detaches", () =>
    Effect.gen(function*() {
      const childASession = { ...session, key: "childA" } as ProtocolClient.Session
      const childBSession = { ...session, key: "childB" } as ProtocolClient.Session
      const { page, state, target: parent } = yield* withPage()
      Object.assign(parent, { page })
      state.targets.set(parent.session, parent)
      state.targetsById.set("T1", parent)
      const mainFrame = state.frames.get("T1")!

      const frameA = Tree.addFrame(state, "childA", mainFrame, parent)
      const childA: State.TargetEntry = {
        ...parent,
        kind: "iframe",
        targetId: "childA",
        session: childASession,
        frame: frameA,
        page,
        configured: true
      }
      frameA.owner = childA
      state.targets.set(childASession, childA)
      state.targetsById.set("childA", childA)

      const frameB = Tree.addFrame(state, "childB", mainFrame, parent)
      const childB: State.TargetEntry = {
        ...parent,
        kind: "iframe",
        targetId: "childB",
        session: childBSession,
        frame: frameB,
        page,
        configured: true
      }
      frameB.owner = childB
      state.targets.set(childBSession, childB)
      state.targetsById.set("childB", childB)

      const press: State.PressedAt = { x: 40, y: 50, id: 1, watched: false }
      state.pressedIn.set(page.id, [frameA])
      state.pressedOn.set(page.id, { target: childA, x: 10, y: 10 })
      state.pressedAt.set(page.id, press)

      const handlers = Targets.register(Kit.handlers<State.Event>())
      // Unrelated iframe crash preserves pressedOn and pressedAt
      handlers.apply("Inspector.targetCrashed", {}, { state, target: childB, received: 1 })
      assert.strictEqual(state.pressedOn.get(page.id)?.target, childA)
      assert.strictEqual(state.pressedAt.get(page.id), press)

      // Unrelated iframe detach preserves pressedOn and pressedAt
      Tree.removeFrame(state, frameB, new Target.FrameDetached({}), "cdp:Page.frameDetached")
      assert.strictEqual(state.pressedOn.get(page.id)?.target, childA)
      assert.strictEqual(state.pressedAt.get(page.id), press)
    }).pipe(Effect.scoped))
})

describe("CDP adopted out-of-process frames", () => {
  it.effect("keeps the adopted frame through target detach and re-attach", () =>
    Effect.gen(function*() {
      const fixture = yield* withPage()
      let child = { ...session, key: "child-1" } as ProtocolClient.Session
      const state = { ...fixture.state, control: { ...control, session: () => child } }
      const handlers = Targets.register(Kit.handlers<State.Event>())
      const attach = () =>
        handlers.apply("Target.attachedToTarget", {
          sessionId: child.key,
          waitingForDebugger: false,
          targetInfo: {
            targetId: "child",
            type: "iframe",
            title: "",
            url: "https://child.test/",
            attached: true,
            parentFrameId: "T1"
          }
        }, { state, target: fixture.target, received: 0 })
      attach()
      const frame = state.frames.get("child")!
      const adopted = state.targets.get(child)!
      assert.strictEqual(adopted.frame, frame)
      assert.strictEqual(adopted.event.target, adopted)
      assert.strictEqual(frame.owner, adopted)
      assert.strictEqual(state.navigables.get(frame.id), frame)
      assert.isTrue(state.frames.get("T1")!.children.has(frame))
      Targets.ended(state, child, new Protocol.SessionEnded({ why: "detached" }))
      assert.strictEqual(frame.owner, fixture.target)
      assert.strictEqual(state.frames.get("child"), frame)
      child = { ...session, key: "child-2" } as ProtocolClient.Session
      attach()
      const reattached = state.targets.get(child)!
      assert.strictEqual(reattached.frame, frame)
      assert.strictEqual(reattached.event.target, reattached)
      assert.strictEqual(frame.owner, reattached)
      yield* state.buffer.flush
      assert.deepStrictEqual(fixture.facts.filter((fact) => fact._tag === "FrameAdded"), [
        { _tag: "FrameAdded", frame: frame.id, parent: fixture.page.id, page: fixture.page.id }
      ])
    }).pipe(Effect.scoped))
})

describe("CDP viewport diagnostics", () => {
  it.effect("creates no execution world, so no realm appears in the adapter", () =>
    Effect.gen(function*() {
      const { state } = yield* withPage()
      const frame = state.frames.get("T1")!
      const document = Tree.commit(
        state,
        frame,
        { loaderId: "initial", url: "about:blank", origin: "://" },
        () => ({ _tag: "InitialBlank" }),
        undefined,
        "test"
      )
      const writes: Array<any> = []
      const tap = viewportTap(() => {})
      tap.inject = (message) => writes.push(JSON.parse(message))
      tap.receive(JSON.stringify({
        method: "Target.attachedToTarget",
        params: { sessionId: "S1", targetInfo: { targetId: "T1", type: "page" }, waitingForDebugger: false }
      }))
      tap.send(JSON.stringify({ id: 1, sessionId: "S1", method: "Emulation.clearDeviceMetricsOverride" }))
      tap.receive(JSON.stringify({ id: 1, result: {}, sessionId: "S1" }))
      assert.isAbove(writes.length, 0)
      // A world exists only if the probe asks for one or runs page code, which would announce a context.
      for (const command of writes) {
        assert.isFalse(
          command.method === "Page.createIsolatedWorld" || command.method.startsWith("Runtime."),
          command.method
        )
      }
      assert.strictEqual(document.realms.size, 0)
      assert.strictEqual(state.realms.size, 0)
    }).pipe(Effect.scoped))
})

describe("CDP operations during held fact delivery", () => {
  const documentRealm = Effect.fnUntraced(function*(wire: ProtocolClient.Session) {
    const { state, page, target } = yield* withPage(wire)
    const frame = state.frames.get("T1")!
    const document = Tree.commit(
      state,
      frame,
      { loaderId: "top", url: "about:blank", origin: "null" },
      () => ({ _tag: "InitialBlank" }),
      undefined,
      "initial frame tree"
    )
    const realm = Tree.addRealm(state, {
      uniqueId: "utility",
      contextId: 1,
      target,
      frame,
      world: CdpInput.utilityWorld,
      origin: "null"
    })
    document.realms.add(realm)
    yield* state.buffer.flush
    return { state, page, realm, document }
  })

  it.effect("keeps a destroyed realm's handles retired when delivery resumes", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const wire = {
          ...session,
          send: (command: { method: string }) =>
            Effect.succeed(
              command.method === "Runtime.callFunctionOn"
                ? { result: { type: "object", objectId: "object" } }
                : {}
            )
        } as unknown as ProtocolClient.Session
        const { state, realm } = yield* documentRealm(wire)
        const release = state.buffer.hold()
        const evaluating = yield* Evaluation.evaluate(state, realm.id, {
          functionDeclaration: "() => ({})",
          arguments: [],
          awaitPromise: true,
          result: "handle",
          userActivation: false,
          group: "handles"
        }).pipe(Effect.exit, Effect.forkChild)
        yield* drain
        assert.isUndefined(evaluating.pollUnsafe())
        Tree.removeRealm(state, realm, new Target.RealmDestroyed({}))
        release(() => {})
        yield* state.buffer.flush
        const result = yield* Fiber.join(evaluating)
        assert.strictEqual(state.handles.size, 0)
        assert.strictEqual(state.groups.size, 0)
        assert.isTrue(Exit.isFailure(result))
      })
    ).pipe(Effect.scoped))

  it.effect("refuses a realm lookup whose document was replaced during delivery", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const { state, document, realm } = yield* documentRealm(session)
        const release = state.buffer.hold()
        const finding = yield* Evaluation.realm(state, document.id, CdpInput.utilityWorld).pipe(
          Effect.exit,
          Effect.forkChild
        )
        yield* drain
        assert.isUndefined(finding.pollUnsafe())
        const url = "https://example.test"
        const navigation = Tree.startNavigation(state, document.frame, "next", url, "crossDocument", false, 0)
        Tree.removeRealm(state, realm, new Target.RealmDestroyed({}))
        Tree.commit(
          state,
          document.frame,
          { loaderId: "next", url, origin: url },
          () => ({ _tag: "Navigation", navigation: navigation.id }),
          navigation,
          "frame navigated"
        )
        release(() => {})
        yield* state.buffer.flush
        const result = yield* Fiber.join(finding)
        assert.isTrue(Exit.isFailure(result), "the requested document and realm have both ended")
      })
    ).pipe(Effect.scoped))

  it.effect("sends a drag's held move before waiting for delivery", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const commands: Array<string> = []
        const wire = {
          ...session,
          send: (command: { method: string }) =>
            Effect.sync(() => {
              commands.push(command.method)
              return command.method.startsWith("Runtime.")
                ? { result: { type: "undefined" } }
                : {}
            })
        } as unknown as ProtocolClient.Session
        const { state, page } = yield* documentRealm(wire)
        const release = state.buffer.hold()
        const input = Input.make()
        input.buttons.add("left")
        const moving = yield* CdpInput.dispatchInput(state, page.id, Input.move(input, { x: 20, y: 10 }, 1))
          .pipe(Effect.forkChild)
        yield* drain
        assert.include(commands, "Runtime.callFunctionOn")
        const moved = commands.includes("Input.dispatchMouseEvent")
        release(() => {})
        yield* state.buffer.flush
        yield* Fiber.join(moving)
        assert.isTrue(moved, "the drag listener must allow the move through before delivery")
      })
    ).pipe(Effect.scoped))

  it.effect("keeps an acknowledged click release out of recovery after delivery times out", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const sent: Array<string> = []
        const wire = {
          ...session,
          sendOrdered: (commands: ReadonlyArray<{ params: { type: string } }>, onWritten?: () => void) =>
            Effect.sync(() => {
              sent.push(...commands.map((command) => command.params.type))
              onWritten?.()
            })
        } as unknown as ProtocolClient.Session
        const { state, page } = yield* withPage(wire)
        const release = state.buffer.hold()
        const input = Input.make()
        const click = Input.click(input, { x: 10, y: 20 }, "left", 1)
        const clicking = yield* CdpInput.dispatchInput(state, page.id, click).pipe(
          Effect.provideService(Protocol.CommandTimeout, Duration.seconds(1)),
          Effect.flip,
          Effect.forkChild
        )
        yield* drain
        assert.deepStrictEqual(sent, ["mouseMoved", "mousePressed", "mouseReleased"])
        yield* TestClock.adjust("1 second")
        const error = yield* Fiber.join(clicking)
        Input.uncertain(input, error.message, click)
        release(() => {})
        yield* state.buffer.flush
        const releases: Array<Adapter.InputEvent> = []
        yield* Input.recover(input, (events) => Effect.sync(() => void releases.push(...events)))
        assert.deepStrictEqual(releases, [])
      })
    ).pipe(onTestClock, Effect.scoped))

  it.effect("disposes an already created context at timeout while other facts remain held", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const commands: Array<string> = []
        const wire = {
          ...session,
          send: (command: { method: string }) =>
            Effect.sync(() => {
              commands.push(command.method)
              return command.method === "Target.createBrowserContext" ? { browserContextId: "created" } : {}
            })
        } as unknown as ProtocolClient.Session
        const { state } = yield* withPage(wire)
        const adapter = BoundedAdapter.make({
          createUserContext: (options) => Contexts.createUserContext(state, options),
          removeUserContext: (id) => Contexts.removeUserContext(state, id)
        } as Adapter.AdapterConnection)
        const release = state.buffer.hold()
        const creating = yield* adapter.createUserContext({ proxy: Option.none(), acceptInsecureCerts: false }).pipe(
          Operation.named("Browser.newContext"),
          Deadline.within("1 second"),
          Effect.flip,
          Effect.forkChild
        )
        yield* drain
        assert.isTrue(state.contextsByCdp.has("created"))
        yield* TestClock.adjust("1 second")
        const error = yield* Fiber.join(creating)
        assert.isTrue(Deadline.isTimeout(error))
        yield* drain
        const disposed = commands.includes("Target.disposeBrowserContext")
        release(() => {})
        yield* state.buffer.flush
        yield* drain
        assert.include(commands, "Target.disposeBrowserContext")
        assert.isTrue(disposed, "the browser has already confirmed the creation and can dispose it")
      })
    ).pipe(onTestClock, Effect.scoped))

  it.effect("releases un-handed exception and result objects when a realm ends during delivery", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const released: Array<string> = []
        const wire = {
          ...session,
          send: (command: { method: string; params?: { objectId?: string } }) =>
            Effect.sync(() => {
              if (command.method === "Runtime.releaseObject" && command.params?.objectId !== undefined) {
                released.push(command.params.objectId)
              }
              return command.method === "Runtime.callFunctionOn"
                ? {
                  result: { type: "object", objectId: "res-obj" },
                  exceptionDetails: {
                    text: "Uncaught",
                    exception: { type: "object", objectId: "exc-obj", description: "Error: boom" }
                  }
                }
                : {}
            })
        } as unknown as ProtocolClient.Session
        const { state, realm } = yield* documentRealm(wire)
        const release = state.buffer.hold()
        const evaluating = yield* Evaluation.evaluate(state, realm.id, {
          functionDeclaration: "() => { throw new Error('boom') }",
          arguments: [],
          awaitPromise: true,
          result: "handle",
          userActivation: false,
          group: "handles"
        }).pipe(Effect.exit, Effect.forkChild)
        yield* drain
        assert.isUndefined(evaluating.pollUnsafe())
        Tree.removeRealm(state, realm, new Target.RealmDestroyed({}))
        release(() => {})
        yield* state.buffer.flush
        const result = yield* Fiber.join(evaluating)
        yield* drain
        assert.isTrue(Exit.isFailure(result))
        assert.strictEqual(state.handles.size, 0)
        assert.strictEqual(state.groups.size, 0)
        assert.sameMembers(released, ["res-obj", "exc-obj"])
      })
    ).pipe(Effect.scoped))

  it.effect("disposes an already created page at timeout while other facts remain held", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const commands: Array<string> = []
        let stateRef: State.State | undefined
        const wire = {
          ...session,
          drainObserved: Effect.void,
          send: (command: { method: string }) =>
            Effect.sync(() => {
              commands.push(command.method)
              if (command.method === "Target.createTarget" && stateRef !== undefined) {
                const context = stateRef.contexts.get(stateRef.defaultContext)!
                const target: State.TargetEntry = {
                  event: undefined as unknown as State.DispatchContext,
                  kind: "page",
                  targetId: "T2",
                  session: wire,
                  page: undefined,
                  frame: undefined,
                  url: "about:blank",
                  realm: undefined,
                  intercepts: "",
                  scripts: new Map(),
                  ended: false
                }
                target.event = State.dispatchContext(stateRef, target)
                const page: State.PageEntry = {
                  id: stateRef.ids.navigable(),
                  targetId: "T2",
                  context,
                  target,
                  ready: Deferred.makeUnsafe(),
                  treeRead: Deferred.makeUnsafe(),
                  rendererChecked: Deferred.makeUnsafe(),
                  closing: undefined,
                  closeRequested: undefined,
                  ended: false
                }
                Deferred.doneUnsafe(page.ready, Effect.void)
                Deferred.doneUnsafe(page.treeRead, Effect.void)
                Object.assign(target, { page })
                stateRef.targetsById.set("T2", target)
                stateRef.pages.set(page.id, page)
                return { targetId: "T2" }
              }
              return {}
            })
        } as unknown as ProtocolClient.Session
        const { state } = yield* withPage(wire)
        stateRef = state
        const adapter = BoundedAdapter.make({
          createPage: (contextId) => Contexts.createPage(state, contextId),
          closePage: (pageId, options) => Contexts.closePage(state, pageId, options)
        } as Adapter.AdapterConnection)
        const release = state.buffer.hold()
        const creating = yield* adapter.createPage(state.defaultContext).pipe(
          Operation.named("UserContext.newPage"),
          Deadline.within("1 second"),
          Effect.flip,
          Effect.forkChild
        )
        yield* drain
        assert.isTrue(state.targetsById.has("T2"))
        yield* TestClock.adjust("1 second")
        const error = yield* Fiber.join(creating)
        assert.isTrue(Deadline.isTimeout(error))
        yield* drain
        const closed = commands.includes("Target.closeTarget")
        release(() => {})
        yield* state.buffer.flush
        yield* drain
        assert.isTrue(closed, "the browser has already confirmed the page and can close it")
        assert.strictEqual(commands.filter((method) => method === "Target.closeTarget").length, 1)
      })
    ).pipe(onTestClock, Effect.scoped))

  it.effect("disposes an already created context when interrupted before deadline while other facts remain held", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const commands: Array<string> = []
        const wire = {
          ...session,
          send: (command: { method: string }) =>
            Effect.sync(() => {
              commands.push(command.method)
              return command.method === "Target.createBrowserContext" ? { browserContextId: "created" } : {}
            })
        } as unknown as ProtocolClient.Session
        const { state } = yield* withPage(wire)
        const adapter = BoundedAdapter.make({
          createUserContext: (options) => Contexts.createUserContext(state, options),
          removeUserContext: (id) => Contexts.removeUserContext(state, id)
        } as Adapter.AdapterConnection)
        const release = state.buffer.hold()
        const creating = yield* adapter.createUserContext({ proxy: Option.none(), acceptInsecureCerts: false }).pipe(
          Operation.named("Browser.newContext"),
          Deadline.within("10 seconds"),
          Effect.forkChild
        )
        yield* drain
        assert.isTrue(state.contextsByCdp.has("created"))
        yield* Fiber.interrupt(creating)
        yield* drain
        const disposed = commands.includes("Target.disposeBrowserContext")
        release(() => {})
        yield* state.buffer.flush
        yield* drain
        assert.isTrue(disposed, "interruption abandons the delivery wait and disposes the context immediately")
        assert.strictEqual(commands.filter((method) => method === "Target.disposeBrowserContext").length, 1)
      })
    ).pipe(onTestClock, Effect.scoped))

  it.effect("keeps a general-path balanced gesture out of recovery after delivery times out", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const sent: Array<string> = []
        const wire = {
          ...session,
          send: (command: { method: string; params?: { type?: string } }) =>
            Effect.sync(() => {
              sent.push(`${command.method}:${command.params?.type ?? ""}`)
              return {}
            })
        } as unknown as ProtocolClient.Session
        const { state, page } = yield* withPage(wire)
        const release = state.buffer.hold()
        const input = Input.make()
        input.keys.push({ key: "Control", code: "ControlLeft", text: undefined })
        const gesture = Input.click(input, { x: 10, y: 20 }, "left", 1, ["Shift"])
        const clicking = yield* CdpInput.dispatchInput(state, page.id, gesture).pipe(
          Effect.provideService(Protocol.CommandTimeout, Duration.seconds(1)),
          Effect.flip,
          Effect.forkChild
        )
        yield* drain
        assert.deepStrictEqual(sent, [
          "Input.dispatchKeyEvent:keyUp",
          "Input.dispatchKeyEvent:rawKeyDown",
          "Input.dispatchMouseEvent:mouseMoved",
          "Input.dispatchMouseEvent:mousePressed",
          "Input.dispatchMouseEvent:mouseReleased",
          "Input.dispatchKeyEvent:keyUp",
          "Input.dispatchKeyEvent:rawKeyDown"
        ])
        yield* TestClock.adjust("1 second")
        const error = yield* Fiber.join(clicking)
        Input.uncertain(input, error.message, gesture)
        release(() => {})
        yield* state.buffer.flush
        const releases: Array<Adapter.InputEvent> = []
        yield* Input.recover(input, (events) => Effect.sync(() => void releases.push(...events)))
        assert.deepStrictEqual(releases, [])
      })
    ).pipe(onTestClock, Effect.scoped))

  it.effect("still records recovery for an unclosed Mouse.hold after delivery times out", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const sent: Array<string> = []
        const wire = {
          ...session,
          send: (command: { method: string; params?: { type?: string } }) =>
            Effect.sync(() => {
              if (command.method === "Input.dispatchMouseEvent" && command.params?.type !== undefined) {
                sent.push(command.params.type)
              }
              return {}
            })
        } as unknown as ProtocolClient.Session
        const { state, page } = yield* withPage(wire)
        const release = state.buffer.hold()
        const input = Input.make()
        const hold = [Input.buttonDown(input, "left")]
        const holding = yield* CdpInput.dispatchInput(state, page.id, hold).pipe(
          Effect.provideService(Protocol.CommandTimeout, Duration.seconds(1)),
          Effect.flip,
          Effect.forkChild
        )
        yield* drain
        assert.deepStrictEqual(sent, ["mousePressed"])
        yield* TestClock.adjust("1 second")
        const error = yield* Fiber.join(holding)
        Input.uncertain(input, error.message, hold)
        release(() => {})
        yield* state.buffer.flush
        const releases: Array<Adapter.InputEvent> = []
        yield* Input.recover(input, (events) => Effect.sync(() => void releases.push(...events)))
        assert.strictEqual(releases.length, 1)
        assert.strictEqual(releases[0]?._tag, "Mouse")
        if (releases[0]?._tag === "Mouse") {
          assert.strictEqual(releases[0].type, "up")
          assert.strictEqual(releases[0].button, "left")
        }
      })
    ).pipe(onTestClock, Effect.scoped))

  it.effect("retires an exception handle if evaluation is interrupted while releasing its other result", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const allowRelease = yield* Deferred.make<void>()
        const released: Array<string> = []
        const wire = {
          ...session,
          send: (command: { method: string; params?: { objectId?: string } }) => {
            if (command.method === "Runtime.callFunctionOn") {
              return Effect.succeed({
                result: { type: "object", objectId: "result" },
                exceptionDetails: { text: "Uncaught", exception: { type: "object", objectId: "exception" } }
              })
            }
            const object = command.params?.objectId
            if (command.method === "Runtime.releaseObject" && object !== undefined) {
              released.push(object)
              return Deferred.await(allowRelease).pipe(Effect.as({}))
            }
            return Effect.succeed({})
          }
        } as unknown as ProtocolClient.Session
        const { state, realm } = yield* documentRealm(wire)
        const evaluating = yield* Evaluation.evaluate(state, realm.id, {
          functionDeclaration: "() => { throw new Error() }",
          arguments: [],
          awaitPromise: true,
          result: "handle",
          userActivation: false,
          group: "handles"
        }).pipe(Effect.forkChild)
        yield* drain
        assert.deepStrictEqual(released, ["result"])
        assert.isUndefined(evaluating.pollUnsafe())
        yield* Fiber.interrupt(evaluating)
        yield* Deferred.succeed(allowRelease, undefined)
        yield* drain
        assert.strictEqual(state.handles.size, 0)
        assert.strictEqual(state.groups.size, 0)
        assert.sameMembers(released, ["result", "exception"])
      })
    ).pipe(Effect.scoped))

  it.effect("sends an owed mouse release only once when its delivery wait also times out", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const sent: Array<string> = []
        const wire = {
          ...session,
          send: (command: { method: string; params?: { type?: string } }) =>
            Effect.sync(() => {
              if (command.method === "Input.dispatchMouseEvent" && command.params?.type !== undefined) {
                sent.push(command.params.type)
              }
              return {}
            })
        } as unknown as ProtocolClient.Session
        const { state, page } = yield* withPage(wire)
        const input = Input.make()
        const releaseFacts = state.buffer.hold()
        const dispatch = (events: ReadonlyArray<Adapter.InputEvent>) =>
          CdpInput.dispatchInput(state, page.id, events).pipe(
            Effect.provideService(Protocol.CommandTimeout, Duration.seconds(1))
          )
        const hold = [Input.buttonDown(input, "left")]
        const holding = yield* dispatch(hold).pipe(Effect.flip, Effect.forkChild)
        yield* drain
        yield* TestClock.adjust("1 second")
        Input.uncertain(input, (yield* Fiber.join(holding)).message, hold)
        const recovering = yield* Input.recover(input, dispatch).pipe(Effect.forkChild)
        yield* drain
        assert.deepStrictEqual(sent, ["mousePressed", "mouseReleased"])
        yield* TestClock.adjust("1 second")
        yield* Fiber.join(recovering)
        releaseFacts(() => {})
        yield* state.buffer.flush
        yield* Input.recover(input, dispatch)
        assert.deepStrictEqual(sent, ["mousePressed", "mouseReleased"])
      })
    ).pipe(onTestClock, Effect.scoped))

  it.effect("clears acknowledged Input.restore events on delivery timeout while keeping later owed events", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const sent: Array<string> = []
        const wire = {
          ...session,
          send: (command: { method: string; params?: { type?: string; code?: string } }) =>
            Effect.sync(() => {
              if (command.method === "Input.dispatchMouseEvent" && command.params?.type !== undefined) {
                sent.push(command.params.type)
              } else if (command.method === "Input.dispatchKeyEvent" && command.params?.type !== undefined) {
                sent.push(`${command.params.type}:${command.params.code ?? ""}`)
              }
              return {}
            })
        } as unknown as ProtocolClient.Session
        const { state, page } = yield* withPage(wire)
        const input = Input.make()
        input.keys.push({ key: "Control", code: "ControlLeft", text: undefined })
        const gesture = Input.click(input, { x: 10, y: 20 }, "left", 1, [])
        Input.uncertain(input, "failed click", gesture)
        const releaseFacts = state.buffer.hold()
        const dispatch = (events: ReadonlyArray<Adapter.InputEvent>) =>
          CdpInput.dispatchInput(state, page.id, events).pipe(
            Effect.provideService(Protocol.CommandTimeout, Duration.seconds(1))
          )
        yield* Input.restore(input, gesture, dispatch)
        yield* drain
        assert.deepStrictEqual(sent, ["mouseReleased", "rawKeyDown:ControlLeft"])
        Input.owe(input, "later release", [{ _tag: "Key", type: "up", key: "Shift", code: "ShiftLeft" }])
        yield* TestClock.adjust("1 second")
        yield* drain
        yield* Input.settle(input)
        assert.isTrue(Option.isSome(input.broken))
        if (Option.isSome(input.broken)) {
          assert.deepStrictEqual(input.broken.value.release, [
            { _tag: "Key", type: "up", key: "Shift", code: "ShiftLeft" }
          ])
        }
        releaseFacts(() => {})
        yield* state.buffer.flush
        const recovered = yield* Input.recover(input, dispatch)
        assert.isTrue(Option.isNone(recovered))
        assert.deepStrictEqual(sent, ["mouseReleased", "rawKeyDown:ControlLeft", "keyUp:ShiftLeft"])
      })
    ).pipe(onTestClock, Effect.scoped))

  it.effect("preserves Deadline.Timeout from acknowledged Input.recover inside an operation while clearing broken state", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const sent: Array<string> = []
        const wire = {
          ...session,
          send: (command: { method: string; params?: { type?: string } }) =>
            Effect.sync(() => {
              if (command.method === "Input.dispatchMouseEvent" && command.params?.type !== undefined) {
                sent.push(command.params.type)
              }
              return {}
            })
        } as unknown as ProtocolClient.Session
        const { state, page } = yield* withPage(wire)
        const adapter = BoundedAdapter.make({
          dispatchInput: (pageId, events, frame, lands) => CdpInput.dispatchInput(state, pageId, events, frame, lands)
        } as Adapter.AdapterConnection)
        const input = Input.make()
        const releaseFacts = state.buffer.hold()
        const hold = [Input.buttonDown(input, "left")]
        const holding = yield* CdpInput.dispatchInput(state, page.id, hold).pipe(
          Effect.provideService(Protocol.CommandTimeout, Duration.seconds(1)),
          Effect.flip,
          Effect.forkChild
        )
        yield* drain
        yield* TestClock.adjust("1 second")
        Input.uncertain(input, (yield* Fiber.join(holding)).message, hold)
        const recovering = yield* Input.recover(input, (events) => adapter.dispatchInput(page.id, events)).pipe(
          Operation.named("Mouse.click"),
          Deadline.within("1 second"),
          Effect.flip,
          Effect.forkChild
        )
        yield* drain
        assert.deepStrictEqual(sent, ["mousePressed", "mouseReleased"])
        yield* TestClock.adjust("1 second")
        const error = yield* Fiber.join(recovering)
        assert.isTrue(Deadline.isTimeout(error))
        assert.isTrue(Option.isNone(input.broken))
        releaseFacts(() => {})
        yield* state.buffer.flush
        const next = yield* Input.recover(input, (events) => adapter.dispatchInput(page.id, events)).pipe(
          Operation.named("Mouse.click"),
          Deadline.within("1 second")
        )
        assert.isTrue(Option.isNone(next))
        assert.deepStrictEqual(sent, ["mousePressed", "mouseReleased"])
      })
    ).pipe(onTestClock, Effect.scoped))

  for (const held of [false, true]) {
    it.effect(
      `leaves singleClick unacknowledged when dispatchInput succeeds (${held ? "after held fact flushes" : "unheld"})`,
      () =>
        withProtocolScheduler((drain) =>
          Effect.gen(function*() {
            const { state, page } = yield* withPage()
            const input = Input.make()
            const click = Input.click(input, { x: 10, y: 20 }, "left", 1)
            if (held) {
              const releaseFacts = state.buffer.hold()
              const dispatching = yield* CdpInput.dispatchInput(state, page.id, click).pipe(Effect.forkChild)
              yield* drain
              assert.isUndefined(dispatching.pollUnsafe())
              releaseFacts(() => {})
              yield* state.buffer.flush
              yield* Fiber.join(dispatching)
            } else {
              yield* CdpInput.dispatchInput(state, page.id, click)
            }
            assert.isFalse(Input.isAcknowledged(click))
            Input.uncertain(input, "rejected release", click)
            assert.isTrue(Option.isSome(input.broken))
          })
        ).pipe(Effect.scoped)
    )

    it.effect(
      `leaves general-path events unacknowledged when dispatchInput succeeds (${
        held ? "after held fact flushes" : "unheld"
      })`,
      () =>
        withProtocolScheduler((drain) =>
          Effect.gen(function*() {
            const { state, page } = yield* withPage()
            const input = Input.make()
            const press = Input.press(input, { key: "a", code: "KeyA", text: "a" })
            if (held) {
              const releaseFacts = state.buffer.hold()
              const dispatching = yield* CdpInput.dispatchInput(state, page.id, press).pipe(Effect.forkChild)
              yield* drain
              assert.isUndefined(dispatching.pollUnsafe())
              releaseFacts(() => {})
              yield* state.buffer.flush
              yield* Fiber.join(dispatching)
            } else {
              yield* CdpInput.dispatchInput(state, page.id, press)
            }
            assert.isFalse(Input.isAcknowledged(press))
            Input.uncertain(input, "rejected release", press)
            // Every event was answered, so none of what it pressed is owed
            assert.isTrue(Option.isNone(input.broken))
          })
        ).pipe(Effect.scoped)
    )
  }

  for (const path of ["singleClick", "general"] as const) {
    it.effect(`marks ${path} events acknowledged when post-dispatch delivery wait is interrupted`, () =>
      withProtocolScheduler((drain) =>
        Effect.gen(function*() {
          const { state, page } = yield* withPage()
          const releaseFacts = state.buffer.hold()
          const input = Input.make()
          const events = path === "singleClick"
            ? Input.click(input, { x: 10, y: 20 }, "left", 1)
            : Input.press(input, { key: "a", code: "KeyA", text: "a" })
          const dispatching = yield* CdpInput.dispatchInput(state, page.id, events).pipe(Effect.forkChild)
          yield* drain
          assert.isUndefined(dispatching.pollUnsafe())
          yield* Fiber.interrupt(dispatching)
          assert.isTrue(Input.isAcknowledged(events))
          Input.uncertain(input, "interrupted delivery wait", events)
          assert.isTrue(Option.isNone(input.broken))
          releaseFacts(() => {})
          yield* state.buffer.flush
        })
      ).pipe(Effect.scoped))
  }
})

describe("CDP click cleanup", () => {
  it.effect("keeps a captured child session ending as a protocol error while the page lives", () =>
    Effect.gen(function*() {
      const { state, page, target } = yield* withPage()
      const ended = new Protocol.ProtocolError({ reason: new Protocol.SessionEnded({ why: "detached" }) })
      const child: State.TargetEntry = {
        ...target,
        kind: "iframe",
        targetId: "child-target",
        // The child's session ends before the release is written
        session: {
          ...session,
          ended: Effect.void,
          send: () => Effect.fail(ended),
          sendOrdered: () => Effect.fail(ended)
        } as unknown as ProtocolClient.Session
      }
      state.targets.set(child.session, child)
      state.pressedOn.set(page.id, { target: child, x: 0, y: 0 })
      const error = yield* CdpInput.dispatchInput(
        state,
        page.id,
        [{
          _tag: "Mouse",
          type: "up",
          x: 10,
          y: 20,
          button: "left",
          buttons: 0,
          clickCount: 1,
          modifiers: { alt: false, control: false, meta: false, shift: false }
        }],
        undefined,
        []
      ).pipe(Effect.flip)
      assert.strictEqual(error.reason._tag, "Protocol")
      assert.isFalse(page.ended)
    }).pipe(Effect.scoped))

  it.effect("releases a successful press when interruption arrives before release dispatch", () =>
    Effect.gen(function*() {
      const sent: Array<string> = []
      let calls = 0
      const protocolSession = {
        ...session,
        sendOrdered: (
          commands: ReadonlyArray<Protocol.Command<string, { type: string }, void>>,
          onWritten?: () => void
        ) =>
          Effect.suspend(() => {
            calls++
            // The press has succeeded, but cancellation wins before the normal release can write.
            if (calls === 2) return Effect.interrupt
            sent.push(...commands.map((command) => command.params.type))
            onWritten?.()
            return Effect.void
          })
      } as unknown as ProtocolClient.Session
      const { state, page } = yield* withPage(protocolSession)
      const input = Input.make()
      const events = Input.click(input, { x: 10, y: 20 }, "left", 1)
      const exit = yield* CdpInput.dispatchInput(state, page.id, events).pipe(Effect.exit)
      assert(Exit.isFailure(exit))
      assert.isTrue(Cause.hasInterruptsOnly(exit.cause))
      // The release runs apart from the click; what the next gesture waits for is that it has finished
      Input.uncertain(input, "click", events)
      yield* Input.recover(input, () => Effect.void)
      assert.deepStrictEqual(sent, ["mouseMoved", "mousePressed", "mouseReleased"])
      assert.isTrue(Option.isNone(input.broken))
    }).pipe(Effect.scoped))

  it.effect("doesn't release again when interruption arrives after the release was written", () =>
    Effect.gen(function*() {
      const sent: Array<string> = []
      let calls = 0
      const protocolSession = {
        ...session,
        sendOrdered: (
          commands: ReadonlyArray<Protocol.Command<string, { type: string }, void>>,
          onWritten?: () => void
        ) =>
          Effect.suspend(() => {
            calls++
            sent.push(...commands.map((command) => command.params.type))
            onWritten?.()
            // The release has been written; cancellation arrives while its reply is outstanding.
            return calls === 2 ? Effect.interrupt : Effect.void
          })
      } as unknown as ProtocolClient.Session
      const { state, page } = yield* withPage(protocolSession)
      const input = Input.make()
      const events = Input.click(input, { x: 10, y: 20 }, "left", 1)
      const exit = yield* CdpInput.dispatchInput(state, page.id, events).pipe(Effect.exit)
      assert(Exit.isFailure(exit))
      assert.isTrue(Cause.hasInterruptsOnly(exit.cause))
      // The release runs apart from the click; what the next gesture waits for is that it has finished
      Input.uncertain(input, "click", events)
      yield* Input.recover(input, () => Effect.void)
      assert.deepStrictEqual(sent, ["mouseMoved", "mousePressed", "mouseReleased"])
      assert.isTrue(Option.isNone(input.broken))
    }).pipe(Effect.scoped))

  it.effect("overlaps move and first press of a multi-click sequence, then sends each release and later pair", () =>
    Effect.gen(function*() {
      const batches: Array<ReadonlyArray<string>> = []
      const protocolSession = {
        ...session,
        sendOrdered: (
          commands: ReadonlyArray<Protocol.Command<string, { type: string; clickCount?: number }, void>>,
          onWritten?: () => void
        ) =>
          Effect.sync(() => {
            batches.push(commands.map((command) => `${command.params.type}:${command.params.clickCount ?? 0}`))
            onWritten?.()
          })
      } as unknown as ProtocolClient.Session
      const { state, page } = yield* withPage(protocolSession)
      const input = Input.make()
      yield* CdpInput.dispatchInput(state, page.id, Input.click(input, { x: 10, y: 20 }, "left", 2))
      assert.deepStrictEqual(batches, [
        ["mouseMoved:0", "mousePressed:1"],
        ["mouseReleased:1"],
        ["mousePressed:2"],
        ["mouseReleased:2"]
      ])
    }).pipe(Effect.scoped))

  it.effect("does not dispatch a release when interrupted before the first click batch writes", () =>
    Effect.gen(function*() {
      const sent: Array<string> = []
      const protocolSession = {
        ...session,
        sendOrdered: (
          commands: ReadonlyArray<Protocol.Command<string, { type: string }, void>>,
          onWritten?: () => void
        ) =>
          Effect.suspend(() => {
            if (commands[0]?.params.type === "mouseMoved") return Effect.interrupt
            sent.push(...commands.map((command) => command.params.type))
            onWritten?.()
            return Effect.void
          })
      } as unknown as ProtocolClient.Session
      const { state, page } = yield* withPage(protocolSession)
      const input = Input.make()
      const events = Input.click(input, { x: 10, y: 20 }, "left", 2)
      const exit = yield* CdpInput.dispatchInput(state, page.id, events).pipe(Effect.exit)
      assert(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause))
      Input.uncertain(input, "dblclick", events)
      yield* Input.recover(input, (owed) => CdpInput.dispatchInput(state, page.id, owed))
      assert.deepStrictEqual(sent, [])
    }).pipe(Effect.scoped))

  it.effect("releases first press of a multi-click when interrupted before up(1) writes", () =>
    Effect.gen(function*() {
      const sent: Array<string> = []
      let calls = 0
      const protocolSession = {
        ...session,
        sendOrdered: (
          commands: ReadonlyArray<Protocol.Command<string, { type: string; clickCount?: number }, void>>,
          onWritten?: () => void
        ) =>
          Effect.suspend(() => {
            calls++
            if (calls === 2) return Effect.interrupt
            sent.push(...commands.map((command) => `${command.params.type}:${command.params.clickCount ?? 0}`))
            onWritten?.()
            return Effect.void
          })
      } as unknown as ProtocolClient.Session
      const { state, page } = yield* withPage(protocolSession)
      const input = Input.make()
      const events = Input.click(input, { x: 10, y: 20 }, "left", 2)
      const exit = yield* CdpInput.dispatchInput(state, page.id, events).pipe(Effect.exit)
      assert(Exit.isFailure(exit))
      assert.isTrue(Cause.hasInterruptsOnly(exit.cause))
      Input.uncertain(input, "dblclick", events)
      const recovered: Array<Adapter.InputEvent> = []
      yield* Input.recover(input, (release) => Effect.sync(() => void recovered.push(...release)))
      assert.deepStrictEqual(sent, ["mouseMoved:0", "mousePressed:1", "mouseReleased:1"])
      assert.deepStrictEqual(recovered, [])
      assert.isTrue(Option.isNone(input.broken))
    }).pipe(Effect.scoped))

  it.effect("settles cleanly without extra release when interrupted between completed up(1) and unwritten down(2)", () =>
    Effect.gen(function*() {
      const sent: Array<string> = []
      let calls = 0
      const protocolSession = {
        ...session,
        sendOrdered: (
          commands: ReadonlyArray<Protocol.Command<string, { type: string; clickCount?: number }, void>>,
          onWritten?: () => void
        ) =>
          Effect.suspend(() => {
            calls++
            if (calls === 3) return Effect.interrupt
            sent.push(...commands.map((command) => `${command.params.type}:${command.params.clickCount ?? 0}`))
            onWritten?.()
            return Effect.void
          })
      } as unknown as ProtocolClient.Session
      const { state, page } = yield* withPage(protocolSession)
      const input = Input.make()
      const events = Input.click(input, { x: 10, y: 20 }, "left", 2)
      const exit = yield* CdpInput.dispatchInput(state, page.id, events).pipe(Effect.exit)
      assert(Exit.isFailure(exit))
      assert.isTrue(Cause.hasInterruptsOnly(exit.cause))
      Input.uncertain(input, "dblclick", events)
      assert.isTrue(Option.isNone(input.broken))
      assert.deepStrictEqual(sent, ["mouseMoved:0", "mousePressed:1", "mouseReleased:1"])
    }).pipe(Effect.scoped))

  for (const stage of ["after down(2) writes", "before up(2) writes"] as const) {
    it.effect(`releases second press of a multi-click when interrupted ${stage}`, () =>
      Effect.gen(function*() {
        const sent: Array<string> = []
        let calls = 0
        const protocolSession = {
          ...session,
          sendOrdered: (
            commands: ReadonlyArray<Protocol.Command<string, { type: string; clickCount?: number }, void>>,
            onWritten?: () => void
          ) =>
            Effect.suspend(() => {
              calls++
              if (stage === "before up(2) writes" && calls === 4) return Effect.interrupt
              sent.push(...commands.map((command) => `${command.params.type}:${command.params.clickCount ?? 0}`))
              onWritten?.()
              if (stage === "after down(2) writes" && calls === 3) return Effect.interrupt
              return Effect.void
            })
        } as unknown as ProtocolClient.Session
        const { state, page } = yield* withPage(protocolSession)
        const input = Input.make()
        const events = Input.click(input, { x: 10, y: 20 }, "left", 2)
        const exit = yield* CdpInput.dispatchInput(state, page.id, events).pipe(Effect.exit)
        assert(Exit.isFailure(exit))
        assert.isTrue(Cause.hasInterruptsOnly(exit.cause))
        Input.uncertain(input, "dblclick", events)
        const recovered: Array<Adapter.InputEvent> = []
        yield* Input.recover(input, (release) => Effect.sync(() => void recovered.push(...release)))
        assert.deepStrictEqual(sent, [
          "mouseMoved:0",
          "mousePressed:1",
          "mouseReleased:1",
          "mousePressed:2",
          "mouseReleased:2"
        ])
        assert.deepStrictEqual(recovered, [])
        assert.isTrue(Option.isNone(input.broken))
      }).pipe(Effect.scoped))
  }

  it.effect("retries the second release with its click count when detached cleanup fails", () =>
    Effect.gen(function*() {
      const releases: Array<number> = []
      let attempts = 0
      const protocolSession = {
        ...session,
        sendOrdered: (
          commands: ReadonlyArray<Protocol.Command<string, { type: string; clickCount?: number }, void>>,
          onWritten?: () => void
        ) =>
          Effect.suspend(() => {
            for (const command of commands) {
              if (command.params.type !== "mouseReleased") continue
              if (command.params.clickCount === 2) {
                attempts++
                // The original action ends before its release writes. The detached release gets rejected.
                if (attempts === 1) return Effect.interrupt
                if (attempts === 2) {
                  onWritten?.()
                  return Effect.fail(
                    new Protocol.ProtocolError({
                      reason: new Protocol.Rejected({
                        method: command.method,
                        reason: "Unrecognized",
                        code: -32000,
                        description: "release rejected"
                      })
                    })
                  )
                }
              }
              releases.push(command.params.clickCount!)
            }
            onWritten?.()
            return Effect.void
          })
      } as unknown as ProtocolClient.Session
      const { state, page } = yield* withPage(protocolSession)
      const input = Input.make()
      const events = Input.click(input, { x: 10, y: 20 }, "left", 2)
      const exit = yield* CdpInput.dispatchInput(state, page.id, events).pipe(Effect.exit)
      assert(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause))
      Input.uncertain(input, "dblclick", events)
      yield* Input.recover(input, (owed) => CdpInput.dispatchInput(state, page.id, owed))
      assert.deepStrictEqual(releases, [1, 2])
      assert.isTrue(Option.isNone(input.broken))
    }).pipe(Effect.scoped))

  it.effect("doesn't release again and leaves input uncertain when interrupted after up(2) writes", () =>
    Effect.gen(function*() {
      const sent: Array<string> = []
      let calls = 0
      const protocolSession = {
        ...session,
        sendOrdered: (
          commands: ReadonlyArray<Protocol.Command<string, { type: string; clickCount?: number }, void>>,
          onWritten?: () => void
        ) =>
          Effect.suspend(() => {
            calls++
            sent.push(...commands.map((command) => `${command.params.type}:${command.params.clickCount ?? 0}`))
            onWritten?.()
            return calls === 4 ? Effect.interrupt : Effect.void
          })
      } as unknown as ProtocolClient.Session
      const { state, page } = yield* withPage(protocolSession)
      const input = Input.make()
      const events = Input.click(input, { x: 10, y: 20 }, "left", 2)
      const exit = yield* CdpInput.dispatchInput(state, page.id, events).pipe(Effect.exit)
      assert(Exit.isFailure(exit))
      assert.isTrue(Cause.hasInterruptsOnly(exit.cause))
      Input.uncertain(input, "dblclick", events)
      assert.isTrue(Option.isSome(input.broken))
      assert.deepStrictEqual(sent, [
        "mouseMoved:0",
        "mousePressed:1",
        "mouseReleased:1",
        "mousePressed:2",
        "mouseReleased:2"
      ])
    }).pipe(Effect.scoped))

  it.effect("retries the second release with its click count when a written up(2) loses its reply", () =>
    Effect.gen(function*() {
      const sent: Array<string> = []
      let calls = 0
      const protocolSession = {
        ...session,
        sendOrdered: (
          commands: ReadonlyArray<Protocol.Command<string, { type: string; clickCount?: number }, void>>,
          onWritten?: () => void
        ) =>
          Effect.suspend(() => {
            calls++
            sent.push(...commands.map((command) => `${command.params.type}:${command.params.clickCount ?? 0}`))
            onWritten?.()
            if (calls === 4) {
              return Effect.fail(
                new Protocol.ProtocolError({
                  reason: new Protocol.NoReply({ method: commands[0]!.method, timeout: Duration.zero })
                })
              )
            }
            return Effect.void
          })
      } as unknown as ProtocolClient.Session
      const { state, page } = yield* withPage(protocolSession)
      const input = Input.make()
      const events = Input.click(input, { x: 10, y: 20 }, "left", 2)
      const exit = yield* CdpInput.dispatchInput(state, page.id, events).pipe(Effect.exit)
      assert(Exit.isFailure(exit))
      assert.deepStrictEqual(sent, [
        "mouseMoved:0",
        "mousePressed:1",
        "mouseReleased:1",
        "mousePressed:2",
        "mouseReleased:2"
      ])
      Input.uncertain(input, "dblclick", events)
      assert.isTrue(Option.isSome(input.broken))
      yield* Input.recover(input, (owed) => CdpInput.dispatchInput(state, page.id, owed))
      assert.deepStrictEqual(sent, [
        "mouseMoved:0",
        "mousePressed:1",
        "mouseReleased:1",
        "mousePressed:2",
        "mouseReleased:2",
        "mouseReleased:2"
      ])
      assert.isTrue(Option.isNone(input.broken))
    }).pipe(Effect.scoped))

  it.effect("fails with Gone on SessionEnded after written up(1) of a double click and succeeds after written up(2)", () =>
    Effect.gen(function*() {
      const ended = new Protocol.ProtocolError({ reason: new Protocol.SessionEnded({ why: "detached" }) })
      for (const failAt of [2, 4] as const) {
        const sent: Array<string> = []
        let calls = 0
        const protocolSession = {
          ...session,
          sendOrdered: (
            commands: ReadonlyArray<Protocol.Command<string, { type: string; clickCount?: number }, void>>,
            onWritten?: () => void
          ) =>
            Effect.suspend(() => {
              calls++
              sent.push(...commands.map((command) => `${command.params.type}:${command.params.clickCount ?? 0}`))
              onWritten?.()
              return calls === failAt ? Effect.fail(ended) : Effect.void
            })
        } as unknown as ProtocolClient.Session
        const { state, page } = yield* withPage(protocolSession)
        const input = Input.make()
        const events = Input.click(input, { x: 10, y: 20 }, "left", 2)
        const exit = yield* CdpInput.dispatchInput(state, page.id, events).pipe(Effect.exit)
        if (failAt === 2) {
          assert(Exit.isFailure(exit))
          const error = Cause.squash(exit.cause) as Adapter.AdapterError
          assert.strictEqual(error.reason._tag, "Gone")
          assert.deepStrictEqual(sent, ["mouseMoved:0", "mousePressed:1", "mouseReleased:1"])
        } else {
          assert(Exit.isSuccess(exit))
          assert.deepStrictEqual(sent, [
            "mouseMoved:0",
            "mousePressed:1",
            "mouseReleased:1",
            "mousePressed:2",
            "mouseReleased:2"
          ])
        }
      }
    }).pipe(Effect.scoped))

  it.effect("tracks post-dispatch delivery wait and acknowledgment on multi-click", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const { state, page } = yield* withPage()
        const input = Input.make()
        const first = Input.click(input, { x: 10, y: 20 }, "left", 2)
        const releaseFirst = state.buffer.hold()
        const succeeding = yield* CdpInput.dispatchInput(state, page.id, first).pipe(Effect.forkChild)
        yield* drain
        assert.isUndefined(succeeding.pollUnsafe())
        releaseFirst(() => {})
        yield* state.buffer.flush
        yield* Fiber.join(succeeding)
        assert.isFalse(Input.isAcknowledged(first))

        const second = Input.click(input, { x: 10, y: 20 }, "left", 2)
        const releaseSecond = state.buffer.hold()
        const interrupted = yield* CdpInput.dispatchInput(state, page.id, second).pipe(Effect.forkChild)
        yield* drain
        assert.isUndefined(interrupted.pollUnsafe())
        yield* Fiber.interrupt(interrupted)
        assert.isTrue(Input.isAcknowledged(second))
        Input.uncertain(input, "interrupted delivery wait", second)
        assert.isTrue(Option.isNone(input.broken))
        releaseSecond(() => {})
        yield* state.buffer.flush
      })
    ).pipe(Effect.scoped))
})

// ── A redirect's headers ──

const origin = "http://127.0.0.1:8000"

/** A hop's request event; for a redirect, with the response that ended the hop before and whether it had ExtraInfo. */
const sent = (
  url: string,
  redirect?: { readonly from?: string; readonly location: string; readonly hasExtraInfo?: boolean }
) => ({
  requestId: "R1",
  loaderId: "L1",
  documentURL: `${origin}/`,
  request: { url, method: "GET", headers: { Accept: "*/*" } },
  timestamp: 0,
  wallTime: 0,
  initiator: { type: "script" },
  type: "Fetch",
  frameId: "T1",
  ...(redirect === undefined ? {} : {
    redirectHasExtraInfo: redirect.hasExtraInfo ?? true,
    redirectResponse: {
      url: `${origin}${redirect.from ?? "/redirect"}`,
      status: 302,
      statusText: "Found",
      headers: { Location: redirect.location },
      mimeType: "text/plain",
      protocol: "http/1.1"
    }
  })
})

describe("CDP history traversal correlation", () => {
  for (
    const terminal of [
      "restore",
      "replacement commit",
      "two competing starts",
      "traversal abort",
      "download",
      "frame detach"
    ] as const
  ) {
    it.effect(`settles a requestless traversal across a new navigation start on ${terminal}`, () =>
      Effect.gen(function*() {
        const { facts, state, target } = yield* withPage()
        const frame = Tree.addFrame(state, "C1", state.frames.get("T1")!, target)
        const handlers = Navigation.register(Network.register(Contexts.register(Kit.handlers<State.Event>())))
        const apply = (method: string, params: object) => handlers.apply(method, params, { state, target, received: 0 })
        const historyUrl = `${origin}/history`
        const replacementUrl = terminal === "download" ? historyUrl : `${origin}/replacement`
        const commit = (loaderId: string, url: string, type = "Navigation") =>
          apply("Page.frameNavigated", {
            frame: { id: frame.frameId, loaderId, url, securityOrigin: origin, mimeType: "text/html" },
            type
          })
        commit("cached", historyUrl)
        commit("active", `${origin}/active`)
        const expected = Kit.expect(state.ids, frame.expected, historyUrl, "traversal")
        apply("Page.frameStartedNavigating", {
          frameId: frame.frameId,
          loaderId: "traversal",
          url: historyUrl,
          navigationType: "historyDifferentDocument"
        })
        apply("Page.frameStartedNavigating", {
          frameId: frame.frameId,
          loaderId: "replacement",
          url: replacementUrl,
          navigationType: "differentDocument"
        })
        const replacement = frame.navigations.get("replacement")!
        const outcomes = () =>
          facts.flatMap((fact) => fact._tag === "NavigationEnded" && fact.navigation === expected ? [fact.outcome] : [])
        yield* state.buffer.flush
        assert.deepStrictEqual(outcomes(), [])
        assert.strictEqual(state.navigations.get("traversal")?.id, expected)
        const abort = () =>
          apply("Network.loadingFailed", {
            requestId: "traversal",
            timestamp: 0,
            type: "Document",
            errorText: "net::ERR_ABORTED"
          })
        if (terminal === "restore") {
          commit("cached", historyUrl, "BackForwardCacheRestore")
          yield* state.buffer.flush
          assert.deepStrictEqual(outcomes().map((outcome) => outcome._tag), ["Restored"])
          assert.strictEqual(state.navigations.get("replacement"), replacement)
        }
        if (terminal === "traversal abort") {
          abort()
          yield* state.buffer.flush
          assert.deepStrictEqual(outcomes(), [{ _tag: "Superseded", by: replacement.id }])
        }
        if (terminal === "frame detach") {
          apply("Page.frameDetached", { frameId: frame.frameId, reason: "remove" })
        } else if (terminal === "download") {
          apply("Browser.downloadWillBegin", {
            frameId: frame.frameId,
            guid: "replacement-download",
            url: replacementUrl,
            suggestedFilename: "file"
          })
        } else if (terminal === "two competing starts") {
          const url = `${origin}/final`
          apply("Page.frameStartedNavigating", {
            frameId: frame.frameId,
            loaderId: "final",
            url,
            navigationType: "differentDocument"
          })
          yield* state.buffer.flush
          assert.deepStrictEqual(outcomes(), [])
          commit("final", url)
        } else {
          commit("replacement", replacementUrl)
        }
        abort()
        yield* state.buffer.flush
        assert.deepStrictEqual(
          outcomes().map((outcome) => outcome._tag),
          terminal === "restore"
            ? ["Restored"]
            : terminal === "frame detach"
            ? []
            : ["Superseded"]
        )
        if (terminal !== "restore" && terminal !== "frame detach") {
          assert.deepStrictEqual(outcomes(), [{ _tag: "Superseded", by: replacement.id }])
        }
        if (terminal === "download") {
          assert.deepStrictEqual(
            facts.flatMap((fact) =>
              fact._tag === "NavigationEnded" && fact.navigation === replacement.id ? [fact.outcome._tag] : []
            ),
            ["Download"]
          )
        }
        if (terminal === "frame detach") {
          assert.isTrue(facts.some((fact) => fact._tag === "NavigableRemoved" && fact.navigable === frame.id))
        }
        assert.isEmpty(frame.navigations)
        assert.isEmpty(state.navigations)
      }).pipe(Effect.scoped))
  }
})

describe("CDP Page.navigate correlation", () => {
  const navigationHarness = Effect.fnUntraced(function*() {
    const commands = yield* Queue.unbounded<{
      readonly method: string
      readonly params: unknown
      readonly reply: Deferred.Deferred<unknown, Protocol.ProtocolError>
    }>()
    const { facts, page, state, target } = yield* withPage({
      ...session,
      drainObserved: Effect.void,
      send: Effect.fnUntraced(function*(command: Protocol.Command<string, unknown, unknown>) {
        const reply = yield* Deferred.make<unknown, Protocol.ProtocolError>()
        yield* Queue.offer(commands, { method: command.method, params: command.params, reply })
        return yield* Deferred.await(reply)
      })
    } as ProtocolClient.Session)
    const main = state.navigables.get(page.id)!
    const handlers = Navigation.register(Kit.handlers<State.Event>())
    const apply = (method: string, params: object) => handlers.apply(method, params, { state, target, received: 0 })
    const navigate = (url: string, frame = main, outcomeScope?: Scope.Scope) =>
      Navigation.navigate(state, frame.id, url, {
        referrer: Option.none(),
        referrerPolicy: Option.none(),
        outcomeScope
      }).pipe(Effect.forkScoped)
    const start = (frameId: string, loaderId: string, url: string) =>
      apply("Page.frameStartedNavigating", { frameId, loaderId, url, navigationType: "differentDocument" })
    const commit = (id: string, loaderId: string, url: string) =>
      apply("Page.frameNavigated", {
        frame: { id, loaderId, url, securityOrigin: "null", mimeType: "text/html" },
        type: "Navigation"
      })
    const outcome = (id: unknown) =>
      facts.flatMap((fact) => fact._tag === "NavigationEnded" && fact.navigation === id ? [fact.outcome] : [])[0]
    return { facts, state, main, target, commands, navigate, apply, start, commit, outcome }
  })

  it.effect("uses the reply loader after the browser has already committed a rewritten URL", () =>
    Effect.gen(function*() {
      const { facts, state, commands, navigate, start, commit, outcome } = yield* navigationHarness()
      const goto = yield* navigate("chrome://version")
      const { reply } = yield* Queue.take(commands)
      start("T1", "loader", "chrome://version/")
      commit("T1", "loader", "chrome://version/")
      yield* Deferred.succeed(reply, { frameId: "T1", loaderId: "loader" })
      const id = yield* Fiber.join(goto)
      yield* state.buffer.flush
      assert.deepStrictEqual(
        facts.flatMap((fact) => fact._tag === "NavigationStarted" ? [fact.navigation] : []),
        [id]
      )
      assert.strictEqual(outcome(id)?._tag, "Committed")
    }).pipe(Effect.scoped))

  it.effect("uses a frame's reply loader when the first event for it is a later commit", () =>
    Effect.gen(function*() {
      const { state, main, target, commands, navigate, commit, outcome } = yield* navigationHarness()
      const frame = Tree.addFrame(state, "child", main, target)
      const goto = yield* navigate(`${origin}/requested`, frame)
      const { params, reply } = yield* Queue.take(commands)
      assert.deepStrictEqual(params, { frameId: "child", url: `${origin}/requested` })
      yield* Deferred.succeed(reply, { frameId: "child", loaderId: "loader" })
      const id = yield* Fiber.join(goto)
      commit("child", "loader", `${origin}/actual`)
      yield* state.buffer.flush
      assert.strictEqual(outcome(id)?._tag, "Committed")
    }).pipe(Effect.scoped))

  it.effect("matches concurrent same-URL commands to their own loaders when replies reverse start order", () =>
    Effect.gen(function*() {
      const { state, commands, navigate, start, commit, outcome } = yield* navigationHarness()
      const url = `${origin}/same`
      const first = yield* navigate(url)
      const firstCommand = yield* Queue.take(commands)
      const second = yield* navigate(url)
      const secondCommand = yield* Queue.take(commands)
      // The start order differs from the command order. Chromium can acknowledge the winner before the loser.
      start("T1", "second", url)
      start("T1", "first", url)
      yield* Deferred.succeed(firstCommand.reply, { frameId: "T1", loaderId: "first" })
      const winner = yield* Fiber.join(first)
      yield* Deferred.succeed(secondCommand.reply, { frameId: "T1", loaderId: "second", errorText: "net::ERR_ABORTED" })
      const loser = yield* Fiber.join(second)
      commit("T1", "first", url)
      yield* state.buffer.flush
      assert.deepStrictEqual(outcome(loser), { _tag: "Superseded", by: winner })
      assert.strictEqual(outcome(winner)?._tag, "Committed")
    }).pipe(Effect.scoped))

  it.effect("keeps a goto's start from a reload of the same URL sent before that start arrived", () =>
    Effect.gen(function*() {
      const { state, main, commands, navigate, apply, start, commit, outcome } = yield* navigationHarness()
      const url = `${origin}/same`
      commit("T1", "current", url)
      const goto = yield* navigate(url)
      const gotoCommand = yield* Queue.take(commands)
      const reload = yield* Navigation.reload(state, main.id, { ignoreCache: false }).pipe(Effect.forkScoped)
      const reloadCommand = yield* Queue.take(commands)
      start("T1", "goto", url)
      apply("Page.frameStartedNavigating", { frameId: "T1", loaderId: "reload", url, navigationType: "reload" })
      yield* Deferred.succeed(gotoCommand.reply, { frameId: "T1", loaderId: "goto", errorText: "net::ERR_ABORTED" })
      yield* Deferred.succeed(reloadCommand.reply, {})
      const gotoId = yield* Fiber.join(goto)
      const reloadId = yield* Fiber.join(reload)
      commit("T1", "reload", url)
      yield* state.buffer.flush
      assert.deepStrictEqual(outcome(gotoId), { _tag: "Superseded", by: reloadId })
      assert.strictEqual(outcome(reloadId)?._tag, "Committed")
    }).pipe(Effect.scoped))

  it.effect("keeps a goto's start from a history move to the same URL sent before that start arrived", () =>
    Effect.gen(function*() {
      const { state, main, commands, navigate, apply, start, commit, outcome } = yield* navigationHarness()
      const url = `${origin}/same`
      commit("T1", "current", `${origin}/current`)
      const back = yield* Navigation.traverse(state, main.id, -1).pipe(Effect.forkScoped)
      const history = yield* Queue.take(commands)
      const goto = yield* navigate(url)
      const gotoCommand = yield* Queue.take(commands)
      const entry = (id: number, at: string) => ({ id, url: at, userTypedURL: at, title: "", transitionType: "typed" })
      yield* Deferred.succeed(history.reply, {
        currentIndex: 1,
        entries: [entry(1, url), entry(2, `${origin}/current`)]
      })
      const backCommand = yield* Queue.take(commands)
      start("T1", "goto", url)
      apply("Page.frameStartedNavigating", {
        frameId: "T1",
        loaderId: "back",
        url,
        navigationType: "historyDifferentDocument"
      })
      yield* Deferred.succeed(gotoCommand.reply, { frameId: "T1", loaderId: "goto", errorText: "net::ERR_ABORTED" })
      yield* Deferred.succeed(backCommand.reply, {})
      const gotoId = yield* Fiber.join(goto)
      const backId = Option.getOrThrow(yield* Fiber.join(back))
      commit("T1", "back", url)
      yield* state.buffer.flush
      assert.deepStrictEqual(outcome(gotoId), { _tag: "Superseded", by: backId })
      assert.strictEqual(outcome(backId)?._tag, "Committed")
    }).pipe(Effect.scoped))

  it.effect("keeps a loaderless goto's fragment start from a reload of the same URL", () =>
    Effect.gen(function*() {
      const { state, main, commands, navigate, apply, commit, outcome } = yield* navigationHarness()
      const url = `${origin}/page#anchor`
      commit("T1", "current", url)
      const goto = yield* navigate(url)
      const gotoCommand = yield* Queue.take(commands)
      const reload = yield* Navigation.reload(state, main.id, { ignoreCache: false }).pipe(Effect.forkScoped)
      const reloadCommand = yield* Queue.take(commands)
      apply("Page.frameStartedNavigating", { frameId: "T1", loaderId: "goto", url, navigationType: "sameDocument" })
      yield* Deferred.succeed(gotoCommand.reply, { frameId: "T1" })
      const gotoId = yield* Fiber.join(goto)
      apply("Page.frameStartedNavigating", { frameId: "T1", loaderId: "reload", url, navigationType: "reload" })
      apply("Page.navigatedWithinDocument", { frameId: "T1", url, navigationType: "fragment" })
      yield* Deferred.succeed(reloadCommand.reply, {})
      const reloadId = yield* Fiber.join(reload)
      commit("T1", "reload", url)
      yield* state.buffer.flush
      assert.strictEqual(outcome(gotoId)?._tag, "SameDocument")
      assert.strictEqual(outcome(reloadId)?._tag, "Committed")
    }).pipe(Effect.scoped))

  it.effect("keeps an interrupted goto's start from a reload of the same URL", () =>
    Effect.gen(function*() {
      const { state, main, commands, navigate, apply, start, commit, outcome } = yield* navigationHarness()
      const url = `${origin}/same`
      commit("T1", "current", url)
      const goto = yield* navigate(url)
      yield* Queue.take(commands)
      yield* Fiber.interrupt(goto)
      const reload = yield* Navigation.reload(state, main.id, { ignoreCache: false }).pipe(Effect.forkScoped)
      const reloadCommand = yield* Queue.take(commands)
      // Interrupting the caller doesn't cancel the navigation the browser was already asked for.
      start("T1", "goto", url)
      apply("Page.frameStartedNavigating", { frameId: "T1", loaderId: "reload", url, navigationType: "reload" })
      yield* Deferred.succeed(reloadCommand.reply, {})
      const reloadId = yield* Fiber.join(reload)
      commit("T1", "reload", url)
      yield* state.buffer.flush
      assert.strictEqual(outcome(reloadId)?._tag, "Committed")
    }).pipe(Effect.scoped))

  for (const ignoreCache of [false, true]) {
    for (const nextIgnoreCache of [false, true]) {
      const first = ignoreCache ? "reloadBypassingCache" : "reload"
      const next = nextIgnoreCache ? "reloadBypassingCache" : "reload"
      it.effect(`keeps an interrupted reload's successor registered (${first} then ${next})`, () =>
        Effect.gen(function*() {
          const { facts, state, main, commands, apply, commit, outcome } = yield* navigationHarness()
          const url = `${origin}/same`
          commit("T1", "current", url)
          const abandoned = yield* Navigation.reload(state, main.id, { ignoreCache }).pipe(Effect.forkScoped)
          const abandonedCommand = yield* Queue.take(commands)
          assert.isUndefined(abandoned.pollUnsafe())
          yield* Fiber.interrupt(abandoned)
          assert.isEmpty(main.expected.list)
          const reload = yield* Navigation.reload(state, main.id, { ignoreCache: nextIgnoreCache }).pipe(
            Effect.forkScoped
          )
          const reloadCommand = yield* Queue.take(commands)
          // Chromium can merge matching reloads into one start. With different modes, both starts arrive.
          apply("Page.frameStartedNavigating", { frameId: "T1", loaderId: "first", url, navigationType: first })
          yield* Deferred.succeed(abandonedCommand.reply, {})
          if (first !== next) {
            apply("Page.frameStartedNavigating", { frameId: "T1", loaderId: "next", url, navigationType: next })
          }
          yield* Deferred.succeed(reloadCommand.reply, {})
          const id = yield* Fiber.join(reload)
          commit("T1", first === next ? "first" : "next", url)
          yield* state.buffer.flush
          assert.strictEqual(outcome(id)?._tag, "Committed")
          const start = facts.find((fact) => fact._tag === "NavigationStarted" && fact.navigation === id)
          assert(start?._tag === "NavigationStarted")
          assert.strictEqual(start.initiatedAs, "reload")
          assert.isEmpty(main.expected.list)
        }).pipe(Effect.scoped))
    }
  }

  for (
    const { method, navigationType } of [
      { method: "Page.reload", navigationType: "reload" },
      { method: "Page.navigateToHistoryEntry", navigationType: "historyDifferentDocument" }
    ] as const
  ) {
    it.effect(`correlates the next start to its own command after a failed ${method}`, () =>
      Effect.gen(function*() {
        const { state, main, commands, apply, commit, outcome } = yield* navigationHarness()
        const url = `${origin}/same`
        const current = method === "Page.reload" ? url : `${origin}/current`
        commit("T1", "current", current)
        const entry = (id: number, at: string) => ({
          id,
          url: at,
          userTypedURL: at,
          title: "",
          transitionType: "typed"
        })
        const send = Effect.fnUntraced(function*() {
          const command = method === "Page.reload"
            ? Navigation.reload(state, main.id, { ignoreCache: false }).pipe(Effect.map(Option.some))
            : Navigation.traverse(state, main.id, -1)
          const fiber = yield* command.pipe(Effect.forkScoped)
          if (method === "Page.navigateToHistoryEntry") {
            const history = yield* Queue.take(commands)
            assert.strictEqual(history.method, "Page.getNavigationHistory")
            yield* Deferred.succeed(history.reply, { currentIndex: 1, entries: [entry(1, url), entry(2, current)] })
          }
          const { method: sent, reply } = yield* Queue.take(commands)
          assert.strictEqual(sent, method)
          return { fiber, reply }
        })

        const rejected = yield* send()
        yield* Deferred.fail(rejected.reply, crashedReply)
        assert.isTrue(Exit.isFailure(yield* Fiber.await(rejected.fiber)))

        const accepted = yield* send()
        apply("Page.frameStartedNavigating", { frameId: "T1", loaderId: "next", url, navigationType })
        yield* Deferred.succeed(accepted.reply, {})
        const id = Option.getOrThrow(yield* Fiber.join(accepted.fiber))
        commit("T1", "next", url)
        yield* state.buffer.flush
        assert.strictEqual(outcome(id)?._tag, "Committed")
        assert.isEmpty(main.expected.list)
      }).pipe(Effect.scoped))
  }

  it.effect("drops an acknowledged traversal's unused registration when its caller stops waiting", () =>
    Effect.gen(function*() {
      const { state, main, commands, apply, commit, outcome } = yield* navigationHarness()
      const url = `${origin}/previous`
      const current = `${origin}/current`
      commit("T1", "current", current)
      const entry = (id: number, at: string) => ({ id, url: at, userTypedURL: at, title: "", transitionType: "typed" })
      const traverse = Effect.fnUntraced(function*(outcomeScope: Scope.Scope) {
        const fiber = yield* Navigation.traverse(state, main.id, -1, { outcomeScope }).pipe(Effect.forkScoped)
        const history = yield* Queue.take(commands)
        assert.strictEqual(history.method, "Page.getNavigationHistory")
        yield* Deferred.succeed(history.reply, { currentIndex: 1, entries: [entry(1, url), entry(2, current)] })
        const command = yield* Queue.take(commands)
        assert.strictEqual(command.method, "Page.navigateToHistoryEntry")
        yield* Deferred.succeed(command.reply, {})
        return Option.getOrThrow(yield* Fiber.join(fiber))
      })

      const abandoned = yield* Scope.make()
      const oldId = yield* traverse(abandoned)
      assert.deepStrictEqual(main.expected.list.map(({ id }) => id), [oldId])
      yield* Scope.close(abandoned, Exit.void)

      const claimed = yield* Scope.make()
      const id = yield* traverse(claimed)
      apply("Page.frameStartedNavigating", {
        frameId: "T1",
        loaderId: "next",
        url,
        navigationType: "historyDifferentDocument"
      })
      yield* Scope.close(claimed, Exit.void)
      commit("T1", "next", url)
      yield* state.buffer.flush
      assert.isUndefined(outcome(oldId))
      assert.strictEqual(outcome(id)?._tag, "Committed")
      assert.isEmpty(main.expected.list)
    }).pipe(Effect.scoped))

  it.effect("drops an interrupted command so its URL cannot claim a subsequent start", () =>
    Effect.gen(function*() {
      const { state, main, commands, navigate, start } = yield* navigationHarness()
      const url = `${origin}/same`
      const abandoned = yield* navigate(url)
      yield* Queue.take(commands)
      yield* Fiber.interrupt(abandoned)
      const goto = yield* navigate(url)
      const { reply } = yield* Queue.take(commands)
      start("T1", "current", url)
      yield* Deferred.succeed(reply, { frameId: "T1", loaderId: "current" })
      assert.strictEqual(yield* Fiber.join(goto), state.navigations.get("current")?.id)
      assert.isEmpty(main.expected.list)
    }).pipe(Effect.scoped))

  for (const eventFirst of [true, false]) {
    it.effect(`settles a loaderless fragment navigation when the event arrives ${eventFirst ? "before" : "after"} the reply`, () =>
      Effect.gen(function*() {
        const { state, main, commands, navigate, apply, start, commit, outcome } = yield* navigationHarness()
        const url = `${origin}/page#anchor`
        commit("T1", "current", `${origin}/page`)
        const goto = yield* navigate(url)
        const { reply } = yield* Queue.take(commands)
        const fragment = () => apply("Page.navigatedWithinDocument", { frameId: "T1", url, navigationType: "fragment" })
        if (eventFirst) fragment()
        yield* Deferred.succeed(reply, { frameId: "T1" })
        const id = yield* Fiber.join(goto)
        if (!eventFirst) {
          start("T1", "unrelated", url)
          assert.notStrictEqual(state.navigations.get("unrelated")?.id, id)
          fragment()
        }
        yield* state.buffer.flush
        assert.strictEqual(outcome(id)?._tag, "SameDocument")
        assert.isEmpty(main.expectedSameDocument.list)
      }).pipe(Effect.scoped))
  }

  it.effect("reports a loaderless refusal without taking the cross-document start of another command", () =>
    Effect.gen(function*() {
      const { state, main, commands, navigate, start, commit, outcome } = yield* navigationHarness()
      const url = `${origin}/same`
      const refused = yield* navigate(url)
      const refusedCommand = yield* Queue.take(commands)
      const accepted = yield* navigate(url)
      const acceptedCommand = yield* Queue.take(commands)
      start("T1", "accepted", url)
      yield* Deferred.succeed(refusedCommand.reply, { frameId: "T1", errorText: "net::ERR_INVALID_URL" })
      const failedId = yield* Fiber.join(refused)
      assert.deepStrictEqual(outcome(failedId), {
        _tag: "Failed",
        error: "net::ERR_INVALID_URL",
        errorDocument: Option.none()
      })
      yield* Deferred.succeed(acceptedCommand.reply, { frameId: "T1", loaderId: "accepted" })
      const committedId = yield* Fiber.join(accepted)
      commit("T1", "accepted", url)
      yield* state.buffer.flush
      assert.strictEqual(outcome(committedId)?._tag, "Committed")
      assert.isEmpty(main.pendingNavigates)
      assert.isEmpty(main.expectedLoaders)
    }).pipe(Effect.scoped))

  it.effect("uses a frame's start when its session detaches before the reply", () =>
    Effect.gen(function*() {
      const { state, main, target, commands, navigate, start, commit, outcome } = yield* navigationHarness()
      const frame = Tree.addFrame(state, "child", main, target)
      const url = `${origin}/next`
      const goto = yield* navigate(url, frame)
      const { reply } = yield* Queue.take(commands)
      start("child", "next", url)
      yield* Deferred.fail(
        reply,
        new Protocol.ProtocolError({ reason: new Protocol.SessionEnded({ why: "detached" }) })
      )
      const id = yield* Fiber.join(goto)
      commit("child", "next", url)
      yield* state.buffer.flush
      assert.strictEqual(outcome(id)?._tag, "Committed")
      assert.isEmpty(frame.pendingNavigates)
    }).pipe(Effect.scoped))

  it.effect("releases loader reservations on start or frame removal and drops rejected commands", () =>
    Effect.gen(function*() {
      const { state, main, target, commands, navigate, start } = yield* navigationHarness()
      const frame = Tree.addFrame(state, "child", main, target)
      const url = `${origin}/page`
      const goto = yield* navigate(url, frame)
      const first = yield* Queue.take(commands)
      yield* Deferred.succeed(first.reply, { frameId: "child", loaderId: "first" })
      const id = yield* Fiber.join(goto)
      start("child", "first", url)
      assert.strictEqual(frame.navigations.get("first")?.id, id)
      assert.isEmpty(frame.expectedLoaders)

      const rejected = yield* navigate(url, frame)
      const second = yield* Queue.take(commands)
      yield* Deferred.fail(second.reply, crashedReply)
      assert.isTrue(Exit.isFailure(yield* Fiber.await(rejected)))
      assert.isEmpty(frame.pendingNavigates)

      const removed = yield* navigate(url, frame)
      const third = yield* Queue.take(commands)
      yield* Deferred.succeed(third.reply, { frameId: "child", loaderId: "unseen" })
      yield* Fiber.join(removed)
      assert.isTrue(frame.expectedLoaders.has("unseen"))
      Tree.removeFrame(state, frame, new Target.FrameDetached({}), "test")
      assert.isEmpty(frame.expectedLoaders)
    }).pipe(Effect.scoped))

  it.effect("forgets unused loader and same-document reservations when the caller stops waiting", () =>
    Effect.gen(function*() {
      const { main, commands, navigate } = yield* navigationHarness()
      const scope = yield* Scope.make()
      const goto = yield* navigate(`${origin}/page`, main, scope)
      const first = yield* Queue.take(commands)
      yield* Deferred.succeed(first.reply, { frameId: "T1", loaderId: "unseen" })
      yield* Fiber.join(goto)
      const fragment = yield* navigate(`${origin}/page#fragment`, main, scope)
      const second = yield* Queue.take(commands)
      yield* Deferred.succeed(second.reply, { frameId: "T1" })
      yield* Fiber.join(fragment)
      assert.isTrue(main.expectedLoaders.has("unseen"))
      assert.lengthOf(main.expectedSameDocument.list, 1)
      yield* Scope.close(scope, Exit.void)
      assert.isEmpty(main.expectedLoaders)
      assert.isEmpty(main.expectedSameDocument.list)
    }).pipe(Effect.scoped))
})

describe("CDP history traversals to one URL", () => {
  const sameUrlTraversal = Effect.fnUntraced(function*() {
    const url = `${origin}/same`
    const middle = `${origin}/middle`
    const entries = [
      { id: 13, url, userTypedURL: url, title: "first", transitionType: "typed" },
      { id: 15, url: middle, userTypedURL: middle, title: "middle", transitionType: "typed" },
      { id: 17, url, userTypedURL: url, title: "second", transitionType: "typed" }
    ]
    const sentEntries: Array<number> = []
    const protocolSession = {
      ...session,
      send: (command: Protocol.Command<string, unknown, unknown>) =>
        Effect.sync(() => {
          if (command.method === "Page.getNavigationHistory") return { currentIndex: 1, entries }
          if (command.method === "Page.navigateToHistoryEntry") {
            sentEntries.push((command.params as { readonly entryId: number }).entryId)
          }
          return {}
        })
    } as ProtocolClient.Session
    const { facts, page, state, target } = yield* withPage(protocolSession)
    const frame = state.navigables.get(page.id)!
    const handlers = Navigation.register(Evaluation.register(Kit.handlers<State.Event>()))
    const apply = (method: string, params: object) => handlers.apply(method, params, { state, target, received: 0 })
    const commit = (loaderId: string, at: string, type = "Navigation") =>
      apply("Page.frameNavigated", {
        frame: { id: frame.frameId, loaderId, url: at, securityOrigin: origin, mimeType: "text/html" },
        type
      })
    const context = (uniqueId: string, id: number) => {
      apply("Runtime.executionContextsCleared", {})
      apply("Runtime.executionContextCreated", {
        context: { id, origin, name: "", uniqueId, auxData: { frameId: frame.frameId, isDefault: true } }
      })
    }
    const start = (loaderId: string, at = url) => {
      apply("Page.frameStartedNavigating", {
        frameId: frame.frameId,
        loaderId,
        url: at,
        navigationType: "historyDifferentDocument"
      })
      return frame.navigations.get(loaderId)!.id
    }
    const outcomes = (navigation: unknown) =>
      facts.flatMap((fact) => fact._tag === "NavigationEnded" && fact.navigation === navigation ? [fact.outcome] : [])

    // History holds two documents at one URL with another between them, and the frame is back on the middle one.
    commit("first", url)
    context("first-realm", 2)
    commit("middle", middle)
    context("middle-realm", 3)
    commit("second", url)
    context("second-realm", 4)
    start("back-to-middle", middle)
    context("middle-realm", 3)
    commit("middle", middle, "BackForwardCacheRestore")
    const back = Option.getOrThrow(yield* Navigation.traverse(state, page.id, -1))
    assert.strictEqual(start("back"), back)
    return { back, commit, context, frame, outcomes, page, sentEntries, start, state, url }
  })

  it.effect("restores the newer traversal when it replaced an older one to the same URL before its commit", () =>
    Effect.gen(function*() {
      const { back, commit, context, frame, outcomes, page, sentEntries, start, state, url } = yield* sameUrlTraversal()
      // Both CDP commands name distinct entries before either restores. Chromium reannounces only the second realm.
      const forward = Option.getOrThrow(yield* Navigation.traverse(state, page.id, 1))
      assert.strictEqual(start("forward"), forward)
      assert.deepStrictEqual(sentEntries, [13, 17])
      context("second-realm", 4)
      commit("second", url, "BackForwardCacheRestore")
      yield* state.buffer.flush
      assert.deepStrictEqual(outcomes(back), [{ _tag: "Superseded", by: forward }])
      assert.deepStrictEqual(outcomes(forward), [{ _tag: "Restored", document: frame.document!.id }])
      assert.isEmpty(frame.navigations)
    }).pipe(Effect.scoped))

  it.effect("restores the older traversal when pageshow starts another traversal to the same URL", () =>
    Effect.gen(function*() {
      const { back, commit, context, frame, outcomes, sentEntries, start, state, url } = yield* sameUrlTraversal()
      context("first-realm", 2)
      const forward = start("forward")
      assert.deepStrictEqual(sentEntries, [13])
      commit("first", url, "BackForwardCacheRestore")
      const first = frame.document!.id
      yield* state.buffer.flush
      assert.deepStrictEqual(outcomes(back), [{ _tag: "Restored", document: first }])
      assert.deepStrictEqual(outcomes(forward), [])
      context("second-realm", 4)
      commit("second", url, "BackForwardCacheRestore")
      yield* state.buffer.flush
      assert.deepStrictEqual(outcomes(back), [{ _tag: "Restored", document: first }])
      assert.deepStrictEqual(outcomes(forward), [{ _tag: "Restored", document: frame.document!.id }])
      assert.isEmpty(frame.navigations)
    }).pipe(Effect.scoped))
})

describe("CDP history restores whose context names another traversal", () => {
  it.effect("restores the traversal to the restored URL when its context is reported after a newer start", () =>
    Effect.gen(function*() {
      const { facts, page, state, target } = yield* withPage()
      const frame = state.navigables.get(page.id)!
      const handlers = Navigation.register(Evaluation.register(Kit.handlers<State.Event>()))
      const apply = (method: string, params: object) => handlers.apply(method, params, { state, target, received: 0 })
      const [one, middle, two] = [`${origin}/one`, `${origin}/middle`, `${origin}/two`]
      const commit = (loaderId: string, at: string, type = "Navigation") =>
        apply("Page.frameNavigated", {
          frame: { id: frame.frameId, loaderId, url: at, securityOrigin: origin, mimeType: "text/html" },
          type
        })
      const context = (uniqueId: string, id: number) => {
        apply("Runtime.executionContextsCleared", {})
        apply("Runtime.executionContextCreated", {
          context: { id, origin, name: "", uniqueId, auxData: { frameId: frame.frameId, isDefault: true } }
        })
      }
      const start = (loaderId: string, at: string) =>
        apply("Page.frameStartedNavigating", {
          frameId: frame.frameId,
          loaderId,
          url: at,
          navigationType: "historyDifferentDocument"
        })
      const outcomes = (navigation: unknown) =>
        facts.flatMap((fact) => fact._tag === "NavigationEnded" && fact.navigation === navigation ? [fact.outcome] : [])
      commit("one", one)
      context("one-realm", 2)
      commit("middle", middle)
      context("middle-realm", 3)
      commit("two", two)
      context("two-realm", 4)
      start("back-to-middle", middle)
      context("middle-realm", 3)
      commit("middle", middle, "BackForwardCacheRestore")
      // Going back to the first URL starts, then going forward to the second starts before CDP reports the first
      // document's returning context and its restore
      const back = Kit.expect(state.ids, frame.expected, one, "traversal")
      start("back", one)
      const forward = Kit.expect(state.ids, frame.expected, two, "traversal")
      start("forward", two)
      context("one-realm", 2)
      commit("one", one, "BackForwardCacheRestore")
      const restoredOne = frame.document!.id
      yield* state.buffer.flush
      assert.deepStrictEqual(outcomes(back), [{ _tag: "Restored", document: restoredOne }])
      assert.deepStrictEqual(outcomes(forward), [])
      context("two-realm", 4)
      commit("two", two, "BackForwardCacheRestore")
      yield* state.buffer.flush
      assert.deepStrictEqual(outcomes(forward), [{ _tag: "Restored", document: frame.document!.id }])
      const realmDocuments = facts.flatMap((fact) =>
        fact._tag === "RealmAdded" && fact.kind._tag === "Window" ? [fact.kind.document] : []
      )
      assert.deepStrictEqual(realmDocuments.slice(-2), [restoredOne, frame.document!.id])
      assert.isEmpty(frame.navigations)
    }).pipe(Effect.scoped))
})

describe("CDP navigation failures without a request record", () => {
  it.effect("ignores a failure from another session with the navigation's loader id", () =>
    Effect.gen(function*() {
      const { state, target } = yield* withPage()
      const navigation = Tree.startNavigation(
        state,
        state.frames.get("T1")!,
        "L1",
        `${origin}/document`,
        "crossDocument",
        false,
        0
      )
      const other: State.TargetEntry = {
        ...target,
        targetId: "T2",
        session: { ...session, key: "S2" as Protocol.SessionKey }
      }
      const handlers = Network.register(Kit.handlers<State.Event>())
      handlers.apply("Network.loadingFailed", {
        requestId: "L1",
        timestamp: 0,
        type: "Document",
        errorText: "net::ERR_BLOCKED_BY_CSP"
      }, { state, target: other, received: 0 })
      assert.isFalse(navigation.ended)
      assert.isUndefined(navigation.failed)
    }))

  it.effect("does not reinterpret a retired request's late failure as an unreported document request", () =>
    Effect.gen(function*() {
      const { state, target } = yield* withPage()
      const navigation = Tree.startNavigation(
        state,
        state.frames.get("T1")!,
        "L1",
        `${origin}/document`,
        "crossDocument",
        false,
        0
      )
      const handlers = Network.register(Kit.handlers<State.Event>())
      const event = { state, target, received: 0 }
      handlers.apply("Network.requestWillBeSent", {
        ...sent(`${origin}/document`),
        requestId: "L1",
        type: "Document"
      }, event)
      handlers.apply("Network.loadingFailed", {
        requestId: "L1",
        timestamp: 0,
        type: "Document",
        errorText: "net::ERR_ABORTED",
        canceled: true
      }, event)
      assert.isFalse(navigation.ended)
      // The abort waits for navigation evidence while other finished requests fill the bounded request index.
      for (let i = 0; i < 1000; i++) {
        const requestId = `fetch-${i}`
        handlers.apply("Network.requestWillBeSent", {
          ...sent(`${origin}/data`),
          requestId,
          loaderId: ""
        }, event)
        handlers.apply("Network.loadingFinished", {
          requestId,
          timestamp: 1,
          encodedDataLength: 0
        }, event)
      }
      assert.isFalse(state.requests.has(State.requestKey(target, "L1")))
      handlers.apply("Network.loadingFailed", {
        requestId: "L1",
        timestamp: 2,
        type: "Document",
        errorText: "net::ERR_FAILED"
      }, event)
      assert.isFalse(navigation.ended)
      assert.strictEqual(navigation.failed, "net::ERR_ABORTED")
    }))
})

const received = (statusCode: number, headers: Record<string, string>) => ({
  requestId: "R1",
  blockedCookies: [],
  headers,
  statusCode
})

const sentAs = (headers: Record<string, string>) => ({ requestId: "R1", associatedCookies: [], headers })

const landedAs = (served?: { readonly hasExtraInfo: boolean; readonly fromDiskCache: boolean }) => ({
  requestId: "R1",
  loaderId: "L1",
  timestamp: 0,
  type: "Fetch",
  hasExtraInfo: served?.hasExtraInfo ?? true,
  frameId: "T1",
  response: {
    url: `${origin}/landed`,
    status: 200,
    statusText: "OK",
    headers: { "Content-Type": "text/plain" },
    mimeType: "text/plain",
    protocol: "http/1.1",
    ...(served === undefined ? {} : { fromDiskCache: served.fromDiskCache })
  }
})

const landed = landedAs()

describe("CdpAdapter headers of a document response", () => {
  const url = `${origin}/cookie`

  // A document response awaiting ExtraInfo, with its commit left to the caller.
  const pendingDocument = Effect.fnUntraced(function*(
    child = false,
    headers: Record<string, string> = { "content-type": "text/html" },
    beforeResponse?: (state: State.State, target: State.TargetEntry) => void,
    status = 200
  ) {
    const { facts, page, state, target: parentTarget } = yield* withPage()
    const frameId = child ? "C1" : "T1"
    const frame = child ? Tree.addFrame(state, frameId, state.frames.get("T1")!, parentTarget) : undefined
    const target: State.TargetEntry = child
      ? {
        ...parentTarget,
        kind: "iframe",
        targetId: "C1",
        session: { ...session, key: "S2" as Protocol.SessionKey },
        page,
        frame
      }
      : parentTarget
    if (frame !== undefined) {
      frame.owner = target
      state.targets.set(target.session, target)
      state.targetsById.set(target.targetId, target)
    }
    const handlers = Navigation.register(Network.register(Kit.handlers<State.Event>()))
    const event = { state, target, received: 0 }
    const apply = (method: string, params: unknown) => handlers.apply(method, params, event)
    apply("Page.frameStartedNavigating", { frameId, url, loaderId: "L1", navigationType: "differentDocument" })
    apply("Network.requestWillBeSent", {
      ...sent(url),
      frameId,
      requestId: "L1",
      documentURL: url,
      initiator: { type: "other" },
      type: "Document"
    })
    beforeResponse?.(state, target)
    apply("Network.responseReceived", {
      ...landed,
      frameId,
      requestId: "L1",
      type: "Document",
      response: { ...landed.response, url, headers, mimeType: "text/html", status }
    })
    const commit = () =>
      apply("Page.frameNavigated", {
        frame: {
          id: frameId,
          loaderId: "L1",
          url,
          domainAndRegistry: "",
          securityOrigin: origin,
          mimeType: "text/html",
          secureContextType: "InsecureScheme",
          crossOriginIsolatedContextType: "NotIsolated",
          gatedAPIFeatures: []
        },
        type: "Navigation"
      })
    yield* state.buffer.flush
    return { apply, commit, facts, page, state, target }
  })

  const committedAhead = Effect.fnUntraced(function*(outOfProcess = false) {
    const fixture = yield* pendingDocument()
    if (outOfProcess) fixture.state.frames.get("T1")!.owner = { ...fixture.target, targetId: "C1" }
    fixture.commit()
    fixture.apply("Page.loadEventFired", { timestamp: 0 })
    yield* fixture.state.buffer.flush
    return fixture
  })

  const tags = (facts: ReadonlyArray<{ readonly _tag: string }>) =>
    facts.map((fact) => fact._tag).filter((tag) =>
      tag === "ResponseReceived" || tag === "DocumentCommitted" || tag === "NavigationEnded" ||
      tag === "RequestFinished" || tag === "RequestFailed"
    )

  const responses = (facts: ReadonlyArray<Adapter.Fact>) =>
    facts.flatMap((fact) => fact._tag === "ResponseReceived" ? [fact.response] : [])

  for (const gesture of ["click", "press"] as const) {
    it.effect(`completes a ${gesture} that closes its own page while another page awaits response headers`, () =>
      withProtocolScheduler((drain) =>
        Effect.gen(function*() {
          const fixture = yield* pendingDocument()
          const written = yield* Deferred.make<void>()
          const reply = yield* Deferred.make<void, Protocol.ProtocolError>()
          const second: ProtocolClient.Session = {
            ...session,
            key: "S2" as Protocol.SessionKey,
            sendOrdered: (commands, onWritten) => {
              const terminal = commands.some((command) => {
                const type = (command.params as { readonly type?: string }).type
                return type === "mouseReleased" || type === "keyUp"
              })
              if (!terminal) return Effect.sync(() => onWritten?.())
              return Effect.sync(() => onWritten?.()).pipe(
                Effect.andThen(Deferred.succeed(written, undefined)),
                Effect.andThen(Deferred.await(reply))
              )
            }
          }
          const state = { ...fixture.state, control: { ...control, session: () => second } }
          Targets.register(Kit.handlers<State.Event>()).apply("Target.attachedToTarget", {
            sessionId: second.key,
            waitingForDebugger: false,
            targetInfo: { targetId: "T2", type: "page", title: "", url: "about:blank", attached: true }
          }, { state, target: undefined, received: 0 })
          const page = state.targets.get(second)!.page!
          yield* Deferred.succeed(page.ready, undefined)
          yield* Deferred.succeed(page.treeRead, undefined)
          yield* state.buffer.flush
          const input = Input.make()
          const events = gesture === "click"
            ? Input.click(input, { x: 10, y: 20 }, "left", 1)
            : Input.press(input, { key: "a", code: "KeyA", text: "a" })
          const dispatch = yield* CdpInput.dispatchInput(state, page.id, events).pipe(
            Effect.provideService(Protocol.CommandTimeout, Duration.seconds(1)),
            Effect.forkChild
          )
          yield* Deferred.await(written)
          fixture.commit()
          const reason = new Protocol.SessionEnded({ why: "detached" })
          Targets.ended(state, second, reason)
          yield* state.buffer.flush
          yield* Deferred.fail(reply, new Protocol.ProtocolError({ reason }))
          yield* drain
          assert.isTrue(page.ended)
          yield* TestClock.adjust("1 second")
          yield* Fiber.join(dispatch)
        })
      ).pipe(onTestClock, Effect.scoped))
  }

  it.effect("completes terminal input on SessionEnded before Targets.ended marks the page ended", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const fixture = yield* pendingDocument()
        const reason = new Protocol.SessionEnded({ why: "detached" })
        const second: ProtocolClient.Session = {
          ...session,
          key: "S2" as Protocol.SessionKey,
          sendOrdered: (commands, onWritten) => {
            const terminal = commands.some((command) => {
              const type = (command.params as { readonly type?: string }).type
              return type === "mouseReleased" || type === "keyUp"
            })
            return !terminal
              ? Effect.sync(() => onWritten?.())
              : Effect.sync(() => onWritten?.()).pipe(
                Effect.andThen(Effect.fail(new Protocol.ProtocolError({ reason })))
              )
          }
        }
        const state = { ...fixture.state, control: { ...control, session: () => second } }
        Targets.register(Kit.handlers<State.Event>()).apply("Target.attachedToTarget", {
          sessionId: second.key,
          waitingForDebugger: false,
          targetInfo: { targetId: "T2", type: "page", title: "", url: "about:blank", attached: true }
        }, { state, target: undefined, received: 0 })
        const page = state.targets.get(second)!.page!
        yield* Deferred.succeed(page.ready, undefined)
        yield* Deferred.succeed(page.treeRead, undefined)
        fixture.commit()
        yield* state.buffer.flush
        const input = Input.make()
        for (
          const events of [
            Input.click(input, { x: 10, y: 20 }, "left", 1),
            Input.press(input, { key: "a", code: "KeyA", text: "a" })
          ]
        ) {
          const dispatch = yield* CdpInput.dispatchInput(state, page.id, events).pipe(
            Effect.provideService(Protocol.CommandTimeout, Duration.seconds(1)),
            Effect.forkChild
          )
          yield* drain
          assert.isFalse(page.ended)
          const exit = dispatch.pollUnsafe()
          assert.isDefined(exit)
          assert.isTrue(Exit.isSuccess(exit))
        }
      })
    ).pipe(onTestClock, Effect.scoped))

  it.effect("delivers a page crash before ending its session while another page awaits response headers", () =>
    Effect.gen(function*() {
      const fixture = yield* pendingDocument()
      const second = { ...session, key: "S2" as Protocol.SessionKey }
      const deliveredAtEnd: Array<boolean> = []
      const crashDelivered = () =>
        fixture.facts.some((fact) => fact._tag === "NavigableRemoved" && fact.reason._tag === "PageCrashed")
      const state: State.State = {
        ...fixture.state,
        control: {
          ...control,
          session: () => second,
          end: (ended) => {
            if (ended === second) deliveredAtEnd.push(crashDelivered())
          }
        }
      }
      const handlers = Targets.register(Kit.handlers<State.Event>())
      handlers.apply("Target.attachedToTarget", {
        sessionId: second.key,
        waitingForDebugger: false,
        targetInfo: { targetId: "T2", type: "page", title: "", url: "about:blank", attached: true }
      }, { state, target: undefined, received: 0 })
      fixture.commit()
      yield* state.buffer.flush
      handlers.apply("Inspector.targetCrashed", {}, { state, target: state.targets.get(second)!, received: 0 })
      yield* state.buffer.flush
      fixture.apply("Network.requestWillBeSentExtraInfo", { ...sentAs({}), requestId: "L1" })
      fixture.apply("Network.responseReceivedExtraInfo", { ...received(200, {}), requestId: "L1" })
      yield* state.buffer.flush
      assert.isTrue(crashDelivered())
      assert.deepStrictEqual(deliveredAtEnd, [true])
    }).pipe(Effect.scoped))

  it.effect(
    "releases a crashed out-of-process frame's held document response and fails pending commands without ending its session",
    () =>
      Effect.gen(function*() {
        const fixture = yield* pendingDocument(true)
        const ends: Array<ProtocolClient.Session> = []
        const failedPending: Array<readonly [ProtocolClient.Session, string]> = []
        const state: State.State = {
          ...fixture.state,
          control: {
            ...control,
            end: (ended) => void ends.push(ended),
            failPending: (target, why) => void failedPending.push([target, why])
          }
        }
        fixture.commit()
        yield* state.buffer.flush
        assert.deepStrictEqual(tags(fixture.facts), [])
        Targets.register(Kit.handlers<State.Event>())
          .apply("Inspector.targetCrashed", {}, { state, target: fixture.target, received: 0 })
        yield* state.buffer.flush
        yield* Effect.yieldNow
        assert.deepStrictEqual(tags(fixture.facts), ["ResponseReceived", "DocumentCommitted", "NavigationEnded"])
        assert.deepStrictEqual(failedPending, [[fixture.target.session, "crashed"]])
        assert.deepStrictEqual(ends, [])
      }).pipe(Effect.scoped)
  )

  // Chromium can send a document response's ExtraInfo, with its `Set-Cookie`, after the document commits: seen on
  // macOS Chrome for Testing 155, where `responseReceivedExtraInfo` came 11 ms after `Page.frameNavigated`
  it.effect("gives a document its Set-Cookie when the ExtraInfo comes after the commit", () =>
    Effect.gen(function*() {
      const { apply, facts, state } = yield* committedAhead()
      // The commit and what follows it wait for the response
      assert.deepStrictEqual(tags(facts), [])
      apply("Network.requestWillBeSentExtraInfo", { ...sentAs({}), requestId: "L1" })
      apply("Network.responseReceivedExtraInfo", {
        ...received(200, { "content-type": "text/html", "set-cookie": "flavor=oat; Path=/" }),
        requestId: "L1"
      })
      yield* state.buffer.flush
      assert.deepStrictEqual(tags(facts), ["ResponseReceived", "DocumentCommitted", "NavigationEnded"])
      assert.strictEqual(responses(facts)[0]!.headers["set-cookie"], "flavor=oat; Path=/")
    }).pipe(Effect.scoped))

  it.effect("keeps a held document response and its commit waiting when its request fails", () =>
    Effect.gen(function*() {
      const { apply, facts, state } = yield* committedAhead()
      apply("Network.loadingFailed", { requestId: "L1", timestamp: 0, type: "Document", errorText: "net::ERR_ABORTED" })
      yield* state.buffer.flush
      assert.deepStrictEqual(tags(facts), [])
      apply("Network.responseReceivedExtraInfo", {
        ...received(200, { "content-type": "text/html", "set-cookie": "flavor=oat; Path=/" }),
        requestId: "L1"
      })
      yield* state.buffer.flush
      assert.deepStrictEqual(tags(facts), ["ResponseReceived", "RequestFailed", "DocumentCommitted", "NavigationEnded"])
      assert.strictEqual(responses(facts)[0]!.headers["set-cookie"], "flavor=oat; Path=/")
    }).pipe(Effect.scoped))

  it.effect("reports a held document response at once when its document commits in another session", () =>
    Effect.gen(function*() {
      // That session reports the ExtraInfo and the load's end, for a request it doesn't hold
      const { facts } = yield* committedAhead(true)
      assert.deepStrictEqual(tags(facts), ["ResponseReceived", "DocumentCommitted", "NavigationEnded"])
    }).pipe(Effect.scoped))

  const finished = { requestId: "L1", timestamp: 0, encodedDataLength: 20 }
  const reported = ["ResponseReceived", "RequestFinished", "DocumentCommitted", "NavigationEnded"]

  it.effect("holds a document response whose load finished before its commit until its ExtraInfo", () =>
    Effect.gen(function*() {
      const { apply, commit, facts, state } = yield* pendingDocument()
      apply("Network.loadingFinished", finished)
      commit()
      yield* state.buffer.flush
      assert.deepStrictEqual(tags(facts), [])
      apply("Network.responseReceivedExtraInfo", {
        ...received(200, { "content-type": "text/html", "set-cookie": "flavor=oat; Path=/" }),
        requestId: "L1"
      })
      yield* state.buffer.flush
      assert.deepStrictEqual(tags(facts), reported)
      assert.strictEqual(responses(facts)[0]!.headers["set-cookie"], "flavor=oat; Path=/")
    }).pipe(Effect.scoped))

  // As macOS Chrome for Testing 155 sent them, the ExtraInfo 7 ms and 16 ms after the load's end
  const repeated = [
    {
      name: "a field's three values in order",
      field: "x-dup",
      value: "v1, v2, v3",
      response: { "Content-Type": "text/html", "X-DUP": "v3", "X-Dup": "v1", "x-dup": "v2" },
      extra: {
        headers: { "Content-Type": "text/html", "X-DUP": "v3", "X-Dup": "v1", "x-dup": "v2" },
        headersText: "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nX-Dup: v1\r\nx-dup: v2\r\nX-DUP: v3\r\n\r\n"
      }
    },
    {
      name: "both Set-Cookie fields",
      field: "set-cookie",
      value: "a=b; Expires=Wed, 21 Oct 2037 07:28:00 GMT\nc=d",
      response: { "Content-Type": "text/html" },
      extra: {
        headers: { "Content-Type": "text/html", "Set-Cookie": "a=b; Expires=Wed, 21 Oct 2037 07:28:00 GMT\nc=d" },
        headersText:
          "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nSet-Cookie: a=b; Expires=Wed, 21 Oct 2037 07:28:00 GMT\r\nSet-Cookie: c=d\r\n\r\n"
      }
    }
  ]
  for (const { extra, field, name, response, value } of repeated) {
    for (const first of ["commit", "load"] as const) {
      it.effect(`gives a document ${name} when its ExtraInfo comes after the load's end, the ${first} first`, () =>
        Effect.gen(function*() {
          const { apply, commit, facts, state } = yield* pendingDocument(false, response)
          if (first === "commit") commit()
          apply("Network.loadingFinished", finished)
          if (first === "load") commit()
          apply("Network.responseReceivedExtraInfo", { ...received(200, {}), ...extra, requestId: "L1" })
          yield* state.buffer.flush
          assert.deepStrictEqual(tags(facts), reported)
          assert.strictEqual(responses(facts)[0]!.headers[field], value)
        }).pipe(Effect.scoped))
    }
  }

  // A reload's revalidation as macOS Chrome for Testing 155 sent it, the ExtraInfo 5 ms after the load's end
  it.effect("reports a revalidated document's 304 when its ExtraInfo comes after its load's end", () =>
    Effect.gen(function*() {
      const { apply, commit, facts, state } = yield* pendingDocument()
      commit()
      apply("Network.loadingFinished", finished)
      apply("Network.responseReceivedExtraInfo", {
        ...received(304, {}),
        headersText: "HTTP/1.1 304 Not Modified\r\n\r\n",
        requestId: "L1"
      })
      yield* state.buffer.flush
      assert.deepStrictEqual(tags(facts), reported)
      assert.strictEqual(responses(facts)[0]!.status, 304)
      assert.strictEqual(responses(facts)[0]!.statusText, "Not Modified")
    }).pipe(Effect.scoped))

  // The load's end doesn't end the wait, so whatever else ends has to
  const ends: ReadonlyArray<
    readonly [string, (fixture: Effect.Success<ReturnType<typeof pendingDocument>>) => void]
  > = [
    ["frame is removed", ({ apply }) => apply("Page.frameDetached", { frameId: "C1", reason: "remove" })],
    [
      "session ends",
      ({ state, target }) => Targets.ended(state, target.session, new Protocol.SessionEnded({ why: "detached" }))
    ],
    ["session loses events", ({ state, target }) => Targets.lost(state, target.session)],
    [
      "page ends",
      ({ page, state }) => Tree.endPage(state, page, new Target.PageClosed({ by: "script" }), "test page end")
    ],
    ["request is evicted", ({ state }) => {
      for (let i = 0; i < Retired.finishedRequests; i++) state.retire(`later ${i}`)
    }],
    ["frame moves to another session", ({ state, target }) => {
      const frame = state.frames.get("C1")!
      frame.owner = { ...target, session: { ...session, key: "S3" as Protocol.SessionKey } }
      Network.handOver(state, frame)
    }]
  ]
  for (const [end, apply] of ends) {
    it.effect(`releases a document response held past its load's end when its ${end}`, () =>
      Effect.gen(function*() {
        const fixture = yield* pendingDocument(true)
        const { commit, facts, state } = fixture
        commit()
        fixture.apply("Network.loadingFinished", finished)
        yield* state.buffer.flush
        assert.deepStrictEqual(tags(facts), [])
        apply(fixture)
        state.buffer.emit({ _tag: "UserContextAdded", context: state.defaultContext, isDefault: true })
        yield* state.buffer.flush
        assert.deepStrictEqual(tags(facts), reported)
        assert.strictEqual(facts.at(-1)?._tag, "UserContextAdded")
        assert.strictEqual(state.held.size, 0)
      }).pipe(Effect.scoped))
  }

  // A failed load doesn't end the wait either: Chromium can send the ExtraInfo after `loadingFailed`
  for (const [end, apply] of ends) {
    it.effect(`releases a document response held past its load's failure when its ${end}`, () =>
      Effect.gen(function*() {
        const fixture = yield* pendingDocument(true)
        const { commit, facts, state } = fixture
        commit()
        fixture.apply("Network.loadingFailed", {
          requestId: "L1",
          timestamp: 0,
          type: "Document",
          errorText: "net::ERR_ABORTED",
          canceled: true
        })
        yield* state.buffer.flush
        assert.deepStrictEqual(tags(facts), [])
        apply(fixture)
        state.buffer.emit({ _tag: "UserContextAdded", context: state.defaultContext, isDefault: true })
        yield* state.buffer.flush
        assert.deepStrictEqual(tags(facts), [
          "ResponseReceived",
          "RequestFailed",
          "DocumentCommitted",
          "NavigationEnded"
        ])
        assert.strictEqual(facts.at(-1)?._tag, "UserContextAdded")
        assert.strictEqual(state.held.size, 0)
      }).pipe(Effect.scoped))
  }

  it.effect("finishes a document whose session lost events before its response was held", () =>
    Effect.gen(function*() {
      const { apply, commit, facts, state } = yield* pendingDocument(true, undefined, (state, target) => {
        Targets.lost(state, target.session)
      })
      commit()
      apply("Network.loadingFinished", finished)
      yield* state.buffer.flush
      assert.deepStrictEqual(tags(facts), reported)
    }).pipe(Effect.scoped))

  // Chromium sends a frame's ExtraInfo to the session the frame has then, and drops it when that session hasn't
  // enabled `Network` yet
  for (const first of ["commit", "load"] as const) {
    it.effect(`reports a document response at its load's end when its request changed session, the ${first} first`, () =>
      Effect.gen(function*() {
        const { commit, facts, state, target } = yield* pendingDocument(true)
        const frame = state.frames.get("C1")!
        frame.owner = { ...target, session: { ...session, key: "S3" as Protocol.SessionKey } }
        Network.handOver(state, frame)
        if (first === "commit") commit()
        Network.register(Kit.handlers<State.Event>()).apply("Network.loadingFinished", finished, {
          state,
          target: frame.owner,
          received: 0
        })
        if (first === "load") commit()
        yield* state.buffer.flush
        assert.deepStrictEqual(tags(facts), reported)
      }).pipe(Effect.scoped))
  }

  // A cross-site frame's document as Chromium 155 sent it: the request and response on the parent's session, then the
  // frame's target attaches, and its ExtraInfo, commit and load's end come on the frame's own session
  it.effect("gives a document both Set-Cookie fields when its ExtraInfo comes on the frame's new session", () =>
    Effect.gen(function*() {
      const expires = "Expires=Wed, 21 Oct 2037 07:28:00 GMT"
      const { facts, page, state, target: parent } = yield* withPage()
      const frame = Tree.addFrame(state, "C1", state.frames.get("T1")!, parent)
      const handlers = Navigation.register(Network.register(Kit.handlers<State.Event>()))
      const on = (target: State.TargetEntry) => (method: string, params: unknown) =>
        handlers.apply(method, params, { state, target, received: 0 })
      const onParent = on(parent)
      onParent("Page.frameStartedNavigating", {
        frameId: "C1",
        url,
        loaderId: "L1",
        navigationType: "differentDocument"
      })
      onParent("Network.requestWillBeSent", {
        ...sent(url),
        frameId: "C1",
        requestId: "L1",
        documentURL: url,
        initiator: { type: "other" },
        type: "Document"
      })
      onParent("Network.responseReceived", {
        ...landed,
        frameId: "C1",
        requestId: "L1",
        type: "Document",
        response: { ...landed.response, url, headers: { "Content-Type": "text/html" }, mimeType: "text/html" }
      })
      const child: State.TargetEntry = {
        ...parent,
        kind: "iframe",
        targetId: "C1",
        session: { ...session, key: "S2" as Protocol.SessionKey },
        page,
        frame
      }
      state.targets.set(child.session, child)
      state.targetsById.set(child.targetId, child)
      frame.owner = child
      Network.handOver(state, frame)
      const onChild = on(child)
      onChild("Network.requestWillBeSentExtraInfo", { ...sentAs({}), requestId: "L1" })
      onChild("Network.responseReceivedExtraInfo", {
        ...received(200, {}),
        headers: { "Content-Type": "text/html", "Set-Cookie": `a=b; ${expires}\nc=d` },
        headersText:
          `HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nSet-Cookie: a=b; ${expires}\r\nSet-Cookie: c=d\r\n\r\n`,
        requestId: "L1"
      })
      onChild("Page.frameNavigated", {
        frame: {
          id: "C1",
          parentId: "T1",
          loaderId: "L1",
          url,
          domainAndRegistry: "",
          securityOrigin: origin,
          mimeType: "text/html",
          secureContextType: "InsecureScheme",
          crossOriginIsolatedContextType: "NotIsolated",
          gatedAPIFeatures: []
        },
        type: "Navigation"
      })
      onChild("Network.loadingFinished", finished)
      yield* state.buffer.flush
      assert.deepStrictEqual(tags(facts), [
        "ResponseReceived",
        "DocumentCommitted",
        "NavigationEnded",
        "RequestFinished"
      ])
      assert.strictEqual(responses(facts)[0]!.headers["set-cookie"], `a=b; ${expires}\nc=d`)
      assert.deepStrictEqual(
        responses(facts)[0]!.headerFields.filter((field) => field.name.toLowerCase() === "set-cookie").map((field) =>
          field.value
        ),
        [`a=b; ${expires}`, "c=d"]
      )
    }).pipe(Effect.scoped))

  const redirectedDocument = Effect.fnUntraced(function*() {
    const { facts, state, target } = yield* withPage()
    const handlers = Navigation.register(Network.register(Kit.handlers<State.Event>()))
    const apply = (method: string, params: unknown) => handlers.apply(method, params, { state, target, received: 0 })
    const document = { requestId: "L1", documentURL: url, initiator: { type: "other" }, type: "Document" }
    apply("Page.frameStartedNavigating", {
      frameId: "T1",
      url,
      loaderId: "L1",
      navigationType: "differentDocument"
    })
    apply("Network.requestWillBeSent", { ...sent(`${origin}/redirect`), ...document })
    const redirect = () => apply("Network.requestWillBeSent", { ...sent(url, { location: "/cookie" }), ...document })
    const respond = (status = 200) =>
      apply("Network.responseReceived", {
        ...landed,
        requestId: "L1",
        type: "Document",
        response: { ...landed.response, url, status, statusText: status === 200 ? "OK" : "Found" }
      })
    const commit = () =>
      Tree.commit(
        state,
        state.frames.get("T1")!,
        { loaderId: "L1", url, origin },
        () => ({ _tag: "InitialBlank" }),
        state.navigations.get("L1"),
        "test commit"
      )
    const extraResponse = (status: number, headers: Record<string, string>) =>
      apply("Network.responseReceivedExtraInfo", { ...received(status, headers), requestId: "L1" })
    const finish = () => apply("Network.loadingFinished", finished)
    return { apply, commit, extraResponse, facts, finish, redirect, respond, state }
  })

  // Chromium says a redirect it serves from a prefetch has ExtraInfo, which came for the prefetch's own request. When
  // the next hop isn't served from it, as once that site's cookies changed, the hop's own is the first to come
  for (const first of ["ExtraInfo", "load"] as const) {
    it.effect(`reports a document response after a prefetched redirect at its load's end, the ${first} first`, () =>
      Effect.gen(function*() {
        const { apply, commit, facts, redirect, respond, state } = yield* redirectedDocument()
        redirect()
        respond()
        commit()
        const extra = () => {
          apply("Network.requestWillBeSentExtraInfo", { ...sentAs({}), requestId: "L1" })
          apply("Network.responseReceivedExtraInfo", { ...received(200, {}), requestId: "L1" })
        }
        if (first === "ExtraInfo") extra()
        apply("Network.loadingFinished", finished)
        if (first === "load") extra()
        yield* state.buffer.flush
        assert.deepStrictEqual(responses(facts).map((response) => response.status), [302, 200])
        assert.include(tags(facts), "DocumentCommitted")
        assert.strictEqual(state.held.size, 0)
      }).pipe(Effect.scoped))
  }

  it.effect("reports a terminal 302 with no Location after a prefetched 302 redirect", () =>
    Effect.gen(function*() {
      const { commit, extraResponse, facts, finish, redirect, respond, state } = yield* redirectedDocument()
      redirect()
      extraResponse(302, { "content-type": "text/html", "set-cookie": "final=yes" })
      respond(302)
      commit()
      finish()
      state.buffer.emit({ _tag: "UserContextAdded", context: state.defaultContext, isDefault: true })
      yield* state.buffer.flush
      assert.include(tags(facts), "DocumentCommitted")
      assert.strictEqual(facts.at(-1)?._tag, "UserContextAdded")
    }).pipe(Effect.scoped))

  // Nothing says whether a redirected document's own ExtraInfo is still to come, so its load's end ends the wait
  it.effect("reports a redirected document at its load's end with the headers it has, before its late ExtraInfo", () =>
    Effect.gen(function*() {
      const { commit, extraResponse, facts, finish, redirect, respond, state } = yield* redirectedDocument()
      extraResponse(304, { etag: "\"redirect\"" })
      redirect()
      respond()
      commit()
      yield* state.buffer.flush
      assert.notInclude(tags(facts), "DocumentCommitted")
      finish()
      yield* state.buffer.flush
      assert.deepStrictEqual(tags(facts).slice(-3), ["ResponseReceived", "RequestFinished", "DocumentCommitted"])
      assert.strictEqual(responses(facts).at(-1)!.status, 200)
      assert.strictEqual(responses(facts).at(-1)!.headers["set-cookie"], undefined)
      extraResponse(200, { "set-cookie": "final=yes" })
      yield* state.buffer.flush
      assert.strictEqual(responses(facts).length, 2)
    }).pipe(Effect.scoped))

  it.effect("releases a held document response when its iframe session ends", () =>
    Effect.gen(function*() {
      const { commit, facts, state, target } = yield* pendingDocument(true)
      commit()
      yield* state.buffer.flush
      // An out-of-process frame's session can end while its parent page remains alive.
      Targets.ended(state, target.session, new Protocol.SessionEnded({ why: "detached" }))
      state.buffer.emit({ _tag: "UserContextAdded", context: state.defaultContext, isDefault: true })
      yield* state.buffer.flush
      assert.deepStrictEqual(tags(facts), ["ResponseReceived", "DocumentCommitted", "NavigationEnded"])
      assert.strictEqual(facts.at(-1)?._tag, "UserContextAdded")
    }).pipe(Effect.scoped))

  it.effect("releases a held document response when its frame is removed", () =>
    Effect.gen(function*() {
      const { apply, commit, facts, state } = yield* pendingDocument(true)
      commit()
      apply("Page.frameDetached", { frameId: "C1", reason: "remove" })
      yield* state.buffer.flush
      // Its document request hadn't finished loading, so the removal ends it as aborted
      assert.deepStrictEqual(tags(facts), ["ResponseReceived", "DocumentCommitted", "NavigationEnded", "RequestFailed"])
      assert.strictEqual(facts.at(-1)?._tag, "NavigableRemoved")
    }).pipe(Effect.scoped))

  it.effect("holds a document response whose navigation becomes a download until its ExtraInfo", () =>
    Effect.gen(function*() {
      const { apply, facts, state, target } = yield* pendingDocument()
      // Chromium still sends the download's ExtraInfo to the frame's session
      Contexts.register(Kit.handlers<State.Event>()).apply("Browser.downloadWillBegin", {
        frameId: "T1",
        guid: "G1",
        url,
        suggestedFilename: "cookie"
      }, { state, target, received: 0 })
      yield* state.buffer.flush
      assert.deepStrictEqual(tags(facts), [])
      apply("Network.responseReceivedExtraInfo", {
        ...received(200, { "content-type": "text/html", "set-cookie": "flavor=oat; Path=/" }),
        requestId: "L1"
      })
      yield* state.buffer.flush
      assert.deepStrictEqual(tags(facts), ["ResponseReceived", "NavigationEnded"])
      assert.strictEqual(responses(facts)[0]!.headers["set-cookie"], "flavor=oat; Path=/")
    }).pipe(Effect.scoped))

  // Chromium ends these loads with `loadingFailed` though the server answered, and can send the response's ExtraInfo
  // after it: as the pinned Linux Chromium 155 sent each, with the `errorText` and `canceled` it gave
  const cookie = "flavor=oat; Path=/"
  const lateExtraInfo = (apply: (method: string, params: unknown) => void, status: number, requestId = "L1") => {
    apply("Network.requestWillBeSentExtraInfo", { ...sentAs({}), requestId })
    apply("Network.responseReceivedExtraInfo", {
      ...received(status, { "content-type": "text/html", "set-cookie": cookie }),
      requestId
    })
  }
  const failed = (errorText: string, canceled: boolean, requestId = "L1", type = "Document") => ({
    requestId,
    timestamp: 0,
    type,
    errorText,
    canceled
  })
  // The response comes first; the failure and the navigation's end may follow in either order
  const reportedFirst = (facts: ReadonlyArray<Adapter.Fact>, after: ReadonlyArray<string>) => {
    assert.strictEqual(tags(facts)[0], "ResponseReceived")
    assert.sameMembers(tags(facts).slice(1), [...after])
  }

  it.effect("gives a 204's navigation end its Set-Cookie when the ExtraInfo comes after the load fails", () =>
    Effect.gen(function*() {
      const { apply, facts, state } = yield* pendingDocument(false, undefined, undefined, 204)
      apply("Network.loadingFailed", failed("net::ERR_ABORTED", true))
      lateExtraInfo(apply, 204)
      yield* state.buffer.flush
      reportedFirst(facts, ["NavigationEnded", "RequestFailed"])
      assert.strictEqual(responses(facts)[0]!.headers["set-cookie"], cookie)
      const ended = facts.find((fact) => fact._tag === "NavigationEnded")
      assert.strictEqual(ended?._tag === "NavigationEnded" ? ended.outcome._tag : undefined, "NoContent")
    }).pipe(Effect.scoped))

  it.effect("gives an empty 404's error page its Set-Cookie when the ExtraInfo comes after the load fails", () =>
    Effect.gen(function*() {
      const { apply, facts, state } = yield* pendingDocument(false, undefined, undefined, 404)
      apply("Network.loadingFailed", failed("net::ERR_HTTP_RESPONSE_CODE_FAILURE", false))
      lateExtraInfo(apply, 404)
      // Chromium commits its error page under the request's loader, with the site's URL as `unreachableUrl`
      apply("Page.frameNavigated", {
        frame: {
          id: "T1",
          loaderId: "L1",
          url: "chrome-error://chromewebdata/",
          unreachableUrl: url,
          domainAndRegistry: "",
          securityOrigin: "://",
          mimeType: "text/html",
          secureContextType: "InsecureScheme",
          crossOriginIsolatedContextType: "NotIsolated",
          gatedAPIFeatures: []
        },
        type: "Navigation"
      })
      yield* state.buffer.flush
      assert.deepStrictEqual(tags(facts), ["ResponseReceived", "RequestFailed", "DocumentCommitted", "NavigationEnded"])
      assert.strictEqual(responses(facts)[0]!.headers["set-cookie"], cookie)
      const ended = facts.find((fact) => fact._tag === "NavigationEnded")
      assert.strictEqual(ended?._tag === "NavigationEnded" ? ended.outcome._tag : undefined, "Committed")
    }).pipe(Effect.scoped))

  // The pinned Chromium sent `downloadWillBegin` after the failure and the ExtraInfo; both orders are covered
  for (const download of ["before", "after"] as const) {
    it.effect(`gives a download's response its Set-Cookie when the ExtraInfo comes after the load fails, the download ${download}`, () =>
      Effect.gen(function*() {
        const { apply, facts, state, target } = yield* pendingDocument()
        const begin = () =>
          Contexts.register(Kit.handlers<State.Event>()).apply("Browser.downloadWillBegin", {
            frameId: "T1",
            guid: "G1",
            url,
            suggestedFilename: "cookie"
          }, { state, target, received: 0 })
        if (download === "before") begin()
        apply("Network.loadingFailed", failed("net::ERR_ABORTED", true))
        lateExtraInfo(apply, 200)
        if (download === "after") begin()
        yield* state.buffer.flush
        reportedFirst(facts, ["NavigationEnded", "RequestFailed"])
        assert.strictEqual(responses(facts)[0]!.headers["set-cookie"], cookie)
      }).pipe(Effect.scoped))
  }

  for (const outcome of ["failed", "finished"] as const) {
    for (
      const [gap, when] of [
        ["page", "before the request"],
        ["page", "before the response"],
        ["worker", "before the response"],
        ["worker", "after the load ended"]
      ] as const
    ) {
      const headers = gap === "worker" ? "late" : "available"
      it.effect(`reports a ${outcome} worker fetch with its ${headers} headers when its ${gap} session lost events ${when}`, () =>
        Effect.gen(function*() {
          const { facts, page, state, target } = yield* withPage()
          const worker: State.TargetEntry = {
            ...target,
            kind: "worker",
            targetId: "W1",
            attachedBy: target,
            page,
            session: { ...session, key: "S2" as Protocol.SessionKey }
          }
          state.targets.set(worker.session, worker)
          const handlers = Network.register(Kit.handlers<State.Event>())
          const event = { state, target: worker, received: 0 }
          if (when === "before the request") {
            // Both ExtraInfo events can precede the worker's request. Only the first survived this gap.
            handlers.apply("Network.requestWillBeSentExtraInfo", sentAs({ Accept: "*/*" }), {
              state,
              target,
              received: 0
            })
            Targets.lost(state, target.session)
          }
          handlers.apply("Network.requestWillBeSent", {
            ...sent(landed.response.url),
            loaderId: "",
            frameId: undefined
          }, event)
          if (when === "before the response") Targets.lost(state, gap === "worker" ? worker.session : target.session)
          handlers.apply("Network.responseReceived", { ...landed, loaderId: "", frameId: undefined }, event)
          if (outcome === "failed") {
            handlers.apply("Network.loadingFailed", failed("net::ERR_CONNECTION_RESET", false, "R1", "Fetch"), event)
          } else {
            handlers.apply("Network.loadingFinished", { ...finished, requestId: "R1" }, event)
          }
          if (when === "after the load ended") Targets.lost(state, worker.session)
          if (gap === "worker") {
            // The parent session delivers this dedicated worker's ExtraInfo even when the worker session lost events.
            lateExtraInfo((method, params) => handlers.apply(method, params, { state, target, received: 0 }), 200, "R1")
          }
          yield* state.buffer.flush
          assert.deepStrictEqual(tags(facts), [
            "ResponseReceived",
            outcome === "failed" ? "RequestFailed" : "RequestFinished"
          ])
          assert.strictEqual(responses(facts)[0]!.headers["set-cookie"], gap === "worker" ? cookie : undefined)
          assert.strictEqual(state.held.size, 0)
        }).pipe(Effect.scoped))
    }
  }

  // The page's own fetch has its ExtraInfo on the page's session, so a loss there releases it
  for (const when of ["before", "after"] as const) {
    it.effect(`releases a page's own held fetch response when its session lost events ${when} its load ended`, () =>
      Effect.gen(function*() {
        const { facts, state, target } = yield* withPage()
        const handlers = Network.register(Kit.handlers<State.Event>())
        const event = { state, target, received: 0 }
        handlers.apply(
          "Network.requestWillBeSent",
          { ...sent(landed.response.url), loaderId: "", frameId: undefined },
          event
        )
        handlers.apply("Network.responseReceived", { ...landed, loaderId: "", frameId: undefined }, event)
        if (when === "before") Targets.lost(state, target.session)
        handlers.apply("Network.loadingFinished", { ...finished, requestId: "R1" }, event)
        if (when === "after") {
          // Its load's end alone doesn't release it: it waits for its ExtraInfo
          assert.strictEqual(state.held.size, 1)
          Targets.lost(state, target.session)
        }
        yield* state.buffer.flush
        assert.deepStrictEqual(tags(facts), ["ResponseReceived", "RequestFinished"])
        assert.strictEqual(responses(facts)[0]!.headers["set-cookie"], undefined)
        assert.strictEqual(state.held.size, 0)
      }).pipe(Effect.scoped))
  }

  it.effect("gives a subresource its Set-Cookie when the ExtraInfo comes after its load fails", () =>
    Effect.gen(function*() {
      const { apply, commit, facts, state } = yield* pendingDocument()
      lateExtraInfo(apply, 200)
      apply("Network.loadingFinished", finished)
      commit()
      yield* state.buffer.flush
      const before = facts.length
      apply("Network.requestWillBeSent", {
        ...sent(`${origin}/image`),
        requestId: "R2",
        documentURL: url,
        type: "Image"
      })
      apply("Network.responseReceived", {
        ...landed,
        requestId: "R2",
        type: "Image",
        response: { ...landed.response, url: `${origin}/image`, mimeType: "image/png" }
      })
      apply("Network.loadingFailed", failed("net::ERR_INCOMPLETE_CHUNKED_ENCODING", false, "R2", "Image"))
      lateExtraInfo(apply, 200, "R2")
      yield* state.buffer.flush
      const later = facts.slice(before)
      assert.deepStrictEqual(tags(later), ["ResponseReceived", "RequestFailed"])
      assert.strictEqual(responses(later)[0]!.headers["set-cookie"], cookie)
    }).pipe(Effect.scoped))

  it.effect("releases a held document response when its session loses events", () =>
    Effect.gen(function*() {
      const { commit, facts, state, target } = yield* pendingDocument()
      commit()
      // What the session discarded may have been the response's ExtraInfo or its end
      Targets.lost(state, target.session)
      state.buffer.emit({ _tag: "UserContextAdded", context: state.defaultContext, isDefault: true })
      yield* state.buffer.flush
      assert.deepStrictEqual(tags(facts), ["ResponseReceived", "DocumentCommitted", "NavigationEnded"])
      assert.strictEqual(facts.at(-1)?._tag, "UserContextAdded")
    }).pipe(Effect.scoped))

  it.effect("reports a held document response before its commit when its page ends", () =>
    Effect.gen(function*() {
      const { facts, page, state } = yield* committedAhead()
      Tree.endPage(state, page, new Target.PageClosed({ by: "script" }), "test page end")
      yield* state.buffer.flush
      assert.deepStrictEqual(tags(facts), ["ResponseReceived", "DocumentCommitted", "NavigationEnded"])
      assert.strictEqual(facts.at(-1)?._tag, "NavigableRemoved")
    }).pipe(Effect.scoped))

  it.effect("keeps a held document response and its commit waiting when its load finishes first", () =>
    Effect.gen(function*() {
      const { apply, facts, state } = yield* committedAhead()
      apply("Network.loadingFinished", finished)
      yield* state.buffer.flush
      assert.deepStrictEqual(tags(facts), [])
      apply("Network.responseReceivedExtraInfo", {
        ...received(200, { "content-type": "text/html", "set-cookie": "flavor=oat; Path=/" }),
        requestId: "L1"
      })
      yield* state.buffer.flush
      assert.deepStrictEqual(tags(facts), reported)
      assert.strictEqual(responses(facts)[0]!.headers["set-cookie"], "flavor=oat; Path=/")
      assert.isTrue(
        facts.some((fact) =>
          fact._tag === "HopHeaders" && HeaderFields.headersOf(fact.fields)["set-cookie"] === "flavor=oat; Path=/"
        )
      )
    }).pipe(Effect.scoped))
})

describe("CDP events after a locally answered request", () => {
  it.effect("does not retain extra headers after dropping a request", () =>
    Effect.gen(function*() {
      const { state, target } = yield* withPage()
      const handlers = Network.register(Kit.handlers<State.Event>())
      const event = { state, target, received: 0 }
      handlers.apply("Network.requestWillBeSent", sent("data:text/plain,inline"), event)
      handlers.apply("Network.requestWillBeSentExtraInfo", sentAs({}), event)
      handlers.apply("Network.responseReceivedExtraInfo", received(200, {}), event)
      assert.strictEqual(state.requests.size, 0)
      assert.strictEqual(state.earlyHeaders.size, 0)
    }).pipe(Effect.scoped))

  it.effect("does not expose an auth pause for a dropped request", () =>
    Effect.gen(function*() {
      const { facts, state, target } = yield* withPage()
      const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
      const event = { state, target, received: 0 }
      const request = sent("data:text/plain,inline")
      handlers.apply("Network.requestWillBeSent", request, event)
      handlers.apply("Fetch.authRequired", {
        requestId: "F1",
        frameId: "T1",
        resourceType: "Fetch",
        request: request.request,
        authChallenge: { source: "Server", origin, scheme: "basic", realm: "website" }
      }, event)
      yield* state.buffer.flush
      assert.deepStrictEqual(facts.filter((fact) => fact._tag === "ObligationOpened"), [])
      assert.strictEqual(state.obligations.size, 0)
    }).pipe(Effect.scoped))

  for (const lossBeforePause of [false, true]) {
    it.effect(`releases an undecided favicon pause when Network events are lost ${lossBeforePause ? "before" : "after"} the pause`, () =>
      Effect.gen(function*() {
        const { facts, page, state, target: pageTarget } = yield* withPage()
        // Pageless targets resynchronize without a frame snapshot. A dropped Network event cannot be replayed.
        const target = { ...pageTarget, kind: "service_worker" as const }
        state.targets.set(session, target)
        const healthy = {
          ...pageTarget,
          page,
          session: { ...session, key: "healthy" as Protocol.SessionKey }
        }
        state.targets.set(healthy.session, healthy)
        state.registry.add({ _tag: "Page", page: page.id }, {
          _tag: "Intercept",
          patterns: ["*"],
          phases: ["request"]
        }, state.ids.registration())
        const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
        const request = {
          ...sent(`${origin}/favicon.ico`),
          requestId: "R1",
          type: "Image",
          initiator: { type: "parser" }
        }
        const pause = (on: State.TargetEntry) =>
          handlers.apply("Fetch.requestPaused", {
            requestId: "F1",
            networkId: request.requestId,
            frameId: "T1",
            resourceType: "Other",
            request: request.request
          }, { state, target: on, received: 0 })
        pause(healthy)
        if (lossBeforePause) Targets.lost(state, session)
        pause(target)
        if (!lossBeforePause) {
          assert.strictEqual(state.undecidedPauses.size, 2)
          Targets.lost(state, session)
        }
        yield* state.buffer.flush
        const opened = () => facts.filter((fact) => fact._tag === "ObligationOpened")
        assert.lengthOf(opened(), 1)
        assert.deepStrictEqual([...state.undecidedPauses.keys()], [State.requestKey(healthy, request.requestId)])
        handlers.apply("Network.requestWillBeSent", request, { state, target: healthy, received: 0 })
        yield* state.buffer.flush
        assert.lengthOf(opened(), 2)
        assert.strictEqual(state.undecidedPauses.size, 0)
      }).pipe(Effect.scoped))
  }

  for (
    const [whose, type, initiator] of [
      ["the browser's own site icon", "Other", "other"],
      ["a page's embed", "Image", "parser"]
    ] as const
  ) {
    it.effect(`decides a pause that came before its Network event by that event, for ${whose}`, () =>
      Effect.gen(function*() {
        const { facts, state, target, page } = yield* withPage()
        state.registry.add({ _tag: "Page", page: page.id }, {
          _tag: "Intercept",
          patterns: ["*"],
          phases: ["request", "auth"]
        }, state.ids.registration())
        const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
        const event = { state, target, received: 0 }
        const request = { ...sent(`${origin}/favicon.ico`), type, initiator: { type: initiator } }
        // Fetch gives both the type Other, so the pause alone can't say whose request it is
        handlers.apply("Fetch.requestPaused", {
          requestId: "F1",
          networkId: "R1",
          frameId: "T1",
          resourceType: "Other",
          request: request.request
        }, event)
        yield* state.buffer.flush
        assert.deepStrictEqual(facts.filter((fact) => fact._tag === "ObligationOpened"), [])
        handlers.apply("Network.requestWillBeSent", request, event)
        handlers.apply("Fetch.authRequired", {
          requestId: "F1",
          frameId: "T1",
          resourceType: "Other",
          request: request.request,
          authChallenge: { source: "Server", origin, scheme: "basic", realm: "website" }
        }, event)
        yield* state.buffer.flush
        const phases = facts.flatMap((fact) =>
          fact._tag === "ObligationOpened" && fact.subject._tag === "PausedRequest" ? [fact.subject.phase] : []
        )
        const reported = facts.filter((fact) => fact._tag === "RequestSent").length
        assert.strictEqual(state.undecidedPauses.size, 0)
        if (type === "Other") {
          assert.deepStrictEqual(phases, [])
          assert.strictEqual(reported, 0)
        } else {
          assert.deepStrictEqual(phases, ["request", "auth"])
          assert.strictEqual(reported, 1)
        }
      }).pipe(Effect.scoped))
  }
})

/** Plays a redirect's events in the order given, and gives back the responses and hop headers it reported. */
const play = Effect.fnUntraced(function*(order: ReadonlyArray<readonly [string, unknown]>) {
  const { facts, state, target } = yield* withPage()
  const handlers = Navigation.register(Network.register(Kit.handlers<State.Event>()))
  for (const [method, params] of order) handlers.apply(method, params, { state, target, received: 0 })
  yield* state.buffer.flush
  return redirectHeaders(facts)
})

const redirectHeaders = (facts: ReadonlyArray<Adapter.Fact>) => {
  const responses = facts.flatMap((fact) => fact._tag === "ResponseReceived" ? [fact.response] : [])
  const hopHeaders = (phase: "request" | "response", name: string) =>
    facts.flatMap((fact) =>
      fact._tag === "HopHeaders" && fact.phase === phase
        ? [[fact.hop, HeaderFields.headersOf(fact.fields)[name]] as const]
        : []
    )
  return { responses, sent: hopHeaders("request", "cookie"), received: hopHeaders("response", "set-cookie") }
}

describe("CdpAdapter state", () => {
  // As Firefox did on macOS (captured over BiDi): a popup's own first load, announced only after a goto was sent to it.
  // Chromium announces starts through the same matching, so a start for another URL mustn't take the goto's id.
  it.effect("leaves a command's navigation to its own URL when another URL's start arrives first", () =>
    Effect.gen(function*() {
      const { facts, state } = yield* withPage()
      const frame = state.frames.get("T1")!
      Tree.commit(
        state,
        frame,
        { loaderId: "initial", url: "about:blank", origin: "://" },
        () => ({ _tag: "InitialBlank" }),
        undefined,
        "test"
      )
      const url = "http://example.test/fixture?html=Arrived"
      const reserved = Kit.expect(state.ids, frame.expected, url)
      const first = Tree.startNavigation(
        state,
        frame,
        "slow",
        "http://example.test/slow-page",
        "crossDocument",
        false,
        0
      )
      assert.notStrictEqual(first.id, reserved)
      const own = Tree.startNavigation(state, frame, "goto", url, "crossDocument", false, 0)
      assert.strictEqual(own.id, reserved)
      const document = Tree.commit(
        state,
        frame,
        { loaderId: "goto", url, origin: "http://example.test" },
        () => ({ _tag: "Navigation", navigation: own.id }),
        own,
        "test"
      )
      Tree.endNavigation(
        state,
        own,
        { _tag: "Committed", document: document.id, response: Option.none() },
        "test",
        0
      )
      yield* state.buffer.flush
      const ends = facts.filter((fact) => fact._tag === "NavigationEnded" && fact.navigation === reserved)
      assert.deepStrictEqual(ends.map((fact) => fact._tag === "NavigationEnded" && fact.outcome._tag), ["Committed"])
      assert.isEmpty(frame.expected.list)
    }))

  it.effect("keeps mouse capture when an unrelated frame in the same session detaches", () =>
    Effect.gen(function*() {
      const { page, state, target } = yield* withPage()
      const parent = state.frames.get("T1")!
      const owner = { ...target, targetId: "outer" }
      const outer = Tree.addFrame(state, "outer", parent, owner)
      owner.frame = outer
      const inner = Tree.addFrame(state, "inner", outer, owner)
      const captured = { target: owner, x: 30, y: 30 }
      state.heldButtons.set(page.id, 1)
      state.pressedIn.set(page.id, [outer])
      state.pressedOn.set(page.id, captured)
      Tree.removeFrame(state, inner, new Target.FrameDetached({}), "cdp:Page.frameDetached")
      assert.strictEqual(state.pressedOn.get(page.id), captured)
      assert.deepStrictEqual(state.pressedIn.get(page.id), [outer])
    }))

  it.effect("keeps mouse capture when the drag destination in the same session detaches", () =>
    Effect.gen(function*() {
      const { page, state, target } = yield* withPage()
      const parent = state.frames.get("T1")!
      const owner = { ...target, targetId: "outer" }
      const outer = Tree.addFrame(state, "outer", parent, owner)
      owner.frame = outer
      const inner = Tree.addFrame(state, "inner", outer, owner)
      const captured = { target: owner, x: 30, y: 30 }
      state.heldButtons.set(page.id, 1)
      // A drag gesture names both its source and destination documents.
      state.pressedIn.set(page.id, [outer, inner])
      state.pressedOn.set(page.id, captured)
      Tree.removeFrame(state, inner, new Target.FrameDetached({}), "cdp:Page.frameDetached")
      assert.strictEqual(state.pressedOn.get(page.id), captured)
      assert.deepStrictEqual(state.pressedIn.get(page.id), [outer])
    }))

  it.effect("forgets the captured mouse session when its frame detaches", () =>
    Effect.gen(function*() {
      const { page, state, target } = yield* withPage()
      const parent = state.frames.get("T1")!
      const owner = { ...target, targetId: "child" }
      const child = Tree.newFrame({ frameId: "child", id: state.ids.navigable(), page, parent, owner })
      state.frames.set("child", child)
      state.navigables.set(child.id, child)
      parent.children.add(child)
      state.pressedIn.set(page.id, [child])
      state.pressedAt.set(page.id, { x: 40, y: 50, id: 1, watched: false })
      state.pressedOn.set(page.id, { target: owner, x: 30, y: 30 })
      Tree.removeFrame(state, child, new Target.FrameDetached({}), "cdp:Page.frameDetached")
      assert.isFalse(state.pressedOn.has(page.id), "the detached target must receive no later mouse input")
      assert.isFalse(state.pressedAt.has(page.id), "the next held move must not hit-test the lost press")
      assert.isFalse(state.pressedIn.get(page.id)?.includes(child) ?? false)
    }))

  it.effect("forgets a page's held buttons, drag and drag interception when the page ends", () =>
    Effect.gen(function*() {
      const { page, state } = yield* withPage()
      state.heldButtons.set(page.id, 1)
      state.drags.set(page.id, {
        data: { items: [], dragOperationsMask: 1 },
        entered: true,
        at: undefined,
        stale: false
      })
      state.interceptingDrags.add(page.id)
      state.pressedIn.set(page.id, [state.frames.get("T1")!])
      state.pressedOn.set(page.id, { target: page.target, x: 0, y: 0 })
      state.escapeCanceled.add(page.id)
      Tree.endPage(state, page, new Target.PageClosed({ by: "command" }), "test")
      assert.isFalse(state.heldButtons.has(page.id))
      assert.isFalse(state.drags.has(page.id))
      assert.isFalse(state.interceptingDrags.has(page.id))
      assert.isFalse(state.pressedIn.has(page.id))
      assert.isFalse(state.pressedOn.has(page.id))
      assert.isFalse(state.escapeCanceled.has(page.id))
    }))

  it.effect("fails an operation on a page that ended as Gone, with why it ended", () =>
    Effect.gen(function*() {
      const { page, state } = yield* withPage()
      Tree.endPage(state, page, new Target.PageCrashed({}), "test")
      const error = yield* State.pageOf(state, page.id).pipe(Effect.flip)
      assert.deepStrictEqual(error.reason, {
        _tag: "Gone",
        target: { _tag: "Page", id: page.id },
        reason: new Target.PageCrashed({})
      })
      const frame = yield* State.frameById(state, page.id).pipe(Effect.flip)
      assert.strictEqual(frame.reason._tag, "Gone")
      const foreign = yield* State.pageOf(state, Kit.makeIds().navigable()).pipe(Effect.flip)
      assert.strictEqual(foreign.reason._tag, "Foreign")
    }))

  it.effect("fails a document or realm that ended as Gone", () =>
    Effect.gen(function*() {
      const { state } = yield* withPage()
      const document = yield* State.documentOf(state, state.ids.document()).pipe(Effect.flip)
      assert.strictEqual(document.reason._tag, "Gone")
      const realm = yield* State.realmOf(state, state.ids.realm()).pipe(Effect.flip)
      assert.strictEqual(realm.reason._tag, "Gone")
    }))
})

describe("CdpAdapter handles", () => {
  it.effect("drops the handles of a realm that ended, and a later use fails as Gone", () =>
    Effect.gen(function*() {
      const { state, target } = yield* withPage()
      const realm = Tree.addRealm(state, {
        uniqueId: "U1",
        contextId: 1,
        target,
        frame: undefined,
        world: { _tag: "Main" },
        origin: "http://127.0.0.1:8000"
      })
      const kept = Tree.addRealm(state, {
        uniqueId: "U2",
        contextId: 2,
        target,
        frame: undefined,
        world: { _tag: "Main" },
        origin: "http://127.0.0.1:8000"
      })
      const handle = state.ids.handle()
      const grouped = state.ids.handle()
      const other = state.ids.handle()
      state.handles.set(handle, { target, realm, objectId: "O1", group: undefined })
      state.handles.set(grouped, { target, realm, objectId: "O2", group: "g" })
      state.handles.set(other, { target, realm: kept, objectId: "O3", group: "g" })
      Groups.join(state.groups, "g", grouped)
      Groups.join(state.groups, "g", other)

      Tree.removeRealm(state, realm, new Target.RealmDestroyed({}))

      assert.deepStrictEqual([...state.handles.keys()], [other])
      assert.deepStrictEqual([...(state.groups.get("g") ?? [])], [other])
      // The kit's rule for a handle that is not held: one this connection minted is Gone
      const use = (id: Adapter.HandleId) =>
        Kit.argument<string>({ _tag: "Handle", handle: id }, {
          ids: state.ids,
          realm: realm.id,
          value: () => "value",
          handle: (held) => state.handles.get(held)?.objectId,
          node: () => undefined
        })
      const gone = yield* use(handle).pipe(Effect.flip)
      assert.strictEqual(gone.reason._tag, "Gone")
      assert.strictEqual(yield* use(other), "O3")
    }))
})

describe("CDP request attribution snapshots", () => {
  for (
    const order of [
      "pause first",
      "network first",
      "worker session event loss",
      "worker session event loss before the pause",
      "matching Network event after earlier loss",
      "an already-running worker attached during connect",
      "last worker detach",
      "sibling worker can still report",
      "icon wait after last worker detach",
      "missing network id"
    ] as const
  ) {
    it.effect(`publishes the first dedicated-worker route snapshot with ${order}`, () =>
      Effect.gen(function*() {
        const { state, target, page, facts } = yield* withPage()
        Object.assign(target, { page })
        state.targets.set(target.session, target)
        const handlers = Targets.register(Obligations.register(Network.register(Kit.handlers<State.Event>())))
        const running = order === "an already-running worker attached during connect"
        state.attachedAtConnect = running
        const attachWorker = (id: string) => {
          const workerSession = { ...session, key: id as Protocol.SessionKey }
          Object.assign(state, { control: { ...control, session: () => workerSession } })
          handlers.apply("Target.attachedToTarget", {
            sessionId: id,
            targetInfo: {
              targetId: id,
              type: "worker",
              title: "",
              url: `${origin}/worker.js`,
              attached: true,
              canAccessOpener: false,
              parentFrameId: "T1"
            },
            waitingForDebugger: !running
          }, { state, target, received: 0 })
          const worker = state.targets.get(workerSession)!
          const realm = worker.realm = Tree.addRealm(state, {
            uniqueId: id,
            contextId: 1,
            target: worker,
            frame: undefined,
            world: { _tag: "Main" },
            origin
          })
          return { worker, realm }
        }
        const { realm, worker } = attachWorker("worker")
        const sibling = order === "sibling worker can still report" ? attachWorker("sibling").worker : undefined
        state.registry.add({ _tag: "Page", page: page.id }, {
          _tag: "Intercept",
          patterns: ["*"],
          phases: ["request"]
        }, state.ids.registration())
        const icon = order === "icon wait after last worker detach"
        const request = {
          ...sent(`${origin}/${icon ? "favicon.ico" : "data"}`),
          loaderId: "",
          frameId: icon ? "T1" : undefined,
          requestId: "38910.4"
        }
        const network = () =>
          handlers.apply("Network.requestWillBeSent", request, { state, target: icon ? target : worker, received: 0 })
        if (order === "network first") network()
        if (order === "matching Network event after earlier loss") {
          Targets.lost(state, worker.session)
          network()
        }
        // The worker's request event was among the events its session discarded; the page's pause arrives after the
        // loss, and no event will identify it.
        if (order === "worker session event loss before the pause") {
          Targets.lost(state, worker.session)
          handlers.apply("Network.requestWillBeSent", { ...request, requestId: "38910.5" }, {
            state,
            target: worker,
            received: 0
          })
        }
        // Dedicated-worker sync does not include its deferred gate. Connect can expose the page while the
        // gate's Network.enable is still pending, so activate interception before running the gate.
        // Chromium pauses on the page with its frameId and reports the same Network id on the worker without a frameId.
        handlers.apply("Fetch.requestPaused", {
          requestId: "interception-job-18.0",
          ...(order === "missing network id" ? {} : { networkId: request.requestId }),
          frameId: "T1",
          resourceType: "XHR",
          request: request.request
        }, { state, target, received: 0 })
        yield* state.buffer.flush
        const snapshots = () =>
          facts.flatMap((fact) =>
            fact._tag === "ObligationOpened" && fact.subject._tag === "PausedRequest" ? [fact.subject.request] : []
          )
        const detach = (worker: State.TargetEntry) =>
          Targets.ended(state, worker.session, new Protocol.SessionEnded({ why: "detached" }))
        if (order === "worker session event loss") {
          // An independent worker fetch of the same URL does not identify the paused request.
          handlers.apply("Network.requestWillBeSent", { ...request, requestId: "38910.5" }, {
            state,
            target: worker,
            received: 0
          })
          yield* state.buffer.flush
          assert.lengthOf(snapshots(), 0)
          Targets.lost(state, worker.session)
        }
        if (order === "last worker detach" || icon) detach(worker)
        if (sibling !== undefined) {
          detach(sibling)
          yield* state.buffer.flush
          assert.lengthOf(snapshots(), 0, "the remaining worker can report the matching event")
        }
        if (icon) {
          yield* state.buffer.flush
          assert.lengthOf(snapshots(), 0, "the icon pause still needs its Network event")
        }
        if (order === "pause first" || sibling !== undefined || icon) network()
        yield* state.buffer.flush
        const published = facts.find((fact) => fact._tag === "RequestSent")
        const matching = order === "pause first" || order === "network first" ||
          order === "matching Network event after earlier loss" || sibling !== undefined
        assert.lengthOf(snapshots(), 1)
        assert.deepStrictEqual(
          snapshots()[0]!.initiator,
          matching
            ? { _tag: "Worker", realm: realm.id, navigable: Option.some(page.id) }
            : { _tag: "Document", navigable: page.id, navigation: Option.none() }
        )
        if (matching) assert.strictEqual(snapshots()[0]!.hop, published?.request.hop)
        assert.strictEqual(state.undecidedPauses.size, 0)
        if (order.startsWith("worker session event loss") || running) network()
        detach(worker)
        yield* state.buffer.flush
        assert.lengthOf(snapshots(), 1, "later Network events and detach cannot publish the pause again")
        if (running) {
          // At connect the pause named the page. The request event identified the worker that then detached.
          const fold = yield* Fold.make({ release: () => Effect.void })
          yield* fold.sink({
            _tag: "UserContextAdded",
            context: page.context.id,
            isDefault: true,
            requestTiming: true,
            requestSizes: true
          })
          yield* fold.sink({
            _tag: "PageAdded",
            page: page.id,
            context: page.context.id,
            kind: "tab",
            origin: { _tag: "Created" },
            url: "about:blank" as Url.Url
          })
          yield* fold.sink({
            _tag: "RealmAdded",
            realm: realm.id,
            origin,
            kind: {
              _tag: "Worker",
              worker: { _tag: "Dedicated", owner: Option.none() },
              url: `${origin}/worker.js` as Url.Url,
              page: Option.some(page.id),
              context: Option.some(page.context.id)
            }
          })
          for (const fact of facts) yield* fold.sink(fact)
          const observed = {} as Page.ObservedPage
          Handles.registerPage(observed, {
            runtime: { model: { ...fold, adapter: { info: { protocol: "cdp" } } } } as unknown as Runtime.Runtime,
            entry: Option.getOrThrow(fold.page(page.id)),
            grant: Option.none()
          })
          const paused = snapshots()[0]!
          const reported = Option.getOrThrow(fold.hop(paused.hop)).request
          assert.strictEqual(reported.initiator._tag, "Worker")
          const reasons = (request: Request.NetworkRequest) =>
            Effect.all([
              Request.timing(observed, request).pipe(Effect.result),
              Request.sizes(observed, request).pipe(Effect.result),
              Request.failure(observed, request).pipe(Effect.result)
            ]).pipe(Effect.map((results) =>
              results.map((result) =>
                result._tag === "Failure" && result.failure.reason._tag === "RequestUnavailable"
                  ? result.failure.reason.why :
                  result._tag
              )
            ))
          assert.deepStrictEqual(yield* reasons(reported), ["ownerLost", "ownerLost", "ownerLost"])
          assert.deepStrictEqual(yield* reasons(paused), ["ownerLost", "ownerLost", "ownerLost"])
        }
      }).pipe(onTestClock, Effect.scoped))
  }

  it.effect("publishes a dedicated worker's route snapshot as its worker when the Network event comes late", () =>
    Effect.gen(function*() {
      const { state, target: initialTarget, page, facts } = yield* withPage()
      const target: State.TargetEntry = { ...initialTarget, page }
      const worker: State.TargetEntry = {
        ...target,
        kind: "worker",
        attachedBy: target,
        ownerFrameId: "T1",
        session: { ...session, key: "worker" as Protocol.SessionKey }
      }
      state.targets.set(worker.session, worker)
      worker.realm = Tree.addRealm(state, {
        uniqueId: "worker-realm",
        contextId: 1,
        target: worker,
        frame: undefined,
        world: { _tag: "Main" },
        origin
      })
      state.registry.add({ _tag: "Page", page: page.id }, {
        _tag: "Intercept",
        patterns: ["*"],
        phases: ["request"]
      }, state.ids.registration())
      const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
      const request = { ...sent(`${origin}/data`), loaderId: "", frameId: undefined, requestId: "38910.4" }
      // Chromium orders no event across sessions: the worker's Network event can follow the page's pause by any time.
      handlers.apply("Fetch.requestPaused", {
        requestId: "interception-job-18.0",
        networkId: request.requestId,
        frameId: "T1",
        resourceType: "XHR",
        request: request.request
      }, { state, target, received: 0 })
      yield* state.buffer.flush
      yield* TestClock.adjust("60 millis")
      handlers.apply("Network.requestWillBeSent", request, { state, target: worker, received: 0 })
      yield* state.buffer.flush
      const snapshots = facts.flatMap((fact) =>
        fact._tag === "ObligationOpened" && fact.subject._tag === "PausedRequest" ? [fact.subject.request] : []
      )
      const published = facts.find((fact) => fact._tag === "RequestSent")
      assert.lengthOf(snapshots, 1)
      assert.deepStrictEqual(published?.request.initiator, {
        _tag: "Worker",
        realm: worker.realm.id,
        navigable: Option.some(page.id)
      })
      assert.deepStrictEqual(snapshots[0]!.initiator, published?.request.initiator)
      assert.strictEqual(snapshots[0]!.hop, published?.request.hop)
    }).pipe(onTestClock, Effect.scoped))

  for (const order of ["pause first", "network first"] as const) {
    it.effect(`keeps the reported cause after ${order}, including authentication`, () =>
      Effect.gen(function*() {
        const { state, target, facts } = yield* withPage()
        const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
        const event = { state, target, received: 0 }
        const request = sent(`${origin}/auth`)
        const network = () => handlers.apply("Network.requestWillBeSent", request, event)
        const pause = () =>
          handlers.apply("Fetch.requestPaused", {
            requestId: "F1",
            networkId: "R1",
            frameId: "T1",
            resourceType: "Fetch",
            request: request.request
          }, event)
        if (order === "pause first") {
          pause()
          network()
        } else {
          network()
          pause()
        }
        handlers.apply("Fetch.authRequired", {
          requestId: "F1",
          frameId: "T1",
          resourceType: "Fetch",
          request: request.request,
          authChallenge: { source: "Server", origin, scheme: "basic", realm: "website" }
        }, event)
        yield* state.buffer.flush
        const published = facts.find((fact) => fact._tag === "RequestSent")!
        assert(published._tag === "RequestSent")
        const expected = Option.some<Request.Cause>({ _tag: "Script", stackTrace: [] })
        assert.deepStrictEqual(published.request.cause, expected)
        const snapshots = facts.flatMap((fact) =>
          fact._tag === "ObligationOpened" && fact.subject._tag === "PausedRequest" ? [fact.subject] : []
        )
        assert.deepStrictEqual(snapshots[0]!.request.cause, order === "pause first" ? Option.none() : expected)
        assert.deepStrictEqual(snapshots[1]!.request.cause, expected, "the auth route sees the already reported cause")
      }).pipe(Effect.scoped))
  }

  for (const redirect of [false, true]) {
    it.effect(`keeps a worker cause when its ${redirect ? "redirect" : "first"} pause precedes Network on another session`, () =>
      Effect.gen(function*() {
        const { state, target, page, facts } = yield* withPage()
        const parent: State.TargetEntry = { ...target, page }
        const worker: State.TargetEntry = {
          ...target,
          page,
          kind: "worker",
          ownerFrameId: "T1",
          session: { ...session, key: "worker" as Protocol.SessionKey }
        }
        state.targets.set(worker.session, worker)
        worker.realm = Tree.addRealm(state, {
          uniqueId: "worker-realm",
          contextId: 1,
          target: worker,
          frame: undefined,
          world: { _tag: "Main" },
          origin
        })
        state.registry.add({ _tag: "Page", page: page.id }, {
          _tag: "Intercept",
          patterns: ["*"],
          phases: ["request", "auth"]
        }, state.ids.registration())
        const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
        const initial = { ...sent(`${origin}/auth`), frameId: undefined }
        if (redirect) {
          handlers.apply("Network.requestWillBeSent", initial, { state, target: worker, received: 0 })
          handlers.apply("Fetch.requestPaused", {
            requestId: "F0",
            networkId: "R1",
            frameId: "T1",
            resourceType: "Fetch",
            request: initial.request
          }, { state, target: parent, received: 0 })
        }
        const request = redirect
          ? {
            ...sent(`${origin}/redirected-auth`, { from: "/auth", location: "/redirected-auth" }),
            frameId: undefined
          }
          : initial
        handlers.apply("Fetch.requestPaused", {
          requestId: "F1",
          networkId: "R1",
          frameId: "T1",
          resourceType: "Fetch",
          request: request.request,
          ...(redirect ? { redirectedRequestId: "F0" } : {})
        }, { state, target: parent, received: 0 })
        handlers.apply("Network.requestWillBeSent", request, { state, target: worker, received: 0 })
        handlers.apply("Fetch.authRequired", {
          requestId: "F1",
          frameId: "T1",
          resourceType: "Fetch",
          request: request.request,
          authChallenge: { source: "Server", origin, scheme: "basic", realm: "website" }
        }, { state, target: parent, received: 0 })
        yield* state.buffer.flush
        const published = facts.findLast((fact) => fact._tag === "RequestSent")!
        assert(published._tag === "RequestSent")
        const auth = facts.flatMap((fact) =>
          fact._tag === "ObligationOpened" && fact.subject._tag === "PausedRequest" && fact.subject.phase === "auth"
            ? [fact.subject.request] :
            []
        )[0]!
        assert.deepStrictEqual(published.request.cause, Option.some<Request.Cause>({ _tag: "Script", stackTrace: [] }))
        assert.deepStrictEqual(
          auth.cause,
          published.request.cause,
          "the worker's Network event has already supplied the cause"
        )
        assert.strictEqual(auth.hop, published.request.hop)
        assert.deepStrictEqual(auth.initiator, published.request.initiator)
      }).pipe(Effect.scoped))
  }

  for (const identity of ["Network", "Fetch"] as const) {
    it.effect(`does not resolve a worker's ${identity} id against a sibling worker`, () =>
      Effect.gen(function*() {
        const { state, target, page } = yield* withPage()
        const worker = (key: string): State.TargetEntry => ({
          ...target,
          kind: "worker",
          page,
          session: { ...session, key: key as Protocol.SessionKey }
        })
        const first = worker("worker-one")
        const second = worker("worker-two")
        state.targets.set(first.session, first)
        state.targets.set(second.session, second)
        const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
        const request = { ...sent(`${origin}/auth`), frameId: undefined }
        handlers.apply("Network.requestWillBeSent", request, { state, target: first, received: 0 })
        handlers.apply("Fetch.requestPaused", {
          requestId: "F1",
          networkId: "R1",
          frameId: "T1",
          resourceType: "Fetch",
          request: request.request
        }, { state, target: first, received: 0 })
        const found = identity === "Network"
          ? State.requestOfPause(state, second, "R1")
          : State.requestPausedAs(state, second, "F1")
        assert.isUndefined(found, "only a parent-page pause may search its dedicated workers")
      }).pipe(Effect.scoped))
  }

  it.effect("keeps a worker cause when an out-of-process frame's pause precedes the worker's Network event", () =>
    Effect.gen(function*() {
      const { state, target, page, facts } = yield* withPage()
      const frame: State.TargetEntry = {
        ...target,
        page,
        kind: "iframe",
        targetId: "T2",
        session: { ...session, key: "frame" as Protocol.SessionKey }
      }
      state.targets.set(frame.session, frame)
      const worker: State.TargetEntry = {
        ...target,
        page,
        kind: "worker",
        ownerFrameId: "T1",
        attachedBy: frame,
        session: { ...session, key: "worker" as Protocol.SessionKey }
      }
      state.targets.set(worker.session, worker)
      worker.realm = Tree.addRealm(state, {
        uniqueId: "worker-realm",
        contextId: 1,
        target: worker,
        frame: undefined,
        world: { _tag: "Main" },
        origin
      })
      state.registry.add({ _tag: "Page", page: page.id }, {
        _tag: "Intercept",
        patterns: ["*"],
        phases: ["request", "auth"]
      }, state.ids.registration())
      const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
      const request = { ...sent(`${origin}/auth`), frameId: undefined }
      handlers.apply("Fetch.requestPaused", {
        requestId: "F1",
        networkId: "R1",
        frameId: "T1",
        resourceType: "Fetch",
        request: request.request
      }, { state, target: frame, received: 0 })
      handlers.apply("Network.requestWillBeSent", request, { state, target: worker, received: 0 })
      handlers.apply("Fetch.authRequired", {
        requestId: "F1",
        frameId: "T1",
        resourceType: "Fetch",
        request: request.request,
        authChallenge: { source: "Server", origin, scheme: "basic", realm: "website" }
      }, { state, target: frame, received: 0 })
      yield* state.buffer.flush
      const published = facts.findLast((fact) => fact._tag === "RequestSent")!
      assert(published._tag === "RequestSent")
      const auth = facts.flatMap((fact) =>
        fact._tag === "ObligationOpened" && fact.subject._tag === "PausedRequest" && fact.subject.phase === "auth"
          ? [fact.subject.request] :
          []
      )[0]!
      assert.deepStrictEqual(published.request.cause, Option.some<Request.Cause>({ _tag: "Script", stackTrace: [] }))
      assert.deepStrictEqual(auth.cause, published.request.cause, "the worker's Network event supplied the cause")
      assert.strictEqual(auth.hop, published.request.hop)
      assert.deepStrictEqual(auth.initiator, published.request.initiator)
    }).pipe(Effect.scoped))

  it.effect("reports a worker pause's known context when it has no page or realm", () =>
    Effect.gen(function*() {
      const { state, page, target, facts } = yield* withPage()
      const worker: State.TargetEntry = {
        ...target,
        kind: "shared_worker",
        targetId: "shared-worker",
        session: { ...session, key: "worker" as Protocol.SessionKey },
        page: undefined,
        frame: undefined,
        realm: undefined
      }
      state.workerContexts.set(worker, page.context)
      state.registry.add({ _tag: "Browser" }, {
        _tag: "Intercept",
        patterns: ["*"],
        phases: ["request"]
      }, state.ids.registration())
      const handlers = Obligations.register(Kit.handlers<State.Event>())
      handlers.apply("Fetch.requestPaused", {
        requestId: "F1",
        networkId: "R1",
        frameId: "",
        resourceType: "Fetch",
        request: sent(`${origin}/resource`).request
      }, { state, target: worker, received: 1 })
      yield* state.buffer.flush
      const opened = facts.find((fact) => fact._tag === "ObligationOpened")
      assert(opened?.subject._tag === "PausedRequest")
      assert.deepStrictEqual(opened.subject.request.initiator, { _tag: "Unattributed" })
      assert.isUndefined(opened.subject.page)
      assert.strictEqual(opened.subject.context, page.context.id)
    }).pipe(Effect.scoped))

  it.effect("gives a worker's paused request the same owner frame as its sent event", () =>
    Effect.gen(function*() {
      const { state, target, page, facts } = yield* withPage()
      const iframe = Tree.newFrame({
        frameId: "iframe",
        id: state.ids.navigable(),
        page,
        parent: state.frames.get("T1")!,
        owner: target
      })
      state.frames.set("iframe", iframe)
      state.registry.add({ _tag: "Page", page: page.id }, {
        _tag: "Intercept",
        patterns: ["*"],
        phases: ["request"]
      }, state.ids.registration())
      const worker: State.TargetEntry = { ...target, kind: "worker", page, ownerFrameId: "iframe" }
      worker.realm = Tree.addRealm(state, {
        uniqueId: "worker-realm",
        contextId: 1,
        target: worker,
        frame: undefined,
        world: { _tag: "Main" },
        origin
      })
      const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
      const request = { ...sent(`${origin}/worker-fetch`), frameId: undefined }
      handlers.apply("Network.requestWillBeSent", request, { state, target: worker, received: 0 })
      handlers.apply("Fetch.requestPaused", {
        requestId: "F1",
        networkId: "R1",
        frameId: "",
        resourceType: "Fetch",
        request: request.request
      }, { state, target: worker, received: 0 })
      yield* state.buffer.flush
      const published = facts.find((fact) => fact._tag === "RequestSent")!
      assert(published._tag === "RequestSent")
      assert.deepStrictEqual(Request.frame(published.request), Option.some(iframe.id))
      const paused = facts.find((fact) => fact._tag === "ObligationOpened")!
      assert(paused._tag === "ObligationOpened" && paused.subject._tag === "PausedRequest")
      assert.deepStrictEqual(Request.frame(paused.subject.request), Option.some(iframe.id))
      assert.deepStrictEqual(paused.subject.request.initiator, published.request.initiator)
    }).pipe(Effect.scoped))
})

describe("CDP CORS preflight attribution", () => {
  // Chromium's preflight names no frame, only the request it precedes, under an id of its own
  const fetch = {
    ...sent(`${origin}/data`),
    request: { url: `${origin}/data`, method: "GET", headers: { "x-probe": "1" } }
  }
  const preflight = {
    ...fetch,
    requestId: "P1",
    loaderId: "",
    request: { url: `${origin}/data`, method: "OPTIONS", headers: { "Access-Control-Request-Method": "GET" } },
    initiator: { type: "preflight", requestId: "R1" },
    type: "Other",
    frameId: undefined
  }
  const answered = {
    ...landedAs(),
    requestId: "P1",
    loaderId: "",
    type: "Preflight",
    frameId: undefined,
    response: { ...landedAs().response, url: `${origin}/data`, status: 204, statusText: "No Content" }
  }
  const fetchAnswered = {
    ...landedAs(),
    requestId: "R1",
    response: { ...landedAs().response, url: `${origin}/data`, status: 200, statusText: "OK" }
  }
  const preflightReceivedHeaders = {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Headers": "x-probe"
  }
  const preflightSent = (facts: ReadonlyArray<Adapter.Fact>) =>
    facts.flatMap((fact) => fact._tag === "RequestSent" && fact.request.method === "OPTIONS" ? [fact.request] : [])
  const hopTags = (facts: ReadonlyArray<Adapter.Fact>, hop: Request.HopId) =>
    facts.flatMap((fact) => {
      if (fact._tag === "RequestSent" && fact.request.hop === hop) return [fact._tag]
      if (fact._tag === "ResponseReceived" && fact.response.hop === hop) return [fact._tag]
      if (fact._tag === "RequestFinished" && fact.hop === hop) return [fact._tag]
      return []
    })

  for (const paused of [false, true]) {
    it.effect(`gives a page's preflight the frame of the fetch it precedes${paused ? ", a route's pause first" : ""}`, () =>
      Effect.gen(function*() {
        const { state, target, page, facts } = yield* withPage()
        if (paused) {
          state.registry.add({ _tag: "Page", page: page.id }, {
            _tag: "Intercept",
            patterns: ["*"],
            phases: ["request"]
          }, state.ids.registration())
        }
        const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
        const event = { state, target, received: 0 }
        handlers.apply("Network.requestWillBeSent", fetch, event)
        if (paused) {
          handlers.apply("Fetch.requestPaused", {
            requestId: "F1",
            networkId: "P1",
            frameId: "T1",
            resourceType: "Preflight",
            request: preflight.request
          }, event)
        }
        handlers.apply("Network.requestWillBeSent", preflight, event)
        handlers.apply("Network.requestWillBeSentExtraInfo", { ...sentAs({}), requestId: "P1" }, event)
        handlers.apply("Network.responseReceivedExtraInfo", { ...received(204, {}), requestId: "P1" }, event)
        handlers.apply("Network.responseReceived", answered, event)
        yield* state.buffer.flush
        const [request] = preflightSent(facts)
        assert(request !== undefined, "the preflight is reported")
        assert.deepStrictEqual(request.initiator, {
          _tag: "Document",
          navigable: page.id,
          navigation: Option.none()
        })
        assert.deepStrictEqual(request.cause, Option.some<Request.Cause>({ _tag: "Preflight" }))
        const response = facts.find((fact) => fact._tag === "ResponseReceived" && fact.response.hop === request.hop)
        assert(response !== undefined && response._tag === "ResponseReceived", "its response is reported")
        assert.strictEqual(response.response.status, 204)
        if (paused) {
          const pause = facts.find((fact) => fact._tag === "ObligationOpened")!
          assert(pause._tag === "ObligationOpened" && pause.subject._tag === "PausedRequest")
          assert.strictEqual(pause.subject.request.hop, request.hop, "the route's pause joins the preflight")
        }
      }).pipe(Effect.scoped))
  }

  it.effect("attributes a preflight whose request event arrives before the fetch it names", () =>
    Effect.gen(function*() {
      const { state, target, page, facts } = yield* withPage()
      const handlers = Network.register(Kit.handlers<State.Event>())
      const event = { state, target, received: 0 }
      // Chromium can deliver the preflight event before the fetch event it names.
      handlers.apply("Network.requestWillBeSent", preflight, event)
      handlers.apply("Network.requestWillBeSent", fetch, event)
      handlers.apply("Network.requestWillBeSentExtraInfo", { ...sentAs({}), requestId: "P1" }, event)
      handlers.apply("Network.responseReceivedExtraInfo", { ...received(204, {}), requestId: "P1" }, event)
      handlers.apply("Network.responseReceived", answered, event)
      yield* state.buffer.flush
      const requests = preflightSent(facts)
      assert.lengthOf(requests, 1, "the preflight is published once")
      const request = requests[0]!
      assert.deepStrictEqual(request.initiator, {
        _tag: "Document",
        navigable: page.id,
        navigation: Option.none()
      })
      assert.deepStrictEqual(request.cause, Option.some<Request.Cause>({ _tag: "Preflight" }))
      const response = facts.find((fact) => fact._tag === "ResponseReceived" && fact.response.hop === request.hop)
      assert(response !== undefined && response._tag === "ResponseReceived")
      assert.strictEqual(response.response.status, 204)
    }).pipe(Effect.scoped))

  it.effect("reports a failed preflight whose session lost headers while it waited for its fetch", () =>
    Effect.gen(function*() {
      const { state, target, facts } = yield* withPage()
      const handlers = Network.register(Kit.handlers<State.Event>())
      const event = { state, target, received: 0 }
      handlers.apply("Network.requestWillBeSent", preflight, event)
      Targets.lost(state, target.session)
      handlers.apply("Network.requestWillBeSent", fetch, event)
      handlers.apply("Network.responseReceived", {
        ...answered,
        response: { ...answered.response, status: 200, statusText: "OK" }
      }, event)
      handlers.apply("Network.loadingFailed", {
        requestId: "P1",
        timestamp: 1,
        type: "Preflight",
        errorText: "net::ERR_CONNECTION_RESET",
        canceled: false
      }, event)
      yield* state.buffer.flush
      const [request] = preflightSent(facts)
      assert.isDefined(request)
      assert.deepStrictEqual(
        facts.flatMap((fact) => {
          if (fact._tag === "ResponseReceived" && fact.response.hop === request.hop) return [fact._tag]
          if (fact._tag === "RequestFailed" && fact.hop === request.hop) return [fact._tag]
          return []
        }),
        ["ResponseReceived", "RequestFailed"]
      )
    }).pipe(Effect.scoped))

  it.effect("keeps a preflight's received headers through event loss with 500 other preflights waiting", () =>
    Effect.gen(function*() {
      const { state, target, facts } = yield* withPage()
      state.targets.set(target.session, target)
      const handlers = Network.register(Kit.handlers<State.Event>())
      const event = { state, target, received: 0 }
      handlers.apply("Network.requestWillBeSent", preflight, event)
      handlers.apply("Network.responseReceivedExtraInfo", {
        ...received(204, preflightReceivedHeaders),
        requestId: "P1"
      }, event)
      for (let i = 0; i < 500; i++) {
        handlers.apply("Network.requestWillBeSent", {
          ...preflight,
          requestId: `other-preflight-${i}`,
          initiator: { ...preflight.initiator, requestId: `other-fetch-${i}` }
        }, event)
      }
      Targets.lost(state, target.session)
      handlers.apply("Network.requestWillBeSent", fetch, event)
      handlers.apply("Network.responseReceived", answered, event)
      handlers.apply("Network.loadingFinished", { requestId: "P1", timestamp: 1, encodedDataLength: 0 }, event)
      yield* state.buffer.flush
      const [request] = preflightSent(facts)
      assert.isDefined(request)
      const response = facts.find((fact) => fact._tag === "ResponseReceived" && fact.response.hop === request.hop)
      assert(response?._tag === "ResponseReceived", "the preflight delivered its already-received response")
      assert.strictEqual(response.response.headers["access-control-allow-origin"], origin)
    }).pipe(Effect.scoped))

  it.effect("forgets a session's event loss for a pending request that ends unregistered", () =>
    Effect.gen(function*() {
      const { state, target } = yield* withPage()
      state.targets.set(target.session, target)
      const handlers = Network.register(Kit.handlers<State.Event>())
      const event = { state, target, received: 0 }
      const key = State.requestKey(target, "R1")
      // A Fetch pause that came before its request event, which then fails before it is announced
      state.pendingAttribution.set(key, [{ target, fulfilled: false, url: fetch.request.url }])
      Targets.lost(state, target.session)
      assert.isTrue(state.lostWhilePending.has(key))
      handlers.apply("Network.loadingFailed", {
        requestId: "R1",
        timestamp: 1,
        type: "Fetch",
        errorText: "net::ERR_ABORTED",
        canceled: true
      }, event)
      assert.isFalse(state.lostWhilePending.has(key))
      // A later request under the same key came after the loss: nothing it reports may have been lost
      handlers.apply("Network.requestWillBeSent", fetch, event)
      const request = state.requests.get(key)
      assert.isDefined(request)
      assert.notStrictEqual(request.extraInfoUnsure, true)
    }).pipe(Effect.scoped))

  it.effect("publishes a held preflight before its buffered response and finish", () =>
    Effect.gen(function*() {
      const { state, target, page, facts } = yield* withPage()
      const handlers = Network.register(Kit.handlers<State.Event>())
      const event = { state, target, received: 0 }
      handlers.apply("Network.requestWillBeSent", preflight, event)
      handlers.apply("Network.requestWillBeSentExtraInfo", { ...sentAs({}), requestId: "P1" }, event)
      handlers.apply("Network.responseReceivedExtraInfo", { ...received(204, {}), requestId: "P1" }, event)
      handlers.apply("Network.responseReceived", answered, event)
      handlers.apply("Network.loadingFinished", { requestId: "P1", timestamp: 1, encodedDataLength: 0 }, event)
      yield* state.buffer.flush
      assert.lengthOf(facts, 0, "no preflight facts escape before its initiator is known")
      handlers.apply("Network.requestWillBeSent", fetch, event)
      yield* state.buffer.flush
      const [request] = preflightSent(facts)
      assert.isDefined(request)
      assert.deepStrictEqual(request.initiator, {
        _tag: "Document",
        navigable: page.id,
        navigation: Option.none()
      })
      assert.deepStrictEqual(
        facts.flatMap((fact) => {
          if (fact._tag === "RequestSent" && fact.request.hop === request.hop) return [fact._tag]
          if (fact._tag === "ResponseReceived" && fact.response.hop === request.hop) return [fact._tag]
          if (fact._tag === "RequestFinished" && fact.hop === request.hop) return [fact._tag]
          return []
        }),
        ["RequestSent", "ResponseReceived", "RequestFinished"]
      )
      assert.strictEqual(state.awaitingInitiator.size, 0)
      assert.strictEqual(state.earlyHeaders.size, 0)
    }).pipe(Effect.scoped))

  for (const end of ["target", "page"] as const) {
    it.effect(`drops a worker preflight whose fetch never arrives when its ${end} closes`, () =>
      Effect.gen(function*() {
        const { state, target, page, facts } = yield* withPage()
        const worker: State.TargetEntry = {
          ...target,
          page,
          kind: "worker",
          session: { ...session, key: "worker" as Protocol.SessionKey }
        }
        state.targets.set(worker.session, worker)
        const handlers = Network.register(Kit.handlers<State.Event>())
        const event = { state, target: worker, received: 0 }
        handlers.apply("Network.requestWillBeSent", preflight, event)
        handlers.apply("Network.requestWillBeSentExtraInfo", { ...sentAs({}), requestId: "P1" }, event)
        handlers.apply("Network.responseReceivedExtraInfo", { ...received(204, {}), requestId: "P1" }, event)
        handlers.apply("Network.responseReceived", answered, event)
        handlers.apply("Network.loadingFinished", { requestId: "P1", timestamp: 1, encodedDataLength: 0 }, event)
        yield* state.buffer.flush
        assert.lengthOf(facts, 0, "the request, response and finish remain unpublished")
        assert.strictEqual(state.awaitingInitiator.size, 1)
        assert.strictEqual(state.earlyHeaders.size, 1)
        assert.strictEqual(state.requests.size, 0)
        if (end === "target") {
          Targets.ended(state, worker.session, new Protocol.SessionEnded({ why: "targetDestroyed" }))
        } else {
          Tree.endPage(state, page, new Target.PageClosed({ by: "command" }), "test")
        }
        yield* state.buffer.flush
        assert.strictEqual(state.awaitingInitiator.size, 0)
        assert.strictEqual(state.earlyHeaders.size, 0)
        assert.strictEqual(state.requests.size, 0)
        assert.lengthOf(preflightSent(facts), 0, "closure does not publish the orphaned preflight")
      }).pipe(Effect.scoped))
  }

  it.effect("keeps a dedicated worker's preflight the worker's", () =>
    Effect.gen(function*() {
      const { state, target, page, facts } = yield* withPage()
      const worker: State.TargetEntry = {
        ...target,
        page,
        kind: "worker",
        ownerFrameId: "T1",
        session: { ...session, key: "worker" as Protocol.SessionKey }
      }
      state.targets.set(worker.session, worker)
      worker.realm = Tree.addRealm(state, {
        uniqueId: "worker-realm",
        contextId: 1,
        target: worker,
        frame: undefined,
        world: { _tag: "Main" },
        origin
      })
      const handlers = Network.register(Kit.handlers<State.Event>())
      const event = { state, target: worker, received: 0 }
      handlers.apply("Network.requestWillBeSent", { ...fetch, frameId: undefined }, event)
      handlers.apply("Network.requestWillBeSent", preflight, event)
      yield* state.buffer.flush
      const [request] = preflightSent(facts)
      assert(request !== undefined, "the preflight is reported")
      assert.deepStrictEqual(request.initiator, {
        _tag: "Worker",
        realm: worker.realm.id,
        navigable: Option.some(page.id)
      })
    }).pipe(Effect.scoped))

  it.effect("attributes a worker preflight reported on the page session to the worker", () =>
    Effect.gen(function*() {
      const { state, target, page, facts } = yield* withPage(session, true, true)
      // The page's session, whose target names its page, as an attached page's does
      const parent: State.TargetEntry = { ...target, page }
      const worker: State.TargetEntry = {
        ...target,
        page,
        kind: "worker",
        ownerFrameId: "T1",
        session: { ...session, key: "worker" as Protocol.SessionKey }
      }
      state.targets.set(worker.session, worker)
      worker.realm = Tree.addRealm(state, {
        uniqueId: "worker-realm",
        contextId: 1,
        target: worker,
        frame: undefined,
        world: { _tag: "Main" },
        origin
      })
      state.registry.add({ _tag: "Page", page: page.id }, {
        _tag: "Intercept",
        patterns: ["*"],
        phases: ["request"]
      }, state.ids.registration())
      const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
      const event = { state, target: worker, received: 0 }
      handlers.apply("Network.requestWillBeSent", { ...fetch, frameId: undefined }, event)
      // Chromium reports the fetch on the worker session, but its preflight and pause on the page session.
      handlers.apply("Network.requestWillBeSent", preflight, { state, target: parent, received: 0 })
      handlers.apply("Fetch.requestPaused", {
        requestId: "F1",
        networkId: "P1",
        frameId: "T1",
        resourceType: "Other",
        request: preflight.request
      }, { state, target: parent, received: 0 })
      handlers.apply("Network.requestWillBeSentExtraInfo", { ...sentAs({}), requestId: "P1" }, {
        state,
        target: parent,
        received: 0
      })
      handlers.apply("Network.responseReceivedExtraInfo", { ...received(204, {}), requestId: "P1" }, {
        state,
        target: parent,
        received: 0
      })
      handlers.apply("Network.responseReceived", answered, { state, target: parent, received: 0 })
      yield* state.buffer.flush
      const [request] = preflightSent(facts)
      assert(request !== undefined, "the preflight is reported")
      assert.deepStrictEqual(request.initiator, {
        _tag: "Worker",
        realm: worker.realm.id,
        navigable: Option.some(page.id)
      })
      const pause = facts.find((fact) => fact._tag === "ObligationOpened")!
      assert(pause._tag === "ObligationOpened" && pause.subject._tag === "PausedRequest")
      assert.deepStrictEqual(pause.subject.request.initiator, request.initiator)
      assert.strictEqual(pause.subject.request.hop, request.hop)
      const response = facts.find((fact) => fact._tag === "ResponseReceived" && fact.response.hop === request.hop)
      assert(response !== undefined && response._tag === "ResponseReceived")
      assert.strictEqual(response.response.status, 204)
      assert.deepStrictEqual(
        [page.context.requestTiming?.has(request.hop), page.context.requestSizes?.has(request.hop)],
        [true, true],
        "the context collects timing and sizes for the worker's preflight"
      )
    }).pipe(Effect.scoped))

  it.effect("attributes a preflight whose request and response arrive after its fetch finishes and retires", () =>
    Effect.gen(function*() {
      const { state, target, page, facts } = yield* withPage()
      const handlers = Network.register(Kit.handlers<State.Event>())
      const event = { state, target, received: 0 }
      // Chromium can deliver preflight ExtraInfo early and finish the renderer's fetch before the network service
      // reports the preflight's requestWillBeSent, responseReceived, and loadingFinished.
      handlers.apply("Network.requestWillBeSent", fetch, event)
      handlers.apply(
        "Network.requestWillBeSentExtraInfo",
        { ...sentAs({ "Access-Control-Request-Headers": "x-probe" }), requestId: "P1" },
        event
      )
      handlers.apply(
        "Network.responseReceivedExtraInfo",
        { ...received(204, preflightReceivedHeaders), requestId: "P1" },
        event
      )
      handlers.apply("Network.responseReceived", fetchAnswered, event)
      handlers.apply("Network.loadingFinished", { requestId: "R1", timestamp: 1, encodedDataLength: 2 }, event)
      handlers.apply("Network.requestWillBeSentExtraInfo", sentAs({ "x-probe": "1" }), event)
      handlers.apply("Network.responseReceivedExtraInfo", received(200, { "Content-Type": "application/json" }), event)
      yield* state.buffer.flush
      const fetchEntry = state.requests.get(State.requestKey(target, "R1"))
      assert.isDefined(fetchEntry, "the retired fetch stays in the bounded index")
      assert.isTrue(Deferred.isDoneUnsafe(fetchEntry.finished))
      assert.deepStrictEqual(hopTags(facts, fetchEntry.hop), ["RequestSent", "ResponseReceived", "RequestFinished"])
      assert.lengthOf(preflightSent(facts), 0, "no preflight has been reported yet")
      assert.strictEqual(state.earlyHeaders.size, 1, "preflight ExtraInfo waits in earlyHeaders")

      handlers.apply("Network.requestWillBeSent", preflight, event)
      handlers.apply("Network.responseReceived", answered, event)
      handlers.apply("Network.loadingFinished", { requestId: "P1", timestamp: 2, encodedDataLength: 0 }, event)
      yield* state.buffer.flush
      const requests = preflightSent(facts)
      assert.lengthOf(requests, 1, "the late preflight is published once")
      const request = requests[0]!
      assert.deepStrictEqual(request.initiator, {
        _tag: "Document",
        navigable: page.id,
        navigation: Option.none()
      })
      assert.deepStrictEqual(request.cause, Option.some<Request.Cause>({ _tag: "Preflight" }))
      const response = facts.find((fact) => fact._tag === "ResponseReceived" && fact.response.hop === request.hop)
      assert(response !== undefined && response._tag === "ResponseReceived", "its response is reported")
      assert.strictEqual(response.response.status, 204)
      assert.strictEqual(response.response.headers["access-control-allow-origin"], origin)
      assert.strictEqual(response.response.headers["access-control-allow-headers"], "x-probe")
      assert.deepStrictEqual(hopTags(facts, request.hop), ["RequestSent", "ResponseReceived", "RequestFinished"])
      assert.strictEqual(state.earlyHeaders.size, 0, "earlyHeaders is drained")
      assert.strictEqual(state.awaitingInitiator.size, 0)
    }).pipe(Effect.scoped))

  it.effect("publishes a preflight's response and finish when they arrive after its fetch completes", () =>
    Effect.gen(function*() {
      const { state, target, page, facts } = yield* withPage()
      const handlers = Network.register(Kit.handlers<State.Event>())
      const event = { state, target, received: 0 }
      // Chromium can report the preflight's requestWillBeSent and ExtraInfo early, finish the fetch, and only
      // deliver the preflight's responseReceived and loadingFinished afterward.
      handlers.apply("Network.requestWillBeSent", fetch, event)
      handlers.apply("Network.requestWillBeSent", preflight, event)
      handlers.apply(
        "Network.requestWillBeSentExtraInfo",
        { ...sentAs({ "Access-Control-Request-Headers": "x-probe" }), requestId: "P1" },
        event
      )
      handlers.apply(
        "Network.responseReceivedExtraInfo",
        { ...received(204, preflightReceivedHeaders), requestId: "P1" },
        event
      )
      handlers.apply("Network.requestWillBeSentExtraInfo", sentAs({ "x-probe": "1" }), event)
      handlers.apply("Network.responseReceivedExtraInfo", received(200, { "Content-Type": "application/json" }), event)
      handlers.apply("Network.responseReceived", fetchAnswered, event)
      handlers.apply("Network.loadingFinished", { requestId: "R1", timestamp: 1, encodedDataLength: 2 }, event)
      yield* state.buffer.flush
      const fetchEntry = state.requests.get(State.requestKey(target, "R1"))
      assert.isDefined(fetchEntry)
      assert.deepStrictEqual(hopTags(facts, fetchEntry.hop), ["RequestSent", "ResponseReceived", "RequestFinished"])
      const [request] = preflightSent(facts)
      assert.isDefined(request, "the preflight request is already attributed")
      assert.deepStrictEqual(request.initiator, {
        _tag: "Document",
        navigable: page.id,
        navigation: Option.none()
      })
      assert.deepStrictEqual(request.cause, Option.some<Request.Cause>({ _tag: "Preflight" }))
      assert.isUndefined(
        facts.find((fact) => fact._tag === "ResponseReceived" && fact.response.hop === request.hop),
        "the preflight response has not arrived yet"
      )

      handlers.apply("Network.responseReceived", answered, event)
      handlers.apply("Network.loadingFinished", { requestId: "P1", timestamp: 2, encodedDataLength: 0 }, event)
      yield* state.buffer.flush
      const response = facts.find((fact) => fact._tag === "ResponseReceived" && fact.response.hop === request.hop)
      assert(response !== undefined && response._tag === "ResponseReceived", "its late response is reported")
      assert.strictEqual(response.response.status, 204)
      assert.strictEqual(response.response.headers["access-control-allow-origin"], origin)
      assert.strictEqual(response.response.headers["access-control-allow-headers"], "x-probe")
      assert.deepStrictEqual(hopTags(facts, request.hop), ["RequestSent", "ResponseReceived", "RequestFinished"])
      assert.strictEqual(state.earlyHeaders.size, 0)
      assert.strictEqual(state.awaitingInitiator.size, 0)
    }).pipe(Effect.scoped))
})

describe("CdpAdapter redirect headers", () => {
  // The page's events, and the network's, which come in hop order but can overtake the page's
  const first = ["Network.requestWillBeSent", sent(`${origin}/redirect`)] as const
  const redirect = ["Network.requestWillBeSent", sent(`${origin}/landed`, { location: "/landed" })] as const
  const response = ["Network.responseReceived", landed] as const
  const sent0 = ["Network.requestWillBeSentExtraInfo", sentAs({ Cookie: "q=0" })] as const
  const sent1 = ["Network.requestWillBeSentExtraInfo", sentAs({ Cookie: "q=1" })] as const
  const received0 = [
    "Network.responseReceivedExtraInfo",
    received(302, { Location: "/landed", "Set-Cookie": "a=1" })
  ] as const
  const received1 = [
    "Network.responseReceivedExtraInfo",
    received(200, { "Content-Type": "text/plain", "Set-Cookie": "b=2" })
  ] as const

  for (
    const [name, order] of [
      ["in order", [first, sent0, received0, redirect, sent1, received1, response]],
      // These two recorded under load; the next, which fails the redirect, is the same race a step further
      ["with a hop's headers sent before its request", [sent0, first, received0, redirect, sent1, received1, response]],
      ["with the next hop's headers sent before the redirect", [
        first,
        sent0,
        received0,
        sent1,
        redirect,
        received1,
        response
      ]],
      ["with the next hop's response before the redirect", [
        first,
        sent0,
        received0,
        sent1,
        received1,
        redirect,
        response
      ]],
      ["with every ExtraInfo before the request", [sent0, received0, sent1, received1, first, redirect, response]],
      ["with the redirect before its ExtraInfo", [first, redirect, sent0, received0, sent1, received1, response]]
    ] as const
  ) {
    it.effect(`gives each hop its own headers, ${name}`, () =>
      Effect.gen(function*() {
        const { received, responses, sent } = yield* play(order)
        assert.deepStrictEqual(responses.map((response) => response.status), [302, 200])
        const [hop, last] = responses
        assert.strictEqual(hop!.headers["location"], "/landed")
        assert.isUndefined(last!.headers["location"])
        assert.strictEqual(last!.headers["set-cookie"], "b=2")
        assert.deepStrictEqual(sent, [[hop!.hop, "q=0"], [last!.hop, "q=1"]])
        assert.deepStrictEqual(received, [[hop!.hop, "a=1"], [last!.hop, "b=2"]])
      }))
  }

  for (
    const [scenario, name] of [
      ["before load end", "gives the final hop its own headers after a prefetched redirect"],
      ["after load end", "waits for both final header events past load end after a confirmed prefetch reuse"],
      ["ordinary", "keeps late redirect headers on an ordinary redirect to the same URL"],
      ["incomplete", "reports the document at load end when the redirect has incomplete timing"],
      ["lost", "releases the final response after confirmed prefetch reuse when the session loses events"]
    ] as const
  ) {
    it.effect(name, () =>
      Effect.gen(function*() {
        const start = `${origin}/redirect`
        const destination = "http://localhost:8000/landed"
        const startRequest = sent(start)
        const prefetch = { requestId: "P1", loaderId: "P1", type: "Prefetch" }
        const navigation = { requestId: "L1", loaderId: "L1", type: "Document" }
        const next = sent(destination, { location: destination })
        const redirectResponse = {
          ...next.redirectResponse,
          fromDiskCache: false,
          fromPrefetchCache: false,
          responseTime: 1005,
          timing: {
            requestTime: 1.001,
            proxyStart: -1,
            proxyEnd: -1,
            dnsStart: -1,
            dnsEnd: -1,
            connectStart: -1,
            connectEnd: -1,
            sslStart: -1,
            sslEnd: -1,
            sendStart: 0.1,
            sendEnd: 0.2,
            receiveHeadersEnd: 4
          }
        }
        const finalResponse = { ...landed.response, url: destination, mimeType: "text/html" }
        // Chromium reports the redirect's network headers under the prefetch ID. The later navigation reuses
        // the redirect response, then fetches the destination again after that site's cookies change.
        const { facts, state, target } = yield* withPage()
        state.targets.set(target.session, target)
        const handlers = Navigation.register(Network.register(Kit.handlers<State.Event>()))
        const apply = (method: string, params: unknown) =>
          handlers.apply(method, params, { state, target, received: 0 })
        const replay = (order: ReadonlyArray<readonly [string, unknown]>) => {
          for (const [method, params] of order) apply(method, params)
        }
        replay([
          ["Network.requestWillBeSent", {
            ...startRequest,
            ...prefetch,
            timestamp: 1,
            request: { ...startRequest.request, headers: { "Sec-Purpose": "prefetch" } }
          }],
          ["Network.requestWillBeSentExtraInfo", {
            ...sentAs({ "Sec-Purpose": "prefetch", Cookie: "prefetch=yes" }),
            requestId: "P1"
          }],
          ["Network.responseReceivedExtraInfo", {
            ...received(302, { Location: destination, "Set-Cookie": "redirect=yes" }),
            requestId: "P1"
          }],
          ["Network.requestWillBeSent", { ...next, ...prefetch, timestamp: 1.006, redirectResponse }],
          ["Network.requestWillBeSentExtraInfo", { ...sentAs({ "Sec-Purpose": "prefetch" }), requestId: "P1" }],
          ["Network.responseReceivedExtraInfo", { ...received(200, {}), requestId: "P1" }],
          ["Network.responseReceived", {
            ...landed,
            ...prefetch,
            timestamp: 1.009,
            response: { ...finalResponse, fromPrefetchCache: true }
          }],
          ["Network.loadingFinished", { requestId: "P1", timestamp: 1.01, encodedDataLength: 20 }],
          ["Page.frameStartedNavigating", {
            frameId: "T1",
            url: start,
            loaderId: "L1",
            navigationType: "differentDocument"
          }],
          ["Network.requestWillBeSent", {
            ...startRequest,
            ...navigation,
            timestamp: 1.05,
            initiator: { type: "other" }
          }],
          ["Network.requestWillBeSent", {
            ...next,
            ...navigation,
            timestamp: 1.051,
            initiator: { type: "other" },
            redirectResponse: scenario === "ordinary"
              ? { ...redirectResponse, responseTime: 1055, timing: { ...redirectResponse.timing, requestTime: 1.0505 } }
              : { ...redirectResponse, timing: scenario === "incomplete" ? undefined : redirectResponse.timing }
          }]
        ])
        if (scenario === "ordinary") {
          apply("Network.requestWillBeSentExtraInfo", { ...sentAs({ Cookie: "ordinary=yes" }), requestId: "L1" })
          apply("Network.responseReceivedExtraInfo", {
            ...received(302, { Location: destination, "Set-Cookie": "ordinary-redirect=yes" }),
            requestId: "L1"
          })
        }
        const finalHeaders = () => {
          apply("Network.requestWillBeSentExtraInfo", { ...sentAs({ Cookie: "final=yes" }), requestId: "L1" })
          apply("Network.responseReceivedExtraInfo", {
            ...received(200, { "Content-Type": "text/html", "Set-Cookie": "landed=yes" }),
            requestId: "L1"
          })
        }
        if (scenario === "before load end" || scenario === "ordinary") finalHeaders()
        replay([
          ["Network.responseReceived", { ...landed, ...navigation, timestamp: 1.055, response: finalResponse }],
          ["Page.frameNavigated", {
            frame: {
              id: "T1",
              loaderId: "L1",
              url: destination,
              domainAndRegistry: "",
              securityOrigin: "http://localhost:8000",
              mimeType: "text/html",
              secureContextType: "SecureLocalhost",
              crossOriginIsolatedContextType: "NotIsolated",
              gatedAPIFeatures: []
            },
            type: "Navigation"
          }],
          ["Network.loadingFinished", { requestId: "L1", timestamp: 1.07, encodedDataLength: 20 }]
        ])
        if (scenario === "after load end" || scenario === "lost") {
          yield* state.buffer.flush
          assert.isFalse(facts.some((fact) => fact._tag === "DocumentCommitted"))
          if (scenario === "lost") {
            assert.strictEqual(target.prefetchRedirects?.size, 1)
            Targets.lost(state, target.session)
            assert.strictEqual(target.prefetchRedirects?.size, 0)
          } else {
            finalHeaders()
          }
        }
        yield* state.buffer.flush
        assert.isTrue(facts.some((fact) => fact._tag === "DocumentCommitted"))
        assert.strictEqual(state.held.size, 0)
        const result = redirectHeaders(facts)
        assert.deepStrictEqual(result.responses.map(({ status, url }) => [status, url]), [
          [302, start],
          [200, destination],
          [302, start],
          [200, destination]
        ])
        const [prefetched, , redirect, final] = result.responses
        const cookieFor = (headers: typeof result.sent, hop: Request.HopId) => headers.find(([id]) => id === hop)?.[1]
        const gotFinalHeaders = scenario !== "incomplete" && scenario !== "lost"
        assert.deepStrictEqual({
          prefetchedSentCookie: cookieFor(result.sent, prefetched!.hop),
          prefetchedSetCookie: cookieFor(result.received, prefetched!.hop),
          redirectSentCookie: cookieFor(result.sent, redirect!.hop),
          redirectReceivedSetCookie: cookieFor(result.received, redirect!.hop),
          finalSentCookie: cookieFor(result.sent, final!.hop),
          finalReceivedSetCookie: cookieFor(result.received, final!.hop),
          finalResponseSetCookie: final!.headers["set-cookie"]
        }, {
          prefetchedSentCookie: "prefetch=yes",
          prefetchedSetCookie: "redirect=yes",
          redirectSentCookie: scenario === "ordinary" ? "ordinary=yes" : undefined,
          redirectReceivedSetCookie: scenario === "ordinary" ? "ordinary-redirect=yes" : undefined,
          finalSentCookie: gotFinalHeaders ? "final=yes" : undefined,
          finalReceivedSetCookie: gotFinalHeaders ? "landed=yes" : undefined,
          finalResponseSetCookie: gotFinalHeaders ? "landed=yes" : undefined
        })
      }).pipe(Effect.scoped))
  }
})

describe("CdpAdapter headers of a hop without ExtraInfo", () => {
  // A hop from a cache or a service worker gets no ExtraInfo, and says so only as it ends: by its redirect's
  // `redirectHasExtraInfo` or its response's `hasExtraInfo`. The network's events for a later hop can come first.
  const first = ["Network.requestWillBeSent", sent(`${origin}/redirect`)] as const
  const sent0 = ["Network.requestWillBeSentExtraInfo", sentAs({ Cookie: "q=0" })] as const
  const received0 = [
    "Network.responseReceivedExtraInfo",
    received(302, { Location: "/landed", "Set-Cookie": "a=1" })
  ] as const
  const sent1 = ["Network.requestWillBeSentExtraInfo", sentAs({ Cookie: "q=1" })] as const
  const received1 = [
    "Network.responseReceivedExtraInfo",
    received(200, { "Content-Type": "text/plain", "Set-Cookie": "b=2" })
  ] as const

  describe("a cached redirect to the network", () => {
    const cached = [
      "Network.requestWillBeSent",
      sent(`${origin}/landed`, { location: "/landed", hasExtraInfo: false })
    ] as const
    const response = ["Network.responseReceived", landed] as const
    for (
      const [name, order] of [
        ["in order", [first, cached, sent1, received1, response]],
        ["with the next hop's headers sent before the redirect", [first, sent1, cached, received1, response]],
        ["with the next hop's response before the redirect", [first, sent1, received1, cached, response]],
        ["with the next hop's ExtraInfo before the request", [sent1, received1, first, cached, response]]
      ] as const
    ) {
      it.effect(`gives the cached hop none of the next hop's headers, ${name}`, () =>
        Effect.gen(function*() {
          const { received, responses, sent } = yield* play(order)
          assert.deepStrictEqual(responses.map((response) => response.status), [302, 200])
          const [hop, last] = responses
          assert.strictEqual(hop!.headers["location"], "/landed")
          assert.isUndefined(hop!.headers["set-cookie"])
          assert.strictEqual(last!.headers["set-cookie"], "b=2")
          // The cached hop goes with its request event's headers, which have no cookie
          assert.deepStrictEqual(sent, [[hop!.hop, undefined], [last!.hop, "q=1"]])
          assert.deepStrictEqual(received, [[last!.hop, "b=2"]])
        }))
    }
  })

  describe("a redirect to a cached response", () => {
    const redirect = ["Network.requestWillBeSent", sent(`${origin}/landed`, { location: "/landed" })] as const
    for (
      const [name, response] of [
        ["that says it has none", landedAs({ hasExtraInfo: false, fromDiskCache: true })],
        // Chromium can say a cached response has ExtraInfo and send none
        ["that says it has some", landedAs({ hasExtraInfo: true, fromDiskCache: true })]
      ] as const
    ) {
      for (
        const [ordering, order] of [
          ["in order", [first, sent0, received0, redirect]],
          ["with the redirect before its ExtraInfo", [first, redirect, sent0, received0]]
        ] as const
      ) {
        it.effect(`gives the network's hop its headers and the cached hop its own, ${name}, ${ordering}`, () =>
          Effect.gen(function*() {
            const { received, responses, sent } = yield* play([...order, ["Network.responseReceived", response]])
            assert.deepStrictEqual(responses.map((response) => response.status), [302, 200])
            const [hop, last] = responses
            assert.strictEqual(last!.servedBy, "cache")
            assert.isUndefined(last!.headers["set-cookie"])
            assert.deepStrictEqual(sent, [[hop!.hop, "q=0"], [last!.hop, undefined]])
            assert.deepStrictEqual(received, [[hop!.hop, "a=1"]])
          }))
      }
    }
  })

  it.effect("gives a cached hop between two of the network's none of the last one's headers", () =>
    Effect.gen(function*() {
      const toCached = ["Network.requestWillBeSent", sent(`${origin}/cached`, { location: "/cached" })] as const
      const fromCached = [
        "Network.requestWillBeSent",
        sent(`${origin}/landed`, { from: "/cached", location: "/landed", hasExtraInfo: false })
      ] as const
      // Every ExtraInfo comes before the page's events
      const { received, responses, sent: sentHeaders } = yield* play([
        sent0,
        received0,
        sent1,
        received1,
        first,
        toCached,
        fromCached,
        ["Network.responseReceived", landed]
      ])
      assert.deepStrictEqual(responses.map((response) => response.status), [302, 302, 200])
      const [hop, cached, last] = responses
      assert.deepStrictEqual(sentHeaders, [[hop!.hop, "q=0"], [cached!.hop, undefined], [last!.hop, "q=1"]])
      assert.deepStrictEqual(received, [[hop!.hop, "a=1"], [last!.hop, "b=2"]])
      assert.strictEqual(last!.headers["set-cookie"], "b=2")
    }))

  it.effect("gives a request that fails the ExtraInfo that came for it", () =>
    Effect.gen(function*() {
      const failed = [
        "Network.loadingFailed",
        { requestId: "R1", timestamp: 0, type: "Fetch", errorText: "net::ERR_CONNECTION_RESET" }
      ] as const
      const { sent } = yield* play([first, sent0, failed])
      assert.deepStrictEqual(sent.map(([, cookie]) => cookie), ["q=0"])
    }))
})

describe("CdpAdapter routed response source", () => {
  for (const end of ["failure", "finish", "page", "session"]) {
    it.effect(`discards early fulfillment attribution on ${end}`, () =>
      Effect.gen(function*() {
        const { facts, state, target: original, page } = yield* withPage()
        const target: State.TargetEntry = end === "session" ? { ...original, kind: "worker" } : original
        state.targets.set(session, target)
        const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
        const event = { state, target, received: 0 }
        handlers.apply("Fetch.requestPaused", {
          requestId: "F1",
          networkId: "R1",
          frameId: "T1",
          resourceType: "Fetch",
          request: sent(`${origin}/landed`).request
        }, event)
        yield* Obligations.resolve(state, [...state.obligations.keys()][0]!, {
          _tag: "Fulfill",
          status: 200,
          headers: {},
          body: new Uint8Array()
        })
        if (end === "page") Tree.endPage(state, page, new Target.PageClosed({ by: "command" }), "test")
        else if (end === "session") Targets.ended(state, session, new Protocol.SessionEnded({ why: "targetDestroyed" }))
        else {handlers.apply(end === "failure" ? "Network.loadingFailed" : "Network.loadingFinished", {
            requestId: "R1",
            timestamp: 0,
            errorText: "net::ERR_FAILED",
            encodedDataLength: 0,
            type: "Fetch"
          }, event)}
        handlers.apply("Network.requestWillBeSent", sent(`${origin}/landed`), event)
        handlers.apply("Network.responseReceived", landedAs({ hasExtraInfo: false, fromDiskCache: false }), event)
        yield* state.buffer.flush
        const responses = facts.flatMap((fact) => fact._tag === "ResponseReceived" ? [fact.response] : [])
        assert.strictEqual(responses.length, 1)
        assert.strictEqual(responses[0]!.servedBy, "network")
      }))
  }
  for (const redirectedRequestId of [undefined, "F1"]) {
    it.effect(`keeps an early pause of a redirect's only intercepted hop off the hop before it (${redirectedRequestId ?? "no redirect id"})`, () =>
      Effect.gen(function*() {
        const { facts, state, target } = yield* withPage()
        const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
        const event = { state, target, received: 0 }
        // The first hop matches no intercept pattern, so Fetch never pauses it; the next hop's pause comes before
        // Network announces that hop.
        handlers.apply("Network.requestWillBeSent", sent(`${origin}/redirect`), event)
        handlers.apply("Fetch.requestPaused", {
          requestId: "F2",
          redirectedRequestId,
          networkId: "R1",
          frameId: "T1",
          resourceType: "Fetch",
          request: sent(`${origin}/landed`).request
        }, event)
        yield* Obligations.resolve(state, [...state.obligations.keys()][0]!, {
          _tag: "Fulfill",
          status: 200,
          headers: {},
          body: new Uint8Array()
        })
        handlers.apply(
          "Network.requestWillBeSent",
          sent(`${origin}/landed`, { location: "/landed", hasExtraInfo: false }),
          event
        )
        handlers.apply("Network.responseReceived", landedAs({ hasExtraInfo: false, fromDiskCache: false }), event)
        yield* state.buffer.flush
        const responses = facts.flatMap((fact) => fact._tag === "ResponseReceived" ? [fact.response.servedBy] : [])
        assert.deepStrictEqual(responses, ["network", "route"])
      }))
  }
  for (const phase of ["request", "response"]) {
    for (const early of [true, false]) {
      for (const repeated of early ? [false] : [false, true]) {
        for (const redirectedRequestId of [undefined, "unobserved-previous-fetch-id"]) {
          it.effect(`correlates a ${phase} pause of the only intercepted hop, Network ${early ? "later" : "earlier"}, ${repeated ? "repeated" : "different"} URL, ${redirectedRequestId ?? "no redirect id"}`, () =>
            Effect.gen(function*() {
              const { facts, state, target } = yield* withPage()
              const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
              const event = { state, target, received: 0 }
              const url = `${origin}/${repeated ? "redirect" : "landed"}`
              const redirect = () =>
                handlers.apply(
                  "Network.requestWillBeSent",
                  sent(url, {
                    location: url,
                    hasExtraInfo: false
                  }),
                  event
                )
              handlers.apply("Network.requestWillBeSent", sent(`${origin}/redirect`), event)
              if (!early) redirect()
              handlers.apply("Fetch.requestPaused", {
                requestId: "F2",
                redirectedRequestId,
                networkId: "R1",
                frameId: "T1",
                resourceType: "Fetch",
                request: sent(url).request,
                ...(phase === "response" ? { responseStatusCode: 200, responseHeaders: [] } : {})
              }, event)
              yield* Obligations.resolve(state, [...state.obligations.keys()][0]!, {
                _tag: "Fulfill",
                status: 200,
                headers: {},
                body: new Uint8Array()
              })
              if (early) redirect()
              handlers.apply("Network.responseReceived", landedAs({ hasExtraInfo: false, fromDiskCache: false }), event)
              yield* state.buffer.flush
              const responses = facts.flatMap((fact) =>
                fact._tag === "ResponseReceived" ? [fact.response.servedBy] : []
              )
              assert.deepStrictEqual(responses, ["network", "route"])
            }))
        }
      }
    }
  }
  for (const phase of ["request", "response"]) {
    it.effect(`keeps an early ${phase} pause of a repeated URL's redirect hop off the first hop when Fetch names a previous request`, () =>
      Effect.gen(function*() {
        const { facts, state, target } = yield* withPage()
        const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
        const event = { state, target, received: 0 }
        // The first hop was never paused, so no Fetch id is known for it; Chromium names the request this hop
        // redirected from even so (comment #35's probe), which only a later hop has.
        handlers.apply("Network.requestWillBeSent", sent(`${origin}/redirect`), event)
        handlers.apply("Fetch.requestPaused", {
          requestId: "F2",
          redirectedRequestId: "unobserved-previous-fetch-id",
          networkId: "R1",
          frameId: "T1",
          resourceType: "Fetch",
          request: sent(`${origin}/redirect`).request,
          ...(phase === "response" ? { responseStatusCode: 200, responseHeaders: [] } : {})
        }, event)
        yield* Obligations.resolve(state, [...state.obligations.keys()][0]!, {
          _tag: "Fulfill",
          status: 200,
          headers: {},
          body: new Uint8Array()
        })
        handlers.apply(
          "Network.requestWillBeSent",
          sent(`${origin}/redirect`, { location: `${origin}/redirect`, hasExtraInfo: false }),
          event
        )
        handlers.apply("Network.responseReceived", landedAs({ hasExtraInfo: false, fromDiskCache: false }), event)
        yield* state.buffer.flush
        const responses = facts.flatMap((fact) => fact._tag === "ResponseReceived" ? [fact.response.servedBy] : [])
        assert.deepStrictEqual(responses, ["network", "route"])
      }))
  }
  it.effect("keeps a response pause on its Fetch request after a URL override", () =>
    Effect.gen(function*() {
      const { facts, state, target } = yield* withPage()
      const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
      const event = { state, target, received: 0 }
      handlers.apply("Network.requestWillBeSent", sent(`${origin}/original`), event)
      handlers.apply("Fetch.requestPaused", {
        requestId: "F1",
        networkId: "R1",
        frameId: "T1",
        resourceType: "Fetch",
        request: sent(`${origin}/original`).request
      }, event)
      yield* Obligations.resolve(state, [...state.obligations.keys()][0]!, {
        _tag: "Continue",
        overrides: Option.some({ url: `${origin}/landed` })
      })
      handlers.apply("Fetch.requestPaused", {
        requestId: "F1",
        networkId: "R1",
        frameId: "T1",
        resourceType: "Fetch",
        request: sent(`${origin}/landed`).request,
        responseStatusCode: 200,
        responseHeaders: []
      }, event)
      yield* Obligations.resolve(state, [...state.obligations.keys()][0]!, {
        _tag: "Fulfill",
        status: 200,
        headers: {},
        body: new Uint8Array()
      })
      handlers.apply("Network.responseReceived", landedAs({ hasExtraInfo: false, fromDiskCache: false }), event)
      yield* state.buffer.flush
      const responses = facts.flatMap((fact) => fact._tag === "ResponseReceived" ? [fact.response.servedBy] : [])
      assert.deepStrictEqual(responses, ["route"])
    }))
  for (const redirectedRequestId of [undefined, "F1"]) {
    for (const first of ["before", "after", "unwanted"]) {
      it.effect(`keeps an early redirected pause off the previous hop with first pause ${first} request (${redirectedRequestId ?? "no redirect id"})`, () =>
        Effect.gen(function*() {
          const { facts, state, target: original, page } = yield* withPage()
          const target = first === "unwanted" ? { ...original, page } : original
          const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
          const event = { state, target, received: 0 }
          if (first === "after") handlers.apply("Network.requestWillBeSent", sent(`${origin}/redirect`), event)
          const pause = (requestId: string, redirectedRequestId?: string) =>
            handlers.apply("Fetch.requestPaused", {
              requestId,
              redirectedRequestId,
              networkId: "R1",
              frameId: "T1",
              resourceType: "Fetch",
              request: sent(`${origin}/redirect`).request
            }, event)
          pause("F1")
          if (first === "unwanted") {
            assert.strictEqual(state.obligations.size, 0)
            state.registry.add({ _tag: "Page", page: page.id }, {
              _tag: "Intercept",
              patterns: ["*"],
              phases: ["request"]
            }, state.ids.registration())
          } else {yield* Obligations.resolve(state, [...state.obligations.keys()][0]!, {
              _tag: "Continue",
              overrides: Option.none()
            })}
          if (first !== "after") handlers.apply("Network.requestWillBeSent", sent(`${origin}/redirect`), event)
          pause("F2", redirectedRequestId)
          yield* Obligations.resolve(state, [...state.obligations.keys()][0]!, {
            _tag: "Fulfill",
            status: 200,
            headers: {},
            body: new Uint8Array()
          })
          // The URL can repeat; Fetch's redirect identity distinguishes the hops.
          handlers.apply(
            "Network.requestWillBeSent",
            sent(`${origin}/redirect`, {
              location: "/redirect",
              hasExtraInfo: false
            }),
            event
          )
          handlers.apply("Network.responseReceived", landedAs({ hasExtraInfo: false, fromDiskCache: false }), event)
          yield* state.buffer.flush
          const responses = facts.flatMap((fact) => fact._tag === "ResponseReceived" ? [fact.response.servedBy] : [])
          assert.deepStrictEqual(responses, ["network", "route"])
        }))
    }
  }
  it.effect("attributes a fulfilled 302 and its network 200 to their own hops", () =>
    Effect.gen(function*() {
      const { facts, state, target } = yield* withPage()
      const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
      const event = { state, target, received: 0 }
      const request = sent(`${origin}/redirect`)
      handlers.apply("Network.requestWillBeSent", request, event)
      handlers.apply("Fetch.requestPaused", {
        requestId: "F1",
        networkId: "R1",
        frameId: "T1",
        resourceType: "Fetch",
        request: request.request
      }, event)
      const obligation = [...state.obligations.values()][0]!
      assert.strictEqual(obligation._tag, "PausedRequest")
      yield* Obligations.resolve(state, obligation.id, {
        _tag: "Fulfill",
        status: 302,
        headers: { location: `${origin}/landed` },
        body: new Uint8Array()
      })
      // CDP delivers the redirect response on the next request event, not responseReceived.
      handlers.apply(
        "Network.requestWillBeSent",
        sent(`${origin}/landed`, {
          location: "/landed",
          hasExtraInfo: false
        }),
        event
      )
      handlers.apply("Network.responseReceived", landedAs({ hasExtraInfo: false, fromDiskCache: false }), event)
      yield* state.buffer.flush
      const responses = facts.flatMap((fact) => fact._tag === "ResponseReceived" ? [fact.response] : [])
      assert.deepStrictEqual(
        responses.map((response) => [response.url, response.status, response.servedBy]),
        [[`${origin}/redirect`, 302, "route"], [`${origin}/landed`, 200, "network"]]
      )
      assert.notStrictEqual(responses[0]!.hop, responses[1]!.hop)
    }))

  // The failing order permutes captured events; it was not captured in the live failure.
  for (const order of ["pause before request", "request before pause", "fulfill before request"]) {
    it.effect(`attributes a fulfilled response to its route with ${order}`, () =>
      Effect.gen(function*() {
        const { facts, state, target } = yield* withPage()
        const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
        const event = { state, target, received: 0 }
        const request = sent(`${origin}/landed`)
        // The helper's target has no page attached, so the real pause handler accepts the interception
        // without requiring a declaration registry entry.
        const pause = () =>
          handlers.apply("Fetch.requestPaused", {
            requestId: "F1",
            networkId: "R1",
            frameId: "T1",
            resourceType: "Fetch",
            request: request.request
          }, event)
        if (order !== "request before pause") pause()
        if (order !== "fulfill before request") handlers.apply("Network.requestWillBeSent", request, event)
        if (order === "request before pause") pause()
        const obligations = [...state.obligations.values()]
        assert.strictEqual(obligations.length, 1)
        const obligation = obligations[0]!
        assert.strictEqual(obligation._tag, "PausedRequest")
        yield* Obligations.resolve(state, obligation.id, {
          _tag: "Fulfill",
          status: 200,
          headers: { "content-type": "text/plain" },
          body: new TextEncoder().encode("from the route")
        })
        if (order === "fulfill before request") handlers.apply("Network.requestWillBeSent", request, event)
        handlers.apply("Network.responseReceived", landedAs({ hasExtraInfo: false, fromDiskCache: false }), event)
        yield* state.buffer.flush
        const responses = facts.flatMap((fact) => fact._tag === "ResponseReceived" ? [fact.response] : [])
        assert.strictEqual(responses.length, 1)
        assert.strictEqual(responses[0]!.servedBy, "route")
        handlers.apply(
          "Network.requestWillBeSent",
          sent(`${origin}/next`, {
            from: "/landed",
            location: "/next",
            hasExtraInfo: false
          }),
          event
        )
        handlers.apply("Network.responseReceived", landedAs({ hasExtraInfo: false, fromDiskCache: false }), event)
        yield* state.buffer.flush
        const last = facts.findLast((fact) => fact._tag === "ResponseReceived")!
        assert.strictEqual(last.response.servedBy, "network")
      }))
  }
})

describe("CDP declaration release", () => {
  for (
    const reason of [
      new Protocol.SessionEnded({ why: "targetDestroyed" }),
      new Protocol.Rejected({
        method: "Emulation.clearDeviceMetricsOverride",
        reason: "Unrecognized",
        code: -1,
        description: "restore failed"
      })
    ]
  ) {
    it.effect(`releases without failing and ${reason._tag === "SessionEnded" ? "stays silent for SessionEnded" : "warns for Rejected"}`, () =>
      Effect.gen(function*() {
        const { state, target, page } = yield* withPage()
        const warnings: Array<unknown> = []
        const logger = Logger.make((entry) => {
          if (entry.logLevel === "Warn") warnings.push(entry.message)
        })
        const failingSession = {
          ...session,
          subscribe: () => Effect.succeed(Stream.never),
          send: (command: { readonly method: string }) =>
            command.method === "Emulation.clearDeviceMetricsOverride"
              ? Effect.fail(new Protocol.ProtocolError({ reason })) :
              Effect.succeed({ executionContextId: 1, result: { value: [780, 493] } })
        } as unknown as ProtocolClient.Session
        state.targets.set(failingSession, { ...target, session: failingSession, page })
        yield* Effect.scoped(Declare.declare(state, { _tag: "Page", page: page.id }, {
          _tag: "Override",
          override: { _tag: "Viewport", width: 640, height: 480, deviceScaleFactor: 1, mobile: false }
        })).pipe(Effect.provideService(Logger.CurrentLoggers, new Set([logger])))
        assert.strictEqual(warnings.length, reason._tag === "SessionEnded" ? 0 : 1)
      }))
  }
})

describe("CDP viewport on child targets", () => {
  it.effect("sends the viewport, its measurement and its clear to the top-level page only", () =>
    Effect.gen(function*() {
      const { state, target, page } = yield* withPage()
      const sent = { page: [] as Array<string>, iframe: [] as Array<string> }
      const mockFor = (kind: "page" | "iframe") =>
        ({
          ...session,
          key: kind,
          subscribe: () => Effect.succeed(Stream.never),
          send: (command: { readonly method: string }) => {
            sent[kind].push(command.method)
            if (kind === "iframe" && command.method.endsWith("DeviceMetricsOverride")) {
              return Effect.fail(
                new Protocol.ProtocolError({
                  reason: new Protocol.Rejected({
                    method: command.method,
                    reason: "Unrecognized",
                    code: -32000,
                    description: "Command can only be executed on top-level targets"
                  })
                })
              )
            }
            return Effect.succeed({ executionContextId: 1, result: { value: [780, 493] } })
          }
        }) as unknown as ProtocolClient.Session
      const top = mockFor("page")
      const child = mockFor("iframe")
      state.targets.set(top, { ...target, session: top, page })
      // Its gate would have had the browser's answer that its renderer is live
      const rendererChecked = Deferred.makeUnsafe<void>()
      Deferred.doneUnsafe(rendererChecked, Effect.void)
      state.targets.set(child, { ...target, targetId: "T2", kind: "iframe", session: child, page, rendererChecked })
      yield* Effect.scoped(Declare.declare(state, { _tag: "Page", page: page.id }, {
        _tag: "Override",
        override: { _tag: "Viewport", width: 640, height: 480, deviceScaleFactor: 1, mobile: false }
      }))
      const viewportCommands = (methods: Array<string>) =>
        methods.filter((method) => /DeviceMetricsOverride$|createIsolatedWorld$/.test(method))
      assert.deepStrictEqual(viewportCommands(sent.iframe), [])
      assert.include(sent.page, "Emulation.setDeviceMetricsOverride")
      assert.include(sent.page, "Emulation.clearDeviceMetricsOverride")
    }))
})

describe("CDP restoration cleanup", () => {
  for (const end of ["deadline", "session"] as const) {
    it.effect(`bounds absent-frame restoration after an expired operation and cleans up on ${end}`, () =>
      Effect.gen(function*() {
        const { state, page, target } = yield* withPage()
        const clock = BrowserClock.fromClock(yield* Clock.Clock)
        const measured = yield* Deferred.make<void>()
        const ended = yield* Deferred.make<void, Protocol.ProtocolError>()
        let subscriptions = 0
        let reads = 0
        let restored = false
        let clears = 0
        const warnings: Array<unknown> = []
        const logger = Logger.make((entry) => {
          if (entry.logLevel === "Warn") warnings.push(entry.message)
        })
        const mock = {
          ...session,
          subscribe: () =>
            Effect.acquireRelease(
              Effect.sync(() => {
                subscriptions++
                return Stream.fromEffect(Deferred.await(ended))
              }),
              () =>
                Effect.sync(() => {
                  subscriptions--
                })
            ),
          send: Effect.fnUntraced(function*(command: { readonly method: string }) {
            if (command.method === "Page.createIsolatedWorld") return { executionContextId: 1 }
            if (command.method === "Runtime.evaluate") {
              reads++
              if (reads > 1) yield* Deferred.succeed(measured, undefined)
              return { result: { value: reads === 1 || restored ? [780, 493] : [640, 480] } }
            }
            if (command.method === "Emulation.clearDeviceMetricsOverride") clears++
            return {}
          })
        } as unknown as ProtocolClient.Session
        const entry = { ...target, session: mock, page }
        state.targets.set(mock, entry)
        const release = yield* Effect.scoped(Declare.declare(state, { _tag: "Page", page: page.id }, {
          _tag: "Override",
          override: { _tag: "Viewport", width: 640, height: 480, deviceScaleFactor: 1, mobile: false }
        })).pipe(
          Effect.provideService(BrowserClock.CurrentClock, clock),
          Effect.provideService(Deadline.DefaultBudget, Duration.seconds(1)),
          Effect.provideService(Deadline.CurrentDeadline, Option.some(clock.now())),
          Effect.provideService(Logger.CurrentLoggers, new Set([logger])),
          Effect.forkChild({ startImmediately: true })
        )
        yield* Deferred.await(measured)
        assert.strictEqual(subscriptions, 1)
        if (end === "deadline") yield* TestClock.adjust("1 second")
        else {yield* Deferred.fail(
            ended,
            new Protocol.ProtocolError({ reason: new Protocol.SessionEnded({ why: "targetDestroyed" }) })
          )}
        yield* Fiber.join(release)
        assert.strictEqual(clears, 1, "cleanup still clears after the enclosing deadline")
        assert.strictEqual(subscriptions, 0)
        assert.strictEqual(warnings.length, end === "deadline" ? 1 : 0)
        assert.isTrue(yield* entry.viewportLock!.withPermits(1)(Effect.succeed(true)), "cleanup releases its lock")
        assert.deepStrictEqual(
          entry.viewport,
          { width: 780, height: 493 },
          "incomplete restoration keeps the original dimensions"
        )
        if (end === "deadline") {
          restored = true
          yield* Effect.scoped(Declare.declare(state, { _tag: "Page", page: page.id }, {
            _tag: "Override",
            override: { _tag: "Viewport", width: 640, height: 480, deviceScaleFactor: 1, mobile: false }
          }))
          assert.isUndefined(entry.viewport, "a later successful restoration releases the saved dimensions")
          assert.strictEqual(reads, 3, "a later override must not capture stale dimensions as its original")
          assert.strictEqual(subscriptions, 0)
        }
      }))
  }

  it.effect("does not let one target's ended session hide another target's rejection", () =>
    Effect.gen(function*() {
      const { state, page, target } = yield* withPage()
      const warnings: Array<unknown> = []
      const released: Array<string> = []
      const rejected = new Protocol.ProtocolError({
        reason: new Protocol.Rejected({
          method: "Emulation.setTimezoneOverride",
          reason: "Unrecognized",
          code: -1,
          description: "restore failed"
        })
      })
      for (const key of ["ended", "rejected"]) {
        const mock = {
          ...session,
          key,
          send: (command: { readonly params?: { readonly timezoneId?: string } }) =>
            command.params?.timezoneId === "" ?
              Effect.suspend(() => {
                released.push(key)
                return Effect.fail(
                  key === "ended"
                    ? new Protocol.ProtocolError({ reason: new Protocol.SessionEnded({ why: "targetDestroyed" }) })
                    : rejected
                )
              }) :
              Effect.succeed({})
        } as unknown as ProtocolClient.Session
        state.targets.set(mock, { ...target, session: mock, page })
      }
      yield* Effect.scoped(Declare.declare(state, { _tag: "UserContext", context: page.context.id }, {
        _tag: "Override",
        override: { _tag: "TimeZone", timeZone: "Asia/Tokyo" }
      })).pipe(Effect.provideService(
        Logger.CurrentLoggers,
        new Set([Logger.make((entry) => {
          if (entry.logLevel === "Warn") warnings.push(entry.message)
        })])
      ))
      assert.deepStrictEqual(released.sort(), ["ended", "rejected"])
      assert.strictEqual(warnings.length, 1)
    }))

  it.effect("restores only the affected context when local downloads release", () =>
    Effect.gen(function*() {
      const restored: Array<string | undefined> = []
      const mock = {
        ...session,
        send: (command: { readonly params: { readonly behavior: string; readonly browserContextId?: string } }) => {
          if (command.params.behavior === "default") restored.push(command.params.browserContextId)
          return Effect.succeed({})
        }
      } as unknown as ProtocolClient.Session
      const { state, page } = yield* withPage(mock)
      const other = { ...page.context, id: state.ids.userContext(), browserContextId: "unrelated" }
      state.contexts.set(other.id, other)
      yield* Effect.scoped(Declare.declare(state, { _tag: "UserContext", context: page.context.id }, {
        _tag: "Downloads",
        behavior: { _tag: "Deny" }
      }))
      assert.deepStrictEqual(restored, [undefined])
    }))

  for (const outcome of ["success", "failure", "interruption"] as const) {
    it.effect(`restores browser-wide downloads across concurrent disposal: ${outcome}`, () =>
      Effect.scoped(Effect.gen(function*() {
        const snapshotTaken = yield* Deferred.make<void>()
        const continueRelease = yield* Deferred.make<void>()
        const disposalSent = yield* Deferred.make<void>()
        const finishDisposal = yield* Deferred.make<void>()
        const disposed = new Set<string>()
        const restored: Array<string> = []
        const warnings: Array<unknown> = []
        const mock = {
          ...session,
          ended: Effect.void,
          send: (command: {
            readonly method: string
            readonly params: { readonly browserContextId: string; readonly behavior?: string }
          }) =>
            Effect.suspend(() => {
              const id = command.params.browserContextId
              if (command.method === "Target.disposeBrowserContext") {
                if (outcome === "success") disposed.add(id)
                return Deferred.succeed(disposalSent, undefined).pipe(
                  Effect.andThen(Deferred.await(finishDisposal)),
                  Effect.andThen(
                    outcome === "failure"
                      ? Effect.fail(
                        new Protocol.ProtocolError({ reason: new Protocol.SessionEnded({ why: "targetDestroyed" }) })
                      )
                      : Effect.succeed({})
                  )
                )
              }
              if (command.method === "Browser.setDownloadBehavior" && command.params.behavior === "default") {
                if (id === undefined) {
                  return Deferred.succeed(snapshotTaken, undefined).pipe(
                    Effect.andThen(Deferred.await(continueRelease)),
                    Effect.as({})
                  )
                }
                restored.push(id)
                if (disposed.has(id)) {
                  return Effect.fail(
                    new Protocol.ProtocolError({
                      reason: new Protocol.Rejected({
                        method: command.method,
                        reason: "Unrecognized",
                        code: -32602,
                        description: `Failed to find browser context for id ${id}`
                      })
                    })
                  )
                }
              }
              return Effect.succeed({})
            })
        } as unknown as ProtocolClient.Session
        const { state, page } = yield* withPage(mock)
        // The page session has ended, but another declaration's release snapshots the context before disposal.
        const closing = {
          ...page.context,
          id: state.ids.userContext(),
          browserContextId: "disposing",
          isDefault: false
        }
        state.contexts.set(closing.id, closing)
        state.contextsByCdp.set("disposing", closing)
        state.pages.set(page.id, { ...page, context: closing })
        const other = { ...closing, id: state.ids.userContext(), browserContextId: "live" }
        state.contexts.set(other.id, other)
        state.contextsByCdp.set("live", other)
        const lifetime = yield* Scope.make()
        yield* Declare.declare(state, { _tag: "Browser" }, {
          _tag: "Downloads",
          behavior: { _tag: "Deny" }
        }).pipe(Scope.provide(lifetime))
        const releasing = yield* Scope.close(lifetime, Exit.void).pipe(
          Effect.provideService(
            Logger.CurrentLoggers,
            new Set([Logger.make((entry) => {
              if (entry.logLevel === "Warn") warnings.push(entry.message)
            })])
          ),
          Effect.forkScoped
        )
        yield* Deferred.await(snapshotTaken)
        const removing = yield* Contexts.removeUserContext(state, closing.id).pipe(Effect.forkScoped)
        yield* Deferred.await(disposalSent)
        assert.isTrue(state.contexts.has(closing.id), "disposal has not yet replied")
        yield* Deferred.succeed(continueRelease, undefined)
        if (outcome === "interruption") yield* Fiber.interrupt(removing)
        yield* Deferred.succeed(finishDisposal, undefined)
        yield* Fiber.await(removing)
        yield* Fiber.join(releasing)
        if (outcome === "success") {
          yield* state.buffer.waitFor(() => state.contexts.has(closing.id) ? undefined : true)
          assert.isFalse(state.contextsByCdp.has("disposing"))
          assert.notInclude(restored, "disposing")
        } else {
          assert.isFalse(closing.removing)
          assert.include(restored, "disposing")
        }
        assert.include(restored, "live", "the surviving context still has its download behavior restored")
        assert.strictEqual(warnings.length, 0)
      })))
  }

  for (const retiring of [undefined, () => false, () => true]) {
    const skipped = retiring?.() === true
    it.effect(
      `${skipped ? "skips" : "sends"} the download restore when its release ${
        skipped ? "precedes the context's removal" : "leaves the context in place"
      }`,
      () =>
        Effect.scoped(Effect.gen(function*() {
          const restored: Array<string> = []
          const mock = {
            ...session,
            ended: Effect.void,
            send: (command: {
              readonly method: string
              readonly params: { readonly browserContextId?: string; readonly behavior?: string }
            }) =>
              Effect.sync(() => {
                if (command.method === "Browser.setDownloadBehavior" && command.params.behavior === "default") {
                  restored.push(command.params.browserContextId ?? "none")
                }
                return {}
              })
          } as unknown as ProtocolClient.Session
          const { state, page } = yield* withPage(mock)
          const context = new State.ContextEntry(state.ids.userContext(), "scoped", false)
          state.contexts.set(context.id, context)
          state.contextsByCdp.set("scoped", context)
          state.pages.set(page.id, { ...page, context })
          const lifetime = yield* Scope.make()
          yield* Declare.declare(state, { _tag: "UserContext", context: context.id }, {
            _tag: "Downloads",
            behavior: { _tag: "Deny" },
            ...(retiring === undefined ? {} : { retiring })
          }).pipe(Scope.provide(lifetime))
          restored.length = 0
          yield* Scope.close(lifetime, Exit.void)
          assert.deepStrictEqual(restored, skipped ? [] : ["scoped"])
        }))
    )
  }

  for (
    const [title, held, stays] of [
      ["returns from a closing page's release once a navigation is pending", "navigation", "closing"],
      ["returns from a closing page's release while a dialog is open", "dialog", "closing"],
      ["waits for the reply to a release on a page that stays open", "navigation", "open"],
      ["waits for the reply to a release on a handed-off page", "navigation", "handedOff"]
    ] as const
  ) {
    it.effect(title, () =>
      Effect.scoped(Effect.gen(function*() {
        const removed = yield* Deferred.make<void>()
        const reply = yield* Deferred.make<void>()
        const mock = {
          ...session,
          ended: Effect.void,
          send: (command: { readonly method: string }) =>
            command.method === "Page.removeScriptToEvaluateOnNewDocument"
              ? Deferred.succeed(removed, undefined).pipe(Effect.andThen(Deferred.await(reply)), Effect.as({}))
              : Effect.succeed({ identifier: "1" })
        } as unknown as ProtocolClient.Session
        const { state, page, target } = yield* withPage(mock)
        ;(target as { page: State.PageEntry }).page = page
        state.targets.set(mock, target)
        state.targetsById.set(target.targetId, target)
        const ownership = yield* Ownership.make()
        const owner = yield* Scope.make()
        const other = yield* Scope.make()
        const modelPage = (scope: Scope.Scope) =>
          ({
            contextEntry: {},
            state: { getUnsafe: () => ({ owner: Option.some(scope) }) }
          }) as unknown as Model.PageEntry
        const closingPage = modelPage(owner)
        state.closingWait = (_, release, held) => ownership.whileAnswering([closingPage], release, held)
        const lifetime = yield* Scope.fork(stays === "open" ? other : owner)
        yield* Declare.declare(state, { _tag: "Page", page: page.id }, {
          _tag: "InitScript",
          source: "1",
          world: { _tag: "Main" },
          phase: "environment",
          workers: false,
          timing: "beforeAuthorScript",
          after: []
        }).pipe(Scope.provide(lifetime))
        if (held === "navigation") state.frames.get("T1")!.pendingNavigates.add({} as never)
        else state.obligations.set("dialog" as never, { _tag: "Prompt", target } as never)
        if (stays === "handedOff") Handoff.allow(owner)
        const closing = yield* (stays === "handedOff"
          ? Handoff.handoff(owner)
          : Scope.close(stays === "closing" ? owner : other, Exit.void)).pipe(
            Effect.forkChild({ startImmediately: true })
          )
        yield* Deferred.await(removed)
        for (let i = 0; i < 20; i++) yield* Effect.yieldNow
        assert.strictEqual(closing.pollUnsafe() !== undefined, stays === "closing")
        yield* Deferred.succeed(reply, undefined)
        yield* Fiber.join(closing)
      })))
  }

  it.effect("waits for the reply on an open page of a context whose other page closes", () =>
    Effect.scoped(Effect.gen(function*() {
      const pageSession = Effect.fnUntraced(function*(key: string) {
        const removed = yield* Deferred.make<void>()
        const reply = yield* Deferred.make<void>()
        const mock = {
          ...session,
          key,
          ended: Effect.void,
          send: (command: { readonly method: string }) =>
            command.method === "Page.removeScriptToEvaluateOnNewDocument"
              ? Deferred.succeed(removed, undefined).pipe(Effect.andThen(Deferred.await(reply)), Effect.as({}))
              : Effect.succeed({ identifier: "1" })
        } as unknown as ProtocolClient.Session
        return { removed, reply, mock }
      })
      const closingSession = yield* pageSession("closing")
      const openSession = yield* pageSession("open")
      const { state, page, target } = yield* withPage(closingSession.mock)
      ;(target as { page: State.PageEntry }).page = page
      const openTarget: State.TargetEntry = {
        ...target,
        targetId: "T2",
        session: openSession.mock,
        scripts: new Map()
      }
      openTarget.event = State.dispatchContext(state, openTarget)
      const openPage: State.PageEntry = { ...page, id: state.ids.navigable(), targetId: "T2", target: openTarget }
      ;(openTarget as { page: State.PageEntry }).page = openPage
      state.pages.set(openPage.id, openPage)
      state.frames.set(
        "T2",
        Tree.newFrame({ frameId: "T2", id: openPage.id, page: openPage, parent: undefined, owner: openTarget })
      )
      for (const each of [target, openTarget]) {
        state.targets.set(each.session, each)
        state.targetsById.set(each.targetId, each)
      }
      const ownership = yield* Ownership.make()
      const closingOwner = yield* Scope.make()
      const openOwner = yield* Scope.make()
      const contextEntry = {} as Model.ContextEntry
      const modelPage = (scope: Scope.Scope) =>
        ({ contextEntry, state: { getUnsafe: () => ({ owner: Option.some(scope) }) } }) as unknown as Model.PageEntry
      const modelPages = new Map([[page.id, modelPage(closingOwner)], [openPage.id, modelPage(openOwner)]])
      state.closingWait = (ids, release, held) =>
        ownership.whileAnswering(ids.map((id) => modelPages.get(id)!), release, held)
      yield* Declare.declare(state, { _tag: "UserContext", context: page.context.id }, {
        _tag: "InitScript",
        source: "1",
        world: { _tag: "Main" },
        phase: "environment",
        workers: false,
        timing: "beforeAuthorScript",
        after: []
      }).pipe(Scope.provide(closingOwner))
      for (const frame of ["T1", "T2"]) state.frames.get(frame)!.pendingNavigates.add({} as never)
      const closing = yield* Scope.close(closingOwner, Exit.void).pipe(Effect.forkChild({ startImmediately: true }))
      yield* Deferred.await(closingSession.removed)
      yield* Deferred.await(openSession.removed)
      for (let i = 0; i < 20; i++) yield* Effect.yieldNow
      assert.isUndefined(closing.pollUnsafe())
      yield* Deferred.succeed(openSession.reply, undefined)
      yield* Fiber.join(closing)
    })))

  for (
    const [title, handedOff] of [
      ["counts a page with no owner as closing with its context", false],
      ["counts a page handed off earlier as closing with the context removed now", true]
    ] as const
  ) {
    it.effect(title, () =>
      Effect.scoped(Effect.gen(function*() {
        const ownership = yield* Ownership.make()
        const owner = yield* Scope.make()
        const remover = yield* Scope.make()
        if (handedOff) {
          Handoff.allow(owner)
          yield* Handoff.handoff(owner)
        }
        const contextEntry = {} as Model.ContextEntry
        const page = {
          contextEntry,
          state: { getUnsafe: () => ({ owner: handedOff ? Option.some(owner) : Option.none() }) }
        } as unknown as Model.PageEntry
        ownership.removedWith(contextEntry, remover, () => true)
        assert.isFalse(ownership.isClosing(page))
        yield* Scope.close(remover, Exit.void)
        assert.isTrue(ownership.isClosing(page))
      })))
  }

  for (const scope of ["Browser", "UserContext"] as const) {
    it.effect(`settles a ${scope} downloads declaration queued behind a successful context removal`, () =>
      Effect.gen(function*() {
        const disposing = yield* Deferred.make<void>()
        const disposed = yield* Deferred.make<void>()
        const writes: Array<string> = []
        const mock = {
          ...session,
          send: (command: { readonly method: string; readonly params: { readonly browserContextId?: string } }) =>
            command.method === "Target.disposeBrowserContext"
              ? Deferred.succeed(disposing, undefined).pipe(Effect.andThen(Deferred.await(disposed)), Effect.as({}))
              : Effect.sync(() => {
                writes.push(command.params.browserContextId ?? "default")
                return {}
              })
        } as unknown as ProtocolClient.Session
        const { state } = yield* withPage(mock)
        const first = new State.ContextEntry(state.ids.userContext(), "first", false)
        const second = new State.ContextEntry(state.ids.userContext(), "second", false)
        state.contexts.set(first.id, first)
        state.contextsByCdp.set("first", first)
        state.contexts.set(second.id, second)
        const removing = yield* Contexts.removeUserContext(state, first.id).pipe(Effect.forkScoped)
        yield* Deferred.await(disposing)
        const declaring = yield* Declare.declare(
          state,
          scope === "Browser" ? { _tag: scope } : { _tag: scope, context: first.id },
          { _tag: "Downloads", behavior: { _tag: "Deny" } }
        ).pipe(Effect.forkChild({ startImmediately: true }))
        assert.lengthOf(state.registry.all(), 1)
        yield* Deferred.succeed(disposed, undefined)
        yield* Fiber.join(removing)
        const result = yield* Fiber.await(declaring)
        assert.isTrue(first.disposed)
        if (scope === "Browser") {
          assert.isTrue(Exit.isSuccess(result))
          assert.deepStrictEqual(writes, ["default", "second"])
        } else {
          assert.strictEqual(Option.getOrUndefined(Exit.findErrorOption(result))?.reason._tag, "Gone")
        }
      }).pipe(Effect.scoped))
  }

  it.effect("fails a browser downloads declaration refused by a live context", () =>
    Effect.gen(function*() {
      const mock = {
        ...session,
        send: (command: { readonly method: string }) =>
          Effect.fail(
            new Protocol.ProtocolError({
              reason: new Protocol.Rejected({
                method: command.method,
                reason: "InvalidArgument",
                code: -32602,
                description: "refused"
              })
            })
          )
      } as unknown as ProtocolClient.Session
      const { state } = yield* withPage(mock)
      const result = yield* Declare.declare(state, { _tag: "Browser" }, {
        _tag: "Downloads",
        behavior: { _tag: "Deny" }
      }).pipe(Effect.exit)
      assert.strictEqual(Option.getOrUndefined(Exit.findErrorOption(result))?.reason._tag, "Protocol")
    }).pipe(Effect.scoped))

  it.effect("ends a context only once its downloads have ended, which Chromium reports after the disposal's reply", () =>
    Effect.scoped(Effect.gen(function*() {
      const sent: Array<string> = []
      const mock = {
        ...session,
        ended: Effect.void,
        send: (command: { readonly method: string; readonly params: { readonly behavior?: string } }) =>
          Effect.sync(() => {
            sent.push(
              command.method === "Browser.setDownloadBehavior"
                ? `${command.method} ${command.params.behavior}`
                : command.method
            )
            return {}
          })
      } as unknown as ProtocolClient.Session
      const { state, page, target, facts } = yield* withPage(mock)
      const context = new State.ContextEntry(state.ids.userContext(), "scoped", false)
      state.contexts.set(context.id, context)
      state.contextsByCdp.set("scoped", context)
      ;(page as { context: State.ContextEntry }).context = context
      yield* Declare.declare(state, { _tag: "UserContext", context: context.id }, {
        _tag: "Downloads",
        behavior: { _tag: "Allow", directory: "/tmp/downloads" },
        retiring: () => context.removing
      })
      const handlers = Contexts.register(Kit.handlers<State.Event>())
      handlers.apply("Browser.downloadWillBegin", {
        frameId: "T1",
        guid: "G1",
        url: "https://example.test/file",
        suggestedFilename: "file"
      }, { state, target, received: 0 })
      yield* state.buffer.flush
      sent.length = 0
      yield* Contexts.removeUserContext(state, context.id)
      assert.deepStrictEqual(sent, ["Browser.setDownloadBehavior deny", "Target.disposeBrowserContext"])
      for (let i = 0; i < 10; i++) yield* Effect.yieldNow
      assert.isTrue(state.contexts.has(context.id), "the download hasn't ended")
      assert.notInclude(facts.map((fact) => fact._tag), "UserContextRemoved")
      handlers.apply("Browser.downloadProgress", {
        guid: "G1",
        totalBytes: 15,
        receivedBytes: 15,
        state: "canceled"
      }, { state, target, received: 0 })
      yield* state.buffer.flush
      yield* state.buffer.waitFor(() => state.contexts.has(context.id) ? undefined : true)
      const tags = facts.map((fact) => fact._tag)
      assert.isBelow(tags.indexOf("DownloadEnded"), tags.indexOf("UserContextRemoved"))
    })))

  it.effect("forgets a context's ended frames once its downloads declaration is released", () =>
    Effect.scoped(Effect.gen(function*() {
      const mock = { ...session, ended: Effect.void } as unknown as ProtocolClient.Session
      const { state, page, target } = yield* withPage(mock)
      const context = new State.ContextEntry(state.ids.userContext(), "handed-off", false)
      state.contexts.set(context.id, context)
      state.contextsByCdp.set("handed-off", context)
      ;(page as { context: State.ContextEntry }).context = context
      const lifetime = yield* Scope.make()
      yield* Declare.declare(state, { _tag: "UserContext", context: context.id }, {
        _tag: "Downloads",
        behavior: { _tag: "Allow", directory: "/tmp/downloads" }
      }).pipe(Scope.provide(lifetime))
      const child = Tree.addFrame(state, "child", state.frames.get("T1")!, target)
      Tree.removeFrame(state, child, new Target.FrameDetached({}), "frame detached while downloads are allowed")
      assert.strictEqual(state.retiredFrames.get("child"), context)
      yield* Scope.close(lifetime, Exit.void)
      assert.strictEqual(state.retiredFrames.size, 0)
      assert.isUndefined(context.retiredFrames)
      const later = Tree.addFrame(state, "later", state.frames.get("T1")!, target)
      Tree.removeFrame(state, later, new Target.FrameDetached({}), "frame detached with no declared directory")
      assert.strictEqual(state.retiredFrames.size, 0)
    })))

  it.effect("forgets retired frames when handoff times out waiting for the context lock", () =>
    Effect.flatMap(Clock.Clock, (clock) =>
      Effect.scoped(Effect.gen(function*() {
        const sent = yield* Deferred.make<void>()
        const reply = yield* Deferred.make<void>()
        let hold = false
        const mock = {
          ...session,
          ended: Effect.void,
          send: (command: { readonly method: string }) =>
            command.method === "Browser.setDownloadBehavior" && hold
              ? Deferred.succeed(sent, undefined).pipe(Effect.andThen(Deferred.await(reply)), Effect.as({}))
              : Effect.succeed({})
        } as unknown as ProtocolClient.Session
        const { state, page, target } = yield* withPage(mock)
        const context = new State.ContextEntry(state.ids.userContext(), "handed-off", false)
        state.contexts.set(context.id, context)
        state.contextsByCdp.set("handed-off", context)
        ;(page as { context: State.ContextEntry }).context = context
        const lifetime = yield* Scope.make()
        yield* Declare.declare(state, { _tag: "UserContext", context: context.id }, {
          _tag: "Downloads",
          behavior: { _tag: "Allow", directory: "/tmp/downloads" }
        }).pipe(Scope.provide(lifetime))
        const child = Tree.addFrame(state, "child", state.frames.get("T1")!, target)
        Tree.removeFrame(state, child, new Target.FrameDetached({}), "frame detached before handoff")
        assert.strictEqual(state.retiredFrames.get("child"), context)
        hold = true
        const applying = yield* Declare.applyDownloads(state, context).pipe(Effect.forkScoped)
        yield* Deferred.await(sent)
        Handoff.allow(lifetime)
        const handingOff = yield* Handoff.handoff(lifetime).pipe(Effect.forkChild({ startImmediately: true }))
        yield* TestClock.adjust("1 second")
        yield* Fiber.join(handingOff)
        assert.isTrue(Option.isNone(state.registry.downloads(context.id)), "the declaration was removed locally")
        yield* Deferred.succeed(reply, undefined)
        yield* Fiber.join(applying)
        yield* state.buffer.flush
        assert.isTrue(state.contexts.has(context.id), "handoff leaves the context open")
        assert.strictEqual(state.retiredFrames.size, 0, "expired browser cleanup must not retain local frame history")
        assert.isUndefined(context.retiredFrames)
      })).pipe(Effect.provideService(BrowserClock.CurrentClock, BrowserClock.fromClock(clock)))))

  it.effect("sends nothing more for a removal interrupted by the connection closing", () =>
    Effect.scoped(Effect.gen(function*() {
      const sent: Array<string> = []
      const disposing = yield* Deferred.make<void>()
      const mock = {
        ...session,
        ended: Effect.void,
        send: (command: { readonly method: string }) =>
          Effect.suspend(() => {
            sent.push(command.method)
            return command.method === "Target.disposeBrowserContext"
              ? Deferred.succeed(disposing, undefined).pipe(Effect.andThen(Effect.never))
              : Effect.succeed({})
          })
      } as unknown as ProtocolClient.Session
      const connection = yield* Scope.make()
      const state = { ...(yield* withPage(mock)).state, cleanupScope: connection }
      const context = new State.ContextEntry(state.ids.userContext(), "silent", false)
      state.contexts.set(context.id, context)
      state.contextsByCdp.set("silent", context)
      const removing = yield* Contexts.removeUserContext(state, context.id).pipe(
        Effect.forkChild({ startImmediately: true })
      )
      yield* Deferred.await(disposing)
      sent.length = 0
      // As the connection's scope closes: closed first, then what was forked in it is interrupted
      yield* Scope.close(connection, Exit.void)
      yield* Fiber.interrupt(removing)
      assert.deepStrictEqual(sent, [])
    })))

  it.effect("rolls back a removal Chromium refuses as the connection closes", () =>
    Effect.scoped(Effect.gen(function*() {
      const sent: Array<string> = []
      const mock = {
        ...session,
        ended: Effect.void,
        send: (command: { readonly method: string }) =>
          Effect.suspend(() => {
            sent.push(command.method)
            return command.method === "Target.disposeBrowserContext"
              ? Effect.fail(
                new Protocol.ProtocolError({
                  reason: new Protocol.Rejected({
                    method: command.method,
                    reason: "Unrecognized",
                    code: -32000,
                    description: "refused"
                  })
                })
              )
              : Effect.succeed({})
          })
      } as unknown as ProtocolClient.Session
      const connection = yield* Scope.make()
      const state = { ...(yield* withPage(mock)).state, cleanupScope: connection }
      const context = new State.ContextEntry(state.ids.userContext(), "refused", false)
      state.contexts.set(context.id, context)
      state.contextsByCdp.set("refused", context)
      yield* Scope.close(connection, Exit.void)
      assert.isTrue(Exit.isFailure(yield* Effect.exit(Contexts.removeUserContext(state, context.id))))
      assert.deepStrictEqual(sent, ["Target.disposeBrowserContext", "Browser.setDownloadBehavior"])
    })))

  it.effect("denies a retiring context's downloads before disposing it, its declaration already released", () =>
    Effect.scoped(Effect.gen(function*() {
      const sent: Array<string> = []
      const mock = {
        ...session,
        ended: Effect.void,
        send: (command: { readonly method: string; readonly params: { readonly behavior?: string } }) =>
          Effect.sync(() => {
            sent.push(
              command.method === "Browser.setDownloadBehavior"
                ? `${command.method} ${command.params.behavior}`
                : command.method
            )
            return {}
          })
      } as unknown as ProtocolClient.Session
      const { state, page } = yield* withPage(mock)
      const context = new State.ContextEntry(state.ids.userContext(), "retiring", false)
      state.contexts.set(context.id, context)
      state.contextsByCdp.set("retiring", context)
      ;(page as { context: State.ContextEntry }).context = context
      const lifetime = yield* Scope.make()
      yield* Declare.declare(state, { _tag: "UserContext", context: context.id }, {
        _tag: "Downloads",
        behavior: { _tag: "Allow", directory: "/tmp/downloads" },
        retiring: () => true
      }).pipe(Scope.provide(lifetime))
      // A context the library created releases its declarations, as retiring, before it is removed
      yield* Scope.close(lifetime, Exit.void)
      sent.length = 0
      yield* Contexts.removeUserContext(state, context.id)
      assert.deepStrictEqual(sent, ["Browser.setDownloadBehavior deny", "Target.disposeBrowserContext"])
    })))

  it.effect("attributes a late download after a retiring context releases its declarations", () =>
    Effect.scoped(Effect.gen(function*() {
      const { state, page, target } = yield* withPage()
      const context = new State.ContextEntry(state.ids.userContext(), "retiring", false)
      state.contexts.set(context.id, context)
      state.contextsByCdp.set("retiring", context)
      ;(page as { context: State.ContextEntry }).context = context
      const lifetime = yield* Scope.make()
      yield* Declare.declare(state, { _tag: "UserContext", context: context.id }, {
        _tag: "Downloads",
        behavior: { _tag: "Allow", directory: "/tmp/downloads" },
        retiring: () => true
      }).pipe(Scope.provide(lifetime))
      yield* Scope.close(lifetime, Exit.void)
      assert.isTrue(Option.isNone(state.registry.downloads(context.id)))
      Tree.endPage(state, page, new Target.PageClosed({ by: "script" }), "page ended during context retirement")
      const handlers = Contexts.register(Kit.handlers<State.Event>())
      handlers.apply("Browser.downloadWillBegin", {
        frameId: "T1",
        guid: "late",
        url: "https://example.test/file",
        suggestedFilename: "file"
      }, { state, target, received: 0 })
      yield* state.buffer.flush
      assert.strictEqual(state.downloads.get("late")?.context, context, "retirement still needs download attribution")
    })))

  it.effect("leaves a new context's download behavior to the declaration that follows its creation", () =>
    Effect.scoped(Effect.gen(function*() {
      const sent: Array<string> = []
      const mock = {
        ...session,
        send: (command: { readonly method: string }) =>
          Effect.sync(() => {
            sent.push(command.method)
            return command.method === "Target.createBrowserContext" ? { browserContextId: "created" } : {}
          })
      } as unknown as ProtocolClient.Session
      const { state } = yield* withPage(mock)
      sent.length = 0
      yield* Contexts.createUserContext(state, {
        proxy: Option.none(),
        acceptInsecureCerts: false,
        downloadsDeclared: true
      })
      assert.deepStrictEqual(sent, ["Target.createBrowserContext"])
      yield* Contexts.createUserContext(state, { proxy: Option.none(), acceptInsecureCerts: false })
      assert.deepStrictEqual(sent.slice(1), ["Target.createBrowserContext", "Browser.setDownloadBehavior"])
    })))

  it.effect("attributes a retired frame's download in a context created after browser-wide Allow", () =>
    Effect.scoped(Effect.gen(function*() {
      const applied: Array<string | undefined> = []
      const mock = {
        ...session,
        send: (command: {
          readonly method: string
          readonly params: { readonly behavior?: string; readonly browserContextId?: string }
        }) =>
          Effect.sync(() => {
            if (command.method === "Target.createBrowserContext") return { browserContextId: "later" }
            if (command.params.behavior === "allowAndName") applied.push(command.params.browserContextId)
            return {}
          })
      } as unknown as ProtocolClient.Session
      const { state, page, target } = yield* withPage(mock)
      yield* Declare.declare(state, { _tag: "Browser" }, {
        _tag: "Downloads",
        behavior: { _tag: "Allow", directory: "/tmp/downloads" }
      })
      const id = yield* Contexts.createUserContext(state, { proxy: Option.none(), acceptInsecureCerts: false })
      const context = state.contexts.get(id)!
      assert.include(applied, "later", "the new context inherits the browser's download directory")
      ;(page as { context: State.ContextEntry }).context = context
      const child = Tree.addFrame(state, "child", state.frames.get("T1")!, target)
      Tree.removeFrame(state, child, new Target.FrameDetached({}), "frame detached in the later context")
      const handlers = Contexts.register(Kit.handlers<State.Event>())
      handlers.apply("Browser.downloadWillBegin", {
        frameId: "child",
        guid: "later-download",
        url: "https://example.test/file",
        suggestedFilename: "file"
      }, { state, target, received: 0 })
      yield* state.buffer.flush
      assert.strictEqual(state.downloads.get("later-download")?.context, context)
    })))

  it.effect("does not retain detached frames of an externally discovered context", () =>
    Effect.scoped(Effect.gen(function*() {
      const { state, page, target } = yield* withPage()
      state.contexts.get(state.defaultContext)!.browserContextId = "default"
      const context = Tree.contextFor(state, "external")
      assert.isFalse(context.isDefault)
      ;(page as { context: State.ContextEntry }).context = context
      const parent = state.frames.get("T1")!
      for (const frameId of ["external-child-1", "external-child-2"]) {
        const child = Tree.addFrame(state, frameId, parent, target)
        Tree.removeFrame(state, child, new Target.FrameDetached({}), "external page removed its iframe")
      }
      yield* state.buffer.flush
      assert.strictEqual(state.frames.size, 1, "only the live main frame remains")
      assert.strictEqual(
        state.retiredFrames.size,
        0,
        "an external context has no owned removal to release this history"
      )
      assert.strictEqual(context.retiredFrames?.size ?? 0, 0)
    })))

  for (const closedPage of [false, true]) {
    it.effect(`waits for a download reported after its ${closedPage ? "page closed" : "frame detached"}, before disposal`, () =>
      Effect.scoped(Effect.gen(function*() {
        const sent: Array<string> = []
        const mock = {
          ...session,
          ended: Effect.void,
          send: (command: { readonly method: string; readonly params: { readonly behavior?: string } }) =>
            Effect.sync(() => {
              sent.push(
                command.method === "Browser.setDownloadBehavior"
                  ? `${command.method} ${command.params.behavior}`
                  : command.method
              )
              return {}
            })
        } as unknown as ProtocolClient.Session
        const { state, page, target, facts } = yield* withPage(mock)
        const context = new State.ContextEntry(state.ids.userContext(), "scoped", false)
        state.contexts.set(context.id, context)
        state.contextsByCdp.set("scoped", context)
        ;(page as { context: State.ContextEntry }).context = context
        yield* Declare.declare(state, { _tag: "UserContext", context: context.id }, {
          _tag: "Downloads",
          behavior: { _tag: "Allow", directory: "/tmp/downloads" },
          retiring: () => context.removing
        })
        const frameId = closedPage ? "T1" : "child"
        if (closedPage) {
          Tree.endPage(state, page, new Target.PageClosed({ by: "script" }), "page closed before download announcement")
        } else {
          const child = Tree.addFrame(state, frameId, state.frames.get("T1")!, target)
          Tree.removeFrame(state, child, new Target.FrameDetached({}), "frame detached before download announcement")
        }
        const handlers = Contexts.register(Kit.handlers<State.Event>())
        handlers.apply("Browser.downloadWillBegin", {
          frameId,
          guid: "G1",
          url: "https://example.test/file",
          suggestedFilename: "file"
        }, { state, target, received: 0 })
        yield* state.buffer.flush
        sent.length = 0
        yield* Contexts.removeUserContext(state, context.id)
        assert.include(sent, "Target.disposeBrowserContext")
        for (let i = 0; i < 10; i++) yield* Effect.yieldNow
        assert.isTrue(state.contexts.has(context.id), "the download hasn't ended")
        assert.notInclude(facts.map((fact) => fact._tag), "UserContextRemoved")
        handlers.apply("Browser.downloadProgress", {
          guid: "G1",
          totalBytes: 15,
          receivedBytes: 15,
          state: "canceled"
        }, { state, target, received: 0 })
        yield* state.buffer.flush
        yield* state.buffer.waitFor(() => state.contexts.has(context.id) ? undefined : true)
        const tags = facts.map((fact) => fact._tag)
        assert.isBelow(tags.indexOf("DownloadEnded"), tags.indexOf("UserContextRemoved"))
      })))
  }

  const declarationSession = (sent: Array<string>, refuseDisposal = false) =>
    ({
      ...session,
      ended: Effect.void,
      send: (command: { readonly method: string; readonly params: { readonly enabled?: boolean } }) =>
        command.method === "Target.disposeBrowserContext" && refuseDisposal
          ? Effect.fail(
            new Protocol.ProtocolError({
              reason: new Protocol.Rejected({
                method: command.method,
                reason: "Unrecognized",
                code: -32000,
                description: "refused"
              })
            })
          )
          : Effect.sync(() => {
            if (command.method === "Fetch.disable" || command.method === "Page.setInterceptFileChooserDialog") {
              sent.push(command.method)
            }
            return {}
          })
    }) as unknown as ProtocolClient.Session

  const withContextPage = Effect.fnUntraced(function*(mock: ProtocolClient.Session) {
    const { state, page, target } = yield* withPage(mock)
    const context = new State.ContextEntry(state.ids.userContext(), "scoped", false)
    state.contexts.set(context.id, context)
    state.contextsByCdp.set("scoped", context)
    const scoped = { ...page, context }
    state.pages.set(page.id, scoped)
    const scopedTarget = { ...target, page: scoped }
    state.targets.set(mock, scopedTarget)
    return { state, context, target: scopedTarget }
  })

  for (const retiring of [undefined, () => false, () => true]) {
    const skipped = retiring?.() === true
    it.effect(
      `${skipped ? "skips" : "sends"} the file chooser and challenge retractions when its release ${
        skipped ? "precedes the context's removal" : "leaves the context in place"
      }`,
      () =>
        Effect.scoped(Effect.gen(function*() {
          const sent: Array<string> = []
          const { state, context } = yield* withContextPage(declarationSession(sent))
          const scope = { _tag: "UserContext", context: context.id } as const
          const lifetime = yield* Scope.make()
          const flag = retiring === undefined ? {} : { retiring }
          yield* Declare.declare(state, scope, { _tag: "FileChooser", ...flag }).pipe(Scope.provide(lifetime))
          yield* Declare.declare(state, scope, { _tag: "Challenges", ...flag }).pipe(Scope.provide(lifetime))
          sent.length = 0
          yield* Scope.close(lifetime, Exit.void)
          assert.deepStrictEqual(
            sent.sort(),
            skipped ? [] : ["Fetch.disable", "Page.setInterceptFileChooserDialog"]
          )
        }))
    )
  }

  it.effect("restores the file chooser and challenge retractions when the context's disposal is refused", () =>
    Effect.scoped(Effect.gen(function*() {
      const sent: Array<string> = []
      const { state, context, target } = yield* withContextPage(declarationSession(sent, true))
      const scope = { _tag: "UserContext", context: context.id } as const
      const lifetime = yield* Scope.make()
      yield* Declare.declare(state, scope, { _tag: "FileChooser", retiring: () => true }).pipe(Scope.provide(lifetime))
      yield* Declare.declare(state, scope, { _tag: "Challenges", retiring: () => true }).pipe(Scope.provide(lifetime))
      yield* Scope.close(lifetime, Exit.void)
      sent.length = 0
      const staleKey = target.intercepts
      const exit = yield* Effect.exit(Contexts.removeUserContext(state, context.id))
      assert.isTrue(Exit.isFailure(exit))
      assert.notStrictEqual(target.intercepts, staleKey, "interception was applied again")
      assert.deepStrictEqual(sent.sort(), ["Fetch.disable", "Page.setInterceptFileChooserDialog"])
    })))

  for (const rejected of ["Browser.setDownloadBehavior", "Fetch.disable"]) {
    it.effect(`restores independent declarations after refused disposal even when ${rejected} rejects`, () =>
      Effect.scoped(Effect.gen(function*() {
        const sent: Array<string> = []
        const base = declarationSession(sent, true)
        let restoring = false
        const mock = {
          ...base,
          send: (command: Parameters<ProtocolClient.Session["send"]>[0]) =>
            restoring && command.method === rejected
              ? Effect.fail(
                new Protocol.ProtocolError({
                  reason: new Protocol.Rejected({
                    method: command.method,
                    reason: "Unrecognized",
                    code: -32000,
                    description: "restoration refused"
                  })
                })
              )
              : base.send(command)
        } as ProtocolClient.Session
        const { state, context } = yield* withContextPage(mock)
        const scope = { _tag: "UserContext", context: context.id } as const
        const lifetime = yield* Scope.make()
        yield* Declare.declare(state, scope, { _tag: "FileChooser", retiring: () => true }).pipe(
          Scope.provide(lifetime)
        )
        yield* Declare.declare(state, scope, { _tag: "Challenges", retiring: () => true }).pipe(Scope.provide(lifetime))
        sent.length = 0
        yield* Scope.close(lifetime, Exit.void)
        restoring = true
        const exit = yield* Effect.exit(Contexts.removeUserContext(state, context.id))
        assert.isTrue(Exit.isFailure(exit))
        assert.include(sent, "Page.setInterceptFileChooserDialog", "file chooser retraction is independent")
        if (rejected === "Browser.setDownloadBehavior") {
          assert.include(sent, "Fetch.disable", "interception retraction is independent of downloads")
        }
      })))
  }

  it.effect("restores the download behavior and leaves the context usable when its disposal is refused", () =>
    Effect.scoped(Effect.gen(function*() {
      const restored: Array<string> = []
      const mock = {
        ...session,
        ended: Effect.void,
        send: (command: {
          readonly method: string
          readonly params: { readonly browserContextId?: string; readonly behavior?: string }
        }) =>
          command.method === "Target.disposeBrowserContext"
            ? Effect.fail(
              new Protocol.ProtocolError({
                reason: new Protocol.Rejected({
                  method: "Target.disposeBrowserContext",
                  reason: "Unrecognized",
                  code: -32000,
                  description: "refused"
                })
              })
            )
            : Effect.sync(() => {
              if (command.method === "Browser.setDownloadBehavior" && command.params.behavior === "default") {
                restored.push(command.params.browserContextId ?? "none")
              }
              return {}
            })
      } as unknown as ProtocolClient.Session
      const { state, page } = yield* withPage(mock)
      const context = new State.ContextEntry(state.ids.userContext(), "kept", false)
      state.contexts.set(context.id, context)
      state.contextsByCdp.set("kept", context)
      state.pages.set(page.id, { ...page, context })
      const exit = yield* Effect.exit(Contexts.removeUserContext(state, context.id))
      assert.isTrue(Exit.isFailure(exit))
      assert.isFalse(context.removing)
      assert.notOk(context.disposed)
      assert.deepStrictEqual(restored, ["kept"])
    })))

  it.effect("holds disposal until a download restore already sent to the context has replied", () =>
    Effect.scoped(Effect.gen(function*() {
      const restoreSent = yield* Deferred.make<void>()
      const finishRestore = yield* Deferred.make<void>()
      const order: Array<string> = []
      const mock = {
        ...session,
        ended: Effect.void,
        send: (command: {
          readonly method: string
          readonly params: { readonly browserContextId?: string; readonly behavior?: string }
        }) =>
          Effect.suspend(() => {
            if (command.method === "Target.disposeBrowserContext") {
              order.push("dispose")
              return Effect.succeed({})
            }
            if (
              command.method === "Browser.setDownloadBehavior" && command.params.behavior === "default" &&
              command.params.browserContextId === "disposing"
            ) {
              order.push("restore sent")
              return Deferred.succeed(restoreSent, undefined).pipe(
                Effect.andThen(Deferred.await(finishRestore)),
                Effect.andThen(Effect.sync(() => order.push("restore replied"))),
                Effect.as({})
              )
            }
            return Effect.succeed({})
          })
      } as unknown as ProtocolClient.Session
      const { state, page } = yield* withPage(mock)
      const closing = new State.ContextEntry(state.ids.userContext(), "disposing", false)
      state.contexts.set(closing.id, closing)
      state.contextsByCdp.set("disposing", closing)
      state.pages.set(page.id, { ...page, context: closing })
      const lifetime = yield* Scope.make()
      yield* Declare.declare(state, { _tag: "Browser" }, {
        _tag: "Downloads",
        behavior: { _tag: "Deny" }
      }).pipe(Scope.provide(lifetime))
      const releasing = yield* Scope.close(lifetime, Exit.void).pipe(Effect.forkScoped)
      yield* Deferred.await(restoreSent)
      const removing = yield* Contexts.removeUserContext(state, closing.id).pipe(Effect.forkScoped)
      yield* Effect.yieldNow
      yield* Effect.yieldNow
      assert.deepStrictEqual(order, ["restore sent"], "disposal waits for the restore in flight")
      yield* Deferred.succeed(finishRestore, undefined)
      yield* Fiber.join(releasing)
      yield* Fiber.join(removing)
      assert.deepStrictEqual(order, ["restore sent", "restore replied", "dispose"])
    })))

  it.effect("continues download cleanup after an ended context and warns for a rejected one", () =>
    Effect.gen(function*() {
      const { state, page } = yield* withPage()
      const warnings: Array<unknown> = []
      const released: Array<string> = []
      page.context.browserContextId = "ended"
      const other = { ...page.context, id: state.ids.userContext(), browserContextId: "rejected" }
      state.contexts.set(other.id, other)
      const mock = {
        ...session,
        send: (command: { readonly params: { readonly behavior: string; readonly browserContextId: string } }) =>
          command.params.behavior === "default" ?
            Effect.suspend(() => {
              released.push(command.params.browserContextId)
              return Effect.fail(
                new Protocol.ProtocolError({
                  reason: command.params.browserContextId === "ended"
                    ? new Protocol.SessionEnded({ why: "targetDestroyed" }) :
                    new Protocol.Rejected({
                      method: "Browser.setDownloadBehavior",
                      reason: "Unrecognized",
                      code: -1,
                      description: "restore failed"
                    })
                })
              )
            }) :
            Effect.succeed({})
      } as unknown as ProtocolClient.Session
      yield* Effect.scoped(
        Declare.declare({ ...state, root: () => mock }, { _tag: "Browser" }, {
          _tag: "Downloads",
          behavior: { _tag: "Deny" }
        })
      ).pipe(Effect.provideService(
        Logger.CurrentLoggers,
        new Set([Logger.make((entry) => {
          if (entry.logLevel === "Warn") warnings.push(entry.message)
        })])
      ))
      assert.deepStrictEqual(released, ["ended", "rejected"])
      assert.strictEqual(warnings.length, 1)
    }))
})

describe("CDP cache confirmation", () => {
  it.effect("shares an outstanding cache confirmation with another declaration of the same value", () =>
    Effect.gen(function*() {
      const written = yield* Deferred.make<void>()
      const reply = yield* Deferred.make<void>()
      const mock = {
        ...session,
        start: Effect.fnUntraced(function*(command: { readonly params: { readonly cacheDisabled: boolean } }) {
          yield* Deferred.succeed(written, undefined)
          return command.params.cacheDisabled ? Deferred.await(reply) : Effect.void
        })
      } as unknown as ProtocolClient.Session
      const { state, page, target } = yield* withPage(mock)
      state.targets.set(mock, { ...target, page })
      const registration = Declare.declare(state, { _tag: "Page", page: page.id }, {
        _tag: "Intercept",
        patterns: ["*"],
        phases: ["request"]
      })
      yield* Effect.gen(function*() {
        const first = yield* registration.pipe(Effect.forkChild)
        yield* Deferred.await(written)
        const second = yield* registration.pipe(Effect.forkChild)
        yield* TestClock.adjust("0 millis")
        assert.isUndefined(first.pollUnsafe())
        assert.isUndefined(second.pollUnsafe())
        yield* Deferred.succeed(reply, undefined)
        yield* Fiber.join(first)
        yield* Fiber.join(second)
      }).pipe(Effect.ensuring(Deferred.succeed(reply, undefined)))
    }))

  // The browser may take in a committed document after it answered `Fetch.enable`: that document kept the loaders its
  // commit carried, so the declaration enables again, until no document came in between
  it.effect("enables interception again while the browser takes in a document after the reply", () =>
    Effect.gen(function*() {
      const sent: Array<string> = []
      let received = 0
      let commits = 2
      const mock: ProtocolClient.Session = {
        ...session,
        start: () => Effect.succeed(Effect.void),
        sendSequenced: (command: { readonly method: string }) =>
          Effect.sync(() => {
            sent.push(command.method)
            received += 2
            if (command.method === "Runtime.evaluate" && commits-- > 0) {
              state.targets.get(mock)!.policyUpdated = received - 1
            }
            return { result: {}, received }
          })
      } as unknown as ProtocolClient.Session
      const { state, page, target } = yield* withPage(mock)
      state.targets.set(mock, { ...target, page })
      yield* Declare.declare(state, { _tag: "Page", page: page.id }, {
        _tag: "Intercept",
        patterns: ["*"],
        phases: ["request"]
      })
      assert.deepStrictEqual(sent, [
        "Fetch.enable",
        "Runtime.evaluate",
        "Fetch.enable",
        "Runtime.evaluate",
        "Fetch.enable",
        "Runtime.evaluate"
      ])
    }))
})

describe("CDP viewport override and its baseline", () => {
  const override = {
    _tag: "Override",
    override: { _tag: "Viewport", width: 640, height: 480, deviceScaleFactor: 1, mobile: false }
  } as const

  // Chromium ends a `Runtime.evaluate` in flight across a cross-process navigation, and answers none where a page has
  // no default context yet: neither stopped the override before it needed a read
  it.effect("applies the override when reading the page's dimensions is rejected", () =>
    Effect.gen(function*() {
      const { state, page, target } = yield* withPage()
      const methods: Array<string> = []
      const mock = {
        ...session,
        subscribe: () => Effect.succeed(Stream.never),
        send: (command: { readonly method: string }) => {
          methods.push(command.method)
          if (command.method === "Page.createIsolatedWorld") return Effect.succeed({ executionContextId: 1 })
          return command.method === "Runtime.evaluate"
            ? Effect.fail(
              new Protocol.ProtocolError({
                reason: new Protocol.Rejected({
                  method: command.method,
                  reason: "Unrecognized",
                  code: -32000,
                  description: "Inspected target navigated or closed"
                })
              })
            )
            : Effect.succeed({})
        }
      } as unknown as ProtocolClient.Session
      state.targets.set(mock, { ...target, session: mock, page })
      const result = yield* Effect.scoped(Declare.declare(state, { _tag: "Page", page: page.id }, override)).pipe(
        Effect.exit
      )
      assert.include(methods, "Emulation.setDeviceMetricsOverride")
      assert.strictEqual(result._tag, "Success")
    }))

  // `let innerWidth = "wide"` in a page's script: the read runs in the page's own world, where its names win
  it.effect("applies the override when the page has an innerWidth of its own", () =>
    Effect.gen(function*() {
      const { state, page, target } = yield* withPage()
      const methods: Array<string> = []
      const mock = {
        ...session,
        subscribe: () => Effect.succeed(Stream.never),
        send: (command: { readonly method: string }) => {
          methods.push(command.method)
          return Effect.succeed({ executionContextId: 1, result: { value: ["wide", 493] } })
        }
      } as unknown as ProtocolClient.Session
      state.targets.set(mock, { ...target, session: mock, page })
      const result = yield* Effect.scoped(Declare.declare(state, { _tag: "Page", page: page.id }, override)).pipe(
        Effect.exit
      )
      assert.include(methods, "Emulation.setDeviceMetricsOverride")
      assert.strictEqual(result._tag, "Success")
    }))
})

describe("CDP unknown viewport baseline lifecycle", () => {
  for (const value of [undefined, ["wide", 493], [NaN, 493], [Infinity, 493]]) {
    it.effect(`applies nested and replaced overrides with an unknown ${String(value)} baseline`, () =>
      Effect.gen(function*() {
        const { state, page, target } = yield* withPage()
        let reads = 0
        let applied = 0
        let cleared = 0
        const warnings: Array<unknown> = []
        const mock = {
          ...session,
          subscribe: () => Effect.succeed(Stream.never),
          send: (command: { readonly method: string; readonly params?: { readonly contextId?: number } }) =>
            Effect.sync(() => {
              if (command.method === "Page.createIsolatedWorld") return { executionContextId: 7 }
              if (command.method === "Runtime.evaluate") {
                assert.strictEqual(command.params?.contextId, 7)
                reads++
                return { result: { value: reads === 1 ? value : [640, 480] } }
              }
              if (command.method === "Emulation.setDeviceMetricsOverride") applied++
              if (command.method === "Emulation.clearDeviceMetricsOverride") cleared++
              return {}
            })
        } as unknown as ProtocolClient.Session
        const entry = { ...target, page, session: mock }
        state.targets.set(mock, entry)
        const first = yield* Scope.make()
        const second = yield* Scope.make()
        const third = yield* Scope.make()
        const declare = (width: number, context: boolean) =>
          Declare.declare(
            state,
            context ? { _tag: "UserContext", context: page.context.id } : { _tag: "Page", page: page.id },
            {
              _tag: "Override",
              override: { _tag: "Viewport", width, height: 480, deviceScaleFactor: 1, mobile: false }
            }
          )
        yield* Effect.gen(function*() {
          yield* declare(640, true).pipe(Effect.provideService(Scope.Scope, first))
          yield* declare(800, false).pipe(Effect.provideService(Scope.Scope, second))
          yield* declare(1000, false).pipe(Effect.provideService(Scope.Scope, third))
          yield* Scope.close(second, Exit.void)
          yield* Scope.close(third, Exit.void)
          assert.strictEqual(warnings.length, 0)
          yield* Scope.close(first, Exit.void)
          assert.strictEqual(entry.viewport, null)
          assert.strictEqual(reads, 1, "never recapture an emulated baseline")
          assert.strictEqual(applied, 5)
          assert.strictEqual(cleared, 1)
          assert.strictEqual(warnings.length, 1)
          yield* Effect.scoped(declare(640, false))
          assert.strictEqual(reads, 1, "unknown persists after an unverifiable clear")
          assert.strictEqual(warnings.length, 2)
        }).pipe(Effect.provideService(
          Logger.CurrentLoggers,
          new Set([Logger.make((entry) => {
            if (entry.logLevel === "Warn") warnings.push(entry.message)
          })])
        ))
      }))
  }

  it.effect("uses an isolated numeric baseline instead of numeric main-world shadows", () =>
    Effect.gen(function*() {
      const { state, page, target } = yield* withPage()
      const contexts: Array<number | undefined> = []
      const mock = {
        ...session,
        subscribe: () => Effect.succeed(Stream.never),
        send: (command: { readonly method: string; readonly params?: { readonly contextId?: number } }) =>
          Effect.sync(() => {
            if (command.method === "Page.createIsolatedWorld") return { executionContextId: 8 }
            if (command.method === "Runtime.evaluate") {
              contexts.push(command.params?.contextId)
              return { result: { value: command.params?.contextId === 8 ? [780, 493] : [123, 456] } }
            }
            return {}
          })
      } as unknown as ProtocolClient.Session
      const entry = { ...target, session: mock, page }
      state.targets.set(mock, entry)
      yield* Effect.scoped(Declare.declare(state, { _tag: "Page", page: page.id }, {
        _tag: "Override",
        override: { _tag: "Viewport", width: 640, height: 480, deviceScaleFactor: 1, mobile: false }
      }))
      assert.deepStrictEqual(contexts, [8, 8])
      assert.isUndefined(entry.viewport)
    }))
})

describe("Chromium screenshot guard lifecycle", () => {
  for (const outcome of ["success", "failure", "interruption"] as const) {
    it.effect(`removes its registration on ${outcome}`, () =>
      Effect.gen(function*() {
        const { state, page } = yield* withPage()
        const entered = yield* Deferred.make<void>()
        const effect = Effect.gen(function*() {
          assert.strictEqual(state.captures.size, 1)
          yield* Deferred.succeed(entered, undefined)
          if (outcome === "failure") return yield* Effect.fail("original failure")
          if (outcome === "interruption") return yield* Effect.never
          return "pixels"
        })
        const fiber = yield* Effect.forkScoped(Capture.guard(state, page.id, effect))
        yield* Deferred.await(entered)
        if (outcome === "interruption") yield* Fiber.interrupt(fiber)
        else {
          const exit = yield* Fiber.await(fiber)
          if (outcome === "success") assert.deepStrictEqual(exit, Exit.succeed("pixels"))
          else assert.deepStrictEqual(exit, Exit.fail("original failure"))
        }
        assert.strictEqual(state.captures.size, 0)
      }))
  }

  it.effect("keeps a received native reply while its decoding/delivery is suspended across replacement", () =>
    Effect.gen(function*() {
      const receipt = yield* Deferred.make<void>()
      const decoded = yield* Deferred.make<void>()
      const native = {
        ...session,
        drainObserved: Effect.void,
        send: Effect.fnUntraced(function*(command: { readonly method: string }) {
          if (command.method === "Page.getLayoutMetrics") return {}
          assert.strictEqual(command.method, "Page.captureScreenshot")
          const observe = yield* ProtocolClient.ReplyReceived
          observe?.(10)
          yield* Deferred.succeed(receipt, undefined)
          yield* Deferred.await(decoded)
          return { data: "AA==" }
        })
      } as unknown as ProtocolClient.Session
      const { state, page } = yield* withPage(native)
      const frame = state.navigables.get(page.id)!
      Tree.commit(
        state,
        frame,
        { loaderId: "initial", url: "about:blank", origin: "://" },
        () => ({ _tag: "InitialBlank" }),
        undefined,
        "test"
      )
      const fiber = yield* Effect.forkScoped(Capture.guard(
        state,
        page.id,
        Capture.screenshot(state, page.id, {
          format: "png",
          quality: Option.none(),
          clip: Option.none(),
          fullPage: false,
          scale: "device",
          omitBackground: false,
          clipScale: 1
        })
      ))
      yield* Deferred.await(receipt)
      const replacement = Tree.commit(
        state,
        frame,
        { loaderId: "replacement", url: "about:blank", origin: "://" },
        () => ({ _tag: "Adopted" }),
        undefined,
        "test"
      )
      for (const guard of state.captures) guard.replaced(replacement.id, 11)
      assert.isUndefined(fiber.pollUnsafe())
      yield* Deferred.succeed(decoded, undefined)
      assert.deepStrictEqual(Array.from(yield* Fiber.join(fiber)), [0])
      assert.strictEqual(state.captures.size, 0)
    }))
})

describe("CDP declaration cleanup lifetime", () => {
  it.effect("does not interrupt a releasing caller when the connection closes its cleanup fiber", () =>
    Effect.scoped(Effect.gen(function*() {
      const { state, page, target } = yield* withPage()
      const connection = yield* Scope.make()
      const entered = yield* Deferred.make<void>()
      const mock = {
        ...session,
        send: (command: { readonly params?: { readonly timezoneId?: string } }) =>
          command.params?.timezoneId === ""
            ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
            : Effect.succeed({})
      } as unknown as ProtocolClient.Session
      state.targets.set(mock, { ...target, session: mock, page })
      const task = yield* Effect.scoped(
        Declare.declare({ ...state, cleanupScope: connection }, { _tag: "Page", page: page.id }, {
          _tag: "Override",
          override: { _tag: "TimeZone", timeZone: "Asia/Tokyo" }
        })
      ).pipe(Operation.named("test.connectionCleanup"), Effect.forkChild)
      yield* Deferred.await(entered)
      yield* Scope.close(connection, Exit.void)
      assert.isTrue(
        Exit.isSuccess(yield* Fiber.await(task)),
        "connection teardown must not interrupt the declaration finalizer's caller"
      )
    })))

  for (const confirm of [false, true]) {
    it.effect(
      confirm
        ? "confirms borrowed rollback before returning"
        : "continues release after the ordinary caller stops waiting",
      () =>
        Effect.scoped(Effect.gen(function*() {
          const { state, page, target } = yield* withPage()
          const entered = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          let completed = false
          const mock = {
            ...session,
            send: (command: { readonly params?: { readonly timezoneId?: string } }) =>
              command.params?.timezoneId === "" ?
                Effect.gen(function*() {
                  yield* Deferred.succeed(entered, undefined)
                  yield* Deferred.await(release)
                  completed = true
                  return {}
                }) :
                Effect.succeed({})
          } as unknown as ProtocolClient.Session
          state.targets.set(mock, { ...target, session: mock, page })
          const task = Effect.scoped(Effect.gen(function*() {
            yield* Declare.declare(state, { _tag: "Page", page: page.id }, {
              _tag: "Override",
              override: { _tag: "TimeZone", timeZone: "Asia/Tokyo" }
            })
            return yield* (yield* Operation.record).bound(Effect.never)
          })).pipe(
            Operation.named("test.cleanup"),
            Deadline.within("50 millis"),
            Effect.provideService(Cleanup.Confirm, confirm)
          )
          const fiber = yield* task.pipe(Effect.forkChild)
          yield* Deferred.await(entered)
          yield* BrowserClock.sleep(50)
          assert.strictEqual(fiber.pollUnsafe() !== undefined, !confirm)
          assert.isFalse(completed)
          assert.strictEqual(state.registry.overrides({ page: page.id, context: page.context.id }).size, 0)
          yield* Deferred.succeed(release, undefined)
          const exit = yield* Fiber.await(fiber)
          assert.isTrue(Exit.isFailure(exit))
          yield* BrowserClock.sleep(1)
          assert.isTrue(completed, "the cleanup lifetime must survive the caller deadline")
        }))
    )
  }
})

it.effect("provides automatic credentials to a challenge that comes before the request's Network event, once", () =>
  Effect.gen(function*() {
    const calls: Array<{ method: string; params: unknown }> = []
    const mock = {
      ...session,
      send: (command: { method: string; params: unknown }) =>
        Effect.sync(() => {
          calls.push({ method: command.method, params: command.params })
          return {}
        })
    } as unknown as ProtocolClient.Session
    const { state, target } = yield* withPage(mock)
    const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
    // Chromium pauses the request and challenges it from the browser's interceptor, so both can come
    // before the request's Network.requestWillBeSent
    handlers.apply("Fetch.requestPaused", {
      requestId: "F1",
      networkId: "R1",
      frameId: "T1",
      resourceType: "Fetch",
      request: sent(`${origin}/auth`).request
    }, { state, target, received: 0 })
    const challenge = (requestId: string) =>
      handlers.apply("Fetch.authRequired", {
        requestId,
        frameId: "T1",
        resourceType: "Fetch",
        request: sent(`${origin}/${requestId === "F2" ? "redirected-auth" : "auth"}`).request,
        authChallenge: { source: "Server", origin, scheme: "basic", realm: "website" }
      }, { state, target, received: 0 })
    const decision = { _tag: "ProvideCredentials", username: "user", password: "secret", once: true } as const
    const answer = Effect.fnUntraced(function*(requestId = "F1") {
      challenge(requestId)
      const obligation = [...state.obligations.values()].find((entry) =>
        entry._tag === "PausedRequest" && entry.phase === "auth"
      )!
      yield* Obligations.resolve(state, obligation.id, decision)
      return calls.findLast((command) => command.method === "Fetch.continueWithAuth")
    })
    assert.deepStrictEqual(yield* answer(), {
      method: "Fetch.continueWithAuth",
      params: {
        requestId: "F1",
        authChallengeResponse: { response: "ProvideCredentials", username: "user", password: Redacted.make("secret") }
      }
    }, "the first challenge gets the credentials though its Network event hasn't come")
    handlers.apply("Network.requestWillBeSent", sent(`${origin}/auth`), { state, target, received: 0 })
    assert.deepStrictEqual(yield* answer(), {
      method: "Fetch.continueWithAuth",
      params: { requestId: "F1", authChallengeResponse: { response: "CancelAuth" } }
    }, "a repeat challenge is cancelled once the request has had its attempt")
    // The redirect's pause can precede its Network event, just like the first hop's pause.
    handlers.apply("Fetch.requestPaused", {
      requestId: "F2",
      redirectedRequestId: "F1",
      networkId: "R1",
      frameId: "T1",
      resourceType: "Fetch",
      request: sent(`${origin}/redirected-auth`).request
    }, { state, target, received: 0 })
    assert.deepStrictEqual(yield* answer("F2"), {
      method: "Fetch.continueWithAuth",
      params: { requestId: "F2", authChallengeResponse: { response: "CancelAuth" } }
    }, "an early redirect hop shares the chain's attempt")
    handlers.apply(
      "Network.requestWillBeSent",
      sent(`${origin}/redirected-auth`, {
        from: "/auth",
        location: `${origin}/redirected-auth`,
        hasExtraInfo: false
      }),
      { state, target, received: 0 }
    )
    assert.deepStrictEqual(yield* answer("F2"), {
      method: "Fetch.continueWithAuth",
      params: { requestId: "F2", authChallengeResponse: { response: "CancelAuth" } }
    }, "the redirect's Network event preserves the chain's attempt")
    handlers.apply("Network.loadingFinished", { requestId: "R1", encodedDataLength: 0 }, { state, target, received: 0 })
    assert.isFalse(state.credentialsAttempted.get(State.credentialsScope(target))?.has("R1") ?? false)
    yield* state.buffer.flush
  }))

it.effect("correlates parent-page Fetch authentication with its worker's Network request", () =>
  Effect.gen(function*() {
    const calls: Array<{ method: string; params: unknown }> = []
    const mock = {
      ...session,
      send: (command: { method: string; params: unknown }) =>
        Effect.sync(() => {
          calls.push({ method: command.method, params: command.params })
          return {}
        })
    } as unknown as ProtocolClient.Session
    const { state, page, target } = yield* withPage(mock)
    const parent: State.TargetEntry = { ...target, page }
    const worker: State.TargetEntry = {
      ...target,
      page,
      kind: "worker",
      session: { ...mock, key: "worker" as Protocol.SessionKey }
    }
    const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
    handlers.apply("Network.requestWillBeSent", sent(`${origin}/auth`), { state, target: worker, received: 0 })
    handlers.apply("Fetch.requestPaused", {
      requestId: "F1",
      networkId: "R1",
      frameId: "T1",
      resourceType: "Fetch",
      request: sent(`${origin}/auth`).request
    }, { state, target: parent, received: 0 })
    handlers.apply("Fetch.authRequired", {
      requestId: "F1",
      frameId: "T1",
      resourceType: "Fetch",
      request: sent(`${origin}/auth`).request,
      authChallenge: { source: "Server", origin, scheme: "basic", realm: "website" }
    }, { state, target: parent, received: 0 })
    const obligation = [...state.obligations.values()].find((entry) =>
      entry._tag === "PausedRequest" && entry.phase === "auth"
    )!
    yield* Obligations.resolve(state, obligation.id, {
      _tag: "ProvideCredentials",
      username: "user",
      password: "secret",
      once: true
    })
    assert.deepStrictEqual(calls.findLast((command) => command.method === "Fetch.continueWithAuth"), {
      method: "Fetch.continueWithAuth",
      params: {
        requestId: "F1",
        authChallengeResponse: { response: "ProvideCredentials", username: "user", password: Redacted.make("secret") }
      }
    })
    assert.isTrue(state.credentialsAttempted.get(State.credentialsScope(parent))?.has("R1"))
    assert.isUndefined(parent.proxyAuth)
    yield* state.buffer.flush
  }))

it.effect("provides automatic credentials to a parent-page challenge before its worker's Network event, once", () =>
  Effect.gen(function*() {
    const calls: Array<{ method: string; params: unknown }> = []
    const mock = {
      ...session,
      send: (command: { method: string; params: unknown }) =>
        Effect.sync(() => {
          calls.push({ method: command.method, params: command.params })
          return {}
        })
    } as unknown as ProtocolClient.Session
    const { state, page, target } = yield* withPage(mock)
    const parent: State.TargetEntry = { ...target, page }
    const worker: State.TargetEntry = {
      ...target,
      page,
      kind: "worker",
      session: { ...mock, key: "worker" as Protocol.SessionKey }
    }
    const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
    // A dedicated worker's fetch pauses and is challenged on its parent page's session, and its
    // Network.requestWillBeSent can come on the worker's session after both
    handlers.apply("Fetch.requestPaused", {
      requestId: "F1",
      networkId: "R1",
      frameId: "T1",
      resourceType: "Fetch",
      request: sent(`${origin}/auth`).request
    }, { state, target: parent, received: 0 })
    const decision = { _tag: "ProvideCredentials", username: "user", password: "secret", once: true } as const
    const answer = Effect.fnUntraced(function*() {
      handlers.apply("Fetch.authRequired", {
        requestId: "F1",
        frameId: "T1",
        resourceType: "Fetch",
        request: sent(`${origin}/auth`).request,
        authChallenge: { source: "Server", origin, scheme: "basic", realm: "website" }
      }, { state, target: parent, received: 0 })
      const obligation = [...state.obligations.values()].find((entry) =>
        entry._tag === "PausedRequest" && entry.phase === "auth"
      )!
      yield* Obligations.resolve(state, obligation.id, decision)
      return calls.findLast((command) => command.method === "Fetch.continueWithAuth")
    })
    assert.deepStrictEqual(yield* answer(), {
      method: "Fetch.continueWithAuth",
      params: {
        requestId: "F1",
        authChallengeResponse: { response: "ProvideCredentials", username: "user", password: Redacted.make("secret") }
      }
    }, "the first challenge gets the credentials though the worker's Network event hasn't come")
    handlers.apply("Network.requestWillBeSent", sent(`${origin}/auth`), { state, target: worker, received: 0 })
    assert.deepStrictEqual(yield* answer(), {
      method: "Fetch.continueWithAuth",
      params: { requestId: "F1", authChallengeResponse: { response: "CancelAuth" } }
    }, "a repeat challenge is cancelled once the worker's request has had its attempt")
    assert.isUndefined(parent.proxyAuth)
    yield* state.buffer.flush
  }))

it.effect("releases a worker credential attempt when its target ends while the page stays open", () =>
  Effect.gen(function*() {
    const calls: Array<{ method: string; params: unknown }> = []
    const mock = {
      ...session,
      send: (command: { method: string; params: unknown }) =>
        Effect.sync(() => {
          calls.push({ method: command.method, params: command.params })
          return {}
        })
    } as unknown as ProtocolClient.Session
    const { state, page, target } = yield* withPage(mock)
    const parent: State.TargetEntry = { ...target, page }
    const worker: State.TargetEntry = {
      ...target,
      page,
      kind: "worker",
      session: { ...mock, key: "worker" as Protocol.SessionKey }
    }
    const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
    // A dedicated worker's fetch pauses and is challenged on its parent page's session, and its
    // Network.requestWillBeSent can come on the worker's session after both
    handlers.apply("Fetch.requestPaused", {
      requestId: "F1",
      networkId: "R1",
      frameId: "T1",
      resourceType: "Fetch",
      request: sent(`${origin}/auth`).request
    }, { state, target: parent, received: 0 })
    const decision = { _tag: "ProvideCredentials", username: "user", password: "secret", once: true } as const
    const answer = Effect.fnUntraced(function*() {
      handlers.apply("Fetch.authRequired", {
        requestId: "F1",
        frameId: "T1",
        resourceType: "Fetch",
        request: sent(`${origin}/auth`).request,
        authChallenge: { source: "Server", origin, scheme: "basic", realm: "website" }
      }, { state, target: parent, received: 0 })
      const obligation = [...state.obligations.values()].find((entry) =>
        entry._tag === "PausedRequest" && entry.phase === "auth"
      )!
      yield* Obligations.resolve(state, obligation.id, decision)
      return calls.findLast((command) => command.method === "Fetch.continueWithAuth")
    })
    assert.deepStrictEqual(yield* answer(), {
      method: "Fetch.continueWithAuth",
      params: {
        requestId: "F1",
        authChallengeResponse: { response: "ProvideCredentials", username: "user", password: Redacted.make("secret") }
      }
    }, "the first challenge gets the credentials though the worker's Network event hasn't come")
    handlers.apply("Network.requestWillBeSent", sent(`${origin}/auth`), { state, target: worker, received: 0 })
    assert.deepStrictEqual(yield* answer(), {
      method: "Fetch.continueWithAuth",
      params: { requestId: "F1", authChallengeResponse: { response: "CancelAuth" } }
    }, "a repeat challenge is cancelled once the worker's request has had its attempt")
    // Expiring the auth route rewrites interception while the worker's chain is still open.
    yield* Declare.carryIntercepts(state, parent)
    assert.isTrue(calls.some((command) => command.method === "Fetch.enable"))
    calls.length = 0
    state.targets.set(worker.session, worker)
    Targets.ended(state, worker.session, new Protocol.SessionEnded({ why: "targetDestroyed" }))
    assert.isFalse(page.ended)
    assert.isFalse(
      state.credentialsAttempted.get(State.credentialsScope(parent))?.has("R1") ?? false,
      "a destroyed worker cannot report loadingFinished or loadingFailed; its attempt must end with it"
    )
    yield* state.buffer.flush
    assert.isTrue(
      calls.some((command) => command.method === "Fetch.disable"),
      "the surviving parent must stop intercepting every request after its worker's last credentialed chain ends"
    )
  }))

describe("CDP credential interception hold", () => {
  for (const terminal of ["Network.loadingFinished", "Network.loadingFailed"] as const) {
    it.effect(`releases the hold at Network.responseReceived and drops the attempt on ${terminal}`, () =>
      Effect.gen(function*() {
        const calls: Array<{ method: string; params: unknown }> = []
        const mock = {
          ...session,
          send: (command: { method: string; params: unknown }) =>
            Effect.sync(() => {
              calls.push({ method: command.method, params: command.params })
              return {}
            })
        } as unknown as ProtocolClient.Session
        const { state, page, target } = yield* withPage(mock)
        Object.assign(target, { page })
        const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
        handlers.apply("Fetch.requestPaused", {
          requestId: "F1",
          networkId: "R1",
          frameId: "T1",
          resourceType: "Fetch",
          request: sent(`${origin}/auth`).request
        }, { state, target, received: 0 })
        handlers.apply("Network.requestWillBeSent", sent(`${origin}/auth`), { state, target, received: 0 })
        handlers.apply("Fetch.authRequired", {
          requestId: "F1",
          frameId: "T1",
          resourceType: "Fetch",
          request: sent(`${origin}/auth`).request,
          authChallenge: { source: "Server", origin, scheme: "basic", realm: "website" }
        }, { state, target, received: 0 })
        const obligation = [...state.obligations.values()].find((entry) =>
          entry._tag === "PausedRequest" && entry.phase === "auth"
        )!
        yield* Obligations.resolve(state, obligation.id, {
          _tag: "ProvideCredentials",
          username: "user",
          password: "secret",
          once: true
        })
        const scope = State.credentialsScope(target)
        assert.isTrue(calls.some((command) => command.method === "Fetch.enable"))
        assert.strictEqual(state.credentialsAttempted.get(scope)?.get("R1"), target)
        calls.length = 0
        handlers.apply("Network.responseReceived", { ...landed, requestId: "R1" }, { state, target, received: 0 })
        yield* state.buffer.flush
        assert.isTrue(
          calls.some((command) => command.method === "Fetch.disable"),
          "Network.responseReceived must release the temporary Fetch hold before loading finishes"
        )
        assert.isTrue(state.credentialsAttempted.get(scope)?.has("R1"))
        assert.isUndefined(state.credentialsAttempted.get(scope)?.get("R1"))
        calls.length = 0
        if (terminal === "Network.loadingFinished") {
          handlers.apply(
            "Network.loadingFinished",
            { requestId: "R1", encodedDataLength: 0 },
            { state, target, received: 0 }
          )
        } else {
          handlers.apply("Network.loadingFailed", {
            requestId: "R1",
            timestamp: 0,
            type: "Fetch",
            errorText: "net::ERR_ABORTED",
            canceled: true
          }, { state, target, received: 0 })
        }
        yield* state.buffer.flush
        assert.isFalse(state.credentialsAttempted.get(scope)?.has("R1") ?? false)
        assert.deepStrictEqual(
          calls.filter((command) => command.method === "Fetch.enable" || command.method === "Fetch.disable"),
          []
        )
      }))
  }

  it.effect("keeps the hold across a redirect until the final hop's response headers and cancels a second-hop challenge", () =>
    Effect.gen(function*() {
      const calls: Array<{ method: string; params: unknown }> = []
      const mock = {
        ...session,
        send: (command: { method: string; params: unknown }) =>
          Effect.sync(() => {
            calls.push({ method: command.method, params: command.params })
            return {}
          })
      } as unknown as ProtocolClient.Session
      const { state, page, target } = yield* withPage(mock)
      Object.assign(target, { page })
      const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
      handlers.apply("Fetch.requestPaused", {
        requestId: "F1",
        networkId: "R1",
        frameId: "T1",
        resourceType: "Fetch",
        request: sent(`${origin}/first`).request
      }, { state, target, received: 0 })
      handlers.apply("Network.requestWillBeSent", sent(`${origin}/first`), { state, target, received: 0 })
      handlers.apply("Fetch.authRequired", {
        requestId: "F1",
        frameId: "T1",
        resourceType: "Fetch",
        request: sent(`${origin}/first`).request,
        authChallenge: { source: "Server", origin, scheme: "basic", realm: "first" }
      }, { state, target, received: 0 })
      const first = [...state.obligations.values()].find((entry) =>
        entry._tag === "PausedRequest" && entry.phase === "auth"
      )!
      yield* Obligations.resolve(state, first.id, {
        _tag: "ProvideCredentials",
        username: "user",
        password: "secret",
        once: true
      })
      assert.isTrue(calls.some((command) => command.method === "Fetch.enable"))
      calls.length = 0
      handlers.apply(
        "Network.requestWillBeSent",
        sent(`${origin}/second`, { from: "/first", location: `${origin}/second`, hasExtraInfo: false }),
        { state, target, received: 0 }
      )
      yield* state.buffer.flush
      assert.isFalse(calls.some((command) => command.method === "Fetch.disable"))
      assert.strictEqual(state.credentialsAttempted.get(State.credentialsScope(target))?.get("R1"), target)
      handlers.apply("Fetch.requestPaused", {
        requestId: "F2",
        redirectedRequestId: "F1",
        networkId: "R1",
        frameId: "T1",
        resourceType: "Fetch",
        request: sent(`${origin}/second`).request
      }, { state, target, received: 0 })
      handlers.apply("Fetch.authRequired", {
        requestId: "F2",
        frameId: "T1",
        resourceType: "Fetch",
        request: sent(`${origin}/second`).request,
        authChallenge: { source: "Server", origin, scheme: "basic", realm: "second" }
      }, { state, target, received: 0 })
      const second = [...state.obligations.values()].find((entry) =>
        entry._tag === "PausedRequest" && entry.phase === "auth"
      )!
      yield* Obligations.resolve(state, second.id, {
        _tag: "ProvideCredentials",
        username: "user",
        password: "secret",
        once: true
      })
      assert.deepStrictEqual(calls.findLast((command) => command.method === "Fetch.continueWithAuth"), {
        method: "Fetch.continueWithAuth",
        params: { requestId: "F2", authChallengeResponse: { response: "CancelAuth" } }
      })
      calls.length = 0
      handlers.apply("Network.responseReceived", { ...landed, requestId: "R1" }, { state, target, received: 0 })
      yield* state.buffer.flush
      assert.isTrue(calls.some((command) => command.method === "Fetch.disable"))
    }))

  it.effect("preserves Default for unrelated unrouted challenges during a hold and cancels repeat attempts under proxy credentials", () =>
    Effect.gen(function*() {
      const calls: Array<{ method: string; params: unknown }> = []
      const mock = {
        ...session,
        send: (command: { method: string; params: unknown }) =>
          Effect.sync(() => {
            calls.push({ method: command.method, params: command.params })
            return {}
          })
      } as unknown as ProtocolClient.Session
      const { state, page, target } = yield* withPage(mock)
      Object.assign(target, { page })
      const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
      // Start an active hold for R1 with no routes declared.
      handlers.apply("Fetch.requestPaused", {
        requestId: "F1",
        networkId: "R1",
        frameId: "T1",
        resourceType: "Fetch",
        request: sent(`${origin}/auth`).request
      }, { state, target, received: 0 })
      handlers.apply("Fetch.authRequired", {
        requestId: "F1",
        frameId: "T1",
        resourceType: "Fetch",
        request: sent(`${origin}/auth`).request,
        authChallenge: { source: "Server", origin, scheme: "basic", realm: "website" }
      }, { state, target, received: 0 })
      const first = [...state.obligations.values()][0]!
      yield* Obligations.resolve(state, first.id, {
        _tag: "ProvideCredentials",
        username: "user",
        password: "secret",
        once: true
      })
      calls.length = 0
      // An unrelated unrouted request's server challenge gets Default without opening an obligation.
      handlers.apply("Fetch.requestPaused", {
        requestId: "F2",
        networkId: "R2",
        frameId: "T1",
        resourceType: "Fetch",
        request: sent(`${origin}/other`).request
      }, { state, target, received: 0 })
      handlers.apply("Fetch.authRequired", {
        requestId: "F2",
        frameId: "T1",
        resourceType: "Fetch",
        request: sent(`${origin}/other`).request,
        authChallenge: { source: "Server", origin, scheme: "basic", realm: "other" }
      }, { state, target, received: 0 })
      assert.strictEqual(state.obligations.size, 0)
      yield* state.buffer.flush
      assert.deepStrictEqual(calls.findLast((command) => command.method === "Fetch.continueWithAuth"), {
        method: "Fetch.continueWithAuth",
        params: { requestId: "F2", authChallengeResponse: { response: "Default" } }
      })
      // With proxy credentials and no remaining auth route, a repeat challenge on R1 still opens an obligation and cancels.
      page.context.proxy = {
        scheme: "http",
        server: "proxy.test:8080",
        bypass: [],
        credentials: { username: "proxy-user", password: Redacted.make("fixture-password") }
      }
      calls.length = 0
      handlers.apply("Fetch.authRequired", {
        requestId: "F1",
        frameId: "T1",
        resourceType: "Fetch",
        request: sent(`${origin}/auth`).request,
        authChallenge: { source: "Server", origin, scheme: "basic", realm: "website" }
      }, { state, target, received: 0 })
      assert.strictEqual(state.obligations.size, 1)
      const repeat = [...state.obligations.values()][0]!
      yield* Obligations.resolve(state, repeat.id, { _tag: "CancelAuth" })
      yield* state.buffer.flush
      assert.deepStrictEqual(calls.findLast((command) => command.method === "Fetch.continueWithAuth"), {
        method: "Fetch.continueWithAuth",
        params: { requestId: "F1", authChallengeResponse: { response: "CancelAuth" } }
      })
    }))

  it.effect("preserves Default when an unrelated request paused during a credential hold challenges after release", () =>
    Effect.gen(function*() {
      const calls: Array<{ method: string; params: unknown }> = []
      const wire = {
        ...session,
        start: () => Effect.succeed(Effect.succeed({})),
        send: (command: { method: string; params: unknown }) =>
          Effect.sync(() => {
            calls.push({ method: command.method, params: command.params })
            return {}
          })
      } as unknown as ProtocolClient.Session
      const { state, page, target } = yield* withPage(wire)
      Object.assign(target, { page })
      state.targets.set(wire, target)
      const url = `${origin}/auth`
      yield* Declare.declare(state, { _tag: "Page", page: page.id }, {
        _tag: "Intercept",
        patterns: [url],
        phases: ["auth"]
      })
      const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
      const event = { state, target, received: 0 }
      const pause = (url: string, networkId: string, requestId: string) => {
        const request = sent(url)
        handlers.apply("Network.requestWillBeSent", { ...request, requestId: networkId }, event)
        const params = { requestId, frameId: "T1", resourceType: "Fetch", request: request.request }
        handlers.apply("Fetch.requestPaused", { ...params, networkId }, event)
        return () =>
          handlers.apply("Fetch.authRequired", {
            ...params,
            authChallenge: { source: "Server", origin, scheme: "basic", realm: url }
          }, event)
      }
      const authChallenge = pause(url, "R1", "F1")
      authChallenge()
      yield* Obligations.resolve(state, [...state.obligations.keys()][0]!, {
        _tag: "ProvideCredentials",
        username: "user",
        password: "secret",
        once: true
      })
      const slowChallenge = pause(`${origin}/slow`, "R2", "F2")
      yield* state.buffer.flush
      handlers.apply("Network.responseReceived", { ...landed, requestId: "R1" }, event)
      yield* state.buffer.flush
      assert.deepStrictEqual(calls.findLast((command) => command.method === "Fetch.enable")?.params, {
        patterns: [{ urlPattern: url, requestStage: "Request" }],
        handleAuthRequests: true
      })
      // Chromium still reports a server challenge for a request intercepted under the previous patterns.
      calls.length = 0
      slowChallenge()
      yield* state.buffer.flush
      assert.deepStrictEqual(calls.find((command) => command.method === "Fetch.continueWithAuth")?.params, {
        requestId: "F2",
        authChallengeResponse: { response: "Default" }
      })
      assert.strictEqual(state.obligations.size, 0)
    }).pipe(Effect.scoped))

  it.effect("widens a narrow auth route on ProvideCredentials and restores it on response, while skipping redundant Fetch.enable for wildcard auth routes", () =>
    Effect.gen(function*() {
      const run = Effect.fnUntraced(function*(pattern: string) {
        const calls: Array<{ method: string; params: unknown }> = []
        const mock = {
          ...session,
          start: () => Effect.succeed(Effect.succeed({})),
          send: (command: { method: string; params: unknown }) =>
            Effect.sync(() => {
              calls.push({ method: command.method, params: command.params })
              return {}
            })
        } as unknown as ProtocolClient.Session
        const { state, page, target } = yield* withPage(mock)
        Object.assign(target, { page })
        state.targets.set(mock, target)
        yield* Declare.declare(state, { _tag: "Page", page: page.id }, {
          _tag: "Intercept",
          patterns: [pattern],
          phases: ["auth"]
        })
        const initial = calls.filter((command) => command.method === "Fetch.enable")
        assert.strictEqual(initial.length, 1)
        calls.length = 0
        const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
        handlers.apply("Fetch.requestPaused", {
          requestId: "F1",
          networkId: "R1",
          frameId: "T1",
          resourceType: "Fetch",
          request: sent(`${origin}/narrow`).request
        }, { state, target, received: 0 })
        handlers.apply("Fetch.authRequired", {
          requestId: "F1",
          frameId: "T1",
          resourceType: "Fetch",
          request: sent(`${origin}/narrow`).request,
          authChallenge: { source: "Server", origin, scheme: "basic", realm: "narrow" }
        }, { state, target, received: 0 })
        const obligation = [...state.obligations.values()][0]!
        yield* Obligations.resolve(state, obligation.id, {
          _tag: "ProvideCredentials",
          username: "user",
          password: "secret",
          once: true
        })
        const onProvide = calls.filter((command) => command.method === "Fetch.enable")
        calls.length = 0
        handlers.apply("Network.responseReceived", { ...landed, requestId: "R1" }, { state, target, received: 0 })
        yield* state.buffer.flush
        const onResponse = calls.filter((command) =>
          command.method === "Fetch.enable" || command.method === "Fetch.disable"
        )
        return { onProvide, onResponse }
      })

      const narrow = yield* run(`${origin}/narrow`)
      assert.deepStrictEqual(narrow.onProvide, [{
        method: "Fetch.enable",
        params: {
          patterns: [
            { urlPattern: `${origin}/narrow`, requestStage: "Request" },
            { urlPattern: "*", requestStage: "Request" }
          ],
          handleAuthRequests: true
        }
      }])
      assert.deepStrictEqual(narrow.onResponse, [{
        method: "Fetch.enable",
        params: {
          patterns: [{ urlPattern: `${origin}/narrow`, requestStage: "Request" }],
          handleAuthRequests: true
        }
      }])

      const wildcard = yield* run("*")
      assert.deepStrictEqual(wildcard.onProvide, [])
      assert.deepStrictEqual(wildcard.onResponse, [])
    }).pipe(Effect.scoped))

  it.effect("does not bypass an Other pause in onlyForWorkerScripts for an attempting chain", () =>
    Effect.gen(function*() {
      const firstSent = yield* Deferred.make<void>()
      const firstReply = yield* Deferred.make<void>()
      const calls: Array<{ method: string; params: unknown }> = []
      let writes = 0
      const wire = {
        ...session,
        start: () => Effect.succeed(Effect.succeed({})),
        send: (command: { method: string; params: unknown }) => {
          calls.push({ method: command.method, params: command.params })
          if (command.method === "Fetch.enable" && ++writes === 1) {
            return Deferred.succeed(firstSent, undefined).pipe(
              Effect.andThen(Deferred.await(firstReply)),
              Effect.as({})
            )
          }
          return Effect.succeed({})
        }
      } as unknown as ProtocolClient.Session
      const { state, page, target } = yield* withPage(wire)
      Object.assign(target, { page })
      state.targets.set(wire, target)
      const writing = yield* Declare.declare(state, { _tag: "UserContext", context: page.context.id }, {
        _tag: "Intercept",
        patterns: [`${origin}/original`],
        phases: ["request"]
      }).pipe(Effect.forkChild)
      yield* Deferred.await(firstSent)
      assert.isTrue(target.holdsWorkerScripts)
      const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
      handlers.apply("Fetch.requestPaused", {
        requestId: "original",
        networkId: "chain",
        frameId: "T1",
        resourceType: "Other",
        request: sent(`${origin}/original`).request
      }, { state, target, received: 0 })
      handlers.apply("Fetch.authRequired", {
        requestId: "original",
        frameId: "T1",
        resourceType: "Other",
        request: sent(`${origin}/original`).request,
        authChallenge: { source: "Server", origin, scheme: "basic", realm: "first" }
      }, { state, target, received: 0 })
      const first = [...state.obligations.values()].find((entry) =>
        entry._tag === "PausedRequest" && entry.phase === "auth"
      )!
      yield* Obligations.resolve(state, first.id, {
        _tag: "ProvideCredentials",
        username: "user",
        password: "secret",
        once: true
      })
      // Still true while the first declaration's write awaits its reply.
      assert.isTrue(target.holdsWorkerScripts)
      handlers.apply("Fetch.requestPaused", {
        requestId: "redirect",
        redirectedRequestId: "original",
        networkId: "chain",
        frameId: "T1",
        resourceType: "Other",
        request: sent(`${origin}/redirect`).request
      }, { state, target, received: 0 })
      assert.strictEqual(
        state.pendingAttribution.get(State.requestKey(target, "chain"))?.at(-1)?.fetchId,
        "redirect",
        "onlyForWorkerScripts must not skip pause attribution for an attempting chain's Other redirect hop"
      )
      handlers.apply("Fetch.authRequired", {
        requestId: "redirect",
        frameId: "T1",
        resourceType: "Other",
        request: sent(`${origin}/redirect`).request,
        authChallenge: { source: "Server", origin, scheme: "basic", realm: "second" }
      }, { state, target, received: 0 })
      const second = [...state.obligations.values()].find((entry) =>
        entry._tag === "PausedRequest" && entry.phase === "auth"
      )!
      yield* Obligations.resolve(state, second.id, {
        _tag: "ProvideCredentials",
        username: "user",
        password: "secret",
        once: true
      })
      assert.deepStrictEqual(calls.findLast((command) => command.method === "Fetch.continueWithAuth"), {
        method: "Fetch.continueWithAuth",
        params: { requestId: "redirect", authChallengeResponse: { response: "CancelAuth" } }
      })
      yield* state.buffer.flush
      yield* Deferred.succeed(firstReply, undefined)
      yield* Fiber.join(writing)
    }).pipe(Effect.scoped))

  it.effect("drops a dedicated-worker script attempt when the worker ends after responseReceived and before loadingFinished", () =>
    Effect.gen(function*() {
      const calls: Array<{ method: string; params: unknown }> = []
      const mock = {
        ...session,
        send: (command: { method: string; params: unknown }) =>
          Effect.sync(() => {
            calls.push({ method: command.method, params: command.params })
            return {}
          })
      } as unknown as ProtocolClient.Session
      const { state, page, target } = yield* withPage(mock)
      Object.assign(target, { page })
      const parent = target
      const worker: State.TargetEntry = {
        ...target,
        page,
        kind: "worker",
        attachedBy: parent,
        session: { ...mock, key: "worker" as Protocol.SessionKey }
      }
      const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
      const scriptUrl = `${origin}/worker.js`
      const scriptSent = {
        ...sent(scriptUrl),
        type: "Script",
        loaderId: "",
        documentURL: scriptUrl
      }
      handlers.apply("Fetch.requestPaused", {
        requestId: "F1",
        networkId: "R1",
        frameId: "T1",
        resourceType: "Script",
        request: scriptSent.request
      }, { state, target: parent, received: 0 })
      handlers.apply("Network.requestWillBeSent", scriptSent, { state, target: parent, received: 0 })
      handlers.apply("Fetch.authRequired", {
        requestId: "F1",
        frameId: "T1",
        resourceType: "Script",
        request: scriptSent.request,
        authChallenge: { source: "Server", origin, scheme: "basic", realm: "worker" }
      }, { state, target: parent, received: 0 })
      const obligation = [...state.obligations.values()].find((entry) =>
        entry._tag === "PausedRequest" && entry.phase === "auth"
      )!
      yield* Obligations.resolve(state, obligation.id, {
        _tag: "ProvideCredentials",
        username: "user",
        password: "secret",
        once: true
      })
      const scope = State.credentialsScope(parent)
      assert.strictEqual(state.credentialsAttempted.get(scope)?.get("R1"), parent)
      calls.length = 0
      handlers.apply("Network.responseReceived", { ...landed, requestId: "R1" }, {
        state,
        target: worker,
        received: 0
      })
      yield* state.buffer.flush
      assert.strictEqual(state.requests.get(State.requestKey(parent, "R1"))?.responder, worker)
      assert.isTrue(calls.some((command) => command.method === "Fetch.disable"))
      assert.isTrue(state.credentialsAttempted.get(scope)?.has("R1"))
      assert.isUndefined(state.credentialsAttempted.get(scope)?.get("R1"))
      state.targets.set(worker.session, worker)
      Targets.ended(state, worker.session, new Protocol.SessionEnded({ why: "targetDestroyed" }))
      assert.isFalse(page.ended)
      assert.isFalse(
        state.credentialsAttempted.get(scope)?.has("R1") ?? false,
        "a worker ending before loadingFinished must clear its script request's attempt entry"
      )
    }))

  it.effect("preserves Default when an unrelated request pauses while the narrow restore Fetch.enable is still in flight", () =>
    Effect.gen(function*() {
      const restoreSent = yield* Deferred.make<void>()
      const restoreReply = yield* Deferred.make<void>()
      const calls: Array<{ method: string; params: unknown }> = []
      let enables = 0
      const wire = {
        ...session,
        start: () => Effect.succeed(Effect.succeed({})),
        send: (command: { method: string; params: unknown }) => {
          calls.push({ method: command.method, params: command.params })
          if (command.method === "Fetch.enable" && ++enables === 3) {
            return Deferred.succeed(restoreSent, undefined).pipe(
              Effect.andThen(Deferred.await(restoreReply)),
              Effect.as({})
            )
          }
          return Effect.succeed({})
        }
      } as unknown as ProtocolClient.Session
      const { state, page, target } = yield* withPage(wire)
      Object.assign(target, { page })
      state.targets.set(wire, target)
      const url = `${origin}/auth`
      yield* Declare.declare(state, { _tag: "Page", page: page.id }, {
        _tag: "Intercept",
        patterns: [url],
        phases: ["auth"]
      })
      const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
      const event = { state, target, received: 0 }
      const pause = (targetUrl: string, networkId: string, requestId: string) => {
        const request = sent(targetUrl)
        handlers.apply("Network.requestWillBeSent", { ...request, requestId: networkId }, event)
        const params = { requestId, frameId: "T1", resourceType: "Fetch", request: request.request }
        handlers.apply("Fetch.requestPaused", { ...params, networkId }, event)
        return () =>
          handlers.apply("Fetch.authRequired", {
            ...params,
            authChallenge: { source: "Server", origin, scheme: "basic", realm: targetUrl }
          }, event)
      }
      const authChallenge = pause(url, "R1", "F1")
      authChallenge()
      yield* Obligations.resolve(state, [...state.obligations.keys()][0]!, {
        _tag: "ProvideCredentials",
        username: "user",
        password: "secret",
        once: true
      })
      assert.isTrue(target.catchesAllRequests)
      // Release the hold synchronously, then start the narrowing Fetch.enable and hold its reply.
      handlers.apply("Network.responseReceived", { ...landed, requestId: "R1" }, event)
      assert.isUndefined(state.credentialsAttempted.get(State.credentialsScope(target))?.get("R1"))
      const flushing = yield* state.buffer.flush.pipe(Effect.forkChild)
      yield* Deferred.await(restoreSent)
      assert.isTrue(target.catchesAllRequests)
      const inFlightChallenge = pause(`${origin}/inflight`, "R2", "F2")
      yield* Deferred.succeed(restoreReply, undefined)
      yield* Fiber.join(flushing)
      assert.isFalse(target.catchesAllRequests)
      calls.length = 0
      inFlightChallenge()
      yield* state.buffer.flush
      assert.deepStrictEqual(calls.find((command) => command.method === "Fetch.continueWithAuth")?.params, {
        requestId: "F2",
        authChallengeResponse: { response: "Default" }
      })
      assert.strictEqual(state.obligations.size, 0)
    }).pipe(Effect.scoped))

  it.effect("preserves Default for unrelated requests paused under carried headers or worker-script holds with a narrow auth route", () =>
    Effect.gen(function*() {
      const calls: Array<{ method: string; params: unknown }> = []
      const wire = {
        ...session,
        start: () => Effect.succeed(Effect.succeed({})),
        send: (command: { method: string; params: unknown }) =>
          Effect.sync(() => {
            calls.push({ method: command.method, params: command.params })
            return {}
          })
      } as unknown as ProtocolClient.Session
      const { state, page, target } = yield* withPage(wire)
      Object.assign(target, { page })
      state.targets.set(wire, target)
      yield* Declare.declare(state, { _tag: "Page", page: page.id }, {
        _tag: "Intercept",
        patterns: [`${origin}/carry`],
        phases: ["request"]
      })
      yield* Declare.declare(state, { _tag: "Page", page: page.id }, {
        _tag: "Intercept",
        patterns: [`${origin}/auth`],
        phases: ["auth"]
      })
      assert.isTrue(target.holdsWorkerScripts)
      const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
      const event = { state, target, received: 0 }
      // 1. An unrelated Other request paused only by holdsWorkerScripts preserves Default when challenged.
      const beacon = sent(`${origin}/beacon`)
      handlers.apply("Fetch.requestPaused", {
        requestId: "F-other",
        networkId: "R-other",
        frameId: "T1",
        resourceType: "Other",
        request: beacon.request
      }, event)
      assert.strictEqual(state.pendingAttribution.size, 0)
      calls.length = 0
      handlers.apply("Fetch.authRequired", {
        requestId: "F-other",
        frameId: "T1",
        resourceType: "Other",
        request: beacon.request,
        authChallenge: { source: "Server", origin, scheme: "basic", realm: "beacon" }
      }, event)
      yield* state.buffer.flush
      assert.deepStrictEqual(calls.find((command) => command.method === "Fetch.continueWithAuth")?.params, {
        requestId: "F-other",
        authChallengeResponse: { response: "Default" }
      })
      assert.strictEqual(state.obligations.size, 0)
      // 2. An unrelated Fetch request paused under carried-header catch-all preserves Default even after carrying ends.
      const carry = sent(`${origin}/carry`)
      handlers.apply("Network.requestWillBeSent", { ...carry, requestId: "R-carry" }, event)
      handlers.apply("Fetch.requestPaused", {
        requestId: "F-carry",
        networkId: "R-carry",
        frameId: "T1",
        resourceType: "Fetch",
        request: carry.request
      }, event)
      yield* Obligations.resolve(state, [...state.obligations.keys()][0]!, {
        _tag: "Continue",
        overrides: Option.some({ headers: { "x-carry": "1" } })
      })
      assert.isTrue(target.catchesAllRequests)
      const unrelated = sent(`${origin}/unrelated`)
      handlers.apply("Network.requestWillBeSent", { ...unrelated, requestId: "R-unrelated" }, event)
      handlers.apply("Fetch.requestPaused", {
        requestId: "F-unrelated",
        networkId: "R-unrelated",
        frameId: "T1",
        resourceType: "Fetch",
        request: unrelated.request
      }, event)
      yield* state.buffer.flush
      handlers.apply("Network.loadingFinished", {
        requestId: "R-carry",
        timestamp: 2,
        encodedDataLength: 0
      }, event)
      yield* state.buffer.flush
      assert.isFalse(target.catchesAllRequests)
      calls.length = 0
      handlers.apply("Fetch.authRequired", {
        requestId: "F-unrelated",
        frameId: "T1",
        resourceType: "Fetch",
        request: unrelated.request,
        authChallenge: { source: "Server", origin, scheme: "basic", realm: "unrelated" }
      }, event)
      yield* state.buffer.flush
      assert.deepStrictEqual(calls.find((command) => command.method === "Fetch.continueWithAuth")?.params, {
        requestId: "F-unrelated",
        authChallengeResponse: { response: "Default" }
      })
      assert.strictEqual(state.obligations.size, 0)
    }).pipe(Effect.scoped))

  it.effect("opens an obligation for a newly declared auth route covering an unrouted pause and still cancels attempted repeats", () =>
    Effect.gen(function*() {
      const calls: Array<{ method: string; params: unknown }> = []
      const wire = {
        ...session,
        start: () => Effect.succeed(Effect.succeed({})),
        send: (command: { method: string; params: unknown }) =>
          Effect.sync(() => {
            calls.push({ method: command.method, params: command.params })
            return {}
          })
      } as unknown as ProtocolClient.Session
      const { state, page, target } = yield* withPage(wire)
      Object.assign(target, { page })
      state.targets.set(wire, target)
      const authScope = yield* Scope.make()
      const authUrl = `${origin}/auth`
      const laterUrl = `${origin}/later`
      yield* Declare.declare(state, { _tag: "Page", page: page.id }, {
        _tag: "Intercept",
        patterns: [authUrl],
        phases: ["auth"]
      }).pipe(Scope.provide(authScope))
      const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
      const event = { state, target, received: 0 }
      const pause = (targetUrl: string, networkId: string, requestId: string) => {
        const request = sent(targetUrl)
        handlers.apply("Network.requestWillBeSent", { ...request, requestId: networkId }, event)
        const params = { requestId, frameId: "T1", resourceType: "Fetch", request: request.request }
        handlers.apply("Fetch.requestPaused", { ...params, networkId }, event)
        return () =>
          handlers.apply("Fetch.authRequired", {
            ...params,
            authChallenge: { source: "Server", origin, scheme: "basic", realm: targetUrl }
          }, event)
      }
      const authChallenge = pause(authUrl, "R1", "F1")
      authChallenge()
      yield* Obligations.resolve(state, [...state.obligations.keys()][0]!, {
        _tag: "ProvideCredentials",
        username: "user",
        password: "secret",
        once: true
      })
      const laterChallenge = pause(laterUrl, "R2", "F2")
      yield* state.buffer.flush
      assert.isTrue(target.unroutedAuthPauses?.has("F2"))
      // Expire the original auth route and declare a new one covering the previously unrouted pause.
      yield* Scope.close(authScope, Exit.void)
      yield* Declare.declare(state, { _tag: "Page", page: page.id }, {
        _tag: "Intercept",
        patterns: [laterUrl],
        phases: ["auth"]
      })
      // The already-attempted chain still opens an obligation after route expiry and cancels a repeat attempt.
      calls.length = 0
      authChallenge()
      assert.strictEqual(state.obligations.size, 1)
      yield* Obligations.resolve(state, [...state.obligations.keys()][0]!, {
        _tag: "ProvideCredentials",
        username: "user",
        password: "secret",
        once: true
      })
      assert.deepStrictEqual(calls.findLast((command) => command.method === "Fetch.continueWithAuth")?.params, {
        requestId: "F1",
        authChallengeResponse: { response: "CancelAuth" }
      })
      // Release R1's hold so Fetch.enable narrows to laterUrl, then challenge R2.
      handlers.apply("Network.responseReceived", { ...landed, requestId: "R1" }, event)
      yield* state.buffer.flush
      calls.length = 0
      laterChallenge()
      assert.strictEqual(state.obligations.size, 1)
      yield* Obligations.resolve(state, [...state.obligations.keys()][0]!, {
        _tag: "ProvideCredentials",
        username: "user2",
        password: "secret2",
        once: true
      })
      assert.deepStrictEqual(calls.findLast((command) => command.method === "Fetch.continueWithAuth")?.params, {
        requestId: "F2",
        authChallengeResponse: {
          response: "ProvideCredentials",
          username: "user2",
          password: Redacted.make("secret2")
        }
      })
    }).pipe(Effect.scoped))

  it.effect("cleans up unroutedAuthPauses on responseReceived, loadingFailed, and dedicated-worker teardown", () =>
    Effect.gen(function*() {
      const wire = {
        ...session,
        start: () => Effect.succeed(Effect.succeed({})),
        send: () => Effect.succeed({})
      } as unknown as ProtocolClient.Session
      const { state, page, target } = yield* withPage(wire)
      Object.assign(target, { page })
      state.targets.set(wire, target)
      const parent = target
      const worker: State.TargetEntry = {
        ...parent,
        page,
        kind: "worker",
        targetId: "W1",
        attachedBy: parent,
        session: { ...wire, key: "worker" as Protocol.SessionKey }
      }
      state.targets.set(worker.session, worker)
      yield* Declare.declare(state, { _tag: "Page", page: page.id }, {
        _tag: "Intercept",
        patterns: [`${origin}/auth`],
        phases: ["auth"]
      })
      const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
      const parentEvent = { state, target: parent, received: 0 }
      const workerEvent = { state, target: worker, received: 0 }
      const authReq = sent(`${origin}/auth`)
      handlers.apply("Network.requestWillBeSent", { ...authReq, requestId: "R1" }, parentEvent)
      handlers.apply("Fetch.requestPaused", {
        requestId: "F1",
        networkId: "R1",
        frameId: "T1",
        resourceType: "Fetch",
        request: authReq.request
      }, parentEvent)
      handlers.apply("Fetch.authRequired", {
        requestId: "F1",
        frameId: "T1",
        resourceType: "Fetch",
        request: authReq.request,
        authChallenge: { source: "Server", origin, scheme: "basic", realm: "auth" }
      }, parentEvent)
      yield* Obligations.resolve(state, [...state.obligations.keys()][0]!, {
        _tag: "ProvideCredentials",
        username: "user",
        password: "secret",
        once: true
      })
      // Pause three unrelated requests during the hold: streaming, failing, and a dedicated worker's fetch.
      const streamReq = sent(`${origin}/stream`)
      handlers.apply("Network.requestWillBeSent", { ...streamReq, requestId: "R2" }, parentEvent)
      handlers.apply("Fetch.requestPaused", {
        requestId: "F2",
        networkId: "R2",
        frameId: "T1",
        resourceType: "Fetch",
        request: streamReq.request
      }, parentEvent)
      const failReq = sent(`${origin}/fail`)
      handlers.apply("Network.requestWillBeSent", { ...failReq, requestId: "R3" }, parentEvent)
      handlers.apply("Fetch.requestPaused", {
        requestId: "F3",
        networkId: "R3",
        frameId: "T1",
        resourceType: "Fetch",
        request: failReq.request
      }, parentEvent)
      const workerReq = sent(`${origin}/worker-fetch`)
      handlers.apply("Network.requestWillBeSent", { ...workerReq, requestId: "R4" }, workerEvent)
      handlers.apply("Fetch.requestPaused", {
        requestId: "F4",
        networkId: "R4",
        frameId: "T1",
        resourceType: "Fetch",
        request: workerReq.request
      }, parentEvent)
      yield* state.buffer.flush
      assert.deepStrictEqual([...(parent.unroutedAuthPauses?.keys() ?? [])], ["F2", "F3", "F4"])
      // Finish R1 completely so credentialsAttempted is empty before worker teardown runs.
      handlers.apply("Network.responseReceived", { ...landed, requestId: "R1" }, parentEvent)
      handlers.apply("Network.loadingFinished", { requestId: "R1", timestamp: 2, encodedDataLength: 0 }, parentEvent)
      yield* state.buffer.flush
      assert.strictEqual(state.credentialsAttempted.get(State.credentialsScope(parent))?.size ?? 0, 0)
      // 1. responseReceived clears F2 without waiting for loadingFinished (e.g. streaming responses).
      handlers.apply("Network.responseReceived", { ...landed, requestId: "R2" }, parentEvent)
      assert.deepStrictEqual([...(parent.unroutedAuthPauses?.keys() ?? [])], ["F3", "F4"])
      // 2. loadingFailed clears F3.
      handlers.apply("Network.loadingFailed", {
        requestId: "R3",
        timestamp: 2,
        type: "Fetch",
        errorText: "net::ERR_FAILED"
      }, parentEvent)
      assert.deepStrictEqual([...(parent.unroutedAuthPauses?.keys() ?? [])], ["F4"])
      // 3. Dedicated-worker teardown clears F4 held on its parent even with credentialsAttempted empty.
      Targets.ended(state, worker.session, new Protocol.SessionEnded({ why: "targetDestroyed" }))
      assert.strictEqual(parent.unroutedAuthPauses?.size, 0)
    }).pipe(Effect.scoped))
})

describe("CDP proxy and website challenge separation", () => {
  for (const coverage of ["none", "auth route", "request route", "document policy"] as const) {
    it.effect(`preserves website challenge coverage: ${coverage}`, () =>
      Effect.gen(function*() {
        const calls: Array<{ method: string; params: unknown }> = []
        const wrote = yield* Deferred.make<void>()
        const mock = {
          ...session,
          send: (command: { method: string; params: unknown }) =>
            Effect.andThen(
              Effect.sync(() => calls.push({ method: command.method, params: command.params })),
              Deferred.succeed(wrote, undefined)
            )
        } as unknown as ProtocolClient.Session
        const { state, page, target: original } = yield* withPage(mock)
        const target = {
          ...original,
          page: {
            ...page,
            context: {
              ...page.context,
              proxy: {
                scheme: "http" as const,
                server: "proxy.test:8080",
                bypass: [],
                credentials: { username: "proxy-user", password: Redacted.make("fixture-password") }
              }
            }
          }
        }
        if (coverage !== "none") {
          state.registry.add(
            { _tag: "Page", page: page.id },
            coverage === "document policy"
              ? { _tag: "Challenges" }
              : { _tag: "Intercept", patterns: ["*"], phases: [coverage === "auth route" ? "auth" : "request"] },
            state.ids.registration()
          )
        }
        const handlers = Obligations.register(Kit.handlers<State.Event>())
        handlers.apply("Fetch.authRequired", {
          requestId: "F1",
          frameId: "T1",
          resourceType: coverage === "document policy" ? "Document" : "Fetch",
          request: sent(`${origin}/auth`).request,
          authChallenge: { source: "Server", origin, scheme: "basic", realm: "website" }
        }, { state, target, received: 0 })
        assert.strictEqual(state.obligations.size, coverage === "none" ? 0 : 1)
        yield* state.buffer.flush
        if (coverage === "none") {
          yield* Deferred.await(wrote)
          assert.deepStrictEqual(calls, [{
            method: "Fetch.continueWithAuth",
            params: { requestId: "F1", authChallengeResponse: { response: "Default" } }
          }])
        } else assert.deepStrictEqual(calls, [])
      }))
  }
})

for (const terminal of ["Network.loadingFinished", "Network.loadingFailed"]) {
  it.effect(`cleans up a worker's proxy authentication attempt on ${terminal}`, () =>
    Effect.gen(function*() {
      const { state, page, target } = yield* withPage()
      page.context.proxy = {
        scheme: "http",
        server: "proxy.test:8080",
        bypass: [],
        credentials: { username: "proxy-user", password: Redacted.make("fixture-password") }
      }
      const worker: State.TargetEntry = { ...target, kind: "worker", page: undefined }
      state.workerContexts.set(worker, page.context)
      const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
      const request = sent(`${origin}/worker`).request
      handlers.apply("Fetch.requestPaused", {
        requestId: "F1",
        networkId: "R1",
        frameId: "T1",
        resourceType: "Fetch",
        request
      }, { state, target: worker, received: 0 })
      handlers.apply("Fetch.authRequired", {
        requestId: "F1",
        frameId: "T1",
        resourceType: "Fetch",
        request,
        authChallenge: { source: "Proxy", origin: "http://proxy.test:8080", scheme: "basic", realm: "proxy" }
      }, { state, target: worker, received: 0 })
      assert.strictEqual(worker.proxyAuth?.size, 1)
      handlers.apply(terminal, { requestId: "R1", encodedDataLength: 0, errorText: "canceled" }, {
        state,
        target: worker,
        received: 0
      })
      assert.strictEqual(worker.proxyAuth?.size, 0)
      yield* state.buffer.flush
    }))
}

describe("CdpAdapter navigation-interrupted evaluation", () => {
  for (const outcome of ["retired", "closed", "deadline", "unrelated"] as const) {
    it.effect(`waits for lifecycle confirmation without replay (${outcome})`, () =>
      Effect.gen(function*() {
        const rejected = yield* Deferred.make<void>()
        const reply = yield* Deferred.make<void>()
        let calls = 0
        const error = new Protocol.ProtocolError({
          reason: new Protocol.Rejected({
            method: "Runtime.callFunctionOn",
            reason: "Unrecognized",
            code: -32000,
            description: outcome === "unrelated" ? "Something else failed" : "Inspected target navigated or closed"
          })
        })
        const mock = {
          ...session,
          send: Effect.fnUntraced(function*() {
            calls++
            yield* Deferred.await(reply)
            yield* Deferred.succeed(rejected, undefined)
            return yield* Effect.fail(error)
          })
        } as unknown as ProtocolClient.Session
        const { state, target, page } = yield* withPage(mock)
        const frame = state.frames.get("T1")!
        const document = Tree.commit(
          state,
          frame,
          {
            loaderId: "initial",
            url: "about:blank",
            origin: "://"
          },
          () => ({ _tag: "InitialBlank" }),
          undefined,
          "test"
        )
        const realm = Tree.addRealm(state, {
          uniqueId: "interrupted",
          contextId: 1,
          target,
          frame,
          world: { _tag: "Main" },
          origin: "://"
        })
        document.realms.add(realm)
        const at = yield* BrowserClock.after(100)
        // The call may have mutated the page before its reply was cut off. It must run exactly once.
        const waiting = yield* Evaluation.evaluate(state, realm.id, {
          functionDeclaration: "() => { globalThis.applied = true; return new Promise(() => {}) }",
          arguments: [],
          awaitPromise: true,
          result: "value",
          userActivation: false
        }).pipe(
          Effect.provideService(ProtocolClient.CommandDeadline, Option.some(at)),
          Effect.flip,
          Effect.forkChild
        )
        yield* TestClock.adjust("40 millis")
        yield* Deferred.succeed(reply, undefined)
        yield* Deferred.await(rejected)
        yield* TestClock.adjust("0 millis")
        if (outcome === "unrelated") {
          const result = yield* Fiber.join(waiting)
          assert.strictEqual(result.reason._tag, "Protocol")
          assert.strictEqual(calls, 1)
          return
        }
        assert.isUndefined(waiting.pollUnsafe(), "rejection alone must not claim the realm ended")
        yield* TestClock.adjust("59 millis")
        assert.isUndefined(waiting.pollUnsafe())
        if (outcome === "deadline") {
          yield* TestClock.adjust("1 millis")
          const result = yield* Fiber.join(waiting)
          assert.strictEqual(result.reason._tag, "Protocol")
          if (result.reason._tag === "Protocol") assert.strictEqual(result.reason.error.reason._tag, "NoReply")
          // A later lifecycle event cannot restart an expired evaluation.
          Tree.removeRealm(state, realm, new Target.RealmDestroyed({}))
        } else if (outcome === "closed") {
          Tree.endPage(state, page, new Target.PageClosed({ by: "command" }), "test closure")
        } else {
          Tree.removeRealm(state, realm, new Target.RealmDestroyed({}))
        }
        yield* state.buffer.flush
        if (outcome !== "deadline") {
          const result = yield* Fiber.join(waiting)
          assert.strictEqual(result.reason._tag, "Gone")
          if (result.reason._tag === "Gone") {
            assert.deepStrictEqual(result.reason.target, { _tag: "Realm", id: realm.id })
          }
        }
        assert.strictEqual(calls, 1)
      }).pipe(
        Effect.scoped,
        Effect.provideServiceEffect(
          BrowserClock.CurrentClock,
          Effect.map(Effect.service(Clock.Clock), BrowserClock.fromClock)
        )
      ))
  }
})

describe("CdpAdapter evaluation in a context destroyed by a frame swap", () => {
  // Chromium answers a command in a context it destroys as the frame moves to its own target with
  // "Execution context was destroyed." (-32000) as often as with "Inspected target navigated or closed": the
  // destroy event precedes the reply on the wire, but the reply can complete before the fold has run it.
  it.effect("waits for the context's destruction to be folded and reports the realm Gone", () =>
    Effect.gen(function*() {
      const reply = yield* Deferred.make<void>()
      const rejected = yield* Deferred.make<void>()
      const mock = {
        ...session,
        send: Effect.fnUntraced(function*() {
          yield* Deferred.await(reply)
          yield* Deferred.succeed(rejected, undefined)
          return yield* Effect.fail(
            new Protocol.ProtocolError({
              reason: new Protocol.Rejected({
                method: "Runtime.callFunctionOn",
                reason: "Unrecognized",
                code: -32000,
                description: "Execution context was destroyed."
              })
            })
          )
        })
      } as unknown as ProtocolClient.Session
      const { state, target } = yield* withPage(mock)
      const frame = state.frames.get("T1")!
      const document = Tree.commit(
        state,
        frame,
        { loaderId: "initial", url: "about:blank", origin: "://" },
        () => ({ _tag: "InitialBlank" }),
        undefined,
        "test"
      )
      const realm = Tree.addRealm(state, {
        uniqueId: "swapped",
        contextId: 4,
        target,
        frame,
        world: { _tag: "Main" },
        origin: "://"
      })
      document.realms.add(realm)
      const at = yield* BrowserClock.after(100)
      const waiting = yield* Evaluation.evaluate(state, realm.id, {
        functionDeclaration: "() => 1",
        arguments: [],
        awaitPromise: true,
        result: "value",
        userActivation: false
      }).pipe(
        Effect.provideService(ProtocolClient.CommandDeadline, Option.some(at)),
        Effect.flip,
        Effect.forkChild
      )
      yield* TestClock.adjust("40 millis")
      // On the wire the destroy event precedes the rejection; the fold may not have run it when the reply lands.
      yield* state.buffer.run(() => Tree.removeRealm(state, realm, new Target.RealmDestroyed({})))
      yield* Deferred.succeed(reply, undefined)
      yield* Deferred.await(rejected)
      const result = yield* Fiber.join(waiting)
      assert.strictEqual(result.reason._tag, "Gone")
    }).pipe(
      Effect.scoped,
      Effect.provideServiceEffect(
        BrowserClock.CurrentClock,
        Effect.map(Effect.service(Clock.Clock), BrowserClock.fromClock)
      )
    ))
  // Chromium also rejects a call that names its context by unique id, sent before the swap destroys that
  // context, with "uniqueContextId not found" (-32602): recorded on macOS Chromium 155, where the parent
  // session's Page.frameDetached (reason "swap") and the destroy event came 1 ms before the rejection.
  const rejections = [
    { code: -32000, description: "Execution context was destroyed." },
    { code: -32602, description: "uniqueContextId not found" }
  ] as const
  for (const rejection of rejections) {
    for (const outcome of ["folded", "deadline"] as const) {
      it.effect(`drains a queued context destruction before classifying "${rejection.description}" (${outcome})`, () =>
        Effect.gen(function*() {
          const reply = yield* Deferred.make<void>()
          const rejected = yield* Deferred.make<void>()
          const mock = {
            ...session,
            send: Effect.fnUntraced(function*() {
              yield* Deferred.await(reply)
              yield* Deferred.succeed(rejected, undefined)
              return yield* Effect.fail(
                new Protocol.ProtocolError({
                  reason: new Protocol.Rejected({
                    method: "Runtime.callFunctionOn",
                    reason: "Unrecognized",
                    code: rejection.code,
                    description: rejection.description
                  })
                })
              )
            })
          } as unknown as ProtocolClient.Session
          const { state, target } = yield* withPage(mock)
          const frame = state.frames.get("T1")!
          const document = Tree.commit(
            state,
            frame,
            { loaderId: "initial", url: "about:blank", origin: "://" },
            () => ({ _tag: "InitialBlank" }),
            undefined,
            "test"
          )
          const realm = Tree.addRealm(state, {
            uniqueId: "swapped",
            contextId: 4,
            target,
            frame,
            world: { _tag: "Main" },
            origin: "://"
          })
          document.realms.add(realm)
          const handlers = Kit.handlers<State.Event>()
          Evaluation.register(handlers)
          const ingestion = yield* Ingestion.make({
            fold: (control) => {
              state.buffer.connect(control)
              return {
                events: handlers.events,
                apply: (_session, method, params) =>
                  Effect.suspend(() => {
                    handlers.apply(method, params, target.event)
                    return state.buffer.flush
                  }),
                lost: () => Effect.void,
                ended: () => Effect.void
              }
            },
            limits: { events: 100, bytes: 100_000 },
            decoder: () => (params) => Effect.succeed(params),
            session: () => mock,
            received: () => mock,
            released: () => {},
            end: () => {},
            failPending: () => {},
            lost: () => undefined
          })
          const ingest = ingestion.track(mock, false, 0)
          const at = yield* BrowserClock.after(100)
          const waiting = yield* Evaluation.evaluate(state, realm.id, {
            functionDeclaration: "() => 1",
            arguments: [],
            awaitPromise: true,
            result: "value",
            userActivation: false
          }).pipe(
            Effect.provideService(ProtocolClient.CommandDeadline, Option.some(at)),
            Effect.flip,
            Effect.forkChild
          )
          yield* TestClock.adjust("40 millis")
          // Use the real FIFO but hold its worker: receipt must precede the reply, folding must not.
          ingestion.event(ingest, 1, "Runtime.executionContextDestroyed", {
            executionContextId: 4,
            executionContextUniqueId: "swapped"
          }, "destroy")
          yield* Deferred.succeed(reply, undefined)
          yield* Deferred.await(rejected)
          yield* TestClock.adjust("0 millis")
          assert.isFalse(realm.ended)
          assert.isUndefined(waiting.pollUnsafe(), "the reply must await the already-queued destroy")
          if (outcome === "folded") {
            yield* ingestion.worker.pipe(Effect.forkChild)
            const result = yield* Fiber.join(waiting)
            assert.isTrue(realm.ended)
            assert.strictEqual(result.reason._tag, "Gone")
          } else {
            yield* TestClock.adjust("60 millis")
            assert.isDefined(waiting.pollUnsafe(), "a stopped worker must not hold the evaluation past its deadline")
            const result = yield* Fiber.join(waiting)
            assert.strictEqual(result.reason._tag, "Protocol")
            if (result.reason._tag === "Protocol") {
              assert.strictEqual(result.reason.error.reason._tag, "NoReply")
            }
          }
        }).pipe(
          Effect.scoped,
          Effect.provideServiceEffect(
            BrowserClock.CurrentClock,
            Effect.map(Effect.service(Clock.Clock), BrowserClock.fromClock)
          )
        ))
    }
  }

  it.effect("preserves a prompt rejection when no lifecycle event follows", () =>
    Effect.gen(function*() {
      const reply = yield* Deferred.make<void>()
      const rejected = yield* Deferred.make<void>()
      const mock = {
        ...session,
        send: Effect.fnUntraced(function*() {
          yield* Deferred.await(reply)
          yield* Deferred.succeed(rejected, undefined)
          return yield* Effect.fail(
            new Protocol.ProtocolError({
              reason: new Protocol.Rejected({
                method: "Runtime.callFunctionOn",
                reason: "Unrecognized",
                code: -32000,
                description: "Execution context was destroyed."
              })
            })
          )
        })
      } as unknown as ProtocolClient.Session
      const { state, target } = yield* withPage(mock)
      const frame = state.frames.get("T1")!
      const document = Tree.commit(
        state,
        frame,
        { loaderId: "initial", url: "about:blank", origin: "://" },
        () => ({ _tag: "InitialBlank" }),
        undefined,
        "test"
      )
      const realm = Tree.addRealm(state, {
        uniqueId: "swapped",
        contextId: 4,
        target,
        frame,
        world: { _tag: "Main" },
        origin: "://"
      })
      document.realms.add(realm)
      const at = yield* BrowserClock.after(100)
      const waiting = yield* Evaluation.evaluate(state, realm.id, {
        functionDeclaration: "() => 1",
        arguments: [],
        awaitPromise: true,
        result: "value",
        userActivation: false
      }).pipe(
        Effect.provideService(ProtocolClient.CommandDeadline, Option.some(at)),
        Effect.flip,
        Effect.forkChild
      )
      yield* TestClock.adjust("40 millis")
      yield* Deferred.succeed(reply, undefined)
      yield* Deferred.await(rejected)
      yield* TestClock.adjust("0 millis")
      const beforeDeadline = waiting.pollUnsafe()
      // Advance the test clock so a broken implementation settles without hanging the test.
      yield* TestClock.adjust("60 millis")
      const result = yield* Fiber.join(waiting)
      assert.isDefined(beforeDeadline, "a rejection without lifecycle evidence must not wait for the deadline")
      assert.strictEqual(result.reason._tag, "Protocol")
      if (result.reason._tag === "Protocol") {
        assert.strictEqual(result.reason.error.reason._tag, "Rejected")
      }
    }).pipe(
      Effect.scoped,
      Effect.provideServiceEffect(
        BrowserClock.CurrentClock,
        Effect.map(Effect.service(Clock.Clock), BrowserClock.fromClock)
      )
    ))
})

describe("CdpAdapter transient evaluation results", () => {
  for (const releaseResult of [false, true]) {
    for (const thrown of [false, true]) {
      it.effect(`releases incidental result ids only when requested (${releaseResult}, thrown=${thrown})`, () =>
        Effect.gen(function*() {
          const released: Array<string> = []
          const mock = {
            ...session,
            send: (command: { readonly method: string; readonly params: { readonly objectId?: string } }) => {
              if (command.method === "Runtime.releaseObject") {
                released.push(command.params.objectId!)
                return Effect.succeed({})
              }
              assert.strictEqual(command.method, "Runtime.callFunctionOn")
              return Effect.succeed({
                result: { type: "object", objectId: "array", deepSerializedValue: { type: "array", value: [] } },
                ...(thrown
                  ? { exceptionDetails: { text: "failed", exception: { type: "object", objectId: "exception" } } }
                  : {})
              })
            }
          } as unknown as ProtocolClient.Session
          const { state, target } = yield* withPage(mock)
          const realm = Tree.addRealm(state, {
            uniqueId: "transient",
            contextId: 1,
            target,
            frame: undefined,
            world: { _tag: "Main" },
            origin: "http://127.0.0.1:8000"
          })
          const result = yield* Evaluation.evaluate(state, realm.id, {
            functionDeclaration: "() => []",
            arguments: [],
            awaitPromise: true,
            result: "value",
            userActivation: false,
            releaseResult
          })
          assert.strictEqual(result._tag, thrown ? "Exception" : "Value")
          assert.deepStrictEqual(released, releaseResult ? thrown ? ["array", "exception"] : ["array"] : [])
          assert.strictEqual(state.handles.size, 0)
        }).pipe(Effect.scoped))
    }
  }
})

describe("CdpAdapter node arguments under interruption", () => {
  it.effect("releases the nodes it resolved when the call is interrupted before dispatch", () =>
    Effect.gen(function*() {
      const released: Array<string> = []
      const resolving = yield* Deferred.make<void>()
      const mock = {
        ...session,
        send: (
          command: {
            readonly method: string
            readonly params: { readonly backendNodeId?: number; readonly objectId?: string }
          }
        ) => {
          if (command.method === "Runtime.releaseObject") {
            released.push(command.params.objectId!)
            return Effect.succeed({})
          }
          assert.strictEqual(command.method, "DOM.resolveNode")
          // The first two nodes resolve; the third never answers, as when a deadline ends the call on its way
          return command.params.backendNodeId === 3
            ? Effect.andThen(Deferred.succeed(resolving, undefined), Effect.never)
            : Effect.succeed({ object: { type: "object", objectId: `node-${command.params.backendNodeId}` } })
        }
      } as unknown as ProtocolClient.Session
      const { state, target } = yield* withPage(mock)
      const realm = Tree.addRealm(state, {
        uniqueId: "nodes",
        contextId: 1,
        target,
        frame: undefined,
        world: { _tag: "Main" },
        origin: "http://127.0.0.1:8000"
      })
      const node = (binding: string): Adapter.LocalValue => ({
        _tag: "Node",
        node: { document: "document" as never, binding }
      })
      const fiber = yield* Evaluation.evaluate(state, realm.id, {
        functionDeclaration: "(...nodes) => nodes.length",
        arguments: [node("1"), node("2"), node("3")],
        awaitPromise: true,
        result: "value",
        userActivation: false,
        releaseResult: true
      }).pipe(Effect.forkChild)
      yield* Deferred.await(resolving)
      yield* Fiber.interrupt(fiber)
      assert.deepStrictEqual(released.sort(), ["node-1", "node-2"])
    }).pipe(Effect.scoped))
})

it.effect("releases a callback reply lost to interruption during node cleanup", () =>
  Effect.gen(function*() {
    const cleaning = yield* Deferred.make<void>()
    const finishCleanup = yield* Deferred.make<void>()
    const released: Array<string> = []
    const mock = {
      ...session,
      send: (command: { method: string; params: { objectId?: string } }) => {
        if (command.method === "DOM.resolveNode") {
          return Effect.succeed({ object: { type: "object", objectId: "node" } })
        }
        if (command.method === "Runtime.callFunctionOn") {
          return Effect.succeed({
            result: { type: "object", objectId: "result", deepSerializedValue: { type: "array", value: [] } }
          })
        }
        assert.strictEqual(command.method, "Runtime.releaseObject")
        return Effect.gen(function*() {
          if (command.params.objectId === "node") {
            yield* Deferred.succeed(cleaning, undefined)
            yield* Deferred.await(finishCleanup)
          }
          released.push(command.params.objectId!)
          return {}
        })
      }
    } as unknown as ProtocolClient.Session
    const { state, target } = yield* withPage(mock)
    const realm = Tree.addRealm(state, {
      uniqueId: "reply",
      contextId: 1,
      target,
      frame: undefined,
      world: { _tag: "Main" },
      origin: "http://127.0.0.1"
    })
    const waiting = yield* Evaluation.evaluate(state, realm.id, {
      functionDeclaration: "() => []",
      arguments: [{ _tag: "Node", node: { document: "document" as never, binding: "1" } }],
      awaitPromise: true,
      result: "value",
      releaseResult: true,
      userActivation: false
    }).pipe(Effect.forkChild)
    yield* Deferred.await(cleaning)
    const interrupting = yield* Fiber.interrupt(waiting).pipe(Effect.forkChild)
    yield* Effect.yieldNow
    yield* Deferred.succeed(finishCleanup, undefined)
    yield* Fiber.join(interrupting)
    assert.deepStrictEqual(released.sort(), ["node", "result"])
  }).pipe(Effect.scoped))

for (const command of ["resolve", "callback"] as const) {
  it.effect(`releases late ${command} objects after interruption while the browser reply is pending`, () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire)
      const { state, target } = yield* withPage(client.root)
      const realm = Tree.addRealm(state, {
        uniqueId: "pending",
        contextId: 1,
        target,
        frame: undefined,
        world: { _tag: "Main" },
        origin: "http://127.0.0.1"
      })
      const waiting = yield* Evaluation.evaluate(state, realm.id, {
        functionDeclaration: "async () => await new Promise(() => {})",
        arguments: command === "resolve"
          ? [{ _tag: "Node", node: { document: "document" as never, binding: "1" } }]
          : [],
        awaitPromise: true,
        result: "value",
        releaseResult: true,
        userActivation: false
      }).pipe(Effect.forkChild)
      const sent = yield* browser.next
      assert.strictEqual(sent.method, command === "resolve" ? "DOM.resolveNode" : "Runtime.callFunctionOn")
      // No reply exists yet: interrupt must finish without waiting for the page's promise.
      yield* Fiber.interrupt(waiting)
      assert.strictEqual(yield* browser.pending, 0)
      // The page finishes later. Cleanup must be triggered by these newly-created ids, not an earlier group release.
      yield* browser.receive({
        id: sent.id,
        result: command === "resolve"
          ? { object: { type: "object", objectId: "late-node" } }
          : {
            result: { type: "object", objectId: "late-result" },
            exceptionDetails: { text: "late", exception: { type: "object", objectId: "late-exception" } }
          }
      })
      const first = yield* browser.next
      assert.strictEqual(first.method, "Runtime.releaseObject")
      assert.strictEqual(first.params?.objectId, command === "resolve" ? "late-node" : "late-result")
      yield* browser.receive({ id: first.id, result: {} })
      if (command === "callback") {
        const second = yield* browser.next
        assert.strictEqual(second.method, "Runtime.releaseObject")
        assert.strictEqual(second.params?.objectId, "late-exception")
        yield* browser.receive({ id: second.id, result: {} })
      }
      yield* browser.delivered
      assert.strictEqual(state.handles.size, 0)
    }).pipe(Effect.scoped))
}

for (const failure of ["resolution", "conversion", "dispatch"] as const) {
  it.effect(`cleans acquired node ids outside the command deadline on ${failure} failure`, () =>
    Effect.gen(function*() {
      const released: Array<string> = []
      const mock = {
        ...session,
        send: (command: { method: string; params: { backendNodeId?: number; objectId?: string } }) => {
          if (command.method === "Runtime.releaseObject") {
            return Effect.gen(function*() {
              assert(Option.isNone(yield* ProtocolClient.CommandDeadline))
              assert(Option.isNone(yield* Operation.current))
              released.push(command.params.objectId!)
              return {}
            })
          }
          if (command.method === "DOM.resolveNode" && command.params.backendNodeId === 1) {
            return Effect.succeed({ object: { type: "object", objectId: "acquired" } })
          }
          assert.strictEqual(command.method, failure === "resolution" ? "DOM.resolveNode" : "Runtime.callFunctionOn")
          return Effect.fail(
            new Protocol.ProtocolError({
              reason: new Protocol.Rejected({
                method: command.method,
                reason: "Unrecognized",
                code: -32000,
                description: "failed"
              })
            })
          )
        }
      } as unknown as ProtocolClient.Session
      const { state, target } = yield* withPage(mock)
      const realm = Tree.addRealm(state, {
        uniqueId: "failure",
        contextId: 1,
        target,
        frame: undefined,
        world: { _tag: "Main" },
        origin: "http://127.0.0.1"
      })
      const node = (binding: string): Adapter.LocalValue => ({
        _tag: "Node",
        node: { document: "document" as never, binding }
      })
      const extra: Array<Adapter.LocalValue> = failure === "resolution"
        ? [node("2")]
        : failure === "conversion"
        ? [{ _tag: "Handle", handle: "missing" as Adapter.HandleId }]
        : []
      yield* Evaluation.evaluate(state, realm.id, {
        functionDeclaration: "() => []",
        arguments: [node("1"), ...extra],
        awaitPromise: true,
        result: "value",
        releaseResult: true,
        userActivation: false
      }).pipe(
        Operation.named("test.evaluation"),
        Effect.provideService(ProtocolClient.CommandDeadline, Option.some(BrowserClock.live.now())),
        Effect.flip
      )
      assert.deepStrictEqual(released, ["acquired"])
    }).pipe(Effect.scoped))
}

it.effect("interruption doesn't wait for a busy page to acknowledge node releases", () =>
  Effect.gen(function*() {
    const browser = yield* makeBrowser
    const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire)
    const { state, target } = yield* withPage(client.root)
    const realm = Tree.addRealm(state, {
      uniqueId: "busy",
      contextId: 1,
      target,
      frame: undefined,
      world: { _tag: "Main" },
      origin: "http://127.0.0.1"
    })
    const waiting = yield* Evaluation.evaluate(state, realm.id, {
      functionDeclaration: "(node) => { while (true) {} }",
      arguments: [{ _tag: "Node", node: { document: "document" as never, binding: "1" } }],
      awaitPromise: true,
      result: "value",
      releaseResult: true,
      userActivation: false
    }).pipe(Effect.forkChild)
    const resolve = yield* browser.next
    assert.strictEqual(resolve.method, "DOM.resolveNode")
    yield* browser.receive({ id: resolve.id, result: { object: { type: "object", objectId: "node" } } })
    const callback = yield* browser.next
    assert.strictEqual(callback.method, "Runtime.callFunctionOn")
    // The callback never returns, so the page's main thread answers nothing more, including the release below.
    const interrupting = yield* Fiber.interrupt(waiting).pipe(Effect.forkChild)
    const release = yield* browser.next
    assert.strictEqual(release.method, "Runtime.releaseObject")
    for (let i = 0; i < 100; i++) yield* Effect.yieldNow
    assert.isDefined(interrupting.pollUnsafe(), "interrupting the caller waited for the busy page's release reply")
  }).pipe(Effect.scoped))

for (const finish of ["reply", "shutdown", "success", "shutdown-success"] as const) {
  it.effect(`evaluation cleanup waits and remains owned on ${finish}`, () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire)
      const owner = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(owner, Exit.void))
      const { state, target } = yield* withPage(client.root)
      const realm = Tree.addRealm(state, {
        uniqueId: "owned-cleanup",
        contextId: 1,
        target,
        frame: undefined,
        world: { _tag: "Main" },
        origin: "http://127.0.0.1"
      })
      const node = (binding: string): Adapter.LocalValue => ({
        _tag: "Node",
        node: { document: "document" as never, binding }
      })
      const waiting = yield* Evaluation.evaluate({ ...state, cleanupScope: owner }, realm.id, {
        functionDeclaration: "() => []",
        arguments: [node("1"), node("2")],
        awaitPromise: true,
        result: "value",
        releaseResult: true,
        userActivation: false
      }).pipe(Effect.forkChild)
      for (const id of ["node-1", "node-2"]) {
        const resolving = yield* browser.next
        assert.strictEqual(resolving.method, "DOM.resolveNode")
        yield* browser.receive({ id: resolving.id, result: { object: { type: "object", objectId: id } } })
      }
      const callback = yield* browser.next
      yield* browser.receive({
        id: callback.id,
        result: {
          result: { type: "object", objectId: "result", deepSerializedValue: { type: "array", value: [] } },
          exceptionDetails: {
            exceptionId: 1,
            text: "failed",
            lineNumber: 0,
            columnNumber: 0,
            exception: { type: "object", objectId: "exception" }
          }
        }
      })
      const first = yield* browser.next
      assert.strictEqual(first.method, "Runtime.releaseObject")
      assert.strictEqual(first.params?.objectId, "node-1")
      assert.isUndefined(waiting.pollUnsafe(), "successful completion must still wait for its cleanup")
      if (finish === "reply" || finish === "shutdown") {
        const interrupting = yield* Fiber.interrupt(waiting).pipe(Effect.forkChild)
        for (let i = 0; i < 100; i++) yield* Effect.yieldNow
        assert.isDefined(interrupting.pollUnsafe(), "caller interruption must not wait for a release acknowledgment")
      }
      if (finish === "reply" || finish === "success") {
        // Resuming the page drains every id already owned before interruption, including the received result.
        yield* browser.receive({ id: first.id, result: {} })
        for (const id of ["node-2", "result", "exception"]) {
          const release = yield* browser.next
          assert.strictEqual(release.method, "Runtime.releaseObject")
          assert.strictEqual(release.params?.objectId, id)
          yield* browser.receive({ id: release.id, result: {} })
        }
        yield* browser.delivered
        assert.strictEqual(yield* browser.pending, 0)
        if (finish === "success") assert.strictEqual((yield* Fiber.join(waiting))._tag, "Exception")
        yield* Scope.close(owner, Exit.void)
      } else {
        const closing = yield* Scope.close(owner, Exit.void).pipe(Effect.forkChild)
        for (let i = 0; i < 100; i++) yield* Effect.yieldNow
        assert.isDefined(closing.pollUnsafe(), "shutdown must interrupt an unanswered cleanup request")
        if (finish === "shutdown-success") {
          for (let i = 0; i < 100; i++) yield* Effect.yieldNow
          assert.isDefined(waiting.pollUnsafe(), "closing the cleanup owner must end a successful caller's wait")
          assert.strictEqual((yield* Fiber.join(waiting))._tag, "Exception")
        }
        // An acknowledgment after shutdown cannot restart cleanup in an unowned fiber.
        yield* browser.receive({ id: first.id, result: {} })
        yield* browser.delivered
        assert.strictEqual(yield* browser.pending, 0)
      }
    }).pipe(Effect.scoped))
}

it.effect("does not register evaluation cleanup in the connection scope when it owns no ids", () =>
  Effect.gen(function*() {
    const owner = yield* Scope.make()
    const { state, target } = yield* withPage(
      {
        ...session,
        send: () => Effect.succeed({ result: { type: "number", value: 1 } })
      } as unknown as ProtocolClient.Session
    )
    const realm = Tree.addRealm(state, {
      uniqueId: "no-objects",
      contextId: 1,
      target,
      frame: undefined,
      world: { _tag: "Main" },
      origin: "http://127.0.0.1"
    })
    const result = yield* Evaluation.evaluate({ ...state, cleanupScope: owner }, realm.id, {
      functionDeclaration: "() => 1",
      arguments: [],
      awaitPromise: true,
      result: "value",
      userActivation: false
    })
    assert.deepStrictEqual(result, { _tag: "Value", value: { type: "number", value: 1 } })
    assert.strictEqual(owner.state._tag, "Empty")
    yield* Scope.close(owner, Exit.void)
  }).pipe(Effect.scoped))

describe("CDP request body identity", () => {
  it.effect("refuses fallback bytes when a redirect changes the hop during the native read", () =>
    Effect.gen(function*() {
      const called = yield* Deferred.make<void>()
      const reply = yield* Deferred.make<{ postData: string; base64Encoded: boolean }>()
      const wire = {
        ...session,
        send: () => Deferred.succeed(called, undefined).pipe(Effect.andThen(Deferred.await(reply)))
      } as unknown as ProtocolClient.Session
      const { page, state, target } = yield* withPage(wire)
      Object.assign(target, { page })
      state.registry.add({ _tag: "Page", page: page.id }, {
        _tag: "BodyCollection",
        bodies: ["request"],
        maxBytes: 100
      }, state.ids.registration())
      const handlers = Network.register(Kit.handlers<State.Event>())
      const event = { state, target, received: 0 }
      const params = sent(`${origin}/send`)
      handlers.apply("Network.requestWillBeSent", {
        ...params,
        request: { ...params.request, method: "POST", hasPostData: true }
      }, event)
      const entry = [...state.requests.values()][0]!
      const snapshot = new Request.NetworkRequest({
        hop: entry.hop,
        method: "POST",
        url: `${origin}/send` as Request.NetworkRequest["url"],
        headerFields: [],
        headers: Headers.empty,
        resourceType: "fetch",
        cause: Option.none(),
        initiator: { _tag: "Unattributed" },
        wallTime: 0,
        at: 0 as Request.NetworkRequest["at"]
      })
      const reading = yield* Network.captureRequestBody(state, snapshot, 100).pipe(Effect.forkChild)
      yield* Deferred.await(called)
      handlers.apply("Network.requestWillBeSent", sent(`${origin}/next`, { location: "/next" }), event)
      yield* Deferred.succeed(reply, { postData: "different-hop", base64Encoded: false })
      assert.deepStrictEqual(yield* Fiber.join(reading), { _tag: "Unavailable", why: "redirect" })
    }))
})

describe("CDP request body fallback completeness", () => {
  it.effect("refuses an empty fallback for a request with native body presence", () =>
    Effect.gen(function*() {
      const wire = {
        ...session,
        send: () => Effect.succeed({ postData: "", base64Encoded: false })
      } as unknown as ProtocolClient.Session
      const { page, state, target } = yield* withPage(wire)
      Object.assign(target, { page })
      state.registry.add({ _tag: "Page", page: page.id }, {
        _tag: "BodyCollection",
        bodies: ["request"],
        maxBytes: 100
      }, state.ids.registration())
      const handlers = Network.register(Kit.handlers<State.Event>())
      const params = sent(`${origin}/send`)
      handlers.apply("Network.requestWillBeSent", {
        ...params,
        request: { ...params.request, method: "POST", hasPostData: true }
      }, { state, target, received: 0 })
      const entry = [...state.requests.values()][0]!
      const snapshot = new Request.NetworkRequest({
        hop: entry.hop,
        method: "POST",
        url: `${origin}/send` as Request.NetworkRequest["url"],
        headerFields: [],
        headers: Headers.empty,
        resourceType: "fetch",
        cause: Option.none(),
        initiator: { _tag: "Unattributed" },
        wallTime: 0,
        at: 0 as Request.NetworkRequest["at"]
      })
      assert.deepStrictEqual(yield* Network.captureRequestBody(state, snapshot, 100), {
        _tag: "Unavailable",
        why: "unavailable"
      })
      // The stricter subscription contract does not alter legacy route/recording reads.
      assert.deepStrictEqual(yield* Network.requestBody(state, snapshot.hop), Option.some(new Uint8Array()))
    }))
})
describe("CDP request timing opt-in dispatch", () => {
  for (const enabled of [false, true]) {
    it.effect(`touches native timing only for an enabled context (${enabled})`, () =>
      Effect.gen(function*() {
        const { state, target, page, facts } = yield* withPage(session, enabled)
        const context = page.context
        const event = { state, target, received: 0 }
        const handlers = Network.register(Kit.handlers<State.Event>())
        handlers.apply(
          "Network.requestWillBeSent",
          { ...sent(`${origin}/landed`), timestamp: 10, wallTime: 1000 },
          event
        )
        assert.strictEqual(context.requestTiming?.size ?? 0, enabled ? 1 : 0)
        let nativeReads = 0
        const native = {
          ...landed,
          hasExtraInfo: false,
          response: {
            ...landed.response,
            get timing() {
              nativeReads++
              return { requestTime: 10, sendStart: 2, receiveHeadersStart: 3 }
            }
          }
        }
        handlers.apply("Network.responseReceived", native, event)
        handlers.apply("Network.loadingFinished", { requestId: "R1", timestamp: 10.01, encodedDataLength: 0 }, event)
        yield* state.buffer.flush
        assert.strictEqual(nativeReads, enabled ? 1 : 0)
        assert.strictEqual(facts.filter((fact) => fact._tag === "HopTiming").length, enabled ? 2 : 0)
        assert.strictEqual(context.requestTiming?.size ?? 0, 0, "terminal completion releases the native collector")
      }).pipe(Effect.scoped))
  }
})

it.effect("dates each hop by its own request event's wall time", () =>
  Effect.gen(function*() {
    const { state, target, facts } = yield* withPage(session, false)
    const handlers = Network.register(Kit.handlers<State.Event>())
    const event = { state, target, received: 0 }
    handlers.apply("Network.requestWillBeSent", { ...sent(`${origin}/redirect`), wallTime: 1000.5 }, event)
    handlers.apply(
      "Network.requestWillBeSent",
      { ...sent(`${origin}/landed`, { location: "/landed" }), wallTime: 1001.25 },
      event
    )
    yield* state.buffer.flush
    assert.deepStrictEqual(
      facts.flatMap((fact) => fact._tag === "RequestSent" ? [fact.request.wallTime] : []),
      [1_000_500, 1_001_250]
    )
  }).pipe(Effect.scoped))

it.effect("dates unannounced dedicated-worker script redirects from the host clock", () =>
  Effect.gen(function*() {
    const { state, target, facts } = yield* withPage(session, false)
    const handlers = Network.register(Kit.handlers<State.Event>())
    const event = { state, target, received: 0 }
    const startUrl = `${origin}/worker.js`
    const landedUrl = `${origin}/worker-final.js`
    handlers.apply("Network.requestWillBeSent", {
      ...sent(startUrl),
      type: "Script",
      loaderId: "",
      documentURL: startUrl,
      wallTime: 1000.5
    }, event)
    handlers.apply("Network.responseReceivedExtraInfo", {
      requestId: "R1",
      statusCode: 302,
      headers: { location: "/worker-final.js" },
      headersText: "HTTP/1.1 302 Found\r\nlocation: /worker-final.js\r\n\r\n"
    }, event)
    const before = Date.now()
    handlers.apply("Network.responseReceived", {
      requestId: "R1",
      loaderId: "",
      timestamp: 11,
      type: "Script",
      hasExtraInfo: false,
      response: {
        url: landedUrl,
        status: 200,
        statusText: "OK",
        headers: {},
        mimeType: "text/javascript",
        charset: "",
        connectionReused: false,
        connectionId: 0,
        encodedDataLength: 0,
        securityState: "unknown"
      }
    }, event)
    const after = Date.now()
    yield* state.buffer.flush
    const requests = facts.flatMap((fact) => fact._tag === "RequestSent" ? [fact.request] : [])
    assert.strictEqual(requests.length, 2)
    assert.strictEqual(requests[0]!.wallTime, 1_000_500)
    assert.strictEqual(requests[1]!.url, landedUrl)
    assert.isAtLeast(requests[1]!.wallTime, before)
    assert.isAtMost(requests[1]!.wallTime, after)
    assert.strictEqual(state.requests.get(State.requestKey(target, "R1"))?.wallTime, requests[1]!.wallTime)
  }).pipe(Effect.scoped))

it.effect("bounds active native baselines and clears them when their frame closes", () =>
  Effect.gen(function*() {
    const { state, target, page } = yield* withPage(session, true)
    const handlers = Network.register(Kit.handlers<State.Event>())
    for (let i = 0; i <= 1000; i++) {
      handlers.apply("Network.requestWillBeSent", {
        ...sent(`${origin}/landed`),
        requestId: `timing-${i}`,
        timestamp: 10 + i,
        wallTime: 1000 + i
      }, { state, target, received: 0 })
    }
    const store = page.context.requestTiming!
    assert.strictEqual(store.size, 1000)
    const oldest = state.requests.get(State.requestKey(target, "timing-0"))!
    assert.isFalse(store.has(oldest.hop))
    Tree.endPage(state, page, new Target.PageClosed({ by: "command" }), "test")
    assert.strictEqual(store.size, 0)
  }).pipe(Effect.scoped))

describe("CdpAdapter evaluation argument transport", () => {
  const capture = Effect.fnUntraced(function*(values: ReadonlyArray<unknown>, fn: string, bindings = false) {
    let sent!: CdpRuntime.CallFunctionOnParams
    const mock = {
      ...session,
      send: (command: { readonly method: string; readonly params: CdpRuntime.CallFunctionOnParams }) => {
        if (command.method === "DOM.resolveNode") {
          return Effect.succeed({ object: { type: "object", objectId: "node" } })
        }
        if (command.method === "Runtime.releaseObject") return Effect.succeed({})
        assert.strictEqual(command.method, "Runtime.callFunctionOn")
        sent = command.params
        return Effect.succeed({ result: { type: "undefined" } })
      }
    } as unknown as ProtocolClient.Session
    const { state, target } = yield* withPage(mock)
    const realm = Tree.addRealm(state, {
      uniqueId: "argument-transport",
      contextId: 1,
      target,
      frame: undefined,
      world: { _tag: "Main" },
      origin: "http://127.0.0.1"
    })
    const handle = state.ids.handle()
    state.handles.set(handle, { target, realm, objectId: "handle", group: undefined })
    const args: Array<Adapter.LocalValue> = values.map((value) => ({
      _tag: "Value",
      value: Serialization.toRemote(value)
    }))
    if (bindings) {
      args.push(
        { _tag: "Handle", handle },
        { _tag: "Node", node: { document: "document" as never, binding: "1" } }
      )
    }
    yield* Evaluation.evaluate(state, realm.id, {
      functionDeclaration: fn,
      arguments: args,
      awaitPromise: true,
      result: "value",
      userActivation: false
    })
    return sent
  })

  it.effect("sends ordinary arguments directly without compiling a decoder", () =>
    Effect.gen(function*() {
      const data = { text: "data" }
      // This arbitrary callback text must not determine which argument transport is used.
      const fn = "(...values) => values"
      for (const values of [[], ["engine request"], [{ data, items: [null, true, 3, "text"] }], [undefined]]) {
        const sent = yield* capture(values, fn)
        assert.strictEqual(sent.functionDeclaration, fn)
        assert.strictEqual(sent.arguments!.length, values.length)
        const wire = JSON.parse(JSON.stringify(sent.arguments)) as Array<{ value?: unknown }>
        const result = runInNewContext(`(${sent.functionDeclaration})`)(...wire.map((arg) => arg.value))
        if (values.length === 1 && typeof values[0] === "object") {
          assert.strictEqual(Object.prototype.hasOwnProperty.call(result[0].data, "text"), true)
          assert.strictEqual(result[0].data.text, "data")
        } else assert.deepStrictEqual(Array.from(result), values)
      }
      const sent = yield* capture(["request"], fn, true)
      assert.strictEqual(sent.functionDeclaration, fn)
      assert.deepStrictEqual(sent.arguments, [
        { value: "request" },
        { objectId: "handle" as CdpRuntime.RemoteObjectId },
        { objectId: "node" as CdpRuntime.RemoteObjectId }
      ])
    }).pipe(Effect.scoped))

  it.effect("reconstructs own __proto__ keys through objects and arrays", () =>
    Effect.gen(function*() {
      const data = Object.fromEntries([["__proto__", { polluted: true }]])
      for (const value of [data, { nested: data }, [{ nested: data }]]) {
        const sent = yield* capture([value], "value => value")
        assert.notStrictEqual(sent.functionDeclaration, "value => value")
      }
    }).pipe(Effect.scoped))

  it.effect("reconstructs nested special values and undefined while preserving bindings and callback scope", () =>
    Effect.gen(function*() {
      const fn = `(value, handle, node) => {
        const map = value.items[0]; const key = Array.from(map.keys())[0]; const set = map.get(key);
        return [map instanceof Map, key.id === 1, set instanceof Set, set.has(undefined), set.has(42n),
          set.has(NaN), set.has(Infinity), Object.is(value.zero, -0), value.date instanceof Date,
          value.regexp instanceof RegExp, value.absent === undefined,
          Object.prototype.hasOwnProperty.call(value.data, "__proto__"), value.data["__proto__"] === "data",
          handle.id === "handle", node.id === "node", args, kinds, decode, fn, arguments];
      }`
      const sent = yield* capture(
        [{
          items: [new Map([[{ id: 1 }, new Set([undefined, 42n, NaN, Infinity])]])],
          zero: -0,
          date: new Date("2020-01-02"),
          regexp: /a+/gi,
          absent: undefined,
          data: Object.fromEntries([["__proto__", "data"]])
        }],
        fn,
        true
      )
      assert.notStrictEqual(sent.functionDeclaration, fn)
      assert.deepStrictEqual(sent.arguments!.slice(-2), [{ objectId: "handle" as CdpRuntime.RemoteObjectId }, {
        objectId: "node" as CdpRuntime.RemoteObjectId
      }])
      const wire = JSON.parse(JSON.stringify(sent.arguments)) as Array<{ value?: unknown; objectId?: string }>
      const call = runInNewContext(`(${sent.functionDeclaration})`, {
        args: "page:args",
        kinds: "page:kinds",
        decode: "page:decode",
        fn: "page:fn",
        arguments: "page:arguments"
      })
      const result = call(...wire.map((arg) => arg.objectId === undefined ? arg.value : { id: arg.objectId }))
      assert.deepStrictEqual(Array.from(result), [
        ...Array.from({ length: 15 }, () => true),
        "page:args",
        "page:kinds",
        "page:decode",
        "page:fn",
        "page:arguments"
      ])
      const nested = yield* capture(
        [{ absent: undefined }],
        "value => Object.hasOwn(value, 'absent') && value.absent === undefined"
      )
      assert.strictEqual(
        runInNewContext(`(${nested.functionDeclaration})`)(...nested.arguments!.map((arg) => arg.value)),
        true
      )
    }).pipe(Effect.scoped))
})

describe("CDP request sizes opt-in", () => {
  for (
    const [kind, released] of [["service_worker", false], ["service_worker", true], ["worker", false]] as const
  ) {
    it.effect(`drops an ended ${kind}'s timing and sizes, not its context's frames' (released ${released})`, () =>
      Effect.gen(function*() {
        const { state, target, page } = yield* withPage(session, true, true)
        Object.assign(target, { page })
        const worker: State.TargetEntry = {
          ...target,
          page: kind === "worker" ? page : undefined,
          kind,
          targetId: "SW1",
          session: { ...session, key: "worker" as Protocol.SessionKey },
          ended: false,
          released
        }
        worker.event = State.dispatchContext(state, worker)
        state.targets.set(worker.session, worker)
        state.targetsById.set(worker.targetId, worker)
        if (kind === "service_worker") state.workerContexts.set(worker, page.context)
        const handlers = Network.register(Kit.handlers<State.Event>())
        handlers.apply("Network.requestWillBeSent", sent(`${origin}/frame`), { state, target, received: 0 })
        handlers.apply(
          "Network.requestWillBeSent",
          { ...sent(`${origin}/worker`), requestId: "W1", frameId: undefined },
          { state, target: worker, received: 0 }
        )
        const owners = (store: ReadonlyMap<string, { readonly owner: string }> | undefined) =>
          Array.from(store?.values() ?? [], (collector) => collector.owner).sort()
        assert.deepStrictEqual(owners(page.context.requestTiming), [page.id, "worker:SW1"])
        assert.deepStrictEqual(owners(page.context.requestSizes), [page.id, "worker:SW1"])
        if (released) {
          Targets.ended(state, worker.session, new Protocol.SessionEnded({ why: "detached" }))
          // A released worker runs on until Chromium destroys it, which ends what it kept
          assert.strictEqual(page.context.requestSizes?.size, 2)
          Targets.register(Kit.handlers<State.Event>()).apply(
            "Target.targetDestroyed",
            { targetId: worker.targetId },
            { state, target: undefined, received: 1 }
          )
        } else {
          Targets.ended(state, worker.session, new Protocol.SessionEnded({ why: "targetDestroyed" }))
        }
        assert.deepStrictEqual(owners(page.context.requestTiming), [page.id])
        assert.deepStrictEqual(owners(page.context.requestSizes), [page.id])
        assert.isFalse(state.workerContexts.has(worker))
      }).pipe(Effect.scoped))
  }
  for (const enabled of [false, true]) {
    it.effect(`collects bytes only in its opted-in context (${enabled})`, () =>
      Effect.gen(function*() {
        const { state, target, page, facts } = yield* withPage(session, false, enabled)
        Object.assign(target, { page })
        const handlers = Network.register(Kit.handlers<State.Event>())
        const event = { state, target, received: 0 }
        handlers.apply("Network.requestWillBeSent", sent(`${origin}/landed`), event)
        assert.strictEqual(page.context.requestSizes?.size ?? 0, enabled ? 1 : 0)
        handlers.apply("Network.responseReceived", { ...landed, hasExtraInfo: false }, event)
        handlers.apply("Network.dataReceived", {
          requestId: "R1",
          timestamp: 10,
          dataLength: 4124,
          encodedDataLength: 0
        }, event)
        handlers.apply("Network.loadingFinished", { requestId: "R1", timestamp: 11, encodedDataLength: 281 }, event)
        yield* state.buffer.flush
        const observed = facts.flatMap((fact) => fact._tag === "HopSizes" ? [fact.sizes] : [])
        assert.strictEqual(observed.length, enabled ? 1 : 0)
        if (enabled) {
          assert.deepStrictEqual(observed[0]!.responseBodyDecodedSize, Option.some(4124))
          assert.deepStrictEqual(observed[0]!.responseBodyEncodedSize, Option.none())
        }
        assert.strictEqual(page.context.requestSizes?.size ?? 0, 0)
      }).pipe(Effect.scoped))
  }
  for (const status of [200, 304]) {
    it.effect(`counts a load that finishes before its response's ExtraInfo once that says it is the network's (${status})`, () =>
      Effect.gen(function*() {
        const { state, target, page, facts } = yield* withPage(session, false, true)
        Object.assign(target, { page })
        const handlers = Network.register(Kit.handlers<State.Event>())
        const event = { state, target, received: 0 }
        handlers.apply("Network.requestWillBeSent", sent(`${origin}/landed`), event)
        handlers.apply("Network.responseReceived", { ...landed, hasExtraInfo: true }, event)
        handlers.apply("Network.loadingFinished", { requestId: "R1", timestamp: 11, encodedDataLength: 281 }, event)
        yield* state.buffer.flush
        assert.isFalse(facts.some((fact) => fact._tag === "HopSizes" || fact._tag === "RequestFinished"))
        handlers.apply("Network.requestWillBeSentExtraInfo", sentAs({}), event)
        handlers.apply("Network.responseReceivedExtraInfo", received(status, {}), event)
        yield* state.buffer.flush
        const observed = facts.flatMap((fact) => fact._tag === "HopSizes" ? [fact.sizes] : [])
        const finished = facts.flatMap((fact) => fact._tag === "RequestFinished" ? [fact] : [])
        assert.strictEqual(finished.length, 1)
        if (status === 200) {
          assert.strictEqual(observed.length, 1)
          assert.deepStrictEqual(observed[0]!.responseTransferSize, Option.some(281))
          assert.deepStrictEqual(finished[0]!.transferBytes, Option.some(281))
        } else {
          assert.strictEqual(observed.length, 0)
          assert.deepStrictEqual(finished[0]!.transferBytes, Option.none())
        }
      }).pipe(Effect.scoped))
  }

  it.effect("invalidates decoded counts on session loss while preserving other sessions", () =>
    Effect.gen(function*() {
      const { state, target, page, facts } = yield* withPage(session, false, true)
      Object.assign(target, { page })
      state.targets.set(session, target)
      const siblingSession = { ...session, key: "S2" } as ProtocolClient.Session
      const sibling = { ...target, session: siblingSession, kind: "iframe" as const }
      const frame = Tree.newFrame({
        frameId: "F2",
        id: state.ids.navigable(),
        page,
        parent: state.frames.get("T1")!,
        owner: sibling
      })
      Object.assign(sibling, { frame })
      state.frames.set("F2", frame)
      state.navigables.set(frame.id, frame)
      state.targets.set(siblingSession, sibling)
      const handlers = Network.register(Kit.handlers<State.Event>())
      for (const [owner, frameId] of [[target, "T1"], [sibling, "F2"]] as const) {
        const event = { state, target: owner, received: 0 }
        handlers.apply("Network.requestWillBeSent", { ...sent(`${origin}/landed`), frameId }, event)
        handlers.apply("Network.responseReceived", { ...landed, frameId, hasExtraInfo: false }, event)
        handlers.apply("Network.dataReceived", {
          requestId: "R1",
          timestamp: 1,
          dataLength: 10,
          encodedDataLength: 0
        }, event)
      }
      // Both queue overflow and fold schema-decode failure enter this adapter loss hook.
      Targets.lost(state, session)
      for (const owner of [sibling, target]) {
        const event = { state, target: owner, received: 0 }
        handlers.apply("Network.dataReceived", {
          requestId: "R1",
          timestamp: 2,
          dataLength: 5,
          encodedDataLength: 0
        }, event)
        handlers.apply("Network.loadingFinished", {
          requestId: "R1",
          timestamp: 3,
          encodedDataLength: 100
        }, event)
      }
      yield* state.buffer.flush
      const observed = facts.flatMap((fact) => fact._tag === "HopSizes" ? [fact.sizes] : [])
      assert.strictEqual(observed.length, 2)
      assert.deepStrictEqual(observed[0]!.responseBodyDecodedSize, Option.some(15))
      assert.deepStrictEqual(observed[1]!.responseTransferSize, Option.some(100))
      assert.deepStrictEqual(observed[1]!.responseBodyDecodedSize, Option.none())
    }).pipe(Effect.scoped))

  it.effect("does not collect requests arriving after confirmed context disposal", () =>
    Effect.gen(function*() {
      const mock = { ...session, ended: Effect.never } as ProtocolClient.Session
      const { state, page, target, facts } = yield* withPage(mock, true, true)
      const context = { ...page.context, isDefault: false, browserContextId: "disposed" }
      const current = { ...page, context }
      Object.assign(target, { page: current })
      state.pages.set(page.id, current)
      state.contexts.set(context.id, context)
      state.targets.set(mock, target)
      const worker: State.TargetEntry = {
        ...target,
        kind: "service_worker",
        targetId: "SW1",
        session: { ...session, key: "worker" as Protocol.SessionKey },
        page: undefined
      }
      state.workerContexts.set(worker, context)
      state.targets.set(worker.session, worker)
      yield* Contexts.removeUserContext(state, context.id)
      assert.isTrue(context.disposed)
      const handlers = Network.register(Kit.handlers<State.Event>())
      const event = { state, target, received: 0 }
      handlers.apply("Network.requestWillBeSent", sent(`${origin}/landed`), event)
      const collectorsAfterRequest = context.requestSizes!.size
      handlers.apply("Network.responseReceived", { ...landed, hasExtraInfo: false }, event)
      // Reader-side scope drops chunks after disposal, even if request/finish events remain queued.
      assert.isFalse(Network.eventScopes(state).get("Network.dataReceived")!(mock))
      handlers.apply("Network.loadingFinished", {
        requestId: "R1",
        timestamp: 3,
        encodedDataLength: 100
      }, event)
      yield* state.buffer.flush
      const observed = facts.flatMap((fact) => fact._tag === "HopSizes" ? [fact.sizes] : [])
      assert.deepStrictEqual(observed, [], "disposed contexts must not report a known zero")
      assert.strictEqual(collectorsAfterRequest, 0, "disposed contexts must not allocate collectors")

      handlers.apply(
        "Network.requestWillBeSent",
        { ...sent(`${origin}/worker`), requestId: "W1", frameId: undefined },
        { state, target: worker, received: 1 }
      )
      const workerHop = state.requests.get(State.requestKey(worker, "W1"))!.hop
      assert.deepStrictEqual(
        [context.requestTiming?.has(workerHop), context.requestSizes?.has(workerHop)],
        [false, false],
        "a queued worker request must not start collecting after disposal"
      )
    }).pipe(Effect.scoped))

  it.effect("bounds active collectors and clears them on frame removal", () =>
    Effect.gen(function*() {
      const { state, target, page } = yield* withPage(session, false, true)
      Object.assign(target, { page })
      const handlers = Network.register(Kit.handlers<State.Event>())
      for (let i = 0; i <= 1000; i++) {
        handlers.apply("Network.requestWillBeSent", { ...sent(`${origin}/landed`), requestId: `size-${i}` }, {
          state,
          target,
          received: 0
        })
      }
      assert.strictEqual(page.context.requestSizes!.size, 1000)
      Tree.endPage(state, page, new Target.PageClosed({ by: "command" }), "test")
      assert.strictEqual(page.context.requestSizes!.size, 0)
    }).pipe(Effect.scoped))
})

for (const boundary of ["cache", "304", "late headers", "failure", "invalid chunk"] as const) {
  it.effect(`keeps unavailable size counts honest at ${boundary}`, () =>
    Effect.gen(function*() {
      const { state, target, page, facts } = yield* withPage(session, false, true)
      Object.assign(target, { page })
      const handlers = Network.register(Kit.handlers<State.Event>())
      const event = { state, target, received: 0 }
      handlers.apply("Network.requestWillBeSent", sent(`${origin}/landed`), event)
      handlers.apply(
        "Network.responseReceived",
        landedAs({
          hasExtraInfo: boundary === "304" || boundary === "late headers",
          fromDiskCache: boundary === "cache"
        }),
        event
      )
      if (boundary === "304") {
        handlers.apply("Network.requestWillBeSentExtraInfo", sentAs({}), event)
        handlers.apply("Network.responseReceivedExtraInfo", received(304, {}), event)
      }
      handlers.apply(
        "Network.dataReceived",
        { requestId: "R1", timestamp: 1, dataLength: 10, encodedDataLength: 0 },
        event
      )
      if (boundary === "invalid chunk") {
        handlers.apply(
          "Network.dataReceived",
          { requestId: "R1", timestamp: 1, dataLength: -1, encodedDataLength: 0 },
          event
        )
      }
      handlers.apply(boundary === "failure" ? "Network.loadingFailed" : "Network.loadingFinished", {
        requestId: "R1",
        timestamp: 2,
        encodedDataLength: 281,
        errorText: "failed"
      }, event)
      if (boundary === "late headers") {
        handlers.apply("Network.requestWillBeSentExtraInfo", sentAs({}), event)
        handlers.apply("Network.responseReceivedExtraInfo", received(304, {}), event)
      }
      yield* state.buffer.flush
      const observed = facts.flatMap((fact) => fact._tag === "HopSizes" ? [fact.sizes] : [])
      assert.strictEqual(observed.length, boundary === "invalid chunk" ? 1 : 0)
      if (boundary === "invalid chunk") assert.deepStrictEqual(observed[0]!.responseBodyDecodedSize, Option.none())
      assert.strictEqual(page.context.requestSizes!.size, 0)
    }).pipe(Effect.scoped))
}

for (const held of [false, true]) {
  for (const collected of [false, true]) {
    it.effect(
      `keeps a failed hop's HTTP/1.1 response header bytes (${held ? "held" : "unheld"}, sizes ${
        collected ? "collected" : "not collected"
      })`,
      () =>
        Effect.gen(function*() {
          const { state, target, page, facts } = yield* withPage(session, false, collected)
          Object.assign(target, { page })
          const handlers = Network.register(Kit.handlers<State.Event>())
          const event = { state, target, received: 0 }
          handlers.apply("Network.requestWillBeSent", sent(`${origin}/landed`), event)
          // Over HTTP/1.x, Chromium's `encodedDataLength` on the response counts its header bytes
          handlers.apply("Network.responseReceived", {
            ...landedAs({ hasExtraInfo: held, fromDiskCache: false }),
            response: { ...landed.response, encodedDataLength: 120 }
          }, event)
          if (held) handlers.apply("Network.requestWillBeSentExtraInfo", sentAs({}), event)
          handlers.apply("Network.dataReceived", {
            requestId: "R1",
            timestamp: 1,
            dataLength: 10,
            encodedDataLength: 0
          }, event)
          handlers.apply("Network.loadingFailed", {
            requestId: "R1",
            timestamp: 2,
            type: "Fetch",
            errorText: "net::ERR_INCOMPLETE_CHUNKED_ENCODING"
          }, event)
          // A held response's ExtraInfo comes after the failure, which waits behind it
          if (held) handlers.apply("Network.responseReceivedExtraInfo", received(200, {}), event)
          yield* state.buffer.flush
          const failed = facts.flatMap((fact) => fact._tag === "RequestFailed" ? [fact] : [])
          assert.strictEqual(failed.length, 1)
          assert.deepStrictEqual(failed[0]!.responseHeadersBytes, Option.some(120))
          assert.deepStrictEqual(failed[0]!.requestHeadersBytes, Option.none())
          const observed = facts.flatMap((fact) => fact._tag === "HopSizes" ? [fact.sizes] : [])
          if (collected) {
            assert.strictEqual(observed.length, 1)
            assert.deepStrictEqual(observed[0]!.responseHeadersSize, Option.some(120))
            assert.deepStrictEqual(observed[0]!.responseTransferSize, Option.none())
            assert.deepStrictEqual(observed[0]!.responseBodySize, Option.none())
            assert.deepStrictEqual(observed[0]!.responseBodyDecodedSize, Option.none())
            assert.deepStrictEqual(observed[0]!.requestHeadersSize, Option.none())
            assert.strictEqual(page.context.requestSizes!.size, 0)
          } else assert.deepStrictEqual(observed, [])
        }).pipe(Effect.scoped)
    )
  }
}

it.effect("leaves a failed revalidation's header size unknown when its session loses the 304", () =>
  Effect.gen(function*() {
    const { state, target, page, facts } = yield* withPage(session, false, true)
    Object.assign(target, { page })
    const handlers = Network.register(Kit.handlers<State.Event>())
    const event = { state, target, received: 0 }
    handlers.apply("Network.requestWillBeSent", sent(landed.response.url), event)
    // A conditional fetch aborted while reading its cached body. Only ExtraInfo identified the 304.
    // Chromium reported the cached 200 as HTTP/1.1, fromDiskCache false, with 175 encoded bytes.
    Targets.lost(state, target.session)
    handlers.apply("Network.responseReceived", {
      ...landed,
      response: { ...landed.response, fromDiskCache: false, encodedDataLength: 175 }
    }, event)
    handlers.apply("Network.loadingFailed", {
      requestId: "R1",
      timestamp: 2,
      type: "Fetch",
      errorText: "net::ERR_ABORTED",
      canceled: true
    }, event)
    yield* state.buffer.flush
    assert.deepStrictEqual({
      failed: facts.flatMap((fact) => fact._tag === "RequestFailed" ? [fact.responseHeadersBytes] : []),
      sizes: facts.flatMap((fact) => fact._tag === "HopSizes" ? [fact.sizes.responseHeadersSize] : [])
    }, { failed: [Option.none()], sizes: [] })
  }).pipe(Effect.scoped))

it.effect("leaves a finished revalidation's sizes unknown when its session loses the 304", () =>
  Effect.gen(function*() {
    const { state, target, page, facts } = yield* withPage(session, false, true)
    Object.assign(target, { page })
    const handlers = Network.register(Kit.handlers<State.Event>())
    const event = { state, target, received: 0 }
    handlers.apply("Network.requestWillBeSent", sent(landed.response.url), event)
    // A conditional fetch whose 304 only ExtraInfo would have identified, lost with its session's events
    Targets.lost(state, target.session)
    handlers.apply("Network.responseReceived", {
      ...landed,
      response: { ...landed.response, fromDiskCache: false, encodedDataLength: 175 }
    }, event)
    handlers.apply(
      "Network.dataReceived",
      { requestId: "R1", timestamp: 1, dataLength: 10, encodedDataLength: 0 },
      event
    )
    handlers.apply("Network.loadingFinished", { requestId: "R1", timestamp: 2, encodedDataLength: 175 }, event)
    yield* state.buffer.flush
    const finished = facts.flatMap((fact) => fact._tag === "RequestFinished" ? [fact] : [])
    assert.strictEqual(finished.length, 1)
    assert.deepStrictEqual({
      requestHeadersBytes: finished[0]!.requestHeadersBytes,
      responseHeadersBytes: finished[0]!.responseHeadersBytes,
      transferBytes: finished[0]!.transferBytes,
      bodyBytes: finished[0]!.bodyBytes
    }, {
      requestHeadersBytes: Option.none(),
      responseHeadersBytes: Option.none(),
      transferBytes: Option.none(),
      bodyBytes: Option.none()
    })
    assert.deepStrictEqual(facts.filter((fact) => fact._tag === "HopSizes"), [])
    assert.strictEqual(page.context.requestSizes!.size, 0)
  }).pipe(Effect.scoped))

for (const outcome of ["success", "failure"] as const) {
  it.effect(`ends size ingestion only after confirmed context disposal (${outcome})`, () =>
    Effect.gen(function*() {
      const mock = {
        ...session,
        ended: Effect.never,
        send: () =>
          outcome === "success"
            ? Effect.succeed({})
            : Effect.fail(new Protocol.ProtocolError({ reason: new Protocol.SessionEnded({ why: "detached" }) }))
      } as unknown as ProtocolClient.Session
      const { state, page, target } = yield* withPage(mock, false, true)
      const context = { ...page.context, isDefault: false, browserContextId: "enabled" }
      const current = { ...page, context }
      Object.assign(target, { page: current })
      state.pages.set(page.id, current)
      state.contexts.set(context.id, context)
      state.targets.set(mock, target)
      context.requestSizes!.set("hop", { owner: page.id, decoded: 65 })
      const accepts = Network.eventScopes(state).get("Network.dataReceived")!
      assert.isTrue(accepts(mock))
      const result = yield* Contexts.removeUserContext(state, context.id).pipe(Effect.exit)
      assert.strictEqual(Exit.isSuccess(result), outcome === "success")
      assert.strictEqual(context.requestSizes!.size, outcome === "success" ? 0 : 1)
      assert.strictEqual(accepts(mock), outcome !== "success")
    }).pipe(Effect.scoped))
}

describe("CDP child main-world acquisition", () => {
  const lookup = Effect.fnUntraced(function*() {
    const browser = yield* makeBrowser
    const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire)
    const { state, target } = yield* withPage(client.root)
    const frame = Tree.addFrame(state, "child", state.frames.get("T1")!, target)
    const document = Tree.commit(
      state,
      frame,
      { loaderId: "initial", url: "about:blank", origin: "null" },
      () => ({ _tag: "InitialBlank" }),
      undefined,
      "test"
    )
    const finding = yield* Evaluation.realm(state, document.id, { _tag: "Main" }).pipe(Effect.forkChild)
    const command = yield* browser.next
    assert.strictEqual(command.method, "DOM.getFrameOwner")
    return { browser, finding, command }
  })

  it.effect("can interrupt the lookup while the browser is finding the frame owner", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const { browser, finding } = yield* lookup()
        const interrupting = yield* Fiber.interrupt(finding).pipe(Effect.forkChild)
        yield* drain
        const interrupted = interrupting.pollUnsafe()
        yield* browser.lose("test cleanup")
        yield* Fiber.join(interrupting)
        assert.isDefined(interrupted, "canceling a read must finish while the command is pending")
      })
    ).pipe(Effect.scoped))

  it.effect("reports a rejected frame owner command for a live document", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const { browser, command, finding } = yield* lookup()
        yield* browser.receive({ id: command.id, error: { code: -32601, message: "Method not found" } })
        yield* browser.delivered
        yield* drain
        const result = finding.pollUnsafe()
        assert.isDefined(result, "a command failure must settle the lookup on a live document")
        const error = yield* Fiber.join(finding).pipe(Effect.flip)
        assert.strictEqual(error.reason._tag, "Unsupported")
      })
    ).pipe(Effect.scoped))
})

it.effect("rejects an isolated realm created in a replacement document while acquisition is pending", () =>
  Effect.gen(function*() {
    let create: Effect.Effect<unknown> = Effect.void
    const native = {
      ...session,
      drainObserved: Effect.void,
      send: (command: { readonly method: string }) => {
        assert.strictEqual(command.method, "Page.createIsolatedWorld")
        return create
      }
    } as unknown as ProtocolClient.Session
    const { state, target } = yield* withPage(native)
    const frame = state.frames.get("T1")!
    const document = Tree.commit(
      state,
      frame,
      {
        loaderId: "initial",
        url: "about:blank",
        origin: "://"
      },
      () => ({ _tag: "InitialBlank" }),
      undefined,
      "test"
    )
    create = Effect.sync(() => {
      Tree.commit(
        state,
        frame,
        {
          loaderId: "replacement",
          url: "https://example.test/",
          origin: "https://example.test"
        },
        () => ({ _tag: "Adopted" }),
        undefined,
        "test"
      )
      Evaluation.contextCreated({
        context: {
          id: 7 as CdpRuntime.ExecutionContextId,
          uniqueId: "replacement-utility",
          origin: "https://example.test",
          name: "utility",
          auxData: { frameId: "T1", isDefault: false, type: "isolated" }
        }
      }, target.event)
      return { executionContextId: 7 }
    })
    const result = yield* Evaluation.realm(state, document.id, { _tag: "Isolated", name: "utility" }).pipe(Effect.exit)
    assert(
      Exit.isFailure(result),
      "realm acquisition must refuse the ended document instead of returning its replacement's realm"
    )
    if (Exit.isFailure(result)) {
      const error = yield* Effect.failCause(result.cause).pipe(Effect.flip)
      assert.strictEqual(error.reason._tag, "Gone")
      if (error.reason._tag === "Gone") {
        assert.deepStrictEqual(error.reason.target, { _tag: "Document", id: document.id })
      }
    }
  }).pipe(Effect.scoped))

it.effect("falls back for malformed network and paused request URLs", () =>
  Effect.gen(function*() {
    const { state, target, facts } = yield* withPage()
    const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
    handlers.apply("Network.requestWillBeSent", sent("not a URL"), { state, target, received: 0 })
    // An unattributed worker pause is surfaced without a page route registration.
    handlers.apply("Fetch.requestPaused", {
      requestId: "malformed",
      resourceType: "Fetch",
      request: sent("also not a URL").request
    }, { state, target: { ...target, page: undefined, kind: "worker" }, received: 0 })
    yield* state.buffer.flush
    const request = facts.find((fact) => fact._tag === "RequestSent")
    assert.isDefined(request)
    if (request?._tag === "RequestSent") assert.strictEqual(request.request.url, "about:blank")
    const obligation = facts.find((fact) => fact._tag === "ObligationOpened")
    assert.isDefined(obligation)
    if (obligation?._tag === "ObligationOpened" && obligation.subject._tag === "PausedRequest") {
      assert.strictEqual(obligation.subject.request.url, "about:blank")
    } else assert.fail("expected a paused request")
  }))

describe("CDP popup opener reservations", () => {
  const setup = Effect.fnUntraced(function*() {
    const handlers = Targets.register(Kit.handlers<State.Event>())
    const sessions = new Map<string, ProtocolClient.Session>()
    const localControl: ProtocolClient.FoldControl = {
      ...control,
      settled: () => Effect.void,
      session: (key) => sessions.get(key),
      received: (key) => sessions.get(key)
    }
    const facts: Array<Adapter.Fact> = []
    const buffer = yield* Kit.makeFactBuffer((fact) => Effect.sync(() => void facts.push(fact)))
    buffer.connect(localControl)
    const state = State.make({
      handlers,
      cleanupScope: yield* Effect.scope,
      connect: { sink: () => Effect.void, ownership: "attached" },
      ids: Kit.makeIds(),
      buffer,
      control: localControl,
      root: () => session,
      release: Responses.release
    })
    state.contexts.set(state.defaultContext, new State.ContextEntry(state.defaultContext, undefined, true))
    const attach = (id: string, openerId?: string) => {
      const child = { ...session, key: id } as ProtocolClient.Session
      sessions.set(id, child)
      handlers.apply("Target.attachedToTarget", {
        sessionId: id,
        waitingForDebugger: false,
        targetInfo: { targetId: id, type: "page", title: "", url: "about:blank", attached: true, openerId }
      }, { state, target: undefined, received: 0 })
      return state.targetsById.get(id)!.page!
    }
    return { state, handlers, attach, facts }
  })

  it.effect("keeps the shared reservation until the opener attaches after one popup closes", () =>
    Effect.scoped(Effect.gen(function*() {
      const { state, attach, facts } = yield* setup()
      const first = attach("P1", "O")
      const second = attach("P2", "O")
      const reserved = state.reservedIds.get("O")!
      assert.deepStrictEqual(reserved.popups, new Set([first.id, second.id]))
      Targets.ended(state, first.target.session, new Protocol.SessionEnded({ why: "targetDestroyed" }))
      assert.deepStrictEqual(reserved.popups, new Set([second.id]))
      const opener = attach("O")
      assert.strictEqual(opener.id, reserved.id)
      assert.strictEqual(state.reservedIds.size, 0)
      yield* state.buffer.flush
      const added = facts.find((fact) => fact._tag === "PageAdded" && fact.page === second.id)
      assert(added?._tag === "PageAdded" && added.origin._tag !== "Created")
      assert.deepStrictEqual(added.origin.opener, Option.some(opener.id))
    })))

  for (const end of ["detach", "crash"] as const) {
    it.effect(`releases the shared reservation when the last popup ends by ${end}`, () =>
      Effect.scoped(Effect.gen(function*() {
        const { state, handlers, attach } = yield* setup()
        const first = attach("P1", "O")
        const second = attach("P2", "O")
        const finish = (page: State.PageEntry) => {
          if (end === "detach") {
            Targets.ended(state, page.target.session, new Protocol.SessionEnded({ why: "targetDestroyed" }))
          } else {
            handlers.apply("Target.targetCrashed", { targetId: page.targetId, status: "crashed", errorCode: 1 }, {
              state,
              target: undefined,
              received: 0
            })
          }
        }
        finish(first)
        assert.isFalse(state.pages.has(first.id))
        assert.deepStrictEqual(state.reservedIds.get("O")!.popups, new Set([second.id]))
        finish(second)
        assert.strictEqual(state.reservedIds.size, 0)
      })))
  }
})

describe("CDP carried header lifetime", () => {
  it.effect("releases carried chains when their page ends without a loading event", () =>
    Effect.gen(function*() {
      const { state, page, target } = yield* withPage()
      state.carried.set("in-flight", { target, change: { set: { "x-chain": "1" }, removed: [] } })
      Tree.endPage(state, page, new Target.PageClosed({ by: "command" }), "cdp:Target.detachedFromTarget")
      yield* state.buffer.flush
      assert.strictEqual(state.carried.size, 0)
    }))
})

describe("CDP document handover authentication lifetime", () => {
  it.effect("releases the parent's proxy record when the handed-over request finishes", () =>
    Effect.gen(function*() {
      const { state, page, target } = yield* withPage()
      const frame = Tree.newFrame({
        frameId: "F1",
        id: state.ids.navigable(),
        page,
        parent: state.frames.get("T1")!,
        owner: target
      })
      state.frames.set("F1", frame)
      state.navigables.set(frame.id, frame)
      const handlers = Network.register(Kit.handlers<State.Event>())
      handlers.apply("Network.requestWillBeSent", {
        ...sent("http://localhost/child"),
        type: "Document",
        frameId: "F1"
      }, { state, target, received: 0 })
      target.proxyAuth = new Map([["fetch-id", { networkId: "R1", attempted: true }]])
      const child: State.TargetEntry = {
        ...target,
        kind: "iframe",
        targetId: "F1",
        frame,
        page,
        session: { ...session, key: "child" } as ProtocolClient.Session,
        proxyAuth: undefined
      }
      frame.owner = child
      Network.handOver(state, frame)
      handlers.apply("Network.loadingFinished", { requestId: "R1", timestamp: 1, encodedDataLength: 10 }, {
        state,
        target: child,
        received: 0
      })
      assert.strictEqual(target.proxyAuth.size, 0)
    }))
})

describe("CDP document stream commit waits", () => {
  const setup = Effect.fnUntraced(function*(child: boolean, crossSite = false) {
    const commands: Array<string> = []
    const wire = {
      ...session,
      send: (command: { method: string }) => {
        commands.push(command.method)
        return Effect.succeed(
          command.method === "Network.getResponseBody"
            ? { body: "body", base64Encoded: false }
            : { bufferedData: btoa("body") }
        )
      }
    } as unknown as ProtocolClient.Session
    const { state, page, target } = yield* withPage(wire)
    const frame = child
      ? Tree.newFrame({
        frameId: "F1",
        id: state.ids.navigable(),
        page,
        parent: state.frames.get("T1")!,
        owner: target
      })
      : state.frames.get("T1")!
    state.frames.set(frame.frameId, frame)
    state.navigables.set(frame.id, frame)
    const handlers = Network.register(Kit.handlers<State.Event>())
    handlers.apply("Network.requestWillBeSent", {
      ...sent(`${crossSite ? "http://localhost:8000" : origin}/document`),
      type: "Document",
      loaderId: "R1",
      frameId: frame.frameId
    }, { state, target, received: 0 })
    const entry = [...state.requests.values()][0]!
    const reading = yield* Network.responseBodyChunks(state, entry.hop).pipe(Stream.runHead, Effect.forkChild)
    yield* TestClock.adjust("0 millis")
    return { state, page, target, frame, handlers, reading, commands }
  })

  it.effect("does not wait for a commit for a page document", () =>
    Effect.gen(function*() {
      const { state, commands, reading } = yield* setup(false)
      assert.deepStrictEqual(commands, ["Network.streamResourceContent"])
      assert.strictEqual(state.commits.size, 0)
      assert.isDefined(reading.pollUnsafe())
    }))

  // Whether a subframe's document request moves to another session is known only once it commits
  it.effect("waits for the commit of a same-process iframe document", () =>
    Effect.gen(function*() {
      const { state, commands, reading } = yield* setup(true)
      assert.deepStrictEqual(commands, [])
      assert.strictEqual(state.commits.size, 1)
      assert.isUndefined(reading.pollUnsafe())
    }))

  for (const terminal of ["aborted", "failure", "finished"] as const) {
    it.effect(`ends a document commit wait on ${terminal}`, () =>
      Effect.gen(function*() {
        const { state, target, handlers, reading } = yield* setup(true, true)
        assert.strictEqual(state.commits.size, 1)
        if (terminal === "finished") {
          handlers.apply("Network.loadingFinished", { requestId: "R1", timestamp: 1, encodedDataLength: 4 }, {
            state,
            target,
            received: 0
          })
        } else {
          handlers.apply("Network.loadingFailed", {
            requestId: "R1",
            timestamp: 1,
            type: "Document",
            canceled: terminal !== "failure",
            errorText: terminal === "failure" ? "net::ERR_CONNECTION_RESET" : "net::ERR_ABORTED"
          }, { state, target, received: 0 })
        }
        yield* TestClock.adjust("0 millis")
        assert.isDefined(reading.pollUnsafe())
        assert.strictEqual(state.commits.size, 0)
      }))
  }

  it.effect("ends a stream when removal aborts on the parent before the iframe target detaches", () =>
    Effect.gen(function*() {
      const { state, page, target, frame, handlers, reading } = yield* setup(true, true)
      const child: State.TargetEntry = {
        ...target,
        kind: "iframe",
        targetId: frame.frameId,
        frame,
        page,
        session: { ...session, key: "iframe" } as ProtocolClient.Session
      }
      state.targets.set(child.session, child)
      frame.owner = child
      Network.handOver(state, frame)
      // Chromium reports the aborted load on the parent before detaching the just-attached iframe target.
      handlers.apply("Network.loadingFailed", {
        requestId: "R1",
        timestamp: 1,
        type: "Document",
        errorText: "net::ERR_ABORTED",
        canceled: true
      }, { state, target, received: 0 })
      Targets.ended(state, child.session, new Protocol.SessionEnded({ why: "targetDestroyed" }))
      Tree.removeFrame(state, frame, new Target.FrameDetached({}), "cdp:Page.frameDetached")
      yield* TestClock.adjust("0 millis")
      assert.isDefined(reading.pollUnsafe(), "removing the frame must end the body stream")
      assert.strictEqual(state.commits.size, 0)
    }))

  it.effect("releases a canceled reader's commit wait when the request later fails", () =>
    Effect.gen(function*() {
      const { state, target, handlers, reading } = yield* setup(true, true)
      assert.strictEqual(state.commits.size, 1)
      yield* Fiber.interrupt(reading)
      handlers.apply("Network.loadingFailed", {
        requestId: "R1",
        timestamp: 1,
        type: "Document",
        errorText: "net::ERR_ABORTED",
        canceled: true
      }, { state, target, received: 0 })
      assert.strictEqual(state.commits.size, 0)
    }))
})

describe("CDP response body chunks", () => {
  for (const durable of [false, true]) {
    it.effect(`orders chunks racing the command reply and releases the listener (durable: ${durable})`, () =>
      Effect.gen(function*() {
        const called = yield* Deferred.make<void>()
        const reply = yield* Deferred.make<{ bufferedData: string }>()
        const wire = {
          ...session,
          send: (command: { method: string }) =>
            command.method === "Network.getResponseBody"
              ? Effect.succeed({ body: "firstlast", base64Encoded: false })
              : Deferred.succeed(called, undefined).pipe(Effect.andThen(Deferred.await(reply)))
        } as unknown as ProtocolClient.Session
        const { state, target, page } = yield* withPage(wire)
        state.bodyStreams.add(page)
        const handlers = Network.register(Kit.handlers<State.Event>())
        const event = { state, target, received: 0 }
        handlers.apply("Network.requestWillBeSent", sent(`${origin}/landed`), event)
        const entry = [...state.requests.values()][0]!
        handlers.apply("Network.dataReceived", { requestId: "R1", dataLength: 5, encodedDataLength: 5 }, event)
        const reading = yield* Network.responseBodyChunks(state, entry.hop).pipe(Stream.runCollect, Effect.forkChild)
        yield* Deferred.await(called)
        handlers.apply("Network.dataReceived", {
          requestId: "R1",
          dataLength: 4,
          encodedDataLength: 4,
          data: btoa("last")
        }, event)
        yield* Deferred.succeed(reply, { bufferedData: durable ? "" : btoa("first") })
        yield* Deferred.succeed(entry.finished, undefined)
        const bytes = yield* Fiber.join(reading)
        assert.strictEqual(bytes.map((chunk) => new TextDecoder().decode(chunk)).join(""), "firstlast")
        assert.strictEqual(entry.chunks, undefined)
        assert.strictEqual(state.streaming.size, 0)
      }))
  }

  it.effect("removes its listener when the consumer takes only the first chunk", () =>
    Effect.gen(function*() {
      const wire = {
        ...session,
        send: () => Effect.succeed({ bufferedData: btoa("first") })
      } as unknown as ProtocolClient.Session
      const { state, target, page } = yield* withPage(wire)
      state.bodyStreams.add(page)
      const handlers = Network.register(Kit.handlers<State.Event>())
      handlers.apply("Network.requestWillBeSent", sent(`${origin}/landed`), { state, target, received: 0 })
      const entry = [...state.requests.values()][0]!
      yield* Network.responseBodyChunks(state, entry.hop).pipe(Stream.runHead)
      assert.strictEqual(entry.chunks, undefined)
      assert.strictEqual(state.streaming.size, 0)
    }))
})

describe("CDP shared worker script patterns", () => {
  it.effect("releases the page's auth pause record when a shared worker finishes loading its script", () =>
    Effect.gen(function*() {
      const continued = yield* Deferred.make<void>()
      const wire = {
        ...session,
        send: (command: { method: string }) =>
          command.method === "Fetch.continueRequest"
            ? Deferred.succeed(continued, undefined).pipe(Effect.as({}))
            : Effect.succeed({})
      } as unknown as ProtocolClient.Session
      const { state, page, target } = yield* withPage(wire)
      Object.assign(target, { page })
      state.targets.set(wire, target)
      state.registry.add({ _tag: "Page", page: page.id }, {
        _tag: "Intercept",
        patterns: [`${origin}/routed`],
        phases: ["request", "auth"]
      }, state.ids.registration())
      yield* Declare.carryIntercepts(state, target)
      const worker: State.TargetEntry = {
        ...target,
        page: undefined,
        kind: "shared_worker",
        targetId: "W1",
        session: { ...session, key: "worker" as Protocol.SessionKey },
        interceptsWritten: yield* Deferred.make<void>()
      }
      state.targetsById.set(worker.targetId, worker)
      state.targets.set(worker.session, worker)
      state.workerContexts.set(worker, page.context)
      const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
      const url = `${origin}/worker.js`
      const start = sent(url)
      const pageEvent = { state, target, received: 0 }
      handlers.apply("Network.requestWillBeSent", {
        ...start,
        requestId: worker.targetId,
        loaderId: "",
        documentURL: url,
        type: "Script"
      }, pageEvent)
      handlers.apply("Fetch.requestPaused", {
        requestId: "F1",
        networkId: worker.targetId,
        frameId: "T1",
        resourceType: "Other",
        request: start.request
      }, pageEvent)
      yield* Deferred.succeed(worker.interceptsWritten!, undefined)
      yield* state.buffer.flush
      yield* Deferred.await(continued)

      // Chromium reports the script's response and completion on the shared worker's session, under the same Network id.
      const workerEvent = { state, target: worker, received: 0 }
      handlers.apply("Network.responseReceived", {
        ...landed,
        requestId: worker.targetId,
        loaderId: "",
        type: "Script",
        frameId: undefined,
        response: { ...landed.response, url }
      }, workerEvent)
      handlers.apply("Network.loadingFinished", {
        requestId: worker.targetId,
        timestamp: 2,
        encodedDataLength: 20
      }, workerEvent)
      assert.isFalse(target.unroutedAuthPauses?.has("F1") ?? false)
    }).pipe(Effect.scoped))

  it.effect("releases the page's auth pause record when a shared worker script fails or the worker ends", () =>
    Effect.gen(function*() {
      const continued = new Map<string, Deferred.Deferred<void>>([
        ["F1", yield* Deferred.make<void>()],
        ["F2", yield* Deferred.make<void>()]
      ])
      const wire = {
        ...session,
        send: (command: { method: string; params?: { requestId?: string } }) => {
          const hit = command.method === "Fetch.continueRequest" && command.params?.requestId !== undefined
            ? continued.get(command.params.requestId)
            : undefined
          return hit !== undefined ? Deferred.succeed(hit, undefined).pipe(Effect.as({})) : Effect.succeed({})
        }
      } as unknown as ProtocolClient.Session
      const { state, page, target } = yield* withPage(wire)
      Object.assign(target, { page })
      state.targets.set(wire, target)
      state.registry.add({ _tag: "Page", page: page.id }, {
        _tag: "Intercept",
        patterns: [`${origin}/routed`],
        phases: ["request", "auth"]
      }, state.ids.registration())
      yield* Declare.carryIntercepts(state, target)
      const makeWorker = Effect.fnUntraced(function*(id: string) {
        const worker: State.TargetEntry = {
          ...target,
          page: undefined,
          kind: "shared_worker",
          targetId: id,
          session: { ...session, key: `worker-${id}` as Protocol.SessionKey },
          intercepts: "",
          interceptWrites: undefined,
          unroutedAuthPauses: undefined,
          ended: false,
          interceptsWritten: yield* Deferred.make<void>()
        }
        state.targetsById.set(worker.targetId, worker)
        state.targets.set(worker.session, worker)
        state.workerContexts.set(worker, page.context)
        return worker
      })
      const failingWorker = yield* makeWorker("W1")
      const endingWorker = yield* makeWorker("W2")
      const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
      const pageEvent = { state, target, received: 0 }
      for (
        const [fetchId, worker, path] of [
          ["F1", failingWorker, "/worker-fail.js"],
          ["F2", endingWorker, "/worker-end.js"]
        ] as const
      ) {
        const url = `${origin}${path}`
        const start = sent(url)
        handlers.apply("Network.requestWillBeSent", {
          ...start,
          requestId: worker.targetId,
          loaderId: "",
          documentURL: url,
          type: "Script"
        }, pageEvent)
        handlers.apply("Fetch.requestPaused", {
          requestId: fetchId,
          networkId: worker.targetId,
          frameId: "T1",
          resourceType: "Other",
          request: start.request
        }, pageEvent)
        yield* Deferred.succeed(worker.interceptsWritten!, undefined)
      }
      yield* state.buffer.flush
      yield* Deferred.await(continued.get("F1")!)
      yield* Deferred.await(continued.get("F2")!)
      assert.isTrue(target.unroutedAuthPauses?.has("F1"))
      assert.isTrue(target.unroutedAuthPauses?.has("F2"))

      handlers.apply("Network.loadingFailed", {
        requestId: failingWorker.targetId,
        timestamp: 2,
        type: "Script",
        errorText: "net::ERR_FAILED"
      }, { state, target: failingWorker, received: 0 })
      assert.isFalse(target.unroutedAuthPauses?.has("F1") ?? false)
      assert.isTrue(target.unroutedAuthPauses?.has("F2"))

      Targets.ended(state, endingWorker.session, new Protocol.SessionEnded({ why: "targetDestroyed" }))
      assert.isFalse(target.unroutedAuthPauses?.has("F2") ?? false)
    }).pipe(Effect.scoped))

  it.effect("does not record a stale auth pause entry when a shared worker ends while waiting for interceptsWritten", () =>
    Effect.gen(function*() {
      const continued = new Map<string, Deferred.Deferred<void>>([
        ["F1", yield* Deferred.make<void>()],
        ["F2", yield* Deferred.make<void>()]
      ])
      const wire = {
        ...session,
        send: (command: { method: string; params?: { requestId?: string } }) => {
          const hit = command.method === "Fetch.continueRequest" && command.params?.requestId !== undefined
            ? continued.get(command.params.requestId)
            : undefined
          return hit !== undefined ? Deferred.succeed(hit, undefined).pipe(Effect.as({})) : Effect.succeed({})
        }
      } as unknown as ProtocolClient.Session
      const { state, page, target } = yield* withPage(wire)
      Object.assign(target, { page })
      state.targets.set(wire, target)
      state.registry.add({ _tag: "Page", page: page.id }, {
        _tag: "Intercept",
        patterns: [`${origin}/routed`],
        phases: ["request", "auth"]
      }, state.ids.registration())
      yield* Declare.carryIntercepts(state, target)
      const makeWorker = Effect.fnUntraced(function*(id: string) {
        const worker: State.TargetEntry = {
          ...target,
          page: undefined,
          kind: "shared_worker",
          targetId: id,
          session: { ...session, key: `worker-${id}` as Protocol.SessionKey },
          intercepts: "",
          interceptWrites: undefined,
          unroutedAuthPauses: undefined,
          ended: false,
          interceptsWritten: yield* Deferred.make<void>()
        }
        state.targetsById.set(worker.targetId, worker)
        state.targets.set(worker.session, worker)
        state.workerContexts.set(worker, page.context)
        return worker
      })
      const workerOnly = yield* makeWorker("W1")
      const workerCatchAll = yield* makeWorker("W2")
      const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
      const pageEvent = { state, target, received: 0 }

      // 1. Paused via `onlyForWorkerScripts`, worker ends before `interceptsWritten` resolves.
      handlers.apply("Fetch.requestPaused", {
        requestId: "F1",
        networkId: workerOnly.targetId,
        frameId: "T1",
        resourceType: "Other",
        request: sent(`${origin}/worker-only.js`).request
      }, pageEvent)
      Targets.ended(state, workerOnly.session, new Protocol.SessionEnded({ why: "targetDestroyed" }))
      yield* state.buffer.flush
      yield* Deferred.await(continued.get("F1")!)
      assert.isFalse(target.unroutedAuthPauses?.has("F1") ?? false)

      // 2. Paused under a catch-all pattern (`fromCatchAll`), worker ends before `interceptsWritten` resolves.
      target.holdsWorkerScripts = false
      target.catchesAllRequests = true
      handlers.apply("Fetch.requestPaused", {
        requestId: "F2",
        networkId: workerCatchAll.targetId,
        frameId: "T1",
        resourceType: "Other",
        request: sent(`${origin}/worker-catchall.js`).request
      }, pageEvent)
      Targets.ended(state, workerCatchAll.session, new Protocol.SessionEnded({ why: "targetDestroyed" }))
      yield* state.buffer.flush
      yield* Deferred.await(continued.get("F2")!)
      assert.isFalse(target.unroutedAuthPauses?.has("F2") ?? false)
    }).pipe(Effect.scoped))

  it.effect("releases an out-of-process iframe's auth pause record when a shared worker receives its script response", () =>
    Effect.gen(function*() {
      const continued = yield* Deferred.make<void>()
      const iframeWire = {
        ...session,
        key: "iframe" as Protocol.SessionKey,
        send: (command: { method: string }) =>
          command.method === "Fetch.continueRequest"
            ? Deferred.succeed(continued, undefined).pipe(Effect.as({}))
            : Effect.succeed({})
      } as unknown as ProtocolClient.Session
      const { state, page, target } = yield* withPage()
      Object.assign(target, { page })
      state.targets.set(target.session, target)
      const iframe: State.TargetEntry = {
        ...target,
        page,
        kind: "iframe",
        targetId: "IF1",
        session: iframeWire,
        intercepts: "",
        interceptWrites: undefined,
        unroutedAuthPauses: undefined,
        ended: false
      }
      state.targets.set(iframeWire, iframe)
      state.registry.add({ _tag: "Page", page: page.id }, {
        _tag: "Intercept",
        patterns: [`${origin}/routed`],
        phases: ["request", "auth"]
      }, state.ids.registration())
      yield* Declare.carryIntercepts(state, iframe)
      const worker: State.TargetEntry = {
        ...target,
        page: undefined,
        kind: "shared_worker",
        targetId: "W1",
        session: { ...session, key: "worker" as Protocol.SessionKey },
        intercepts: "",
        interceptWrites: undefined,
        unroutedAuthPauses: undefined,
        ended: false,
        interceptsWritten: yield* Deferred.make<void>()
      }
      state.targetsById.set(worker.targetId, worker)
      state.targets.set(worker.session, worker)
      state.workerContexts.set(worker, page.context)
      const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
      const url = `${origin}/iframe-worker.js`
      const start = sent(url)
      const iframeEvent = { state, target: iframe, received: 0 }
      handlers.apply("Network.requestWillBeSent", {
        ...start,
        requestId: worker.targetId,
        loaderId: "",
        documentURL: url,
        type: "Script"
      }, iframeEvent)
      handlers.apply("Fetch.requestPaused", {
        requestId: "F1",
        networkId: worker.targetId,
        frameId: "IF1",
        resourceType: "Other",
        request: start.request
      }, iframeEvent)
      yield* Deferred.succeed(worker.interceptsWritten!, undefined)
      yield* state.buffer.flush
      yield* Deferred.await(continued)
      assert.isTrue(iframe.unroutedAuthPauses?.has("F1"))

      handlers.apply("Network.responseReceived", {
        ...landed,
        requestId: worker.targetId,
        loaderId: "",
        type: "Script",
        frameId: undefined,
        response: { ...landed.response, url }
      }, { state, target: worker, received: 0 })
      assert.isFalse(iframe.unroutedAuthPauses?.has("F1") ?? false)
    }).pipe(Effect.scoped))

  it.effect("releases the page's credential hold on shared-worker response and clears the attempt on finish, failure, or worker end", () =>
    Effect.gen(function*() {
      const run = Effect.fnUntraced(function*(endBy: "finish" | "failed" | "ended" | "endedBeforeAnswer") {
        const calls: Array<{ method: string; params: unknown }> = []
        const mock = {
          ...session,
          start: () => Effect.succeed(Effect.succeed({})),
          send: (command: { method: string; params: unknown }) =>
            Effect.sync(() => {
              calls.push({ method: command.method, params: command.params })
              return {}
            })
        } as unknown as ProtocolClient.Session
        const { state, page, target } = yield* withPage(mock)
        Object.assign(target, { page })
        state.targets.set(mock, target)
        const url = `${origin}/worker.js`
        yield* Declare.declare(state, { _tag: "Page", page: page.id }, {
          _tag: "Intercept",
          patterns: [url],
          phases: ["auth"]
        })
        const worker: State.TargetEntry = {
          ...target,
          page: undefined,
          kind: "shared_worker",
          targetId: "W1",
          session: { ...session, key: "worker" as Protocol.SessionKey },
          intercepts: "",
          interceptWrites: undefined,
          unroutedAuthPauses: undefined,
          ended: false,
          interceptsWritten: yield* Deferred.make<void>()
        }
        state.targetsById.set(worker.targetId, worker)
        state.targets.set(worker.session, worker)
        state.workerContexts.set(worker, page.context)
        calls.length = 0

        const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
        const start = sent(url)
        const pageEvent = { state, target, received: 0 }
        handlers.apply("Network.requestWillBeSent", {
          ...start,
          requestId: worker.targetId,
          loaderId: "",
          documentURL: url,
          type: "Script"
        }, pageEvent)
        handlers.apply("Fetch.requestPaused", {
          requestId: "F1",
          networkId: worker.targetId,
          frameId: "T1",
          resourceType: "Other",
          request: start.request
        }, pageEvent)
        yield* Deferred.succeed(worker.interceptsWritten!, undefined)
        yield* state.buffer.flush
        handlers.apply("Fetch.authRequired", {
          requestId: "F1",
          frameId: "T1",
          resourceType: "Other",
          request: start.request,
          authChallenge: { source: "Server", origin, scheme: "basic", realm: "worker" }
        }, pageEvent)
        const obligation = [...state.obligations.values()][0]!
        const answer = Obligations.resolve(state, obligation.id, {
          _tag: "ProvideCredentials",
          username: "user",
          password: "secret",
          once: true
        })
        const scope = State.credentialsScope(target)
        if (endBy === "endedBeforeAnswer") {
          Targets.ended(state, worker.session, new Protocol.SessionEnded({ why: "targetDestroyed" }))
          // A late answer may be refused. Its ended request must leave no hold on the live page.
          yield* Effect.ignore(answer)
          yield* state.buffer.flush
          assert.isFalse(state.credentialsAttempted.get(scope)?.has(worker.targetId) ?? false)
          assert.isFalse(target.catchesAllRequests ?? false)
          return
        }
        yield* answer
        assert.strictEqual(state.credentialsAttempted.get(scope)?.get(worker.targetId), target)
        assert.deepStrictEqual(
          calls.filter((command) => command.method === "Fetch.enable"),
          [{
            method: "Fetch.enable",
            params: {
              patterns: [
                { urlPattern: url, requestStage: "Request" },
                { urlPattern: "*", requestStage: "Request" }
              ],
              handleAuthRequests: true
            }
          }]
        )
        calls.length = 0

        if (endBy === "finish") {
          const workerEvent = { state, target: worker, received: 0 }
          handlers.apply("Network.responseReceived", {
            ...landed,
            requestId: worker.targetId,
            loaderId: "",
            type: "Script",
            frameId: undefined,
            response: { ...landed.response, url }
          }, workerEvent)
          yield* state.buffer.flush
          assert.isTrue(state.credentialsAttempted.get(scope)?.has(worker.targetId))
          assert.isUndefined(state.credentialsAttempted.get(scope)?.get(worker.targetId))
          assert.deepStrictEqual(
            calls.filter((command) => command.method === "Fetch.enable" || command.method === "Fetch.disable"),
            [{
              method: "Fetch.enable",
              params: {
                patterns: [{ urlPattern: url, requestStage: "Request" }],
                handleAuthRequests: true
              }
            }]
          )
          handlers.apply("Network.loadingFinished", {
            requestId: worker.targetId,
            timestamp: 2,
            encodedDataLength: 20
          }, workerEvent)
          assert.isFalse(state.credentialsAttempted.get(scope)?.has(worker.targetId) ?? false)
        } else if (endBy === "failed") {
          handlers.apply("Network.loadingFailed", {
            requestId: worker.targetId,
            timestamp: 2,
            type: "Script",
            errorText: "net::ERR_FAILED"
          }, { state, target: worker, received: 0 })
          yield* state.buffer.flush
          assert.isFalse(state.credentialsAttempted.get(scope)?.has(worker.targetId) ?? false)
          assert.deepStrictEqual(
            calls.filter((command) => command.method === "Fetch.enable" || command.method === "Fetch.disable"),
            [{
              method: "Fetch.enable",
              params: {
                patterns: [{ urlPattern: url, requestStage: "Request" }],
                handleAuthRequests: true
              }
            }]
          )
        } else {
          Targets.ended(state, worker.session, new Protocol.SessionEnded({ why: "targetDestroyed" }))
          yield* state.buffer.flush
          assert.isFalse(state.credentialsAttempted.get(scope)?.has(worker.targetId) ?? false)
          assert.deepStrictEqual(
            calls.filter((command) => command.method === "Fetch.enable" || command.method === "Fetch.disable"),
            [{
              method: "Fetch.enable",
              params: {
                patterns: [{ urlPattern: url, requestStage: "Request" }],
                handleAuthRequests: true
              }
            }]
          )
        }
      })

      yield* run("finish")
      yield* run("failed")
      yield* run("ended")
      yield* run("endedBeforeAnswer")
    }).pipe(Effect.scoped))

  it.effect("skips Fetch.continueWithAuth and narrows interception when a shared worker ends during ProvideCredentials Fetch.enable", () =>
    Effect.gen(function*() {
      const calls: Array<{ method: string; params: unknown }> = []
      const widenStarted = yield* Deferred.make<void>()
      const widenReply = yield* Deferred.make<void>()
      const narrowed = yield* Deferred.make<void>()
      let armed = false
      let enables = 0
      const mock = {
        ...session,
        start: () => Effect.succeed(Effect.succeed({})),
        send: (command: { method: string; params: unknown }) =>
          Effect.suspend(() => {
            calls.push({ method: command.method, params: command.params })
            if (armed && command.method === "Fetch.enable") {
              enables++
              if (enables === 1) {
                return Deferred.succeed(widenStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(widenReply)),
                  Effect.as({})
                )
              }
              return Deferred.succeed(narrowed, undefined).pipe(Effect.as({}))
            }
            return Effect.succeed({})
          })
      } as unknown as ProtocolClient.Session
      const { state, page, target, facts } = yield* withPage(mock)
      Object.assign(target, { page })
      state.targets.set(mock, target)
      const url = `${origin}/worker.js`
      yield* Declare.declare(state, { _tag: "Page", page: page.id }, {
        _tag: "Intercept",
        patterns: [url],
        phases: ["auth"]
      })
      const worker: State.TargetEntry = {
        ...target,
        page: undefined,
        kind: "shared_worker",
        targetId: "W1",
        session: { ...session, key: "worker" as Protocol.SessionKey },
        intercepts: "",
        interceptWrites: undefined,
        unroutedAuthPauses: undefined,
        ended: false,
        interceptsWritten: yield* Deferred.make<void>()
      }
      state.targetsById.set(worker.targetId, worker)
      state.targets.set(worker.session, worker)
      state.workerContexts.set(worker, page.context)

      const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
      const start = sent(url)
      const pageEvent = { state, target, received: 0 }
      handlers.apply("Network.requestWillBeSent", {
        ...start,
        requestId: worker.targetId,
        loaderId: "",
        documentURL: url,
        type: "Script"
      }, pageEvent)
      handlers.apply("Fetch.requestPaused", {
        requestId: "F1",
        networkId: worker.targetId,
        frameId: "T1",
        resourceType: "Other",
        request: start.request
      }, pageEvent)
      yield* Deferred.succeed(worker.interceptsWritten!, undefined)
      yield* state.buffer.flush
      handlers.apply("Fetch.authRequired", {
        requestId: "F1",
        frameId: "T1",
        resourceType: "Other",
        request: start.request,
        authChallenge: { source: "Server", origin, scheme: "basic", realm: "worker" }
      }, pageEvent)
      yield* state.buffer.flush
      const obligation = [...state.obligations.values()][0]!
      calls.length = 0
      armed = true

      const resolving = yield* Obligations.resolve(state, obligation.id, {
        _tag: "ProvideCredentials",
        username: "user",
        password: "secret",
        once: true
      }).pipe(Effect.flip, Effect.forkChild)
      yield* Deferred.await(widenStarted)
      Targets.ended(state, worker.session, new Protocol.SessionEnded({ why: "targetDestroyed" }))
      yield* Deferred.succeed(widenReply, undefined)
      const failure = yield* Fiber.join(resolving)
      yield* state.buffer.flush
      yield* Deferred.await(narrowed)

      assert.strictEqual(failure.reason._tag, "Gone")
      if (failure.reason._tag === "Gone") {
        assert.strictEqual(failure.reason.reason._tag, "ObligationEnded")
      }
      assert.deepStrictEqual(calls.filter((command) => command.method === "Fetch.continueWithAuth"), [])
      assert.strictEqual(state.credentialsAttempted.get(State.credentialsScope(target))?.size ?? 0, 0)
      assert.isFalse(target.catchesAllRequests ?? false)
      assert.deepStrictEqual(
        calls.filter((command) => command.method === "Fetch.enable"),
        [
          {
            method: "Fetch.enable",
            params: {
              patterns: [
                { urlPattern: url, requestStage: "Request" },
                { urlPattern: "*", requestStage: "Request" }
              ],
              handleAuthRequests: true
            }
          },
          {
            method: "Fetch.enable",
            params: {
              patterns: [{ urlPattern: url, requestStage: "Request" }],
              handleAuthRequests: true
            }
          }
        ]
      )
      const endedFacts = facts.filter((fact) => fact._tag === "ObligationEnded" && fact.obligation === obligation.id)
      assert.strictEqual(endedFacts.length, 1)
      assert.strictEqual(endedFacts[0]!._tag === "ObligationEnded" ? endedFacts[0]!.reason : undefined, "targetGone")
    }).pipe(Effect.scoped))

  it.effect("rolls back credentialsAttempted and narrows interception when Fetch.continueWithAuth fails", () =>
    Effect.gen(function*() {
      const calls: Array<{ method: string; params: unknown }> = []
      const narrowed = yield* Deferred.make<void>()
      let armed = false
      let enables = 0
      const mock = {
        ...session,
        start: () => Effect.succeed(Effect.succeed({})),
        send: (command: { method: string; params: unknown }) =>
          Effect.suspend(() => {
            calls.push({ method: command.method, params: command.params })
            if (command.method === "Fetch.continueWithAuth") {
              return Effect.fail(
                new Protocol.ProtocolError({
                  reason: new Protocol.Rejected({
                    method: "Fetch.continueWithAuth",
                    reason: "InvalidArgument",
                    code: -32602,
                    description: "Invalid InterceptionId"
                  })
                })
              )
            }
            if (armed && command.method === "Fetch.enable") {
              enables++
              if (enables === 2) return Deferred.succeed(narrowed, undefined).pipe(Effect.as({}))
            }
            return Effect.succeed({})
          })
      } as unknown as ProtocolClient.Session
      const { state, page, target } = yield* withPage(mock)
      Object.assign(target, { page })
      state.targets.set(mock, target)
      const url = `${origin}/auth`
      yield* Declare.declare(state, { _tag: "Page", page: page.id }, {
        _tag: "Intercept",
        patterns: [url],
        phases: ["auth"]
      })
      const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
      const pageEvent = { state, target, received: 0 }
      handlers.apply("Network.requestWillBeSent", sent(url), pageEvent)
      handlers.apply("Fetch.requestPaused", {
        requestId: "F1",
        networkId: "R1",
        frameId: "T1",
        resourceType: "Fetch",
        request: sent(url).request
      }, pageEvent)
      handlers.apply("Fetch.authRequired", {
        requestId: "F1",
        frameId: "T1",
        resourceType: "Fetch",
        request: sent(url).request,
        authChallenge: { source: "Server", origin, scheme: "basic", realm: "site" }
      }, pageEvent)
      const obligation = [...state.obligations.values()][0]!
      calls.length = 0
      armed = true

      const exit = yield* Obligations.resolve(state, obligation.id, {
        _tag: "ProvideCredentials",
        username: "user",
        password: "secret",
        once: true
      }).pipe(Effect.exit)
      yield* Deferred.await(narrowed)

      assert.isTrue(Exit.isFailure(exit))
      assert.strictEqual(state.credentialsAttempted.get(State.credentialsScope(target))?.size ?? 0, 0)
      assert.isFalse(target.catchesAllRequests ?? false)
      assert.deepStrictEqual(
        calls.filter((command) => command.method === "Fetch.enable"),
        [
          {
            method: "Fetch.enable",
            params: {
              patterns: [
                { urlPattern: url, requestStage: "Request" },
                { urlPattern: "*", requestStage: "Request" }
              ],
              handleAuthRequests: true
            }
          },
          {
            method: "Fetch.enable",
            params: {
              patterns: [{ urlPattern: url, requestStage: "Request" }],
              handleAuthRequests: true
            }
          }
        ]
      )
      const remaining = state.obligations.get(obligation.id)
      assert.isDefined(remaining)
      assert.isFalse(remaining?._tag === "PausedRequest" ? (remaining.resolving ?? false) : true)
    }).pipe(Effect.scoped))

  it.effect("ends an aborted request's auth obligation when its in-flight credential answer is rejected", () =>
    Effect.gen(function*() {
      const answering = yield* Deferred.make<void>()
      const reply = yield* Deferred.make<void>()
      const mock = {
        ...session,
        send: (command: { method: string }) =>
          command.method === "Fetch.continueWithAuth"
            ? Deferred.succeed(answering, undefined).pipe(
              Effect.andThen(Deferred.await(reply)),
              Effect.andThen(Effect.fail(
                new Protocol.ProtocolError({
                  reason: new Protocol.Rejected({
                    method: command.method,
                    reason: "InvalidArgument",
                    code: -32602,
                    description: "Invalid InterceptionId"
                  })
                })
              ))
            )
            : Effect.succeed({})
      } as unknown as ProtocolClient.Session
      const { state, page, target, facts } = yield* withPage(mock)
      Object.assign(target, { page })
      state.targets.set(mock, target)
      const url = `${origin}/auth`
      yield* Declare.declare(state, { _tag: "Page", page: page.id }, {
        _tag: "Intercept",
        patterns: [url],
        phases: ["auth"]
      })
      const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
      const event = { state, target, received: 0 }
      const start = sent(url)
      const pause = { requestId: "F1", frameId: "T1", resourceType: "Fetch", request: start.request }
      handlers.apply("Network.requestWillBeSent", start, event)
      handlers.apply("Fetch.requestPaused", { ...pause, networkId: "R1" }, event)
      handlers.apply("Fetch.authRequired", {
        ...pause,
        authChallenge: { source: "Server", origin, scheme: "basic", realm: "site" }
      }, event)
      const obligation = [...state.obligations.values()][0]!
      const answer = yield* Obligations.resolve(state, obligation.id, {
        _tag: "ProvideCredentials",
        username: "user",
        password: "secret",
        once: true
      }).pipe(Effect.exit, Effect.forkChild)
      yield* Deferred.await(answering)
      handlers.apply("Network.loadingFailed", {
        requestId: "R1",
        timestamp: 2,
        type: "Fetch",
        errorText: "net::ERR_ABORTED",
        canceled: true
      }, event)
      yield* Deferred.succeed(reply, undefined)
      assert.isTrue(Exit.isFailure(yield* Fiber.join(answer)))
      yield* state.buffer.flush

      const endReasons = facts.flatMap((fact) =>
        fact._tag === "ObligationEnded" && fact.obligation === obligation.id ? [fact.reason] : []
      )
      assert.deepStrictEqual({ open: state.obligations.has(obligation.id), endReasons }, {
        open: false,
        endReasons: ["targetGone"]
      })
    }).pipe(Effect.scoped))

  it.effect("ends an aborted request's auth obligation when its in-flight cancel or default answer is rejected", () =>
    Effect.gen(function*() {
      const run = Effect.fnUntraced(function*(decision: { readonly _tag: "CancelAuth" | "DefaultAuth" }) {
        const answering = yield* Deferred.make<void>()
        const reply = yield* Deferred.make<void>()
        const mock = {
          ...session,
          send: (command: { method: string }) =>
            command.method === "Fetch.continueWithAuth"
              ? Deferred.succeed(answering, undefined).pipe(
                Effect.andThen(Deferred.await(reply)),
                Effect.andThen(Effect.fail(
                  new Protocol.ProtocolError({
                    reason: new Protocol.Rejected({
                      method: command.method,
                      reason: "InvalidArgument",
                      code: -32602,
                      description: "Invalid InterceptionId"
                    })
                  })
                ))
              )
              : Effect.succeed({})
        } as unknown as ProtocolClient.Session
        const { state, page, target, facts } = yield* withPage(mock)
        Object.assign(target, { page })
        state.targets.set(mock, target)
        const url = `${origin}/auth-${decision._tag}`
        yield* Declare.declare(state, { _tag: "Page", page: page.id }, {
          _tag: "Intercept",
          patterns: [url],
          phases: ["auth"]
        })
        const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
        const event = { state, target, received: 0 }
        const start = sent(url)
        const pause = { requestId: "F1", frameId: "T1", resourceType: "Fetch", request: start.request }
        handlers.apply("Network.requestWillBeSent", start, event)
        handlers.apply("Fetch.requestPaused", { ...pause, networkId: "R1" }, event)
        handlers.apply("Fetch.authRequired", {
          ...pause,
          authChallenge: { source: "Server", origin, scheme: "basic", realm: "site" }
        }, event)
        const obligation = [...state.obligations.values()][0]!
        const answer = yield* Obligations.resolve(state, obligation.id, decision).pipe(Effect.exit, Effect.forkChild)
        yield* Deferred.await(answering)
        handlers.apply("Network.loadingFailed", {
          requestId: "R1",
          timestamp: 2,
          type: "Fetch",
          errorText: "net::ERR_ABORTED",
          canceled: true
        }, event)
        yield* Deferred.succeed(reply, undefined)
        assert.isTrue(Exit.isFailure(yield* Fiber.join(answer)))
        yield* state.buffer.flush

        const ended = facts.flatMap((fact) =>
          fact._tag === "ObligationEnded" && fact.obligation === obligation.id
            ? [{ reason: fact.reason, evidence: fact.evidence }]
            : []
        )
        assert.deepStrictEqual({ open: state.obligations.has(obligation.id), ended }, {
          open: false,
          ended: [{ reason: "targetGone", evidence: "cdp:Network.loadingFailed" }]
        })
      })

      yield* run({ _tag: "CancelAuth" })
      yield* run({ _tag: "DefaultAuth" })
    }).pipe(Effect.scoped))

  it.effect("ends an aborted request's auth obligation, rolls back credentialsAttempted, and narrows interception when in-flight ProvideCredentials is interrupted", () =>
    Effect.gen(function*() {
      const calls: Array<{ method: string; params: unknown }> = []
      const answering = yield* Deferred.make<void>()
      const narrowed = yield* Deferred.make<void>()
      let armed = false
      let enables = 0
      const mock = {
        ...session,
        start: () => Effect.succeed(Effect.succeed({})),
        send: (command: { method: string; params: unknown }) =>
          Effect.suspend(() => {
            calls.push({ method: command.method, params: command.params })
            if (armed && command.method === "Fetch.enable") {
              enables++
              if (enables === 2) return Deferred.succeed(narrowed, undefined).pipe(Effect.as({}))
              return Effect.succeed({})
            }
            if (command.method === "Fetch.continueWithAuth") {
              return Deferred.succeed(answering, undefined).pipe(Effect.andThen(Effect.never))
            }
            return Effect.succeed({})
          })
      } as unknown as ProtocolClient.Session
      const { state, page, target, facts } = yield* withPage(mock)
      Object.assign(target, { page })
      state.targets.set(mock, target)
      const url = `${origin}/auth-interrupted`
      yield* Declare.declare(state, { _tag: "Page", page: page.id }, {
        _tag: "Intercept",
        patterns: [url],
        phases: ["auth"]
      })
      const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
      const event = { state, target, received: 0 }
      const start = sent(url)
      const pause = { requestId: "F1", frameId: "T1", resourceType: "Fetch", request: start.request }
      handlers.apply("Network.requestWillBeSent", start, event)
      handlers.apply("Fetch.requestPaused", { ...pause, networkId: "R1" }, event)
      handlers.apply("Fetch.authRequired", {
        ...pause,
        authChallenge: { source: "Server", origin, scheme: "basic", realm: "site" }
      }, event)
      const obligation = [...state.obligations.values()][0]!
      calls.length = 0
      armed = true

      const answer = yield* Obligations.resolve(state, obligation.id, {
        _tag: "ProvideCredentials",
        username: "user",
        password: "secret",
        once: true
      }).pipe(Effect.forkChild)
      yield* Deferred.await(answering)
      handlers.apply("Network.loadingFailed", {
        requestId: "R1",
        timestamp: 2,
        type: "Fetch",
        errorText: "net::ERR_ABORTED",
        canceled: true
      }, event)
      yield* Fiber.interrupt(answer)
      const exit = yield* Fiber.await(answer)
      yield* state.buffer.flush
      yield* Deferred.await(narrowed)

      assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause))
      assert.strictEqual(state.credentialsAttempted.get(State.credentialsScope(target))?.size ?? 0, 0)
      assert.isFalse(target.catchesAllRequests ?? false)
      assert.deepStrictEqual(
        calls.filter((command) => command.method === "Fetch.enable"),
        [
          {
            method: "Fetch.enable",
            params: {
              patterns: [
                { urlPattern: url, requestStage: "Request" },
                { urlPattern: "*", requestStage: "Request" }
              ],
              handleAuthRequests: true
            }
          },
          {
            method: "Fetch.enable",
            params: {
              patterns: [{ urlPattern: url, requestStage: "Request" }],
              handleAuthRequests: true
            }
          }
        ]
      )
      const ended = facts.flatMap((fact) =>
        fact._tag === "ObligationEnded" && fact.obligation === obligation.id
          ? [{ reason: fact.reason, evidence: fact.evidence }]
          : []
      )
      assert.deepStrictEqual({ open: state.obligations.has(obligation.id), ended }, {
        open: false,
        ended: [{ reason: "targetGone", evidence: "cdp:Network.loadingFailed" }]
      })
    }).pipe(Effect.scoped))

  it.effect("ends an auth obligation once with resolved when Network.loadingFinished arrives while its answer succeeds", () =>
    Effect.gen(function*() {
      const answering = yield* Deferred.make<void>()
      const reply = yield* Deferred.make<void>()
      const mock = {
        ...session,
        send: (command: { method: string }) =>
          command.method === "Fetch.continueWithAuth"
            ? Deferred.succeed(answering, undefined).pipe(
              Effect.andThen(Deferred.await(reply)),
              Effect.as({})
            )
            : Effect.succeed({})
      } as unknown as ProtocolClient.Session
      const { state, page, target, facts } = yield* withPage(mock)
      Object.assign(target, { page })
      state.targets.set(mock, target)
      const url = `${origin}/auth-finished`
      yield* Declare.declare(state, { _tag: "Page", page: page.id }, {
        _tag: "Intercept",
        patterns: [url],
        phases: ["auth"]
      })
      const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
      const event = { state, target, received: 0 }
      const start = sent(url)
      const pause = { requestId: "F1", frameId: "T1", resourceType: "Fetch", request: start.request }
      handlers.apply("Network.requestWillBeSent", start, event)
      handlers.apply("Fetch.requestPaused", { ...pause, networkId: "R1" }, event)
      handlers.apply("Fetch.authRequired", {
        ...pause,
        authChallenge: { source: "Server", origin, scheme: "basic", realm: "site" }
      }, event)
      const obligation = [...state.obligations.values()][0]!
      const answer = yield* Obligations.resolve(state, obligation.id, {
        _tag: "ProvideCredentials",
        username: "user",
        password: "secret",
        once: true
      }).pipe(Effect.exit, Effect.forkChild)
      yield* Deferred.await(answering)
      handlers.apply("Network.loadingFinished", {
        requestId: "R1",
        timestamp: 2,
        encodedDataLength: 0
      }, event)
      yield* Deferred.succeed(reply, undefined)
      assert.isTrue(Exit.isSuccess(yield* Fiber.join(answer)))
      yield* state.buffer.flush

      const ended = facts.flatMap((fact) =>
        fact._tag === "ObligationEnded" && fact.obligation === obligation.id
          ? [{ reason: fact.reason, evidence: fact.evidence }]
          : []
      )
      assert.deepStrictEqual({ open: state.obligations.has(obligation.id), ended }, {
        open: false,
        ended: [{ reason: "resolved", evidence: "cdp:Fetch" }]
      })
    }).pipe(Effect.scoped))

  it.effect("does not emit a second ObligationEnded when Targets.ended already removed a rejected in-flight auth obligation", () =>
    Effect.gen(function*() {
      const answering = yield* Deferred.make<void>()
      const reply = yield* Deferred.make<void>()
      const mock = {
        ...session,
        start: () => Effect.succeed(Effect.succeed({})),
        send: (command: { method: string }) =>
          command.method === "Fetch.continueWithAuth"
            ? Deferred.succeed(answering, undefined).pipe(
              Effect.andThen(Deferred.await(reply)),
              Effect.andThen(Effect.fail(
                new Protocol.ProtocolError({
                  reason: new Protocol.Rejected({
                    method: command.method,
                    reason: "InvalidArgument",
                    code: -32602,
                    description: "Invalid InterceptionId"
                  })
                })
              ))
            )
            : Effect.succeed({})
      } as unknown as ProtocolClient.Session
      const iframeWire = {
        ...mock,
        key: "iframe" as Protocol.SessionKey
      } as unknown as ProtocolClient.Session
      const { state, page, target, facts } = yield* withPage(mock)
      Object.assign(target, { page })
      state.targets.set(mock, target)
      const rendererChecked = Deferred.makeUnsafe<void>()
      Deferred.doneUnsafe(rendererChecked, Effect.void)
      const iframe: State.TargetEntry = {
        ...target,
        page,
        kind: "iframe",
        targetId: "IF1",
        session: iframeWire,
        intercepts: "",
        interceptWrites: undefined,
        unroutedAuthPauses: undefined,
        rendererChecked,
        ended: false
      }
      state.targets.set(iframeWire, iframe)
      state.targetsById.set(iframe.targetId, iframe)
      const url = `${origin}/iframe-auth-gone`
      yield* Declare.declare(state, { _tag: "Page", page: page.id }, {
        _tag: "Intercept",
        patterns: [url],
        phases: ["auth"]
      })
      const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
      const iframeEvent = { state, target: iframe, received: 0 }
      const start = sent(url)
      const pause = { requestId: "F1", frameId: "IF1", resourceType: "Fetch", request: start.request }
      handlers.apply("Network.requestWillBeSent", start, iframeEvent)
      handlers.apply("Fetch.requestPaused", { ...pause, networkId: "R1" }, iframeEvent)
      handlers.apply("Fetch.authRequired", {
        ...pause,
        authChallenge: { source: "Server", origin, scheme: "basic", realm: "iframe" }
      }, iframeEvent)
      const obligation = [...state.obligations.values()][0]!
      const answer = yield* Obligations.resolve(state, obligation.id, {
        _tag: "ProvideCredentials",
        username: "user",
        password: "secret",
        once: true
      }).pipe(Effect.exit, Effect.forkChild)
      yield* Deferred.await(answering)
      handlers.apply("Network.loadingFailed", {
        requestId: "R1",
        timestamp: 2,
        type: "Fetch",
        errorText: "net::ERR_ABORTED",
        canceled: true
      }, iframeEvent)
      Targets.ended(state, iframe.session, new Protocol.SessionEnded({ why: "targetDestroyed" }))
      yield* Deferred.succeed(reply, undefined)
      assert.isTrue(Exit.isFailure(yield* Fiber.join(answer)))
      yield* state.buffer.flush

      const endedReasons = facts.flatMap((fact) =>
        fact._tag === "ObligationEnded" && fact.obligation === obligation.id ? [fact.reason] : []
      )
      assert.deepStrictEqual({ open: state.obligations.has(obligation.id), endedReasons }, {
        open: false,
        endedReasons: ["targetGone"]
      })
    }).pipe(Effect.scoped))

  it.effect("ends open auth obligations on Network.loadingFailed before ProvideCredentials on a live shared worker and an aborted page request", () =>
    Effect.gen(function*() {
      const run = Effect.fnUntraced(function*(kind: "sharedWorker" | "abortedPage") {
        const calls: Array<{ method: string; params: unknown }> = []
        const mock = {
          ...session,
          start: () => Effect.succeed(Effect.succeed({})),
          send: (command: { method: string; params: unknown }) =>
            Effect.sync(() => {
              calls.push({ method: command.method, params: command.params })
              return {}
            })
        } as unknown as ProtocolClient.Session
        const { state, page, target, facts } = yield* withPage(mock)
        Object.assign(target, { page })
        state.targets.set(mock, target)
        const url = kind === "sharedWorker" ? `${origin}/worker.js` : `${origin}/aborted`
        yield* Declare.declare(state, { _tag: "Page", page: page.id }, {
          _tag: "Intercept",
          patterns: [url],
          phases: ["auth"]
        })
        const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
        const pageEvent = { state, target, received: 0 }
        let failTarget = target
        let requestId = "R1"
        if (kind === "sharedWorker") {
          const worker: State.TargetEntry = {
            ...target,
            page: undefined,
            kind: "shared_worker",
            targetId: "W1",
            session: { ...session, key: "worker" as Protocol.SessionKey },
            intercepts: "",
            interceptWrites: undefined,
            unroutedAuthPauses: undefined,
            ended: false,
            interceptsWritten: yield* Deferred.make<void>()
          }
          state.targetsById.set(worker.targetId, worker)
          state.targets.set(worker.session, worker)
          state.workerContexts.set(worker, page.context)
          failTarget = worker
          requestId = worker.targetId
          const start = sent(url)
          handlers.apply("Network.requestWillBeSent", {
            ...start,
            requestId: worker.targetId,
            loaderId: "",
            documentURL: url,
            type: "Script"
          }, pageEvent)
          handlers.apply("Fetch.requestPaused", {
            requestId: "F1",
            networkId: worker.targetId,
            frameId: "T1",
            resourceType: "Other",
            request: start.request
          }, pageEvent)
          yield* Deferred.succeed(worker.interceptsWritten!, undefined)
          yield* state.buffer.flush
          handlers.apply("Fetch.authRequired", {
            requestId: "F1",
            frameId: "T1",
            resourceType: "Other",
            request: start.request,
            authChallenge: { source: "Server", origin, scheme: "basic", realm: "worker" }
          }, pageEvent)
        } else {
          const start = sent(url)
          handlers.apply("Network.requestWillBeSent", start, pageEvent)
          handlers.apply("Fetch.requestPaused", {
            requestId: "F1",
            networkId: "R1",
            frameId: "T1",
            resourceType: "Fetch",
            request: start.request
          }, pageEvent)
          handlers.apply("Fetch.authRequired", {
            requestId: "F1",
            frameId: "T1",
            resourceType: "Fetch",
            request: start.request,
            authChallenge: { source: "Server", origin, scheme: "basic", realm: "site" }
          }, pageEvent)
        }
        yield* state.buffer.flush
        const obligation = [...state.obligations.values()][0]!
        calls.length = 0

        handlers.apply("Network.loadingFailed", {
          requestId,
          timestamp: 2,
          type: kind === "sharedWorker" ? "Script" : "Fetch",
          errorText: kind === "sharedWorker" ? "net::ERR_FAILED" : "net::ERR_ABORTED",
          canceled: kind === "abortedPage"
        }, { state, target: failTarget, received: 0 })
        yield* state.buffer.flush

        const failure = yield* Obligations.resolve(state, obligation.id, {
          _tag: "ProvideCredentials",
          username: "user",
          password: "secret",
          once: true
        }).pipe(Effect.flip)
        yield* state.buffer.flush

        assert.strictEqual(failure.reason._tag, "Gone")
        if (failure.reason._tag === "Gone") {
          assert.strictEqual(failure.reason.reason._tag, "ObligationEnded")
        }
        assert.strictEqual(state.credentialsAttempted.get(State.credentialsScope(target))?.size ?? 0, 0)
        assert.isFalse(target.catchesAllRequests ?? false)
        assert.deepStrictEqual(calls, [])
        const endedFacts = facts.filter((fact) => fact._tag === "ObligationEnded" && fact.obligation === obligation.id)
        assert.strictEqual(endedFacts.length, 1)
        assert.strictEqual(endedFacts[0]!._tag === "ObligationEnded" ? endedFacts[0]!.reason : undefined, "targetGone")
      })

      yield* run("sharedWorker")
      yield* run("abortedPage")
    }).pipe(Effect.scoped))

  it.effect("ends an out-of-process iframe auth obligation when the iframe target ends before ProvideCredentials", () =>
    Effect.gen(function*() {
      const calls: Array<{ method: string; params: unknown }> = []
      const mock = {
        ...session,
        start: () => Effect.succeed(Effect.succeed({})),
        send: (command: { method: string; params: unknown }) =>
          Effect.sync(() => {
            calls.push({ method: command.method, params: command.params })
            return {}
          })
      } as unknown as ProtocolClient.Session
      const iframeWire = {
        ...mock,
        key: "iframe" as Protocol.SessionKey
      } as unknown as ProtocolClient.Session
      const { state, page, target, facts } = yield* withPage(mock)
      Object.assign(target, { page })
      state.targets.set(mock, target)
      const rendererChecked = Deferred.makeUnsafe<void>()
      Deferred.doneUnsafe(rendererChecked, Effect.void)
      const iframe: State.TargetEntry = {
        ...target,
        page,
        kind: "iframe",
        targetId: "IF1",
        session: iframeWire,
        intercepts: "",
        interceptWrites: undefined,
        unroutedAuthPauses: undefined,
        rendererChecked,
        ended: false
      }
      state.targets.set(iframeWire, iframe)
      state.targetsById.set(iframe.targetId, iframe)
      const url = `${origin}/iframe-auth`
      yield* Declare.declare(state, { _tag: "Page", page: page.id }, {
        _tag: "Intercept",
        patterns: [url],
        phases: ["auth"]
      })

      const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
      const iframeEvent = { state, target: iframe, received: 0 }
      const start = sent(url)
      handlers.apply("Network.requestWillBeSent", start, iframeEvent)
      handlers.apply("Fetch.requestPaused", {
        requestId: "F1",
        networkId: "R1",
        frameId: "IF1",
        resourceType: "Fetch",
        request: start.request
      }, iframeEvent)
      handlers.apply("Fetch.authRequired", {
        requestId: "F1",
        frameId: "IF1",
        resourceType: "Fetch",
        request: start.request,
        authChallenge: { source: "Server", origin, scheme: "basic", realm: "iframe" }
      }, iframeEvent)
      yield* state.buffer.flush
      const obligation = [...state.obligations.values()][0]!
      calls.length = 0

      Targets.ended(state, iframe.session, new Protocol.SessionEnded({ why: "targetDestroyed" }))
      yield* state.buffer.flush

      const failure = yield* Obligations.resolve(state, obligation.id, {
        _tag: "ProvideCredentials",
        username: "user",
        password: "secret",
        once: true
      }).pipe(Effect.flip)
      yield* state.buffer.flush

      assert.strictEqual(failure.reason._tag, "Gone")
      if (failure.reason._tag === "Gone") {
        assert.strictEqual(failure.reason.reason._tag, "ObligationEnded")
      }
      assert.strictEqual(state.credentialsAttempted.get(State.credentialsScope(target))?.size ?? 0, 0)
      assert.isFalse(target.catchesAllRequests ?? false)
      assert.deepStrictEqual(calls, [])
      const endedFacts = facts.filter((fact) => fact._tag === "ObligationEnded" && fact.obligation === obligation.id)
      assert.strictEqual(endedFacts.length, 1)
      assert.strictEqual(endedFacts[0]!._tag === "ObligationEnded" ? endedFacts[0]!.reason : undefined, "targetGone")
    }).pipe(Effect.scoped))

  it.effect("ends an open obligation when a redundant service worker detaches", () =>
    Effect.gen(function*() {
      const calls: Array<{ method: string; params: unknown }> = []
      const mock = {
        ...session,
        start: () => Effect.succeed(Effect.succeed({})),
        send: (command: { method: string; params: unknown }) =>
          Effect.sync(() => {
            calls.push({ method: command.method, params: command.params })
            return {}
          })
      } as unknown as ProtocolClient.Session
      const workerWire = {
        ...mock,
        key: "service-worker" as Protocol.SessionKey
      } as unknown as ProtocolClient.Session
      const { state, page, target, facts } = yield* withPage(mock)
      Object.assign(target, { page })
      state.targets.set(mock, target)
      const worker: State.TargetEntry = {
        ...target,
        page: undefined,
        kind: "service_worker",
        targetId: "SW1",
        session: workerWire,
        intercepts: "",
        interceptWrites: undefined,
        unroutedAuthPauses: undefined,
        ended: false,
        released: true
      }
      state.targets.set(workerWire, worker)
      state.targetsById.set(worker.targetId, worker)
      state.workerContexts.set(worker, page.context)
      const url = `${origin}/sw-auth`
      yield* Declare.declare(state, { _tag: "UserContext", context: page.context.id }, {
        _tag: "Intercept",
        patterns: [url],
        phases: ["auth"]
      })

      const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
      const workerEvent = { state, target: worker, received: 0 }
      const start = sent(url)
      handlers.apply("Network.requestWillBeSent", start, workerEvent)
      handlers.apply("Fetch.requestPaused", {
        requestId: "F1",
        networkId: "R1",
        resourceType: "Fetch",
        request: start.request
      }, workerEvent)
      handlers.apply("Fetch.authRequired", {
        requestId: "F1",
        resourceType: "Fetch",
        request: start.request,
        authChallenge: { source: "Server", origin, scheme: "basic", realm: "sw" }
      }, workerEvent)
      yield* state.buffer.flush
      const obligation = [...state.obligations.values()][0]!
      calls.length = 0

      Targets.ended(state, worker.session, new Protocol.SessionEnded({ why: "detached" }))
      yield* state.buffer.flush

      assert.strictEqual(state.releasedWorkers.get(worker.targetId), worker)
      assert.isFalse(state.obligations.has(obligation.id))
      const endedBeforeResolve = facts.filter((fact) =>
        fact._tag === "ObligationEnded" && fact.obligation === obligation.id
      )
      assert.strictEqual(endedBeforeResolve.length, 1)
      assert.strictEqual(
        endedBeforeResolve[0]!._tag === "ObligationEnded" ? endedBeforeResolve[0]!.reason : undefined,
        "targetGone"
      )

      const failure = yield* Obligations.resolve(state, obligation.id, {
        _tag: "ProvideCredentials",
        username: "user",
        password: "secret",
        once: true
      }).pipe(Effect.flip)
      yield* state.buffer.flush

      assert.strictEqual(failure.reason._tag, "Gone")
      if (failure.reason._tag === "Gone") {
        assert.strictEqual(failure.reason.reason._tag, "ObligationEnded")
      }
      assert.deepStrictEqual(calls, [])
      const endedFacts = facts.filter((fact) => fact._tag === "ObligationEnded" && fact.obligation === obligation.id)
      assert.strictEqual(endedFacts.length, 1)
      assert.strictEqual(endedFacts[0]!._tag === "ObligationEnded" ? endedFacts[0]!.reason : undefined, "targetGone")
    }).pipe(Effect.scoped))

  it.effect("skips Fetch.continueWithAuth and narrows interception when Network.loadingFailed arrives during ProvideCredentials Fetch.enable", () =>
    Effect.gen(function*() {
      const calls: Array<{ method: string; params: unknown }> = []
      const widenStarted = yield* Deferred.make<void>()
      const widenReply = yield* Deferred.make<void>()
      const narrowed = yield* Deferred.make<void>()
      let armed = false
      let enables = 0
      const mock = {
        ...session,
        start: () => Effect.succeed(Effect.succeed({})),
        send: (command: { method: string; params: unknown }) =>
          Effect.suspend(() => {
            calls.push({ method: command.method, params: command.params })
            if (armed && command.method === "Fetch.enable") {
              enables++
              if (enables === 1) {
                return Deferred.succeed(widenStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(widenReply)),
                  Effect.as({})
                )
              }
              return Deferred.succeed(narrowed, undefined).pipe(Effect.as({}))
            }
            return Effect.succeed({})
          })
      } as unknown as ProtocolClient.Session
      const { state, page, target, facts } = yield* withPage(mock)
      Object.assign(target, { page })
      state.targets.set(mock, target)
      const url = `${origin}/failed-mid-widen`
      yield* Declare.declare(state, { _tag: "Page", page: page.id }, {
        _tag: "Intercept",
        patterns: [url],
        phases: ["auth"]
      })

      const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
      const pageEvent = { state, target, received: 0 }
      const start = sent(url)
      handlers.apply("Network.requestWillBeSent", start, pageEvent)
      handlers.apply("Fetch.requestPaused", {
        requestId: "F1",
        networkId: "R1",
        frameId: "T1",
        resourceType: "Fetch",
        request: start.request
      }, pageEvent)
      handlers.apply("Fetch.authRequired", {
        requestId: "F1",
        frameId: "T1",
        resourceType: "Fetch",
        request: start.request,
        authChallenge: { source: "Server", origin, scheme: "basic", realm: "site" }
      }, pageEvent)
      yield* state.buffer.flush
      const obligation = [...state.obligations.values()][0]!
      calls.length = 0
      armed = true

      const resolving = yield* Obligations.resolve(state, obligation.id, {
        _tag: "ProvideCredentials",
        username: "user",
        password: "secret",
        once: true
      }).pipe(Effect.flip, Effect.forkChild)
      yield* Deferred.await(widenStarted)
      handlers.apply("Network.loadingFailed", {
        requestId: "R1",
        timestamp: 2,
        type: "Fetch",
        errorText: "net::ERR_ABORTED",
        canceled: true
      }, pageEvent)
      yield* Deferred.succeed(widenReply, undefined)
      const failure = yield* Fiber.join(resolving)
      yield* state.buffer.flush
      yield* Deferred.await(narrowed)

      assert.strictEqual(failure.reason._tag, "Gone")
      if (failure.reason._tag === "Gone") {
        assert.strictEqual(failure.reason.reason._tag, "ObligationEnded")
      }
      assert.deepStrictEqual(calls.filter((command) => command.method === "Fetch.continueWithAuth"), [])
      assert.strictEqual(state.credentialsAttempted.get(State.credentialsScope(target))?.size ?? 0, 0)
      assert.isFalse(target.catchesAllRequests ?? false)
      assert.deepStrictEqual(
        calls.filter((command) => command.method === "Fetch.enable"),
        [
          {
            method: "Fetch.enable",
            params: {
              patterns: [
                { urlPattern: url, requestStage: "Request" },
                { urlPattern: "*", requestStage: "Request" }
              ],
              handleAuthRequests: true
            }
          },
          {
            method: "Fetch.enable",
            params: {
              patterns: [{ urlPattern: url, requestStage: "Request" }],
              handleAuthRequests: true
            }
          }
        ]
      )
      const endedFacts = facts.filter((fact) => fact._tag === "ObligationEnded" && fact.obligation === obligation.id)
      assert.strictEqual(endedFacts.length, 1)
      assert.strictEqual(endedFacts[0]!._tag === "ObligationEnded" ? endedFacts[0]!.reason : undefined, "targetGone")
    }).pipe(Effect.scoped))

  it.effect("continues a matching request-phase shared-worker script pause without opening an obligation when the worker ends while awaiting interceptsWritten", () =>
    Effect.gen(function*() {
      const continued = yield* Deferred.make<void>()
      const wire = {
        ...session,
        send: (command: { method: string; params: { requestId?: string } }) =>
          command.method === "Fetch.continueRequest" && command.params.requestId === "F1"
            ? Deferred.succeed(continued, undefined).pipe(Effect.as({}))
            : Effect.succeed({})
      } as unknown as ProtocolClient.Session
      const { state, page, target, facts } = yield* withPage(wire)
      Object.assign(target, { page })
      state.targets.set(wire, target)
      const url = `${origin}/worker-routed.js`
      state.registry.add({ _tag: "Page", page: page.id }, {
        _tag: "Intercept",
        patterns: [url],
        phases: ["request"]
      }, state.ids.registration())
      yield* Declare.carryIntercepts(state, target)
      const worker: State.TargetEntry = {
        ...target,
        page: undefined,
        kind: "shared_worker",
        targetId: "W1",
        session: { ...session, key: "worker" as Protocol.SessionKey },
        intercepts: "",
        interceptWrites: undefined,
        unroutedAuthPauses: undefined,
        ended: false,
        interceptsWritten: yield* Deferred.make<void>()
      }
      state.targetsById.set(worker.targetId, worker)
      state.targets.set(worker.session, worker)
      state.workerContexts.set(worker, page.context)

      const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
      handlers.apply("Fetch.requestPaused", {
        requestId: "F1",
        networkId: worker.targetId,
        frameId: "T1",
        resourceType: "Other",
        request: sent(url).request
      }, { state, target, received: 0 })
      Targets.ended(state, worker.session, new Protocol.SessionEnded({ why: "targetDestroyed" }))
      yield* state.buffer.flush
      yield* Deferred.await(continued)

      assert.strictEqual(state.obligations.size, 0)
      assert.strictEqual(state.pendingAttribution.size, 0)
      assert.isFalse(target.unroutedAuthPauses?.has("F1") ?? false)
      assert.isFalse(facts.some((fact) => fact._tag === "ObligationOpened"))
    }).pipe(Effect.scoped))

  for (const phase of ["request", "auth"] as const) {
    it.effect(`does not add an Other pattern when the ${phase} pattern already pauses every request`, () =>
      Effect.gen(function*() {
        const patterns: Array<unknown> = []
        const wire = {
          ...session,
          send: (command: { method: string; params: { patterns?: ReadonlyArray<unknown> } }) => {
            if (command.method === "Fetch.enable") patterns.push(...command.params.patterns!)
            return Effect.succeed({})
          }
        } as unknown as ProtocolClient.Session
        const { state, page, target } = yield* withPage(wire)
        Object.assign(target, { page })
        state.registry.add({ _tag: "UserContext", context: page.context.id }, {
          _tag: "Intercept",
          patterns: ["https://worker.test/data"],
          phases: ["request"]
        }, state.ids.registration())
        state.registry.add({ _tag: "UserContext", context: page.context.id }, {
          _tag: "Intercept",
          patterns: ["*"],
          phases: [phase]
        }, state.ids.registration())
        yield* Declare.carryIntercepts(state, target)
        assert.deepStrictEqual(patterns, [
          { urlPattern: "https://worker.test/data", requestStage: "Request" },
          { urlPattern: "*", requestStage: "Request" }
        ])
      }).pipe(Effect.scoped))
  }
})

it.effect("continues another pause while a shared worker script waits for its interception reply", () =>
  Effect.gen(function*() {
    const held = yield* Deferred.make<void>()
    const otherContinued = yield* Deferred.make<void>()
    const workerContinued = yield* Deferred.make<void>()
    const wire = {
      ...session,
      send: (command: { method: string; params: { requestId: string } }) =>
        Deferred.succeed(command.params.requestId === "worker-script" ? workerContinued : otherContinued, undefined)
          .pipe(Effect.as({}))
    } as unknown as ProtocolClient.Session
    const { state, page, target } = yield* withPage(wire)
    Object.assign(target, { page })
    target.holdsWorkerScripts = true
    state.targetsById.set("shared-worker", {
      ...target,
      kind: "shared_worker",
      page: undefined,
      interceptsWritten: held
    })
    const handlers = Obligations.register(Kit.handlers<State.Event>())
    for (const [requestId, networkId] of [["worker-script", "shared-worker"], ["favicon", "favicon-network"]]) {
      handlers.apply("Fetch.requestPaused", {
        requestId,
        networkId,
        frameId: "T1",
        resourceType: "Other",
        request: sent(`${origin}/${requestId}`).request
      }, { state, target, received: 0 })
    }
    yield* state.buffer.flush
    yield* Deferred.await(otherContinued)
    assert.isFalse(yield* Deferred.isDone(workerContinued))
    yield* Deferred.succeed(held, undefined)
    yield* Deferred.await(workerContinued)
    assert.strictEqual(state.obligations.size, 0)
    assert.strictEqual(state.pendingAttribution.size, 0)
  }).pipe(Effect.scoped))

it.effect("does not attribute an extra Other pause received before the Fetch.enable reply", () =>
  Effect.gen(function*() {
    const enabled = yield* Deferred.make<void>()
    const reply = yield* Deferred.make<void>()
    const wire = {
      ...session,
      send: (command: { method: string }) =>
        command.method === "Fetch.enable"
          ? Deferred.succeed(enabled, undefined).pipe(Effect.andThen(Deferred.await(reply)), Effect.as({}))
          : Effect.succeed({})
    } as unknown as ProtocolClient.Session
    const { state, page, target } = yield* withPage(wire)
    Object.assign(target, { page })
    state.registry.add({ _tag: "UserContext", context: page.context.id }, {
      _tag: "Intercept",
      patterns: ["https://worker.test/data"],
      phases: ["request"]
    }, state.ids.registration())
    const writing = yield* Declare.carryIntercepts(state, target).pipe(Effect.forkChild)
    yield* Deferred.await(enabled)
    Obligations.register(Kit.handlers<State.Event>()).apply("Fetch.requestPaused", {
      requestId: "favicon",
      networkId: "favicon-network",
      frameId: "T1",
      resourceType: "Other",
      request: sent(`${origin}/favicon.ico`).request
    }, { state, target, received: 0 })
    yield* state.buffer.flush
    yield* Deferred.succeed(reply, undefined)
    yield* Fiber.join(writing)
    assert.strictEqual(state.pendingAttribution.size, 0)
    assert.strictEqual(state.obligations.size, 0)
  }).pipe(Effect.scoped))

it.effect("keeps an extra Other pause unattributed when an earlier interception write replies", () =>
  Effect.gen(function*() {
    const firstSent = yield* Deferred.make<void>()
    const secondSent = yield* Deferred.make<void>()
    const firstReply = yield* Deferred.make<void>()
    const secondReply = yield* Deferred.make<void>()
    let writes = 0
    const wire = {
      ...session,
      start: () => Effect.succeed(Effect.succeed({})),
      send: (command: { method: string }) => {
        if (command.method !== "Fetch.enable") return Effect.succeed({})
        writes++
        return writes === 1
          ? Deferred.succeed(firstSent, undefined).pipe(Effect.andThen(Deferred.await(firstReply)), Effect.as({}))
          : writes === 2
          ? Deferred.succeed(secondSent, undefined).pipe(Effect.andThen(Deferred.await(secondReply)), Effect.as({}))
          : Effect.succeed({})
      }
    } as unknown as ProtocolClient.Session
    const { state, page, target } = yield* withPage(wire)
    Object.assign(target, { page })
    state.targets.set(wire, target)
    const scope = { _tag: "UserContext", context: page.context.id } as const
    const first = yield* Declare.declare(state, scope, { _tag: "Challenges" }).pipe(Effect.forkChild)
    yield* Deferred.await(firstSent)
    const second = yield* Declare.declare(state, scope, {
      _tag: "Intercept",
      patterns: ["https://worker.test/data"],
      phases: ["request"]
    }).pipe(Effect.forkChild)
    yield* Deferred.await(secondSent)
    yield* Deferred.succeed(firstReply, undefined)
    yield* Fiber.join(first)
    Obligations.register(Kit.handlers<State.Event>()).apply("Fetch.requestPaused", {
      requestId: "favicon",
      networkId: "favicon-network",
      frameId: "T1",
      resourceType: "Other",
      request: sent(`${origin}/favicon.ico`).request
    }, { state, target, received: 0 })
    yield* state.buffer.flush
    yield* Deferred.succeed(secondReply, undefined)
    yield* Fiber.join(second)
    assert.strictEqual(state.pendingAttribution.size, 0)
    assert.strictEqual(state.obligations.size, 0)
  }).pipe(Effect.scoped))

it.effect("keeps an extra Other pause unattributed when an earlier interception write fails", () =>
  Effect.gen(function*() {
    const firstSent = yield* Deferred.make<void>()
    const secondSent = yield* Deferred.make<void>()
    const firstReply = yield* Deferred.make<void>()
    const secondReply = yield* Deferred.make<void>()
    let writes = 0
    const wire = {
      ...session,
      start: () => Effect.succeed(Effect.succeed({})),
      send: (command: { method: string }) => {
        if (command.method !== "Fetch.enable") return Effect.succeed({})
        writes++
        return writes === 1
          ? Deferred.succeed(firstSent, undefined).pipe(
            Effect.andThen(Deferred.await(firstReply)),
            Effect.andThen(Effect.fail(
              new Protocol.ProtocolError({ reason: new Protocol.SessionEnded({ why: "targetDestroyed" }) })
            ))
          )
          : writes === 2
          ? Deferred.succeed(secondSent, undefined).pipe(Effect.andThen(Deferred.await(secondReply)), Effect.as({}))
          : Effect.succeed({})
      }
    } as unknown as ProtocolClient.Session
    const { state, page, target } = yield* withPage(wire)
    Object.assign(target, { page })
    state.targets.set(wire, target)
    const scope = { _tag: "UserContext", context: page.context.id } as const
    const first = yield* Declare.declare(state, scope, {
      _tag: "Intercept",
      patterns: ["https://worker.test/first"],
      phases: ["request"]
    }).pipe(Effect.exit, Effect.forkChild)
    yield* Deferred.await(firstSent)
    const second = yield* Declare.declare(state, scope, {
      _tag: "Intercept",
      patterns: ["https://worker.test/second"],
      phases: ["request"]
    }).pipe(Effect.forkChild)
    yield* Deferred.await(secondSent)
    yield* Deferred.succeed(firstReply, undefined)
    yield* Fiber.join(first)
    Obligations.register(Kit.handlers<State.Event>()).apply("Fetch.requestPaused", {
      requestId: "favicon",
      networkId: "favicon-network",
      frameId: "T1",
      resourceType: "Other",
      request: sent(`${origin}/favicon.ico`).request
    }, { state, target, received: 0 })
    yield* state.buffer.flush
    yield* Deferred.succeed(secondReply, undefined)
    yield* Fiber.join(second)
    assert.strictEqual(state.pendingAttribution.size, 0)
    assert.strictEqual(state.obligations.size, 0)
  }).pipe(Effect.scoped))

it.effect("carries redirected Other headers while an earlier worker-script pattern write awaits its reply", () =>
  Effect.gen(function*() {
    const firstSent = yield* Deferred.make<void>()
    const firstReply = yield* Deferred.make<void>()
    const redirected = yield* Deferred.make<unknown>()
    let writes = 0
    const wire = {
      ...session,
      start: () => Effect.succeed(Effect.succeed({})),
      send: (command: { method: string; params: { requestId?: string } }) => {
        if (command.method === "Fetch.enable" && ++writes === 1) {
          return Deferred.succeed(firstSent, undefined).pipe(Effect.andThen(Deferred.await(firstReply)), Effect.as({}))
        }
        if (command.method === "Fetch.continueRequest" && command.params.requestId === "redirect") {
          return Deferred.succeed(redirected, command.params).pipe(Effect.as({}))
        }
        return Effect.succeed({})
      }
    } as unknown as ProtocolClient.Session
    const { state, page, target } = yield* withPage(wire)
    Object.assign(target, { page })
    state.targets.set(wire, target)
    const writing = yield* Declare.declare(state, { _tag: "UserContext", context: page.context.id }, {
      _tag: "Intercept",
      patterns: [`${origin}/original`],
      phases: ["request"]
    }).pipe(Effect.forkChild)
    yield* Deferred.await(firstSent)
    const handlers = Obligations.register(Kit.handlers<State.Event>())
    handlers.apply("Fetch.requestPaused", {
      requestId: "original",
      networkId: "chain",
      frameId: "T1",
      resourceType: "Other",
      request: sent(`${origin}/original`).request
    }, { state, target, received: 0 })
    yield* Obligations.resolve(state, [...state.obligations.keys()][0]!, {
      _tag: "Continue",
      overrides: Option.some({ headers: { "x-chain": "1" } })
    })
    handlers.apply("Fetch.requestPaused", {
      requestId: "redirect",
      redirectedRequestId: "original",
      networkId: "chain",
      frameId: "T1",
      resourceType: "Other",
      request: { ...sent(`${origin}/redirect`).request, headers: {} }
    }, { state, target, received: 0 })
    yield* state.buffer.flush
    const continued = yield* Deferred.await(redirected)
    yield* Deferred.succeed(firstReply, undefined)
    yield* Fiber.join(writing)
    assert.deepStrictEqual(continued, {
      requestId: "redirect",
      headers: [{ name: "x-chain", value: "1" }]
    })
  }).pipe(Effect.scoped))

it.effect("registers proxy authentication for an Other pause while an earlier worker-script pattern write awaits its reply", () =>
  Effect.gen(function*() {
    const firstSent = yield* Deferred.make<void>()
    const firstReply = yield* Deferred.make<void>()
    let writes = 0
    const wire = {
      ...session,
      start: () => Effect.succeed(Effect.succeed({})),
      send: (command: { method: string }) => {
        if (command.method === "Fetch.enable" && ++writes === 1) {
          return Deferred.succeed(firstSent, undefined).pipe(Effect.andThen(Deferred.await(firstReply)), Effect.as({}))
        }
        return Effect.succeed({})
      }
    } as unknown as ProtocolClient.Session
    const { state, page, target } = yield* withPage(wire)
    Object.assign(target, { page })
    state.targets.set(wire, target)
    const writing = yield* Declare.declare(state, { _tag: "UserContext", context: page.context.id }, {
      _tag: "Intercept",
      patterns: [`${origin}/routed`],
      phases: ["request"]
    }).pipe(Effect.forkChild)
    yield* Deferred.await(firstSent)
    assert.isTrue(target.holdsWorkerScripts)
    page.context.proxy = {
      scheme: "http",
      server: "proxy.test:8080",
      bypass: [],
      credentials: { username: "proxy-user", password: Redacted.make("fixture-password") }
    }
    Obligations.register(Kit.handlers<State.Event>()).apply("Fetch.requestPaused", {
      requestId: "beacon",
      networkId: "beacon-network",
      frameId: "T1",
      resourceType: "Other",
      request: sent(`${origin}/beacon`).request
    }, { state, target, received: 0 })
    yield* state.buffer.flush
    assert.deepStrictEqual(target.proxyAuth?.get("beacon"), { networkId: "beacon-network", attempted: false })
    yield* Deferred.succeed(firstReply, undefined)
    yield* Fiber.join(writing)
  }).pipe(Effect.scoped))

describe("CDP interception write tracking", () => {
  it.effect("waits for renderer installation when another declaration keeps the first route active", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const enableReplies = yield* Deferred.make<void>()
        const rendererReply = yield* Deferred.make<void>()
        let enables = 0
        const wire = {
          ...session,
          start: () => Effect.succeed(Effect.succeed({})),
          send: Effect.fnUntraced(function*(command: Protocol.Command<string, unknown, unknown>) {
            if (command.method === "Fetch.enable") {
              enables++
              yield* Deferred.await(enableReplies)
            }
            if (command.method === "Runtime.evaluate") yield* Deferred.await(rendererReply)
            return {}
          })
        } as unknown as ProtocolClient.Session
        const { state, page, target } = yield* withPage(wire)
        Object.assign(target, { page })
        state.targets.set(wire, target)
        const scope = { _tag: "Page", page: page.id } as const
        const route = yield* Declare.declare(state, scope, {
          _tag: "Intercept",
          patterns: ["https://first.test/*"],
          phases: ["request"]
        }).pipe(Effect.forkChild)
        yield* drain
        const challenges = yield* Declare.declare(state, scope, { _tag: "Challenges" }).pipe(Effect.forkChild)
        yield* drain
        assert.strictEqual(enables, 2)
        yield* Deferred.succeed(enableReplies, undefined)
        yield* drain
        const routeBeforeRendererReply = route.pollUnsafe()
        yield* Deferred.succeed(rendererReply, undefined)
        yield* Fiber.join(route)
        yield* Fiber.join(challenges)
        assert.isUndefined(routeBeforeRendererReply)
      }).pipe(Effect.scoped)
    ))

  it.effect("does not resend stale patterns after Network.policyUpdated when superseded by another Fetch.enable", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const firstRendererReply = yield* Deferred.make<void>()
        const secondEnableReply = yield* Deferred.make<void>()
        const enabledAuthFlags: Array<boolean> = []
        let received = 0
        const wire = {
          ...session,
          start: () => Effect.succeed(Effect.succeed({})),
          sendSequenced: Effect.fnUntraced(function*(command: Protocol.Command<string, unknown, unknown>) {
            if (command.method === "Fetch.enable") {
              const params = command.params as { readonly handleAuthRequests?: boolean }
              enabledAuthFlags.push(Boolean(params.handleAuthRequests))
              if (enabledAuthFlags.length === 2) yield* Deferred.await(secondEnableReply)
            }
            if (command.method === "Runtime.evaluate" && enabledAuthFlags.length === 1) {
              yield* Deferred.await(firstRendererReply)
            }
            return { result: {}, received: ++received }
          })
        } as unknown as ProtocolClient.Session
        const { state, page, target } = yield* withPage(wire)
        Object.assign(target, { page })
        state.targets.set(wire, target)
        const scope = { _tag: "Page", page: page.id } as const
        const route = yield* Declare.declare(state, scope, {
          _tag: "Intercept",
          patterns: ["https://first.test/*"],
          phases: ["request"]
        }).pipe(Effect.forkChild)
        yield* drain
        assert.deepStrictEqual(enabledAuthFlags, [false])
        const challenges = yield* Declare.declare(state, scope, { _tag: "Challenges" }).pipe(Effect.forkChild)
        yield* drain
        assert.deepStrictEqual(enabledAuthFlags, [false, true])
        // Network.policyUpdated arrives after the first Fetch.enable reply while the second is in flight.
        target.policyUpdated = ++received
        yield* Deferred.succeed(firstRendererReply, undefined)
        yield* drain
        // The superseded first declaration must not resend stale patterns and must wait for the newer write.
        assert.deepStrictEqual(enabledAuthFlags, [false, true])
        assert.isUndefined(route.pollUnsafe())
        yield* Deferred.succeed(secondEnableReply, undefined)
        yield* Fiber.join(route)
        yield* Fiber.join(challenges)
        assert.deepStrictEqual(enabledAuthFlags, [false, true])
      }).pipe(Effect.scoped)
    ))

  it.effect("sends Fetch.disable when a route is released while its Fetch.enable is still in flight", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const enabling = yield* Deferred.make<void>()
        const enableReply = yield* Deferred.make<void>()
        const writes: Array<string> = []
        let enables = 0
        const wire = {
          ...session,
          start: () => Effect.succeed(Effect.succeed({})),
          send: Effect.fnUntraced(function*(command: Protocol.Command<string, unknown, unknown>) {
            if (
              command.method === "Fetch.enable" || command.method === "Fetch.disable" ||
              command.method === "Runtime.evaluate"
            ) {
              writes.push(command.method)
            }
            if (command.method === "Fetch.enable" && ++enables === 1) {
              yield* Deferred.succeed(enabling, undefined)
              yield* Deferred.await(enableReply)
            }
            return {}
          })
        } as unknown as ProtocolClient.Session
        const { state, page, target } = yield* withPage(wire)
        Object.assign(target, { page })
        state.targets.set(wire, target)
        const route = Declare.declare(state, { _tag: "Page", page: page.id }, {
          _tag: "Intercept",
          patterns: ["https://inflight.test/*"],
          phases: ["request"]
        })
        const routeScope = yield* Scope.make()
        const declaring = yield* route.pipe(Scope.provide(routeScope), Effect.forkChild)
        yield* Deferred.await(enabling)
        yield* Scope.close(routeScope, Exit.void)
        yield* drain
        assert.deepStrictEqual(writes, ["Fetch.enable", "Fetch.disable"])
        yield* Deferred.succeed(enableReply, undefined)
        yield* Fiber.join(declaring)
        assert.deepStrictEqual(writes, ["Fetch.enable", "Fetch.disable"])
        // Interception remains disabled after the stale Fetch.enable reply, so re-declaring re-installs it.
        yield* route
        assert.deepStrictEqual(writes, ["Fetch.enable", "Fetch.disable", "Fetch.enable", "Runtime.evaluate"])
      }).pipe(Effect.scoped)
    ))

  it.effect("resets target.intercepts when the latest Fetch.disable fails so later writes re-sync", () =>
    Effect.gen(function*() {
      const writes: Array<string> = []
      let failDisable = false
      const wire = {
        ...session,
        start: () => Effect.succeed(Effect.succeed({})),
        send: Effect.fnUntraced(function*(command: Protocol.Command<string, unknown, unknown>) {
          if (
            command.method === "Fetch.enable" || command.method === "Fetch.disable" ||
            command.method === "Runtime.evaluate"
          ) {
            writes.push(command.method)
          }
          if (command.method === "Fetch.disable" && failDisable) {
            failDisable = false
            return yield* Effect.fail(
              new Protocol.ProtocolError({
                reason: new Protocol.NoReply({ method: "Fetch.disable", timeout: Duration.zero })
              })
            )
          }
          return {}
        })
      } as unknown as ProtocolClient.Session
      const { state, page, target } = yield* withPage(wire)
      Object.assign(target, { page })
      state.targets.set(wire, target)
      const route = Declare.declare(state, { _tag: "Page", page: page.id }, {
        _tag: "Intercept",
        patterns: ["https://failed-disable.test/*"],
        phases: ["request"]
      })

      const first = yield* Scope.make()
      yield* route.pipe(Scope.provide(first))
      failDisable = true
      yield* Scope.close(first, Exit.void)
      assert.strictEqual(target.intercepts, "pending")
      yield* Declare.restoreContext(state, page.context)
      assert.notStrictEqual(target.intercepts, "pending")
      assert.deepStrictEqual(writes, ["Fetch.enable", "Runtime.evaluate", "Fetch.disable", "Fetch.disable"])

      writes.length = 0
      const second = yield* Scope.make()
      yield* route.pipe(Scope.provide(second))
      failDisable = true
      yield* Scope.close(second, Exit.void)
      assert.strictEqual(target.intercepts, "pending")
      yield* route
      assert.notStrictEqual(target.intercepts, "pending")
      assert.deepStrictEqual(writes, [
        "Fetch.enable",
        "Runtime.evaluate",
        "Fetch.disable",
        "Fetch.enable",
        "Runtime.evaluate"
      ])
    }).pipe(Effect.scoped, Effect.provideService(Logger.CurrentLoggers, new Set())))

  it.effect("waits for an in-flight same-key interception write to settle and retries if it fails", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const firstSent = yield* Deferred.make<void>()
        const firstReply = yield* Deferred.make<void>()
        const secondSent = yield* Deferred.make<void>()
        const secondReply = yield* Deferred.make<void>()
        let enables = 0
        const wire = {
          ...session,
          start: () => Effect.succeed(Effect.succeed({})),
          send: (command: Protocol.Command<string, unknown, unknown>) => {
            if (command.method !== "Fetch.enable") return Effect.succeed({})
            const attempt = ++enables
            if (attempt === 1) {
              return Deferred.succeed(firstSent, undefined).pipe(
                Effect.andThen(Deferred.await(firstReply)),
                Effect.andThen(Effect.fail(
                  new Protocol.ProtocolError({
                    reason: new Protocol.NoReply({ method: "Fetch.enable", timeout: Duration.zero })
                  })
                ))
              )
            }
            if (attempt === 2) {
              return Deferred.succeed(secondSent, undefined).pipe(
                Effect.andThen(Deferred.await(secondReply)),
                Effect.as({})
              )
            }
            return Effect.succeed({})
          }
        } as unknown as ProtocolClient.Session
        const { state, page, target } = yield* withPage(wire)
        Object.assign(target, { page })
        state.targets.set(wire, target)
        const challenge = Declare.declare(state, { _tag: "Page", page: page.id }, { _tag: "Challenges" })

        const first = yield* challenge.pipe(Effect.exit, Effect.forkChild)
        yield* Deferred.await(firstSent)
        const second = yield* challenge.pipe(Effect.forkChild)
        yield* drain
        assert.isUndefined(second.pollUnsafe())
        assert.strictEqual(enables, 1)

        yield* Deferred.succeed(firstReply, undefined)
        const firstExit = yield* Fiber.join(first)
        assert.isTrue(Exit.isFailure(firstExit))
        yield* Deferred.await(secondSent)
        assert.strictEqual(enables, 2)

        const third = yield* challenge.pipe(Effect.forkChild)
        yield* drain
        assert.isUndefined(third.pollUnsafe())
        assert.strictEqual(enables, 2)

        yield* Deferred.succeed(secondReply, undefined)
        yield* Fiber.join(second)
        yield* Fiber.join(third)
        assert.strictEqual(enables, 2)
      }).pipe(Effect.scoped)
    ))
})

describe("WebSocket handshake lifetime", () => {
  it.effect("releases only the terminated worker's pending WebSocket handshakes", () =>
    Effect.gen(function*() {
      const { state, page, target } = yield* withPage()
      const worker: State.TargetEntry = {
        ...target,
        page,
        kind: "worker",
        targetId: "worker",
        attachedBy: target,
        session: { ...session, key: "worker" as Protocol.SessionKey }
      }
      state.targets.set(worker.session, worker)
      const handlers = Network.register(Kit.handlers<State.Event>())
      for (const owner of [target, worker]) {
        handlers.apply("Network.webSocketCreated", {
          requestId: owner.targetId,
          url: `ws://localhost/${owner.targetId}`
        }, { state, target: owner, received: 0 })
      }
      Targets.ended(state, worker.session, new Protocol.SessionEnded({ why: "targetDestroyed" }))
      assert.deepStrictEqual([...state.webSocketUrls.keys()], [State.requestKey(target, target.targetId)])
    }).pipe(Effect.scoped))

  it.effect("retains every pending socket URL until its handshake is sent", () =>
    Effect.gen(function*() {
      const { state, target, facts } = yield* withPage()
      const handlers = Network.register(Kit.handlers<State.Event>())
      for (let i = 0; i < 501; i++) {
        handlers.apply("Network.webSocketCreated", { requestId: `socket-${i}`, url: `ws://localhost/${i}` }, {
          state,
          target,
          received: 0
        })
      }
      handlers.apply("Network.webSocketWillSendHandshakeRequest", {
        requestId: "socket-0",
        timestamp: 1,
        wallTime: 1,
        request: { headers: {} }
      }, { state, target, received: 0 })
      yield* state.buffer.flush
      const sent = facts.flatMap((fact) => fact._tag === "RequestSent" ? [fact.request.url] : [])
      assert.deepStrictEqual(sent, ["ws://localhost/0"])
    }).pipe(Effect.scoped))

  for (const first of ["Network.webSocketFrameError", "Network.webSocketClosed"]) {
    it.effect(`ends a handshake once after ${first}`, () =>
      Effect.gen(function*() {
        const { state, target, facts } = yield* withPage()
        const handlers = Network.register(Kit.handlers<State.Event>())
        const event = { state, target, received: 0 }
        handlers.apply("Network.webSocketCreated", { requestId: "socket", url: "ws://localhost/ws" }, event)
        handlers.apply("Network.webSocketWillSendHandshakeRequest", {
          requestId: "socket",
          timestamp: 1,
          wallTime: 1,
          request: { headers: {} }
        }, event)
        handlers.apply(first, { requestId: "socket", timestamp: 2, errorMessage: "refused" }, event)
        handlers.apply("Network.webSocketClosed", { requestId: "socket", timestamp: 3 }, event)
        handlers.apply("Network.webSocketHandshakeResponseReceived", {
          requestId: "socket",
          timestamp: 4,
          response: { status: 101, statusText: "Switching Protocols", headers: {} }
        }, event)
        yield* state.buffer.flush
        assert.deepStrictEqual(
          facts.filter((fact) => ["RequestFailed", "RequestFinished", "ResponseReceived"].includes(fact._tag)).map((
            fact
          ) => fact._tag),
          ["RequestFailed"]
        )
      }).pipe(Effect.scoped))
  }

  it.effect("dates WebSocket handshakes from params.wallTime and falls back to the host clock when invalid", () =>
    Effect.gen(function*() {
      const { state, target, facts } = yield* withPage()
      const handlers = Network.register(Kit.handlers<State.Event>())
      const event = { state, target, received: 0 }
      const before = Date.now()
      const cases = [
        ["valid", 1000.5],
        ["nan", Number.NaN],
        ["inf", Number.POSITIVE_INFINITY],
        ["out-of-range", 8.64e12 + 1]
      ] as const
      for (const [id, wallTime] of cases) {
        handlers.apply("Network.webSocketCreated", { requestId: id, url: `ws://localhost/${id}` }, event)
        handlers.apply("Network.webSocketWillSendHandshakeRequest", {
          requestId: id,
          timestamp: 1,
          wallTime,
          request: { headers: {} }
        }, event)
      }
      const after = Date.now()
      yield* state.buffer.flush
      const requests = facts.flatMap((fact) => fact._tag === "RequestSent" ? [fact.request] : [])
      assert.strictEqual(requests.length, cases.length)
      assert.strictEqual(requests[0]!.wallTime, 1_000_500)
      assert.strictEqual(state.requests.get(State.requestKey(target, "valid"))?.wallTime, 1_000_500)
      for (let i = 1; i < cases.length; i++) {
        const [id] = cases[i]!
        assert.isAtLeast(requests[i]!.wallTime, before, id)
        assert.isAtMost(requests[i]!.wallTime, after, id)
        assert.strictEqual(state.requests.get(State.requestKey(target, id))?.wallTime, requests[i]!.wallTime, id)
      }
    }).pipe(Effect.scoped))
})

it.effect("keeps Runtime.exceptionThrown stack only for error objects when CDP sends the exception value", () =>
  Effect.gen(function*() {
    const { facts, page, state, target } = yield* withPage()
    Object.assign(target, { page })
    const handlers = Evaluation.register(Kit.handlers<State.Event>())
    const frame = {
      functionName: "fail",
      scriptId: "1" as CdpRuntime.ScriptId,
      url: "https://example.test/app.js",
      lineNumber: 0,
      columnNumber: 4
    }
    const emit = (exceptionDetails: CdpRuntime.ExceptionDetails) =>
      handlers.apply("Runtime.exceptionThrown", {
        timestamp: 0 as CdpRuntime.Timestamp,
        exceptionDetails
      }, { state, target, received: 0 })

    const errorStack = "TypeError: boom\n    at fail (https://example.test/app.js:1:5)"
    const domExceptionStack = "AbortError: bad\n    at fail (https://example.test/app.js:1:5)"

    // Error object (multiline description) keeps V8's stack
    emit({
      exceptionId: 1,
      text: "Uncaught",
      lineNumber: 0,
      columnNumber: 4,
      stackTrace: { callFrames: [frame] },
      exception: { type: "object", subtype: "error", className: "TypeError", description: errorStack }
    })
    // DOMException with subtype: "error" keeps V8's stack
    emit({
      exceptionId: 2,
      text: "Uncaught",
      lineNumber: 0,
      columnNumber: 4,
      stackTrace: { callFrames: [frame] },
      exception: { type: "object", subtype: "error", className: "DOMException", description: domExceptionStack }
    })
    // Error object with single-line description (e.g., syntax error, no frames) has no stack
    emit({
      exceptionId: 3,
      text: "Uncaught",
      lineNumber: 0,
      columnNumber: 0,
      url: "https://example.test/bad.js",
      exception: {
        type: "object",
        subtype: "error",
        className: "SyntaxError",
        description: "SyntaxError: Unexpected token '}'"
      }
    })
    // Thrown multiline function has no stack, but preserves stackTrace
    emit({
      exceptionId: 4,
      text: "Uncaught",
      lineNumber: 0,
      columnNumber: 4,
      stackTrace: { callFrames: [frame] },
      exception: {
        type: "function",
        className: "Function",
        description: "function example() {\n  return 1\n}"
      }
    })
    // Thrown plain object (no error subtype) has no stack
    emit({
      exceptionId: 5,
      text: "Uncaught",
      lineNumber: 0,
      columnNumber: 4,
      stackTrace: { callFrames: [frame] },
      exception: { type: "object", className: "Object", description: "{\n  a: 1\n}" }
    })
    // Thrown primitive has no stack
    emit({
      exceptionId: 6,
      text: "Uncaught",
      lineNumber: 0,
      columnNumber: 4,
      stackTrace: { callFrames: [frame] },
      exception: { type: "string", value: "first\nsecond" }
    })
    // Missing exception object builds V8 stack from multiline text and callFrames
    emit({
      exceptionId: 7,
      text: "Uncaught Error: first\nsecond",
      lineNumber: 0,
      columnNumber: 4,
      stackTrace: { callFrames: [frame] }
    })
    // Missing exception object keeps a frame-like message line intact instead of truncating at "\n    at "
    emit({
      exceptionId: 8,
      text: "Uncaught Error: first\n    at fake\nlast",
      lineNumber: 0,
      columnNumber: 4,
      stackTrace: { callFrames: [frame] }
    })

    yield* state.buffer.flush
    const exceptions = facts
      .filter((fact) => fact._tag === "UncaughtException")
      .map((fact) => fact.exception)
    assert.strictEqual(exceptions.length, 8)
    assert.deepStrictEqual(exceptions[0]!.stack, Option.some(errorStack))
    assert.deepStrictEqual(exceptions[1]!.stack, Option.some(domExceptionStack))
    assert.deepStrictEqual(exceptions[2]!.stack, Option.none())
    assert.deepStrictEqual(exceptions[3]!.stack, Option.none())
    assert.deepStrictEqual(exceptions[3]!.stackTrace, [{
      functionName: "fail",
      url: Option.some(Url.Url.make("https://example.test/app.js")),
      line: 1,
      column: 5,
      scriptId: Option.some("1")
    }])
    assert.deepStrictEqual(exceptions[4]!.stack, Option.none())
    assert.deepStrictEqual(exceptions[5]!.stack, Option.none())
    assert.deepStrictEqual(
      exceptions[6]!.stack,
      Option.some("Error: first\nsecond\n    at fail (https://example.test/app.js:1:5)")
    )
    assert.strictEqual(exceptions[7]!.name, "Error")
    assert.strictEqual(exceptions[7]!.message, "first\n    at fake\nlast")
    assert.deepStrictEqual(
      exceptions[7]!.stack,
      Option.some("Error: first\n    at fake\nlast\n    at fail (https://example.test/app.js:1:5)")
    )
  }).pipe(Effect.scoped))

it.effect("separates Error message and stack boundaries across ownStack and repeated-tail shapes", () =>
  Effect.gen(function*() {
    const { facts, page, state, target } = yield* withPage()
    Object.assign(target, { page })
    const handlers = Evaluation.register(Kit.handlers<State.Event>())
    const shorten = (value: string): string => value.length > 100 ? `${value.slice(0, 50)}…${value.slice(-49)}` : value
    const emit = (
      exceptionId: number,
      description: string,
      properties: ReadonlyArray<CdpRuntime.PropertyPreview> = [],
      overflow = false,
      callFrames?: ReadonlyArray<CdpRuntime.CallFrame>
    ) =>
      handlers.apply("Runtime.exceptionThrown", {
        timestamp: 0 as CdpRuntime.Timestamp,
        exceptionDetails: {
          exceptionId,
          text: "Uncaught",
          lineNumber: 0,
          columnNumber: 0,
          ...(callFrames !== undefined ? { stackTrace: { callFrames } } : {}),
          exception: {
            type: "object",
            subtype: "error",
            className: "Error",
            description,
            preview: { type: "object", subtype: "error", description, overflow, properties }
          }
        }
      }, { state, target, received: 0 })
    const callFrame = (
      functionName: string,
      url: string,
      line: number,
      column: number
    ): CdpRuntime.CallFrame => ({
      functionName,
      scriptId: "1" as CdpRuntime.ScriptId,
      url,
      lineNumber: line - 1,
      columnNumber: column - 1
    })

    const location = `https://example.test/${"scripts/".repeat(10)}app.js:1:2`
    const loadMessage = `failed to load ${location}`
    const loadDescription = `Error: ${loadMessage}\n    at ${location}`
    const longFrameMessage = `${"a".repeat(60)}\n    at fake\n${"b".repeat(60)}`
    const dupFrame = `\n    at ${location}`
    const dupDescription = `Error: ${loadMessage}${dupFrame}${dupFrame}\n    at outer (a.js:1:1)`
    const shortTailStack = `Error: ${"x".repeat(80)}\n    at real (a.js:1:1)`
    const repeatedIdenticalFrames = `\n    at rec (https://example.test/app.js:1:1)`
    const longWrappedFrame = `${"a".repeat(60)}\n    at foo (https://example.test/scripts/scripts/app.js:1:1)`
    const wrappedLocation = `wrapped:\n    at ${location}`
    const longWrappedLocation = `${"a".repeat(60)}\n    at ${location}`
    const shortWrappedLocation = "wrapped:\n    at a.js:1:2"
    const firstLine99 = "a".repeat(50) + location.slice(-49)
    const message99 = `${firstLine99}\n    at ${location}`
    const firstLine100 = `${"a".repeat(50)}X${location.slice(-49)}`
    const message100 = `${firstLine100}\n    at ${location}`
    const literal100Ellipsis = `${"a".repeat(50)}…${"b".repeat(49)}`
    const firstLine101 = `${"a".repeat(50)}XX${location.slice(-49)}`
    const message101 = `${firstLine101}\n    at ${location}`
    const stackUrlPrefix = `https://example.test/${"p".repeat(16)}`
    const stackUrlSuffix = `${"b".repeat(45)}:1:2`
    const nonEllipsisFrame = `${stackUrlPrefix}X${stackUrlSuffix}`
    const ellipsisFrame = `${stackUrlPrefix}…${stackUrlSuffix}`
    const longPrefixStack = `Error\n    at ${stackUrlPrefix}123456\n    at ${nonEllipsisFrame}`
    const literal100Stack = `Error\n    at ${ellipsisFrame}`
    const prefixTopUrl = `https://example.test/${"scripts/".repeat(10)}app.js`
    const prefixTopFrame = `    at f (${prefixTopUrl}:1:2)`
    const prefixOwnStack = `Error\n${prefixTopFrame}\n    at outer (https://example.test/app.js:2:1)`
    const prefixDupFirstLine = `${"a".repeat(52)}${prefixTopFrame.slice(-49)}`
    const prefixDupMessage = `${prefixDupFirstLine}\n${prefixTopFrame}`
    const prefixTrailPad = "z".repeat(49)
    const prefixTrailFirstLine = `${"a".repeat(52)}${prefixTrailPad}`
    const prefixTrailMessage = `${prefixTrailFirstLine}\n${prefixTopFrame}\n${prefixTrailPad}`
    const suffixTopFrame = "    at f (x:1:1)"
    const inherited100 = "x".repeat(100)
    const inheritedRepeated = `${"x".repeat(60)}\n    at fake`
    const repeatedTopFrame = "    at f (test.js:1:12)"
    const suffixMsg = `${"z".repeat(60)}${"\n    at a".repeat(6)}`
    const suffixMsgTopUrl = "https://example.test/abc"
    const suffixMsgTopFrame = `    at f (${suffixMsgTopUrl}:1:1)`
    const suffixNonShortTail = "\n    at extra: foo\n    at f (https://ab.test:1:1)"

    // 1. Shortened own message ending in stack location, shortened ownStack with `at >= 0`
    emit(1, loadDescription, [
      { name: "message", type: "string", value: shorten(loadMessage) },
      { name: "stack", type: "string", value: shorten(`Error\n    at ${location}`) }
    ])
    // 2. Same description, shortened ownStack with `at < 0` in prefix
    emit(2, loadDescription, [
      { name: "message", type: "string", value: shorten(loadMessage) },
      { name: "stack", type: "string", value: shorten(`Error: ${"x".repeat(60)}\n    at ${location}`) }
    ])
    // 3. Same description, ownStack omitted (overflowed preview)
    emit(3, loadDescription, [
      { name: "message", type: "string", value: shorten(loadMessage) }
    ], true)
    // 4. Long message with `\n    at fake\n`, rewritten stack without frames
    emit(4, `Error: ${longFrameMessage}`, [
      { name: "message", type: "string", value: shorten(longFrameMessage) },
      { name: "stack", type: "string", value: "Custom: trace" }
    ])
    // 5. Long message with `\n    at fake\n`, exact rewritten stack with frame
    emit(5, `Error: ${longFrameMessage}\n    at real (a.js:1:1)`, [
      { name: "message", type: "string", value: shorten(longFrameMessage) },
      { name: "stack", type: "string", value: "Error\n    at real (a.js:1:1)" }
    ])
    // 6. Long message with `\n    at fake\n`, non-string primitive ownStack
    emit(6, `Error: ${longFrameMessage}`, [
      { name: "message", type: "string", value: shorten(longFrameMessage) },
      { name: "stack", type: "number", value: "123" }
    ])
    // 7. Long message with `\n    at fake\n`, shortened ownStack with no frames
    emit(7, `Error: ${longFrameMessage}`, [
      { name: "message", type: "string", value: shorten(longFrameMessage) },
      { name: "stack", type: "string", value: shorten(`Custom: ${"z".repeat(120)}`) }
    ])
    // 8. Rewritten stack with duplicated identical top frames matching message suffix
    emit(8, dupDescription, [
      { name: "message", type: "string", value: shorten(loadMessage) },
      { name: "stack", type: "string", value: shorten(`Error${dupFrame}${dupFrame}\n    at outer (a.js:1:1)`) }
    ])
    // 9. Inherited multiline message, shortened ownStack (`Prefix` + repeated-tail)
    emit(
      9,
      "E: first\n    at fake\nlast\n    at fake\nlast\n    at real (https://example.test/app.js:1:1)\n    at outer (https://example.test/app.js:2:1)",
      [
        {
          name: "stack",
          type: "string",
          value: shorten(
            "E: first\n    at fake\nlast\n    at real (https://example.test/app.js:1:1)\n    at outer (https://example.test/app.js:2:1)"
          )
        }
      ]
    )
    // 10. Long inherited multiline message, shortened ownStack with `at < 0`
    const longInherited = `${"a".repeat(60)}\n    at fake\nlast`
    emit(10, `E: ${longInherited}\n    at fake\nlast\n    at real (https://example.test/app.js:1:1)`, [
      {
        name: "stack",
        type: "string",
        value: shorten(`E: ${longInherited}\n    at real (https://example.test/app.js:1:1)`)
      }
    ])
    // 11. Inherited multiline message, exact rewritten stack
    emit(11, "E: first\n    at fake\nlast\n    at real (a.js:1:1)", [
      { name: "stack", type: "string", value: "E\n    at real (a.js:1:1)" }
    ])
    // 12. Inherited multiline message, rewritten stack without frames
    emit(12, "E: first\n    at fake\nlast", [
      { name: "stack", type: "string", value: "Custom: trace" }
    ])
    // 13. DOMException / overflowed preview (no own message or stack) with repeated tail
    emit(13, "AbortError: first\n    at fake\nlast\n    at fake\nlast\n    at real (a.js:1:1)", [], true)
    // 14. Recursive stack with 3 identical top frames and inherited message (frames must not be absorbed)
    emit(
      14,
      `E: boom${repeatedIdenticalFrames}${repeatedIdenticalFrames}${repeatedIdenticalFrames}\n    at outer (a.js:2:1)`,
      [],
      true
    )
    // 15. Shortened ownStack whose short frame tail lies inside stackSuffix (`!description.endsWith(stackSuffix)`)
    emit(15, "E: first\n    at fake\nlast\n    at real (a.js:1:1)", [
      { name: "stack", type: "string", value: shorten(shortTailStack) }
    ])
    // 16. 2 identical recursive top frames (`rec(1)`) with shortened ownStack (`header = "Error"`)
    emit(
      16,
      `E: boom${repeatedIdenticalFrames}${repeatedIdenticalFrames}\n    at outer (https://example.test/app.js:2:1)`,
      [
        {
          name: "stack",
          type: "string",
          value: shorten(
            `Error${repeatedIdenticalFrames}${repeatedIdenticalFrames}\n    at outer (https://example.test/app.js:2:1)`
          )
        }
      ]
    )
    // 17. 2 identical recursive top frames (`rec(1)`) with callFrames and matching ownStack header
    emit(
      17,
      `E: boom${repeatedIdenticalFrames}${repeatedIdenticalFrames}\n    at outer (https://example.test/app.js:2:1)`,
      [
        {
          name: "stack",
          type: "string",
          value: shorten(
            `E: boom${repeatedIdenticalFrames}${repeatedIdenticalFrames}\n    at outer (https://example.test/app.js:2:1)`
          )
        }
      ],
      false,
      [
        callFrame("rec", "https://example.test/app.js", 1, 1),
        callFrame("rec", "https://example.test/app.js", 1, 1),
        callFrame("outer", "https://example.test/app.js", 2, 1)
      ]
    )
    // 18. 2 identical recursive top frames (`rec(1)`) with overflowed preview and no callFrames
    emit(
      18,
      `E: boom${repeatedIdenticalFrames}${repeatedIdenticalFrames}\n    at outer (https://example.test/app.js:2:1)`,
      [],
      true
    )
    // 19. Mutual recursion (`a -> b -> a -> b`) with callFrames
    emit(
      19,
      "E: boom\n    at a (https://example.test/app.js:1:1)\n    at b (https://example.test/app.js:2:1)\n    at a (https://example.test/app.js:1:1)\n    at b (https://example.test/app.js:2:1)\n    at top (https://example.test/app.js:3:1)",
      [],
      true,
      [
        callFrame("a", "https://example.test/app.js", 1, 1),
        callFrame("b", "https://example.test/app.js", 2, 1),
        callFrame("a", "https://example.test/app.js", 1, 1),
        callFrame("b", "https://example.test/app.js", 2, 1),
        callFrame("top", "https://example.test/app.js", 3, 1)
      ]
    )
    // 20. Native-interleaved recursion (`Array.forEach (<anonymous>)`) with callFrames
    emit(
      20,
      "E: boom\n    at rec (https://example.test/app.js:1:1)\n    at Array.forEach (<anonymous>)\n    at rec (https://example.test/app.js:1:1)\n    at Array.forEach (<anonymous>)\n    at top (https://example.test/app.js:3:1)",
      [],
      true,
      [
        callFrame("rec", "https://example.test/app.js", 1, 1),
        callFrame("rec", "https://example.test/app.js", 1, 1),
        callFrame("top", "https://example.test/app.js", 3, 1)
      ]
    )
    // 21. `Error.stackTraceLimit`-truncated recursion (`callFrames` longer than `description`'s frames)
    emit(
      21,
      `E: boom${repeatedIdenticalFrames}${repeatedIdenticalFrames}`,
      [],
      true,
      [
        callFrame("rec", "https://example.test/app.js", 1, 1),
        callFrame("rec", "https://example.test/app.js", 1, 1),
        callFrame("rec", "https://example.test/app.js", 1, 1),
        callFrame("rec", "https://example.test/app.js", 1, 1),
        callFrame("top", "https://example.test/app.js", 3, 1)
      ]
    )
    // 22-25. Non-string own `stack` previews: object, null, function, and accessor
    emit(22, "E: first\n    at fake\nlast", [
      { name: "stack", type: "object", value: "Object" }
    ])
    emit(23, "E: first\n    at fake\nlast", [
      { name: "stack", type: "object", subtype: "null", value: "null" }
    ])
    emit(24, "E: first\n    at fake\nlast", [
      { name: "stack", type: "function", value: "" }
    ])
    emit(25, "E: first\n    at fake\nlast", [
      { name: "stack", type: "accessor" }
    ])
    // 26. Long own message ending in stack location + 2 identical frames, shortened ownStack (`at < 0`, mismatched headerPrefix)
    emit(26, dupDescription, [
      { name: "message", type: "string", value: shorten(loadMessage) },
      {
        name: "stack",
        type: "string",
        value: shorten(`Error: ${"x".repeat(60)}${dupFrame}${dupFrame}\n    at outer (a.js:1:1)`)
      }
    ])
    // 27. Long own message ending in stack location + 2 identical frames, overflowed ownStack (no callFrames)
    emit(27, dupDescription, [
      { name: "message", type: "string", value: shorten(loadMessage) }
    ], true)
    // 28. Overflowed DOMException/own message ending in `"\n    at fake"` (no `\nlast`), with callFrames
    emit(
      28,
      "AbortError: first\n    at fake\n    at fake\n    at real (a.js:1:1)",
      [],
      true,
      [callFrame("real", "a.js", 1, 1)]
    )
    // 29. Overflowed message with wrapped frame `"wrapped:\n    at foo (a.js:1:1)"` with callFrames
    emit(
      29,
      "Error: wrapped:\n    at foo (a.js:1:1)\n    at foo (a.js:1:1)\n    at real (a.js:2:1)",
      [],
      true,
      [callFrame("real", "a.js", 2, 1)]
    )
    // 30. Long wrapped frame in own message (shortened message, overflowed stack, no callFrames)
    emit(
      30,
      `Error: ${longWrappedFrame}\n    at foo (https://example.test/scripts/scripts/app.js:1:1)\n    at real (a.js:2:1)`,
      [{ name: "message", type: "string", value: shorten(longWrappedFrame) }],
      true
    )
    // 31. Inherited message `"first\n    at fake\n    at fake"` with standard V8 ownStack (`"Error\n    at ..."`)
    emit(
      31,
      "E: first\n    at fake\n    at fake\n    at real (https://example.test/app.js:1:1)\n    at outer (https://example.test/app.js:2:1)",
      [
        {
          name: "stack",
          type: "string",
          value: shorten(
            "Error\n    at real (https://example.test/app.js:1:1)\n    at outer (https://example.test/app.js:2:1)"
          )
        }
      ]
    )
    // 32. Long wrapped frame in own message with callFrames
    emit(
      32,
      `Error: ${longWrappedFrame}\n    at foo (https://example.test/scripts/scripts/app.js:1:1)\n    at real (a.js:2:1)`,
      [{ name: "message", type: "string", value: shorten(longWrappedFrame) }],
      true,
      [callFrame("real", "a.js", 2, 1)]
    )
    // 33. Overflowed DOMException/own message ending in `"\n    at fake"` (no `\nlast`), without callFrames
    emit(
      33,
      "AbortError: first\n    at fake\n    at fake\n    at real (a.js:1:1)",
      [],
      true
    )
    // 34. Wire-ambiguous: inherited message ending in formatted location, shortened ownStack (`Prefix` stops before second frame) and unmatched callFrames -> splits at first frame
    emit(
      34,
      `E: ${wrappedLocation}\n    at ${location}\n    at copied (https://example.test/app.js:1:20)`,
      [
        {
          name: "stack",
          type: "string",
          value: shorten(`Error: ${wrappedLocation}\n    at copied (https://example.test/app.js:1:20)`)
        }
      ],
      false,
      [callFrame("origin", "https://example.test/app.js", 1, 5)]
    )
    // 35. Wire-ambiguous: long-first-line inherited message ending in formatted location, shortened ownStack (`Unknown`, headerPrefix) and unmatched callFrames -> splits at first frame
    emit(
      35,
      `E: ${longWrappedLocation}\n    at ${location}\n    at copied (https://example.test/app.js:1:20)`,
      [
        {
          name: "stack",
          type: "string",
          value: shorten(`Error: ${longWrappedLocation}\n    at copied (https://example.test/app.js:1:20)`)
        }
      ],
      false,
      [callFrame("origin", "https://example.test/app.js", 1, 5)]
    )
    // 36. Wire-ambiguous: inherited message ending in formatted location, empty-name shortened ownStack (`Prefix` stops before second frame) and unmatched callFrames -> splits at first frame
    emit(
      36,
      `E: ${wrappedLocation}\n    at ${location}\n    at copied (https://example.test/app.js:1:20)`,
      [
        {
          name: "stack",
          type: "string",
          value: shorten(`${wrappedLocation}\n    at copied (https://example.test/app.js:1:20)`)
        }
      ],
      false,
      [callFrame("origin", "https://example.test/app.js", 1, 5)]
    )
    // 37. Recursive `rec(1)` with matching ownStack header (`"Error: boom"`) and description frames matching a trailing suffix of callFrames
    emit(
      37,
      `E: boom${repeatedIdenticalFrames}${repeatedIdenticalFrames}\n    at top (https://example.test/app.js:3:1)`,
      [
        {
          name: "stack",
          type: "string",
          value: shorten(
            `Error: boom${repeatedIdenticalFrames}${repeatedIdenticalFrames}\n    at top (https://example.test/app.js:3:1)`
          )
        }
      ],
      false,
      [
        callFrame("leaf", "https://example.test/app.js", 4, 1),
        callFrame("rec", "https://example.test/app.js", 1, 1),
        callFrame("rec", "https://example.test/app.js", 1, 1),
        callFrame("top", "https://example.test/app.js", 3, 1)
      ]
    )
    // 38. Recursive `rec(1)` captured in a helper that returns before throw (shortened ownStack header `"Error: boom"`, unmatched callFrames)
    emit(
      38,
      `E: boom${repeatedIdenticalFrames}${repeatedIdenticalFrames}\n    at top (https://example.test/app.js:3:1)`,
      [
        {
          name: "stack",
          type: "string",
          value: shorten(
            `Error: boom${repeatedIdenticalFrames}${repeatedIdenticalFrames}\n    at top (https://example.test/app.js:3:1)`
          )
        }
      ],
      false,
      [callFrame("origin", "https://example.test/app.js", 9, 1)]
    )
    // 39. Inherited `wrappedLocation` with matched callFrames (`realFramesStart` preserves full message)
    emit(
      39,
      `E: ${wrappedLocation}\n    at ${location}\n    at copied (https://example.test/app.js:1:20)`,
      [
        {
          name: "stack",
          type: "string",
          value: shorten(`Error: ${wrappedLocation}\n    at copied (https://example.test/app.js:1:20)`)
        }
      ],
      false,
      [callFrame("copied", "https://example.test/app.js", 1, 20)]
    )
    // 40. Inherited location message with unshortened (`<= 100`-char) copied stack (`Exact` preserves full message)
    emit(
      40,
      `E: ${shortWrappedLocation}\n    at a.js:1:2\n    at copied (a.js:2:1)`,
      [
        {
          name: "stack",
          type: "string",
          value: `Error: ${shortWrappedLocation}\n    at copied (a.js:2:1)`
        }
      ],
      false,
      [callFrame("origin", "https://example.test/app.js", 1, 5)]
    )
    // 41. Inherited location message with shortened copied stack whose first 50 preview chars cross into the second frame line (`Prefix` preserves full message)
    emit(
      41,
      `E: ${shortWrappedLocation}\n    at a.js:1:2\n    at copied (${location})`,
      [
        {
          name: "stack",
          type: "string",
          value: shorten(`Error: ${shortWrappedLocation}\n    at copied (${location})`)
        }
      ],
      false,
      [callFrame("origin", "https://example.test/app.js", 1, 5)]
    )
    // 42. Shortened own message with 99-char first line ending in `location.slice(-49)` (cannot produce shortened preview; preserves full message)
    emit(
      42,
      `Error: ${message99}\n    at ${location}\n    at copied (https://example.test/app.js:1:20)`,
      [
        { name: "message", type: "string", value: shorten(message99) },
        {
          name: "stack",
          type: "string",
          value: shorten(`Error: ${message99}\n    at copied (https://example.test/app.js:1:20)`)
        }
      ],
      false,
      [callFrame("origin", "https://example.test/app.js", 1, 5)]
    )
    // 43. Shortened own message with 100-char non-ellipsis first line ending in `location.slice(-49)` (cannot produce shortened preview; preserves full message)
    emit(
      43,
      `Error: ${message100}\n    at ${location}\n    at copied (https://example.test/app.js:1:20)`,
      [
        { name: "message", type: "string", value: shorten(message100) },
        {
          name: "stack",
          type: "string",
          value: shorten(`Error: ${message100}\n    at copied (https://example.test/app.js:1:20)`)
        }
      ],
      false,
      [callFrame("origin", "https://example.test/app.js", 1, 5)]
    )
    // 44. Literal 100-char own message with `"…"` at index 50 (with stack) preserves full 100-char message
    emit(
      44,
      `Error: ${literal100Ellipsis}\n    at origin (https://example.test/app.js:1:5)`,
      [
        { name: "message", type: "string", value: literal100Ellipsis },
        {
          name: "stack",
          type: "string",
          value: shorten(`Error: ${literal100Ellipsis}\n    at origin (https://example.test/app.js:1:5)`)
        }
      ],
      false,
      [callFrame("origin", "https://example.test/app.js", 1, 5)]
    )
    // 45. Literal 100-char own message with `"…"` at index 50 (`Exact` non-frame stack) preserves full 100-char message
    emit(
      45,
      `Error: ${literal100Ellipsis}`,
      [
        { name: "message", type: "string", value: literal100Ellipsis },
        { name: "stack", type: "string", value: "Custom: trace" }
      ]
    )
    // 46. Shortened own message with 101-char first line ending in `location.slice(-49)` and unmatched copied stack (wire-ambiguous: cuts at first frame line)
    emit(
      46,
      `Error: ${message101}\n    at ${location}\n    at copied (https://example.test/app.js:1:20)`,
      [
        { name: "message", type: "string", value: shorten(message101) },
        {
          name: "stack",
          type: "string",
          value: shorten(`Error: ${message101}\n    at copied (https://example.test/app.js:1:20)`)
        }
      ],
      false,
      [callFrame("origin", "https://example.test/app.js", 1, 5)]
    )
    // 47. `stackHint` `Prefix` exact 100-char boundary: rejects non-ellipsis frame at `maxIndex`
    emit(
      47,
      `E: boom\n    at ${stackUrlPrefix}123456\n    at ${nonEllipsisFrame}`,
      [{ name: "stack", type: "string", value: shorten(longPrefixStack) }],
      false,
      [callFrame("", `${stackUrlPrefix}X${"b".repeat(45)}`, 1, 2)]
    )
    // 48. `stackHint` `Prefix` exact 100-char boundary: accepts literal 100-char `ownStack` with `"…"` at index 50
    emit(
      48,
      `E: first\n    at fake\nlast\n    at ${ellipsisFrame}`,
      [{ name: "stack", type: "string", value: literal100Stack }]
    )
    // 49. `stackHint` `Prefix` exact 100-char boundary in `messageAt`: accepts literal 100-char `ownStack` with `"…"` at index 50
    emit(
      49,
      `Error: first\n    at fake\nlast\n    at ${ellipsisFrame}`,
      [
        { name: "message", type: "string", value: "first\n    at fake\nlast" },
        { name: "stack", type: "string", value: literal100Stack }
      ]
    )
    // 50. `Prefix` stack hint with matching `callFrames` and duplicated real top frame in shortened `e.message` -> preserves full message
    emit(
      50,
      `Error: ${prefixDupMessage}\n${prefixTopFrame}\n    at outer (https://example.test/app.js:2:1)`,
      [
        { name: "message", type: "string", value: shorten(prefixDupMessage) },
        { name: "stack", type: "string", value: shorten(prefixOwnStack) }
      ],
      false,
      [
        callFrame("f", prefixTopUrl, 1, 2),
        callFrame("outer", "https://example.test/app.js", 2, 1)
      ]
    )
    // 51. `Prefix` stack hint with matching `callFrames` and non-frame trailing line after `Prefix`-matching line -> preserves full message
    emit(
      51,
      `Error: ${prefixTrailMessage}\n${prefixTopFrame}\n    at outer (https://example.test/app.js:2:1)`,
      [
        { name: "message", type: "string", value: shorten(prefixTrailMessage) },
        { name: "stack", type: "string", value: shorten(prefixOwnStack) }
      ],
      false,
      [
        callFrame("f", prefixTopUrl, 1, 2),
        callFrame("outer", "https://example.test/app.js", 2, 1)
      ]
    )
    // 52. `Prefix` stack hint with unmatched `callFrames` for the duplicated top-frame payload -> fallback loop still cuts at `firstFrame`
    emit(
      52,
      `Error: ${prefixDupMessage}\n${prefixTopFrame}\n    at outer (https://example.test/app.js:2:1)`,
      [
        { name: "message", type: "string", value: shorten(prefixDupMessage) },
        { name: "stack", type: "string", value: shorten(prefixOwnStack) }
      ],
      false,
      [callFrame("origin", "https://example.test/app.js", 9, 1)]
    )
    // 53. `Unknown` stack hint with `"\n    at extra"` visible in `stackSuffix` and `callFrames` matching only `topFrame` -> preserves inherited 100-char message
    emit(
      53,
      `E: ${inherited100}\n    at extra\n${suffixTopFrame}`,
      [{ name: "stack", type: "string", value: shorten(`${inherited100}\n    at extra\n${suffixTopFrame}`) }],
      false,
      [callFrame("f", "x", 1, 1)]
    )
    // 54. `Unknown` stack hint with duplicated `"\n    at e1\n    at e1"` visible in `stackSuffix` -> half-split honors `maxIndex`
    emit(
      54,
      `E: ${inherited100}\n    at e1\n    at e1\n${suffixTopFrame}`,
      [{ name: "stack", type: "string", value: shorten(`${inherited100}\n    at e1\n    at e1\n${suffixTopFrame}`) }],
      false,
      [callFrame("f", "x", 1, 1)]
    )
    // 55. `Unknown` stack hint with repeated-tail inherited message and `"\n    at fake\n    at extra"` visible in `stackSuffix` -> rejects `realStart` past `maxIndex` and splits at the second `"\n    at fake"`
    emit(
      55,
      `E: ${inheritedRepeated}\n    at fake\n    at extra\n${repeatedTopFrame}`,
      [
        {
          name: "stack",
          type: "string",
          value: shorten(`Error: ${inheritedRepeated}\n    at extra\n${repeatedTopFrame}`)
        }
      ],
      false,
      [callFrame("f", "test.js", 1, 12)]
    )
    // 56. `messageAt` with shortened own message and `Unknown` `maxIndex` before `realStart` -> preserves exact 114-char message
    emit(
      56,
      `Error: ${suffixMsg}\n    at a\n${suffixMsgTopFrame}`,
      [
        { name: "message", type: "string", value: shorten(suffixMsg) },
        { name: "stack", type: "string", value: shorten(`${"z".repeat(60)}\n    at a\n${suffixMsgTopFrame}`) }
      ],
      false,
      [callFrame("f", suffixMsgTopUrl, 1, 1)]
    )
    // 57. `messageAt` with non-shortened own message (`suffix === undefined`) rejects a boundary past `Unknown` `maxIndex`
    emit(
      57,
      `A: B${suffixNonShortTail}`,
      [
        { name: "message", type: "string", value: "foo" },
        { name: "stack", type: "string", value: shorten(`${"x".repeat(60)}${suffixNonShortTail}`) }
      ]
    )
    // 58. `messageAt` with non-shortened own message (`suffix === undefined`) accepts the boundary at `Unknown` `maxIndex`
    emit(
      58,
      `A: B: foo${suffixNonShortTail}`,
      [
        { name: "message", type: "string", value: "foo" },
        { name: "stack", type: "string", value: shorten(`${"x".repeat(60)}${suffixNonShortTail}`) }
      ]
    )
    // 59. `stackHint` with `at >= 0` in `stackPrefix` and `!description.endsWith(stackSuffix)` does not treat frames as absent
    emit(
      59,
      "E: boom\n    at real (a.js:1:1)",
      [{ name: "stack", type: "string", value: shorten(`Error\n    at foo (${"a".repeat(100)}.js:1:1)`) }]
    )

    yield* state.buffer.flush
    const exceptions = facts
      .filter((fact) => fact._tag === "UncaughtException")
      .map((fact) => [fact.exception.name, fact.exception.message, Option.isSome(fact.exception.stack)] as const)

    assert.deepStrictEqual(exceptions, [
      ["Error", loadMessage, true],
      ["Error", loadMessage, true],
      ["Error", loadMessage, true],
      ["Error", longFrameMessage, false],
      ["Error", longFrameMessage, true],
      ["Error", longFrameMessage, false],
      ["Error", longFrameMessage, false],
      ["Error", loadMessage, true],
      ["E", "first\n    at fake\nlast", true],
      ["E", longInherited, true],
      ["E", "first\n    at fake\nlast", true],
      ["E", "first\n    at fake\nlast", false],
      ["AbortError", "first\n    at fake\nlast", true],
      ["E", "boom", true],
      ["E", "first\n    at fake\nlast", true],
      ["E", "boom", true],
      ["E", "boom", true],
      ["E", "boom", true],
      ["E", "boom", true],
      ["E", "boom", true],
      ["E", "boom", true],
      ["E", "first\n    at fake\nlast", false],
      ["E", "first\n    at fake\nlast", false],
      ["E", "first\n    at fake\nlast", false],
      ["E", "first\n    at fake\nlast", false],
      ["Error", loadMessage, true],
      ["Error", loadMessage, true],
      ["AbortError", "first\n    at fake", true],
      ["Error", "wrapped:\n    at foo (a.js:1:1)", true],
      ["Error", longWrappedFrame, true],
      ["E", "first\n    at fake\n    at fake", true],
      ["Error", longWrappedFrame, true],
      ["AbortError", "first\n    at fake", true],
      ["E", "wrapped:", true],
      ["E", "a".repeat(60), true],
      ["E", "wrapped:", true],
      ["E", "boom", true],
      ["E", "boom", true],
      ["E", wrappedLocation, true],
      ["E", shortWrappedLocation, true],
      ["E", shortWrappedLocation, true],
      ["Error", message99, true],
      ["Error", message100, true],
      ["Error", literal100Ellipsis, true],
      ["Error", literal100Ellipsis, false],
      ["Error", firstLine101, true],
      ["E", "boom", true],
      ["E", "first\n    at fake\nlast", true],
      ["Error", "first\n    at fake\nlast", true],
      ["Error", prefixDupMessage, true],
      ["Error", prefixTrailMessage, true],
      ["Error", prefixDupFirstLine, true],
      ["E", inherited100, true],
      ["E", inherited100, true],
      ["E", inheritedRepeated, true],
      ["Error", suffixMsg, true],
      ["A: B", "foo", true],
      ["A: B", "foo", true],
      ["E", "boom", true]
    ])
  }).pipe(Effect.scoped))

describe("Pending attribution queue and hop adoption", () => {
  const allowIntercept = (state: State.State, page: State.PageEntry) =>
    state.registry.add({ _tag: "UserContext", context: page.context.id }, {
      _tag: "Intercept",
      patterns: ["*"],
      phases: ["request"]
    }, state.ids.registration())

  const pause = (
    requestId: string,
    url: string,
    options?: { readonly networkId?: string; readonly redirectedRequestId?: string }
  ) => ({
    requestId,
    networkId: options?.networkId ?? "R1",
    frameId: "T1",
    resourceType: "Fetch",
    request: { url, method: "GET", headers: { Accept: "*/*" } },
    ...(options?.redirectedRequestId === undefined ? {} : { redirectedRequestId: options.redirectedRequestId })
  })

  it.effect("queues and adopts multi-hop chained early pauses for hops 0+1 and hops 1+2", () =>
    Effect.gen(function*() {
      const { state, page, target, facts } = yield* withPage()
      Object.assign(target, { page })
      allowIntercept(state, page)
      const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
      const ev = { state, target, received: 0 }

      // Case A: hop 0 and hop 1 both paused before hop 0's Network.requestWillBeSent.
      handlers.apply("Fetch.requestPaused", pause("f0", `${origin}/hop0`, { networkId: "C1" }), ev)
      handlers.apply(
        "Fetch.requestPaused",
        pause("f1", `${origin}/hop1`, { networkId: "C1", redirectedRequestId: "f0" }),
        ev
      )
      const queue1 = state.pendingAttribution.get(State.requestKey(target, "C1"))
      assert.strictEqual(queue1?.length, 2)
      const hop0Issued = queue1![0]!.hop!
      const hop1Issued = queue1![1]!.hop!
      assert.isDefined(queue1![0]!.request)
      assert.isUndefined(queue1![1]!.request)

      handlers.apply("Network.requestWillBeSent", { ...sent(`${origin}/hop0`), requestId: "C1" }, ev)
      assert.strictEqual(state.pendingAttribution.get(State.requestKey(target, "C1"))?.length, 1)
      handlers.apply(
        "Network.requestWillBeSent",
        {
          ...sent(`${origin}/hop1`, { from: "/hop0", location: `${origin}/hop1`, hasExtraInfo: false }),
          requestId: "C1"
        },
        ev
      )
      assert.isUndefined(state.pendingAttribution.get(State.requestKey(target, "C1")))

      // Case B: hop 1 and hop 2 both paused early after hop 0's Network.requestWillBeSent.
      handlers.apply("Network.requestWillBeSent", { ...sent(`${origin}/b0`), requestId: "C2" }, ev)
      handlers.apply("Fetch.requestPaused", pause("b0", `${origin}/b0`, { networkId: "C2" }), ev)
      handlers.apply(
        "Fetch.requestPaused",
        pause("b1", `${origin}/b1`, { networkId: "C2", redirectedRequestId: "b0" }),
        ev
      )
      handlers.apply(
        "Fetch.requestPaused",
        pause("b2", `${origin}/b2`, { networkId: "C2", redirectedRequestId: "b1" }),
        ev
      )
      const queue2 = state.pendingAttribution.get(State.requestKey(target, "C2"))
      assert.strictEqual(queue2?.length, 2)
      const b1Issued = queue2![0]!.hop!
      const b2Issued = queue2![1]!.hop!

      handlers.apply(
        "Network.requestWillBeSent",
        {
          ...sent(`${origin}/b1`, { from: "/b0", location: `${origin}/b1`, hasExtraInfo: false }),
          requestId: "C2"
        },
        ev
      )
      assert.strictEqual(state.pendingAttribution.get(State.requestKey(target, "C2"))?.length, 1)
      handlers.apply(
        "Network.requestWillBeSent",
        {
          ...sent(`${origin}/b2`, { from: "/b1", location: `${origin}/b2`, hasExtraInfo: false }),
          requestId: "C2"
        },
        ev
      )
      assert.strictEqual(state.pendingAttribution.size, 0)

      yield* state.buffer.flush
      assert.isFalse(facts.some((fact) => fact._tag === "HopWithdrawn"))
      const sentFacts = facts.filter((fact) => fact._tag === "RequestSent")
      assert.strictEqual(sentFacts.length, 5)
      // Chain 1
      assert.strictEqual(sentFacts[0]!.request.hop, hop0Issued)
      assert.isUndefined(sentFacts[0]!.adopted)
      assert.strictEqual(sentFacts[1]!.adopted, hop1Issued)
      assert.notStrictEqual(sentFacts[1]!.request.hop, hop1Issued)
      // Chain 2
      assert.isUndefined(sentFacts[2]!.adopted)
      assert.strictEqual(sentFacts[3]!.adopted, b1Issued)
      assert.strictEqual(sentFacts[4]!.adopted, b2Issued)
    }).pipe(Effect.scoped))

  it.effect("avoids collisions across unpaused intermediate hops for distinct and repeated URLs", () =>
    Effect.gen(function*() {
      const { state, page, target, facts } = yield* withPage()
      Object.assign(target, { page })
      allowIntercept(state, page)
      const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
      const ev = { state, target, received: 0 }

      // Distinct URL: hop 0 paused (f0), hop 1 (/mid) unpaused, hop 2 (/final) paused early carrying redirectedRequestId: f0
      handlers.apply("Network.requestWillBeSent", { ...sent(`${origin}/start`), requestId: "U1" }, ev)
      handlers.apply("Fetch.requestPaused", pause("f0", `${origin}/start`, { networkId: "U1" }), ev)
      handlers.apply(
        "Fetch.requestPaused",
        pause("f2", `${origin}/final`, { networkId: "U1", redirectedRequestId: "f0" }),
        ev
      )
      const f2Issued = state.pendingAttribution.get(State.requestKey(target, "U1"))![0]!.hop!
      handlers.apply(
        "Network.requestWillBeSent",
        {
          ...sent(`${origin}/mid`, { from: "/start", location: `${origin}/mid`, hasExtraInfo: false }),
          requestId: "U1"
        },
        ev
      )
      assert.strictEqual(state.pendingAttribution.get(State.requestKey(target, "U1"))?.length, 1)
      handlers.apply(
        "Network.requestWillBeSent",
        {
          ...sent(`${origin}/final`, { from: "/mid", location: `${origin}/final`, hasExtraInfo: false }),
          requestId: "U1"
        },
        ev
      )
      assert.isUndefined(state.pendingAttribution.get(State.requestKey(target, "U1")))

      // Repeated-URL queued predecessor: unpaused hop /loop must not steal a queued /loop whose predecessor is still queued
      handlers.apply("Network.requestWillBeSent", { ...sent(`${origin}/entry`), requestId: "U2" }, ev)
      handlers.apply("Fetch.requestPaused", pause("q1", `${origin}/other`, { networkId: "U2" }), ev)
      handlers.apply(
        "Fetch.requestPaused",
        pause("q2", `${origin}/loop`, { networkId: "U2", redirectedRequestId: "q1" }),
        ev
      )
      const q1Issued = state.pendingAttribution.get(State.requestKey(target, "U2"))![0]!.hop!
      const q2Issued = state.pendingAttribution.get(State.requestKey(target, "U2"))![1]!.hop!
      handlers.apply(
        "Network.requestWillBeSent",
        {
          ...sent(`${origin}/loop`, { from: "/entry", location: `${origin}/loop`, hasExtraInfo: false }),
          requestId: "U2"
        },
        ev
      )
      assert.strictEqual(state.pendingAttribution.get(State.requestKey(target, "U2"))?.length, 2)
      handlers.apply(
        "Network.requestWillBeSent",
        {
          ...sent(`${origin}/other`, { from: "/loop", location: `${origin}/other`, hasExtraInfo: false }),
          requestId: "U2"
        },
        ev
      )
      assert.strictEqual(state.pendingAttribution.get(State.requestKey(target, "U2"))?.length, 1)
      handlers.apply(
        "Network.requestWillBeSent",
        {
          ...sent(`${origin}/loop`, { from: "/other", location: `${origin}/loop`, hasExtraInfo: false }),
          requestId: "U2"
        },
        ev
      )
      assert.strictEqual(state.pendingAttribution.size, 0)

      yield* state.buffer.flush
      assert.isFalse(facts.some((fact) => fact._tag === "HopWithdrawn"))
      const sentFacts = facts.filter((fact) => fact._tag === "RequestSent")
      // U1: start, mid (unpaused, no adoption), final (adopts f2)
      assert.isUndefined(sentFacts[1]!.adopted)
      assert.strictEqual(sentFacts[2]!.adopted, f2Issued)
      // U2: entry, unpaused /loop (no adoption), /other (adopts q1), /loop (adopts q2)
      assert.isUndefined(sentFacts[4]!.adopted)
      assert.strictEqual(sentFacts[5]!.adopted, q1Issued)
      assert.strictEqual(sentFacts[6]!.adopted, q2Issued)
    }).pipe(Effect.scoped))

  it.effect("keeps a pause with a queued predecessor off an already reported hop at the same URL", () =>
    Effect.gen(function*() {
      const { state, page, target, facts } = yield* withPage()
      Object.assign(target, { page })
      const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
      const ev = { state, target, received: 0 }
      const loop = `${origin}/loop`
      const other = `${origin}/other`
      handlers.apply("Network.requestWillBeSent", sent(`${origin}/start`), ev)
      handlers.apply("Network.requestWillBeSent", sent(loop, { from: "/start", location: loop }), ev)

      allowIntercept(state, page)
      handlers.apply("Fetch.requestPaused", pause("f1", other), ev)
      const predecessor = [...state.obligations.keys()][0]!
      yield* Obligations.resolve(state, predecessor, { _tag: "Continue", overrides: Option.none() })
      handlers.apply("Fetch.requestPaused", pause("f2", loop, { redirectedRequestId: "f1" }), ev)
      yield* state.buffer.flush
      const pauses = facts.filter((fact) => fact._tag === "ObligationOpened")
      const reported = facts.filter((fact) => fact._tag === "RequestSent")
      assert.strictEqual(pauses.length, 2)
      const finalPause = pauses[1]!.subject
      assert.strictEqual(finalPause._tag, "PausedRequest")
      if (finalPause._tag !== "PausedRequest") return
      assert.notStrictEqual(finalPause.request.hop, reported[1]!.request.hop)

      handlers.apply("Network.requestWillBeSent", sent(other, { from: "/loop", location: other }), ev)
      handlers.apply("Network.requestWillBeSent", sent(loop, { from: "/other", location: loop }), ev)
      yield* state.buffer.flush
      assert.strictEqual(facts.findLast((fact) => fact._tag === "RequestSent")?.adopted, finalPause.request.hop)
    }).pipe(Effect.scoped))

  it.effect("matches an early pause by continuedUrl and rolls continuedUrl back if Fetch.continueRequest fails", () =>
    Effect.gen(function*() {
      let failContinue = true
      const wire = {
        ...session,
        send: (command: { method: string }) =>
          command.method === "Fetch.continueRequest" && failContinue
            ? Effect.fail(
              new Protocol.ProtocolError({
                reason: new Protocol.Unsupported({ method: "Fetch.continueRequest", description: "bad url" })
              })
            )
            : Effect.succeed({})
      } as unknown as ProtocolClient.Session
      const { state, page, target, facts } = yield* withPage(wire)
      Object.assign(target, { page })
      allowIntercept(state, page)
      const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
      const ev = { state, target, received: 0 }

      handlers.apply("Network.requestWillBeSent", sent(`${origin}/start`), ev)
      handlers.apply("Fetch.requestPaused", pause("f0", `${origin}/start`), ev)
      handlers.apply("Fetch.requestPaused", pause("f1", `${origin}/original`, { redirectedRequestId: "f0" }), ev)
      const pending = state.pendingAttribution.get(State.requestKey(target, "R1"))![0]!
      const issued = pending.hop!
      const obligation = [...state.obligations.values()].find((entry) =>
        entry._tag === "PausedRequest" && entry.requestId === "f1"
      )!

      const failed = yield* Effect.exit(Obligations.resolve(state, obligation.id, {
        _tag: "Continue",
        overrides: Option.some({ url: `${origin}/rewritten` })
      }))
      assert.isTrue(Exit.isFailure(failed))
      assert.isUndefined(pending.continuedUrl)

      failContinue = false
      yield* Obligations.resolve(state, obligation.id, {
        _tag: "Continue",
        overrides: Option.some({ url: `${origin}/rewritten` })
      })
      assert.strictEqual(pending.continuedUrl, `${origin}/rewritten`)

      handlers.apply(
        "Network.requestWillBeSent",
        sent(`${origin}/rewritten`, { from: "/start", location: `${origin}/original`, hasExtraInfo: false }),
        ev
      )
      assert.strictEqual(state.pendingAttribution.size, 0)
      yield* state.buffer.flush
      const sentFacts = facts.filter((fact) => fact._tag === "RequestSent")
      assert.strictEqual(sentFacts[1]!.adopted, issued)
      assert.isFalse(facts.some((fact) => fact._tag === "HopWithdrawn"))
    }).pipe(Effect.scoped))

  it.effect("drops only the failed pending entry on Fail", () =>
    Effect.gen(function*() {
      const { state, page, target, facts } = yield* withPage()
      Object.assign(target, { page })
      allowIntercept(state, page)
      const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
      const ev = { state, target, received: 0 }

      handlers.apply("Fetch.requestPaused", pause("f0", `${origin}/hop0`), ev)
      handlers.apply("Fetch.requestPaused", pause("f1", `${origin}/hop1`, { redirectedRequestId: "f0" }), ev)
      const queue = state.pendingAttribution.get(State.requestKey(target, "R1"))!
      const hop0Issued = queue[0]!.hop!
      const hop1Issued = queue[1]!.hop!
      const f1Obligation = [...state.obligations.values()].find((entry) =>
        entry._tag === "PausedRequest" && entry.requestId === "f1"
      )!

      yield* Obligations.resolve(state, f1Obligation.id, { _tag: "Fail", error: "failed" })
      assert.strictEqual(state.pendingAttribution.get(State.requestKey(target, "R1"))?.length, 1)
      assert.strictEqual(state.pendingAttribution.get(State.requestKey(target, "R1"))![0]!.fetchId, "f0")

      handlers.apply("Network.requestWillBeSent", sent(`${origin}/hop0`), ev)
      assert.strictEqual(state.pendingAttribution.size, 0)

      yield* state.buffer.flush
      const withdrawn = facts.filter((fact) => fact._tag === "HopWithdrawn")
      assert.deepStrictEqual(withdrawn, [{ _tag: "HopWithdrawn", hop: hop1Issued, targetClosed: false }])
      const sentFact = facts.find((fact) => fact._tag === "RequestSent")!
      assert.strictEqual(sentFact.request.hop, hop0Issued)
    }).pipe(Effect.scoped))

  for (const event of ["Network.responseReceived", "Network.loadingFailed"] as const) {
    it.effect(`adopts an unannounced worker script redirect on ${event}`, () =>
      Effect.gen(function*() {
        const { state, page, target, facts } = yield* withPage()
        Object.assign(target, { page })
        allowIntercept(state, page)
        const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
        const ev = { state, target, received: 0 }
        const scriptUrl = `${origin}/worker.js`
        const nextUrl = `${origin}/worker-v2.js`

        handlers.apply("Network.requestWillBeSent", {
          ...sent(scriptUrl),
          loaderId: "",
          documentURL: scriptUrl,
          type: "Script",
          frameId: undefined
        }, ev)
        handlers.apply("Fetch.requestPaused", pause("w0", scriptUrl), ev)
        yield* Obligations.resolve(state, [...state.obligations.keys()][0]!, {
          _tag: "Continue",
          overrides: Option.none()
        })
        handlers.apply("Fetch.requestPaused", pause("w1", nextUrl, { redirectedRequestId: "w0" }), ev)
        const w1Issued = state.pendingAttribution.get(State.requestKey(target, "R1"))![0]!.hop!
        yield* Obligations.resolve(state, [...state.obligations.keys()][0]!, {
          _tag: "Continue",
          overrides: Option.none()
        })

        handlers.apply("Network.responseReceivedExtraInfo", {
          requestId: "R1",
          blockedCookies: [],
          headers: { Location: nextUrl },
          statusCode: 302
        }, ev)
        if (event === "Network.loadingFailed") {
          handlers.apply(event, { requestId: "R1", timestamp: 1, type: "Script", errorText: "net::ERR_FAILED" }, ev)
        } else {
          handlers.apply("Network.responseReceived", {
            requestId: "R1",
            loaderId: "",
            timestamp: 1,
            type: "Script",
            hasExtraInfo: false,
            response: {
              url: nextUrl,
              status: 200,
              statusText: "OK",
              headers: { "content-type": "application/javascript" },
              mimeType: "application/javascript",
              protocol: "http/1.1"
            }
          }, ev)
        }
        assert.strictEqual(state.pendingAttribution.size, 0)

        yield* state.buffer.flush
        assert.isFalse(facts.some((fact) => fact._tag === "HopWithdrawn"))
        const sentFacts = facts.filter((fact) => fact._tag === "RequestSent")
        assert.strictEqual(sentFacts.length, 2)
        assert.strictEqual(sentFacts[1]!.request.url, nextUrl)
        assert.strictEqual(sentFacts[1]!.adopted, w1Issued)
      }).pipe(Effect.scoped))
  }

  it.effect("adopts a reconstructed worker redirect and withdraws leftover pending pauses on Network.loadingFailed", () =>
    Effect.gen(function*() {
      const { state, page, target, facts } = yield* withPage()
      Object.assign(target, { page })
      allowIntercept(state, page)
      const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
      const ev = { state, target, received: 0 }
      const scriptUrl = `${origin}/worker.js`
      const nextUrl = `${origin}/worker-v2.js`
      const leftoverUrl = `${origin}/worker-v3.js`

      handlers.apply("Network.requestWillBeSent", {
        ...sent(scriptUrl),
        loaderId: "",
        documentURL: scriptUrl,
        type: "Script",
        frameId: undefined
      }, ev)
      handlers.apply("Fetch.requestPaused", pause("w0", scriptUrl), ev)
      yield* Obligations.resolve(state, [...state.obligations.keys()][0]!, {
        _tag: "Continue",
        overrides: Option.none()
      })
      handlers.apply("Fetch.requestPaused", pause("w1", nextUrl, { redirectedRequestId: "w0" }), ev)
      yield* Obligations.resolve(state, [...state.obligations.keys()][0]!, {
        _tag: "Continue",
        overrides: Option.none()
      })
      handlers.apply("Fetch.requestPaused", pause("w2", leftoverUrl, { redirectedRequestId: "w1" }), ev)
      const queue = state.pendingAttribution.get(State.requestKey(target, "R1"))!
      const w1Issued = queue[0]!.hop!
      const w2Issued = queue[1]!.hop!

      handlers.apply("Network.responseReceivedExtraInfo", {
        requestId: "R1",
        blockedCookies: [],
        headers: { Location: nextUrl },
        statusCode: 302
      }, ev)
      handlers.apply("Network.loadingFailed", {
        requestId: "R1",
        timestamp: 1,
        type: "Script",
        errorText: "net::ERR_FAILED"
      }, ev)
      assert.strictEqual(state.pendingAttribution.size, 0)

      yield* state.buffer.flush
      const sentFacts = facts.filter((fact) => fact._tag === "RequestSent")
      assert.strictEqual(sentFacts.length, 2)
      assert.strictEqual(sentFacts[1]!.adopted, w1Issued)
      const withdrawn = facts.filter((fact) => fact._tag === "HopWithdrawn")
      assert.deepStrictEqual(withdrawn, [{ _tag: "HopWithdrawn", hop: w2Issued, targetClosed: false }])
    }).pipe(Effect.scoped))

  it.effect("withdraws every queued pending hop when its target or page closes", () =>
    Effect.gen(function*() {
      const { state, page, target, facts } = yield* withPage()
      Object.assign(target, { page })
      allowIntercept(state, page)
      const otherSession = { ...session, key: "S2" as Protocol.SessionKey } as unknown as ProtocolClient.Session
      const otherTarget: State.TargetEntry = {
        ...target,
        targetId: "T2",
        session: otherSession,
        page: undefined
      }
      state.targets.set(session, target)
      state.targets.set(otherSession, otherTarget)
      const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))

      handlers.apply("Fetch.requestPaused", pause("a0", `${origin}/a0`, { networkId: "K1" }), {
        state,
        target,
        received: 0
      })
      handlers.apply(
        "Fetch.requestPaused",
        pause("a1", `${origin}/a1`, { networkId: "K1", redirectedRequestId: "a0" }),
        { state, target, received: 0 }
      )
      handlers.apply("Fetch.requestPaused", pause("b0", `${origin}/b0`, { networkId: "K2" }), {
        state,
        target: otherTarget,
        received: 0
      })
      const a0Hop = state.pendingAttribution.get(State.requestKey(target, "K1"))![0]!.hop!
      const a1Hop = state.pendingAttribution.get(State.requestKey(target, "K1"))![1]!.hop!
      const b0Hop = state.pendingAttribution.get(State.requestKey(otherTarget, "K2"))![0]!.hop!

      Tree.endPage(state, page, new Target.PageClosed({ by: "command" }), "test")
      assert.isUndefined(state.pendingAttribution.get(State.requestKey(target, "K1")))
      assert.strictEqual(state.pendingAttribution.get(State.requestKey(otherTarget, "K2"))?.length, 1)

      Targets.ended(state, otherSession, new Protocol.SessionEnded({ why: "targetDestroyed" }))
      assert.strictEqual(state.pendingAttribution.size, 0)

      yield* state.buffer.flush
      assert.deepStrictEqual(
        facts.filter((fact) => fact._tag === "HopWithdrawn"),
        [
          { _tag: "HopWithdrawn", hop: a0Hop, targetClosed: true },
          { _tag: "HopWithdrawn", hop: a1Hop, targetClosed: true },
          { _tag: "HopWithdrawn", hop: b0Hop, targetClosed: true }
        ]
      )
    }).pipe(Effect.scoped))
})

describe("CDP element and page commands on an ending session", () => {
  const geometryData = JSON.stringify({
    quads: [[{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }]],
    matrix: null,
    width: 1,
    height: 1,
    contentX: 0,
    contentY: 0,
    pixelRatio: 1,
    hint: null
  })
  const pdfOptions: Adapter.PdfOptions = {
    landscape: false,
    printBackground: false,
    scale: 1,
    paperWidth: 8.5,
    paperHeight: 11,
    margins: { top: 0, bottom: 0, left: 0, right: 0 },
    pageRanges: Option.none(),
    header: Option.none(),
    footer: Option.none(),
    preferCssPageSize: false,
    tagged: false,
    outline: false,
    waitForFonts: false
  }
  const commands = {
    contentFrame: { method: "DOM.describeNode", run: CdpInput.contentFrame },
    setInputFiles: {
      method: "DOM.setFileInputFiles",
      run: (state: State.State, node: Adapter.NodeBinding) => CdpInput.setInputFiles(state, node, [])
    },
    geometry: {
      method: "DOM.getBoxModel",
      run: (state: State.State, node: Adapter.NodeBinding) => Geometry.read(state, node, "frame")
    },
    // With a file, the node is resolved for the folder watch before the files are set
    setInputFilesWithFile: {
      method: "DOM.resolveNode",
      run: (state: State.State, node: Adapter.NodeBinding) => CdpInput.setInputFiles(state, node, ["/file"])
    },
    screenshot: {
      method: "Page.captureScreenshot",
      run: (state: State.State, _: Adapter.NodeBinding, page: State.PageEntry) =>
        Capture.screenshot(state, page.id, {
          format: "png",
          quality: Option.none(),
          fullPage: false,
          clip: Option.none(),
          scale: "device",
          omitBackground: false,
          clipScale: 1
        })
    },
    pdf: {
      method: "Page.printToPDF",
      run: (state: State.State, _: Adapter.NodeBinding, page: State.PageEntry) =>
        Capture.pdf(state, page.id, pdfOptions)
    }
  }
  const printingFailed = new Protocol.Rejected({
    method: "Page.printToPDF",
    reason: "Unrecognized",
    code: -32000,
    description: "Printing failed"
  })

  const noSuchFrame = new Protocol.Rejected({
    method: "Page.createIsolatedWorld",
    reason: "NoSuchFrame",
    code: -32602,
    description: "No frame for given id found"
  })
  // The command's session ends under it: the detach is folded, and the command in flight fails with it
  const endUnder = Effect.fnUntraced(function*(
    // "sameProcess": a child frame on the page's own session, whose world Chromium refuses to make for want of it
    of: "page" | "frame" | "sameProcess",
    name: keyof typeof commands,
    refusal?: (page: State.PageEntry) => void,
    crash = false
  ) {
    const command = commands[name]
    let end: Effect.Effect<never, Protocol.ProtocolError>
    const wire = {
      ...session,
      key: "ending",
      drainObserved: Effect.void,
      send: (sent: Protocol.Command<string, unknown, unknown>) =>
        Effect.suspend(() => {
          if (sent.method === command.method) return end
          if (of === "sameProcess" && sent.method === "Page.createIsolatedWorld") return end
          if (sent.method === "DOM.resolveNode") return Effect.succeed({ object: { objectId: "node-object" } })
          if (sent.method === "Runtime.callFunctionOn") {
            return Effect.succeed({ result: { type: "string", value: geometryData } })
          }
          return Effect.succeed({})
        })
    } as unknown as ProtocolClient.Session
    const { state, page, target: parent } = yield* withPage(of === "frame" ? session : wire)
    state.targets.set(parent.session, parent)
    const main = state.frames.get("T1")!
    const commit = (frame: State.FrameEntry, loaderId: string) =>
      Tree.commit(
        state,
        frame,
        { loaderId, url: "https://example.test/", origin: "https://example.test" },
        () => ({ _tag: "InitialBlank" }),
        undefined,
        "test"
      )
    let frame = main
    let target = parent
    commit(main, "main-doc")
    if (of === "frame") {
      frame = Tree.addFrame(state, "child", main, parent)
      target = { ...parent, kind: "iframe", targetId: "child", session: wire, frame, page, configured: true }
      target.event = State.dispatchContext(state, target)
      frame.owner = target
      state.targets.set(wire, target)
      state.targetsById.set("child", target)
      commit(frame, "child-doc")
    }
    if (of === "sameProcess") {
      frame = Tree.addFrame(state, "child", main, parent)
      commit(frame, "child-doc")
    }
    const document = frame.document!
    if (of !== "sameProcess") {
      document.realms.add(Tree.addRealm(state, {
        uniqueId: "utility",
        contextId: 2,
        target,
        frame,
        world: CdpInput.utilityWorld,
        origin: "https://example.test"
      }))
    }
    yield* state.buffer.flush
    end = Effect.suspend(() => {
      if (of === "sameProcess") {
        refusal?.(page)
        return Effect.fail(new Protocol.ProtocolError({ reason: noSuchFrame }))
      }
      // With a frame's session ending, `refusal` only arranges the page before it
      if (of === "frame") refusal?.(page)
      // A refusal leaves the session as it was
      else if (refusal !== undefined) {
        refusal(page)
        return Effect.fail(new Protocol.ProtocolError({ reason: printingFailed }))
      }
      if (of === "page") page.closing = new Target.PageClosed({ by: "command" })
      if (crash) {
        Targets.register(Kit.handlers<State.Event>()).apply("Inspector.targetCrashed", {}, {
          state,
          target,
          received: 1
        })
        return Effect.fail(crashedReply)
      }
      const ended = new Protocol.SessionEnded({ why: "detached" })
      Targets.ended(state, wire, ended)
      return Effect.fail(new Protocol.ProtocolError({ reason: ended }))
    })
    const node = { document: document.id, binding: "7" } as Adapter.NodeBinding
    const error = yield* Effect.flip(command.run(state, node, page) as Effect.Effect<unknown, Adapter.AdapterError>)
    return { error, document: document.id }
  })

  for (const name of Object.keys(commands) as Array<keyof typeof commands>) {
    it.effect(`${name} fails as Gone with the page's reason when the page closes under it`, () =>
      Effect.gen(function*() {
        const { error } = yield* endUnder("page", name)
        assert(error.reason._tag === "Gone", `${error.reason._tag}: ${JSON.stringify(error.reason)}`)
        assert.deepStrictEqual(error.reason.reason, new Target.PageClosed({ by: "command" }))
      }).pipe(Effect.scoped))
  }

  it.effect("contentFrame keeps the page's close reason when only the child renderer crashes during close", () =>
    Effect.gen(function*() {
      const closing = new Target.PageClosed({ by: "command", reason: "finished" })
      const { error } = yield* endUnder("frame", "contentFrame", (page) => {
        page.closing = closing
      }, true)
      assert(error.reason._tag === "Gone")
      assert.strictEqual(error.reason.target._tag, "Page")
      assert.deepStrictEqual(error.reason.reason, closing)
    }).pipe(Effect.scoped))

  // Recorded from Chromium 155 where a page calls `window.close()` during a print: the refusal comes first, and a
  // command sent once it has arrived is answered only after the session's end
  it.effect("pdf fails as Gone when the print is refused just before a page that closes itself detaches", () =>
    Effect.gen(function*() {
      let refused = false
      let end = () => {}
      const wire = {
        ...session,
        key: "ending",
        drainObserved: Effect.void,
        send: (command: Protocol.Command<string, unknown, unknown>) =>
          Effect.suspend(() => {
            if (command.method === "Page.printToPDF") {
              refused = true
              return Effect.fail(new Protocol.ProtocolError({ reason: printingFailed }))
            }
            if (!refused) return Effect.succeed({})
            end()
            return Effect.fail(new Protocol.ProtocolError({ reason: new Protocol.SessionEnded({ why: "detached" }) }))
          })
      } as unknown as ProtocolClient.Session
      const { state, page, target } = yield* withPage(wire)
      state.targets.set(target.session, target)
      end = () => Targets.ended(state, wire, new Protocol.SessionEnded({ why: "detached" }))
      const error = yield* Effect.flip(commands.pdf.run(state, {} as Adapter.NodeBinding, page))
      assert(error.reason._tag === "Gone", `${error.reason._tag}: ${JSON.stringify(error.reason)}`)
      assert.deepStrictEqual(error.reason.reason, new Target.PageClosed({ by: "script" }))
    }).pipe(Effect.scoped))

  // A print refused, then the one question the adapter asks before passing the refusal on
  const refusedPrint = Effect.fnUntraced(function*(
    answer: (end: {
      readonly detach: () => void
      readonly crash: () => void
    }) => {
      readonly asked: Effect.Effect<unknown, Protocol.ProtocolError>
      readonly drained?: () => void
    }
  ) {
    const sent: Array<string> = []
    let scripted: ReturnType<typeof answer> | undefined
    const wire = {
      ...session,
      key: "ending",
      drainObserved: Effect.sync(() => scripted?.drained?.()),
      send: (command: Protocol.Command<string, unknown, unknown>) => {
        sent.push(command.method)
        return command.method === "Page.printToPDF"
          ? Effect.fail(new Protocol.ProtocolError({ reason: printingFailed }))
          : command.method === "Page.getNavigationHistory"
          ? scripted!.asked
          : Effect.succeed({})
      }
    } as unknown as ProtocolClient.Session
    const { state, page, target } = yield* withPage(wire)
    // A crash ends a target's page only where the target names it
    state.targets.set(target.session, Object.assign(target, { page }))
    scripted = answer({
      detach: () => Targets.ended(state, wire, new Protocol.SessionEnded({ why: "detached" })),
      crash: () =>
        Targets.register(Kit.handlers<State.Event>()).apply("Inspector.targetCrashed", {}, {
          state,
          target,
          received: 1
        })
    })
    const error = yield* Effect.flip(commands.pdf.run(state, {} as Adapter.NodeBinding, page))
    return { error, sent }
  })

  for (
    const [answer, asked] of [
      ["is answered", Effect.succeed({})],
      [
        "is refused",
        Effect.fail(
          new Protocol.ProtocolError({
            reason: new Protocol.Rejected({
              method: "Page.getNavigationHistory",
              reason: "Unrecognized",
              code: -32000,
              description: "Not attached to an active page"
            })
          })
        )
      ],
      [
        "gets no reply",
        Effect.fail(
          new Protocol.ProtocolError({
            reason: new Protocol.NoReply({ method: "Page.getNavigationHistory", timeout: Duration.seconds(5) })
          })
        )
      ]
    ] as const
  ) {
    it.effect(`pdf keeps its refusal on a page that stays open, where the one question ${answer}`, () =>
      Effect.gen(function*() {
        const { error, sent } = yield* refusedPrint(() => ({ asked }))
        assert(error.reason._tag === "Protocol", JSON.stringify(error.reason))
        assert.deepStrictEqual(error.reason.error.reason, printingFailed)
        assert.deepStrictEqual(sent, ["Page.printToPDF", "Page.getNavigationHistory"])
      }).pipe(Effect.scoped))
  }

  it.effect("pdf fails as Gone when the page crashed before the refusal could be explained", () =>
    Effect.gen(function*() {
      // The question is answered, and the crash is among what the browser had sent by then
      const { error } = yield* refusedPrint(({ crash }) => ({ asked: Effect.succeed({}), drained: crash }))
      assert(error.reason._tag === "Gone", `${error.reason._tag}: ${JSON.stringify(error.reason)}`)
      assert.deepStrictEqual(error.reason.reason, new Target.PageCrashed({}))
    }).pipe(Effect.scoped))

  it.effect("contentFrame fails as Gone when it is refused just before a page that closes itself detaches", () =>
    Effect.gen(function*() {
      let end = () => {}
      const wire = {
        ...session,
        key: "ending",
        drainObserved: Effect.void,
        send: (command: Protocol.Command<string, unknown, unknown>) =>
          Effect.suspend(() => {
            if (command.method === "DOM.describeNode") {
              return Effect.fail(new Protocol.ProtocolError({ reason: printingFailed }))
            }
            if (command.method !== "Page.getNavigationHistory") return Effect.succeed({})
            end()
            return Effect.fail(new Protocol.ProtocolError({ reason: new Protocol.SessionEnded({ why: "detached" }) }))
          })
      } as unknown as ProtocolClient.Session
      const { state, page, target } = yield* withPage(wire)
      state.targets.set(target.session, target)
      const main = state.frames.get("T1")!
      Tree.commit(
        state,
        main,
        { loaderId: "main-doc", url: "https://example.test/", origin: "https://example.test" },
        () => ({ _tag: "InitialBlank" }),
        undefined,
        "test"
      )
      yield* state.buffer.flush
      end = () => Targets.ended(state, wire, new Protocol.SessionEnded({ why: "detached" }))
      const node = { document: main.document!.id, binding: "7" } as Adapter.NodeBinding
      const error = yield* Effect.flip(CdpInput.contentFrame(state, node))
      assert(error.reason._tag === "Gone", `${error.reason._tag}: ${JSON.stringify(error.reason)}`)
      assert(error.reason.target._tag === "Page")
      assert.strictEqual(error.reason.target.id, page.id)
      assert.deepStrictEqual(error.reason.reason, new Target.PageClosed({ by: "script" }))
    }).pipe(Effect.scoped))

  it.effect("pdfStream respects its deadline when context removal starts during the check after a refused print", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const asked = yield* Deferred.make<void>()
        const removing = yield* Deferred.make<void>()
        const wire = {
          ...session,
          drainObserved: Effect.void,
          send: (command: Protocol.Command<string, unknown, unknown>) => {
            switch (command.method) {
              case "Page.printToPDF":
                return Effect.fail(new Protocol.ProtocolError({ reason: printingFailed }))
              case "Page.getNavigationHistory":
                return Deferred.succeed(asked, undefined).pipe(Effect.andThen(Deferred.await(removing)))
              case "Target.disposeBrowserContext":
                return Deferred.succeed(removing, undefined).pipe(
                  Effect.andThen(Effect.sleep("5 seconds")),
                  Effect.andThen(Effect.fail(
                    new Protocol.ProtocolError({
                      reason: new Protocol.NoReply({
                        method: "Target.disposeBrowserContext",
                        timeout: Duration.seconds(5)
                      })
                    })
                  ))
                )
              default:
                return Effect.succeed({})
            }
          }
        } as unknown as ProtocolClient.Session
        const { state, page } = yield* withPage(wire)
        const context = new State.ContextEntry(state.ids.userContext(), "context", false)
        state.contexts.set(context.id, context)
        Object.assign(page, { context })
        const adapter = BoundedAdapter.make({
          pdfStream: (id, options) => Capture.pdfStream(state, id, options)
        } as Adapter.AdapterConnection)
        const print = yield* adapter.pdfStream(page.id, pdfOptions).pipe(
          Operation.named("Page.pdfStream"),
          Deadline.within("1 second"),
          Effect.flip,
          Effect.forkChild
        )
        yield* Deferred.await(asked)
        const removal = yield* Contexts.removeUserContext(state, context.id).pipe(Effect.flip, Effect.forkChild)
        yield* drain
        assert.isTrue(context.removing)
        yield* TestClock.adjust("1 second")
        yield* drain
        const atDeadline = print.pollUnsafe()
        yield* TestClock.adjust("4 seconds")
        yield* Fiber.join(removal)
        assert.isTrue(Deadline.isTimeout(yield* Fiber.join(print)))
        assert.isDefined(atDeadline, "the refused print is still waiting for the context removal")
      })
    ).pipe(onTestClock, Effect.scoped))

  it.effect("pdf keeps its refusal when the overlapping close fails and the page stays open", () =>
    Effect.gen(function*() {
      const printing = yield* Deferred.make<void>()
      const closing = yield* Deferred.make<void>()
      const refused = yield* Deferred.make<void>()
      const closeReply = yield* Deferred.make<never, Protocol.ProtocolError>()
      const wire = {
        ...session,
        drainObserved: Effect.void,
        send: (command: Protocol.Command<string, unknown, unknown>) => {
          if (command.method === "Page.printToPDF") {
            return Deferred.succeed(printing, undefined).pipe(
              Effect.andThen(Deferred.await(closing)),
              Effect.andThen(Effect.fail(new Protocol.ProtocolError({ reason: printingFailed }))),
              Effect.tapError(() => Deferred.succeed(refused, undefined))
            )
          }
          if (command.method === "Target.closeTarget") {
            return Deferred.succeed(closing, undefined).pipe(Effect.andThen(Deferred.await(closeReply)))
          }
          return Effect.succeed({})
        }
      } as unknown as ProtocolClient.Session
      const { state, page } = yield* withPage(wire)
      const pdf = yield* commands.pdf.run(state, {} as Adapter.NodeBinding, page).pipe(Effect.flip, Effect.forkChild)
      yield* Deferred.await(printing)
      const close = yield* Contexts.closePage(state, page.id, { runBeforeUnload: false }).pipe(
        Effect.flip,
        Effect.forkChild
      )
      yield* Deferred.await(refused)
      yield* Deferred.fail(
        closeReply,
        new Protocol.ProtocolError({
          reason: new Protocol.NoReply({ method: "Target.closeTarget", timeout: Duration.seconds(5) })
        })
      )
      const failure = yield* Fiber.join(close)
      assert(failure.reason._tag === "Protocol")
      assert.strictEqual(failure.reason.error.reason._tag, "NoReply")
      assert.isUndefined(page.closing)
      assert.strictEqual(yield* State.pageNow(state, page.id), page)
      const error = yield* Fiber.join(pdf)
      assert(error.reason._tag === "Protocol", JSON.stringify(error.reason))
      assert.deepStrictEqual(error.reason.error.reason, printingFailed)
    }).pipe(Effect.scoped))

  it.effect("pdf keeps its refusal when the overlapping context removal fails", () =>
    Effect.gen(function*() {
      const printing = yield* Deferred.make<void>()
      const removing = yield* Deferred.make<void>()
      const refused = yield* Deferred.make<void>()
      const removalReply = yield* Deferred.make<never, Protocol.ProtocolError>()
      const wire = {
        ...session,
        drainObserved: Effect.void,
        send: (command: Protocol.Command<string, unknown, unknown>) => {
          if (command.method === "Page.printToPDF") {
            return Deferred.succeed(printing, undefined).pipe(
              Effect.andThen(Deferred.await(removing)),
              Effect.andThen(Effect.fail(new Protocol.ProtocolError({ reason: printingFailed }))),
              Effect.tapError(() => Deferred.succeed(refused, undefined))
            )
          }
          if (command.method === "Target.disposeBrowserContext") {
            return Deferred.succeed(removing, undefined).pipe(Effect.andThen(Deferred.await(removalReply)))
          }
          return Effect.succeed({})
        }
      } as unknown as ProtocolClient.Session
      const { state, page } = yield* withPage(wire)
      const context = new State.ContextEntry(state.ids.userContext(), "context", false)
      state.contexts.set(context.id, context)
      Object.assign(page, { context })
      const pdf = yield* commands.pdf.run(state, {} as Adapter.NodeBinding, page).pipe(Effect.flip, Effect.forkChild)
      yield* Deferred.await(printing)
      const removal = yield* Contexts.removeUserContext(state, context.id).pipe(Effect.flip, Effect.forkChild)
      yield* Deferred.await(refused)
      yield* Deferred.fail(
        removalReply,
        new Protocol.ProtocolError({
          reason: new Protocol.NoReply({ method: "Target.disposeBrowserContext", timeout: Duration.seconds(5) })
        })
      )
      yield* Fiber.join(removal)
      assert.isFalse(context.removing)
      const error = yield* Fiber.join(pdf)
      assert(error.reason._tag === "Protocol", JSON.stringify(error.reason))
      assert.deepStrictEqual(error.reason.error.reason, printingFailed)
    }).pipe(Effect.scoped))

  it.effect("pdf keeps its refusal when a page close starts during context removal and both fail", () =>
    Effect.gen(function*() {
      const removing = yield* Deferred.make<void>()
      const closing = yield* Deferred.make<void>()
      const refused = yield* Deferred.make<void>()
      const removalReply = yield* Deferred.make<never, Protocol.ProtocolError>()
      const closeReply = yield* Deferred.make<never, Protocol.ProtocolError>()
      const wire = {
        ...session,
        drainObserved: Effect.void,
        send: (command: Protocol.Command<string, unknown, unknown>) => {
          switch (command.method) {
            case "Page.printToPDF":
              return Deferred.await(removing).pipe(
                Effect.andThen(Effect.fail(new Protocol.ProtocolError({ reason: printingFailed }))),
                Effect.tapError(() => Deferred.succeed(refused, undefined))
              )
            case "Target.disposeBrowserContext":
              return Deferred.succeed(removing, undefined).pipe(Effect.andThen(Deferred.await(removalReply)))
            case "Target.closeTarget":
              return Deferred.succeed(closing, undefined).pipe(Effect.andThen(Deferred.await(closeReply)))
            default:
              return Effect.succeed({})
          }
        }
      } as unknown as ProtocolClient.Session
      const { state, page } = yield* withPage(wire)
      const context = new State.ContextEntry(state.ids.userContext(), "context", false)
      state.contexts.set(context.id, context)
      Object.assign(page, { context })
      const pdf = yield* commands.pdf.run(state, {} as Adapter.NodeBinding, page).pipe(Effect.flip, Effect.forkChild)
      const removal = yield* Contexts.removeUserContext(state, context.id).pipe(Effect.flip, Effect.forkChild)
      yield* Deferred.await(refused)
      const close = yield* Contexts.closePage(state, page.id, { runBeforeUnload: false }).pipe(
        Effect.flip,
        Effect.forkChild
      )
      yield* Deferred.await(closing)
      const noReply = (method: string) =>
        new Protocol.ProtocolError({ reason: new Protocol.NoReply({ method, timeout: Duration.seconds(5) }) })
      yield* Deferred.fail(removalReply, noReply("Target.disposeBrowserContext"))
      yield* Fiber.join(removal)
      yield* Deferred.fail(closeReply, noReply("Target.closeTarget"))
      yield* Fiber.join(close)
      assert.isFalse(context.removing)
      assert.isUndefined(page.closing)
      assert.strictEqual(yield* State.pageNow(state, page.id), page)
      const error = yield* Fiber.join(pdf)
      assert(error.reason._tag === "Protocol", JSON.stringify(error.reason))
      assert.deepStrictEqual(error.reason.error.reason, printingFailed)
    }).pipe(Effect.scoped))

  it.effect("pdf keeps its refusal when a context removal starts during a page close and both fail", () =>
    Effect.gen(function*() {
      const removing = yield* Deferred.make<void>()
      const closing = yield* Deferred.make<void>()
      const refused = yield* Deferred.make<void>()
      const removalReply = yield* Deferred.make<never, Protocol.ProtocolError>()
      const closeReply = yield* Deferred.make<never, Protocol.ProtocolError>()
      const wire = {
        ...session,
        drainObserved: Effect.void,
        send: (command: Protocol.Command<string, unknown, unknown>) => {
          switch (command.method) {
            case "Page.printToPDF":
              return Deferred.await(closing).pipe(
                Effect.andThen(Effect.fail(new Protocol.ProtocolError({ reason: printingFailed }))),
                Effect.tapError(() => Deferred.succeed(refused, undefined))
              )
            case "Target.disposeBrowserContext":
              return Deferred.succeed(removing, undefined).pipe(Effect.andThen(Deferred.await(removalReply)))
            case "Target.closeTarget":
              return Deferred.succeed(closing, undefined).pipe(Effect.andThen(Deferred.await(closeReply)))
            default:
              return Effect.succeed({})
          }
        }
      } as unknown as ProtocolClient.Session
      const { state, page } = yield* withPage(wire)
      const context = new State.ContextEntry(state.ids.userContext(), "context", false)
      state.contexts.set(context.id, context)
      Object.assign(page, { context })
      const pdf = yield* commands.pdf.run(state, {} as Adapter.NodeBinding, page).pipe(Effect.flip, Effect.forkChild)
      const close = yield* Contexts.closePage(state, page.id, { runBeforeUnload: false }).pipe(
        Effect.flip,
        Effect.forkChild
      )
      yield* Deferred.await(refused)
      const removal = yield* Contexts.removeUserContext(state, context.id).pipe(Effect.flip, Effect.forkChild)
      yield* Deferred.await(removing)
      const noReply = (method: string) =>
        new Protocol.ProtocolError({ reason: new Protocol.NoReply({ method, timeout: Duration.seconds(5) }) })
      yield* Deferred.fail(closeReply, noReply("Target.closeTarget"))
      yield* Fiber.join(close)
      yield* Deferred.fail(removalReply, noReply("Target.disposeBrowserContext"))
      yield* Fiber.join(removal)
      assert.isFalse(context.removing)
      assert.isUndefined(page.closing)
      assert.strictEqual(yield* State.pageNow(state, page.id), page)
      const error = yield* Fiber.join(pdf)
      assert(error.reason._tag === "Protocol", JSON.stringify(error.reason))
      assert.deepStrictEqual(error.reason.error.reason, printingFailed)
    }).pipe(Effect.scoped))

  it.effect("a child frame lost during a close that then fails is a replaced document", () =>
    Effect.gen(function*() {
      const reading = yield* Deferred.make<void>()
      const closing = yield* Deferred.make<void>()
      const lost = yield* Deferred.make<void>()
      const closeReply = yield* Deferred.make<never, Protocol.ProtocolError>()
      const wire = {
        ...session,
        drainObserved: Effect.void,
        send: (command: Protocol.Command<string, unknown, unknown>) => {
          if (command.method === "Page.createIsolatedWorld") {
            return Deferred.succeed(reading, undefined).pipe(
              Effect.andThen(Deferred.await(closing)),
              Effect.andThen(Effect.fail(new Protocol.ProtocolError({ reason: noSuchFrame }))),
              Effect.tapError(() => Deferred.succeed(lost, undefined))
            )
          }
          if (command.method === "Target.closeTarget") {
            return Deferred.succeed(closing, undefined).pipe(Effect.andThen(Deferred.await(closeReply)))
          }
          return Effect.succeed({})
        }
      } as unknown as ProtocolClient.Session
      const { state, page, target } = yield* withPage(wire)
      state.targets.set(target.session, target)
      const frame = Tree.addFrame(state, "child", state.frames.get("T1")!, target)
      Tree.commit(
        state,
        frame,
        { loaderId: "child-doc", url: "https://example.test/", origin: "https://example.test" },
        () => ({ _tag: "InitialBlank" }),
        undefined,
        "test"
      )
      yield* state.buffer.flush
      const document = frame.document!.id
      const read = yield* Geometry.read(state, { document, binding: "7" } as Adapter.NodeBinding, "frame").pipe(
        Effect.flip,
        Effect.forkChild
      )
      yield* Deferred.await(reading)
      const close = yield* Contexts.closePage(state, page.id, { runBeforeUnload: false }).pipe(
        Effect.flip,
        Effect.forkChild
      )
      yield* Deferred.await(lost)
      yield* Deferred.fail(
        closeReply,
        new Protocol.ProtocolError({
          reason: new Protocol.NoReply({ method: "Target.closeTarget", timeout: Duration.seconds(5) })
        })
      )
      yield* Fiber.join(close)
      const error = yield* Fiber.join(read)
      assert(error.reason._tag === "Gone", JSON.stringify(error.reason))
      assert.deepStrictEqual(error.reason.target, { _tag: "Document", id: document })
      assert.deepStrictEqual(error.reason.reason, new Target.DocumentReplaced({}))
    }).pipe(Effect.scoped))

  it.effect("pdf refused while its page is closing by command fails as Gone with that reason", () =>
    Effect.gen(function*() {
      const { error } = yield* endUnder("page", "pdf", (page) => {
        page.closing = new Target.PageClosed({ by: "command" })
      })
      assert(error.reason._tag === "Gone", `${error.reason._tag}: ${JSON.stringify(error.reason)}`)
      assert.deepStrictEqual(error.reason.reason, new Target.PageClosed({ by: "command" }))
    }).pipe(Effect.scoped))

  for (
    const [name, arrange] of [
      ["on a page that isn't closing", () => {}],
      // A `beforeunload` prompt can still keep the page open
      ["on a page only asked to close", (page: State.PageEntry) => {
        page.closeRequested = new Target.PageClosed({ by: "command" })
      }]
    ] as const
  ) {
    it.effect(`pdf refused ${name} stays the protocol's error`, () =>
      Effect.gen(function*() {
        const { error } = yield* endUnder("page", "pdf", arrange)
        assert(error.reason._tag === "Protocol", `${error.reason._tag}: ${JSON.stringify(error.reason)}`)
        assert.deepStrictEqual(error.reason.error.reason, printingFailed)
      }).pipe(Effect.scoped))
  }

  for (const name of ["geometry", "setInputFilesWithFile"] as const) {
    it.effect(`${name} fails as a replaced document when Chromium has lost a live page's frame`, () =>
      Effect.gen(function*() {
        const { error, document } = yield* endUnder("sameProcess", name)
        assert(error.reason._tag === "Gone", `${error.reason._tag}: ${JSON.stringify(error.reason)}`)
        assert.deepStrictEqual(error.reason.target, { _tag: "Document", id: document })
        assert.deepStrictEqual(error.reason.reason, new Target.DocumentReplaced({}))
      }).pipe(Effect.scoped))
  }

  it.effect("geometry keeps the page's reason when a frame is lost as the page closes by command", () =>
    Effect.gen(function*() {
      const { error } = yield* endUnder("sameProcess", "geometry", (page) => {
        page.closing = new Target.PageClosed({ by: "command" })
      })
      assert(error.reason._tag === "Gone", `${error.reason._tag}: ${JSON.stringify(error.reason)}`)
      assert.strictEqual(error.reason.target._tag, "Page")
      assert.deepStrictEqual(error.reason.reason, new Target.PageClosed({ by: "command" }))
    }).pipe(Effect.scoped))

  // A `beforeunload` prompt can still keep the page open, so a frame lost meanwhile says nothing of it
  for (
    const [of, name, lost] of [
      ["frame", "contentFrame", "a child frame's session ends"],
      ["sameProcess", "geometry", "Chromium has lost a child frame"]
    ] as const
  ) {
    it.effect(`${name} fails as a replaced document when ${lost} on a page only asked to close`, () =>
      Effect.gen(function*() {
        const { error, document } = yield* endUnder(of, name, (page) => {
          page.closeRequested = new Target.PageClosed({ by: "command" })
        })
        assert(error.reason._tag === "Gone", `${error.reason._tag}: ${JSON.stringify(error.reason)}`)
        assert.deepStrictEqual(error.reason.target, { _tag: "Document", id: document })
        assert.deepStrictEqual(error.reason.reason, new Target.DocumentReplaced({}))
      }).pipe(Effect.scoped))
  }

  it.effect("contentFrame fails as a replaced document when only its frame's session ends", () =>
    Effect.gen(function*() {
      const { error, document } = yield* endUnder("frame", "contentFrame")
      assert(error.reason._tag === "Gone", `${error.reason._tag}: ${JSON.stringify(error.reason)}`)
      assert.deepStrictEqual(error.reason.target, { _tag: "Document", id: document })
      assert.deepStrictEqual(error.reason.reason, new Target.DocumentReplaced({}))
    }).pipe(Effect.scoped))
})

describe("CDP declarations on a page or context that has gone", () => {
  for (const kind of ["iframe", "worker"] as const) {
    for (const ends of [true, false]) {
      const name = ends
        ? `declares on a page whose ${kind} ends before answering`
        : `fails a page's declaration that its live ${kind} refuses`
      it.effect(name, () =>
        Effect.gen(function*() {
          const sent: Array<string> = []
          const child = {
            ...session,
            key: "child",
            send: (command: Protocol.Command<string, unknown, unknown>) =>
              Effect.suspend(() => {
                sent.push(command.method)
                return Effect.fail(
                  new Protocol.ProtocolError({
                    reason: ends
                      ? new Protocol.SessionEnded({ why: "detached" })
                      : new Protocol.Rejected({
                        method: command.method,
                        reason: "InvalidArgument",
                        code: -32000,
                        description: "no"
                      })
                  })
                )
              })
          } as unknown as ProtocolClient.Session
          const answering = { ...session, send: () => Effect.succeed({}) } as unknown as ProtocolClient.Session
          const { state, page, target } = yield* withPage(answering)
          target.configured = true
          Object.assign(target, { page })
          state.targets.set(answering, target)
          state.targets.set(child, {
            ...target,
            kind,
            targetId: "C1",
            session: child,
            scripts: new Map(),
            rendererChecked: Deferred.makeUnsafe()
          })
          Deferred.doneUnsafe(state.targets.get(child)!.rendererChecked!, Effect.void)
          const exit = yield* Declare.declare(state, { _tag: "Page", page: page.id }, {
            _tag: "Override",
            override: { _tag: "Locale", locale: "de-DE" }
          }).pipe(Effect.exit)
          assert.strictEqual(Exit.isSuccess(exit), ends, String(exit))
          assert.isNotEmpty(sent)
        }).pipe(Effect.scoped))
    }
  }

  const headers: Adapter.Declaration = {
    _tag: "Override",
    override: { _tag: "ExtraHeaders", headers: { "x-gone": "yes" } }
  }

  for (const scope of ["page", "context"] as const) {
    it.effect(`refuses a declaration on a ${scope} that has gone, registering and sending nothing`, () =>
      Effect.gen(function*() {
        const sent: Array<string> = []
        const recording = {
          ...session,
          send: (command: Protocol.Command<string, unknown, unknown>) =>
            Effect.sync(() => {
              sent.push(command.method)
              return {}
            })
        } as unknown as ProtocolClient.Session
        const { state, page, target } = yield* withPage(recording)
        target.ended = true
        Tree.endPage(state, page, new Target.PageClosed({ by: "command" }), "test")
        state.pages.delete(page.id)
        if (scope === "context") state.contexts.delete(page.context.id)
        const exit = yield* Declare.declare(
          state,
          scope === "page" ? { _tag: "Page", page: page.id } : { _tag: "UserContext", context: page.context.id },
          headers
        ).pipe(Effect.exit)
        const registered = state.registry.all().length
        assert.deepStrictEqual(
          {
            failure: Exit.isFailure(exit) ? (Cause.squash(exit.cause) as Adapter.AdapterError).reason?._tag : "none",
            registered,
            sent
          },
          { failure: "Gone", registered: 0, sent: [] }
        )
      }).pipe(Effect.scoped))
  }

  it.effect("fails a browser declaration when the connection ends its page session", () =>
    Effect.gen(function*() {
      const started = yield* Deferred.make<void>()
      const reply = yield* Deferred.make<unknown, Protocol.ProtocolError>()
      const wire = {
        ...session,
        send: () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(reply)))
      } as unknown as ProtocolClient.Session
      const { state, page, target } = yield* withPage(wire)
      Object.assign(target, { page, configured: true })
      state.targets.set(wire, target)
      const declaring = yield* Declare.declare(state, { _tag: "Browser" }, headers).pipe(Effect.forkChild)
      yield* Deferred.await(started)
      const reason = new Protocol.SessionEnded({ why: "connectionLost" })
      Targets.ended(state, wire, reason)
      yield* Deferred.fail(reply, new Protocol.ProtocolError({ reason }))
      const result = yield* Fiber.await(declaring)
      assert.isTrue(page.ended)
      assert.isTrue(Exit.isFailure(result), "the connection ended before the browser confirmed the write")
    }).pipe(Effect.scoped))

  // The page's session ends while the declaration's command to it is unanswered
  for (const scope of ["page", "context"] as const) {
    it.effect(`settles a ${scope}'s declaration when a page closes before answering it`, () =>
      Effect.gen(function*() {
        const started = yield* Deferred.make<void>()
        const reply = yield* Deferred.make<unknown, Protocol.ProtocolError>()
        const closing = {
          ...session,
          send: (command: Protocol.Command<string, unknown, unknown>) =>
            command.method === "Network.setExtraHTTPHeaders"
              ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(reply)))
              : Effect.succeed({})
        } as unknown as ProtocolClient.Session
        const { state, page, target } = yield* withPage(closing)
        target.configured = true
        Object.assign(target, { page })
        const otherSent: Array<string> = []
        if (scope === "context") {
          const otherSession = {
            ...session,
            key: "S2",
            send: (command: Protocol.Command<string, unknown, unknown>) =>
              Effect.sync(() => {
                otherSent.push(command.method)
                return {}
              })
          } as unknown as ProtocolClient.Session
          const otherTarget: State.TargetEntry = {
            ...target,
            targetId: "T2",
            session: otherSession,
            scripts: new Map()
          }
          state.targets.set(otherSession, otherTarget)
          const other: State.PageEntry = { ...page, id: state.ids.navigable(), targetId: "T2", target: otherTarget }
          Object.assign(otherTarget, { page: other })
          state.pages.set(other.id, other)
          const main = Tree.newFrame({
            frameId: "T2",
            id: other.id,
            page: other,
            parent: undefined,
            owner: otherTarget
          })
          state.frames.set("T2", main)
          state.navigables.set(other.id, main)
        }
        state.targets.set(closing, target)
        const declaring = yield* Declare.declare(
          state,
          scope === "page" ? { _tag: "Page", page: page.id } : { _tag: "UserContext", context: page.context.id },
          headers
        ).pipe(Effect.exit, Effect.forkChild)
        yield* Deferred.await(started)
        target.ended = true
        Tree.endPage(state, page, new Target.PageClosed({ by: "command" }), "test")
        yield* Deferred.fail(
          reply,
          new Protocol.ProtocolError({ reason: new Protocol.SessionEnded({ why: "detached" }) })
        )
        const exit = yield* Fiber.join(declaring)
        const failure = Exit.isFailure(exit) ? Cause.squash(exit.cause) as Adapter.AdapterError : undefined
        if (scope === "page") assert.strictEqual(failure?.reason?._tag, "Gone", String(failure))
        else {
          assert.strictEqual(failure, undefined, String(failure))
          assert.include(otherSent, "Network.setExtraHTTPHeaders")
        }
      }).pipe(Effect.scoped))
  }
})

describe("a paused request Chromium reports failed", () => {
  const paused = Effect.fnUntraced(function*(reply: Effect.Effect<object, Protocol.ProtocolError>) {
    const written = yield* Deferred.make<void>()
    const calls: Array<string> = []
    const { state, page, target, facts } = yield* withPage({
      ...session,
      send: (command: Protocol.Command<string, unknown, unknown>) =>
        Effect.suspend(() => {
          calls.push(command.method)
          return command.method === "Fetch.failRequest"
            ? Deferred.succeed(written, undefined).pipe(Effect.andThen(reply))
            : Effect.succeed({})
        })
    } as ProtocolClient.Session)
    Object.assign(target, { page })
    const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
    const event = { state, target, received: 0 }
    const url = `${origin}/image.png`
    yield* Declare.declare(state, { _tag: "Page", page: page.id }, {
      _tag: "Intercept",
      patterns: [url],
      phases: ["request"]
    })
    calls.length = 0
    handlers.apply("Network.requestWillBeSent", sent(url), event)
    handlers.apply("Fetch.requestPaused", {
      requestId: "F1",
      networkId: "R1",
      frameId: "T1",
      resourceType: "Fetch",
      request: sent(url).request
    }, event)
    const obligation = [...state.obligations.values()][0]!
    const fail = Effect.suspend(() => {
      handlers.apply("Network.loadingFailed", {
        requestId: "R1",
        timestamp: 1,
        type: "Fetch",
        errorText: "net::ERR_ABORTED",
        canceled: true
      }, event)
      return state.buffer.flush
    })
    const resolve = Obligations.resolve(state, obligation.id, { _tag: "Fail", error: "failed" })
    const ended = () => facts.flatMap((fact) => fact._tag === "ObligationEnded" ? [fact.reason] : [])
    return { state, obligation, written, calls, fail, resolve, ended }
  })

  const refusal = (description: string) =>
    new Protocol.ProtocolError({
      reason: new Protocol.Rejected({
        method: "Fetch.failRequest",
        reason: "InvalidArgument",
        code: -32602,
        description
      })
    })

  const replies = [
    { name: "accepted", reply: Effect.succeed({}), exit: "resolved" },
    { name: "refused as not held", reply: Effect.fail(refusal("Invalid InterceptionId.")), exit: "gone" },
    { name: "refused otherwise", reply: Effect.fail(refusal("Another refusal")), exit: "held" }
  ] as const

  for (const { exit: expected, name, reply } of replies) {
    for (const when of ["before", "during"] as const) {
      // Chromium holds a `keepalive` request it has reported failed, so the answer's reply decides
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
          assert.deepStrictEqual(request.calls.filter((method) => method === "Fetch.failRequest").length, 1)
          if (expected === "resolved") {
            assert.deepStrictEqual(exit, Exit.succeed(undefined))
            assert.deepStrictEqual(request.ended(), ["resolved"])
          } else if (expected === "gone") {
            assert.deepStrictEqual(exit, Exit.fail(Kit.ended({ _tag: "Obligation", id: request.obligation.id })))
            assert.deepStrictEqual(request.ended(), ["targetGone"])
          } else {
            assert.deepStrictEqual(exit, Exit.fail(Kit.protocolError(refusal("Another refusal"))))
            assert.deepStrictEqual(request.ended(), [])
            assert.isTrue(request.state.obligations.has(request.obligation.id))
          }
        }).pipe(Effect.scoped))
    }
  }
})
