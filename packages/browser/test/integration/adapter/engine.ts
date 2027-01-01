/**
 * The query and actionability engine, in each browser: the same requests, against the same pages,
 * must give the same answers on every backend, because the engine is ours and runs in the page.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { assert, describe, layer } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as SubscriptionRef from "effect/SubscriptionRef"
import { beforeEach } from "vitest"
import * as Browser from "../../../src/Browser.ts"
import * as Expect from "../../../src/Expect.ts"
import type * as Adapter from "../../../src/internal/adapter.ts"
import * as BrowserImpl from "../../../src/internal/browser.ts"
import * as Engine from "../../../src/internal/engine.ts"
import type { LocatorImpl } from "../../../src/internal/locator.ts"
import * as Operation from "../../../src/internal/operation.ts"
import * as Runtime from "../../../src/internal/runtime.ts"
import { pngRegion } from "../../pngRegion.ts"
import { type LinkGeometry, linkGeometry, wrappedLinkHtml, wrappedLinks } from "../wrappedLinks.ts"
import * as Connection from "./engineConnection.ts"
import { type Backend, site } from "./harness.ts"

const timeout = 60_000

const string = (value: string): Adapter.LocalValue => ({ _tag: "Value", value: { type: "string", value } })

/** The links a snapshot shows, each with the name of the node it is under, or that node's role when it has no name. */
const linkParents = (node: Engine.SnapNode): Array<[name: string, parent: string]> =>
  node.children.flatMap((child) =>
    child.role._tag === "Aria" && child.role.role === "link" && child.name._tag === "Accessible"
      ? [[child.name.value, node.name._tag === "None" ? node.role.role : node.name.value]]
      : linkParents(child)
  )

/** A page showing `html`, and a function that sends the engine a request in the world the library would use. */
const open = Effect.fnUntraced(function*(
  _backend: Backend,
  html: string,
  beforeInstall?: string,
  origin?: string,
  context?: "fresh"
) {
  const served = origin === undefined ? yield* site : { origin }
  const connection = yield* Connection.Shared
  const { adapter, page, context: userContext, facts } = yield* (context === "fresh"
    ? connection.freshPage
    : connection.page)
  const navigation = yield* adapter.navigate(
    page,
    `${served.origin}/fixture?html=${encodeURIComponent(html)}`,
    { referrer: Option.none(), referrerPolicy: Option.none() }
  )
  const ended = yield* facts.when("NavigationEnded", (fact) => fact.navigation === navigation)
  assert(ended.outcome._tag === "Committed")
  const document = ended.outcome.document
  yield* facts.when("DocumentReadiness", (fact) => fact.document === document && fact.readiness === "complete")
  // The utility world, or the page's where the backend makes no worlds, as the library chooses (`runtime.ts`)
  const capabilities = yield* SubscriptionRef.get(adapter.capabilities)
  const noWorlds = capabilities.entries.some((entry) =>
    entry.name === "isolatedWorlds" && entry.status === "unsupported"
  )
  const realm = yield* adapter.realm(
    document,
    noWorlds ? { _tag: "Main" } : { _tag: "Isolated", name: "__strider_utility__" }
  )
  const call = (functionDeclaration: string, args: ReadonlyArray<Adapter.LocalValue>) =>
    adapter.evaluate(realm, {
      functionDeclaration,
      arguments: args,
      awaitPromise: true,
      result: "value",
      userActivation: false
    })
  if (beforeInstall !== undefined) {
    const prepared = yield* call(beforeInstall, [])
    assert(prepared._tag === "Value", prepared._tag === "Exception" ? prepared.text : "")
  }
  const installed = yield* call(Engine.install, Engine.installArguments(adapter.info))
  assert(installed._tag === "Value", installed._tag === "Exception" ? installed.text : "")
  const send = Effect.fnUntraced(function*(request: Engine.Request) {
    const result = yield* call(Engine.run, [string(JSON.stringify(request))])
    assert(result._tag === "Value", result._tag === "Exception" ? result.text : "")
    assert(result.value.type === "string")
    // Decoded as the library decodes it, so every answer the tests see is one the schema accepts
    return yield* Engine.decodeResponse(result.value.value).pipe(Effect.orDie)
  })
  return { send, call, adapter, page, context: userContext, document, realm, facts }
})

const text = (value: string, exact = false): Engine.TextMatcher => ({ _tag: "String", value, exact })
const role = (
  name: string,
  accessibleName: Engine.TextMatcher | null = null,
  includeHidden = false
): Extract<Engine.Step, { readonly _tag: "Role" }> => ({
  _tag: "Role",
  role: name,
  name: accessibleName,
  description: null,
  includeHidden
})
const all: Engine.Checks = {
  rendered: true,
  visible: true,
  enabled: true,
  editable: false,
  notInert: true,
  inViewport: true,
  stable: 2,
  receivesPointer: true
}

const count = (response: Engine.Response) => {
  assert(response._tag === "Count", JSON.stringify(response))
  return response.count
}

// The accessible names of the elements marked data-t, in document order
const namesOf = (response: Engine.Response) => {
  assert(response._tag === "Roles", JSON.stringify(response))
  return response.roles.map((each) => each.name)
}
const marked: Engine.Request = { op: "role", steps: [{ _tag: "Css", selector: "[data-t]" }] }
// The roles of the elements marked data-t, in document order
const rolesOf = (response: Engine.Response) => {
  assert(response._tag === "Roles", JSON.stringify(response))
  return response.roles.map((each) => each.role)
}

// Count real rendering callbacks in the engine's realm, optionally changing the fixture at a chosen frame.
// This checks the sampling contract without depending on the machine's frame rate or wall-clock latency.
const countFrames = (onFrame = "") => `() => {
  const frame = globalThis.requestAnimationFrame.bind(globalThis)
  globalThis.engineTestFrames = 0
  globalThis.requestAnimationFrame = (callback) => frame((time) => {
    globalThis.engineTestFrames++
    ${onFrame}
    callback(time)
  })
}`

const point = (stable: number): Extract<Engine.Request, { op: "act" }> => ({
  op: "act",
  steps: [{ _tag: "Css", selector: "#go" }],
  checks: { ...all, stable },
  cap: 1000,
  action: { _tag: "Point", position: null, guard: false },
  apply: false
})

const framesRead = Effect.fnUntraced(function*(call: Effect.Success<ReturnType<typeof open>>["call"]) {
  const result = yield* call("() => globalThis.engineTestFrames", [])
  assert(result._tag === "Value")
  assert(result.value.type === "number")
  return result.value.value
})

/** Both rounds share one evaluation so the test controls what happens between them, independent of wire latency. */
const revalidate = Effect.fnUntraced(function*(
  call: Effect.Success<ReturnType<typeof open>>["call"],
  between: string,
  stable = 2
) {
  const result = yield* call(
    `async (json) => {
    const engine = globalThis[Symbol.for(${JSON.stringify(Engine.installKey)})]
    const request = JSON.parse(json)
    const first = JSON.parse(await engine.run(JSON.stringify({ ...request, stability: "capture" })))
    if (first._tag !== "Ready" || typeof first.stability !== "string") throw new Error("No stability evidence")
    ${between}
    const before = globalThis.engineTestFrames
    const response = await engine.run(JSON.stringify({
      ...request, checks: { ...request.checks, stable: ${stable} }, stability: first.stability
    }))
    return JSON.stringify({ response, frames: globalThis.engineTestFrames - before })
  }`,
    [string(JSON.stringify(point(2)))]
  )
  assert(result._tag === "Value", result._tag === "Exception" ? result.text : "")
  assert(result.value.type === "string")
  const measured = JSON.parse(result.value.value) as { response: string; frames: number }
  return { response: yield* Engine.decodeResponse(measured.response).pipe(Effect.orDie), frames: measured.frames }
})

/** Count live browser resources, rather than assuming that a canceled host fiber stops page execution. */
const trackCooperativeResources = `() => {
  const resources = globalThis.engineTestResources = { timers: new Set(), frames: new Set(), observers: new Set(), listeners: new Set() }
  const timer = globalThis.setTimeout.bind(globalThis)
  const clear = globalThis.clearTimeout.bind(globalThis)
  const frame = globalThis.requestAnimationFrame.bind(globalThis)
  const cancel = globalThis.cancelAnimationFrame.bind(globalThis)
  globalThis.setTimeout = (callback, delay) => {
    const id = timer(() => { resources.timers.delete(id); callback() }, delay)
    resources.timers.add(id)
    return id
  }
  globalThis.clearTimeout = (id) => { resources.timers.delete(id); clear(id) }
  globalThis.requestAnimationFrame = (callback) => {
    const id = frame((time) => { resources.frames.delete(id); callback(time) })
    resources.frames.add(id)
    return id
  }
  globalThis.cancelAnimationFrame = (id) => { resources.frames.delete(id); cancel(id) }
  // The methods, not the constructor, which launched stock WebKit keeps for the engine before this runs
  const { observe, disconnect } = MutationObserver.prototype
  MutationObserver.prototype.observe = function(...args) { resources.observers.add(this); return observe.apply(this, args) }
  MutationObserver.prototype.disconnect = function() { resources.observers.delete(this); return disconnect.call(this) }
  // The prototype's, which the engine takes as it installs, not the window's own. Firefox's isolated worlds ignore a
  // second replacement, so a case that needs registration to fail names the types in engineTestRefusedTypes
  const { addEventListener: add, removeEventListener: remove } = EventTarget.prototype
  EventTarget.prototype.addEventListener = function(type, callback, options) {
    if (globalThis.engineTestRefusedTypes?.includes(type)) throw new Error("No listener for " + type)
    resources.listeners.add(callback)
    add.call(this ?? globalThis, type, callback, options)
  }
  EventTarget.prototype.removeEventListener = function(type, callback, options) {
    resources.listeners.delete(callback)
    remove.call(this ?? globalThis, type, callback, options)
  }
  Object.defineProperty(globalThis, Symbol.for("@usestrider/browser/clock/real"), {
    value: {
      setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout,
      requestAnimationFrame: globalThis.requestAnimationFrame, cancelAnimationFrame: globalThis.cancelAnimationFrame,
      now: performance.now.bind(performance)
    }
  })
  globalThis.cancelAnimationFrame = () => { throw Error("The engine canceled a virtual frame") }
}`

/** Drive the saved real clock deterministically, including automatic terminal-result eviction. */
const controlledCooperativeClock = `() => {
  (${trackCooperativeResources})()
  const real = globalThis[Symbol.for("@usestrider/browser/clock/real")]
  const resources = globalThis.engineTestResources
  let time = 0
  let sequence = 10000
  const timers = new Map()
  real.now = () => time
  real.setTimeout = (callback, delay) => {
    const id = ++sequence
    timers.set(id, { at: time + delay, callback })
    resources.timers.add(id)
    return id
  }
  real.clearTimeout = (id) => { timers.delete(id); resources.timers.delete(id) }
  globalThis.engineTestAdvance = (millis) => {
    time += millis
    while (true) {
      const due = [...timers].filter(([, timer]) => timer.at <= time).sort((a, b) => a[1].at - b[1].at)[0]
      if (!due) break
      timers.delete(due[0]); resources.timers.delete(due[0]); due[1].callback()
    }
  }
}`

/** Execute the opt-in wire protocol in one evaluation to control frame ordering. */
const cooperativeExercise = Effect.fnUntraced(function*(
  call: Effect.Success<ReturnType<typeof open>>["call"],
  script: string
) {
  const declaration = Engine.cooperate
  assert.strictEqual(typeof declaration, "string", "The engine must expose cooperative execution")
  const result = yield* call(
    `async () => {
    const invoke = ${declaration}
    const command = async (value) => JSON.parse(await invoke(JSON.stringify({
      document: "test-document", operation: "test-operation", session: "test-session", ...value
    })))
    ${script}
  }`,
    []
  )
  assert(result._tag === "Value", result._tag === "Exception" ? result.text : "")
  assert(result.value.type === "string")
  return JSON.parse(result.value.value)
})

export const engine = (backend: Backend) =>
  describe(`${backend.name} engine`, () => {
    let shared: Effect.Success<ReturnType<typeof Connection.make>>
    const isolated = new Set<string>()
    const fixture = Layer.effect(
      Connection.Shared,
      Effect.gen(function*() {
        shared = yield* Connection.make(backend)
        return shared
      })
    ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeSocket.layerWebSocketConstructor)))
    layer(fixture, { excludeTestServices: true })(
      (it) => {
        it.effect("installs where the page has removed the constructors it takes", () =>
          Effect.gen(function*() {
            const { call, send } = yield* open(
              backend,
              "<p>Seen</p>",
              // Not deleted: Firefox's sandbox has them from the window behind it, which a delete leaves there
              `() => {
                for (const name of [
                  "CSSStyleSheet", "Event", "InputEvent", "IntersectionObserver", "Map", "MutationObserver",
                  "WeakMap", "WeakRef", "XMLSerializer"
                ]) Object.defineProperty(globalThis, name, { value: undefined, configurable: true })
              }`
            )
            assert.strictEqual(count(yield* send({ op: "count", steps: [{ _tag: "Css", selector: "p" }] })), 1)
            // The missing observer is still named if the page removes the error constructor after installation.
            const removed = yield* call(
              `() => { Object.defineProperty(globalThis, "TypeError", { value: undefined, configurable: true }) }`,
              []
            )
            assert(removed._tag === "Value")
            const waited = yield* call(Engine.run, [string(JSON.stringify(
              {
                op: "expect",
                steps: [{ _tag: "Css", selector: "#absent" }],
                expectation: { _tag: "Visible" },
                cap: 100
              } satisfies Engine.Request
            ))])
            // Launched stock WebKit kept them as the document started, so there nothing is missing
            const kept = yield* call(
              `() => globalThis[Symbol.for("@usestrider/browser/constructors")] !== undefined`,
              []
            )
            assert.deepStrictEqual(kept, {
              _tag: "Value",
              value: { type: "boolean", value: backend.name.startsWith("WebKit") }
            })
            if (backend.name.startsWith("WebKit")) {
              assert(waited._tag === "Value" && waited.value.type === "string", JSON.stringify(waited))
              assert.strictEqual(JSON.parse(waited.value.value)._tag, "Expected")
              return
            }
            assert(waited._tag === "Exception", JSON.stringify(waited))
            assert.include(waited.text, "The page has no MutationObserver")
          }), timeout)

        it.effect(
          "reports a missing role cache when a match appears during an expectation round",
          () =>
            Effect.gen(function*() {
              const { adapter, call } = yield* open(
                backend,
                "<main></main>",
                `() => { Object.defineProperty(globalThis, "Map", { value: undefined, configurable: true }) }`
              )
              const request = {
                op: "expect",
                steps: [{ _tag: "Css", selector: "h1" }],
                expectation: { _tag: "Role", expected: "heading" },
                cap: 500
              } satisfies Engine.Request
              const result = yield* call(
                `async function(request) {
                const round = (${Engine.run})(request)
                document.querySelector("main").append(document.createElement("h1"))
                return await round
              }`,
                [string(JSON.stringify(request))]
              )
              const capabilities = yield* SubscriptionRef.get(adapter.capabilities)
              if (
                capabilities.entries.some((entry) => entry.name === "isolatedWorlds" && entry.status === "unsupported")
              ) {
                assert(result._tag === "Value" && result.value.type === "string", JSON.stringify(result))
                assert.isTrue(JSON.parse(result.value.value).passed)
              } else {
                assert(result._tag === "Exception", JSON.stringify(result))
                assert.include(result.text, "The page has no Map")
              }
            }),
          timeout
        )

        it.effect(
          "releases a round's resources when a missing Map rejects an expectation",
          () =>
            Effect.gen(function*() {
              const { call } = yield* open(
                backend,
                "<main></main>",
                `() => {
                (${trackCooperativeResources})()
                Object.defineProperty(globalThis, "Map", { value: undefined, configurable: true })
              }`
              )
              const result = yield* call(
                `async () => {
                const invoke = ${Engine.run}
                const round = (selector, expectation, token) => invoke(JSON.stringify({
                  op: "expect", steps: [{ _tag: "Css", selector }], expectation, token, cap: 500
                }))
                const resources = globalThis.engineTestResources
                const counts = () => Object.fromEntries(Object.entries(resources).map(([key, set]) => [key, set.size]))
                const role = round("h1", { _tag: "Role", expected: "heading" })
                document.querySelector("main").append(document.createElement("h1"))
                const outcome = async (pending) => {
                  try { return JSON.parse(await pending).passed } catch (error) { return String(error) }
                }
                const roleResult = await outcome(role)
                const afterRole = counts()
                const viewportResult = await outcome(round("#absent", { _tag: "Viewport", inViewport: false, ratio: 0 }, "v"))
                const afterViewport = counts()
                const kept = globalThis[Symbol.for("@usestrider/browser/constructors")]?.Map !== undefined
                return JSON.stringify({ roleResult, afterRole, viewportResult, afterViewport, kept })
              }`,
                []
              )
              assert(result._tag === "Value" && result.value.type === "string", JSON.stringify(result))
              const { roleResult, afterRole, viewportResult, afterViewport, kept } = JSON.parse(result.value.value)
              for (const outcome of [roleResult, viewportResult]) {
                if (kept) {
                  assert.isTrue(outcome)
                } else assert.include(outcome, "The page has no Map")
              }
              const released = { timers: 0, frames: 0, observers: 0, listeners: 0 }
              assert.deepStrictEqual({ afterRole, afterViewport }, { afterRole: released, afterViewport: released })
            }),
          timeout
        )

        it.effect(
          "releases what a round, a watch or a cooperative wait started when its setup throws partway",
          () =>
            Effect.gen(function*() {
              // The last listener each one adds fails
              const { call } = yield* open(
                backend,
                "<title>Waiting</title>",
                `() => {
                (${trackCooperativeResources})()
                globalThis.engineTestRefusedTypes = ["focusout", "readystatechange"]
              }`
              )
              const result = yield* cooperativeExercise(
                call,
                `
              const run = (request) => (${Engine.run})(JSON.stringify(request))
              const request = { op: "expect", steps: [], cap: 2000,
                expectation: { _tag: "Title", expected: { _tag: "String", value: "Ready", exact: true } } }
              const observed = {}
              const record = async (name, start) => {
                let outcome
                try { outcome = JSON.stringify(await start()) } catch (error) { outcome = String(error) }
                const left = Object.values(globalThis.engineTestResources).map((set) => set.size)
                observed[name] = { outcome, left }
              }
              await record("round", () => run(request))
              await record("watch", () => run({ op: "change", token: null, next: "watch", signals: "all", cap: 2000 }))
              await record("cooperative", async () => {
                const first = await command({ command: "start", budget: 2000, request: { ...request,
                  expectation: { _tag: "URL", expected: { _tag: "String", value: "absent", exact: true } } } })
                return await command({ command: "resume", token: first.token, left: 2000, decision: "continue" })
              })
              return JSON.stringify(observed)
            `
              )
              for (const name of ["round", "watch", "cooperative"]) {
                assert.include(result[name].outcome, "No listener for", name)
                assert.deepStrictEqual(result[name].left, [0, 0, 0, 0], name)
              }
            }),
          timeout
        )

        it.effect("releases an ordinary round when registering a page listener throws", () =>
          Effect.gen(function*() {
            const { call } = yield* open(
              backend,
              "<title>Waiting</title>",
              `() => {
                (${trackCooperativeResources})()
                const add = globalThis.addEventListener
                const listeners = Object.create(null)
                globalThis.addEventListener = (type, listener, options) => {
                  (listeners[type] ??= new Set()).add(listener)
                  add(type, listener, options)
                }
              }`
            )
            const result = yield* call(
              `async () => {
                // The installed engine still has Set. The page's registration wrapper reads its own global.
                Object.defineProperty(globalThis, "Set", { value: undefined, configurable: true })
                const request = { op: "expect", steps: [], cap: 100,
                  expectation: { _tag: "Title", expected: { _tag: "String", value: "Ready", exact: true } } }
                let outcome
                try { outcome = JSON.parse(await (${Engine.run})(JSON.stringify(request))).passed }
                catch (error) { outcome = String(error) }
                const left = Object.values(globalThis.engineTestResources).map((set) => set.size)
                return JSON.stringify({ outcome, left })
              }`,
              []
            )
            assert(result._tag === "Value" && result.value.type === "string", JSON.stringify(result))
            const { outcome, left } = JSON.parse(result.value.value)
            if (outcome !== false) {
              assert.include(outcome, "Set")
            }
            assert.deepStrictEqual(left, [0, 0, 0, 0])
          }), timeout)

        it.effect("stops Web Animations started by chained finish handlers during a capture", () =>
          Effect.gen(function*() {
            const { call, send } = yield* open(backend, "<div id=\"box\"></div>")
            yield* call(
              `function() {
                const box = document.querySelector('#box')
                const frames = [{ opacity: 0 }, { opacity: 1 }]
                const first = box.animate(frames, { duration: 1000000 })
                first.onfinish = () => {
                  const second = box.animate(frames, { duration: 1000000 })
                  second.onfinish = () => {
                    globalThis.captureAnimation = box.animate(frames, { duration: 1000, iterations: Infinity })
                  }
                }
              }`,
              []
            )
            yield* send({ op: "animationsStop", token: "capture" })
            // Let the finish events queued by preparation run while the capture still holds its token.
            const during = yield* call(
              `async function() {
                await new Promise(resolve => requestAnimationFrame(resolve))
                return globalThis.captureAnimation?.playState
              }`,
              []
            )
            yield* send({ op: "animationsResume", token: "capture" })
            assert.deepStrictEqual(during, { _tag: "Value", value: { type: "string", value: "idle" } })
          }))

        it.effect("stops animations started after a finish handler replays the same animation", () =>
          Effect.gen(function*() {
            const { call, send } = yield* open(backend, "<div id=\"box\"></div>")
            yield* call(
              `function() {
                const box = document.querySelector('#box')
                const frames = [{ opacity: 0 }, { opacity: 1 }]
                const first = box.animate(frames, { duration: 1000000 })
                first.onfinish = () => {
                  first.play()
                  first.onfinish = () => {
                    globalThis.captureAnimation = box.animate(frames, { duration: 1000, iterations: Infinity })
                  }
                }
              }`,
              []
            )
            yield* send({ op: "animationsStop", token: "capture" })
            // Let the finish events queued by preparation run while the capture still holds its token.
            const during = yield* call(
              `async function() {
                await new Promise(resolve => requestAnimationFrame(resolve))
                return globalThis.captureAnimation?.playState
              }`,
              []
            )
            yield* send({ op: "animationsResume", token: "capture" })
            assert.deepStrictEqual(during, { _tag: "Value", value: { type: "string", value: "idle" } })
          }))

        it.effect("keeps animations stopped until the last overlapping capture resumes", () =>
          Effect.gen(function*() {
            const { call, send } = yield* open(backend, "<div id=\"box\"></div>")
            yield* call(
              `function() {
              globalThis.captureAnimation = document.querySelector('#box').animate(
                [{ opacity: 0 }, { opacity: 1 }], { duration: 1000, iterations: Infinity }
              )
            }`,
              []
            )
            yield* send({ op: "animationsStop", token: "first" })
            yield* send({ op: "animationsStop", token: "second" })
            yield* send({ op: "animationsResume", token: "first" })
            const during = yield* call("function() { return globalThis.captureAnimation.playState }", [])
            yield* send({ op: "animationsResume", token: "second" })
            assert.deepStrictEqual(during, { _tag: "Value", value: { type: "string", value: "idle" } })
            const after = yield* call("function() { return globalThis.captureAnimation.playState }", [])
            assert.deepStrictEqual(after, { _tag: "Value", value: { type: "string", value: "running" } })
          }))
        it.effect(
          "change watch remembers a mutation before its wait without a rendering frame",
          () =>
            Effect.gen(function*() {
              const { call } = yield* open(backend, "<p>before</p>", controlledCooperativeClock)
              const result = yield* call(
                `async () => {
              const engine = globalThis[Symbol.for(${JSON.stringify(Engine.installKey)})]
              const send = async (token, next, cap) =>
                JSON.parse(await engine.run(JSON.stringify({ op: "change", steps: [], token, next, cap })))
              const first = await send(null, "first", 0)
              document.querySelector("p").textContent = "after"
              await Promise.resolve()
              const next = await send(first.token, "second", 0)
              const foreign = await send("another-document", "third", 0)
              return JSON.stringify({ first, next, foreign })
            }`,
                []
              )
              assert(result._tag === "Value" && result.value.type === "string")
              const observed = JSON.parse(result.value.value)
              assert.strictEqual(observed.first.changed, false)
              assert.strictEqual(observed.first.token, "first")
              assert.strictEqual(observed.next.changed, true)
              assert.strictEqual(observed.next.token, "second")
              assert.strictEqual(observed.foreign.changed, true)
            }),
          timeout
        )

        it.effect(
          "change watch release settles pending waits without rearming and releases resources",
          () =>
            Effect.gen(function*() {
              const { call } = yield* open(backend, "<p>unchanged</p>", controlledCooperativeClock)
              const result = yield* call(
                `async () => {
              const engine = globalThis[Symbol.for(${JSON.stringify(Engine.installKey)})]
              const send = async (request) => JSON.parse(await engine.run(JSON.stringify(request)))
              const arm = (next) => send({ op: "change", steps: [], token: null, next, cap: 0 })
              const sizes = () =>
                Object.fromEntries(Object.entries(globalThis.engineTestResources).map(([key, value]) => [key, value.size]))
              const first = await arm("first")
              await send({ op: "unwatch", token: first.token })
              const forgotten = await send({ op: "change", steps: [], token: first.token, next: "forgotten", cap: 0 })
              await send({ op: "unwatch", token: forgotten.token })
              const second = await arm("second")
              const live = sizes().observers
              const pending = send({ op: "change", steps: [], token: second.token, next: "successor", cap: 1000 })
              await send({ op: "unwatch", token: second.token })
              const released = await pending
              // Released again, the token is unknown, so it is remembered as a marker until a watch would expire
              await send({ op: "unwatch", token: second.token })
              const afterRelease = sizes()
              globalThis.engineTestAdvance(60000)
              return JSON.stringify({ forgotten: forgotten.changed, live, released, afterRelease, afterExpiry: sizes() })
            }`,
                []
              )
              assert(result._tag === "Value" && result.value.type === "string")
              const observed = JSON.parse(result.value.value)
              assert.isTrue(observed.forgotten)
              assert.strictEqual(observed.live, 1)
              assert.deepStrictEqual(observed.released, { _tag: "Watching", changed: false, token: "" })
              assert.deepStrictEqual(observed.afterRelease, { timers: 1, frames: 0, observers: 0, listeners: 0 })
              assert.deepStrictEqual(observed.afterExpiry, { timers: 0, frames: 0, observers: 0, listeners: 0 })
            }),
          timeout
        )

        it.effect(
          "change watch released before a pending answer never arms its successor",
          () =>
            Effect.gen(function*() {
              const { call } = yield* open(backend, "<p>unchanged</p>", controlledCooperativeClock)
              const result = yield* call(
                `async () => {
              const engine = globalThis[Symbol.for(${JSON.stringify(Engine.installKey)})]
              const send = async (request) => JSON.parse(await engine.run(JSON.stringify(request)))
              await send({ op: "change", steps: [], token: null, next: "first", cap: 0, signals: "mutations" })
              const live = globalThis.engineTestResources.observers.size
              const pending = send({ op: "change", steps: [], token: "first", next: "next", cap: 10, signals: "mutations" })
              await send({ op: "unwatch", token: "next" })
              globalThis.engineTestAdvance(10)
              const answer = await pending
              const resources = globalThis.engineTestResources
              const beforeExpiry = { observers: resources.observers.size, frames: resources.frames.size, listeners: resources.listeners.size }
              globalThis.engineTestAdvance(60000)
              return JSON.stringify({ answer, live, beforeExpiry,
                afterExpiry: Object.fromEntries(Object.entries(resources).map(([key, value]) => [key, value.size])) })
            }`,
                []
              )
              assert(result._tag === "Value" && result.value.type === "string")
              const observed = JSON.parse(result.value.value)
              assert.strictEqual(observed.answer.changed, false)
              assert.strictEqual(observed.live, 1)
              assert.deepStrictEqual(observed.beforeExpiry, { observers: 0, frames: 0, listeners: 0 })
              assert.deepStrictEqual(observed.afterExpiry, { timers: 0, frames: 0, observers: 0, listeners: 0 })
            }),
          timeout
        )

        it.effect("change watch expiry settles a wait already consuming that watch", () =>
          Effect.gen(function*() {
            const { call } = yield* open(backend, "<p>unchanged</p>", controlledCooperativeClock)
            const result = yield* call(
              `async () => {
              const engine = globalThis[Symbol.for(${JSON.stringify(Engine.installKey)})]
              const first = JSON.parse(await engine.run(JSON.stringify({ op: "change", steps: [], token: null, cap: 0 })))
              globalThis.engineTestAdvance(59999)
              let settled = false
              engine.run(JSON.stringify({ op: "change", steps: [], token: first.token, cap: 1000 })).then(() => { settled = true })
              globalThis.engineTestAdvance(1001)
              for (let i = 0; i < 10; i++) await Promise.resolve()
              return JSON.stringify({ settled })
            }`,
              []
            )
            assert(result._tag === "Value" && result.value.type === "string")
            assert.isTrue(JSON.parse(result.value.value).settled)
          }), timeout)

        it.effect("accepts an XPath document root result and skips the non-element node", () =>
          Effect.gen(function*() {
            const { send } = yield* open(backend, "<b>inside</b>")
            assert.strictEqual(
              count(
                yield* send({
                  op: "count",
                  steps: [{ _tag: "XPath", expression: "/" }]
                })
              ),
              0
            )
          }), timeout)

        it.effect(
          "reads only a chained XPath expression's start from its scope, so a union's later branch is absolute",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(backend, "<div id=\"scope\"><a>inside</a></div><b>outside</b>")
              for (const [expression, expected] of [["//a | //b", 2], [".//a | .//b", 1]] as const) {
                assert.strictEqual(
                  count(
                    yield* send({
                      op: "count",
                      steps: [{ _tag: "Css", selector: "#scope" }, { _tag: "XPath", expression }]
                    })
                  ),
                  expected,
                  expression
                )
              }
            }),
          timeout
        )

        it.effect(
          "rewrites only an XPath leading step, preserving root unions and parenthesized paths",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(backend, "<a>outside</a><div id=\"scope\"><a>inside</a></div>")
              for (
                const [expression, expected] of [
                  [" \t\n//a", 1],
                  ["/ a", 1],
                  ["(//a)[1]", 1],
                  ["(//a)[.='outside']", 1],
                  ["/ | //a", 2],
                  [" \t/ \n| //a", 2],
                  ["/ \t\n", 0]
                ] as const
              ) {
                assert.strictEqual(
                  count(
                    yield* send({
                      op: "count",
                      steps: [{ _tag: "Css", selector: "#scope" }, { _tag: "XPath", expression }]
                    })
                  ),
                  expected,
                  expression
                )
              }
            }),
          timeout
        )

        it.effect(
          "evaluates XPath within a shadow tree when CSS supplies its context element",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                "<div id=\"host\"></div>",
                `() => {
                document.getElementById("host").attachShadow({ mode: "open" }).innerHTML =
                  '<section id="scope"><b>inside</b></section>'
              }`
              )
              assert.strictEqual(
                count(
                  yield* send({
                    op: "count",
                    steps: [{ _tag: "XPath", expression: "//b" }]
                  })
                ),
                0
              )
              assert.strictEqual(
                count(
                  yield* send({
                    op: "count",
                    steps: [{ _tag: "Css", selector: "#scope" }, { _tag: "XPath", expression: "//b" }]
                  })
                ),
                1
              )
            }),
          timeout
        )

        it.effect(
          "keeps XPath snapshot evaluation independent of a replaced global after installation",
          () =>
            Effect.gen(function*() {
              const { send, call } = yield* open(backend, "<b>inside</b>")
              const replaced = yield* call(`() => { globalThis.XPathResult = undefined }`, [])
              assert.strictEqual(replaced._tag, "Value")
              assert.strictEqual(
                count(
                  yield* send({
                    op: "count",
                    steps: [{ _tag: "XPath", expression: "//b" }]
                  })
                ),
                1
              )
            }),
          timeout
        )

        it.effect("reuses same-frame stability inside a reachable scrolling layout", () =>
          Effect.gen(function*() {
            const { call } = yield* open(
              backend,
              `<div style="height:100px;overflow:auto"><button id="go">Go</button><div style="height:600px"></div></div>`,
              countFrames()
            )
            const result = yield* revalidate(call, "")
            assert.strictEqual(result.response._tag, "Ready")
            assert.strictEqual(result.frames, 0)
          }), timeout)

        // A button far larger than its scroller: the centre of its viewport-clipped box lies outside the scrollport
        const largeInScroller =
          `<div style="width:200px;height:200px;overflow:auto"><button id="go" style="width:6000px;height:6000px;border-width:8px">Go</button></div>`
        // Counts every rendering update, not only the engine's frame callbacks: a clipping observation waits for an
        // update through an intersection observer. The counter's callback is registered first in each update, so a
        // round that ends in an update's frame callbacks has counted that update.
        const countUpdates = `() => {
          const frame = globalThis.requestAnimationFrame.bind(globalThis)
          globalThis.engineTestUpdates = 0
          const tick = () => { globalThis.engineTestUpdates++; frame(tick) }
          frame(tick)
        }`
        const updatesDuring = Effect.fnUntraced(function*(
          call: Effect.Success<ReturnType<typeof open>>["call"],
          request: Extract<Engine.Request, { op: "act" }>,
          revalidated: boolean
        ) {
          const result = yield* call(
            `async (json) => {
            const engine = globalThis[Symbol.for(${JSON.stringify(Engine.installKey)})]
            const request = JSON.parse(json)
            let before = globalThis.engineTestUpdates
            const first = JSON.parse(await engine.run(JSON.stringify({ ...request, stability: "capture" })))
            if (!${revalidated}) return JSON.stringify({ response: first, updates: globalThis.engineTestUpdates - before })
            if (first._tag !== "Ready" || typeof first.stability !== "string") throw new Error("No stability evidence")
            before = globalThis.engineTestUpdates
            const response = JSON.parse(await engine.run(JSON.stringify({ ...request, stability: first.stability })))
            return JSON.stringify({ response, updates: globalThis.engineTestUpdates - before })
          }`,
            [string(JSON.stringify(request))]
          )
          assert(result._tag === "Value", result._tag === "Exception" ? result.text : "")
          assert(result.value.type === "string")
          const measured = JSON.parse(result.value.value) as { response: unknown; updates: number }
          return {
            response: yield* Engine.decodeResponse(JSON.stringify(measured.response)).pipe(Effect.orDie),
            updates: measured.updates
          }
        })

        it.effect("reuses same-frame stability on an element larger than its scroller", () =>
          Effect.gen(function*() {
            const { call } = yield* open(backend, largeInScroller, countUpdates)
            // A point already in view: no round scrolls, so the rounds differ only in how they check clipping
            const result = yield* updatesDuring(call, {
              ...point(2),
              action: { _tag: "Point", position: { x: 50, y: 50 }, guard: false }
            }, true)
            assert.strictEqual(result.response._tag, "Ready", JSON.stringify(result.response))
            // The button is painted inside the scrollport, so no clipping observation waits for an update
            assert.strictEqual(result.updates, 0)
          }), timeout)

        it.effect("scrolls an explicit position's point before sampling stability", () =>
          Effect.gen(function*() {
            const { call } = yield* open(backend, largeInScroller, countUpdates)
            const result = yield* updatesDuring(call, {
              ...point(2),
              action: { _tag: "Point", position: { x: 1900, y: 1910 }, guard: false }
            }, false)
            assert.strictEqual(result.response._tag, "Ready", JSON.stringify(result.response))
            // The first sample scrolls the point without waiting; stability then takes one sample in each of the
            // next `stable + 1` updates, with no observation between them: 3 updates for `stable: 2`
            assert.strictEqual(result.updates, 3)
          }), timeout)

        for (const mutation of ["disable", "replace"] as const) {
          it.effect(`rechecks readiness after clipping observation: ${mutation}`, () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<style>#s{height:40px;overflow:auto}#go{margin-top:120px}#tail{height:300px}</style><div id="s"><button id="go">Go</button><div id="tail"></div></div>`,
                `() => {
                  // The engine reads the observed box in its callback, so the page changes right before its answer
                  let changed = false
                  Object.defineProperty(IntersectionObserverEntry.prototype, "intersectionRect", { get() {
                    if (!changed) {
                      changed = true
                      const go = document.getElementById("go")
                      ${
                        mutation === "disable"
                          ? "go.disabled = true"
                          : `go.outerHTML = '<button id="go" disabled>Replacement</button>'`
                      }
                      document.getElementById("s").scrollTop = 120
                    }
                    return { width: 20, height: 20 }
                  } })
                }`
              )
              const response = yield* send({
                ...point(0),
                checks: { ...all, stable: 0, receivesPointer: false },
                action: { _tag: "Focus" },
                apply: true,
                cap: 200
              })
              assert.strictEqual(response._tag, "NotReady", JSON.stringify(response))
              if (response._tag === "NotReady") {
                assert(response.history.some((reason) => reason._tag === "Disabled"))
              }
            }), timeout)
        }

        for (const ending of ["cancel", "departure"] as const) {
          it.effect(
            `cooperative clipping ${ending} stops the pending observation before scrolling`,
            () =>
              Effect.gen(function*() {
                const { call } = yield* open(
                  backend,
                  `<style>#s{height:40px;overflow:auto}#go{margin-top:120px}#tail{height:300px}</style><div id="s"><button id="go">Go</button><div id="tail"></div></div>`,
                  `() => {
                  const { observe } = IntersectionObserver.prototype
                  globalThis.clippingObservations = 0
                  let started
                  globalThis.clippingStarted = new Promise(resolve => { started = resolve })
                  IntersectionObserver.prototype.observe = function(element) {
                    observe.call(this, element)
                    if (++globalThis.clippingObservations === 2) started()
                  }
                }`
                )
                const request = point(0)
                const result = yield* cooperativeExercise(
                  call,
                  `
                document.querySelector('#s').scrollTop = 0
                const first = await command({ command: "start", budget: 2000, request: ${JSON.stringify(request)} })
                const r = document.querySelector('#go').getBoundingClientRect()
                const geometry = { x: r.x, y: r.y, width: r.width, height: r.height, innerWidth, innerHeight }
                const pending = command({ command: "resume", token: first.token, left: 2000, decision: "continue" })
                await globalThis.clippingStarted
                const observations = globalThis.clippingObservations
                ${
                  ending === "cancel"
                    ? "await command({ command: \"cancel\" })"
                    : "dispatchEvent(new Event(\"pagehide\"))"
                }
                const reply = await pending
                return JSON.stringify({ geometry, observations, reply, scrollTop: document.querySelector('#s').scrollTop })
              `
                )
                assert.strictEqual(result.observations, 2, JSON.stringify(result))
                assert.strictEqual(result.reply._tag, ending === "departure" ? "Departed" : "Disposed")
                assert.strictEqual(result.scrollTop, 0, "A stopped round must not scroll after its observation")
              }),
            timeout
          )
        }

        for (const cooperative of [false, true]) {
          it.effect(
            `keeps waiting after a baseline when a later blocker recovers with cooperative=${cooperative}`,
            () =>
              Effect.gen(function*() {
                const { send, call } = yield* open(
                  backend,
                  "<button id=\"go\">Go</button>",
                  countFrames("document.getElementById(\"go\").disabled = globalThis.engineTestFrames === 1")
                )
                for (const sample of [false, true]) {
                  yield* call(
                    "() => { globalThis.engineTestFrames = 0; document.getElementById(\"go\").disabled = false }",
                    []
                  )
                  const request = { ...point(2), sample }
                  const response = cooperative
                    ? (yield* cooperativeExercise(
                      call,
                      `
                    let reply = await command({ command: "start", budget: 2000, request: ${JSON.stringify(request)} })
                    for (let i = 0; i < 20 && reply._tag === "Check"; i++) {
                      reply = await command({ command: "resume", token: reply.token, left: 2000, decision: "continue" })
                    }
                    return JSON.stringify(reply)
                  `
                    )).response
                    : yield* send(request)
                  // The first sample sees only a stable-layout baseline. A later transient blocker must keep
                  // waiting in that same round, just as the ordinary round above does.
                  assert(response?._tag === "Ready", JSON.stringify({ sample, response }))
                }
              }),
            timeout
          )
        }

        for (const cooperative of [false, true]) {
          for (const rendered of [false, true]) {
            it.effect(
              `waits past a stability baseline to Ready in the first round with cooperative=${cooperative} rendered=${rendered}`,
              () =>
                Effect.gen(function*() {
                  const { send, call } = yield* open(backend, "<button id=\"go\">Go</button>", countFrames())
                  const request = { ...point(2), checks: { ...point(2).checks, rendered }, sample: true }
                  const response = cooperative
                    ? (yield* cooperativeExercise(
                      call,
                      `
                    let reply = await command({ command: "start", budget: 2000, request: ${JSON.stringify(request)} })
                    // Each later sample asks the host to check its handlers again.
                    for (let i = 0; i < 20 && reply._tag === "Check"; i++) {
                      reply = await command({ command: "resume", token: reply.token, left: 2000, decision: "continue" })
                    }
                    return JSON.stringify(reply)
                  `
                    ))
                    : { response: yield* send(request) }
                  // A still, enabled button: the first sample only takes the stability baseline, which is not
                  // evidence, so the round keeps waiting and comes back Ready instead of returning early.
                  assert(response.response?._tag === "Ready", JSON.stringify(response))
                }),
              timeout
            )
          }
        }

        it.effect("returns initial action evidence before waiting for another sample", () =>
          Effect.gen(function*() {
            const { send, call } = yield* open(backend, "<button id=\"go\" disabled>Go</button>", countFrames())
            const request = { ...point(2), sample: true }
            const response = yield* send(request)
            assert(response._tag === "NotReady")
            assert.deepStrictEqual(response.reason, { _tag: "Disabled" })
            assert.deepStrictEqual(response.history, [{ _tag: "Disabled" }])
            assert.strictEqual(response.checked, true)
            assert.strictEqual(yield* framesRead(call), 0)
          }), timeout)

        for (const kind of ["expect", "act"] as const) {
          it.effect(`cooperative initial ${kind} samples after the host checks handlers`, () =>
            Effect.gen(function*() {
              const { call } = yield* open(
                backend,
                "<button id=\"go\" disabled>Actual</button>",
                controlledCooperativeClock
              )
              const request = kind === "act"
                ? { ...point(2), sample: true }
                : {
                  op: "expect",
                  steps: [{ _tag: "Css", selector: "#go" }],
                  cap: 0,
                  expectation: {
                    _tag: "Text",
                    expected: [{ _tag: "String", value: "Expected", exact: true }],
                    list: false
                  }
                }
              const result = yield* cooperativeExercise(
                call,
                `
                let reply = await command({ command: "start", budget: 500, request: ${JSON.stringify(request)} })
                const started = reply._tag
                globalThis.engineTestAdvance(10)
                reply = await command({ command: "resume", token: reply.token, left: 490, decision: "continue" })
                if (reply._tag === "Check") await command({ command: "cancel" })
                return JSON.stringify({ started, reply })
              `
              )
              assert.strictEqual(result.started, "Check")
              assert.strictEqual(result.reply._tag, "Done")
              if (kind === "act") {
                assert.deepStrictEqual(result.reply.response.reason, { _tag: "Disabled" })
                assert.strictEqual(result.reply.response.checked, true)
              } else {
                assert.strictEqual(result.reply.response.observed, "Actual")
                assert.strictEqual(result.reply.response.passed, false)
              }
            }), timeout)
        }

        for (const ending of ["cancel", "departure"] as const) {
          it.effect(
            `cooperative viewport ${ending} releases its pending round immediately`,
            () =>
              Effect.gen(function*() {
                const { call } = yield* open(backend, "<div>Missing target</div>", controlledCooperativeClock)
                const result = yield* cooperativeExercise(
                  call,
                  `
                const first = await command({ command: "start", budget: 2000, request: {
                  op: "expect", steps: [{ _tag: "Css", selector: "#absent" }],
                  expectation: { _tag: "Viewport", ratio: 0, inViewport: true }, cap: 2000
                } })
                const pending = command({ command: "resume", token: first.token, left: 2000, decision: "continue" })
                ${
                  ending === "cancel"
                    ? "await command({ command: \"cancel\" })"
                    : "dispatchEvent(new Event(\"pagehide\"))"
                }
                const remaining = Object.values(globalThis.engineTestResources).map((set) => set.size)
                globalThis.engineTestAdvance(100)
                await pending
                return JSON.stringify(remaining)
              `
                )
                assert.deepStrictEqual(result, [0, 0, 0, 0])
              }),
            timeout
          )
        }
        it.effect(
          "cooperative viewport expiry retains observations from its final round",
          () =>
            Effect.gen(function*() {
              const { call } = yield* open(backend, "<div>Missing target</div>", controlledCooperativeClock)
              const result = yield* cooperativeExercise(
                call,
                `
              const first = await command({ command: "start", budget: 50, request: {
                op: "expect", steps: [{ _tag: "Css", selector: "#absent" }],
                expectation: { _tag: "Viewport", ratio: 0, inViewport: true }, cap: 50
              } })
              const pending = command({ command: "resume", token: first.token, left: 50, decision: "continue" })
              globalThis.engineTestAdvance(50)
              const resumed = await pending
              const terminal = await command({ command: "finish" })
              return JSON.stringify({ resumed, terminal })
            `
              )
              assert.strictEqual(result.terminal._tag, "Done")
              assert.deepStrictEqual(result.terminal.response.observed, { matches: 0 })
              assert.strictEqual(result.resumed._tag, "Done")
            }),
          timeout
        )
        it.effect(
          "capped rounds end on frames at their cap when the page's timers fire late",
          () =>
            Effect.gen(function*() {
              // The engine's timers never fire, as a coalesced timer can fire late; frames and `now()` keep real time
              const { call } = yield* open(
                backend,
                "<div>Missing target</div>",
                `() => {
              (${trackCooperativeResources})()
              const real = globalThis[Symbol.for("@usestrider/browser/clock/real")]
              let sequence = 10000
              real.setTimeout = () => ++sequence
              real.clearTimeout = () => {}
            }`
              )
              const cap = 150
              const result = yield* cooperativeExercise(
                call,
                `
              const engine = globalThis[Symbol.for(${JSON.stringify(Engine.installKey)})]
              // A real timer of the test's own bounds a round that waits only for its held cap timer
              const timed = async (run) => {
                const start = performance.now()
                const ended = await Promise.race([
                  run().then(() => performance.now() - start),
                  new Promise((resume) => globalThis.setTimeout(() => resume(null), 2000))
                ])
                return ended
              }
              const missing = [{ _tag: "Css", selector: "#absent" }]
              const expect = await timed(() => engine.run(JSON.stringify({
                op: "expect", steps: missing, cap: ${cap},
                expectation: { _tag: "Text", expected: [{ _tag: "String", value: "x", exact: true }], list: false }
              })))
              const viewport = await timed(() => engine.run(JSON.stringify({
                op: "expect", steps: missing, cap: ${cap},
                expectation: { _tag: "Viewport", ratio: 0, inViewport: true }
              })))
              const cooperative = await timed(async () => {
                let reply = await command({ command: "start", budget: ${cap}, request: {
                  op: "expect", steps: missing, cap: ${cap},
                  expectation: { _tag: "Text", expected: [{ _tag: "String", value: "x", exact: true }], list: false }
                } })
                while (reply._tag === "Check") {
                  reply = await command({ command: "resume", token: reply.token, left: ${cap}, decision: "continue" })
                }
              })
              return JSON.stringify({ expect, viewport, cooperative })
            `
              )
              // A few frames past the cap, far short of the test's own two-second bound
              for (const round of ["expect", "viewport", "cooperative"] as const) {
                const elapsed = result[round] as number | null
                assert(elapsed !== null && elapsed >= cap && elapsed < cap + 150, `${round}: ${JSON.stringify(result)}`)
              }
            }),
          timeout
        )
        it.effect(
          "cooperative viewport keeps its last ratio while another observation is pending",
          () =>
            Effect.gen(function*() {
              const { call } = yield* open(
                backend,
                "<div id=\"target\">Target</div>",
                `() => {
              (${controlledCooperativeClock})()
              let observations = 0
              const { observe } = IntersectionObserver.prototype
              // Only the first observation is ever answered
              IntersectionObserver.prototype.observe = function(element) {
                if (++observations === 1) observe.call(this, element)
              }
              Object.defineProperty(IntersectionObserverEntry.prototype, "intersectionRatio", { get: () => 0 })
            }`
              )
              const result = yield* cooperativeExercise(
                call,
                `
              const first = await command({ command: "start", budget: 50, request: {
                op: "expect", steps: [{ _tag: "Css", selector: "#target" }],
                expectation: { _tag: "Viewport", ratio: 0, inViewport: true }, cap: 50
              } })
              const next = await command({ command: "resume", token: first.token, left: 50, decision: "continue" })
              const pending = command({ command: "resume", token: next.token, left: 50, decision: "continue" })
              globalThis.engineTestAdvance(50)
              await pending
              return JSON.stringify(await command({ command: "finish" }))
            `
              )
              assert.strictEqual(result._tag, "Done")
              assert.deepStrictEqual(result.response.observed, { matches: 1, ratio: 0 })
            }),
          timeout
        )
        it.effect(
          "cooperative viewport answers at its first complete observation after a provisional one",
          () =>
            Effect.gen(function*() {
              const { call } = yield* open(backend, "<div id=\"target\">Target</div>", controlledCooperativeClock)
              const result = yield* cooperativeExercise(
                call,
                `
              const first = await command({ command: "start", budget: 60000, request: {
                op: "expect", steps: [{ _tag: "Css", selector: "#target" }],
                expectation: { _tag: "Viewport", ratio: 0, inViewport: false }, cap: 60000, provisional: true
              } })
              const reply = await command({ command: "resume", token: first.token, left: 60000, decision: "continue" })
              if (reply._tag === "Check") await command({ command: "cancel" })
              return JSON.stringify(reply)
            `
              )
              assert.deepStrictEqual(result, {
                _tag: "Done",
                response: { _tag: "Expected", passed: false, observed: { matches: 1, ratio: 1 }, changed: false }
              })
            }),
          timeout
        )
        it.effect("cooperative viewport accepts a target whose geometry keeps changing", () =>
          Effect.gen(function*() {
            const { call } = yield* open(
              backend,
              "<div id=\"moving\" style=\"width:100px;height:100px\">Moving</div>",
              `() => {
                const { observe } = IntersectionObserver.prototype
                let offset = 0
                // Each observation's target moves before the observer answers
                IntersectionObserver.prototype.observe = function(element) {
                  observe.call(this, element)
                  document.querySelector('#moving').style.transform = 'translateX(' + ++offset + 'px)'
                }
              }`
            )
            const result = yield* cooperativeExercise(
              call,
              `
              let reply = await command({ command: "start", budget: 2000, request: {
                op: "expect", steps: [{ _tag: "Css", selector: "#moving" }],
                expectation: { _tag: "Viewport", ratio: 0, inViewport: true }, cap: 2000
              } })
              let checks = 0
              while (reply._tag === "Check" && checks++ < 8) {
                reply = await command({ command: "resume", token: reply.token, left: 2000, decision: "continue" })
              }
              await command({ command: "cancel" })
              return JSON.stringify(reply)
            `
            )
            assert.strictEqual(result._tag, "Done")
            assert.isTrue(result.response.passed)
          }), timeout)
        it.effect(
          "cooperative viewport yields before checking an overlay arriving during a round",
          () =>
            Effect.gen(function*() {
              const { call } = yield* open(
                backend,
                "<div id=\"done\" hidden>Done</div>",
                countFrames(`
              document.querySelector('#done').hidden = false
              if (!document.querySelector('#overlay')) document.body.insertAdjacentHTML('beforeend', '<div id="overlay">Overlay</div>')
            `)
              )
              const result = yield* cooperativeExercise(
                call,
                `
              let reply = await command({ command: "start", budget: 2000, request: {
                op: "expect", steps: [{ _tag: "Css", selector: "#done" }], expectation: { _tag: "Viewport", ratio: 0, inViewport: true }, cap: 2000
              } })
              if (reply._tag !== "Check") throw Error("No initial check")
              reply = await command({ command: "resume", token: reply.token, left: 2000, decision: "continue" })
              const overlayBeforeCheck = document.querySelector('#overlay') !== null
              const yielded = reply._tag
              document.querySelector('#overlay')?.remove()
              reply = await command({ command: "resume", token: reply.token, left: 2000, decision: "invalidate" })
              return JSON.stringify({ yielded, overlayBeforeCheck, reply })
            `
              )
              assert.strictEqual(result.yielded, "Check")
              assert.isTrue(result.overlayBeforeCheck)
              assert.strictEqual(result.reply._tag, "Done")
              assert.isTrue(result.reply.response.passed)
            }),
          timeout
        )
        it.effect(
          "cooperative expectation yields before checking an overlay arriving during a round",
          () =>
            Effect.gen(function*() {
              const { call } = yield* open(
                backend,
                "<div id=\"done\" hidden>Done</div>",
                countFrames(`
              document.querySelector('#done').hidden = false
              if (!document.querySelector('#overlay')) document.body.insertAdjacentHTML('beforeend', '<div id="overlay">Overlay</div>')
            `)
              )
              const result = yield* cooperativeExercise(
                call,
                `
              let reply = await command({ command: "start", budget: 2000, request: {
                op: "expect", steps: [{ _tag: "Css", selector: "#done" }], expectation: { _tag: "Visible" }, cap: 2000
              } })
              if (reply._tag !== "Check") throw Error("No initial check")
              reply = await command({ command: "resume", token: reply.token, left: 2000, decision: "continue" })
              const overlayBeforeCheck = document.querySelector('#overlay') !== null
              const yielded = reply._tag
              document.querySelector('#overlay')?.remove()
              reply = await command({ command: "resume", token: reply.token, left: 2000, decision: "invalidate" })
              return JSON.stringify({ yielded, overlayBeforeCheck, reply })
            `
              )
              assert.strictEqual(result.yielded, "Check")
              assert.isTrue(result.overlayBeforeCheck)
              assert.strictEqual(result.reply._tag, "Done")
              assert.isTrue(result.reply.response.passed)
            }),
          timeout
        )
        it.effect("cooperative no-handler resumes preserve stable-frame sampling", () =>
          Effect.gen(function*() {
            const { call } = yield* open(backend, "<button id=\"go\">Go</button>", countFrames())
            const result = yield* cooperativeExercise(
              call,
              `
              let reply = await command({ command: "start", budget: 2000, request: ${JSON.stringify(point(2))} })
              let checks = 0
              while (reply._tag === "Check" && checks++ < 10) {
                reply = await command({ command: "resume", token: reply.token, left: 2000, decision: "continue" })
              }
              return JSON.stringify({ reply, checks, frames: globalThis.engineTestFrames })
            `
            )
            assert.strictEqual(result.reply._tag, "Done")
            assert.strictEqual(result.reply.response._tag, "Ready")
            assert.strictEqual(result.frames, 2)
            assert.strictEqual(result.checks, 3)
          }), timeout)
        it.effect(
          "cooperative invalidation discards earlier samples and resolved elements",
          () =>
            Effect.gen(function*() {
              const { call } = yield* open(backend, "<button id=\"go\">Go</button>", countFrames())
              const result = yield* cooperativeExercise(
                call,
                `
              let reply = await command({ command: "start", budget: 2000, request: ${JSON.stringify(point(2))} })
              reply = await command({ command: "resume", token: reply.token, left: 2000, decision: "continue" })
              document.querySelector('#go').outerHTML = '<button id="go" style="margin-left:80px">New</button>'
              const before = globalThis.engineTestFrames
              reply = await command({ command: "resume", token: reply.token, left: 2000, decision: "invalidate" })
              while (reply._tag === "Check") reply = await command({ command: "resume", token: reply.token, left: 2000, decision: "continue" })
              const frames = globalThis.engineTestFrames - before
              const fresh = await command({ command: "start", budget: 2000, request: ${JSON.stringify(point(0))} })
              const beforeRendered = globalThis.engineTestFrames
              const invalidated = await command({ command: "resume", token: fresh.token, left: 2000, decision: "invalidate" })
              const renderedFrames = globalThis.engineTestFrames - beforeRendered
              const completed = await command({ command: "resume", token: invalidated.token, left: 2000, decision: "continue" })
              return JSON.stringify({ reply, frames, invalidated, renderedFrames, completed })
            `
              )
              assert.strictEqual(result.reply.response._tag, "Ready")
              assert.include(result.reply.response.element, "New")
              assert.strictEqual(result.frames, 2)
              assert.strictEqual(result.invalidated._tag, "Check")
              assert.strictEqual(result.renderedFrames, 1)
              assert.strictEqual(result.completed.response._tag, "Ready")
            }),
          timeout
        )
        it.effect("cooperative final checks restart before in-page application", () =>
          Effect.gen(function*() {
            const { call } = yield* open(backend, "<input id=\"go\">")
            const request = {
              ...point(0),
              checks: { ...all, rendered: false, stable: 0 },
              action: { _tag: "Focus" },
              apply: true
            }
            const result = yield* cooperativeExercise(
              call,
              `
              const first = await command({ command: "start", budget: 2000, request: ${JSON.stringify(request)} })
              const reply = await command({ command: "resume", token: first.token, left: 2000, decision: "restart" })
              const replay = await command({ command: "resume", token: first.token, left: 2000, decision: "continue" })
              return JSON.stringify({ final: first.final, reply, replay, applied: document.activeElement.id === "go" })
            `
            )
            assert.isTrue(result.final)
            assert.strictEqual(result.reply._tag, "Restart")
            assert.strictEqual(result.replay._tag, "Disposed")
            assert.isFalse(result.applied)
          }), timeout)
        it.effect(
          "cooperative tokens enforce ownership, single use and cancellation during a frame wait",
          () =>
            Effect.gen(function*() {
              const { call } = yield* open(backend, "<button id=\"go\">Go</button>")
              const result = yield* cooperativeExercise(
                call,
                `
              const first = await command({ command: "start", budget: 2000, request: ${JSON.stringify(point(2))} })
              const wrongDocument = await command({ command: "resume", document: "other", token: first.token, left: 2000, decision: "continue" })
              const foreign = await command({ command: "resume", operation: "other", token: first.token, left: 2000, decision: "continue" })
              const pending = command({ command: "resume", token: first.token, left: 2000, decision: "continue" })
              const replay = await command({ command: "resume", token: first.token, left: 2000, decision: "continue" })
              await command({ command: "cancel" })
              const canceled = await pending
              const second = await command({ command: "start", budget: 2000, request: ${JSON.stringify(point(2))} })
              const departing = command({ command: "resume", token: second.token, left: 2000, decision: "continue" })
              dispatchEvent(new Event("pagehide"))
              const departed = await departing
              const afterNavigation = await command({ command: "resume", token: second.token, left: 2000, decision: "continue" })
              return JSON.stringify({ wrongDocument, foreign, replay, canceled, afterNavigation, departed })
            `
              )
              assert.strictEqual(result.departed._tag, "Departed")
              delete result.departed
              for (const response of Object.values(result)) {
                assert.strictEqual((response as { _tag: string })._tag, "Disposed")
              }
            }),
          timeout
        )
        it.effect(
          "cooperative start releases its session when a missing Promise stops its first wait",
          () =>
            Effect.gen(function*() {
              const { call } = yield* open(
                backend,
                "<button>Go</button>",
                `() => {
                (${trackCooperativeResources})()
                Object.defineProperty(globalThis, "Promise", { value: undefined, configurable: true })
              }`
              )
              const result = yield* cooperativeExercise(
                call,
                `
              const request = {
                op: "act", steps: [{ _tag: "Css", selector: "button" }], apply: false, cap: 2000,
                checks: ${JSON.stringify({ ...all, stable: 0 })}, action: { _tag: "Focus" }
              }
              const kept = globalThis[Symbol.for("@usestrider/browser/constructors")]?.Promise !== undefined
              let outcome
              try {
                outcome = (await command({ command: "start", budget: 2000, request }))._tag
                await command({ command: "cancel" })
              } catch (error) {
                outcome = String(error)
              }
              const left = Object.values(globalThis.engineTestResources).map((set) => set.size)
              return JSON.stringify({ kept, outcome, left })
            `
              )
              if (result.kept) {
                assert.strictEqual(result.outcome, "Check")
              } else assert.include(result.outcome, "The page has no Promise")
              assert.deepStrictEqual(result.left, [0, 0, 0, 0])
            }),
          timeout
        )
        it.effect(
          "cooperative cancellation and deadline expiry release observers, frames, timers and listeners",
          () =>
            Effect.gen(function*() {
              const { call } = yield* open(backend, "<div id=\"done\" hidden>Done</div>", trackCooperativeResources)
              const result = yield* cooperativeExercise(
                call,
                `
              const request = { op: "expect", steps: [{ _tag: "Css", selector: "#done" }], expectation: { _tag: "Visible" }, cap: 2000 }
              const first = await command({ command: "start", budget: 2000, request })
              const pending = command({ command: "resume", token: first.token, left: 2000, decision: "continue" })
              // The round arms its observer within a few microtasks, before the frame that ends it
              for (let i = 0; i < 50 && globalThis.engineTestResources.observers.size === 0; i++) await null
              const live = globalThis.engineTestResources.observers.size
              await command({ command: "cancel" })
              await pending
              const afterCancel = Object.values(globalThis.engineTestResources).map((set) => set.size)
              const second = await command({ command: "start", budget: 2000, request })
              const expired = await command({ command: "resume", token: second.token, left: 0, decision: "continue" })
              const afterExpiry = Object.values(globalThis.engineTestResources).map((set) => set.size)
              return JSON.stringify({ live, afterCancel, expired, afterExpiry })
            `
              )
              assert.strictEqual(result.live, 1)
              assert.deepStrictEqual(result.afterCancel, [0, 0, 0, 0])
              assert.strictEqual(result.expired._tag, "Done")
              assert.isFalse(result.expired.response.passed)
              assert.deepStrictEqual(result.afterExpiry, [0, 0, 0, 0])
            }),
          timeout
        )
        it.effect(
          "cooperative expiry while the host holds a token still answers with the timeout evidence",
          () =>
            Effect.gen(function*() {
              const { call } = yield* open(backend, "<button id=\"go\" hidden>Go</button>", controlledCooperativeClock)
              // The session expires while the host holds its token, whatever the frame timing: the virtual clock only
              // moves when advanced. Its resume must receive the terminal response the expiry computed (why the target
              // wasn't actionable), as a resume that arrives with no time left does, not Disposed.
              const result = yield* cooperativeExercise(
                call,
                `
              let control = await command({ command: "start", session: "control", budget: 2000, request: ${
                JSON.stringify(point(0))
              } })
              control = await command({ command: "resume", session: "control", token: control.token, left: 2000, decision: "continue" })
              const answered = await command({ command: "resume", session: "control", token: control.token, left: 0, decision: "continue" })
              let first = await command({ command: "start", session: "held", budget: 100, request: ${
                JSON.stringify(point(0))
              } })
              first = await command({ command: "resume", session: "held", token: first.token, left: 100, decision: "continue" })
              globalThis.engineTestAdvance(100)
              const expired = await command({ command: "resume", session: "held", token: first.token, left: 0, decision: "continue" })
              return JSON.stringify({ answered, held: first._tag, expired })
            `
              )
              assert.strictEqual(result.held, "Check")
              assert.strictEqual(result.answered._tag, "Done")
              assert.strictEqual(result.expired._tag, "Done", JSON.stringify(result.expired))
              assert.strictEqual(result.expired.response._tag, result.answered.response._tag)
              assert.deepStrictEqual(result.answered.response.reason, { _tag: "NotVisible" })
              assert.deepStrictEqual(result.expired.response.reason, { _tag: "NotVisible" })
              assert.deepStrictEqual(result.expired.response.history, [{ _tag: "NotVisible" }])
            }),
          timeout
        )
        it.effect(
          "cooperative expiry while a resume waits for a frame answers it, and retains the terminal",
          () =>
            Effect.gen(function*() {
              const { call } = yield* open(backend, "<button id=\"go\" hidden>Go</button>", controlledCooperativeClock)
              // The session's budget runs out while its resume is in the browser's frame wait, so the host holds no
              // token: the pending resume itself answers with the timeout evidence and no token. A later resume that
              // carries that missing token, as the original failing test did, is Disposed, and cancel clears the
              // retained terminal.
              const result = yield* cooperativeExercise(
                call,
                `
              const resources = () => Object.values(globalThis.engineTestResources).map((set) => set.size)
              let reply = await command({ command: "start", budget: 100, request: ${JSON.stringify(point(0))} })
              const pending = command({ command: "resume", token: reply.token, left: 100, decision: "continue" })
              globalThis.engineTestAdvance(100)
              const stopped = await pending
              const afterStop = resources()
              const tokenless = await command({ command: "resume", token: stopped.token, left: 0, decision: "continue" })
              await command({ command: "cancel" })
              const afterCancel = resources()
              return JSON.stringify({ stopped, tokenless, afterStop, afterCancel })
            `
              )
              assert.strictEqual(result.stopped._tag, "Done", JSON.stringify(result.stopped))
              assert.isTrue(result.stopped.retained)
              assert.isUndefined(result.stopped.token)
              assert.deepStrictEqual(result.stopped.response.reason, { _tag: "NotVisible" })
              assert.strictEqual(result.tokenless._tag, "Disposed")
              assert.deepStrictEqual(result.afterStop, [1, 0, 0, 1])
              assert.deepStrictEqual(result.afterCancel, [0, 0, 0, 0])
            }),
          timeout
        )
        it.effect(
          "cooperative expired observations are owned, consumed once, and cleared on cancel or departure",
          () =>
            Effect.gen(function*() {
              const { call } = yield* open(backend, "<div id=\"go\">actual</div>", controlledCooperativeClock)
              const result = yield* cooperativeExercise(
                call,
                `
              const resources = () => Object.values(globalThis.engineTestResources).map((set) => set.size)
              const request = { op: "expect", steps: [{ _tag: "Css", selector: "#go" }], cap: 1000,
                expectation: { _tag: "Text", expected: [{ _tag: "String", value: "expected", exact: true }], list: false } }
              const expired = async (session) => {
                document.querySelector('#go').textContent = "actual"
                let reply = await command({ command: "start", session, budget: 100, request })
                reply = await command({ command: "resume", session, token: reply.token, left: 100, decision: "continue" })
                globalThis.engineTestAdvance(100)
                document.querySelector('#go').textContent = "changed after expiry"
                return reply.token
              }
              const token = await expired("consume")
              const retained = resources()
              const foreignFinish = await command({ command: "finish", session: "consume", operation: "other" })
              const foreign = await command({ command: "resume", session: "consume", operation: "other", token, left: 0, decision: "continue" })
              const wrongDocument = await command({ command: "resume", session: "consume", document: "other", token, left: 0, decision: "continue" })
              const consumed = await command({ command: "resume", session: "consume", token, left: 0, decision: "continue" })
              const replay = await command({ command: "resume", session: "consume", token, left: 0, decision: "continue" })
              const afterConsumption = resources()
              document.querySelector('#go').textContent = "actual"
              const waiting = await command({ command: "start", session: "pending", budget: 100, request })
              const pending = command({ command: "resume", session: "pending", token: waiting.token, left: 100, decision: "continue" })
              globalThis.engineTestAdvance(100)
              const stopped = await pending
              const finished = await command({ command: "finish", session: "pending" })
              const finishedReplay = await command({ command: "resume", session: "pending", token: waiting.token, left: 0, decision: "continue" })
              const afterFinish = resources()
              const canceledToken = await expired("cancel")
              await command({ command: "cancel", session: "cancel" })
              const canceled = await command({ command: "resume", session: "cancel", token: canceledToken, left: 0, decision: "continue" })
              const afterCancel = resources()
              const departedToken = await expired("depart")
              dispatchEvent(new Event("pagehide"))
              const departed = await command({ command: "resume", session: "depart", token: departedToken, left: 0, decision: "continue" })
              const afterDeparture = resources()
              const abandonedToken = await expired("abandon")
              globalThis.engineTestAdvance(30000)
              const afterRetention = resources()
              const abandoned = await command({ command: "resume", session: "abandon", token: abandonedToken, left: 0, decision: "continue" })
              return JSON.stringify({ retained, foreignFinish, foreign, wrongDocument, consumed, replay, afterConsumption,
                stopped, finished, finishedReplay, afterFinish, canceled, afterCancel, departed, afterDeparture, abandoned, afterRetention })
            `
              )
              assert.deepStrictEqual(result.retained, [1, 0, 0, 1])
              assert.strictEqual(result.consumed._tag, "Done")
              assert.strictEqual(result.consumed.response.observed, "actual")
              assert.isFalse(result.consumed.response.passed)
              assert.isTrue(result.stopped.retained)
              assert.strictEqual(result.finished.response.observed, "actual")
              for (
                const key of [
                  "foreignFinish",
                  "foreign",
                  "wrongDocument",
                  "replay",
                  "finishedReplay",
                  "canceled",
                  "departed",
                  "abandoned"
                ]
              ) {
                assert.strictEqual(result[key]._tag, "Disposed", key)
              }
              for (
                const key of ["afterConsumption", "afterFinish", "afterCancel", "afterDeparture", "afterRetention"]
              ) {
                assert.deepStrictEqual(result[key], [0, 0, 0, 0], key)
              }
            }),
          timeout
        )
        it.effect(
          "cooperative abandoned terminal storage is bounded by count and serialized size",
          () =>
            Effect.gen(function*() {
              const { call } = yield* open(backend, "<div id=\"go\">actual</div>", controlledCooperativeClock)
              const result = yield* cooperativeExercise(
                call,
                `
              const request = { op: "expect", steps: [], cap: 1000, expectation: { _tag: "Title", expected: { _tag: "String", value: "expected", exact: true } } }
              const tokens = []
              for (let index = 0; index < 65; index++) {
                const session = "count-" + index
                const reply = await command({ command: "start", session, budget: 100, request })
                tokens.push(reply.token)
                globalThis.engineTestAdvance(100)
              }
              const oldest = await command({ command: "resume", session: "count-0", token: tokens[0], left: 0, decision: "continue" })
              const newest = await command({ command: "resume", session: "count-64", token: tokens[64], left: 0, decision: "continue" })
              dispatchEvent(new Event("pagehide"))
              document.title = "x".repeat(300000)
              const large = []
              for (let index = 0; index < 2; index++) {
                const session = "size-" + index
                let reply = await command({ command: "start", session, budget: 100, request })
                reply = await command({ command: "resume", session, token: reply.token, left: 100, decision: "continue" })
                large.push(reply.token)
                globalThis.engineTestAdvance(100)
              }
              const evicted = await command({ command: "resume", session: "size-0", token: large[0], left: 0, decision: "continue" })
              const kept = await command({ command: "resume", session: "size-1", token: large[1], left: 0, decision: "continue" })
              document.title = "x".repeat(600000)
              let oversized = await command({ command: "start", session: "oversized", budget: 100, request })
              oversized = await command({ command: "resume", session: "oversized", token: oversized.token, left: 100, decision: "continue" })
              globalThis.engineTestAdvance(100)
              oversized = await command({ command: "resume", session: "oversized", token: oversized.token, left: 0, decision: "continue" })
              return JSON.stringify({ oldest, newest, evicted, oversized, keptTag: kept._tag, observedLength: kept.response?.observed.length,
                resources: Object.values(globalThis.engineTestResources).map((set) => set.size) })
            `
              )
              assert.strictEqual(result.oldest._tag, "Disposed")
              assert.strictEqual(result.newest._tag, "Done")
              assert.strictEqual(result.evicted._tag, "Disposed")
              assert.strictEqual(result.oversized._tag, "Disposed")
              assert.strictEqual(result.keptTag, "Done")
              assert.strictEqual(result.observedLength, 300000)
              assert.deepStrictEqual(result.resources, [0, 0, 0, 0])
            }),
          timeout
        )
        it.effect(
          "cooperative runtime probes a top-document trigger while the target is cross-origin",
          () =>
            Effect.gen(function*() {
              const served = yield* site
              const browser = BrowserImpl.layer((sink) =>
                backend.connect(sink).pipe(Effect.map(({ adapter }) => adapter))
              )
              yield* Effect.gen(function*() {
                const page = yield* Browser.newPage()
                const child = `${served.crossSite}/fixture?html=${encodeURIComponent("<button id=\"go\">Go</button>")}`
                yield* page.goto(
                  `${served.origin}/fixture?html=${
                    encodeURIComponent(
                      `<div id="overlay">Overlay</div><iframe src="${child.replaceAll("&", "&amp;")}"></iframe>`
                    )
                  }`
                )
                const target = page.frame(page.locator("iframe")).locator("#go") as LocatorImpl
                const trigger = page.locator("#overlay") as LocatorImpl
                let probes = 0
                let removals = 0
                const reply = yield* Effect.gen(function*() {
                  const record = yield* Operation.record
                  return yield* Runtime.sendCooperative(
                    target.owner.runtime,
                    target.owner.page,
                    {
                      op: "expect",
                      steps: target.steps,
                      expectation: { _tag: "Visible" },
                      cap: 2000
                    },
                    record.id,
                    record.budget.at,
                    (routed, final) =>
                      Effect.gen(function*() {
                        assert.isFalse(final)
                        const visible = yield* Runtime.send(
                          trigger.owner.runtime,
                          trigger.owner.page,
                          { op: "visible", steps: trigger.steps },
                          record.id,
                          record.budget.at
                        )
                        assert.strictEqual(visible._tag, "Visible")
                        const top = yield* Runtime.openState(trigger.owner.page, record.id)
                        assert.notStrictEqual(routed.document, top.document.id)
                        assert.strictEqual(routed.hops.length, 1)
                        probes++
                        if (visible._tag === "Visible" && visible.visible) {
                          yield* page.evaluateInMainWorld(() =>
                            document.querySelector("#overlay")!.setAttribute("hidden", "")
                          )
                          removals++
                          return "invalidate" as const
                        }
                        return "continue" as const
                      })
                  )
                }).pipe(Operation.named("Test.cooperativeFrame"))
                assert(!("_tag" in reply))
                assert.strictEqual(reply.response._tag, "Expected")
                if (reply.response._tag === "Expected") {
                  assert.isTrue(reply.response.passed)
                }
                assert.isAtLeast(probes, 1)
                assert.strictEqual(removals, 1)
              }).pipe(Effect.scoped, Effect.provide(browser))
            }),
          timeout
        )
        it.effect(
          "cooperative runtime follows a navigation during a waiting round instead of failing",
          () =>
            Effect.gen(function*() {
              const served = yield* site
              const browser = BrowserImpl.layer((sink) =>
                backend.connect(sink).pipe(Effect.map(({ adapter }) => adapter))
              )
              yield* Effect.gen(function*() {
                const page = yield* Browser.newPage()
                const next = `${served.origin}/fixture?html=${encodeURIComponent("<div id=\"done\">Done</div>")}`
                // The page leaves while the engine waits; pagehide disposes the session, as a navigation does in
                // ordinary dispatch, and the target must then be found again in the new document.
                yield* page.goto(
                  `${served.origin}/fixture?html=${
                    encodeURIComponent(
                      `<div id="done" hidden>Done</div><script>setTimeout(() => { location.href = ${
                        JSON.stringify(next)
                      } }, 300)</script>`
                    )
                  }`
                )
                const target = page.locator("#done") as LocatorImpl
                const reply = yield* Effect.gen(function*() {
                  const record = yield* Operation.record
                  return yield* Runtime.sendCooperative(
                    target.owner.runtime,
                    target.owner.page,
                    { op: "expect", steps: target.steps, expectation: { _tag: "Visible" }, cap: 2000 },
                    record.id,
                    record.budget.at,
                    () => Effect.succeed("continue" as const)
                  )
                }).pipe(Operation.named("Test.cooperativeNavigation"), Effect.result)
                assert(reply._tag === "Success", JSON.stringify(reply))
                assert(!("_tag" in reply.success))
                assert.strictEqual(reply.success.response._tag, "Expected")
                if (reply.success.response._tag === "Expected") {
                  assert.isTrue(reply.success.response.passed)
                }
              }).pipe(Effect.scoped, Effect.provide(browser))
            }),
          timeout
        )
        it.effect(
          "owns viewport observers only during requested rounds and releases them independently",
          () =>
            Effect.gen(function*() {
              const { call, send } = yield* open(
                backend,
                `<div id="go" style="position:absolute;top:100000px;width:100px;height:100px"></div>`,
                `function() {
                globalThis.viewportActive = 0;
                globalThis.viewportCreated = 0;
                const active = new Set();
                const { observe, disconnect } = IntersectionObserver.prototype;
                IntersectionObserver.prototype.observe = function(element) {
                  if (!active.has(this)) globalThis.viewportCreated++;
                  active.add(this);
                  globalThis.viewportActive = active.size;
                  observe.call(this, element);
                };
                IntersectionObserver.prototype.disconnect = function() {
                  active.delete(this);
                  globalThis.viewportActive = active.size;
                  disconnect.call(this);
                };
              }`
              )
              yield* send({ op: "count", steps: [] })
              const result = yield* call(
                `async function() {
              const engine = globalThis[Symbol.for(${JSON.stringify(Engine.installKey)})];
              const unused = globalThis.viewportCreated;
              const request = { op: 'expect', steps: [{ _tag: 'Css', selector: '#go' }],
                expectation: { _tag: 'Viewport', ratio: 0, inViewport: true }, cap: 10000 };
              const first = engine.run(JSON.stringify({ ...request, token: 'first' }));
              const second = engine.run(JSON.stringify({ ...request, token: 'second' }));
              const during = globalThis.viewportActive;
              await engine.run(JSON.stringify({ op: 'expectStop', token: 'first' }));
              await first;
              const remaining = globalThis.viewportActive;
              await engine.run(JSON.stringify({ op: 'expectStop', token: 'second' }));
              await second;
              const stopped = globalThis.viewportActive;
              await engine.run(JSON.stringify({ ...request, cap: 100, token: 'timeout' }));
              const timedOut = globalThis.viewportActive;
              await engine.run(JSON.stringify({ ...request, token: 'success', expectation: {
                ...request.expectation, inViewport: false
              } }));
              return JSON.stringify({ unused, during, remaining, stopped, timedOut, success: globalThis.viewportActive });
            }`,
                []
              )
              assert(result._tag === "Value")
              assert(result.value.type === "string")
              assert.deepStrictEqual(JSON.parse(result.value.value), {
                unused: 0,
                during: 2,
                remaining: 1,
                stopped: 0,
                timedOut: 0,
                success: 0
              })
            }),
          timeout
        )

        it.effect(
          "returns a viewport round at its first complete observation after a provisional one",
          () =>
            Effect.gen(function*() {
              // The rounds' caps run on a clock only the test advances; frames and observers are the browser's
              const { call } = yield* open(backend, "<div id=\"target\">Target</div>", controlledCooperativeClock)
              const result = yield* call(
                `async function() {
              const engine = globalThis[Symbol.for(${JSON.stringify(Engine.installKey)})];
              const request = { op: 'expect', steps: [{ _tag: 'Css', selector: '#target' }],
                expectation: { _tag: 'Viewport', ratio: 0, inViewport: false } };
              const frames = (count) => new Promise((resume) => {
                const next = () => count-- > 0 ? requestAnimationFrame(next) : resume();
                next();
              });
              const settle = (round) => Promise.race([
                round.then((text) => JSON.parse(text)),
                frames(10).then(() => 'held')
              ]);
              const zero = engine.run(JSON.stringify({ ...request, cap: 0 }));
              globalThis.engineTestAdvance(0);
              const first = JSON.parse(await zero);
              // A round told its last observation was provisional answers once the observer has
              const pending = engine.run(JSON.stringify({ ...request, cap: 60000, token: 'pending', provisional: true }));
              const second = await settle(pending);
              if (second === 'held') await engine.run(JSON.stringify({ op: 'expectStop', token: 'pending' }));
              // Any other round still waits out its cap for the expectation to hold
              const held = engine.run(JSON.stringify({ ...request, cap: 60000, token: 'held' }));
              const third = await settle(held);
              globalThis.engineTestAdvance(60000);
              return JSON.stringify({ first, second, third, released: JSON.parse(await held) });
            }`,
                []
              )
              assert(result._tag === "Value")
              assert(result.value.type === "string")
              assert.deepStrictEqual(JSON.parse(result.value.value), {
                first: { _tag: "Expected", passed: false, observed: { matches: 1 }, changed: false, provisional: true },
                second: { _tag: "Expected", passed: false, observed: { matches: 1, ratio: 1 }, changed: false },
                third: "held",
                released: { _tag: "Expected", passed: false, observed: { matches: 1, ratio: 1 }, changed: true }
              })
            }),
          timeout
        )

        for (const publicExpectation of [false, true]) {
          const name = `${
            publicExpectation ? "public expectation" : "ordinary runtime"
          } follows a navigation during a waiting round`
          isolated.add(name)
          it.effect(
            name,
            () =>
              Effect.gen(function*() {
                const served = yield* site
                const browser = BrowserImpl.layer((sink) =>
                  backend.connect(sink).pipe(Effect.map(({ adapter }) => adapter))
                )
                yield* Effect.gen(function*() {
                  const page = yield* Browser.newPage()
                  const next = `${served.origin}/fixture?html=${encodeURIComponent("<div id=\"done\">Done</div>")}`
                  // Replace the document while the engine is waiting for the hidden target.
                  yield* page.goto(
                    `${served.origin}/fixture?html=${
                      encodeURIComponent(
                        `<div id="done" hidden>Done</div><script>setTimeout(() => { location.href = ${
                          JSON.stringify(next)
                        } }, 300)</script>`
                      )
                    }`
                  )
                  if (publicExpectation) {
                    yield* page.locator("#done").pipe(Expect.toBeVisible)
                    return
                  }
                  const target = page.locator("#done") as LocatorImpl
                  const reply = yield* Effect.gen(function*() {
                    const record = yield* Operation.record
                    return yield* Runtime.send(
                      target.owner.runtime,
                      target.owner.page,
                      { op: "expect", steps: target.steps, expectation: { _tag: "Visible" }, cap: 2000 },
                      record.id,
                      record.budget.at
                    )
                  }).pipe(Operation.named("Test.ordinaryNavigation"), Effect.result)
                  assert(reply._tag === "Success", JSON.stringify(reply))
                  assert.strictEqual(reply.success._tag, "Expected")
                  if (reply.success._tag === "Expected") {
                    assert.isTrue(reply.success.passed)
                  }
                }).pipe(Effect.scoped, Effect.provide(browser))
              }),
            timeout
          )
        }
        it.effect(
          "returns bounded rendering timing evidence with an ordinary action response",
          () =>
            Effect.gen(function*() {
              const { call } = yield* open(backend, "<button id=\"go\">Go</button>")
              const result = yield* call(Engine.run, [string(JSON.stringify(point(0)))])
              assert(result._tag === "Value")
              assert(result.value.type === "string")
              const response = JSON.parse(result.value.value)
              assert.strictEqual(response._tag, "Ready")
              assert.isAtLeast(response.__rendering.events.length, 1)
              assert.isAtMost(response.__rendering.events.length, 32)
              assert.strictEqual(response.__rendering.events[0].winner, "callback")
              assert.strictEqual(response.__rendering.events[0].clock, "page-performance-ms")
              assert.isNumber(response.__rendering.events[0].callback)
              const extension = yield* call(
                `() => Object.prototype.hasOwnProperty.call(
              globalThis, Symbol.for("@usestrider/browser/engine/cooperative/1")
            )`,
                []
              )
              assert(extension._tag === "Value" && extension.value.type === "boolean")
              assert.isFalse(extension.value.value)
            }),
          timeout
        )
        for (const state of ["pressed", "expanded", "selected"] as const) {
          it.effect(
            `includes ASCII case-insensitive ${state} in snapshots as in role filters`,
            () =>
              Effect.gen(function*() {
                const name = state === "selected" ? "tab" : "button"
                const html = `<div role="${name}" aria-${state}="TRUE">State</div>`
                const { send } = yield* open(backend, html)
                assert.strictEqual(count(yield* send({ op: "count", steps: [{ ...role(name), [state]: true }] })), 1)
                assert.strictEqual(count(yield* send({ op: "count", steps: [{ ...role(name), [state]: false }] })), 0)
                const snapshot = yield* send({ op: "snapshot", steps: null, interactivity: false, depth: null })
                assert(snapshot._tag === "Snapshot")
                assert.include(snapshot.root.children[0]!.states, state)
              }),
            timeout
          )
        }

        it.effect(
          "keeps a node's sole text child at the depth limit, and no mixed children",
          () =>
            Effect.gen(function*() {
              const { call, send } = yield* open(
                backend,
                `<ul><li>Sole <b>text</b></li><li>Mixed <button>Go</button></li></ul>`
              )
              const shape = (node: Engine.SnapNode): unknown => ({
                role: node.role.role,
                ...(node.name._tag === "None" ? {} : { name: node.name.value }),
                children: node.children.map(shape)
              })
              const list = yield* send({
                op: "snapshot",
                steps: [{ _tag: "Css", selector: "ul" }],
                interactivity: false,
                depth: 1
              })
              assert(list._tag === "Snapshot")
              assert.deepStrictEqual(shape(list.root), {
                role: "list",
                children: [
                  { role: "listitem", children: [{ role: "text", name: "Sole text", children: [] }] },
                  { role: "listitem", children: [] }
                ]
              })
              // The document's root at depth 0 is cut the same way
              const mixed = yield* send({ op: "snapshot", steps: null, interactivity: false, depth: 0 })
              assert(mixed._tag === "Snapshot")
              assert.deepStrictEqual(mixed.root.children, [])
              yield* call(`() => { document.body.innerHTML = "Only <i>text</i>" }`, [])
              const sole = yield* send({ op: "snapshot", steps: null, interactivity: false, depth: 0 })
              assert(sole._tag === "Snapshot")
              assert.deepStrictEqual(sole.root.children.map(shape), [{ role: "text", name: "Only text", children: [] }])
            }),
          timeout
        )

        it.effect(
          "uses native option selection before aria-selected in snapshots as in role filters",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<select multiple><option aria-selected="true">Unselected</option></select>`
              )
              assert.strictEqual(
                count(yield* send({ op: "count", steps: [{ ...role("option", null, true), selected: true }] })),
                0
              )
              assert.strictEqual(
                count(yield* send({ op: "count", steps: [{ ...role("option", null, true), selected: false }] })),
                1
              )
              const snapshot = yield* send({
                op: "snapshot",
                steps: [{ _tag: "Css", selector: "option" }],
                interactivity: false,
                depth: null
              })
              assert(snapshot._tag === "Snapshot")
              assert.notInclude(snapshot.root.states, "selected")
            }),
          timeout
        )

        it.effect(
          "shares state role gating and native details precedence with snapshots",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<article aria-pressed="true" aria-expanded="true" aria-selected="true">Article</article>
              <details open aria-expanded="false"><summary>Open</summary></details>
              <details aria-expanded="true"><summary>Closed</summary></details>
              <details role="button" open aria-expanded="false"><summary>Button open</summary></details>
              <details role="button" aria-expanded="true"><summary>Button closed</summary></details>
              <select multiple><option selected aria-selected="false">Selected</option></select>`
              )
              for (const state of ["pressed", "expanded", "selected"] as const) {
                for (const value of [true, false]) {
                  assert.strictEqual(
                    (yield* send({
                      op: "count",
                      steps: [{ ...role("article"), [state]: value }]
                    }))._tag,
                    "InvalidSelector"
                  )
                }
              }
              for (const value of [true, false]) {
                assert.strictEqual(
                  (yield* send({
                    op: "count",
                    steps: [{ ...role("group"), expanded: value }]
                  }))._tag,
                  "InvalidSelector"
                )
                assert.strictEqual(
                  count(
                    yield* send({
                      op: "count",
                      steps: [{ ...role("button"), expanded: value }]
                    })
                  ),
                  1
                )
                assert.strictEqual(
                  count(
                    yield* send({
                      op: "count",
                      steps: [{ ...role("option", null, true), selected: value }]
                    })
                  ),
                  value ? 1 : 0
                )
              }
              for (
                const [selector, expected] of [
                  ["article", []],
                  ["details:nth-of-type(1)", ["expanded"]],
                  ["details:nth-of-type(2)", []],
                  ["details:nth-of-type(3)", ["expanded"]],
                  ["details:nth-of-type(4)", []],
                  ["option", ["selected"]]
                ] as const
              ) {
                const snapshot = yield* send({
                  op: "snapshot",
                  steps: [{ _tag: "Css", selector }],
                  interactivity: false,
                  depth: 0
                })
                assert(snapshot._tag === "Snapshot")
                assert.deepEqual(snapshot.root.states, expected, selector)
              }
            }),
          timeout
        )

        it.effect(
          "preserves state token defaults without trimming in filters and snapshots",
          () =>
            Effect.gen(function*() {
              const { call, send } = yield* open(backend, "<div id=\"state\">State</div>")
              for (const state of ["pressed", "expanded", "selected"] as const) {
                const name = state === "selected" ? "tab" : "button"
                for (
                  const token of [
                    null,
                    "",
                    "true",
                    "True",
                    "FALSE",
                    "mixed",
                    "MIXED",
                    "undefined",
                    "UNDEFINED",
                    " true ",
                    " false ",
                    " mixed ",
                    "\t",
                    "bogus",
                    "1"
                  ]
                ) {
                  yield* call(
                    `(state, name, encoded) => {
                  const token = JSON.parse(encoded)
                  const element = document.getElementById("state")
                  for (const key of ["pressed", "expanded", "selected"]) element.removeAttribute("aria-" + key)
                  element.setAttribute("role", name)
                  if (token !== null) element.setAttribute("aria-" + state, token)
                }`,
                    [string(state), string(name), string(JSON.stringify(token))]
                  )
                  const positive = token === "true" || token === "True"
                  const neither = state === "expanded" && token === null ||
                    state === "pressed" && (token === "mixed" || token === "MIXED")
                  for (const value of [true, false]) {
                    assert.strictEqual(
                      count(
                        yield* send({
                          op: "count",
                          steps: [{ ...role(name), [state]: value }]
                        })
                      ),
                      (value ? positive : !positive && !neither) ? 1 : 0,
                      JSON.stringify({ state, token, value })
                    )
                  }
                  const snapshot = yield* send({
                    op: "snapshot",
                    steps: [{ _tag: "Css", selector: "#state" }],
                    interactivity: false,
                    depth: 0
                  })
                  assert(snapshot._tag === "Snapshot")
                  assert.strictEqual(snapshot.root.states.includes(state), positive, JSON.stringify({ state, token }))
                }
              }
            }),
          timeout
        )

        it.effect(
          "collects field metadata only for masking snapshots and clears it across mode switches",
          () =>
            Effect.gen(function*() {
              const { call, send } = yield* open(
                backend,
                `<h2 contenteditable>private</h2><div onclick="void 0"><div role="textbox"><span>nested</span></div></div>`,
                `() => {
                globalThis.fieldReads = 0
                globalThis.editabilityReads = 0
                const heading = document.querySelector("h2")
                const editable = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "isContentEditable")
                Object.defineProperty(HTMLElement.prototype, "isContentEditable", {
                  ...editable, get() { if (this === heading) globalThis.editabilityReads++; return editable.get.call(this) }
                })
                const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, "assignedSlot")
                Object.defineProperty(Element.prototype, "assignedSlot", {
                  ...descriptor, get() { globalThis.fieldReads++; return descriptor.get.call(this) }
                })
              }`
              )
              // Ordinary snapshots read assigned slots too, for the flat tree: field ancestry is what a masking one adds
              let ordinaryReads: number | undefined
              for (const provenance of [false, true, false, true]) {
                yield* call(`() => { globalThis.fieldReads = 0; globalThis.editabilityReads = 0 }`, [])
                const response = yield* send(
                  { op: "snapshot", steps: null, interactivity: true, depth: null, provenance } as Engine.Request
                )
                assert.strictEqual(response._tag, "Snapshot")
                if (response._tag !== "Snapshot") {
                  return
                }
                assert.strictEqual(JSON.stringify(response.root).includes("\"fieldContent\":true"), provenance)
                assert.strictEqual(JSON.stringify(response.root).includes("\"editable\":true"), provenance)
                const reads = yield* call(`() => String(globalThis.fieldReads)`, [])
                assert(reads._tag === "Value" && reads.value.type === "string")
                if (provenance) {
                  assert.isAbove(Number(reads.value.value), ordinaryReads!)
                } else {
                  ordinaryReads ??= Number(reads.value.value)
                  assert.strictEqual(Number(reads.value.value), ordinaryReads)
                }
                const classifications = yield* call(`() => String(globalThis.editabilityReads)`, [])
                assert(classifications._tag === "Value" && classifications.value.type === "string")
                if (provenance) {
                  assert.isAbove(Number(classifications.value.value), 0)
                } else assert.strictEqual(Number(classifications.value.value), 0)
              }
            }),
          timeout
        )

        it.effect(
          "carries field editability independently of semantics and enabled state",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<article contenteditable="true" aria-label="Article">private</article><p contenteditable="plaintext-only">plain</p><h2 contenteditable="true">secret heading</h2><input aria-label="Native" readonly><textarea disabled>value</textarea><select><option>Choice</option></select><div role="textbox" aria-label="ARIA">aria value</div><select multiple aria-label="Choices"><option>Choice</option></select><div role="slider" aria-label="Range">range value</div><button>Outside</button>`
              )
              const answer = yield* send({
                op: "snapshot",
                steps: null,
                interactivity: true,
                depth: null,
                provenance: true
              })
              assert.strictEqual(answer._tag, "Snapshot")
              if (answer._tag !== "Snapshot") {
                return
              }
              const nodes = answer.root.children
              assert.deepStrictEqual(nodes.map((node) => [node.role.role, node.editable === true]), [
                ["article", true],
                ["paragraph", true],
                ["heading", true],
                ["textbox", true],
                ["textbox", true],
                ["combobox", true],
                ["textbox", true],
                ["listbox", true],
                ["slider", true],
                ["button", false]
              ])
              assert.deepStrictEqual(nodes[2]!.name, {
                _tag: "Accessible",
                value: "secret heading",
                from: "text",
                fieldContent: true
              })
              assert.deepStrictEqual(nodes[0]!.name, { _tag: "Accessible", value: "Article" })
            }),
          timeout
        )

        it.effect("reports accessible-name mismatches and cardinality on an immediate check", () =>
          Effect.gen(function*() {
            const { send } = yield* open(
              backend,
              `<button id="named" aria-label="Updated"></button><button class="many">One</button><button class="many">Two</button>`
            )
            for (
              const [selector, expected, observed] of [
                ["#named", { _tag: "String", value: "updated", exact: true }, "Updated"],
                ["#named", { _tag: "RegExp", source: "updated", flags: "" }, "Updated"],
                ["#named", { _tag: "RegExp", source: "Updated  ", flags: "" }, "Updated"],
                ["#missing", { _tag: "String", value: "", exact: true }, { matches: 0 }],
                [".many", { _tag: "RegExp", source: "One", flags: "" }, { matches: 2 }]
              ] as const
            ) {
              const response = yield* send({
                op: "expect",
                steps: [{ _tag: "Css", selector }],
                cap: 0,
                expectation: { _tag: "AccessibleName", expected, ignoreCase: false }
              })
              assert.deepStrictEqual(response, { _tag: "Expected", passed: false, observed, changed: false })
            }
          }))

        it.effect(
          "tracks chosen name contributions from fields without tainting public labels",
          () =>
            Effect.gen(function*() {
              const { send, call } = yield* open(
                backend,
                `<h2><span contenteditable>ancestor-private</span></h2><button aria-label="Public"><span contenteditable>ignored-private</span></button><input id="field" aria-label="Field" value="embedded-private"><button aria-labelledby="field"></button><div>Nearby public</div><div contenteditable></div><span id="label" contenteditable aria-label="Referenced public"></span><button aria-labelledby="label"></button><h3>Every <button role="combobox">chosen-private</button></h3><h3>Open <div role="menu" aria-label="menu public"></div></h3><h3>Pick <div role="listbox" aria-label="list public"></div></h3><input id="day" type="date" value="2026-03-04"><button aria-labelledby="day"></button><h3>From <input type="date" value="2026-05-06" aria-label="date public"></h3><h3>Until <input type="date" role="button" value="2026-07-08"></h3>`
              )
              const answer = yield* send({
                op: "snapshot",
                steps: null,
                interactivity: true,
                depth: null,
                provenance: true
              })
              assert.strictEqual(answer._tag, "Snapshot")
              if (answer._tag !== "Snapshot") {
                return
              }
              const names = new Map(
                answer.root.children.flatMap((node) => node.name._tag === "None" ? [] : [[node.name.value, node.name]])
              )
              assert.deepStrictEqual(names.get("ancestor-private"), {
                _tag: "Accessible",
                value: "ancestor-private",
                fieldContent: true
              })
              assert.deepStrictEqual(names.get("embedded-private"), {
                _tag: "Accessible",
                value: "embedded-private",
                fieldContent: true
              })
              assert.deepStrictEqual(names.get("Every chosen-private"), {
                _tag: "Accessible",
                value: "Every chosen-private",
                fieldContent: true
              })
              assert.deepStrictEqual(names.get("2026-03-04"), {
                _tag: "Accessible",
                value: "2026-03-04",
                fieldContent: true
              })
              assert.deepStrictEqual(names.get("From date public"), { _tag: "Accessible", value: "From date public" })
              assert.deepStrictEqual(names.get("Until 2026-07-08"), {
                _tag: "Accessible",
                value: "Until 2026-07-08",
                fieldContent: true
              })
              assert.deepStrictEqual(names.get("Open menu public"), { _tag: "Accessible", value: "Open menu public" })
              assert.deepStrictEqual(names.get("Pick list public"), { _tag: "Accessible", value: "Pick list public" })
              assert.deepStrictEqual(names.get("Public"), { _tag: "Accessible", value: "Public" })
              assert.deepStrictEqual(names.get("Field"), { _tag: "Accessible", value: "Field" })
              assert.deepStrictEqual(names.get("Referenced public"), { _tag: "Accessible", value: "Referenced public" })
              assert.deepStrictEqual(names.get("Nearby public"), {
                _tag: "Inferred",
                value: "Nearby public",
                from: "nearbyLabel"
              })
              const changed = yield* call(
                `() => {
              document.querySelector('h2').setAttribute('aria-label', 'Changed public')
              document.querySelector('button').removeAttribute('aria-label')
            }`,
                []
              )
              assert.strictEqual(changed._tag, "Value")
              const next = yield* send({
                op: "snapshot",
                steps: null,
                interactivity: true,
                depth: null,
                provenance: true
              })
              assert.strictEqual(next._tag, "Snapshot")
              if (next._tag !== "Snapshot") {
                return
              }
              assert.deepStrictEqual(next.root.children[0]!.name, { _tag: "Accessible", value: "Changed public" })
              assert.deepStrictEqual(next.root.children[1]!.name, {
                _tag: "Accessible",
                value: "ignored-private",
                fieldContent: true
              })
            }),
          timeout
        )

        it.effect(
          "marks actual name contributors under native and ARIA fields while preserving explicit labels",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<select aria-label="Plan"><option id="option" selected>option value</option></select><button aria-labelledby="option"></button><div role="textbox" aria-label="Field"><span id="nested">nested value</span><span id="public" aria-label="Explicit public">ignored value</span><input id="action" type="button" value="action value"></div><button aria-labelledby="nested"></button><button aria-labelledby="public"></button><button aria-labelledby="action"></button><article contenteditable aria-label="Editor"><span id="blocked" contenteditable="false">blocked value</span></article><button aria-labelledby="blocked"></button><div role="textbox"><span id="empty"> </span></div><button aria-labelledby="empty" aria-label="Fallback public"></button>`
              )
              const answer = yield* send({
                op: "snapshot",
                steps: null,
                interactivity: true,
                depth: null,
                provenance: true
              })
              assert.strictEqual(answer._tag, "Snapshot")
              if (answer._tag !== "Snapshot") {
                return
              }
              const buttons = answer.root.children.filter((node) => node.role.role === "button")
              assert.deepStrictEqual(
                buttons.map((node) => node.name),
                [
                  { _tag: "Accessible", value: "option value", fieldContent: true },
                  { _tag: "Accessible", value: "nested value", fieldContent: true },
                  { _tag: "Accessible", value: "Explicit public" },
                  { _tag: "Accessible", value: "action value", fieldContent: true },
                  { _tag: "Accessible", value: "blocked value", fieldContent: true },
                  { _tag: "Accessible", value: "Fallback public" }
                ]
              )
            }),
          timeout
        )

        it.effect("follows field ancestry through shadow hosts and assigned slots", () =>
          Effect.gen(function*() {
            const { send } = yield* open(
              backend,
              `<div id="host"><span id="assigned" slot="private">assigned value</span></div><button aria-labelledby="assigned"></button><div id="shadow" role="textbox" aria-label="Shadow field"></div>`,
              `() => {
                document.getElementById('host').attachShadow({mode:'open'}).innerHTML = '<div role="textbox" aria-label="Slot field"><slot name="private"></slot></div>'
                document.getElementById('shadow').attachShadow({mode:'open'}).innerHTML = '<span id="source">shadow value</span><button aria-labelledby="source"></button>'
              }`
            )
            const answer = yield* send({
              op: "snapshot",
              steps: null,
              interactivity: true,
              depth: null,
              provenance: true
            })
            assert.strictEqual(answer._tag, "Snapshot")
            if (answer._tag !== "Snapshot") {
              return
            }
            const buttons: Array<Engine.SnapNode["name"]> = []
            const visit = (node: Engine.SnapNode) => {
              if (node.role.role === "button") {
                buttons.push(node.name)
              }
              for (const child of node.children) {
                visit(child)
              }
            }
            visit(answer.root)
            assert.deepStrictEqual(buttons, [
              { _tag: "Accessible", value: "assigned value", fieldContent: true },
              { _tag: "Accessible", value: "shadow value", fieldContent: true }
            ])
          }), timeout)

        it.effect(
          "invalidates field ancestry and subtree text caches after slot, role and parent changes",
          () =>
            Effect.gen(function*() {
              const { send, call } = yield* open(
                backend,
                `<div id="host"><span id="moving" slot="private">moving value</span></div><button aria-labelledby="moving"></button><div id="clickable" onclick="void 0"><span id="text">inferred value</span></div>`,
                `() => { document.getElementById('host').attachShadow({mode:'open'}).innerHTML = '<div role="textbox" aria-label="Slot field"><slot name="private"></slot></div><slot name="public"></slot>' }`
              )
              const check = Effect.fnUntraced(function*(privateReference: boolean, privateText: boolean) {
                const answer = yield* send({
                  op: "snapshot",
                  steps: null,
                  interactivity: true,
                  depth: null,
                  provenance: true
                })
                assert.strictEqual(answer._tag, "Snapshot")
                if (answer._tag !== "Snapshot") {
                  return
                }
                const reference = answer.root.children.find((node) => node.role.role === "button")!
                const clickable = answer.root.children.find((node) => node.role.role === "clickable")!
                assert.deepStrictEqual(reference.name, {
                  _tag: "Accessible",
                  value: "moving value",
                  ...(privateReference ? { fieldContent: true } : {})
                })
                assert.deepStrictEqual(clickable.name, {
                  _tag: "Inferred",
                  value: "inferred value",
                  from: "text",
                  ...(privateText ? { fieldContent: true } : {})
                })
              })
              yield* check(true, false)
              const reassigned = yield* call(
                `() => {
              document.getElementById('moving').slot = 'public'
              document.getElementById('text').setAttribute('role', 'textbox')
            }`,
                []
              )
              assert.strictEqual(reassigned._tag, "Value")
              yield* check(false, true)
              const reclassified = yield* call(
                `() => {
              document.getElementById('host').setAttribute('role', 'textbox')
              document.getElementById('text').removeAttribute('role')
            }`,
                []
              )
              assert.strictEqual(reclassified._tag, "Value")
              yield* check(true, false)
              const moved = yield* call(
                `() => {
              document.body.appendChild(document.getElementById('moving'))
              document.getElementById('host').removeAttribute('role')
            }`,
                []
              )
              assert.strictEqual(moved._tag, "Value")
              yield* check(false, false)
            }),
          timeout
        )

        it.effect(
          "keeps unlabeled and labeled password controls discoverable in snapshots",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<input type="password" value="private-unlabeled"><label>Account password<input type="password" value="private-labeled"></label>`
              )
              const response = yield* send({ op: "snapshot", steps: null, interactivity: true, depth: null })
              assert(response._tag === "Snapshot", JSON.stringify(response))
              const nodes: Array<Engine.SnapNode> = []
              const visit = (node: Engine.SnapNode) => {
                if (node.ref !== null) {
                  nodes.push(node)
                }
                for (const child of node.children) {
                  visit(child)
                }
              }
              visit(response.root)
              assert.notInclude(JSON.stringify(response), "private-unlabeled")
              assert.notInclude(JSON.stringify(response), "private-labeled")
              assert.deepEqual(
                nodes.map((node) => node.role),
                [
                  { _tag: "Inferred", role: "editable", evidence: ["password"] },
                  // The label holds text of its own, so it is a generic node over the input
                  { _tag: "Aria", role: "generic" },
                  { _tag: "Inferred", role: "editable", evidence: ["password"] }
                ]
              )
              assert.deepEqual(nodes[0]!.name, { _tag: "None" })
              const without = yield* send({ op: "snapshot", steps: null, interactivity: false, depth: null })
              assert(without._tag === "Snapshot")
              assert.notInclude(JSON.stringify(without.root), "\"password\"")
              assert.strictEqual(count(yield* send({ op: "count", steps: [role("textbox")] })), 0)
              const rendered = Engine.renderText(response.root)
              assert.notInclude(rendered, "private-unlabeled")
              assert.notInclude(rendered, "private-labeled")
              assert.strictEqual(nodes.length, 3, rendered)
              assert.isTrue(
                nodes.some((node) => node.name._tag === "Accessible" && node.name.value === "Account password"),
                rendered
              )
            }),
          timeout
        )

        for (const shape of wrappedLinks) {
          for (const partial of shape.id === "three" ? [false, true] : [false]) {
            it.effect(
              `selects first visible fragment for wrapped link ${shape.id}${
                partial ? " partially above viewport" : ""
              }`,
              () =>
                Effect.gen(function*() {
                  const { call, send } = yield* open(backend, wrappedLinkHtml(shape, partial))
                  const measured = yield* call(linkGeometry, [])
                  assert(measured._tag === "Value" && measured.value.type === "string")
                  const geometry = JSON.parse(measured.value.value) as LinkGeometry
                  assert.strictEqual(geometry.rects.length, shape.fragments)
                  if (partial) {
                    assert.isBelow(geometry.rects[0]!.bottom, 0)
                  }
                  const first = geometry.rects.find((r) => r.bottom > 0 && r.top < geometry.height)!
                  const response = yield* send(point(0))
                  assert(response._tag === "Ready", JSON.stringify(response))
                  assert(response.point !== null, JSON.stringify(response))
                  assert.closeTo(
                    response.point.x,
                    (Math.max(0, first.left) + Math.min(geometry.width, first.right)) / 2,
                    1
                  )
                  assert.closeTo(
                    response.point.y,
                    (Math.max(0, first.top) + Math.min(geometry.height, first.bottom)) / 2,
                    1
                  )
                }),
              timeout
            )
          }
        }

        for (
          const mode of [
            "later line",
            "disabled coverage",
            "explicit covered",
            "wholly covered",
            "partial ancestor"
          ] as const
        ) {
          it.effect(`selects a fragment with ${mode}`, () =>
            Effect.gen(function*() {
              const { send, call } = yield* open(
                backend,
                `<style>body{margin:0;font:16px/24px monospace}#box{position:absolute;left:20px;top:20px;width:240px}${
                  mode === "partial ancestor"
                    ? "#box{width:75px;height:40px;overflow:hidden}#go{display:inline-block;width:100px;height:20px}"
                    : ""
                }</style><div id="box"><a id="go">${Array(6).fill("abcdefghij").join(" ")}</a></div>${
                  mode === "partial ancestor"
                    ? ""
                    : `<div id="cover" style="position:absolute;left:0;top:0;width:400px;height:${
                      mode === "wholly covered" ? 120 : 44
                    }px"></div>`
                }`,
                `() => { globalThis.engineTestHits = 0; const original = document.elementFromPoint.bind(document); document.elementFromPoint = (...args) => { globalThis.engineTestHits++; return original(...args) } }`
              )
              const geometry = yield* call(
                `() => JSON.stringify(Array.from(document.querySelector('#go').getClientRects(), r => ({x:(r.left+r.right)/2,y:(r.top+r.bottom)/2})))`,
                []
              )
              assert(geometry._tag === "Value" && geometry.value.type === "string")
              const centers = JSON.parse(geometry.value.value) as Array<{ x: number; y: number }>
              if (mode !== "partial ancestor") {
                assert.strictEqual(centers.length, 3)
              }
              const response = yield* send({
                ...point(0),
                cap: 150,
                checks: { ...all, stable: 0, receivesPointer: mode !== "disabled coverage" },
                action: { _tag: "Point", position: mode === "explicit covered" ? { x: 2, y: 2 } : null, guard: false }
              })
              if (mode === "explicit covered" || mode === "wholly covered") {
                assert(response._tag === "NotReady", JSON.stringify(response))
                assert.strictEqual(response.reason._tag, "Covered")
                assert.strictEqual(response.scrolled, false)
              } else {
                assert(response._tag === "Ready", JSON.stringify(response))
                assert.deepStrictEqual(response.point, centers[mode === "later line" ? 1 : 0])
              }
              if (mode === "disabled coverage") {
                const hits = yield* call("() => globalThis.engineTestHits", [])
                assert(hits._tag === "Value" && hits.value.type === "number")
                assert.strictEqual(hits.value.value, 0)
              }
            }), timeout)
        }

        it.effect(
          "refuses a default point without a visible fragment even with checks disabled",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<a id="go" style="position:fixed;left:-100px;top:20px;width:10px;height:10px">Go</a>`,
                // Supply the rendering opportunity this geometry case requires, independently of frame scheduling.
                "() => { globalThis.requestAnimationFrame = callback => { queueMicrotask(() => callback(performance.now())); return 0 } }"
              )
              const response = yield* send({
                ...point(0),
                cap: 100,
                checks: {
                  rendered: true,
                  visible: false,
                  enabled: false,
                  editable: false,
                  notInert: false,
                  inViewport: false,
                  stable: 0,
                  receivesPointer: false
                }
              })
              assert(response._tag === "NotReady", JSON.stringify(response))
              assert.strictEqual(response.reason._tag, "OutsideViewport")
            }),
          timeout
        )

        it.effect("keeps the rounded default point inside a one-pixel fragment", () =>
          Effect.gen(function*() {
            const { send } = yield* open(
              backend,
              `<a id="go" style="position:fixed;left:0;top:20px;width:1px;height:10px"></a>`
            )
            const response = yield* send(point(0))
            assert(response._tag === "Ready" && response.point !== null, JSON.stringify(response))
            assert.isAtLeast(Math.round(response.point.x), 0)
            assert.isBelow(Math.round(response.point.x), 1)
          }), timeout)

        it.effect("selects explicit position from the padding-box origin", () =>
          Effect.gen(function*() {
            const { send } = yield* open(
              backend,
              `<style>#go{position:absolute;left:40px;top:60px;border-style:solid;border-width:7px 11px 13px 5px;padding:19px;width:100px;height:80px}</style><a id="go">Go</a>`
            )
            const response = yield* send({
              ...point(0),
              action: { _tag: "Point", position: { x: 13, y: 9 }, guard: false }
            })
            assert(response._tag === "Ready", JSON.stringify(response))
            assert.deepStrictEqual(response.point, { x: 58, y: 76 })
          }), timeout)

        it.effect(
          "waits for an explicit point outside the viewport even with pointer coverage disabled",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                "<button id=\"go\" style=\"position:fixed;left:-60px;top:10px;width:100px;height:40px;border:0\">Go</button>"
              )
              const request = point(2)
              const response = yield* send({
                ...request,
                checks: { ...request.checks, receivesPointer: false },
                action: { _tag: "Point", position: { x: 10, y: 10 }, guard: false },
                sample: true
              })
              assert(response._tag === "NotReady", JSON.stringify(response))
              assert.strictEqual(response.reason._tag, "OutsideViewport")
            }),
          timeout
        )

        it.effect(
          "scrolls a fractional explicit point into the last visible pixel of a scroller",
          () =>
            Effect.gen(function*() {
              const { call, send } = yield* open(
                backend,
                `<div style="position:fixed;left:-199px;top:10px;width:200px;height:40px;overflow:hidden">
                <div id="go" style="width:6000px;height:40px"></div>
              </div>`
              )
              // Only [0, 1) of the scroller is on screen. Confirm the requested offset can be brought there.
              const reachable = yield* call(
                `() => {
              const target = document.getElementById("go")
              target.parentElement.scrollLeft = 1701
              const x = target.getBoundingClientRect().left + 1900.75
              return x
            }`,
                []
              )
              assert(reachable._tag === "Value" && reachable.value.type === "number")
              assert.strictEqual(reachable.value.value, 0.75)
              // Try both a distant point and one just outside, where a fractional scroll can round to no movement.
              for (const start of [0, 1702]) {
                yield* call(`() => { document.getElementById("go").parentElement.scrollLeft = ${start} }`, [])
                const request = point(0)
                const response = yield* send({
                  ...request,
                  checks: { ...request.checks, receivesPointer: false },
                  action: { _tag: "Point", position: { x: 1900.75, y: 10 }, guard: false }
                })
                const landed = yield* call(
                  "() => document.getElementById(\"go\").getBoundingClientRect().left + 1900.75",
                  []
                )
                assert(landed._tag === "Value" && landed.value.type === "number")
                assert(
                  response._tag === "Ready" && response.point !== null,
                  JSON.stringify({ start, response, x: landed.value.value })
                )
                assert.isTrue(response.scrolled)
                assert.isAtLeast(response.point.x, 0)
                assert.isBelow(response.point.x, 1)
              }
            }),
          timeout
        )

        it.effect(
          "keeps the cost of checking a fixed point independent of an unrelated scroll range",
          () =>
            Effect.gen(function*() {
              const { call, send } = yield* open(
                backend,
                `<div id="box" style="width:100px;height:60px;overflow:hidden">
                <div id="content" style="height:20px"></div>
                <button id="go" style="position:fixed;left:-60px;top:10px;width:100px;height:40px;border:0">Go</button>
              </div>`,
                `() => {
                globalThis.scrollCalls = 0
                const scrollTo = Element.prototype.scrollTo
                Element.prototype.scrollTo = function(...args) {
                  if (this.id === "box") globalThis.scrollCalls++
                  return scrollTo.apply(this, args)
                }
              }`
              )
              const request = point(0)
              const probes = Effect.fnUntraced(function*(width: number) {
                yield* call(
                  `() => {
                    document.getElementById("content").style.width = "${width}px"
                    globalThis.scrollCalls = 0
                  }`,
                  []
                )
                const response = yield* send({
                  ...request,
                  sample: true,
                  checks: { ...request.checks, receivesPointer: false },
                  action: { _tag: "Point", position: { x: 10, y: 10 }, guard: false }
                })
                assert(
                  response._tag === "NotReady" && response.reason._tag === "OutsideViewport",
                  JSON.stringify(response)
                )
                const calls = yield* call("() => globalThis.scrollCalls", [])
                assert(calls._tag === "Value" && calls.value.type === "number")
                return calls.value.value
              })
              const short = yield* probes(1024)
              const long = yield* probes(1_048_576)
              assert.strictEqual(long, short)
            }),
          timeout
        )

        it.effect(
          "reaches explicit points at the last offsets of a fractional scroll range",
          () =>
            Effect.gen(function*() {
              const { call, send } = yield* open(
                backend,
                `<div style="position:fixed;left:calc(100vw - 1px);top:10px;width:402px;height:60px;overflow:clip">
                <div id="box" style="height:30px;overflow:hidden;transform-origin:0 0">
                  <div id="go" style="height:60px"></div>
                </div>
              </div>`
              )
              // Only the first viewport pixel of the box is visible. With skew, the box's bounding width
              // overestimates how much a scroll step moves the point, so the initial estimate can round to zero.
              const setOffset = (offset: number) =>
                call(`() => { document.getElementById("box").scrollLeft = ${offset} }`, [])
              const request = point(0)
              const outcomes: Array<string> = []
              const fixtures = [
                // Both widths round to 101, though the box can scroll horizontally.
                { box: 100.5, content: 101.125, zoom: 2, skew: 0, inside: 100, x: 1.5 },
                // The reported range is one. The visible position is at the native endpoint beyond it.
                { box: 100.5, content: 102.125, zoom: 2, skew: 88, inside: 100, x: 3.25 },
                // The native endpoint crosses the interval. The last whole offset before it is inside.
                { box: 100.375, content: 102.625, zoom: 4, skew: 89.6, inside: 2, x: 8.5 },
                // Only the fractional end is inside. Asking for its rounded scrollLeft again moves the point out.
                { box: 100.375, content: 102.625, zoom: 4, skew: 89.6, inside: 100, x: 9.5 },
                // The same, started at offset 2, which the browser can report as the fractional end's offset too.
                { box: 100.375, content: 102.625, zoom: 4, skew: 89.6, inside: 100, x: 9.5, start: 2 },
                // Moving the point by 0.005 viewport pixels crosses the edge while both offsets can still read as 2.
                { box: 100.375, content: 102.625, zoom: 4, skew: 0, scaleX: 0.005, inside: 100, x: 1.0425, start: 2 }
              ]
              for (const fixture of fixtures) {
                yield* call(
                  `() => {
                  const box = document.getElementById("box")
                  box.style.width = "${fixture.box}px"
                  box.style.zoom = "${fixture.zoom}"
                  box.style.transform = "skewX(${fixture.skew}deg) scaleX(${fixture.scaleX ?? 1})"
                  document.getElementById("go").style.width = "${fixture.content}px"
                }`,
                  []
                )
                const action = () =>
                  send({
                    ...request,
                    checks: { ...request.checks, receivesPointer: false },
                    action: { _tag: "Point", position: { x: fixture.x, y: 0.01 }, guard: false }
                  })
                yield* setOffset(fixture.inside)
                const reachable = yield* action()
                assert(reachable._tag === "Ready", JSON.stringify({ fixture, reachable }))
                yield* setOffset("start" in fixture ? fixture.start : 0)
                const response = yield* action()
                outcomes.push(response._tag === "NotReady" ? response.reason._tag : response._tag)
              }
              assert.deepStrictEqual(outcomes, ["Ready", "Ready", "Ready", "Ready", "Ready", "Ready"])
            }),
          timeout
        )

        it.effect("aims at a whole pixel in a scaled quarter-turned scrollport", () =>
          Effect.gen(function*() {
            // The centre is (301.5, 251.5). Each scroll step moves the point half a page pixel, so (302, 252) fits.
            const { send } = yield* open(
              backend,
              `<div style="position:fixed;left:100.5px;top:50.5px;width:402px;height:402px;overflow:hidden;transform:rotate(90deg) scale(.5)">
                <div id="go" style="width:6000px;height:6000px"></div>
              </div>`
            )
            const response = yield* send({
              ...point(0),
              action: { _tag: "Point", position: { x: 1500, y: 1500 }, guard: false }
            })
            assert(response._tag === "Ready", JSON.stringify(response))
            assert.deepStrictEqual(response.point, { x: 302, y: 252 })
          }), timeout)

        it.effect("keeps a fractional end offset that exposes a point in a skewed box", () =>
          Effect.gen(function*() {
            const { call, send } = yield* open(
              backend,
              `<div style="position:fixed;left:calc(100vw - 1px);top:100px;width:402px;height:200px;overflow:clip">
                <div id="box" style="height:30px;width:100.375px;zoom:4;overflow:hidden;transform-origin:0 0;transform:skewY(10deg)">
                  <div id="go" style="height:60px;width:102.625px"></div>
                </div>
              </div>`
            )
            // Only the first viewport pixel of the box is visible, and the skew makes a horizontal scroll move the
            // point down too
            const request = point(0)
            const outcomes: Array<string> = []
            for (const x of [8.5, 9, 9.25, 9.5]) {
              yield* call(`() => { document.getElementById("box").scrollLeft = 0 }`, [])
              const response = yield* send({
                ...request,
                checks: { ...request.checks, receivesPointer: false },
                action: { _tag: "Point", position: { x, y: 20 }, guard: false }
              })
              outcomes.push(response._tag === "NotReady" ? response.reason._tag : response._tag)
            }
            assert.deepStrictEqual(outcomes, ["Ready", "Ready", "Ready", "Ready"])
          }), timeout)

        it.effect("scrolls an explicit point inside a body with layout containment", () =>
          Effect.gen(function*() {
            const { call, send } = yield* open(
              backend,
              `<!doctype html><style>body{margin:0;width:100px;overflow:auto;contain:layout}</style>
                <div id="go" style="width:4000px;height:30px"></div>`
            )
            const request = point(0)
            const action = () =>
              send({
                ...request,
                checks: { ...request.checks, receivesPointer: false },
                action: { _tag: "Point", position: { x: 1900, y: 8 }, guard: false }
              })
            yield* call("() => { document.body.scrollLeft = 1890 }", [])
            const reachable = yield* action()
            assert(reachable._tag === "Ready", JSON.stringify(reachable))
            yield* call("() => { document.body.scrollLeft = 0 }", [])
            const response = yield* action()
            assert(response._tag === "Ready", JSON.stringify(response))
          }), timeout)

        it.effect(
          "reaches an explicit point in a box that scrolls less than a pixel on its only axis",
          () =>
            Effect.gen(function*() {
              const { call, send } = yield* open(
                backend,
                `<div style="position:fixed;left:calc(100vw - 1px);top:10px;width:402px;height:60px;overflow:clip">
                <div id="box" style="width:100.5px;height:30px;overflow:hidden;zoom:2">
                  <div id="go" style="width:101.125px;height:30px"></div>
                </div>
              </div>`
              )
              // Both widths round to 101 and nothing overflows vertically, though the box can scroll horizontally
              const setOffset = (offset: number) =>
                call(`() => { document.getElementById("box").scrollLeft = ${offset} }`, [])
              const request = point(0)
              const action = () =>
                send({
                  ...request,
                  checks: { ...request.checks, receivesPointer: false },
                  action: { _tag: "Point", position: { x: 1.5, y: 0.01 }, guard: false }
                })
              yield* setOffset(100)
              const reachable = yield* action()
              assert(reachable._tag === "Ready", JSON.stringify({ at: "native end", reachable }))
              yield* setOffset(0)
              const response = yield* action()
              assert(response._tag === "Ready", JSON.stringify(response))
            }),
          timeout
        )

        it.effect("doesn't scroll an overflowing ancestor that isn't a scroll container", () =>
          Effect.gen(function*() {
            const { call, send } = yield* open(
              backend,
              `<div id="box" style="width:100px;height:60px">
                <div style="width:1024px;height:20px"></div>
                <button id="go" style="position:fixed;left:-60px;top:10px;width:100px;height:40px;border:0">Go</button>
              </div>`,
              `() => {
                globalThis.scrollCalls = 0
                for (const name of ["scrollTo", "scrollBy"]) {
                  const native = Element.prototype[name]
                  Element.prototype[name] = function(...args) {
                    if (this.id === "box") globalThis.scrollCalls++
                    return native.apply(this, args)
                  }
                }
              }`
            )
            const request = point(0)
            const response = yield* send({
              ...request,
              sample: true,
              checks: { ...request.checks, receivesPointer: false },
              action: { _tag: "Point", position: { x: 10, y: 10 }, guard: false }
            })
            assert(response._tag === "NotReady" && response.reason._tag === "OutsideViewport", JSON.stringify(response))
            const calls = yield* call("() => globalThis.scrollCalls", [])
            assert(calls._tag === "Value" && calls.value.type === "number")
            assert.strictEqual(calls.value.value, 0)
          }), timeout)

        it.effect("reaches an explicit point across adjacent scroll snap positions", () =>
          Effect.gen(function*() {
            const { call, send } = yield* open(
              backend,
              `<div style="position:fixed;left:-1px;top:10px;width:256px;height:40px;overflow:hidden;
                transform-origin:0 0;transform:scaleX(0.0078125);scroll-snap-type:x mandatory">
                <div id="go" style="position:relative;width:1024px;height:40px">
                  <div style="position:absolute;left:64px;width:1px;height:1px;scroll-snap-align:start"></div>
                  <div style="position:absolute;left:128px;width:1px;height:1px;scroll-snap-align:start"></div>
                </div>
              </div>`
            )
            const position = { x: 2 - 1 / 256, y: 10 }
            const atSnap = Effect.fnUntraced(function*(left: number) {
              const result = yield* call(
                `() => {
                const target = document.getElementById("go")
                target.parentElement.scrollLeft = ${left}
                return target.getBoundingClientRect().left + ${position.x}
              }`,
                []
              )
              assert(result._tag === "Value" && result.value.type === "number")
              return Number(result.value.value)
            })
            const inside = yield* atSnap(64)
            assert.isAtLeast(inside, 0)
            assert.isBelow(inside, 1)
            const request = point(0)
            const action = () =>
              send({
                ...request,
                checks: { ...request.checks, receivesPointer: false },
                action: { _tag: "Point", position, guard: false }
              })
            const reachable = yield* action()
            assert(reachable._tag === "Ready", JSON.stringify(reachable))
            assert.isBelow(yield* atSnap(128), 0)
            const response = yield* action()
            assert(response._tag === "Ready" && response.point !== null, JSON.stringify(response))
            assert.isAtLeast(response.point.x, 0)
            assert.isBelow(response.point.x, 1)
          }), timeout)

        it.effect(
          "keeps a scaled scroll that moves an explicit point across the viewport edge",
          () =>
            Effect.gen(function*() {
              const { call, send } = yield* open(
                backend,
                `<div style="position:fixed;left:-1px;top:10px;width:256px;height:40px;overflow:hidden;
                transform-origin:0 0;transform:scaleX(0.0078125)">
                <div id="go" style="width:1024px;height:40px"></div>
              </div>`
              )
              // Each scroll pixel moves the point 1/128 viewport pixel. Both sides of zero are reachable.
              const offset = 2 - 1 / 256
              const atScroll = (left: number) =>
                call(
                  `() => {
                  const target = document.getElementById("go")
                  target.parentElement.scrollLeft = ${left}
                  return target.getBoundingClientRect().left + ${offset}
                }`,
                  []
                )
              const inside = yield* atScroll(126)
              assert(inside._tag === "Value" && inside.value.type === "number")
              assert(typeof inside.value.value === "number")
              assert.isAtLeast(inside.value.value, 0)
              assert.isBelow(inside.value.value, 1)
              const outside = yield* atScroll(128)
              assert(outside._tag === "Value" && outside.value.type === "number")
              assert.strictEqual(outside.value.value, -1 / 256)
              const request = point(0)
              const response = yield* send({
                ...request,
                checks: { ...request.checks, receivesPointer: false },
                action: { _tag: "Point", position: { x: offset, y: 10 }, guard: false }
              })
              assert(response._tag === "Ready" && response.point !== null, JSON.stringify(response))
              assert.isAtLeast(response.point.x, 0)
              assert.isBelow(response.point.x, 1)
            }),
          timeout
        )

        it.effect(
          "scrolls explicit positions to whole viewport pixels inside the visible interval",
          () =>
            Effect.gen(function*() {
              // Six cases on one page:
              // 1. Odd-sized scroller [10, 211): (low + high) / 2 = 110.5 snaps to whole pixel 111.
              // 2. 1 px visible slit [0, 1): Math.round(0.5) = 1 would overshoot, so it falls back to 0.
              // 3. Cover alignment (scrollAside) on an odd-sized scroller [230, 431) x [10, 211): initial point (280, 60)
              //    and "end" alignment (430, 210) are covered, so "center" snaps (330.5, 110.5) to (331, 111).
              // 4. Initial scroll with frameOrigin (10.5, 10.5): page centre 110.5 + 10.5 = 121 lands at local 110.5
              //    (using .5 offsets so integer-scroll backends reach the exact local .5 target).
              // 5. Already-exposed point with frameOrigin (10.5, 10.5) at local (110, 110) (page 120.5) does not scroll.
              // 6. Cover alignment (scrollAside) with frameOrigin (10.5, 10.5): initial (280.5, 60.5) and "end"
              //    (430.5, 210.5, page 441/221) are covered, so "center" lands at local (330.5, 110.5) (page 341/121).
              const { send } = yield* open(
                backend,
                `<style>
                body { margin: 0 }
                .box { position: fixed; overflow: hidden }
                .big { width: 6000px; height: 6000px }
                .cover { position: fixed; z-index: 1 }
              </style>
              <div class="box" style="left:10px;top:10px;width:201px;height:201px"><div id="odd" class="big"></div></div>
              <div class="box" style="left:-199px;top:230px;width:200px;height:50px"><div id="slit" class="big"></div></div>
              <div id="coverBox" class="box" style="left:230px;top:10px;width:201px;height:201px"><div id="covered" class="big"></div></div>
              <div class="cover" style="left:230px;top:10px;width:80px;height:80px"></div>
              <div class="cover" style="left:420px;top:200px;width:15px;height:15px"></div>
              <script>coverBox.scrollTo(1850, 1860)</script>`
              )
              const act = (
                selector: string,
                position: { readonly x: number; readonly y: number },
                frameOrigin?: { readonly x: number; readonly y: number }
              ) =>
                send({
                  ...point(0),
                  steps: [{ _tag: "Css", selector }],
                  ...(frameOrigin === undefined ? {} : { frameOrigin }),
                  action: { _tag: "Point", position, guard: false }
                })

              const odd = yield* act("#odd", { x: 1900, y: 1910 })
              assert(odd._tag === "Ready", JSON.stringify(odd))
              assert.deepStrictEqual(odd.point, { x: 111, y: 111 })

              const slit = yield* act("#slit", { x: 1900, y: 20 })
              assert(slit._tag === "Ready", JSON.stringify(slit))
              assert.deepStrictEqual(slit.point, { x: 0, y: 250 })

              const covered = yield* act("#covered", { x: 1900, y: 1910 })
              assert(covered._tag === "Ready", JSON.stringify(covered))
              assert.deepStrictEqual(covered.point, { x: 331, y: 111 })

              const frameOdd = yield* act("#odd", { x: 3900.5, y: 3910.5 }, { x: 10.5, y: 10.5 })
              assert(frameOdd._tag === "Ready", JSON.stringify(frameOdd))
              assert.strictEqual(frameOdd.scrolled, true)
              assert.deepStrictEqual(frameOdd.point, { x: 110.5, y: 110.5 })

              const exposed = yield* act("#odd", { x: 3900, y: 3910 }, { x: 10.5, y: 10.5 })
              assert(exposed._tag === "Ready", JSON.stringify(exposed))
              assert.strictEqual(exposed.scrolled, false)
              assert.deepStrictEqual(exposed.point, { x: 110, y: 110 })

              const frameCovered = yield* act("#covered", { x: 1849.5, y: 1859.5 }, { x: 10.5, y: 10.5 })
              assert(frameCovered._tag === "Ready", JSON.stringify(frameCovered))
              assert.deepStrictEqual(frameCovered.point, { x: 330.5, y: 110.5 })
            }),
          timeout
        )

        it.effect("revalidates fresh stability without another rendering wait", () =>
          Effect.gen(function*() {
            const { call } = yield* open(backend, `<button id="go">Go</button>`, countFrames())
            const result = yield* revalidate(call, "")
            assert.strictEqual(result.response._tag, "Ready")
            assert.strictEqual(result.frames, 0)
          }), timeout)

        for (
          const [name, between, stable] of [
            ["a moved target", `document.getElementById("go").style.marginLeft = "40px"`, 2],
            [
              "a replacement with identical geometry",
              `const old = document.getElementById("go"); old.replaceWith(old.cloneNode(true))`,
              2
            ],
            ["an intervening rendering frame", `await new Promise(requestAnimationFrame)`, 2],
            [
              "already consumed evidence",
              `await engine.run(JSON.stringify({ ...request, stability: first.stability }))`,
              2
            ],
            ["superseded evidence", `await engine.run(JSON.stringify({ ...request, stability: "capture" }))`, 2],
            ["a different stability requirement", "", 4]
          ] as const
        ) {
          it.effect(`takes new stability samples after ${name}`, () =>
            Effect.gen(function*() {
              const { call } = yield* open(backend, `<button id="go">Go</button>`, countFrames())
              const result = yield* revalidate(call, between, stable)
              assert.strictEqual(result.response._tag, "Ready")
              assert.isAtLeast(result.frames, stable)
            }), timeout)
        }

        for (
          const [name, between, reason] of [
            ["disabled", `document.getElementById("go").disabled = true`, "Disabled"],
            [
              "covered",
              `const cover = document.createElement("div"); cover.style.cssText = "position:fixed;inset:0;z-index:1"; document.body.append(cover)`,
              "Covered"
            ]
          ] as const
        ) {
          it.effect(`refuses fresh stability when the target becomes ${name}`, () =>
            Effect.gen(function*() {
              const { call } = yield* open(backend, `<button id="go">Go</button>`, countFrames())
              const result = yield* revalidate(call, between)
              assert(result.response._tag === "NotReady", JSON.stringify(result.response))
              assert.strictEqual(result.response.reason._tag, reason)
            }), timeout)
        }

        it.effect(
          "samples stability immediately, then across the configured rendering updates",
          () =>
            Effect.gen(function*() {
              const { call, send } = yield* open(backend, `<button id="go">Go</button>`, countFrames())
              for (const stable of [1, 2, 4]) {
                yield* call("() => { globalThis.engineTestFrames = 0 }", [])
                const response = yield* send(point(stable))
                assert(response._tag === "Ready", JSON.stringify(response))
                assert.strictEqual(yield* framesRead(call), stable)
              }
            }),
          timeout
        )

        it.effect("restarts stability sampling when the rectangle changes", () =>
          Effect.gen(function*() {
            const { call, send } = yield* open(
              backend,
              `<button id="go" style="position:absolute;left:0;top:0">Go</button>`,
              countFrames(
                `document.getElementById('go').style.left = Math.min(globalThis.engineTestFrames, 3) * 5 + 'px'`
              )
            )
            const response = yield* send(point(2))
            assert(response._tag === "Ready", JSON.stringify(response))
            assert.strictEqual(yield* framesRead(call), 5)
          }), timeout)

        it.effect(
          "does not carry stability samples to a replacement with the same rectangle",
          () =>
            Effect.gen(function*() {
              const { call, send } = yield* open(
                backend,
                `<button id="go">Go</button>`,
                countFrames(`if (globalThis.engineTestFrames === 2) {
                const button = document.getElementById('go')
                button.replaceWith(button.cloneNode(true))
              }`)
              )
              const response = yield* send(point(2))
              assert(response._tag === "Ready", JSON.stringify(response))
              assert.strictEqual(yield* framesRead(call), 4)
            }),
          timeout
        )

        for (const stable of [0, 2]) {
          it.effect(
            `checks immediately with rendered off and retains ${stable} stability frames`,
            () =>
              Effect.gen(function*() {
                const { call, send } = yield* open(backend, `<button id="go">Go</button>`, countFrames())
                const request = point(stable)
                const response = yield* send({ ...request, checks: { ...request.checks, rendered: false } })
                assert(response._tag === "Ready", JSON.stringify(response))
                assert.strictEqual(yield* framesRead(call), stable)
              }),
            timeout
          )
        }

        it.effect(
          "retains the readiness reason without a rendering hint when rendered is off",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<button id="go" disabled>Go</button>`,
                "() => { globalThis.requestAnimationFrame = () => 0 }"
              )
              const request = point(0)
              const response = yield* send({ ...request, cap: 100, checks: { ...request.checks, rendered: false } })
              assert(response._tag === "NotReady", JSON.stringify(response))
              assert.strictEqual(response.reason._tag, "Disabled")
              assert(
                !response.history.some((reason) => reason._tag === "NoRenderingOpportunity")
              )
            }),
          timeout
        )

        it.effect("retains established instability as reportable evidence", () =>
          Effect.gen(function*() {
            const { send } = yield* open(
              backend,
              "<button id=\"go\">Go</button>",
              countFrames(
                "document.getElementById(\"go\").style.marginLeft = (globalThis.engineTestFrames % 2 ? 10 : 20) + \"px\""
              )
            )
            const response = yield* send(point(2))
            assert(response._tag === "NotReady")
            assert.strictEqual(response.checked, true)
            assert.deepStrictEqual(response.reason, { _tag: "NotStable" })
            assert.deepStrictEqual(response.history, [{ _tag: "NotStable" }])
          }), timeout)

        it.effect(
          "does not report a stability baseline with rendered off when frames never arrive",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<button id="go">Go</button>`,
                "() => { globalThis.requestAnimationFrame = () => 0 }"
              )
              const request = point(2)
              const response = yield* send({ ...request, cap: 100, checks: { ...request.checks, rendered: false } })
              assert(response._tag === "NotReady", JSON.stringify(response))
              assert.strictEqual(response.reason._tag, "NotStable")
              assert.isFalse(response.checked)
              assert.deepStrictEqual(response.history, [])
              assert(
                !response.history.some((reason) => reason._tag === "NoRenderingOpportunity")
              )
            }),
          timeout
        )

        it.effect("waits for a frame to retry current layout with rendered off", () =>
          Effect.gen(function*() {
            const { call, send } = yield* open(
              backend,
              `<button id="go" disabled>Go</button>`,
              countFrames("document.getElementById('go').disabled = false")
            )
            const request = point(0)
            const response = yield* send({ ...request, checks: { ...request.checks, rendered: false } })
            assert(response._tag === "Ready", JSON.stringify(response))
            assert.strictEqual(yield* framesRead(call), 1)
          }), timeout)

        it.effect("still waits for rendering when stability is disabled", () =>
          Effect.gen(function*() {
            const { call, send } = yield* open(backend, `<button id="go">Go</button>`, countFrames())
            const response = yield* send(point(0))
            assert(response._tag === "Ready", JSON.stringify(response))
            assert.strictEqual(yield* framesRead(call), 1)
          }), timeout)

        // Only the last of a covered target's alignments leaves it uncovered. The frames are counted, and where the
        // scroller was at each, so the result doesn't depend on how fast they come.
        for (
          const { frames, html, name, position } of [
            {
              name: "an explicit position in a quarter-turned scroller",
              position: { x: 3000, y: 3000 },
              // Three frames where the point is first brought into view, and three at the start
              frames: 6,
              html:
                `<!doctype html><style>body{margin:0;overflow:hidden}</style><div id="s" style="position:fixed;overflow:auto;left:-200px;top:calc(100vh + 350px);width:1200px;height:200px;transform:rotate(90deg)"><button id="go" style="display:block;width:6000px;height:6000px;border:0;padding:0">Go</button></div><div style="position:fixed;left:300px;top:calc(100vh - 100px);width:200px;height:100px;background:red"></div>`
            },
            {
              name: "an element in a plain scroller",
              position: null,
              // Two frames where the page leaves the scroller, and three at the start
              frames: 5,
              html:
                `<!doctype html><style>body{margin:0}</style><div id="s" style="width:200px;height:200px;overflow:auto"><div style="height:1000px"></div><button id="go" style="display:block;width:100%;height:40px;border:0;padding:0">Go</button><div style="height:1000px"></div></div><div style="position:fixed;left:0;top:60px;width:200px;height:140px;background:red"></div><script>s.scrollTop=920</script>`
            }
          ] as const
        ) {
          it.effect(`waits no frame where a scroll leaves ${name} covered`, () =>
            Effect.gen(function*() {
              const { call, send } = yield* open(
                backend,
                html,
                countFrames(
                  `(globalThis.engineTestPositions ??= []).push(document.getElementById("s").scrollLeft + "," + document.getElementById("s").scrollTop)`
                )
              )
              const response = yield* send({
                ...point(2),
                cap: 10_000,
                action: { _tag: "Point", position, guard: false }
              })
              assert(response._tag === "Ready", JSON.stringify(response))
              const positions = yield* call("() => JSON.stringify(globalThis.engineTestPositions)", [])
              assert(positions._tag === "Value" && positions.value.type === "string")
              assert.strictEqual(yield* framesRead(call), frames, positions.value.value)
            }), timeout)
        }

        // The scroll to the end leaves the target free until the page's scroll handler covers it there, and uncovers
        // the centre, which looked covered
        it.effect(
          "goes on through the alignments when a scroll handler covers the one that looked free",
          () =>
            Effect.gen(function*() {
              const { call, send } = yield* open(
                backend,
                `<!doctype html><style>body{margin:0}div.cover{position:fixed;left:0;width:200px;background:red}</style><div id="s" style="width:200px;height:200px;overflow:auto"><div style="height:1000px"></div><button id="go" style="display:block;width:100%;height:40px;border:0;padding:0">Go</button><div style="height:1000px"></div></div><div class="cover" style="top:0;height:60px"></div><div class="cover" id="middle" style="top:60px;height:80px"></div><div class="cover" id="bottom" style="top:140px;height:60px;display:none"></div><script>s.scrollTop=920;s.onscroll=()=>{if(s.scrollTop===840){bottom.style.display="block";middle.style.display="none"}}</script>`
              )
              const response = yield* send({ ...point(2), cap: 10_000 })
              assert(response._tag === "Ready", JSON.stringify(response))
              const scrollTop = yield* call(`() => String(document.getElementById("s").scrollTop)`, [])
              assert(scrollTop._tag === "Value" && scrollTop.value.type === "string")
              assert.strictEqual(scrollTop.value.value, "920")
            }),
          timeout
        )

        it.effect(
          "refuses an action when rendering never arrives, even with an initial rectangle",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<button id="go">Go</button>`,
                "() => { globalThis.requestAnimationFrame = () => 0 }"
              )
              const response = yield* send({ ...point(2), cap: 100 })
              assert(response._tag === "NotReady", JSON.stringify(response))
              assert.strictEqual(response.reason._tag, "NoRenderingOpportunity")
            }),
          timeout
        )

        // The iframe moves only as a rendering update arrives, and they come 250 ms apart, or never: no browser can be
        // made to render one document that seldom, so the engine's frame callback is held back
        const watched = Effect.fnUntraced(function*(updates: "seldom" | "never") {
          const { send } = yield* open(
            backend,
            `<iframe style="position:absolute;left:0;top:0"></iframe>`,
            updates === "never"
              ? "() => { globalThis.requestAnimationFrame = () => 0 }"
              : `() => {
                let left = 0
                globalThis.requestAnimationFrame = (callback) => setTimeout(() => {
                  document.querySelector("iframe").style.left = (left += 10) + "px"
                  callback(performance.now())
                }, 250)
              }`
          )
          const read: Extract<Engine.Request, { op: "frame" }> = {
            op: "frame",
            steps: [{ _tag: "Css", selector: "iframe" }],
            scroll: false,
            point: null
          }
          yield* send({ ...read, watch: { token: updates, frames: 2 } })
          // No wait can end early where no update arrives
          const response = yield* send({ ...read, collect: updates, cap: updates === "never" ? 200 : 1000 })
          assert(response._tag === "Frame", JSON.stringify(response))
          return response
        })

        it.effect("says an iframe moved when its rendering updates come seldom", () =>
          Effect.gen(function*() {
            const response = yield* watched("seldom")
            assert.isDefined(response.moved)
          }), timeout)

        it.effect(
          "says nothing of whether an iframe held still when no rendering update arrives",
          () =>
            Effect.gen(function*() {
              const response = yield* watched("never")
              assert.strictEqual(response.unrendered, true)
              assert.isUndefined(response.moved)
            }),
          timeout
        )

        it.effect(
          "answers for the iframe it finds after a clipping observation that nothing answers",
          () =>
            Effect.gen(function*() {
              const { call, send } = yield* open(
                backend,
                `<div style="height:60px;overflow:auto"><iframe style="display:block;margin-top:120px"></iframe>
<div style="height:300px"></div></div>`,
                `() => {
                globalThis.observed = () => {}
                IntersectionObserver.prototype.observe = () => globalThis.observed()
              }`
              )
              const read: Extract<Engine.Request, { op: "frame" }> = {
                op: "frame",
                steps: [{ _tag: "Css", selector: "iframe" }],
                scroll: true,
                point: null,
                cap: 500
              }
              const same = yield* send(read)
              assert(same._tag === "Frame", JSON.stringify(same))
              assert.deepInclude(same, { matrix: null, scrolled: false, unrendered: true })
              // The document kept rendering, and nothing says the iframe moved
              assert.isUndefined(same.blank)
              assert.isUndefined(same.moved)
              yield* call(
                `() => {
                globalThis.observed = () => document.querySelector("iframe")
                  .replaceWith(document.querySelector("iframe").cloneNode())
              }`,
                []
              )
              const replaced = yield* send(read)
              assert(replaced._tag === "Frame", JSON.stringify(replaced))
              assert.strictEqual(replaced.held, false)
              assert.isUndefined(replaced.unrendered)
              yield* call(
                `() => {
                globalThis.observed = () => document.querySelector("iframe")
                  .after(document.querySelector("iframe").cloneNode())
              }`,
                []
              )
              const several = yield* send(read)
              assert.strictEqual(several._tag, "Strict", JSON.stringify(several))
            }),
          timeout
        )

        it.effect("an expired iframe watch releases its pending frame callback", () =>
          Effect.gen(function*() {
            const { call, send } = yield* open(
              backend,
              "<iframe></iframe>",
              `() => {
                globalThis.pending = new Map()
                globalThis.requestAnimationFrame = callback => { pending.set(1, callback); return 1 }
                globalThis.cancelAnimationFrame = id => pending.delete(id)
                const timer = globalThis.setTimeout.bind(globalThis)
                globalThis.setTimeout = (callback, delay) => timer(callback, delay === 10000 ? 0 : delay)
              }`
            )
            const read: Extract<Engine.Request, { op: "frame" }> = {
              op: "frame",
              steps: [{ _tag: "Css", selector: "iframe" }],
              scroll: false,
              point: null
            }
            yield* send({ ...read, watch: { token: "expired", frames: 2 } })
            yield* call("() => new Promise(resolve => setTimeout(resolve, 20))", [])
            const response = yield* send({ ...read, collect: "expired", cap: 10 })
            assert(response._tag === "Frame" && response.moved !== undefined)
            const pending = yield* call("() => pending.size", [])
            assert(pending._tag === "Value" && pending.value.type === "number")
            assert.strictEqual(pending.value.value, 0)
          }), timeout)

        const measure = (stable: number): Extract<Engine.Request, { op: "act" }> => ({
          op: "act",
          steps: [{ _tag: "Css", selector: "#go" }],
          checks: {
            ...all,
            rendered: false,
            enabled: false,
            notInert: false,
            inViewport: false,
            receivesPointer: false,
            stable
          },
          cap: 1000,
          action: { _tag: "Measure" },
          apply: false
        })

        it.effect(
          "measures a still element on a timer when its document renders no frame",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<button id="go" style="position:absolute;left:10px;top:20px;width:30px;height:40px">Go</button>`,
                "() => { globalThis.requestAnimationFrame = () => 0 }"
              )
              const response = yield* send(measure(2))
              assert(response._tag === "Ready", JSON.stringify(response))
              assert.deepInclude(response.box?.rect, { x: 10, y: 20, width: 30, height: 40 })
            }),
          timeout
        )

        it.effect(
          "doesn't measure an element a timer keeps moving when its document renders no frame",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<button id="go" style="position:absolute;left:10px;top:20px">Go</button>`,
                `() => {
                globalThis.requestAnimationFrame = () => 0
                let left = 10
                setInterval(() => { document.getElementById("go").style.left = (left += 1) + "px" }, 30)
              }`
              )
              const response = yield* send(measure(2))
              assert(response._tag === "NotReady", JSON.stringify(response))
              assert.deepStrictEqual(response.reason, { _tag: "NotStable" })
            }),
          timeout
        )

        it.effect("doesn't shorten a measure's timer interval at a round boundary", () =>
          Effect.gen(function*() {
            const { call } = yield* open(
              backend,
              `<button id="go">Go</button>`,
              `() => {
                (${controlledCooperativeClock})()
                globalThis[Symbol.for("@usestrider/browser/clock/real")].requestAnimationFrame = () => 0
              }`
            )
            const result = yield* call(
              `async (json) => {
                const engine = globalThis[Symbol.for(${JSON.stringify(Engine.installKey)})]
                let response
                engine.run(json).then(value => { response = JSON.parse(value) })
                const advance = async (ms) => {
                  globalThis.engineTestAdvance(ms)
                  for (let i = 0; i < 20; i++) await Promise.resolve()
                }
                await advance(100)
                await advance(50)
                const early = response?._tag ?? "Pending"
                // A sample at 200 ms would observe this movement; one at 150 ms misses it.
                document.getElementById("go").style.marginLeft = "10px"
                await advance(50)
                return early
              }`,
              [string(JSON.stringify({ ...measure(2), cap: 150 }))]
            )
            assert(result._tag === "Value" && result.value.type === "string")
            assert.notStrictEqual(result.value.value, "Ready", "two 100 ms intervals have not elapsed")
          }), timeout)

        it.effect("keeps independent measure samples when captures alternate rounds", () =>
          Effect.gen(function*() {
            const { call } = yield* open(
              backend,
              `<button id="go">Go</button>`,
              `() => {
                (${controlledCooperativeClock})()
                globalThis[Symbol.for("@usestrider/browser/clock/real")].requestAnimationFrame = () => 0
              }`
            )
            const result = yield* call(
              `async (json) => {
                const engine = globalThis[Symbol.for(${JSON.stringify(Engine.installKey)})]
                const request = JSON.parse(json)
                const ready = new Set()
                const samples = {}
                for (let round = 0; round < 4; round++) {
                  for (const capture of ["first", "second"]) {
                    if (ready.has(capture)) continue
                    let response
                    engine.run(JSON.stringify({ ...request, samples: samples[capture] })).then(value => {
                      response = JSON.parse(value)
                    })
                    for (let sample = 0; sample < 10; sample++) {
                      globalThis.engineTestAdvance(100)
                      for (let i = 0; i < 20; i++) await Promise.resolve()
                    }
                    samples[capture] = response?.samples
                    if (response?._tag === "Ready") ready.add(capture)
                  }
                }
                return ready.size
              }`,
              [string(JSON.stringify(measure(20)))]
            )
            assert(result._tag === "Value" && result.value.type === "number")
            assert.strictEqual(result.value.value, 2, "both captures must accumulate their own stable samples")
          }), timeout)

        it.effect("keeps active capture samples when more than 32 captures overlap", () =>
          Effect.gen(function*() {
            const { call } = yield* open(
              backend,
              `<button id="go">Go</button>`,
              `() => {
                (${controlledCooperativeClock})()
                globalThis[Symbol.for("@usestrider/browser/clock/real")].requestAnimationFrame = () => 0
              }`
            )
            const result = yield* call(
              `async (json) => {
                const engine = globalThis[Symbol.for(${JSON.stringify(Engine.installKey)})]
                const request = JSON.parse(json)
                const ready = new Set()
                const samples = []
                for (let round = 0; round < 4; round++) {
                  const pending = []
                  for (let capture = 0; capture < 33; capture++) {
                    if (ready.has(capture)) continue
                    pending.push(engine.run(JSON.stringify({ ...request, samples: samples[capture] })).then(value => {
                      const response = JSON.parse(value)
                      samples[capture] = response.samples
                      if (response._tag === "Ready") ready.add(capture)
                    }))
                  }
                  for (let sample = 0; sample < 10; sample++) {
                    globalThis.engineTestAdvance(100)
                    for (let i = 0; i < 20; i++) await Promise.resolve()
                  }
                  await Promise.all(pending)
                }
                return ready.size
              }`,
              [string(JSON.stringify(measure(20)))]
            )
            assert(result._tag === "Value" && result.value.type === "number")
            assert.strictEqual(result.value.value, 33, "active captures must retain their progress")
          }), timeout)

        // Two buttons with one box, so only which element the samples are of can tell them apart. A round runs 150 ms,
        // time for two samples: one that goes on from another's two reads its third and answers Ready, and one that
        // starts afresh answers NotReady with its own two.
        const measurable = Effect.gen(function*() {
          const { call } = yield* open(
            backend,
            ["go", "other"].map((id) =>
              `<button id="${id}" style="position:absolute;left:10px;top:20px;width:30px;height:40px">Go</button>`
            ).join(""),
            `() => {
              (${controlledCooperativeClock})()
              globalThis[Symbol.for("@usestrider/browser/clock/real")].requestAnimationFrame = () => 0
            }`
          )
          return Effect.fnUntraced(function*(selector: string, samples?: Engine.StabilitySamples) {
            const result = yield* call(
              `async (json) => {
                const pending = globalThis[Symbol.for(${JSON.stringify(Engine.installKey)})].run(json)
                for (const ms of [100, 50]) {
                  globalThis.engineTestAdvance(ms)
                  for (let i = 0; i < 20; i++) await Promise.resolve()
                }
                return await pending
              }`,
              [string(JSON.stringify({
                ...measure(2),
                steps: [{ _tag: "Css", selector }],
                cap: 150,
                ...(samples === undefined ? {} : { samples })
              }))]
            )
            assert(result._tag === "Value" && result.value.type === "string")
            return yield* Engine.decodeResponse(result.value.value)
          })
        })

        it.effect("starts a measure afresh when its samples are of another element", () =>
          Effect.gen(function*() {
            const round = yield* measurable
            const first = yield* round("#go")
            assert(first._tag === "NotReady" && first.samples !== undefined, JSON.stringify(first))
            assert.strictEqual((yield* round("#go", first.samples))._tag, "Ready")
            const other = yield* round("#other", first.samples)
            assert(other._tag === "NotReady", JSON.stringify(other))
            assert.strictEqual(other.samples?.still, 2)
            assert.notStrictEqual(other.samples?.element, first.samples.element)
          }), timeout)

        it.effect(
          "starts a measure afresh when its samples are from another document's engine",
          () =>
            Effect.gen(function*() {
              // The first page closes before the second opens: raw engine cases have one page at a time
              const before = yield* Effect.scoped(Effect.flatMap(measurable, (round) => round("#go")))
              assert(before._tag === "NotReady" && before.samples !== undefined, JSON.stringify(before))
              const round = yield* measurable
              // This engine has sampled an element of its own, the first it named, as the other's was
              const own = yield* round("#go")
              assert(own._tag === "NotReady" && own.samples !== undefined, JSON.stringify(own))
              const after = yield* round("#go", before.samples)
              assert(after._tag === "NotReady", JSON.stringify(after))
              assert.strictEqual(after.samples?.still, 2)
            }),
          timeout
        )

        it.effect("filters role queries by native and ARIA states", () =>
          Effect.gen(function*() {
            const { send } = yield* open(
              backend,
              `<h2>Title</h2><h3>Other</h3>
<div role="heading" aria-level="2">ARIA</div>
<input type="checkbox" checked><input type="checkbox">
<div role="checkbox" aria-checked="true"></div><div role="checkbox" aria-checked="false"></div>
<div role="checkbox" aria-checked="mixed"></div><div role="checkbox"></div>
<button aria-pressed="true">Toggle</button><button aria-pressed="false">Toggle</button>
<button aria-pressed="mixed">Toggle</button><button>Toggle</button>
<button aria-expanded="true">Open</button><button aria-expanded="false">Open</button>
<select multiple><option selected>One</option><option>Two</option></select>
<div role="tab" aria-selected="true">Tab</div><div role="tab">Tab</div>
<fieldset disabled><legend><button>Legend</button></legend><button>Blocked</button></fieldset>
<div aria-disabled="true"><button>Inherited</button></div>`
            )
            const check = Effect.fnUntraced(function*(name: string, options: object, expected: number) {
              const step = { ...role(name), ...options }
              assert.strictEqual(
                count(yield* send({ op: "count", steps: [step] })),
                expected,
                `${name} ${JSON.stringify(options)}`
              )
            })
            yield* check("heading", { level: 2 }, 2)
            yield* check("checkbox", { checked: true }, 2)
            yield* check("checkbox", { checked: false }, 3)
            yield* check("checkbox", {}, 6)
            yield* check("button", { pressed: true }, 1)
            yield* check("button", { pressed: false, name: text("Toggle") }, 2)
            yield* check("button", { expanded: true }, 1)
            yield* check("button", { expanded: false }, 1)
            yield* check("option", { selected: true, includeHidden: true }, 1)
            yield* check("option", { selected: false, includeHidden: true }, 1)
            yield* check("tab", { selected: false }, 1)
            yield* check("button", { disabled: true }, 2)
            yield* check("button", { pressed: false, disabled: false, name: text("Toggle", true) }, 2)
          }), timeout)

        for (const name of ["radio", "menuitemradio", "switch"]) {
          it.effect(`treats mixed as false for the two-state ${name} role`, () =>
            Effect.gen(function*() {
              const { send } = yield* open(backend, `<div role="${name}" aria-checked="mixed"></div>`)
              assert.strictEqual(
                count(yield* send({ op: "count", steps: [{ ...role(name), checked: false }] })),
                1
              )
            }), timeout)
        }

        it.effect("distinguishes mixed, absent and malformed checked role states", () =>
          Effect.gen(function*() {
            const { send } = yield* open(
              backend,
              `<input id="mixed" type="checkbox" checked>
<div role="checkbox" aria-checked="TRUE"></div>
<div role="checkbox" aria-checked="bogus"></div>
<div role="checkbox" aria-checked=""></div>
<div role="checkbox" aria-checked="undefined"></div>
<div role="option"></div><div role="option" aria-checked=""></div>
<div role="option" aria-checked="undefined"></div>
<div role="option" aria-checked="bogus"></div>
<div role="treeitem" aria-checked="mixed"></div>`,
              "() => { document.querySelector(\"#mixed\").indeterminate = true }"
            )
            const check = Effect.fnUntraced(function*(name: string, checked: boolean, expected: number) {
              assert.strictEqual(
                count(
                  yield* send({
                    op: "count",
                    steps: [{ ...role(name), checked }]
                  })
                ),
                expected
              )
            })
            yield* check("checkbox", true, 1)
            yield* check("checkbox", false, 3)
            yield* check("option", true, 0)
            yield* check("option", false, 4)
            yield* check("treeitem", false, 0)
            const read = yield* send({
              op: "read",
              steps: [{ _tag: "Css", selector: "#mixed" }],
              read: { _tag: "Checked", followLabel: false }
            })
            assert(read._tag === "Read")
            assert.strictEqual(read.value, true)
          }), timeout)

        it.effect("combines role filters with scope, names and hidden options", () =>
          Effect.gen(function*() {
            const { send } = yield* open(
              backend,
              `<section>
<h2 aria-level="3">Native</h2><div role="treeitem" aria-level="3">Tree</div>
<input type="radio" checked><input type="radio">
<details role="button" open><summary>Open</summary></details><details role="button"><summary>Closed</summary></details>
<div role="tab" aria-selected="false">Off</div><div role="tab" aria-selected="TRUE">On</div>
<div role="button" aria-pressed="TRUE" aria-expanded="TRUE">Case</div>
<div role="button" aria-pressed="mixed" aria-expanded="bogus">Mixed</div>
<button hidden aria-pressed="true">Hidden</button>
<div aria-disabled="true"><button aria-disabled="false">Inherited</button></div>
<select multiple><optgroup disabled><option>Blocked</option></optgroup></select>
</section>`
            )
            const check = Effect.fnUntraced(function*(name: string, options: object, expected: number) {
              assert.strictEqual(
                count(
                  yield* send({
                    op: "count",
                    steps: [{ _tag: "Css", selector: "section" }, { ...role(name), ...options }]
                  })
                ),
                expected
              )
            })
            yield* check("heading", { level: 2 }, 1)
            yield* check("heading", { level: 3 }, 0)
            yield* check("treeitem", { level: 3 }, 1)
            yield* check("radio", { checked: true }, 1)
            yield* check("radio", { checked: false }, 1)
            yield* check("button", { expanded: true, name: text("Open", true) }, 1)
            yield* check("button", { expanded: false, name: text("Closed", true) }, 1)
            yield* check("tab", { selected: false }, 1)
            yield* check("tab", { selected: true }, 1)
            yield* check("button", { pressed: true, expanded: true, name: text("Case", true) }, 1)
            yield* check("button", { pressed: true, name: text("Hidden"), includeHidden: false }, 0)
            yield* check("button", { pressed: true, name: text("Hidden"), includeHidden: true }, 1)
            yield* check("button", { disabled: true, name: text("Inherited") }, 1)
            yield* check("option", { disabled: true, includeHidden: true }, 1)
          }), timeout)

        it.effect("rejects unsupported role filters before matching candidates", () =>
          Effect.gen(function*() {
            const { send } = yield* open(backend, `<a href="/" aria-expanded="false">Link</a><input type="checkbox">`)
            for (
              const [name, options] of [
                ["link", { checked: true }],
                ["link", { pressed: false }],
                ["group", { expanded: false }],
                ["checkbox", { selected: false }],
                ["link", { level: 2 }]
              ] as const
            ) {
              for (
                const steps of [
                  [{ ...role(name), ...options }],
                  [{ _tag: "Css" as const, selector: "#missing" }, { ...role(name), ...options }],
                  [
                    { _tag: "Css" as const, selector: "#missing" },
                    {
                      _tag: "Filter" as const,
                      hasText: null,
                      hasNotText: null,
                      visible: null,
                      has: [{ ...role(name), ...options }],
                      hasNot: null
                    }
                  ]
                ]
              ) {
                const response = yield* send({ op: "count", steps })
                assert.strictEqual(response._tag, "InvalidSelector", JSON.stringify({ options, steps, response }))
                if (response._tag === "InvalidSelector") {
                  assert.include(response.message, Object.keys(options)[0]!)
                }
              }
            }
            assert.strictEqual(count(yield* send({ op: "count", steps: [{ ...role("link"), expanded: false }] })), 1)
            assert.strictEqual(count(yield* send({ op: "count", steps: [role("link")] })), 1)
            assert.strictEqual(count(yield* send({ op: "count", steps: [{ ...role("link"), disabled: false }] })), 1)
          }), timeout)

        it.effect(
          "filters options inside a disabled fieldset as disabled, except in its legend",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<fieldset disabled>
<legend><select multiple><option>Free</option></select></legend>
<select multiple><option>Blocked</option></select>
</fieldset><fieldset></fieldset>`
              )
              const check = Effect.fnUntraced(function*(disabled: boolean, expected: number) {
                const step = { ...role("option", null, true), disabled }
                assert.strictEqual(
                  count(yield* send({ op: "count", steps: [step] })),
                  expected,
                  `disabled: ${disabled}`
                )
              })
              yield* check(true, 1)
              yield* check(false, 1)
              assert.strictEqual(count(yield* send({ op: "count", steps: [{ ...role("group"), disabled: true }] })), 1)
              assert.strictEqual(count(yield* send({ op: "count", steps: [{ ...role("group"), disabled: false }] })), 1)
            }),
          timeout
        )

        it.effect("does not read an option of a disabled select as disabled", () =>
          Effect.gen(function*() {
            const { send } = yield* open(backend, `<select multiple disabled><option>One</option></select>`)
            const check = Effect.fnUntraced(function*(disabled: boolean, expected: number) {
              const step = { ...role("option", null, true), disabled }
              assert.strictEqual(count(yield* send({ op: "count", steps: [step] })), expected, `disabled: ${disabled}`)
            })
            yield* check(true, 0)
            yield* check(false, 1)
          }), timeout)

        it.effect("reads an optgroup inside a disabled fieldset as disabled", () =>
          Effect.gen(function*() {
            const { send } = yield* open(
              backend,
              `<fieldset disabled><select multiple><optgroup label="G"><option>In</option></optgroup></select></fieldset>`
            )
            const step = { _tag: "Css" as const, selector: "select" }
            assert.strictEqual(
              count(yield* send({ op: "count", steps: [step, { ...role("group", null, true), disabled: true }] })),
              1
            )
          }), timeout)

        it.effect("preserves browser-native enabled reads for options and optgroups", () =>
          Effect.gen(function*() {
            const { send, call } = yield* open(
              backend,
              `<select multiple disabled><option id="option">One</option></select>
<fieldset disabled><select multiple><optgroup id="optgroup" label="G"><option>Two</option></optgroup></select></fieldset>`
            )
            for (const id of ["option", "optgroup"]) {
              const native = yield* call(
                `(id) => !document.getElementById(id).matches(":disabled")`,
                [string(id)]
              )
              assert(native._tag === "Value" && native.value.type === "boolean")
              const read = yield* send({
                op: "read",
                steps: [{ _tag: "Css", selector: `#${id}` }],
                read: { _tag: "Enabled" }
              })
              assert(read._tag === "Read")
              assert.strictEqual(read.value, native.value.value, id)
            }
          }), timeout)

        it.effect("uses a consistent native disabled matrix for role filters", () =>
          Effect.gen(function*() {
            const controls = ["button", "input", "select", "textarea", "option", "optgroup", "fieldset"]
            const cases = controls.flatMap((tag) => {
              const control = (attributes = "") => `<${tag} role="button" ${attributes}></${tag}>`
              return [
                { html: control(), disabled: false },
                { html: control("disabled"), disabled: true },
                { html: `<fieldset disabled>${control()}</fieldset>`, disabled: true },
                { html: `<fieldset disabled><legend>${control()}</legend></fieldset>`, disabled: false },
                {
                  html: `<fieldset disabled><legend>First</legend><legend>${control()}</legend></fieldset>`,
                  disabled: true
                }
              ]
            })
            cases.push(
              { html: `<select disabled><option role="button">One</option></select>`, disabled: false },
              {
                html: `<select><optgroup disabled><option role="button">One</option></optgroup></select>`,
                disabled: true
              },
              { html: `<div disabled role="button">One</div>`, disabled: false },
              { html: `<fieldset disabled><div role="button">One</div></fieldset>`, disabled: false },
              { html: `<div aria-disabled="true"><button aria-disabled="false">One</button></div>`, disabled: true },
              { html: `<button aria-disabled="TRUE">One</button>`, disabled: false }
            )
            const { send } = yield* open(
              backend,
              cases.map(({ html }, index) => `<div id="case-${index}">${html}</div>`).join("")
            )
            for (const [index, { html, disabled }] of cases.entries()) {
              const scope = { _tag: "Css" as const, selector: `#case-${index}` }
              assert.strictEqual(
                count(yield* send({ op: "count", steps: [scope, role("button", null, true)] })),
                1,
                html
              )
              for (const filter of [true, false]) {
                assert.strictEqual(
                  count(
                    yield* send({ op: "count", steps: [scope, { ...role("button", null, true), disabled: filter }] })
                  ),
                  filter === disabled ? 1 : 0,
                  `${html}: disabled=${filter}`
                )
              }
            }
          }), timeout)

        it.effect("rejects unsupported role filters in hasNot, and and or branches", () =>
          Effect.gen(function*() {
            const { send } = yield* open(backend, `<a href="/">Link</a>`)
            const invalid = [{ ...role("link"), pressed: false }]
            const empty = { _tag: "Css" as const, selector: "#missing" }
            for (
              const steps of [
                [empty, {
                  _tag: "Filter" as const,
                  hasText: null,
                  hasNotText: null,
                  visible: null,
                  has: null,
                  hasNot: invalid
                }],
                [empty, { _tag: "And" as const, other: invalid }],
                [empty, { _tag: "Or" as const, other: invalid }]
              ]
            ) {
              assert.strictEqual((yield* send({ op: "count", steps }))._tag, "InvalidSelector")
            }
          }), timeout)

        it.effect(
          "reads an invalid aria-expanded as false, and an absent one as neither",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<button aria-expanded="bogus">Invalid</button><button>Absent</button>`
              )
              const check = Effect.fnUntraced(function*(expanded: boolean, expected: number) {
                const step = { ...role("button"), expanded }
                assert.strictEqual(
                  count(yield* send({ op: "count", steps: [step] })),
                  expected,
                  `expanded: ${expanded}`
                )
              })
              yield* check(false, 1)
              yield* check(true, 0)
            }),
          timeout
        )

        it.effect("computes roles and accessible names", () =>
          Effect.gen(function*() {
            const { send } = yield* open(
              backend,
              `<h2>Cart</h2>
<button>Add <b>to</b> cart</button>
<button aria-label="Close dialog">×</button>
<span id="l">Remove item</span><button aria-labelledby="l">−</button>
<input type="submit" value="Pay now">
<a href="/x"><img alt="Home"></a>
<label for="q">Search the shop</label><input id="q">
<label>Quantity <input type="number" value="2"></label>
<select><option>One</option></select>
<ul><li>first</li></ul>
<input type="checkbox" title="Gift wrap">
<div role="button tab">Role list</div>
<input type="checkbox" id="flash"><label for="flash">Flash <input value="5" size="2"> times</label>`
            )
            const response = yield* send({ op: "role", steps: [{ _tag: "Css", selector: "body *" }] })
            assert(response._tag === "Roles")
            const named = response.roles.filter((each) => each.role !== null && each.role !== "generic")
            assert.deepStrictEqual(named, [
              { role: "heading", name: "Cart" },
              { role: "button", name: "Add to cart" },
              { role: "button", name: "Close dialog" },
              { role: "button", name: "Remove item" },
              { role: "button", name: "Pay now" },
              { role: "link", name: "Home" },
              { role: "img", name: "Home" },
              { role: "textbox", name: "Search the shop" },
              // A control is never part of its own name, even inside its label
              { role: "spinbutton", name: "Quantity" },
              { role: "combobox", name: "" },
              { role: "option", name: "One" },
              { role: "list", name: "" },
              { role: "listitem", name: "" },
              { role: "checkbox", name: "Gift wrap" },
              { role: "button", name: "Role list" },
              // Inside another control's label, a control contributes its value
              { role: "checkbox", name: "Flash 5 times" },
              { role: "textbox", name: "" }
            ])
          }), timeout)

        it.effect("gives an svg the img role", () =>
          Effect.gen(function*() {
            const { send } = yield* open(backend, `<svg data-t width="10" height="10"></svg>`)
            assert.deepStrictEqual(rolesOf(yield* send(marked)), ["img"])
          }), timeout)

        it.effect("makes an input a combobox only when its list names a datalist", () =>
          Effect.gen(function*() {
            const { send } = yield* open(
              backend,
              `<input data-t list="choices"><datalist id="choices"><option value="a"></datalist>
<input data-t list="missing">
<input data-t type="search" list="other"><p id="other">Not a datalist</p>`
            )
            assert.deepStrictEqual(rolesOf(yield* send(marked)), ["combobox", "textbox", "searchbox"])
          }), timeout)

        it.effect(
          "keeps header and footer generic inside a sectioning element or its explicit role",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<header data-t>Site</header>
<aside><footer data-t>Aside</footer></aside>
<div role="main"><header data-t>Main</header></div>
<div role="region" aria-label="R"><footer data-t>Region</footer></div>
<article role="none"><header data-t>Not an article</header></article>`
              )
              assert.deepStrictEqual(rolesOf(yield* send(marked)), [
                "banner",
                "generic",
                "generic",
                "generic",
                "banner"
              ])
            }),
          timeout
        )

        it.effect("keeps native sectioning when role tokens are unknown or empty", () =>
          Effect.gen(function*() {
            const { send } = yield* open(
              backend,
              `<article role="foo"><header data-t>Article</header></article>
<aside role=""><footer data-t>Aside</footer></aside>`
            )
            assert.deepStrictEqual(rolesOf(yield* send(marked)), ["generic", "generic"])
          }), timeout)

        it.effect("reads table rows in a shadow root with descendants named rows", () =>
          Effect.gen(function*() {
            const { send } = yield* open(
              backend,
              `<div id="host"></div>
<script>document.getElementById("host").attachShadow({ mode: "open" }).innerHTML =
  '<table><tr id="rows"><th data-t>Alone<input name="rows"></th></tr></table>' +
  '<table><tr><th data-t>Heading</th></tr><tr><td>Data</td></tr></table>';</script>`
            )
            assert.deepStrictEqual(rolesOf(yield* send(marked)), [null, "columnheader"])
          }), timeout)

        it.effect("gives th its header role from scope, or from its row and table", () =>
          Effect.gen(function*() {
            const { send } = yield* open(
              backend,
              `<table><tr><th data-t scope="colgroup">A</th><th data-t scope="rowgroup">B</th></tr></table>
<table><tr><th data-t>Name</th><td>Ada</td></tr><tr><th>Born</th><td>1815</td></tr></table>
<table><tr><th data-t>Alone</th></tr></table>
<table><tr><th data-t>One</th><th>Two</th></tr><tr><td>1</td><td>2</td></tr></table>`
            )
            assert.deepStrictEqual(rolesOf(yield* send(marked)), [
              "columnheader",
              "rowheader",
              "rowheader",
              null,
              "columnheader"
            ])
          }), timeout)

        it.effect(
          "keeps img with an empty alt an img when it has a title, is focusable or has a global ARIA attribute",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<span id="d">Described</span>
<img data-t alt="">
<img data-t alt="" title="Title">
<img data-t alt="" tabindex="0">
<img data-t alt="" aria-describedby="d">
<img data-t alt="" aria-label="">`
              )
              assert.deepStrictEqual(rolesOf(yield* send(marked)), ["presentation", "img", "img", "img", "img"])
            }),
          timeout
        )

        it.effect(
          "makes form and section landmarks only from aria-label or aria-labelledby",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<h2 id="h">News</h2>
<form data-t title="Sign in"></form>
<form data-t aria-label="Sign in"></form>
<section data-t title="News"></section>
<section data-t aria-labelledby="h"></section>`
              )
              assert.deepStrictEqual(rolesOf(yield* send(marked)), [null, "form", "generic", "region"])
            }),
          timeout
        )

        it.effect(
          "gives file inputs the button role and date and time inputs the textbox role",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<input data-t type="file">
<input data-t type="date">
<input data-t type="datetime-local">
<input data-t type="time">
<input data-t type="password">
<input data-t type="color">`
              )
              assert.deepStrictEqual(rolesOf(yield* send(marked)), [
                "button",
                "textbox",
                "textbox",
                "textbox",
                null,
                null
              ])
            }),
          timeout
        )

        it.effect(
          "finds the options of a closed select by role, named by their content, unless the select is hidden",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<select id="shown"><option>Hi</option><option>&nbsp;HTML</option></select>
<select style="display:none"><option>Gone</option></select>`
              )
              // A dropdown's options have no box, but they are in the accessibility tree while their select is
              assert.strictEqual(count(yield* send({ op: "count", steps: [role("option")] })), 2)
              assert.strictEqual(count(yield* send({ op: "count", steps: [role("option", text("HTML", true))] })), 1)
              assert.strictEqual(count(yield* send({ op: "count", steps: [role("option", text("Gone"))] })), 0)
              assert.strictEqual(count(yield* send({ op: "count", steps: [role("option", null, true)] })), 3)
              const snapshot = yield* send({
                op: "snapshot",
                steps: [{ _tag: "Css", selector: "#shown" }],
                interactivity: false,
                depth: null
              })
              assert(snapshot._tag === "Snapshot")
              assert.deepStrictEqual(
                snapshot.root.children.map((child) => [child.role, child.name]),
                [
                  [{ _tag: "Aria", role: "option" }, { _tag: "Accessible", value: "Hi" }],
                  [{ _tag: "Aria", role: "option" }, { _tag: "Accessible", value: "HTML" }]
                ]
              )
            }),
          timeout
        )

        it.effect("names a closed select option from its descendant content", () =>
          Effect.gen(function*() {
            const { send } = yield* open(
              backend,
              `<style>select, select::picker(select) { appearance: base-select }</style>
<select><option><span>Rich</span></option></select>`
            )
            assert.strictEqual(count(yield* send({ op: "count", steps: [role("option")] })), 1)
            assert.strictEqual(
              count(yield* send({ op: "count", steps: [role("option", text("Rich", true))] })),
              1
            )
          }), timeout)

        it.effect("snapshots a closed select option nested in a picker container", () =>
          Effect.gen(function*() {
            const { send } = yield* open(
              backend,
              `<style>select, select::picker(select) { appearance: base-select }</style>
<select><div><option>Nested</option></div><optgroup style="visibility:hidden"><option style="visibility:visible">Revealed</option></optgroup></select>`
            )
            assert.strictEqual(
              count(yield* send({ op: "count", steps: [role("option", text("Nested", true))] })),
              1
            )
            assert.strictEqual(
              count(yield* send({ op: "count", steps: [role("option", text("Revealed", true))] })),
              1
            )
            const snapshot = yield* send({
              op: "snapshot",
              steps: [{ _tag: "Css", selector: "select" }],
              interactivity: false,
              depth: null
            })
            assert(snapshot._tag === "Snapshot")
            assert.deepStrictEqual(
              snapshot.root.children.map((child) => [child.role, child.name]),
              [
                [{ _tag: "Aria", role: "option" }, { _tag: "Accessible", value: "Nested" }],
                [{ _tag: "Aria", role: "option" }, { _tag: "Accessible", value: "Revealed" }]
              ]
            )
          }), timeout)

        it.effect(
          "omits skipped direct text and pseudo-elements from names and snapshots",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<style>
.skip { content-visibility: hidden }
.generated::before { content: "Before " }
.generated::after { content: " After" }
</style>
<div class="skip generated" tabindex="0">Focusable</div>
<button class="skip generated">Button</button>
<div class="skip generated">Block</div>
<button><span class="skip generated">Inline</span></button>
<button class="skip generated" style="display:contents">Contents</button>
<select><option class="skip">Option</option></select>`
              )
              const option = role("option", text("Option", true))
              const query = (step: ReturnType<typeof role>) =>
                send({ op: "count", steps: [step] }).pipe(Effect.map(count))
              const namedOption = yield* query(option)
              const hiddenOption = yield* query({ ...option, includeHidden: true })
              const hiddenButton = yield* query(role("button", text("Before Button After", true), true))
              const snapshots = yield* Effect.forEach([false, true], (interactivity) =>
                Effect.gen(function*() {
                  const snapshot = yield* send({ op: "snapshot", steps: null, interactivity, depth: null })
                  assert(snapshot._tag === "Snapshot")
                  const summarize = (node: typeof snapshot.root): unknown => [
                    node.role._tag === "Aria" ? node.role.role : node.role._tag,
                    node.name._tag === "None" ? null : node.name.value,
                    node.children.map(summarize)
                  ]
                  return snapshot.root.children.map(summarize)
                }))
              const children = [
                ["button", null, []],
                ["button", "Before Inline After", []],
                ["button", "Before Contents After", []],
                // An option's name is its text whatever renders, as Chromium names it
                ["combobox", null, [["option", "Option", []]]]
              ]
              assert.deepStrictEqual(
                { namedOption, hiddenOption, hiddenButton, snapshots },
                {
                  namedOption: 1,
                  hiddenOption: 1,
                  hiddenButton: 1,
                  snapshots: [children, [["Inferred", null, []], ...children]]
                }
              )
            }),
          timeout
        )

        it.effect(
          "retains hidden references and visible owned content when rendering is skipped",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<style>.skip { content-visibility: hidden }</style>
<div id="shown" class="skip">Skipped label</div>
<div class="skip"><div id="hidden" class="skip">Hidden <span>label</span></div></div>
<button data-t aria-labelledby="shown" aria-label="Fallback"></button>
<button data-t aria-labelledby="hidden"></button>
<button data-t id="owner" class="skip" aria-owns="owned">Skipped owner text</button>
<strong id="owned">Owned text</strong>`
              )
              const names = namesOf(yield* send(marked))
              const snapshot = yield* send({
                op: "snapshot",
                steps: [{ _tag: "Css", selector: "#owner" }],
                interactivity: false,
                depth: null
              })
              assert(snapshot._tag === "Snapshot")
              assert.deepStrictEqual(
                [
                  names,
                  snapshot.root.children.map((child) => child.role)
                ],
                [["Fallback", "", "Owned text"], [{ _tag: "Aria", role: "strong" }]]
              )
            }),
          timeout
        )

        it.effect(
          "leaves skipped content out of the names that references and labels give",
          () =>
            Effect.gen(function*() {
              // Skipped content counts for nothing, unless it's inside `display: none`, where all of it does
              const { send } = yield* open(
                backend,
                `<style>.generated::before { content: "gen" }</style>
<button data-t aria-labelledby="a">fallback</button><details><summary>s</summary><span id="a">hello</span></details>
<button data-t aria-labelledby="b">fallback</button><div style="content-visibility:hidden"><span id="b">hello</span></div>
<button data-t aria-labelledby="c">fallback</button><div hidden="until-found"><span id="c">hello</span></div>
<button data-t aria-labelledby="d">fallback</button><div style="content-visibility:hidden"><span id="d" class="generated"></span></div>
<button data-t aria-labelledby="e">fallback</button><details><summary>s</summary><div style="display:none"><span id="e">hello</span></div></details>
<button data-t aria-labelledby="f">fallback</button><div style="content-visibility:hidden"><span id="f" style="display:contents">hello</span></div>
<button data-t aria-labelledby="g">fallback</button><select style="content-visibility:hidden"><option id="g">hello</option></select>
<button data-t aria-labelledby="h">fallback</button><div style="display:none"><div style="content-visibility:hidden"><span id="h">hello</span></div></div>
<button data-t aria-labelledby="i">fallback</button><div id="i" style="display:none">a <details><summary>s</summary>hello</details></div>
<button data-t aria-labelledby="j">fallback</button><div id="j" style="visibility:hidden">a <div style="content-visibility:hidden">hello</div></div>
<button data-t aria-labelledby="k">fallback</button><div id="k" style="visibility:hidden">a <details><summary>s</summary>hello</details></div>
<button data-t aria-labelledby="l m">fallback</button><details><summary>s</summary><span id="l">hello</span></details><span id="m">shown</span>
<button data-t aria-labelledby="n">fallback</button><div id="n" style="display:none" aria-owns="o">a</div><details><summary>s</summary><b id="o">hello</b></details>
<input data-t id="p" placeholder="ph"><details><summary>s</summary><label for="p">two</label></details>
<input data-t id="q" placeholder="ph"><label for="q">one</label><details><summary>s</summary><label for="q">two</label></details>
<fieldset data-t title="tip" style="content-visibility:hidden"><legend>Legend</legend></fieldset>
<button data-t aria-labelledby="r">fallback</button><table style="content-visibility:hidden"><tr><td id="r">hello</td></tr></table>
<table data-t title="tip" style="content-visibility:hidden"><caption>Caption</caption></table>`
              )
              assert.deepStrictEqual(
                namesOf(yield* send(marked)),
                [
                  "fallback",
                  "fallback",
                  "fallback",
                  "fallback",
                  "fallback",
                  "fallback",
                  "fallback",
                  "hello",
                  "a s hello",
                  "a",
                  "a s",
                  "shown",
                  "a",
                  "ph",
                  "one",
                  "tip",
                  "hello",
                  "Caption"
                ]
              )
            }),
          timeout
        )

        it.effect(
          "leaves skipped targets out of descriptions, as if they weren't referenced",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<button aria-describedby="a" aria-description="description" title="tip">one</button>
<button aria-describedby="b" title="tip">two</button>
<button aria-describedby="c" title="tip">three</button>
<button aria-describedby="d" title="tip">four</button>
<details><summary>s</summary><span id="a">hello</span><span id="b">hello</span></details>
<div id="c" style="visibility:hidden">a <div style="content-visibility:hidden">hello</div></div>
<span id="d"></span>
<table style="display:block;content-visibility:hidden" aria-label="grid" title="tip"><caption>cap</caption></table>`
              )
              const described = (name: string, description: string) =>
                send({
                  op: "count",
                  steps: [{ ...role("button", text(name, true)), description: text(description, true) }]
                })
                  .pipe(Effect.map(count))
              assert.deepStrictEqual(
                [
                  yield* described("one", "description"),
                  yield* described("two", "tip"),
                  yield* described("three", "a"),
                  yield* described("four", "")
                ],
                [1, 1, 1, 1]
              )
              // A skipped caption leaves the title to describe a table named by aria-label.
              assert.strictEqual(
                count(
                  yield* send({
                    op: "count",
                    steps: [{ ...role("table", text("grid", true)), description: text("tip", true) }]
                  })
                ),
                1
              )
            }),
          timeout
        )

        it.effect(
          "reads skipped content in references where hidden content is asked for",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<button aria-labelledby="a">fallback</button><details><summary>s</summary><span id="a">hello</span></details>
<button aria-labelledby="b">fallback</button><div style="content-visibility:hidden"><span id="b">hello</span></div>`
              )
              const matching = (includeHidden: boolean) =>
                send({ op: "count", steps: [role("button", text("hello", true), includeHidden)] }).pipe(
                  Effect.map(count)
                )
              assert.deepStrictEqual([yield* matching(true), yield* matching(false)], [2, 0])
            }),
          timeout
        )

        it.effect("reads the table cell and caption contents that the browser renders", () =>
          Effect.gen(function*() {
            const { adapter, send } = yield* open(
              backend,
              `<style>
caption, td { content-visibility: hidden }
.generated caption::before { content: "Generated caption" }
.generated td::after { content: "Generated cell" }
</style>
<table data-t>
  <caption>Direct caption</caption>
  <tr><td data-t>Direct cell</td><td aria-label="Labelled cell">Direct snapshot text</td></tr>
</table>
<table data-t class="generated">
  <caption></caption>
  <tr><td data-t></td><td aria-label="Labelled cell"></td></tr>
</table>`
            )
            const chromium = adapter.info.protocol === "cdp"
            const caption = (value: string) => chromium ? value : ""
            const cell = (value: string) => chromium ? "" : value
            const snapshot = yield* send({ op: "snapshot", steps: null, interactivity: false, depth: null })
            assert(snapshot._tag === "Snapshot")
            const entries = (node: typeof snapshot.root): Array<readonly [string, string]> => {
              const children = node.children.flatMap(entries)
              if (node.role._tag !== "Aria" || !["table", "caption", "cell", "text"].includes(node.role.role)) {
                return children
              }
              return [[node.role.role, node.name._tag === "None" ? "" : node.name.value], ...children]
            }
            assert.deepStrictEqual(
              [namesOf(yield* send(marked)), entries(snapshot.root)],
              [
                [caption("Direct caption"), cell("Direct cell"), caption("Generated caption"), cell("Generated cell")],
                [
                  ["table", caption("Direct caption")],
                  ["caption", ""],
                  ...(chromium ? [["text", "Direct caption"]] : []),
                  ["cell", cell("Direct cell")],
                  ["cell", "Labelled cell"],
                  ...(chromium ? [] : [["text", "Direct snapshot text"]]),
                  ["table", caption("Generated caption")],
                  ["caption", ""],
                  ...(chromium ? [["text", "Generated caption"]] : []),
                  ["cell", cell("Generated cell")],
                  ["cell", "Labelled cell"],
                  ...(chromium ? [] : [["text", "Generated cell"]])
                ]
              ]
            )
          }), timeout)

        it.effect("reads what a table holds, which content-visibility doesn't skip", () =>
          Effect.gen(function*() {
            // A table takes no size containment, so content-visibility doesn't apply to it, unless it's displayed as
            // something else
            const { send } = yield* open(
              backend,
              `<style>.skip { content-visibility: hidden }</style>
<div role="button" data-t><table class="skip"><tr><td>inner</td></tr></table></div>
<div role="button" data-t><span class="skip" style="display:inline-table">inner</span></div>
<div role="button" data-t><div class="skip" style="display:table">inner</div></div>
<div role="button" data-t><table class="skip" style="display:block"><tr><td>inner</td></tr></table></div>
<main><table class="skip"><tr><td>cell</td></tr></table></main>`
            )
            const snapshot = yield* send({
              op: "snapshot",
              steps: [{ _tag: "Css", selector: "main" }],
              interactivity: false,
              depth: null
            })
            assert(snapshot._tag === "Snapshot")
            const entries = (node: typeof snapshot.root): Array<readonly [string, string]> => {
              const children = node.children.flatMap(entries)
              if (node.role._tag !== "Aria" || !["table", "cell", "text"].includes(node.role.role)) {
                return children
              }
              return [[node.role.role, node.name._tag === "None" ? "" : node.name.value], ...children]
            }
            const names = namesOf(yield* send(marked))
            assert.deepStrictEqual(
              { names, snapshot: entries(snapshot.root) },
              { names: ["inner", "inner", "inner", ""], snapshot: [["table", ""], ["cell", "cell"]] }
            )
          }), timeout)

        it.effect(
          "reads skipped content by whether the box is atomic, not by its computed display alone",
          () =>
            Effect.gen(function*() {
              // A button is an atomic inline box even when its computed display stays inline, so its contents are
              // skipped; an inline list item is a non-atomic inline box, so its contents render.
              const { adapter, send } = yield* open(
                backend,
                `<style>.skip { content-visibility: hidden }</style>
<button data-t class="skip" style="display:inline">Inline button</button>
<button data-t><span class="skip" style="display:inline list-item">List item</span></button>
<button data-t class="skip" style="display:inline; appearance:none">Styled button</button>
<select class="skip" style="display:inline"><option>Inline select option</option></select>`
              )
              assert.deepStrictEqual(
                [
                  namesOf(yield* send(marked)),
                  count(yield* send({ op: "count", steps: [role("option", text("Inline select option"))] }))
                ],
                [["", "List item", adapter.info.protocol === "webkit" ? "Styled button" : ""], 0]
              )
            }),
          timeout
        )

        it.effect("skips the direct text of an inline fieldset, whose box is atomic", () =>
          Effect.gen(function*() {
            // A fieldset displayed inline lays out as an inline block, though Chromium and Firefox compute its display
            // as inline, so its contents are skipped; stock WebKit lays it out as a non-atomic inline box and renders
            // them.
            const { adapter, send } = yield* open(
              backend,
              `<style>
fieldset { display: inline; content-visibility: hidden }
fieldset[data-t]::before { content: "Before " }
</style>
<fieldset>Fieldset text</fieldset>
<fieldset data-t><legend>Legend</legend>Named fieldset text</fieldset>`
            )
            assert.deepStrictEqual(
              namesOf(yield* send(marked)),
              [adapter.info.protocol === "webkit" ? "Legend" : ""]
            )
            const snapshot = yield* send({ op: "snapshot", steps: null, interactivity: false, depth: null })
            assert(snapshot._tag === "Snapshot")
            const texts = snapshot.root.children.map((group) => group.children.map((child) => child.name))
            assert.deepStrictEqual(
              texts,
              adapter.info.protocol === "webkit"
                ? [
                  [{ _tag: "Accessible", value: "Fieldset text" }],
                  [{ _tag: "Accessible", value: "Before Legend Named fieldset text" }]
                ]
                : [[], []]
            )
          }), timeout)

        it.effect(
          "reads object fallback in names and snapshot text only while it renders",
          () =>
            Effect.gen(function*() {
              const { call, send } = yield* open(
                backend,
                `<style>object { display: inline } b { display: contents }</style>
<h1>Loaded <object id="image" type="image/png" onload="this.dataset.loaded = 'true'"
  data="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a56kAAAAASUVORK5CYII=">Image plain <b id="image-bold">image bold</b></object></h1>
<h1>Fallback <object id="fallback" type="image/png" data="data:image/png,invalid">Fallback plain <b>fallback bold</b></object></h1>
<button data-t aria-labelledby="image"></button>
<button data-t aria-labelledby="image-bold"></button>`
              )
              const loaded = yield* call("() => document.querySelector('#image').dataset.loaded === 'true'", [])
              assert(loaded._tag === "Value" && loaded.value.type === "boolean" && loaded.value.value)
              const references = namesOf(yield* send(marked))
              const hiddenHeading = count(
                yield* send({
                  op: "count",
                  steps: [role("heading", text("Loaded Image plain image bold", true), true)]
                })
              )
              const headings = yield* Effect.forEach(
                [
                  "Loaded",
                  "Loaded Image plain",
                  "Loaded Image plain image bold",
                  "Fallback Fallback plain fallback bold"
                ],
                (name) => send({ op: "count", steps: [role("heading", text(name, true))] }).pipe(Effect.map(count))
              )
              const objects = yield* Effect.forEach(["#image", "#fallback"], (selector) =>
                Effect.gen(function*() {
                  const scope = { _tag: "Css", selector } as const
                  const nested = count(yield* send({ op: "count", steps: [scope, role("generic")] }))
                  const snapshot = yield* send({
                    op: "snapshot",
                    steps: [scope],
                    interactivity: false,
                    depth: null
                  })
                  assert(snapshot._tag === "Snapshot")
                  return { nested, text: snapshot.root.children.map((child) => [child.role, child.name]) }
                }))
              assert.deepStrictEqual(
                { headings, objects, references, hiddenHeading },
                {
                  headings: [1, 0, 0, 1],
                  references: ["", "image bold"],
                  hiddenHeading: 1,
                  objects: [
                    { nested: 0, text: [] },
                    {
                      nested: 1,
                      text: [[
                        { _tag: "Aria", role: "text" },
                        { _tag: "Accessible", value: "Fallback plain fallback bold" }
                      ]]
                    }
                  ]
                }
              )
            }),
          timeout
        )

        it.effect("reads an object's own generated text only while it renders", () =>
          Effect.gen(function*() {
            const { adapter, call, page, send } = yield* open(
              backend,
              `<style>
body { margin: 0 }
h1 { position: relative; margin: 0; height: 40px }
object { display: inline }
object::before, object::after {
  position: absolute; top: 0; padding: 8px; perspective-origin: 3px 7px; transform-origin: 4px 6px;
}
object::before { left: 0; background: rgb(0, 255, 0); content: "Before" }
object::after { left: 128px; background: rgb(255, 0, 255); content: "After" }
</style>
<h1 data-t><object id="loaded" type="image/png" onload="this.dataset.loaded = 'true'"
  data="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a56kAAAAASUVORK5CYII="></object></h1>
<h1 data-t><object id="fallback" type="image/png" data="data:image/png,invalid"></object></h1>`
            )
            const loaded = yield* call("() => document.querySelector('#loaded').dataset.loaded === 'true'", [])
            assert(loaded._tag === "Value" && loaded.value.type === "boolean" && loaded.value.value)
            const ratio = yield* call("() => devicePixelRatio", [])
            assert(ratio._tag === "Value" && ratio.value.type === "number")
            const scale = ratio.value.value
            assert(typeof scale === "number")
            const screenshot = yield* adapter.screenshot(page, {
              format: "png",
              quality: Option.none(),
              clip: Option.some({ x: 0, y: 0, width: 132, height: 44 }),
              fullPage: false,
              scale: "device",
              clipScale: 1,
              omitBackground: false
            })
            const paints = (y: number) =>
              [4, 130].map((x, index) =>
                pngRegion(screenshot, { x: Math.floor(x * scale), y: Math.floor(y * scale), width: 1, height: 1 }).some(
                  ([r, g, b]) => index === 0 ? r === 0 && g === 255 && b === 0 : r === 255 && g === 0 && b === 255
                )
              )
            assert.deepStrictEqual([paints(4), paints(43)], [[false, false], [true, true]])
            const names = namesOf(yield* send(marked))
            const texts = yield* Effect.forEach(["#loaded", "#fallback"], (selector) =>
              Effect.gen(function*() {
                const snapshot = yield* send({
                  op: "snapshot",
                  steps: [{ _tag: "Css", selector }],
                  interactivity: false,
                  depth: null
                })
                assert(snapshot._tag === "Snapshot")
                return snapshot.root.children.map((child) => child.name)
              }))
            assert.deepStrictEqual(
              { names, texts },
              { names: ["", "Before After"], texts: [[], [{ _tag: "Accessible", value: "Before After" }]] }
            )
          }), timeout)

        it.effect(
          "keeps object fallback rendered through a slot, a shadow tree, or generated content",
          () =>
            Effect.gen(function*() {
              const { call, send } = yield* open(
                backend,
                `<style>
#slotted, #shadow { --object-size: 300px }
object { display: inline; width: var(--object-size, auto); height: var(--object-size, auto) }
.contents { display: contents }
.generated::before { content: "Generated"; perspective-origin: 3px 7px; transform-origin: 4px 6px }
</style>
<h1 data-t><span id="slotted"><template shadowrootmode="open"><object type="image/png" data="data:image/png,invalid"><slot></slot></object></template>Slotted</span></h1>
<h1 data-t><span id="shadow"><object type="image/png" data="data:image/png,invalid"><span class="contents"><template shadowrootmode="open">Shadow</template></span></object></span></h1>
<h1 data-t><span id="generated"><object type="image/png" data="data:image/png,invalid"><span class="contents generated"></span></object></span></h1>`
              )
              // Inline fallback ignores the fixed dimensions inherited through the hosts and sizes to its text.
              const displayed = yield* call(
                `() => ["slotted", "shadow", "generated"].every((id) => {
                const host = document.getElementById(id)
                const { width } = (host.shadowRoot ?? host).querySelector("object").getBoundingClientRect()
                return width > 20 && width < 300
              })`,
                []
              )
              assert(displayed._tag === "Value" && displayed.value.type === "boolean" && displayed.value.value)
              const names = namesOf(yield* send(marked))
              const texts = yield* Effect.forEach(
                ["#slotted", "#shadow", "#generated"],
                (selector) =>
                  Effect.gen(function*() {
                    const snapshot = yield* send({
                      op: "snapshot",
                      steps: [{ _tag: "Css", selector }],
                      interactivity: false,
                      depth: null
                    })
                    assert(snapshot._tag === "Snapshot")
                    return snapshot.root.children.map((child) => child.name)
                  })
              )
              const expected = ["Slotted", "Shadow", "Generated"]
              assert.deepStrictEqual(
                { names, texts },
                { names: expected, texts: expected.map((value) => [{ _tag: "Accessible", value }]) }
              )
            }),
          timeout
        )

        it.effect("reads the fallback of an object without data only while it renders", () =>
          Effect.gen(function*() {
            const types = ["image/png", "image/svg+xml", "text/html"]
            const { call, send } = yield* open(
              backend,
              types.map((type) => `<h1 data-t><object type="${type}">Plain <b>bold</b></object></h1>`).join("\n")
            )
            // Chromium and WebKit give a typed object an empty image or frame, and Firefox displays its fallback.
            const rendered = yield* call(
              `() => JSON.stringify(Array.from(document.querySelectorAll("b"), (bold) => bold.getClientRects().length > 0))`,
              []
            )
            assert(rendered._tag === "Value" && rendered.value.type === "string")
            const shown: ReadonlyArray<boolean> = JSON.parse(rendered.value.value)
            assert.strictEqual(shown.length, types.length)
            const names = namesOf(yield* send(marked))
            const texts = yield* Effect.forEach(types, (type) =>
              Effect.gen(function*() {
                const snapshot = yield* send({
                  op: "snapshot",
                  steps: [{ _tag: "Css", selector: `object[type="${type}"]` }],
                  interactivity: false,
                  depth: null
                })
                assert(snapshot._tag === "Snapshot")
                return snapshot.root.children.map((child) => child.name)
              }))
            assert.deepStrictEqual(
              { names, texts },
              {
                names: shown.map((each) => each ? "Plain bold" : ""),
                texts: shown.map((each) => each ? [{ _tag: "Accessible", value: "Plain bold" }] : [])
              }
            )
          }), timeout)

        it.effect(
          "reads object fallback once a displayed image or document is replaced by one that fails",
          () =>
            Effect.gen(function*() {
              const { call, send } = yield* open(
                backend,
                `<style>object::after { content: " After" }</style>
<h1 data-t><object id="image" type="image/png" data="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a56kAAAAASUVORK5CYII=">Plain <b>bold</b></object></h1>
<h1 data-t><object id="document" type="text/html" data="data:text/html,<p>Document</p>">Plain <b>bold</b></object></h1>`
              )
              const read = Effect.gen(function*() {
                const shown = yield* call(
                  `() => JSON.stringify(Array.from(document.querySelectorAll("b"), (bold) => bold.getClientRects().length > 0))`,
                  []
                )
                assert(shown._tag === "Value" && shown.value.type === "string")
                const names = namesOf(yield* send(marked))
                const texts = yield* Effect.forEach(["#image", "#document"], (selector) =>
                  Effect.gen(function*() {
                    const snapshot = yield* send({
                      op: "snapshot",
                      steps: [{ _tag: "Css", selector }],
                      interactivity: false,
                      depth: null
                    })
                    assert(snapshot._tag === "Snapshot")
                    return snapshot.root.children.map((child) => child.name)
                  }))
                return { shown: JSON.parse(shown.value.value), names, texts }
              })
              const before = yield* read
              const changed = yield* call(
                `async () => {
                for (const object of document.querySelectorAll("object")) {
                  object.type = "image/png"
                  object.data = "data:image/png,invalid"
                }
                // The browser displays the fallback once the new resource fails
                const displayed = () =>
                  Array.from(document.querySelectorAll("b")).every((bold) => bold.getClientRects().length > 0)
                while (!displayed()) await new Promise((resolve) => setTimeout(resolve, 10))
              }`,
                []
              )
              assert(changed._tag === "Value")
              const fallback = [{ _tag: "Accessible", value: "Plain bold After" }]
              assert.deepStrictEqual(
                { before, after: yield* read },
                {
                  before: { shown: [false, false], names: ["", ""], texts: [[], []] },
                  after: {
                    shown: [true, true],
                    names: ["Plain bold After", "Plain bold After"],
                    texts: [fallback, fallback]
                  }
                }
              )
            }),
          timeout
        )

        it.effect(
          "reads fallback made only of generated text in block objects and inline ones with a fixed size",
          () =>
            Effect.gen(function*() {
              const objects = [
                { id: "block", style: "display: block", content: "" },
                { id: "contents", style: "display: block", content: "<b></b>" },
                { id: "sized", style: "display: inline; width: 300px; height: 200px", content: "" }
              ]
              const resources = {
                loaded:
                  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a56kAAAAASUVORK5CYII=",
                failed: "data:image/png,invalid"
              }
              const { call, send } = yield* open(
                backend,
                `<style>
b { display: contents }
object:empty::before, b::before { content: "Generated" }
</style>` +
                  Object.entries(resources).flatMap(([state, data]) =>
                    objects.map(({ content, id, style }) =>
                      `<h1 data-t><object id="${state}-${id}" type="image/png" style="${style}" data="${data}">${content}</object></h1>`
                    )
                  ).join("\n")
              )
              // The generated text alone gives a failed block object its height, and a failed inline one its width.
              const displayed = yield* call(
                `() => JSON.stringify(Array.from(document.querySelectorAll("object"), (object) => {
                const { height, width } = object.getBoundingClientRect()
                return object.id.endsWith("sized") ? width > 20 && width < 300 : height > 10
              }))`,
                []
              )
              assert(displayed._tag === "Value" && displayed.value.type === "string")
              assert.deepStrictEqual(JSON.parse(displayed.value.value), [false, false, false, true, true, true])
              const names = namesOf(yield* send(marked))
              const texts = yield* Effect.forEach(
                Object.keys(resources).flatMap((state) => objects.map(({ id }) => `#${state}-${id}`)),
                (selector) =>
                  Effect.gen(function*() {
                    const snapshot = yield* send({
                      op: "snapshot",
                      steps: [{ _tag: "Css", selector }],
                      interactivity: false,
                      depth: null
                    })
                    assert(snapshot._tag === "Snapshot")
                    return snapshot.root.children.map((child) => child.name)
                  })
              )
              const generated = [{ _tag: "Accessible", value: "Generated" }]
              assert.deepStrictEqual(
                { names, texts },
                {
                  names: ["", "", "", "Generated", "Generated", "Generated"],
                  texts: [[], [], [], generated, generated, generated]
                }
              )
            }),
          timeout
        )

        it.effect(
          "keeps ambiguous generated object text apart from suppressed fallback children",
          () =>
            Effect.gen(function*() {
              const image =
                "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a56kAAAAASUVORK5CYII="
              const { call, send } = yield* open(
                backend,
                `<style>
#zero { display: inline; width: 0; height: 0 }
#ambiguous, #matching { display: block; width: 100px; height: 40px }
#zero::before { content: "Unpainted"; perspective-origin: 3px 7px }
#ambiguous::after { content: "Generated"; perspective-origin: 3px 7px; transform-origin: 4px 6px }
#matching i { display: contents }
#matching i::before { content: "Matching"; perspective-origin: 3px 7px; transform-origin: 3px 7px }
</style>
<h1 data-t><object id="zero" type="image/png" data="${image}" onload="this.dataset.loaded = 'true'">Plain <b>bold</b></object></h1>
<h1 data-t><object id="ambiguous" type="image/png" data="${image}" onload="this.dataset.loaded = 'true'">Plain <b>bold</b></object></h1>
<h1 data-t><object id="matching" type="image/png" data="${image}" onload="this.dataset.loaded = 'true'">Suppressed <i role="button" aria-label="Suppressed label"></i></object></h1>`
              )
              const loaded = yield* call(
                `() => {
                const zero = document.getElementById("zero")
                return Array.from(document.querySelectorAll("object")).every((object) => object.dataset.loaded === "true") &&
                  zero.clientWidth === 0 && zero.clientHeight === 0 &&
                  Array.from(document.querySelectorAll("b")).every((bold) => bold.getClientRects().length === 0)
              }`,
                []
              )
              assert(loaded._tag === "Value" && loaded.value.type === "boolean" && loaded.value.value)
              const names = namesOf(yield* send(marked))
              const suppressed = count(
                yield* send({ op: "count", steps: [role("button", text("Suppressed label", true))] })
              )
              const texts = yield* Effect.forEach(
                ["#zero", "#ambiguous", "#matching"],
                (selector) =>
                  Effect.gen(function*() {
                    const snapshot = yield* send({
                      op: "snapshot",
                      steps: [{ _tag: "Css", selector }],
                      interactivity: false,
                      depth: null
                    })
                    assert(snapshot._tag === "Snapshot")
                    return snapshot.root.children.map((child) => child.name)
                  })
              )
              assert.deepStrictEqual(
                { names, suppressed, texts },
                {
                  names: ["", "Generated", "Matching"],
                  suppressed: 0,
                  texts: [
                    [],
                    [{ _tag: "Accessible", value: "Generated" }],
                    [{ _tag: "Accessible", value: "Matching" }]
                  ]
                }
              )
            }),
          timeout
        )

        it.effect("leaves hidden descendants out of an object's generated fallback text", () =>
          Effect.gen(function*() {
            const objects = {
              failed: "data:image/png,invalid",
              loaded:
                "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a56kAAAAASUVORK5CYII="
            }
            const { send } = yield* open(
              backend,
              `<style>
object { display: block }
details, summary, i { display: contents }
i::before { content: attr(class) }
#loaded-closed i::before, #loaded-hidden i::before { perspective-origin: 3px 7px; transform-origin: 4px 6px }
</style>` +
                Object.entries(objects).map((
                  [state, data]
                ) => `<h1 data-t><object id="${state}-closed" type="image/png" data="${data}"><details><summary></summary><i class="Closed"></i></details><i class="Shown"></i></object></h1>
<h1 data-t><object id="${state}-hidden" type="image/png" data="${data}"><i class="Hidden" style="visibility: hidden"><i class="Nested" style="visibility: visible"></i></i><i class="Shown"></i></object></h1>`)
                  .join("\n")
            )
            const textOf = (node: Engine.SnapNode): string =>
              node.children.length === 0 && node.name._tag === "Accessible"
                ? node.name.value
                : node.children.map(textOf).join("")
            const names = namesOf(yield* send(marked))
            const texts = yield* Effect.forEach(
              ["#failed-closed", "#failed-hidden", "#loaded-closed", "#loaded-hidden"],
              (selector) =>
                Effect.gen(function*() {
                  const snapshot = yield* send({
                    op: "snapshot",
                    steps: [{ _tag: "Css", selector }],
                    interactivity: false,
                    depth: null
                  })
                  assert(snapshot._tag === "Snapshot")
                  return textOf(snapshot.root)
                })
            )
            // As elsewhere, a hidden element gives a name nothing, and a snapshot its visible descendants' text.
            assert.deepStrictEqual(
              { names, texts },
              { names: ["Shown", "Shown", "Shown", "Shown"], texts: ["Shown", "NestedShown", "Shown", "NestedShown"] }
            )
          }), timeout)

        it.effect(
          "reads only generated text when object layout cannot establish that fallback renders",
          () =>
            Effect.gen(function*() {
              const image =
                "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a56kAAAAASUVORK5CYII="
              const { adapter, call, page, send } = yield* open(
                backend,
                `<style>
body { margin: 0 }
h1 { position: relative; margin: 0; height: 40px }
object { display: block; width: 132px; height: 40px; pointer-events: none }
i { display: contents }
i::before {
  content: "Icon"; display: block; position: absolute; inset: 0;
  width: 80px; height: 32px; padding: 8px; background: rgb(0, 255, 0);
}
#loaded i::before { perspective-origin: 48px 24px; transform-origin: 48px 24px }
</style>
<h1><object id="loaded" type="image/png" data="${image}" onload="this.dataset.loaded = 'true'"><i role="button" aria-label="Label" aria-owns="loaded-owned"></i></object></h1>
<h1><object id="fallback" type="image/png" data="data:image/png,invalid"><i role="button" aria-label="Label" aria-owns="fallback-owned"></i></object></h1>
<p><a id="loaded-owned" href="#">Loaded owned</a> <a id="fallback-owned" href="#">Fallback owned</a></p>`
              )
              const matchingLayout = yield* call(
                `() => document.querySelector("#loaded").dataset.loaded === "true" &&
                Array.from(document.querySelectorAll("object > i")).every((child) => {
                  const pseudo = getComputedStyle(child, "::before")
                  return child.getClientRects().length === 0 && pseudo.perspectiveOrigin === "48px 24px" &&
                    pseudo.transformOrigin === "48px 24px"
                })`,
                []
              )
              assert(
                matchingLayout._tag === "Value" && matchingLayout.value.type === "boolean" && matchingLayout.value.value
              )
              const ratio = yield* call("() => devicePixelRatio", [])
              assert(ratio._tag === "Value" && ratio.value.type === "number")
              const scale = ratio.value.value
              assert(typeof scale === "number")
              const screenshot = yield* adapter.screenshot(page, {
                format: "png",
                quality: Option.none(),
                clip: Option.some({ x: 0, y: 0, width: 132, height: 80 }),
                fullPage: false,
                scale: "device",
                clipScale: 1,
                omitBackground: false
              })
              const paints = (y: number) =>
                pngRegion(screenshot, { x: Math.floor(4 * scale), y: Math.floor(y * scale), width: 1, height: 1 }).some(
                  ([r, g, b]) => r === 0 && g === 255 && b === 0
                )
              assert.deepStrictEqual([paints(4), paints(44)], [false, true])

              assert.strictEqual(count(yield* send({ op: "count", steps: [role("heading", text("Icon", true))] })), 2)
              assert.strictEqual(count(yield* send({ op: "count", steps: [role("button")] })), 0)
              const nodes = yield* Effect.forEach(["#loaded", "#fallback"], (selector) =>
                Effect.gen(function*() {
                  const snapshot = yield* send({
                    op: "snapshot",
                    steps: [{ _tag: "Css", selector }],
                    interactivity: false,
                    depth: null
                  })
                  assert(snapshot._tag === "Snapshot")
                  return snapshot.root.children.map(({ children, name, role }) => ({ children, name, role }))
                }))
              const generated = {
                role: { _tag: "Aria", role: "text" },
                name: { _tag: "Accessible", value: "Icon" },
                children: []
              } satisfies Pick<Engine.SnapNode, "children" | "name" | "role">
              assert.deepStrictEqual(nodes, [[generated], [generated]])
            }),
          timeout
        )

        it.effect(
          "skips inline replaced contents while preserving rendered object fallback",
          () =>
            Effect.gen(function*() {
              const { adapter, send } = yield* open(
                backend,
                `<style>canvas, object { display: inline; content-visibility: hidden }</style>
<div data-t role="heading" aria-level="1"><canvas>Canvas fallback</canvas></div>
<div data-t role="heading" aria-level="1"><object>Object fallback</object></div>
<div data-t role="heading" aria-level="1"><object data="about:blank">Object with a document</object></div>`
              )
              assert.deepStrictEqual(
                namesOf(yield* send(marked)),
                ["", adapter.info.protocol === "webkit" ? "" : "Object fallback", ""]
              )
            }),
          timeout
        )

        it.effect(
          "skips the inline rendered legend's content while retaining an ordinary legend",
          () =>
            Effect.gen(function*() {
              const { adapter, send } = yield* open(
                backend,
                `<style>legend { display: inline; content-visibility: hidden }</style>
<fieldset data-t><legend title="Rendered legend title">Rendered legend text</legend></fieldset>
<fieldset><legend>First legend</legend><legend data-t role="heading" aria-level="1">Second legend</legend></fieldset>`
              )
              // Chromium and stock WebKit compute both legends' display to block. Firefox leaves them inline.
              assert.deepStrictEqual(
                namesOf(yield* send(marked)),
                ["Rendered legend title", adapter.info.protocol === "bidi" ? "Second legend" : ""]
              )
            }),
          timeout
        )

        it.effect("keeps a hidden select's explicitly visible option out of snapshots", () =>
          Effect.gen(function*() {
            const { send } = yield* open(
              backend,
              `<select style="visibility:hidden"><option style="visibility:visible">Hidden select</option></select>`
            )
            assert.strictEqual(count(yield* send({ op: "count", steps: [role("option")] })), 0)
            const snapshot = yield* send({
              op: "snapshot",
              steps: [{ _tag: "Css", selector: "body" }],
              interactivity: false,
              depth: null
            })
            assert(snapshot._tag === "Snapshot")
            assert.deepStrictEqual(snapshot.root.children, [])
          }), timeout)

        it.effect(
          "excludes options while the select or an ancestor skips rendering its content",
          () =>
            Effect.gen(function*() {
              const { send, call } = yield* open(
                backend,
                `<select id="s" style="content-visibility:hidden"><option>Skipped</option></select>
<select id="g"><optgroup style="content-visibility:hidden"><option>Grouped</option></optgroup></select>`
              )
              const snapshot = (selector: string) =>
                send({ op: "snapshot", steps: [{ _tag: "Css", selector }], interactivity: false, depth: null })
              assert.strictEqual(count(yield* send({ op: "count", steps: [role("option")] })), 0)
              assert.strictEqual(count(yield* send({ op: "count", steps: [role("option", null, true)] })), 2)
              const hiddenS = yield* snapshot("#s")
              assert(hiddenS._tag === "Snapshot")
              assert.deepStrictEqual(hiddenS.root.children, [])
              const hiddenG = yield* snapshot("#g")
              assert(hiddenG._tag === "Snapshot")
              assert.deepStrictEqual(
                hiddenG.root.children.map((child) => [child.role, child.children]),
                [[{ _tag: "Aria", role: "group" }, []]]
              )
              const revealed = yield* call(
                `() => {
  document.getElementById("s").style.contentVisibility = "visible"
  document.querySelector("#g optgroup").style.contentVisibility = "visible"
}`,
                []
              )
              assert(revealed._tag === "Value", revealed._tag === "Exception" ? revealed.text : "")
              assert.strictEqual(count(yield* send({ op: "count", steps: [role("option")] })), 2)
              const shownS = yield* snapshot("#s")
              assert(shownS._tag === "Snapshot")
              assert.deepStrictEqual(
                shownS.root.children.map((child) => [child.role, child.name]),
                [[{ _tag: "Aria", role: "option" }, { _tag: "Accessible", value: "Skipped" }]]
              )
              const shownG = yield* snapshot("#g")
              assert(shownG._tag === "Snapshot")
              assert.deepStrictEqual(
                shownG.root.children.map((child) => [
                  child.role,
                  child.children.map((grandchild) => [grandchild.role, grandchild.name])
                ]),
                [[
                  { _tag: "Aria", role: "group" },
                  [[{ _tag: "Aria", role: "option" }, { _tag: "Accessible", value: "Grouped" }]]
                ]]
              )
            }),
          timeout
        )

        it.effect("matches role tokens ASCII case-insensitively", () =>
          Effect.gen(function*() {
            const { send } = yield* open(
              backend,
              `<div role="Button">Mixed</div><div role="LINK x">Upper</div><div data-t role="Generic" aria-label="No name">Text</div>`
            )
            assert.strictEqual(count(yield* send({ op: "count", steps: [role("button", text("Mixed", true))] })), 1)
            assert.strictEqual(count(yield* send({ op: "count", steps: [role("link", text("Upper", true))] })), 1)
            assert.deepStrictEqual(namesOf(yield* send(marked)), [""])
          }), timeout)

        it.effect("names and describes from references set as elements", () =>
          Effect.gen(function*() {
            const { send, call } = yield* open(
              backend,
              `<span id="label">Remove item</span><span id="note">Cannot be undone</span><button id="go">−</button>
<input id="field" aria-invalid="true"><span id="problem">Too short</span>`
            )
            const set = yield* call(
              `() => {
  const button = document.getElementById("go")
  button.ariaLabelledByElements = [document.getElementById("label")]
  button.ariaDescribedByElements = [document.getElementById("note")]
  document.getElementById("field").ariaErrorMessageElements = [document.getElementById("problem")]
  // The browser reflects the references, so the attributes name no ids
  return "ariaLabelledByElements" in Element.prototype && "ariaDescribedByElements" in Element.prototype &&
    "ariaErrorMessageElements" in Element.prototype && button.getAttribute("aria-labelledby") === "" &&
    button.getAttribute("aria-describedby") === "" &&
    document.getElementById("field").getAttribute("aria-errormessage") === ""
}`,
              []
            )
            assert(set._tag === "Value", set._tag === "Exception" ? set.text : "")
            assert.deepStrictEqual(set.value, { type: "boolean", value: true })
            assert.strictEqual(
              count(yield* send({ op: "count", steps: [role("button", text("Remove item", true))] })),
              1
            )
            assert.strictEqual(
              count(
                yield* send({
                  op: "count",
                  steps: [{ ...role("button"), description: text("Cannot be undone", true) }]
                })
              ),
              1
            )
            const error = yield* send({
              op: "expect",
              steps: [{ _tag: "Css", selector: "#field" }],
              cap: 0,
              expectation: {
                _tag: "AccessibleErrorMessage",
                expected: { _tag: "String", value: "Too short", exact: true },
                ignoreCase: false,
                not: false
              }
            })
            assert(error._tag === "Expected")
            assert.deepStrictEqual([error.passed, error.observed], [true, "Too short"])
          }), timeout)

        it.effect(
          "names from a reference skip its hidden descendants unless the reference itself is hidden",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<span id="shown">visible<span style="display:none"> none</span><span style="visibility:hidden"> hidden</span><span aria-hidden="true"> aria</span></span>
<button data-t aria-labelledby="shown">x</button>
<span id="gone" style="display:none">all <span>of it</span></span>
<button data-t aria-labelledby="gone">y</button>
<label for="field" aria-hidden="true">Hidden label</label><input data-t id="field">`
              )
              assert.deepStrictEqual(namesOf(yield* send(marked)), ["visible", "all of it", "Hidden label"])
            }),
          timeout
        )

        it.effect(
          "names read a referenced element again only where its text isn't in the name yet",
          () =>
            Effect.gen(function*() {
              const icon = (ids: string) => `<svg role=img aria-labelledby="${ids}"><path d="M0 0h5v5z"/></svg>`
              const rows: ReadonlyArray<readonly [name: string, html: string]> = [
                // A hidden label before, and after, the icon that points at it, and an svg with no role
                ["Close", `<button data-t><span id=a hidden>Close</span>${icon("a")}</button>`],
                ["Close", `<button data-t><span id=b hidden>Close</span><svg aria-labelledby=b></svg></button>`],
                ["Close", `<button data-t>${icon("c")}<span id=c hidden>Close</span></button>`],
                ["ref", `<button data-t><i id=d hidden>ref</i><span aria-labelledby=d>x</span></button>`],
                // Shown text the name already has isn't repeated
                ["wordx", `<button data-t><b id=e>word</b><span aria-labelledby=e>x</span></button>`],
                ["Title #", `<h2 data-t id=f>Title <a href=# aria-labelledby=f>#</a></h2>`],
                [
                  "cell",
                  `<div role=listbox><div data-t role=option><b id=g>cell</b><input type=checkbox aria-labelledby=g></div></div>`
                ],
                [
                  "Sel cell Del",
                  `<div role=listbox><div data-t role=option><span id=h1 aria-label=Sel aria-labelledby="h1 h2">x</span>\
<b id=h2>cell</b><span id=h3 aria-label=Del aria-labelledby="h3 h2">x</span></div></div>`
                ],
                [
                  "Permalink Title",
                  `<h2 id=i1>Title <a data-t id=i2 href=# aria-label=Permalink aria-labelledby="i2 i1">#</a></h2>`
                ],
                // The named element's own references are each read afresh
                ["xy y", `<span id=j1>x<b id=j2>y</b></span><button data-t aria-labelledby="j1 j2"></button>`],
                ["x x", `<span id=k>x</span><button data-t aria-labelledby="k k"></button>`],
                // A hidden label is read each time, and a native label is a label like content
                ["Close Close", `<button data-t><span id=l hidden>Close</span>${icon("l")}${icon("l")}</button>`],
                [
                  "word",
                  `<label for=m1><b id=m2 hidden>word</b><span aria-labelledby=m2>x</span></label><input data-t id=m1>`
                ],
                // What was read but gave nothing isn't in the name yet
                ["Close", `<button data-t><span id=w role=comment>Close</span>${icon("w")}</button>`],
                // A filled field's text is shown, so it isn't repeated
                ["v x", `<div data-t role=button><input id=y value=v><span aria-labelledby=y>x</span></div>`],
                [
                  "v x",
                  `<div data-t role=button><input id=A value=v aria-labelledby=B><span aria-labelledby=A>x</span></div><i id=B>z</i>`
                ],
                // An empty field's placeholder is in the name already, unless the field is hidden
                ["p x", `<div data-t role=button><input id=C placeholder=p><span aria-labelledby=C>x</span></div>`],
                [
                  "p",
                  `<div data-t role=button><input id=D placeholder=p hidden><span aria-labelledby=D>x</span></div>`
                ],
                [
                  "Close",
                  `<div data-t role=button><div role=dialog id=n>Close</div><span aria-labelledby=n>x</span></div>`
                ],
                [
                  "deep c",
                  `<button data-t><i id=o1 hidden>deep</i><i id=o2 aria-labelledby=o1>c</i><span aria-labelledby=o2>x</span></button>`
                ],
                [
                  "z y",
                  `<button data-t><b id=p1 aria-labelledby=p2>y</b><u aria-labelledby=p1>x</u></button><i id=p2>z</i>`
                ],
                ["x z", `<button data-t aria-owns=q1>x <span id=q1 aria-labelledby=q2>y</span></button><i id=q2>z</i>`],
                // Elements that own each other end
                [
                  "onetwo twoone",
                  `<button data-t aria-labelledby="r1 r2"></button><span id=r1 aria-owns=r2>one</span><span id=r2 aria-owns=r1>two</span>`
                ],
                // One name's repeated reads stop at 10,000, which counts the elements met again, those passed over as hidden
                // among them, and the text repeated
                [
                  Array.from({ length: 1667 }, () => "Close").join(" "),
                  // Too long for the fixture's URL, so the page adds the icons
                  `<button data-t id=t><i id=s hidden>Close</i></button>
<script>t.insertAdjacentHTML("beforeend", '${icon("s")}'.repeat(2000))</script>`
                ],
                [
                  Array.from({ length: 101 }, () => "a").join(" "),
                  `<span id=u>a${"<b hidden></b>".repeat(99)}</span><button data-t aria-labelledby="${
                    "u ".repeat(200)
                  }"></button>`
                ],
                [
                  Array.from({ length: 101 }, () => "a".repeat(100)).join(" "),
                  `<span id=v>${"a<!---->".repeat(100)}</span><button data-t aria-labelledby="${
                    "v ".repeat(200)
                  }"></button>`
                ],
                // A native label inside a referenced combobox is still read only once
                [
                  "Unit",
                  `<label for=unit>Unit</label><div id=combo role=combobox tabindex=0><input id=unit></div>
<button data-t aria-labelledby="combo combo"></button>`
                ],
                // What a combobox's content reads again counts too
                [
                  "Week Week",
                  `<div id=cw role=combobox tabindex=0>Week</div><button data-t aria-labelledby="cw cw"></button>`
                ],
                [
                  Array.from({ length: 101 }, () => "d").join(" "),
                  `<div id=cl role=combobox tabindex=0>d</div><button data-t aria-labelledby="${
                    "cl ".repeat(200)
                  }"></button>
<script>cl.insertAdjacentHTML("beforeend", "<b></b>".repeat(99))</script>`
                ],
                // Elements that own the same one count its text each time after the first, and so do copies a `<use>` draws
                [
                  Array.from({ length: 11 }, () => "b".repeat(1000)).join(" "),
                  `${Array.from({ length: 20 }, (_, i) => `<span id=w${i} aria-owns=ww></span>`).join("")}<span id=ww>${
                    "b".repeat(1000)
                  }</span><button data-t aria-labelledby="${
                    Array.from({ length: 20 }, (_, i) => `w${i}`).join(" ")
                  }"></button>`
                ],
                [
                  Array.from({ length: 11 }, () => "c".repeat(1000)).join(" "),
                  `<svg width=0 height=0><symbol id=sy><text>${"c".repeat(1000)}</text></symbol></svg>
<svg id=us><use href="#sy"/></svg><button data-t aria-labelledby="${"us ".repeat(20)}"></button>`
                ]
              ]
              const { send } = yield* open(
                backend,
                rows.map(([, html]) => html).join("\n")
              )
              assert.deepStrictEqual(
                namesOf(yield* send(marked)),
                rows.map(([name]) => name)
              )
              // With hidden elements included, the content has the label already
              assert.strictEqual(
                count(
                  yield* send({
                    op: "count",
                    steps: [role("button", text("Close Close", true), true)]
                  })
                ),
                0
              )
            }),
          timeout
        )

        it.effect(
          "references to new wrappers count the text they read again toward the limit",
          () =>
            Effect.gen(function*() {
              const word = "a".repeat(10_000)
              const { send } = yield* open(
                backend,
                `<span id=outer><span id=middle><span id=inner>${word}</span></span></span>
<button data-t aria-labelledby="inner middle outer tail"></button><span id=tail>end</span>`
              )
              // Reading inner through middle uses up the limit. The first read of tail still counts.
              const [name] = namesOf(yield* send(marked))
              assert.deepStrictEqual(
                name?.split(" ").map((part) => part === word ? "word" : part),
                ["word", "word", "end"]
              )
            }),
          timeout
        )

        it.effect(
          "a summary's description leaves out its own label through an ownership cycle",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<details><summary role=button id=s aria-label=one>hi<span aria-owns=s></span></summary></details>`
              )
              assert.strictEqual(
                count(
                  yield* send({
                    op: "count",
                    steps: [{ ...role("button", text("one", true)), description: text("hi", true) }]
                  })
                ),
                1
              )
            }),
          timeout
        )

        it.effect("descriptions read a label once, though its control is referenced too", () =>
          Effect.gen(function*() {
            const { send } = yield* open(
              backend,
              `<label id=l for=p>Load</label><button id=p>x</button><button aria-describedby="l p">one</button>
<span id=q>x</span><button aria-describedby="q q">two</button>
<label for=unit>Unit</label><div id=combo role=combobox tabindex=0><input id=unit></div>
<button aria-describedby="combo combo">three</button>
<input id=day type=date value="2026-03-04" aria-label="Due"><button aria-describedby="day">four</button>
<input id=start type=date value="2026-01-02"><button aria-describedby="start">five</button>
<input id=empty type=date title="Tip"><button aria-describedby="empty">six</button>`
            )
            for (
              const [name, description] of [
                ["one", "Load x"],
                ["two", "x x"],
                ["three", "Unit"],
                ["four", "Due"],
                ["five", "2026-01-02"],
                ["six", ""]
              ] as const
            ) {
              assert.strictEqual(
                count(
                  yield* send({
                    op: "count",
                    steps: [{ ...role("button", text(name, true)), description: text(description, true) }]
                  })
                ),
                1,
                name
              )
            }
          }), timeout)

        it.effect(
          "names keep the space of whitespace-only content and trim only the whole name",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(backend, `<button data-t>button<span> </span>label</button>`)
              assert.deepStrictEqual(namesOf(yield* send(marked)), ["button label"])
            }),
          timeout
        )

        it.effect("names separate every child that isn't display inline, and br", () =>
          Effect.gen(function*() {
            const { send } = yield* open(
              backend,
              `<button data-t><span style="display:inline-block">one</span><span style="display:inline-block">two</span><span style="display:inline-block">three</span></button>
<button data-t>one<br>two</button>`
            )
            assert.deepStrictEqual(namesOf(yield* send(marked)), ["one two three", "one two"])
          }), timeout)

        it.effect(
          "names drop soft hyphens and zero-width spaces and keep non-breaking spaces",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<button data-t>1&shy;2&#8203;3</button><button data-t>a&nbsp;b</button>`
              )
              assert.deepStrictEqual(namesOf(yield* send(marked)), ["123", "a\u00a0b"])
              // A name still matches as text does, a non-breaking space as a space
              assert.strictEqual(count(yield* send({ op: "count", steps: [role("button", text("a b", true))] })), 1)
            }),
          timeout
        )

        it.effect(
          "leaves a ruby annotation and its parentheses out of names from content",
          () =>
            Effect.gen(function*() {
              const ruby = "<ruby>kanji<rt>kana</rt></ruby>"
              // Text around a ruby, to show which spaces reach the name
              const between = (content: string) => `one<ruby>${content}</ruby>two`
              const annotated = (attribute: string) => between(`kanji<rt ${attribute}>kana</rt>`)
              const buttons: ReadonlyArray<readonly [content: string, name: string]> = [
                [ruby, "kanji"],
                ["<ruby>kanji<rp>(</rp><rt>kana</rt><rp>)</rp></ruby>", "kanji"],
                [
                  `<ruby>kanji<rp style="display:inline">(</rp><rt>kana</rt><rp style="display:inline">)</rp></ruby>`,
                  "kanji"
                ],
                ["<ruby><rb>kan</rb><rb>ji</rb><rt>a</rt><rt>b</rt></ruby>", "kanji"],
                [
                  `one<rp id="abc" style="display:inline"><span style="display:inline-block">(</span></rp>two`,
                  "one ( two"
                ],
                ["one<span><rt>read</rt></span>two", "onetwo"],
                [`<span style="text-transform:capitalize">one<span><rt>read</rt></span>two</span>`, "Onetwo"],
                [between(`kanji<rt><span role="button">kana</span></rt>`), "onekanjitwo"],
                [`one<ruby title="tip"><rt>kana</rt></ruby>two`, "one tip two"],
                [annotated(`tabindex="0"`), "onekanjitwo"],
                [annotated(`role="none"`), "onekanjikanatwo"],
                [annotated(`role="button"`), "onekanji kanatwo"],
                [annotated(`aria-label="tag"`), "onekanji tagtwo"],
                [annotated(`title="tip"`), "onekanji tiptwo"],
                [between(`kanji<b style="display:inline-block">kana</b>`), "onekanji kanatwo"],
                [between(`<b style="display:block">kana</b>kanji`), "onekana kanjitwo"]
              ]
              const elsewhere: ReadonlyArray<readonly [html: string, name: string]> = [
                [`<label for="field">${ruby} x</label><input data-t id="field">`, "kanji x"],
                [`<fieldset data-t><legend>${ruby} x</legend></fieldset>`, "kanji x"],
                [`<table data-t><caption>${ruby} x</caption><tr><td>1</td></tr></table>`, "kanji x"],
                // Through a reference, an annotation counts
                [`<span id="shown">${ruby} x</span><button data-t aria-labelledby="shown"></button>`, "kanjikana x"],
                [
                  `<span id="unshown" hidden>${ruby} x</span><button data-t aria-labelledby="unshown"></button>`,
                  "kanji kana x"
                ],
                [
                  `<ruby>kanji<rt id="reading">kana</rt></ruby><button data-t aria-labelledby="reading"></button>`,
                  "kana"
                ],
                ["<ruby>kanji<rt data-t>kana</rt></ruby>", "kana"]
              ]
              const rows = [
                ...buttons.map(([content, name]) => [`<button data-t>${content}</button>`, name] as const),
                ...elsewhere
              ]
              const { send } = yield* open(
                backend,
                rows.map(([html]) => `<div>${html}</div>`).join("\n")
              )
              const names = namesOf(yield* send(marked))
              assert.deepStrictEqual(
                rows.map(([html], index) => [html, names[index]]),
                rows.map(([html, name]) => [html, name])
              )
            }),
          timeout
        )

        it.effect("names from content skip descendants whose role doesn't allow it", () =>
          Effect.gen(function*() {
            const { send } = yield* open(
              backend,
              `<div role="tree"><div data-t role="treeitem"><span>Top-level</span><div role="group"><div role="treeitem">Nested 1</div><div role="treeitem">Nested 2</div></div></div></div>
<h2 data-t>Heading <i role="alert">alert</i></h2>
<input data-t type="checkbox" id="flash"><label for="flash">Flash <span role="menu"><span role="menuitem" aria-selected="true">1</span><span role="menuitem">2</span></span> times</label>`
            )
            assert.deepStrictEqual(namesOf(yield* send(marked)), ["Top-level", "Heading", "Flash times"])
          }), timeout)

        it.effect(
          "a native label, legend, and caption skip descendants whose role gives no name",
          () =>
            Effect.gen(function*() {
              const label = (content: string) => `<label>${content} <input data-t></label>`
              const rows: ReadonlyArray<readonly [html: string, name: string]> = [
                [label(`<i role="img" title="Home">home</i> Address`), "Home Address"],
                ...["img", "group", "alert", "separator"].map((role) =>
                  [label(`<span role="${role}">word</span> rest`), "rest"] as const
                ),
                [label(`<svg role="img"><text y="10">word</text></svg> rest`), "rest"],
                [label(`<svg role="img"><use href="#mail"/></svg> rest`), "rest"],
                [label(`<span role="group"><a href="x">word</a></span> rest`), "rest"],
                [label(`<math><mi>x</mi></math> rest`), "rest"],
                [label(`<span role="math">x</span> rest`), "x rest"],
                [label(`<math role="graphics-object"><mi>x</mi></math> rest`), "rest"],
                [`<button data-t><span role="graphics-object group">word</span> rest</button>`, "word rest"],
                [label(`<ul><li>word</li></ul> rest`), "word rest"],
                [label(`<svg><text y="10">word</text></svg> rest`), "word rest"],
                [`<fieldset data-t><legend><span role="img">word</span> rest</legend></fieldset>`, "rest"],
                [
                  `<table data-t><caption><span role="img">word</span> rest</caption><tr><td>1</td></tr></table>`,
                  "rest"
                ],
                [`<figure data-t><figcaption><span role="img">word</span> rest</figcaption></figure>`, "rest"],
                [`<label role="group" for="grouped">word</label><input data-t id="grouped">`, ""],
                // The first recognized role can contribute text even when a fallback or implicit role would not
                [label(`<span role="doc-subtitle group">USD</span> Price`), "USD Price"],
                [
                  `<label for="price"><output role="graphics-object">USD</output> Price</label><input data-t id="price">`,
                  "USD Price"
                ],
                [label(`<span role="graphics-object group">USD</span> Price`), "USD Price"],
                [label(`<svg><g role="graphics-object img"><text y="10">USD</text></g></svg> Price`), "USD Price"],
                // A symbol where it is defined contributes text even with an image role
                [
                  label(`<svg><symbol id="currency" role="img"><text y="10">USD</text></symbol></svg> Price`) +
                  `<svg><use href="#currency"/></svg>`,
                  "USD Price"
                ],
                [
                  label(
                    `<svg><symbol id="unit" role="graphics-symbol img"><text y="10">USD</text></symbol></svg> Price`
                  ) +
                  `<svg><use href="#unit"/></svg>`,
                  "USD Price"
                ],
                // Content that counts though its role gives no name
                [label(`<address>word</address> rest`), "word rest"],
                [`<table><tr><td data-t><address>word</address> rest</td></tr></table>`, "word rest"],
                [label(`<details open><summary>sum</summary>word</details> rest`), "sum word rest"],
                [`<h2 data-t><details open><summary>sum</summary>word</details> rest</h2>`, "sum word rest"],
                [`<button data-t><svg><g role="group"><text y="10">word</text></g></svg> rest</button>`, "word rest"],
                // Through a reference, every descendant counts
                [
                  `<span id="shown"><span role="img">word</span> rest</span><button data-t aria-labelledby="shown"></button>`,
                  "word rest"
                ]
              ]
              const symbol = `<svg width="0" height="0"><symbol id="mail"><title>Mail</title><path/></symbol></svg>`
              const { send } = yield* open(
                backend,
                symbol + rows.map(([html]) => `<div>${html}</div>`).join("\n")
              )
              const names = namesOf(yield* send(marked))
              assert.deepStrictEqual(
                rows.map(([html], index) => [html, names[index]]),
                rows.map(([html, name]) => [html, name])
              )
            }),
          timeout
        )

        it.effect("an embedded combobox or listbox contributes its selected option", () =>
          Effect.gen(function*() {
            const { send } = yield* open(
              backend,
              `<label for="size">Size <div role="combobox"><div role="listbox"><div role="option">Small</div><div role="option" aria-selected="true">Medium</div></div></div></label><input data-t id="size">
<label for="colour">Colour <div role="listbox"><div role="option">Red</div><div role="option" aria-selected="true">Blue</div></div></label><input data-t id="colour">`
            )
            assert.deepStrictEqual(namesOf(yield* send(marked)), ["Size Medium", "Colour Blue"])
          }), timeout)

        it.effect(
          "a control inside another element's name adds its value, and else its label",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<h2 data-t>Every <button role="combobox">Week</button> days</h2>
<h2 data-t>Every <button role="combobox" aria-label="Unit">Week</button> days</h2>
<h2 data-t>Every <button role="combobox" disabled>Week</button> days</h2>
<h2 data-t>Every <div role="combobox" tabindex="0">Week</div> days</h2>
<h2 data-t>Every <button role="combobox" aria-label="Unit"></button> days</h2>
<label for="labelled">Every <button role="combobox">Week</button> days</label> <input data-t id="labelled">
<button data-t aria-labelledby="hidden"></button>
<div id="hidden" hidden>Every <button role="combobox"><span>unseen</span>Week<div role="listbox"><div role="option">a</div></div></button> days</div>
<h2 data-t>Every <div role="combobox" aria-label="Unit">Week</div> days</h2>
<h2 data-t>Every <div role="listbox" aria-label="Unit"><div role="option">a</div></div> days</h2>
<h2 data-t>Every <div role="menu" aria-label="Unit"><div role="menuitem">a</div></div> days</h2>
<h2 data-t>Every <div role="menu" title="Unit"><div role="menuitem">a</div></div> days</h2>
<h2 data-t>Every <progress aria-label="Unit"></progress> days</h2>
<h2 data-t>Every <div role="slider" title="Unit"></div> days</h2>
<h2 data-t>Every <div role="listbox" aria-label="Unit"><div role="option" aria-selected="true"></div></div> days</h2>
<h2 data-t>Every <select class="unchosen" aria-label="Unit"><option>a</option></select> days</h2>
<h2 data-t>Every <select multiple aria-label="Unit"><option>a</option></select> days</h2>
<h2 data-t>Every <select size="3" aria-label="Unit"><option>a</option></select> days</h2>
<h2 data-t>Every <select aria-labelledby="other"><option>a</option><option selected>b</option></select> days</h2>
<span id="other">ref</span>
<h2 data-t>Every <input type="date" role="combobox" disabled value="2026-01-02" aria-label="Unit"> days</h2>
<label for="symbol">Every <svg width="9" height="9"><symbol><g role="menu" title="Unit"><text>a</text></g></symbol></svg> days</label> <input data-t id="symbol">
<h2 data-t>Every <input type="date" value="2026-01-02" aria-label="Unit"> days</h2>
<h2 data-t>Every <input type="date" value="2026-01-02" title="Tip"> days</h2>
<label for="owned">Own</label><h2 data-t>Every <input type="date" value="2026-01-02" id="owned"> days</h2>
<h2 data-t>Every <input type="date" value="2026-01-02"> days</h2>
<h2 data-t>Every <input type="date" aria-label="Unit"> days</h2>
<h2 data-t>Every <input type="time" value="12:30" aria-label="Unit"> days</h2>
<label for="dated">Every <input type="date" value="2026-01-02"> days</label> <input data-t id="dated">
<button data-t aria-labelledby="bare"></button><input type="date" value="2026-01-02" id="bare">
<button data-t aria-labelledby="tipped"></button><input type="date" value="2026-01-02" title="Tip" id="tipped">
<button data-t aria-labelledby="named"></button><input type="date" value="2026-01-02" aria-label="Unit" id="named">
<button data-t aria-labelledby="emptyDate"></button><input type="date" title="Tip" id="emptyDate">
<script>document.querySelector(".unchosen").selectedIndex = -1</script>`
              )
              assert.deepStrictEqual(namesOf(yield* send(marked)), [
                "Every Week days",
                "Every Week days",
                "Every Week days",
                "Every Week days",
                "Every days",
                "Every Week days",
                "Every Week days",
                "Every Unit days",
                "Every Unit days",
                "Every Unit days",
                "Every Unit days",
                "Every Unit days",
                "Every Unit days",
                "Every days",
                "Every days",
                "Every Unit days",
                "Every Unit days",
                "Every b days",
                "Every 2026-01-02 days",
                "Every Unit days",
                "Every Unit days",
                "Every Tip days",
                "Every Own days",
                "Every days",
                "Every Unit days",
                "Every Unit days",
                "Every days",
                "2026-01-02",
                "2026-01-02",
                "Unit",
                ""
              ])
            }),
          timeout
        )

        it.effect(
          "an empty text field inside another element's name is named as any element is",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<label><input data-t type="checkbox"> Repeat every <input placeholder="5"> days</label>
<label><input data-t type="checkbox"> Repeat every <input title="count"> days</label>
<label><input data-t type="checkbox"> Repeat every <input aria-label="count"> days</label>
<h2 data-t>Every <input placeholder="5"> days</h2>
<h2 data-t>Add <textarea placeholder="a note"></textarea> here</h2>
<h2 data-t>Wait <input type="number" aria-valuenow="3" placeholder="9"> days</h2>
<h2 data-t>Pick <input role="combobox" placeholder="any" aria-owns="colours"> colour</h2>
<div role="listbox" id="colours"><div role="option" aria-selected="true">Red</div></div>
<h2 data-t>Your <input type="password" role="textbox" value="hunter2" aria-label="secret"> key</h2>
<span id="kind">Kind</span> <textarea id="cleared">draft</textarea>
<button data-t aria-labelledby="kind cleared"></button>
<label><input data-t type="checkbox"> Repeat every <input value="3" placeholder="5"> days</label>
<span id="units">count</span>
<h2 data-t>Every <input aria-labelledby="units" placeholder="5"> days</h2>
<h2 data-t>Every <input data-t aria-labelledby="units" value="3" placeholder="5"> days</h2>
<input data-t aria-label="count" placeholder="5">
<script>document.getElementById("cleared").value = ""</script>`
              )
              assert.deepStrictEqual(namesOf(yield* send(marked)), [
                "Repeat every 5 days",
                "Repeat every count days",
                "Repeat every count days",
                "Every 5 days",
                "Add a note here",
                "Wait 9 days",
                "Pick any colour",
                "Your secret key",
                "Kind",
                "Repeat every 3 days",
                "Every count days",
                "Every 3 days",
                "count",
                "count"
              ])
            }),
          timeout
        )

        it.effect("names with hidden elements included keep the hidden descendants", () =>
          Effect.gen(function*() {
            // Hidden by its style, and inert: both count with hidden elements included
            const { send } = yield* open(
              backend,
              `<button><span style="display:none">Save</span></button><button><span inert>Save</span></button>
<h2>Every <button role="combobox"><span style="display:none">other</span></button></h2>`
            )
            assert.strictEqual(
              count(yield* send({ op: "count", steps: [role("button", text("Save", true), true)] })),
              2
            )
            assert.strictEqual(
              count(yield* send({ op: "count", steps: [role("heading", text("Every other", true), true)] })),
              1
            )
          }), timeout)

        it.effect(
          "names read CSS content: alternative text, attr(), the element's own, hidden and block pseudos",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<style>
#alt::before { content: "x" / "alt" }
#image::before { content: url(data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7) / "alt" }
#attr::before { content: attr(data-x) }
#own { content: url(data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7) / "alt" }
#none::before { content: "x"; display: none }
#invisible::after { content: "x"; visibility: hidden }
#block::before { content: "x"; display: block }
#step::after { content: "step " counter(n) ": " }
#step-end::after { content: "step " counter(n) }
#dot::after { content: counter(n) ". " }
#image-word::after, #image-mid::after { content: url(data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7) "word" }
#image-between::after { content: "a" url(data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7) "b" }
#image-spaced::after { content: "a " url(data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7) " b" }
#counter-between::after { content: "a" counter(n) "b" }
#marks::after { content: open-quote "word" close-quote }
#image-counter::after { content: "a" url(data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7) counter(n) "b" }
#own-lang::before { content: open-quote }
#own-lang::after { content: close-quote }
#stray::before { content: close-quote }
#block-counter::after { content: counter(n); display: block }
#counter-word::before { content: counter(n) "word"; display: inline-block }
#counter-first::before { content: counter(n) "word" }
#punctuation-counter::before { content: "(" counter(n) "word" }
#punctuation-counter::first-letter { text-transform: uppercase }
#image-letter::before { content: url(data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7) "word" }
#counter-letter::before { content: counter(n) "word" }
#image-letter::first-letter, #counter-letter::first-letter { text-transform: uppercase }
#counter-after-letter::before { content: "a" counter(n) ")" }
#counter-after-letter::first-letter { text-transform: uppercase }
#counter-between-words::before { content: "ab " counter(n) "cd" }
#after-close::before { content: open-quote "ab" close-quote "cd" }
#alt-counter::before { content: "x" / "step " counter(n) " " }
.boxless-counter::before { content: counter(n) ". " }
.boxless-string::before { content: "pre " }
.boxless-alt::before { content: "x" / "alt " }
.contents::before, .ruby::before, .ruby-text::before, .list-item::before { content: "word"; list-style: none }
.contents::before { display: contents }
.ruby::before { display: ruby }
.ruby-text::before { display: ruby-text }
.list-item::before { display: inline list-item }
.after-contents::after, .after-list-item::after { content: "word"; list-style: none }
.after-contents::after { display: contents }
.after-list-item::after { display: inline list-item }
.reading::before { content: attr(data-r); display: ruby-text }
</style>
<button data-t id="alt">label</button>
<button data-t id="image">label</button>
<button data-t id="attr" data-x="pre">label</button>
<div data-t role="button" id="own">label</div>
<button data-t id="none">label</button>
<button data-t id="invisible">label</button>
<button data-t id="block">label</button>
<button data-t style="counter-reset:n 2;text-transform:capitalize"><span id="step"></span><span>three</span></button>
<button data-t style="counter-reset:n 2;text-transform:capitalize"><span id="step-end"></span><span>three</span></button>
<button data-t style="counter-reset:n 2;text-transform:capitalize"><span id="dot"></span><span>three</span></button>
<button data-t style="counter-reset:n 2;text-transform:capitalize"><span id="image-word"></span><span>three</span></button>
<button data-t style="counter-reset:n 2;text-transform:capitalize"><span id="image-between"></span><span>three</span></button>
<button data-t style="counter-reset:n 2;text-transform:capitalize"><span id="image-spaced"></span><span>three</span></button>
<button data-t style="counter-reset:n 2;text-transform:capitalize"><span id="counter-between"></span><span>three</span></button>
<button data-t style="counter-reset:n 2;text-transform:capitalize"><span id="marks"></span><span>three</span></button>
<button data-t style="counter-reset:n 2;text-transform:capitalize"><span id="image-counter"></span><span>three</span></button>
<button data-t>say <q>hi</q></button>
<button data-t>say <q>hi <q>yo</q></q></button>
<button data-t>say <q lang="fr">hi <q>yo</q></q></button>
<button data-t><span id="own-lang" lang="de">x</span></button>
<button data-t style="quotes:none">say <q>hi</q></button>
<button data-t style="quotes:&quot;&lt;&quot; &quot;&gt;&quot; &quot;(&quot; &quot;)&quot;">say <q>hi <q>yo <q>z</q></q></q></button>
<q><button data-t><q>hi</q></button></q>
<button data-t aria-labelledby="hidden-quote"></button><span id="hidden-quote" hidden>say <q>hi</q></span>
<button data-t><span id="stray"></span>three</button>
<button data-t>one<span id="block-counter"></span>two</button>
<button data-t style="text-transform:capitalize">one<span id="image-mid"></span>two</button>
<button data-t style="text-transform:capitalize">one<i id="counter-word"></i>two</button>
<button data-t><span><template shadowrootmode="open"><q><slot lang="fr"></slot></q></template><q>hi</q></span></button>
<button data-t style="counter-reset:n 2"><span id="alt-counter"></span>three</button>
<button data-t style="text-transform:capitalize">say <q>hi</q></button>
<button data-t lang="JA-jp">say <q>hi <q>yo</q></q></button>
<button data-t aria-labelledby="boxless-counter"></button><span id="boxless-counter" class="boxless-counter" hidden>three</span>
<button data-t aria-labelledby="boxless-string"></button><span id="boxless-string" class="boxless-string" hidden>three</span>
<button data-t aria-labelledby="boxless-alt"></button><span id="boxless-alt" class="boxless-alt" hidden>three</span>
<button data-t aria-labelledby="boxless-child"></button><span id="boxless-child" hidden>x <b class="boxless-string">three</b></span>
<button data-t style="counter-reset:n 2;text-transform:capitalize"><span id="counter-first"></span><span>three</span></button>
<button data-t style="counter-reset:n 2;text-transform:capitalize"><span id="counter-between-words"></span>x</button>
<button data-t style="text-transform:capitalize"><span id="after-close"></span>x</button>
<button data-t id="punctuation-counter" style="counter-reset:n 2;text-transform:lowercase">three</button>
<button data-t id="image-letter" style="text-transform:lowercase">three</button>
<button data-t id="counter-letter" style="counter-reset:n 2;text-transform:lowercase">three</button>
<button data-t id="counter-after-letter" style="counter-reset:n 2;text-transform:lowercase">three</button>
<button data-t><span lang="de"><template shadowrootmode="open"><slot lang="fr"></slot></template><span><template shadowrootmode="open"><slot lang="en"></slot></template><q>hi</q></span></span></button>
<button data-t><span><template shadowrootmode="open"><i lang="fr"><slot></slot></i></template><q>hi</q></span></button>
<button data-t>one<span class="contents">two</span>three</button>
<button data-t>one<span class="ruby">two</span>three</button>
<button data-t>one<span class="ruby-text">two</span>three</button>
<button data-t>one<span class="list-item">two</span>three</button>
<button data-t style="text-transform:capitalize">one<span class="after-contents">two</span>three</button>
<button data-t style="text-transform:capitalize">one<span class="after-list-item">two</span>three</button>
<h2 data-t><ruby class="reading" data-r="kana">kanji</ruby> <ruby class="reading" data-r="ji">moji</ruby></h2>`
              )
              assert.deepStrictEqual(namesOf(yield* send(marked)), [
                "alt label",
                "alt label",
                "prelabel",
                "alt",
                "label",
                "label",
                "x label",
                "Step : Three",
                "Step three",
                ". Three",
                "Wordthree",
                "A Bthree",
                "A Bthree",
                "Abthree",
                "“Word”three",
                "Abthree",
                "say “hi”",
                "say “hi ‘yo’”",
                "say “hi «yo»”",
                "„x“",
                "say hi",
                "say <hi (yo (z))>",
                "‘hi’",
                "say hi",
                "three",
                "one two",
                "OneWordtwo",
                "Onewordtwo",
                "“ ‘hi’ ”",
                // Chromium puts the counter's value in alternative text, "step 2 three"; Firefox and WebKit take no
                // counter there, which leaves the declaration out
                backend.name.startsWith("Chromium") ? "step three" : "three",
                "Say “Hi”",
                "say 「hi 『yo』」",
                "three",
                "three",
                "three",
                "x three",
                "wordthree",
                "Ab cdx",
                "“Ab”cdx",
                "(wordthree",
                "wordthree",
                "Wordthree",
                "A)three",
                "„hi“",
                "“hi”",
                "onewordtwothree",
                "onewordtwothree",
                "onewordtwothree",
                "onewordtwothree",
                "Onetwowordthree",
                "Onetwowordthree",
                "kanakanji jimoji"
              ])
            }),
          timeout
        )

        it.effect("selected options preserve the surrounding reference traversal", () =>
          Effect.gen(function*() {
            const { send } = yield* open(
              backend,
              `<label for="colour">Colour <span role="listbox"><span role="option" aria-selected="true"><span role="alert">Blue</span></span></span></label><input data-t id="colour">
<button data-t aria-labelledby="choice"></button><span id="choice" role="listbox" aria-owns="selected"></span><span id="selected" role="option" aria-selected="true"><span role="alert">Green</span></span>`
            )
            assert.deepStrictEqual(namesOf(yield* send(marked)), ["Colour", "Green"])
          }), timeout)

        it.effect(
          "a native select in a label contributes its chosen option's label, or its first option's",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<label for="flash">Flash <select><option>1</option><option selected label="Two">2</option></select> times</label><input data-t id="flash">
<label for="size">Size <select><option>Small</option><option>Large</option></select></label><input data-t id="size">`
              )
              assert.deepStrictEqual(namesOf(yield* send(marked)), ["Flash Two times", "Size Small"])
            }),
          timeout
        )

        it.effect("title doesn't name a presentational element", () =>
          Effect.gen(function*() {
            const { send } = yield* open(backend, `<button data-t>Go <span role="none" title="Bryan"></span></button>`)
            assert.deepStrictEqual(namesOf(yield* send(marked)), ["Go"])
          }), timeout)

        it.effect("aria-placeholder names a text field", () =>
          Effect.gen(function*() {
            const fields = ["text", "password", "number", "search", "tel", "email", "url"]
              .map((type) => `<input data-t type="${type}" aria-placeholder="H">`).join("")
            const { send } = yield* open(backend, `${fields}<textarea data-t aria-placeholder="H"></textarea>`)
            assert.deepStrictEqual(namesOf(yield* send(marked)), ["H", "H", "H", "H", "H", "H", "H", "H"])
          }), timeout)

        it.effect("aria-placeholder comes after title and a non-empty placeholder", () =>
          Effect.gen(function*() {
            const { send } = yield* open(
              backend,
              `<input data-t title="T" aria-placeholder="H"><input data-t placeholder="P" aria-placeholder="H">
<input data-t aria-label="L" aria-placeholder="H"><input data-t placeholder="" aria-placeholder="H">
<input data-t placeholder=" " aria-placeholder="H"><input data-t title=" " aria-placeholder="H">
<input data-t placeholder="&#10;" aria-placeholder="H"><input data-t placeholder="a&#10;b" aria-placeholder="H">`
            )
            assert.deepStrictEqual(
              namesOf(yield* send(marked)).map((name) => name.trim()),
              ["T", "P", "L", "H", "", "H", "H", "ab"]
            )
          }), timeout)

        it.effect("neither placeholder names a control that isn't a text field", () =>
          Effect.gen(function*() {
            const hints = `placeholder="P" aria-placeholder="H"`
            const inputs = ["checkbox", "radio", "date", "range", "color", "button"]
              .map((type) => `<input data-t type="${type}" ${hints}>`).join("")
            const { send } = yield* open(
              backend,
              `${inputs}<select data-t ${hints}><option>One</option></select><input data-t type="image" ${hints}>`
            )
            assert.deepStrictEqual(namesOf(yield* send(marked)), ["", "", "", "", "", "", "", "Submit"])
          }), timeout)

        it.effect(
          "aria-placeholder names a text box that isn't a native field, before its title",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<div data-t role="textbox" aria-placeholder="H"></div><div data-t role="searchbox" aria-placeholder="H"></div>
<div data-t contenteditable aria-placeholder="H"></div><div data-t role="combobox" aria-placeholder="H"></div>
<div data-t contenteditable role="textbox" title="T" aria-placeholder="H"></div>
<div data-t contenteditable role="paragraph" title="T" aria-placeholder="H"></div>
<button data-t>a <span contenteditable aria-placeholder="H">x</span> b</button>`
              )
              assert.deepStrictEqual(namesOf(yield* send(marked)), ["H", "H", "H", "", "H", "H", "a x b"])
            }),
          timeout
        )

        it.effect(
          "an explicitly editable element takes its hint even inside an editor or with another role",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<div data-t contenteditable role="button" aria-placeholder="H" title="T">value</div>
<div data-t contenteditable role="generic" aria-placeholder="H" title="T"></div>
<div contenteditable><div data-t contenteditable aria-placeholder="H" title="T"></div>
<div data-t aria-placeholder="H"></div></div>`
              )
              assert.deepStrictEqual(namesOf(yield* send(marked)), ["H", "H", "H", ""])
            }),
          timeout
        )

        it.effect(
          "a text box's hint comes after its author's name and label, even under a prohibited role",
          () =>
            Effect.gen(function*() {
              const editor = `data-t contenteditable role="paragraph" aria-placeholder="H"`
              const { send } = yield* open(
                backend,
                `<div ${editor} aria-label="L"></div><div ${editor} aria-labelledby="ref" aria-label="L"></div>
<span id="ref">R</span><div ${editor} aria-label=" "></div><div ${editor} title="T"></div>
<label for="labelled">Label</label><button id="labelled" ${editor}></button>`
              )
              assert.deepStrictEqual(namesOf(yield* send(marked)), ["L", "R", "H", "H", "Label"])
            }),
          timeout
        )

        it.effect(
          "a text box's hint comes before a native name other than a label element",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<figure data-t contenteditable aria-placeholder="H"><figcaption>Caption</figcaption></figure>`
              )
              assert.deepStrictEqual(namesOf(yield* send(marked)), ["H"])
            }),
          timeout
        )

        it.effect(
          "a role that prohibits a name gives none without a hint, focusable or not",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<div data-t role="paragraph" aria-label="L"></div><div data-t role="paragraph" tabindex="0" title="T"></div>
<div data-t contenteditable role="paragraph" aria-label="L"></div>`
              )
              assert.deepStrictEqual(namesOf(yield* send(marked)), ["", "", ""])
            }),
          timeout
        )

        it.effect(
          "a whitespace-only aria-placeholder leaves a text box's title for its description",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(backend, `<div data-t role="textbox" aria-placeholder=" " title="T"></div>`)
              assert.strictEqual(
                count(
                  yield* send({
                    op: "count",
                    steps: [{ ...role("textbox", text("", true)), description: text("T", true) }]
                  })
                ),
                1
              )
            }),
          timeout
        )

        it.effect(
          "an editor gives its text to another element that references it and keeps its own hint",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<div data-t contenteditable id="editor" aria-placeholder="Hint" title="Tip">Value</div>
<button data-t aria-labelledby="editor">Fallback</button><input aria-describedby="editor">
<div contenteditable id="empty" aria-placeholder="Hint" title="Tip"></div>
<button data-t aria-labelledby="empty">Fallback</button>
<div data-t contenteditable id="self" aria-labelledby="self suffix" aria-placeholder="Hint">Value</div>
<span id="suffix">Suffix</span>
<div contenteditable id="no-hint" title="Tip"></div><button data-t aria-labelledby="no-hint">Fallback</button>
<div role="textbox" id="textbox" title="Tip"></div><button data-t aria-labelledby="textbox">Fallback</button>
<div id="plain" title="Tip"></div><button data-t aria-labelledby="plain">Fallback</button>
<button data-t>A<span contenteditable aria-placeholder="Hint" title="Tip"></span>B</button>
<div data-t role="textbox" id="labelled" aria-labelledby="labelled suffix" aria-label="Editor label"
  aria-placeholder="Hint">Value</div>
<button data-t aria-labelledby="labelled">Fallback</button><input aria-describedby="labelled">
<button data-t><span contenteditable id="with-hidden">A<span hidden>X</span></span></button>
<button data-t aria-labelledby="with-hidden">Fallback</button>
<button data-t><span role="textbox">A<span hidden>X</span></span></button>
<button data-t><span contenteditable aria-labelledby="suffix">A</span></button>
<span contenteditable role="slider" aria-valuenow="42" id="editable-slider">A</span>
<button data-t aria-labelledby="editable-slider">Fallback</button>
<button data-t><span contenteditable aria-label="Own">A</span></button>
<button data-t><span contenteditable role="img" id="editable-img">A<span hidden>X</span></span></button>
<button data-t aria-labelledby="editable-img">Fallback</button>
<svg><text id="svg-editor" role="textbox">aBc<tspan display="none">X</tspan></text></svg>
<button data-t aria-labelledby="svg-editor">Fallback</button>
<svg><text role="textbox" id="title">a<title>tip</title>b</text></svg>
<button data-t aria-labelledby="title">Fallback</button>`
              )
              const names = namesOf(yield* send(marked))
              const descriptions = count(
                yield* send({
                  op: "count",
                  steps: [{ ...role("textbox"), description: text("Value", true) }]
                })
              )
              assert.deepStrictEqual(
                { names, descriptions },
                {
                  names: [
                    "Hint",
                    "Value",
                    "Fallback",
                    "Hint Suffix",
                    "Fallback",
                    "Fallback",
                    "Tip",
                    "AB",
                    "Editor label Suffix",
                    "Value",
                    "A",
                    "A",
                    "A",
                    "A",
                    "A",
                    "A",
                    "A",
                    "A",
                    "aBc",
                    "ab"
                  ],
                  descriptions: 2
                }
              )
            }),
          timeout
        )

        it.effect(
          "a name from rendered content takes its text-transform, and attributes and unrendered text don't",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<style>.u{text-transform:uppercase}.c{text-transform:capitalize}
#before::before{content:"aBc";text-transform:uppercase}</style>
<button data-t class="u">aBc</button>
<span id="span" class="u">aBc</span><button data-t aria-labelledby="span"></button>
<svg><text id="tspan" role="textbox" class="u">aBc<tspan display="none">X</tspan></text></svg>
<button data-t aria-labelledby="tspan">Fallback</button>
<svg><text id="turkish" role="textbox" class="u"><tspan lang="tr">i</tspan></text></svg>
<button data-t aria-labelledby="turkish">Fallback</button>
<svg><text id="quote" role="textbox" class="c"><tspan>say '</tspan><tspan>hello'</tspan></text></svg>
<button data-t aria-labelledby="quote">Fallback</button>
<svg><text id="astral" role="textbox" class="c"><tspan>𐐨</tspan><tspan>ing</tspan></text></svg>
<button data-t aria-labelledby="astral">Fallback</button>
<svg><text id="split" role="textbox" class="c"><tspan>hel</tspan><tspan>lo world</tspan></text></svg>
<button data-t aria-labelledby="split">Fallback</button>
<div hidden id="unrendered"><span class="u">aBc</span></div><button data-t aria-labelledby="unrendered"></button>
<div style="visibility:hidden" id="invisible"><span class="u">aBc</span></div>
<button data-t aria-labelledby="invisible"></button>
<button data-t id="before"></button>
<button data-t class="u" aria-label="aBc">x</button>
<button data-t class="u"><img alt="aBc" src="data:,"></button>
<button data-t class="u"><input value="aBc"></button>`
              )
              assert.deepStrictEqual(namesOf(yield* send(marked)), [
                "ABC",
                "ABC",
                "ABC",
                "İ",
                "Say 'Hello'",
                "𐐨Ing",
                "Hello World",
                "aBc",
                "ABC",
                "ABC",
                "aBc",
                "aBc",
                "aBc"
              ])
            }),
          timeout
        )

        it.effect("names use the case and word boundaries of rendered text runs", () =>
          Effect.gen(function*() {
            const { adapter, send } = yield* open(
              backend,
              `<style>
.c { text-transform: capitalize }
#alternative::before { content: "hel" / "hi " }
.color::first-letter { color: green }
.u { text-transform: uppercase }
.l { text-transform: lowercase }
.eta::before { content: "ήτα" }
.super::first-letter { font-variant-position: super }
.bold::first-letter { font-weight: bold }
.big, .big::first-letter { font-size: 20px }
.big h2, .tall h2 { font-size: 30px }
.tall { font-size: 20px; line-height: 40px }
.tall::first-letter { line-height: 2 }
.tint::first-letter { color: var(--cap, green) }
.face::first-letter { font-family: var(--family, serif) }
.line { font-size: 20px; line-height: 20px }
.line::first-letter { font-size: 1lh }
</style>
<button data-t class="c">one<div>two</div>three</button>
<button data-t class="c">one<span style="display:inline-block">two</span>three</button>
<button data-t class="c">ᾀλφα ქართული</button>
<button data-t class="c"><span id="alternative">lo</span></button>
<button data-t lang="tr_TR" style="text-transform:uppercase">i</button>
<svg><text role="textbox" id="editor" xml:lang="tr" style="text-transform:uppercase">istanbul</text></svg>
<button data-t aria-labelledby="editor"></button>
<button data-t lang="el" style="text-transform:uppercase">άά</button>
<button data-t lang="el" style="text-transform:uppercase">μάιος</button>
<button data-t lang="el" style="text-transform:uppercase">ήτα ή</button>
<button data-t lang="az" style="text-transform:uppercase">i</button>
<button data-t lang="lt" style="text-transform:lowercase">Ì</button>
<div lang="el">
<h2 data-t class="u color">ήτα</h2>
<h2 data-t class="u color">άι</h2>
<h2 data-t class="u color eta"></h2>
<h2 data-t class="u super">ήτα</h2>
<h2 data-t class="l color">ΟΣ</h2>
<div class="u color"><h2 data-t>ήτα</h2></div>
<div class="u color">x<section><h2 data-t>ήτα</h2></section></div>
</div>
<button data-t class="c color">l'eau</button>
<h2 data-t class="u bold" lang="el">ήτα</h2>
<div lang="el">
<div class="color">x<section><h2 data-t class="u">ήτα</h2></section></div>
<div class="u big">x<section><h2 data-t>ήτα</h2></section></div>
<div class="u tall">x<section><h2 data-t>ήτα</h2></section></div>
<div class="tint">x<section><h2 data-t class="u" style="--cap: orange">ήτα</h2></section></div>
<div class="face">x<section><h2 data-t class="u" style="--family: monospace">ήτα</h2></section></div>
<div class="line">x<section><h2 data-t class="u" style="line-height: 45px">ήτα</h2></section></div>
<div class="color" style="width: 1px; word-break: break-all">x<section><h2 data-t class="u">ήτα</h2></section></div>
<div class="color">x<section><h2 data-t class="u">ή&rlm;τα</h2></section></div>
<div class="color">x<section><h2 data-t class="u" style="width: 1px; word-break: break-all; transform: rotate(90deg)">ήτα</h2></section></div>
<div class="color">x<section><h2 data-t class="u" style="width: 1px; word-break: break-all; text-indent: 30px; line-height: .25">ήτα</h2></section></div>
<div><h2 data-t class="u color" style="width: 1px; word-break: break-all">ήτα</h2></div>
<div class="color" lang="el_GR">x<section><h2 data-t class="u">ήτα</h2></section></div>
<div class="color">x<section><h2 id="unseen" class="u" style="visibility: hidden">ήτα<b lang="en" style="visibility: visible"> Ήτα</b></h2></section></div>
<button data-t aria-labelledby="unseen"></button>
</div>`
            )
            assert.deepStrictEqual(namesOf(yield* send(marked)), [
              "One Two Three",
              "One Two three",
              "ᾈλφα ქართული",
              "hi lo",
              "İ",
              "İSTANBUL",
              "ΑΑ",
              "ΜΑΪΟΣ",
              "ΗΤΑ Ή",
              "İ",
              "i\u0307\u0300",
              "ΉΤΑ",
              "ΑΙ",
              "ΉΤΑ",
              "ΉΤΑ",
              "οσ",
              "ΉΤΑ",
              "ΗΤΑ",
              "L'Eau",
              // An h2 is bold already: Firefox and WebKit can't see a rule that gives the letter nothing new
              adapter.info.protocol === "cdp" ? "ΉΤΑ" : "ΗΤΑ",
              // Outer rules that don't reach the h2, though WebKit computes them for its letter
              "ΗΤΑ",
              "ΗΤΑ",
              "ΗΤΑ",
              // The same outer rule computes to different values on the two blocks
              "ΗΤΑ",
              "ΗΤΑ",
              "ΗΤΑ",
              // A line break right after the letter is not a rule drawing it apart
              "ΗΤΑ",
              // A bidi boundary and separate lines can also give side-by-side rects
              "Η\u200fΤΑ",
              "ΗΤΑ",
              "ΗΤΑ",
              // A line break after a letter its own rule reaches
              "ΉΤΑ",
              // WebKit doesn't take this tag for Greek, so it renders the whole word as the split one
              "ΗΤΑ",
              // Hidden text, beside shown text that reads as its split
              "ΗΤΑ ΉΤΑ"
            ])
          }), timeout)

        it.effect(
          "a rule on the root's first letter does not make later headings look styled",
          () =>
            Effect.gen(function*() {
              const { call, send } = yield* open(
                backend,
                `<style>
html::first-letter { margin: 4px }
div::first-letter { text-transform: uppercase }
</style>
x<div><h2 data-t>hello</h2></div>
<h2 data-t lang="el" style="text-transform: uppercase">ήτα</h2>`
              )
              assert.deepStrictEqual(namesOf(yield* send(marked)), ["Hello", "ΗΤΑ"])
              const styled = yield* call(
                `() => {
                const style = document.querySelector("style")
                document.body.append(style)
                style.sheet.insertRule("head::first-letter { margin: 4px }")
              }`,
                []
              )
              assert(styled._tag === "Value")
              const both = namesOf(yield* send(marked))
              const visible = yield* call("() => { document.head.style.cssText = \"display: block; margin: 1px\" }", [])
              assert(visible._tag === "Value")
              const displayed = namesOf(yield* send(marked))
              const removed = yield* call("() => document.head.remove()", [])
              assert(removed._tag === "Value")
              assert.deepStrictEqual([both, namesOf(yield* send(marked))], [["Hello", "ΗΤΑ"], ["Hello", "ΗΤΑ"]])
              assert.deepStrictEqual(displayed, ["Hello", "ΗΤΑ"])
            }),
          timeout
        )

        it.effect(
          "a name from content reads a block's first letter in its ::first-letter text-transform",
          () =>
            Effect.gen(function*() {
              const { adapter, send } = yield* open(
                backend,
                `<style>
.f { text-transform: lowercase }
.f::first-letter, .g::first-letter { text-transform: uppercase }
.cn { text-transform: capitalize }
.plain::first-letter, .cn::first-letter { text-transform: none }
.upper::first-letter { text-transform: uppercase }
.color::first-letter { color: green }
.same, .same::first-letter { font-size: 20px }
.same::first-letter { text-transform: uppercase }
.same h2 { font-size: 30px }
.relative { font-size: 20px; line-height: 40px }
.relative::first-letter { text-transform: uppercase; line-height: 2 }
.relative h2 { font-size: 30px }
.center::first-letter { background-position: center }
.styled { color: red; margin: 4px; background: yellow; text-decoration: underline }
.word::before { content: "aBC " }
.quote::before { content: "“" }
.empty::before { content: "" }
.bare::before { display: contents; content: "" }
.floated::before { float: left }
.spoken::before { content: "aBC" / "xYZ" }
.space::before { content: "\\a0" }
.flex::after { display: flex; content: "hELLO" }
.cell::before { display: table-cell; content: "hELLO" }
.block::before, .tail::after { display: block; content: "hELLO" }
</style>
<button data-t><div class="f">hELLO</div></button>
<button data-t class="f">hELLO</button>
<button data-t class="f">"hELLO"</button>
<button data-t class="f">-hELLO</button>
<button data-t class="f">" hELLO</button>
<button data-t class="f"><b> </b><!--x--><b>hELLO</b> wORLD</button>
<button data-t class="f"><p>hELLO</p><p>wORLD</p></button>
<button data-t><div class="f"><p class="plain">hELLO</p></div></button>
<button data-t class="f"><b style="float:left">aBC</b>hELLO</button>
<button data-t class="f"><b style="position:absolute">aBC</b>hELLO</button>
<button data-t class="f"><span style="display:inline-block">hELLO</span> wORLD</button>
<button data-t class="f"><br>hELLO</button>
<button data-t class="f"><wbr>hELLO</button>
<button data-t class="f"><div></div>hELLO</button>
<button data-t class="f"><b aria-hidden="true">aBC</b>hELLO</button>
<button data-t class="f" style="display:flex">hELLO</button>
<button data-t><span class="f">hELLO</span></button>
<button data-t class="f word">hELLO</button>
<button data-t class="f quote">hELLO</button>
<button data-t class="f empty">hELLO</button>
<button data-t class="f spoken">hELLO</button>
<button data-t class="cn">hello world</button>
<button data-t class="cn">l'eau</button>
<button data-t class="g">ßa</button>
<button data-t class="g">e\u0301e</button>
<button data-t class="g">𐐨𐐨</button>
<button data-t class="g"><b lang="tr">iı</b></button>
<div hidden><div class="f" id="unrendered">hELLO</div></div><button data-t aria-labelledby="unrendered"></button>
<div style="visibility:hidden"><div class="f" id="invisible">hELLO</div></div><button data-t aria-labelledby="invisible"></button>
<div class="f"><h1 data-t>hELLO</h1></div>
<div class="f">x<h1 data-t>hELLO</h1></div>
<h2 data-t class="f" style="white-space:pre">\n\nhELLO</h2>
<h2 data-t class="f" style="white-space:pre-line"> \n hELLO</h2>
<h2 data-t class="f"><b>&nbsp;</b>hELLO</h2>
<h2 data-t class="f space">hELLO</h2>
<h2 data-t class="f">\u202fhELLO</h2>
<h2 data-t class="f">\ufeffhELLO</h2>
<h2 data-t class="f flex"></h2>
<h2 data-t class="f cell"></h2>
<h2 data-t class="f"><span class="block"></span></h2>
<h2 data-t class="f"><span aria-hidden="true"></span><span style="display:block">hELLO</span></h2>
<h2 data-t class="f tail"><span aria-hidden="true"></span></h2>
<h2 data-t class="f empty"><div>hELLO</div></h2>
<h2 data-t class="f"><b style="float:left"></b><div>hELLO</div></h2>
<h2 data-t class="f">x<div><div>hELLO</div></div></h2>
<div class="f"><button data-t style="display:block">hELLO</button></div>
<ul><li class="f">x<ul><li class="f">aa</li><li class="f"><a href="#x" data-t>hELLO</a></li></ul></li></ul>
<div class="f"><span style="display:inline-block">News</span><h2 data-t>hELLO</h2></div>
<div class="f"><span style="display:inline-block">News</span><h2 data-t class="f">hELLO</h2></div>
<div class="f">x<section><b style="float:left">aa</b><h2 data-t class="f">hELLO</h2></section></div>
<div class="f bare"><h2 data-t>hELLO</h2></div>
<div class="f bare floated"><h2 data-t>hELLO</h2></div>
<button data-t class="f" style="display:ruby">hELLO</button>
<button data-t class="f" style="display:inline list-item">hELLO</button>
<button data-t class="f" style="display:table">hELLO</button>
<button data-t class="f" style="display:inline"><div>hELLO</div></button>
<h2 data-t class="f"><ruby>hELLO</ruby></h2>
<h2 data-t class="f"><ruby><rb>hELLO</rb></ruby></h2>
<button data-t class="f">x</button>
<button data-t class="f"><b>h</b>ELLO</button>
<div class="upper"><h2 data-t class="color">hello</h2></div>
<div class="upper"><section class="color"><h2 data-t>hello</h2></section></div>
<div class="upper"><h2 data-t class="styled">hello</h2></div>
<div class="same">x<section><h2 data-t>hello</h2></section></div>
<div class="relative">x<section><h2 data-t>hello</h2></section></div>
<div class="upper"><h2 data-t class="center">hello</h2></div>
<div class="upper"><h2 data-t class="plain">hello</h2></div>`
              )
              assert.deepStrictEqual(namesOf(yield* send(marked)), [
                "Hello",
                "Hello",
                "\"Hello\"",
                "-hello",
                "\" hello",
                "Hello world",
                "Hello world",
                "hello",
                "abc Hello",
                "abc Hello",
                "hello world",
                "hello",
                "hello",
                "hello",
                "hello",
                "hello",
                "hello",
                "Abc hello",
                "“hello",
                "Hello",
                "xYZ hello",
                "hello World",
                "l'Eau",
                "SSa",
                "E\u0301e",
                "𐐀𐐨",
                "İı",
                "hELLO",
                "Hello",
                "Hello",
                "hello",
                "hello",
                "hello",
                "Hello",
                "Hello",
                "hello",
                "hello",
                "hello",
                "hello",
                "hello",
                "hello",
                "hello",
                "hello",
                "Hello",
                "X hello",
                "hELLO",
                "Hello",
                "hello",
                "Hello",
                "Hello",
                "hello",
                // Firefox computes `block` for a floated `display: contents` pseudo-element
                adapter.info.protocol === "bidi" ? "Hello" : "hello",
                // WebKit computes `inline-block` for these two buttons, and draws their first letter
                adapter.info.protocol === "webkit" ? "Hello" : "hello",
                adapter.info.protocol === "webkit" ? "Hello" : "hello",
                "Hello",
                "Hello",
                "Hello",
                "Hello",
                // Chromium leaves a first letter that is all of its text node out of these two
                "X",
                "Hello",
                "hello",
                "hello",
                "Hello",
                "hello",
                "hello",
                // A rule that changes no inherited property, which Firefox and WebKit can't see
                adapter.info.protocol === "cdp" ? "hello" : "Hello",
                // A rule that gives the letter nothing new, which Firefox and WebKit can't see
                adapter.info.protocol === "cdp" ? "hello" : "Hello"
              ])
            }),
          timeout
        )

        it.effect(
          "snapshots keep visible text and owned nodes when an option has a label",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<style>.pre::before { content: "Extra " }</style>
<select multiple>
<option class="pre" label="Sale">foo</option>
<option label="Sale" aria-label="Discount">foo</option>
<option label="Sale" aria-owns="info">foo</option>
</select><span id="info" role="note" aria-label="Info">Info</span>
<div role="listbox">
<option label="Sale" aria-label="Discount">foo</option>
<option label="AB 12">AB12</option>
</div>
<select multiple><optgroup label="Group"><option label="Sale" aria-label="Discount">foo</option></optgroup></select>`
              )
              const snapshot = yield* send({ op: "snapshot", steps: null, interactivity: false, depth: null })
              assert(snapshot._tag === "Snapshot")
              const options = snapshot.root.children[0]!.children
              const name = (node: Engine.SnapNode) => node.name._tag === "None" ? "" : node.name.value
              assert.deepStrictEqual(options.map(name), ["Sale", "Discount", "Sale"])
              // Firefox draws a label as the option's `::before`, so an author's takes its place
              assert.deepStrictEqual(
                options.map((node) => node.children.map(name)),
                [[backend.name.startsWith("Firefox") ? "Extra" : "Extra Sale"], ["Sale"], ["Sale", "Info"]]
              )
              // Outside a select, stock WebKit displays the option's child text.
              const standalone = snapshot.root.children[1]!.children[0]!
              assert.deepStrictEqual(standalone.children.map(name), [
                backend.name.startsWith("WebKit") ? "foo" : "Sale"
              ])
              // A label attribute and visible text can differ only in where the spaces go.
              const code = snapshot.root.children[1]!.children[1]!
              assert.strictEqual(name(code), "AB 12")
              assert.deepStrictEqual(code.children.map(name), backend.name.startsWith("WebKit") ? ["AB12"] : [])
              // An option in an option group is inside the select, which shows its label everywhere
              // Firefox also lists the group's label, which it draws as text
              const grouped = snapshot.root.children[2]!.children[0]!.children.find((node) =>
                node.role.role === "option"
              )!
              assert.deepStrictEqual(grouped.children.map(name), ["Sale"])
            }),
          timeout
        )

        it.effect(
          "an option is named by its label attribute or its text as written, not by what it renders",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<style>
.u { text-transform: uppercase }
.b::before { content: "xYz " }
</style>
<select size="2">
<option data-t style="text-transform:lowercase">hELLO</option>
<option data-t style="text-transform:capitalize">hello world</option>
</select>
<select size="2" class="u"><option data-t>hELLO</option></select>
<select size="2">
<option data-t class="u" role="menuitem">hELLO</option>
<option data-t class="u" label="lAb">hELLO</option>
<option data-t class="u" label="">hELLO</option>
<option data-t id="blank" label="  " title="tIt">hELLO</option>
<option data-t title="tIt"></option>
<option data-t class="b">hELLO</option>
<option data-t class="b" title="hint"></option>
<option data-t title="hint" data-s="<img alt=photo>"></option>
<option data-t data-s="<img alt=photo>"></option>
<option data-t title="hint">   </option>
<option data-t role="presentation" label="lAb">hELLO</option>
<option data-t role="none" title="tIt"></option>
<option data-t label="lAb"></option>
<option data-t data-s="aB<span aria-hidden=true>cD</span>e"></option>
<option data-t data-s="aB<span style='display:none'>cD</span>e"></option>
<option data-t data-s="aB<img alt=iMg>c"></option>
<option data-t data-s="aB<div>cD</div>e"></option>
<option data-t data-s="aB <span aria-label=lAb>cD</span>"></option>
</select>
<select><option data-t class="u" label="lAb">hELLO</option></select>
<select size="2"><option id="upper" class="u">hELLO</option><option id="labelled" label="lAb">hELLO</option></select>
<button data-t aria-labelledby="upper"></button>
<button data-t aria-labelledby="labelled"></button>
<select size="2"><option id="imaged" data-s="<img alt=photo>"></option></select>
<button data-t aria-labelledby="imaged"></button>
<select size="2"><option id="prompt" role="presentation" disabled>Choose a size</option><option>Small</option></select>
<button data-t aria-labelledby="prompt"></button>
<select size="2" id="chosen"><option class="u" selected>hELLO</option></select>
<select size="2" id="spaced"><option selected> a&nbsp;&nbsp;b </option></select>
<button data-t aria-labelledby="chosen"></button>
<button data-t aria-labelledby="spaced"></button>
<div role="listbox"><div data-t role="option" class="u">hELLO</div></div>
<script>
// Built here, since a parser may drop the elements written inside an option
for (const option of document.querySelectorAll("[data-s]")) {
  const parsed = document.createElement("div")
  parsed.innerHTML = option.dataset.s
  option.replaceChildren(...parsed.childNodes)
}
</script>`
              )
              assert.deepStrictEqual(namesOf(yield* send(marked)), [
                "hELLO",
                "hello world",
                "hELLO",
                "hELLO",
                "lAb",
                "hELLO",
                "",
                "tIt",
                "hELLO",
                "hint",
                "hint",
                "",
                "hint",
                "lAb",
                "tIt",
                "lAb",
                "aBcDe",
                "aBcDe",
                "aBc",
                "aBcDe",
                "aB cD",
                "lAb",
                "hELLO",
                "lAb",
                "",
                "Choose a size",
                "hELLO",
                "a  b",
                "HELLO"
              ])
              assert.deepStrictEqual(
                yield* send({
                  op: "expect",
                  steps: [{ _tag: "Css", selector: "#blank" }],
                  cap: 0,
                  expectation: {
                    _tag: "AccessibleDescription",
                    expected: { _tag: "String", value: "tIt", exact: true },
                    ignoreCase: false,
                    not: false
                  }
                }),
                { _tag: "Expected", passed: true, observed: "tIt", changed: false }
              )
            }),
          timeout
        )

        it.effect("an option group is named by its label attribute, or by its legend", () =>
          Effect.gen(function*() {
            const { send } = yield* open(
              backend,
              `<style>
.u { text-transform: uppercase }
.b::before { content: "xYz " }
.n { display: none }
</style>
<select size="2"><optgroup data-t label="gRp"><option>hELLO</option></optgroup></select>
<select size="2"><optgroup data-t class="u" label="gRp"><option>hELLO</option></optgroup></select>
<select><optgroup data-t label="gRp"><option>hELLO</option></optgroup></select>
<div><optgroup data-t label="gRp"><option>hELLO</option></optgroup></div>
<select size="2"><optgroup data-t label="gRp"></optgroup></select>
<select size="2">
<optgroup data-t class="b" label="gRp"><option>o</option></optgroup>
<optgroup data-t label="  a   b&nbsp;&nbsp;c "><option>o</option></optgroup>
<optgroup data-t label="gRp" title="tIt"><option>o</option></optgroup>
<optgroup data-t label="   " title="tIt"><option>o</option></optgroup>
<optgroup data-t label="" title="tIt"><option>o</option></optgroup>
<optgroup data-t label="gRp" aria-label="aRia"><option>o</option></optgroup>
<optgroup data-t id="g" label="gRp" aria-labelledby="g ref"><option>o</option></optgroup>
<optgroup data-t role="none" label="gRp"><option>o</option></optgroup>
<optgroup data-t role="none" title="tIt"><option>o</option></optgroup>
<optgroup data-t role="treeitem" label="gRp"><option>o</option></optgroup>
</select>
<span id="ref">rEf</span>
<span id="end">rEf</span>
<select size="2">
<optgroup data-t class="u" data-legend="lEg"><option>o</option></optgroup>
<optgroup data-t data-legend="lEg" data-class="n"><option>o</option></optgroup>
<optgroup data-t data-legend="lEg" data-aria="aRia"><option>o</option></optgroup>
<optgroup data-t data-legend="lEg" data-last><option>o</option></optgroup>
<optgroup data-t data-legend="lEg" label=" "><option>o</option></optgroup>
<optgroup data-t data-legend="a<img alt=iMg>b"><option>o</option></optgroup>
<optgroup data-t data-legend="" title="tIt"><option>o</option></optgroup>
<optgroup data-t data-legend="lEg" data-wrapped><option>o</option></optgroup>
<optgroup data-t data-legend="lEg" label="gRp"><option>o</option></optgroup>
</select>
<select size="2">
<optgroup id="plain" label="gRp"><option>hELLO</option></optgroup>
<optgroup id="upper" class="u" label="gRp"><option>hELLO</option></optgroup>
<optgroup id="none" role="none" label="gRp"><option>hELLO</option></optgroup>
</select>
<select><optgroup id="closed" label="gRp"><option>hELLO</option></optgroup></select>
<select hidden><optgroup id="gone" label="gRp"><option>hELLO</option></optgroup></select>
<select size="2">
<optgroup id="blank" label="  " title="tIt"><option>hELLO</option></optgroup>
<optgroup id="bare"><option>hELLO</option></optgroup>
<optgroup id="legend" class="u" data-legend="lEg"><option>o</option></optgroup>
</select>
<button data-t aria-labelledby="plain"></button>
<button data-t aria-labelledby="upper"></button>
<button data-t aria-labelledby="none"></button>
<button data-t aria-labelledby="closed"></button>
<button data-t aria-labelledby="gone"></button>
<button data-t aria-labelledby="blank"></button>
<button data-t aria-labelledby="bare"></button>
<button data-t aria-labelledby="legend"></button>
<select multiple><optgroup id="space" data-t label="&nbsp;" title="Spacer"><option>Apple</option></optgroup></select>
<button data-t aria-labelledby="space">Other</button>
<button data-t aria-labelledby="ref space plain"></button>
<select multiple>
<optgroup id="indented" label="&nbsp;&nbsp;Sub"><option>o</option></optgroup>
<optgroup id="trailing" label="Sub&nbsp;"><option>o</option></optgroup>
<optgroup id="hollow" data-legend="&nbsp;" title="T"><option>o</option></optgroup>
<optgroup data-t label="&nbsp;" data-legend="lEg"><option>o</option></optgroup>
</select>
<button data-t aria-labelledby="ref indented"></button>
<button data-t aria-labelledby="ref trailing end"></button>
<button data-t aria-labelledby="ref hollow end"></button>
<select multiple>
<optgroup data-t id="icon" data-legend="&#10;  <img alt=Fruit>&#10;" title="Produce"><option>Apple</option></optgroup>
</select>
<button data-t aria-labelledby="ref icon end"></button>
<select multiple>
<optgroup data-t label="&#x202f;" title="tIt"><option>o</option></optgroup>
<optgroup data-t label="&#x3000;" title="tIt"><option>o</option></optgroup>
</select>
<button data-t id="holds">x</button>
<script>
// Built here, since a parser may drop these elements
for (const group of document.querySelectorAll("[data-legend]")) {
  const legend = document.createElement("legend")
  legend.innerHTML = group.dataset.legend
  if (group.dataset.class) legend.className = group.dataset.class
  if (group.dataset.aria) legend.setAttribute("aria-label", group.dataset.aria)
  if (group.hasAttribute("data-wrapped")) {
    const wrapper = document.createElement("div")
    wrapper.append(legend)
    group.prepend(wrapper)
  } else if (group.hasAttribute("data-last")) group.append(legend)
  else group.prepend(legend)
}
const held = document.createElement("optgroup")
held.label = "gRp"
document.querySelector("#holds").append(held, "y")
</script>`
            )
            assert.deepStrictEqual(namesOf(yield* send(marked)), [
              // Plain, uppercase, closed, outside a select, without options, and with a `::before`
              "gRp",
              "gRp",
              "gRp",
              "gRp",
              "gRp",
              "gRp",
              "a b  c",
              "gRp",
              "tIt",
              "tIt",
              "aRia",
              "gRp rEf",
              "gRp",
              "tIt",
              "gRp",
              // Legends
              "lEg",
              "lEg",
              "lEg",
              "lEg",
              "lEg",
              "ab",
              "tIt",
              "",
              "gRp",
              // Names taken through `aria-labelledby`
              "gRp",
              "gRp",
              "gRp",
              "gRp",
              "gRp",
              "hELLO",
              "hELLO",
              "lEg",
              // A non-breaking space is the group's label, so its title doesn't name it. A reference that gives only that
              // is blank, as any is, and inside a longer name it's kept.
              "",
              "Other",
              "rEf   gRp",
              // A non-breaking space is text, in a label or a legend
              "",
              "rEf \u00a0\u00a0Sub",
              "rEf Sub\u00a0 rEf",
              "rEf \u00a0 rEf",
              // A legend with whitespace around an image supplies text before the finished name is flattened
              "",
              "rEf rEf",
              // A narrow non-breaking space is the group's label, trimmed from the finished name, and an ideographic
              // space isn't one
              "",
              "tIt",
              // A group inside another element's content
              "x gRp y"
            ])
          }), timeout)

        it.effect(
          "snapshots say an option group's label once, and mark a field's group names",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<style>.pre::before { content: "Extra " } #custom::before { content: none }</style>
<select multiple aria-label="Food">
<optgroup label="Fruit"><option>Apple</option></optgroup>
<optgroup label="Veg" aria-label="Vegetables"><option>Leek</option></optgroup>
<optgroup class="pre" label="Pre"><option>Pea</option></optgroup>
<optgroup role="none" label="Flat"><option>Nut</option></optgroup>
</select>
<div role="region" aria-label="Outside">
<optgroup label="Alone"></optgroup>
<optgroup id="legend"></optgroup>
<optgroup id="edited"></optgroup>
</div>
<select multiple><optgroup id="custom" label="Fruit"><option>Apple</option></optgroup></select>
<div><optgroup id="free" label="Fruit"><option>Apple</option></optgroup></div>
<select multiple>
<optgroup id="renamed" label="Veg" aria-label="Vegetables"><option>Leek</option></optgroup>
<optgroup id="untitled"><option>Pea</option></optgroup>
</select>
<script>
// Built here, since a parser may drop a legend
const legend = (id, html) => {
  const element = document.createElement("legend")
  element.innerHTML = html
  document.getElementById(id).prepend(element)
}
legend("custom", "Fruit")
legend("free", "Fruit")
legend("renamed", "Leg")
legend("untitled", "lEg")
legend("legend", "lEg")
legend("edited", "aB <span contenteditable>secret</span>")
</script>`
              )
              const snapshot = yield* send({
                op: "snapshot",
                steps: null,
                interactivity: false,
                depth: null,
                provenance: true
              })
              assert(snapshot._tag === "Snapshot", JSON.stringify(snapshot))
              const outline = (node: Engine.SnapNode): unknown => [
                node.role.role,
                node.name._tag === "None" ? "" : node.name.value,
                node.children.map(outline)
              ]
              const option = (name: string) => ["option", name, []]
              const text = (name: string) => ["text", name, []]
              const [select, outside, custom, free, captioned] = snapshot.root.children
              assert.deepStrictEqual(select!.children.map(outline), [
                ["group", "Fruit", [option("Apple")]],
                ["group", "Vegetables", [text("Veg"), option("Leek")]],
                // The label names the group, so only the author's `::before` is its text
                ["group", "Pre", [text("Extra"), option("Pea")]],
                text("Flat"),
                option("Nut")
              ])
              assert.deepStrictEqual(
                select!.children.slice(0, 3).map((node) => node.name),
                [
                  { _tag: "Accessible", value: "Fruit", fieldContent: true },
                  // An `aria-label` is the author's, not the field's
                  { _tag: "Accessible", value: "Vegetables" },
                  { _tag: "Accessible", value: "Pre", fieldContent: true }
                ]
              )
              assert.deepStrictEqual(
                outside!.children.map((node) => node.name),
                [
                  { _tag: "Accessible", value: "Alone" },
                  { _tag: "Accessible", value: "lEg" },
                  { _tag: "Accessible", value: "aB secret", fieldContent: true }
                ]
              )
              // A label that names its group isn't listed, so a legend that says the same stays
              const withLegend = ["group", "Fruit", [text("Fruit"), option("Apple")]]
              assert.deepStrictEqual(custom!.children.map(outline), [withLegend])
              assert.deepStrictEqual(outline(free!), withLegend)
              assert.deepStrictEqual(captioned!.children.map(outline), [
                // Chromium draws no label beside a legend
                [
                  "group",
                  "Vegetables",
                  [text(backend.name.startsWith("Chromium") ? "Leg" : "Veg Leg"), option("Leek")]
                ],
                ["group", "lEg", [text("lEg"), option("Pea")]]
              ])
            }),
          timeout
        )

        it.effect(
          "a snapshot repeats no option's text, and marks a field's option names",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<select multiple aria-label="Choices">
<option style="text-transform:uppercase">hELLO</option>
<option label="lAb">tXt</option>
<option data-s="aB<br>cD"></option>
<option contenteditable="true">eDited</option>
</select>
<div><option data-s="aB <span contenteditable>secret</span>"></option></div>
<script>
for (const option of document.querySelectorAll("[data-s]")) {
  const parsed = document.createElement("div")
  parsed.innerHTML = option.dataset.s
  option.replaceChildren(...parsed.childNodes)
}
</script>`
              )
              const answer = yield* send({
                op: "snapshot",
                steps: null,
                interactivity: true,
                depth: null,
                provenance: true
              })
              assert(answer._tag === "Snapshot", JSON.stringify(answer))
              assert.deepStrictEqual(
                answer.root.children[0]!.children.map((node) => [node.name, node.children]),
                [
                  [{ _tag: "Accessible", value: "hELLO", fieldContent: true }, []],
                  [{ _tag: "Accessible", value: "lAb", fieldContent: true }, []],
                  [{ _tag: "Accessible", value: "aBcD", fieldContent: true }, []],
                  // Only an editable node says its name is its text
                  [{ _tag: "Accessible", value: "eDited", from: "text", fieldContent: true }, []]
                ]
              )
              // Outside a select, the option is no field, but the editor inside it is
              assert.deepStrictEqual(answer.root.children[1]!.name, {
                _tag: "Accessible",
                value: "aB secret",
                fieldContent: true
              })
            }),
          timeout
        )

        it.effect(
          "what renders nothing separates nothing in a name, and a rendered wbr does",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<h1 data-t>one<span style="display:none"> </span>two</h1>
<h1 data-t>one<div hidden>x</div>two</h1>
<h1 data-t>one<br style="display:none">two</h1>
<h1 data-t>one<br aria-hidden=true>two</h1>
<h1 data-t>one<br style="visibility:hidden">two</h1>
<h1 data-t>one<span style="display:inline-block" aria-hidden=true>x</span>two</h1>
<h1 data-t>one<span style="float:left;visibility:hidden">x</span>two</h1>
<h1 data-t>one<span style="position:absolute" aria-hidden=true>x</span>two</h1>
<h1 data-t>one<span style="display:inline-block"></span>two</h1>
<h1 data-t>one<span style="display:inline-block"> <!--c--><b hidden>x</b></span>two</h1>
<h1 data-t>one<div aria-hidden=true>x</div>two</h1>
<h1 data-t>one<div></div>two</h1>
<h1 data-t>one<span style="position:absolute"></span>two</h1>
<h1 data-t>one<span style="float:left"></span>two</h1>
<h1 data-t>one<wbr>two</h1>
<h1 data-t>one<wbr style="display:none">two</h1>
<h1 data-t>one<wbr style="display:contents">two</h1>
<h1 data-t>one<wbr style="visibility:hidden">two</h1>
<h1 data-t>one<wbr aria-hidden=true>two</h1>
<h1 data-t>one<br>two</h1>
<h1 data-t><a href=x>one<br></a><a href=x>two</a></h1>
<h1 data-t>one<strong><br>two</strong></h1>
<h1 data-t>one<em>x<br></em>two</h1>
<h1 data-t><strong>one<br style="display:contents"></strong>two</h1>
<h1 data-t>one<br inert>three</h1>
<h1 data-t>one<br role=none>three</h1>
<h1 data-t>one<wbr aria-hidden=TRUE>three</h1>
<h1 data-t>one<span aria-hidden=true><span style="display:block">x</span></span>three</h1>
<h1 data-t>one<i style="display:inline-block" id=icon></i>three</h1>
<h1 data-t>one<i style="display:inline-block" role=presentation></i>three</h1>
<h1 data-t>one<span style="display:inline-block"><svg aria-hidden=true><path d="M0 0h5v5z"/></svg></span>three</h1>
<h1 data-t>one<span style="display:inline-block"><b></b></span>two</h1>
<h1 data-t>one<i style="display:inline-block"><b aria-hidden=true>x</b></i>two</h1>
<h1 data-t>one<wbr inert>two</h1>
<h1 data-t>one<wbr role=none>two</h1>
<h1 data-t>one<svg inert><path d="M0 0h5v5z"/></svg>two</h1>
<button data-t><span>Cart</span><span style="display:inline-block"><svg aria-hidden=true width=10 height=10><path d="M0 0h5v5z"/></svg></span><span>3</span></button>
<button data-t>Cart<span style="display:inline-block"><svg aria-hidden=true width=10 height=10><path d="M0 0h5v5z"/></svg></span><span style="display:inline-block"><svg aria-hidden=true width=10 height=10><path d="M0 0h5v5z"/></svg></span>3</button>
<button data-t><span aria-labelledby=price>$</span>10<span id=price aria-hidden=true style="display:inline-block">USD</span>.00</button>
<h1 data-t>one<span style="display:inline-block"></span>two<br hidden></h1>
<h1 data-t>one<span style="display:inline-block" role=none></span>two<b></b></h1>
<h1 data-t><span class=host data-s="one<slot><!--c--></slot>two"></span></h1>
<script>
for (const e of document.querySelectorAll(".host")) e.attachShadow({ mode: "open" }).innerHTML = e.dataset.s
</script>`
              )
              assert.deepStrictEqual(namesOf(yield* send(marked)), [
                "onetwo",
                "onetwo",
                "onetwo",
                "onetwo",
                "onetwo",
                "onetwo",
                "onetwo",
                "onetwo",
                "onetwo",
                "onetwo",
                "one two",
                "one two",
                "one two",
                "one two",
                "one two",
                "onetwo",
                "onetwo",
                "onetwo",
                "onetwo",
                "one two",
                "one two",
                "one two",
                "onex two",
                "onetwo",
                "onethree",
                "onethree",
                "onethree",
                "one three",
                "one three",
                "onethree",
                "onethree",
                "onetwo",
                "one two",
                "one two",
                "one two",
                "one two",
                "Cart 3",
                "Cart 3",
                "USD 10.00",
                "one two",
                "onetwo",
                "one two"
              ])
            }),
          timeout
        )

        it.effect(
          "a name separates a child with no box of its own, one named by an attribute, and a control",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<style>
#alt { content: url(data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=) / "two" }
</style>
<h1 data-t>one<span style="display:contents">two</span>three</h1>
<h1 data-t>one<span style="display:contents"></span>two</h1>
<h1 data-t>one<img alt="" src="data:,">two</h1>
<h1 data-t>one<img src="data:,">two</h1>
<h1 data-t>one<img alt=two src="data:,">three</h1>
<h1 data-t>one<b aria-label=two>x</b>three</h1>
<h1 data-t>one<b aria-labelledby=z>x</b>three</h1><i id=z hidden>two</i>
<h1 data-t>one<svg width=5 height=5><title>two</title></svg>three</h1>
<h1 data-t>one<span id=alt>q</span>three</h1>
<h1 data-t>one<span role=button>two</span>three</h1>
<h1 data-t>one<span role=checkbox>two</span>three</h1>
<h1 data-t>one<a href=x>two</a>three</h1>
<h1 data-t>one<span></span>two</h1>
<h1 data-t>one<em>x </em>two</h1>
<h1 data-t>one<svg width=5 height=5><path d="M0 0h5v5z"/></svg>two</h1>
<h1 data-t>one<svg role=img></svg>two</h1>
<h1 data-t>one<svg width=5 height=5></svg>two</h1>
<h1 data-t>one<svg aria-hidden=true><path d="M0 0h5v5z"/></svg>two</h1>
<h1 data-t>one<iframe></iframe>two</h1>
<h1 data-t>one<canvas>fb</canvas>two</h1>
<h1 data-t>one<canvas></canvas>two</h1>
<h1 data-t>one<object></object>two</h1>
<h1 data-t>one<embed type="text/html">two</h1>
<h1 data-t>one<embed>two</h1>
<h1 data-t>one<output>x</output>two</h1>
<h1 data-t aria-owns=o1>one</h1><span id=o1>two</span>
<div role=button data-t aria-owns="o2 o3">one</div><span id=o2>two</span><span id=o3>three</span>
<div><span role=button data-t aria-owns=o4>one</span><span id=o4>two</span></div>
<h1 data-t>one<img role=presentation src="data:,">three</h1>
<h1 data-t>one<img inert src="data:,">three</h1>
<h1 data-t>one<svg role="presentation" width=10 height=10><path d="M0 0h5v5z"/></svg>three</h1>`
              )
              assert.deepStrictEqual(namesOf(yield* send(marked)), [
                "one two three",
                "one two",
                "onetwo",
                "one two",
                "one two three",
                "one two three",
                "one two three",
                "one two three",
                "one two three",
                "one two three",
                "one two three",
                "onetwothree",
                "onetwo",
                "onex two",
                "one two",
                "one two",
                "onetwo",
                "onetwo",
                "one two",
                "one fb two",
                "onetwo",
                "one two",
                "one two",
                "onetwo",
                "one two",
                "one two",
                "one twothree",
                "onetwo",
                "onethree",
                "onethree",
                "onethree"
              ])
            }),
          timeout
        )

        it.effect(
          "a name's inline element holds the spaces at its ends, and a pseudo-element's box is spaced inside it",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<style>
.ibb::before { content: "hel"; display: inline-block }
.fb::before { content: "hel"; float: left }
.ab::before { content: "hel"; position: absolute }
.iba::after { content: "hel"; display: inline-block }
.aa::after { content: "hel"; position: absolute }
.bb::before { content: "hel"; display: block }
.ebb::before { content: ""; display: inline-block }
#alt { content: url(data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=) / "two" }
</style>
<h1 data-t>zero<span class=ibb>two</span>three</h1>
<h1 data-t>zero<span class=fb>two</span>three</h1>
<h1 data-t>zero<span class=ab>two</span>three</h1>
<h1 data-t>zero<span class=iba>two</span>three</h1>
<h1 data-t>zero<span class=aa>two</span>three</h1>
<h1 data-t>zero<span class=bb>two</span>three</h1>
<h1 data-t>zero<span class=ebb>two</span>three</h1>
<h1 data-t>one<strong><img alt=two src="data:,"></strong>three</h1>
<h1 data-t>one<b><img alt=two src="data:,"></b>three</h1>
<h1 data-t>one<span><img alt=two src="data:,"></span>three</h1>
<h1 data-t>one<span id=x><img alt=two src="data:,"></span>three</h1>
<h1 data-t>one<span title=x><img alt=two src="data:,"></span>three</h1>
<h1 data-t>one<span aria-hidden=false><img alt=two src="data:,"></span>three</h1>
<h1 data-t>one<span tabindex=0><img alt=two src="data:,"></span>three</h1>
<h1 data-t>one<span role=none><img alt=two src="data:,"></span>three</h1>
<h1 data-t>one<a><img alt=two src="data:,"></a>three</h1>
<h1 data-t>zero<strong><div>one</div>two</strong>three</h1>
<h1 data-t>zero<b><div>one</div>two</b>three</h1>
<h1 data-t>zero<b id=y>one<div aria-hidden=true>x</div>two</b>three</h1>
<h1 data-t>Cart<a href=x>x<i style="display:inline-block">3</i></a>items</h1>
<h1 data-t>one<span role=presentation tabindex=0><img src="data:," alt=two></span>three</h1>`
              )
              assert.deepStrictEqual(namesOf(yield* send(marked)), [
                "zerohel twothree",
                "zerohel twothree",
                "zerohel twothree",
                "zerotwo helthree",
                "zerotwo helthree",
                "zerohel two three",
                "zerotwothree",
                "onetwothree",
                "one two three",
                "one two three",
                "onetwothree",
                "onetwothree",
                "onetwothree",
                "onetwothree",
                "one two three",
                "one two three",
                "zeroone two three",
                "zero one twothree",
                "zeroone two three",
                "Cartx 3items",
                "onetwothree"
              ])
            }),
          timeout
        )

        it.effect("a name separates a shadow tree's slots that hold something", () =>
          Effect.gen(function*() {
            const { send } = yield* open(
              backend,
              `<h1 data-t><span class=host data-s="hel<slot></slot> world">lo </span></h1>
<h1 data-t><span class=host data-s="one<slot></slot>two"></span></h1>
<h1 data-t><span class=host data-s="one<slot style='display:none'></slot>two">x</span></h1>
<h1 data-t><span class=host data-s="one<span><slot></slot></span>three">two</span></h1>
<h1 data-t><span class=host data-s="<b><img alt=two src='data:,'></b>"></span>three</h1>
<h1 data-t>one<s><img alt=two src="data:,"></s>three</h1>
<h1 data-t>one<dfn><img alt=two src="data:,"></dfn>three</h1>
<h1 data-t>one<a name=x><img alt=two src="data:,"></a>three</h1>
<h1 data-t>one<strong><math><mi>x</mi></math></strong>two</h1>
<label for=q1>one<b><img alt=two src="data:,"></b>three</label><input data-t id=q1>
<label for=q2>one<span><img alt=two src="data:,"></span>three</label><input data-t id=q2>
<h1 data-t><span class=host data-s="Cart<slot></slot>3"><span hidden>New</span></span></h1>
<x-cart></x-cart>
<script>
for (const e of document.querySelectorAll(".host")) e.attachShadow({ mode: "open" }).innerHTML = e.dataset.s
const cart = document.querySelector("x-cart").attachShadow({ mode: "open" })
cart.innerHTML = '<x-badge><slot name="icon" slot="icon"></slot></x-badge>'
cart.querySelector("x-badge").attachShadow({ mode: "open" }).innerHTML = '<button data-t>Cart<slot name="icon"></slot>3</button>'
</script>`
            )
            assert.deepStrictEqual(namesOf(yield* send(marked)), [
              "hel lo world",
              "onetwo",
              "onetwo",
              "onetwothree",
              "twothree",
              "onetwothree",
              "onetwothree",
              "onetwothree",
              "onetwo",
              "onetwothree",
              "one two three",
              "Cart 3",
              "Cart 3"
            ])
          }), timeout)

        it.effect(
          "names follow layout boundaries, nested slot styles, and the rendered language",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<meta http-equiv="content-language" content="tr">
<style>
.c { text-transform: capitalize }
.u { text-transform: uppercase }
#image::before { content: url(data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=) / "two" }
#empty-block::before { content: ""; display: block }
#empty-float::before { content: ""; float: left }
#generated-block::before { display: block; content: "two" }
#decimal::after { content: counter(n) / "item" }
#letter::after { content: counter(n, lower-alpha) }
#digit::after { content: counter(n, thai) }
#mark::after { content: counter(n, hiragana) }
#unknown::after { content: counter(n, unknown) }
#counters::after { content: counters(n, ", ", hiragana) }
#escaped-counter::before { content: counter(n\\,m, hiragana) }
#quote::after { content: "x" no-open-quote }
#escaped-alt::after { content: counter(n\\"m) / "item" }
#none::after { content: "x"; content: "x" counter(n, none) }
.blk::after, .blkb::before { content: "word"; display: block }
.cnt::after { content: counter(n); display: block }
</style>
<button data-t class="c">one<span style="display:contents"><span style="display:block">two</span></span>three</button>
<button data-t class="c">one<span style="display:inline-block"><div>two</div><!--comment--></span>three</button>
<button data-t class="c">one<span style="position:absolute">two</span>three</button>
<button data-t class="c">one<span style="float:left">two</span>three</button>
<button data-t class="c">one<span style="position:absolute">two<div>x</div></span>three</button>
<button data-t class="c">one<span style="display:inline-block"><div>two</div> </span>three</button>
<button data-t class="c">one<span> </span>two</button>
<button data-t class="c">one<span><span>two </span></span>three</button>
<button data-t class="c">one<span><i style="display:inline-block">two<span> </span></i></span>three</button>
<button data-t class="c">one<span><i style="display:inline-block"><div>two</div><span></span></i></span>three</button>
<button data-t class="c">one<span><i style="display:inline-block">two<!--c--> </i></span>three</button>
<button data-t class="c">one<span><i style="display:inline-block">first <b style="float:left">two</b> </i></span>three</button>
<button data-t class="c">one<span><i id="generated-block" style="display:inline-block"> </i></span>three</button>
<button data-t class="c">one<i id="empty-block" style="position:absolute"> </i>three</button>
<button data-t class="c">one<i id="empty-float" style="position:absolute"> </i>three</button>
<button data-t class="c">one<span><b style="display:inline-block">first<!--c--> <b style="float:left">two</b> </b></span>three</button>
<button data-t class="c" style="counter-reset:n 2" aria-labelledby="after-decimal"><span id="decimal"></span><span id="after-decimal">three</span></button>
<button data-t class="c" style="counter-reset:n 2" aria-labelledby="after-letter"><span id="letter"></span><span id="after-letter">'three</span></button>
<button data-t class="c" style="counter-reset:n 2" aria-labelledby="after-digit"><span id="digit"></span><span id="after-digit">'three</span></button>
<button data-t class="c" style="counter-reset:n 2" aria-labelledby="after-mark"><span id="mark"></span><span id="after-mark">three</span></button>
<button data-t class="c" style="counter-reset:n 2" aria-labelledby="after-unknown"><span id="unknown"></span><span id="after-unknown">three</span></button>
<button data-t class="c" style="counter-reset:n 2" aria-labelledby="after-counters"><span id="counters"></span><span id="after-counters">three</span></button>
<button data-t class="c" style="counter-reset:n\\,m 2" aria-labelledby="after-escaped"><span id="escaped-counter"></span><span id="after-escaped">three</span></button>
<button data-t class="c" style="counter-reset:n 2" aria-labelledby="after-quote"><span id="quote"></span><span id="after-quote">three</span></button>
<button data-t class="c" style="counter-reset:n 2" aria-labelledby="after-none"><span id="none"></span><span id="after-none">three</span></button>
<button data-t id="escaped-alt"></button>
<button data-t class="c" aria-labelledby="end">one<span id="image"></span><span id="end">three</span></button>
<button data-t><span id="host"></span></button>
<script>
document.getElementById("host").attachShadow({ mode: "open" }).innerHTML =
  '<slot style="text-transform:lowercase"><slot style="text-transform:uppercase">aBc</slot></slot>'
</script>
<button data-t class="u">i</button>
<button data-t class="c">one<span><b style="display:block">word</b></span>two</button>
<button data-t class="c">one<span><b style="display:block">word</b> </span>two</button>
<button data-t class="c">one<span style="white-space:pre"><b style="display:block">word</b> </span>two</button>
<button data-t class="c">one<span class="blkb" style="white-space:pre"> </span>two</button>
<button data-t class="c">one<span style="display:inline-block;white-space:pre"><b style="display:block">word</b> </span>two</button>
<button data-t class="c">one<span style="display:inline-flex;white-space:pre"><b>word</b> </span>two</button>
<button data-t class="c"><div>one<span><div>word</div></span>two</div></button>
<button data-t class="c"><span>one<b style="display:block">word</b>two</span></button>
<button data-t class="c">one<span><u style="display:contents"><b style="display:block">word</b></u></span>two</button>
<button data-t class="c">one<span class="blk"></span>two</button>
<button data-t class="c"><span class="blkb">two</span></button>
<button data-t class="c">one<span><u class="blk" style="display:contents"></u></span>two</button>
<button data-t class="c">one <span class="cnt"></span>two</button>
<button data-t class="c">one<span>word<b style="display:block"></b></span>two</button>
<button data-t class="c">one<b style="display:block">word</b>two</button>
<button data-t class="c"><span style="display:inline-block">one<b style="display:block">word</b>two</span></button>
<button data-t class="c"><ruby>one<b style="display:block">word</b>two</ruby></button>
<button data-t class="c">one<ruby>two</ruby></button>
<button data-t class="c">one<span style="display:inline list-item">two</span></button>`
              )
              assert.deepStrictEqual(namesOf(yield* send(marked)), [
                "One Two Three",
                "One Two three",
                "One two three",
                "One Two three",
                "One Two X three",
                "One Two three",
                "One Two",
                "Onetwo Three",
                "One Two Three",
                "One Two Three",
                "One Two Three",
                "One First Two three",
                "One Two three",
                "One Three",
                "One Three",
                "One First Two three",
                "three",
                "'three",
                "'Three",
                "Three",
                "three",
                "Three",
                "Three",
                "three",
                "three",
                "item",
                "Three",
                "ABC",
                "İ",
                "One Word two",
                "One Word two",
                "One Word Two",
                "OneWord Two",
                "One Word Two",
                "One Word two",
                "One Word two",
                "One Word two",
                "One Word two",
                "OneWord two",
                "Word two",
                "One Word two",
                "One two",
                "Oneword Two",
                "One Word Two",
                "One Word Two",
                "One Word two",
                "Onetwo",
                "Onetwo"
              ])
            }),
          timeout
        )

        it.effect(
          "snapshots and name assertions use the exposed name for editable paragraphs",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<div contenteditable><div id="nested" contenteditable role="paragraph" title="Tip">Value</div>
</div>
<img id="image" contenteditable role="paragraph" alt="Alt" aria-placeholder="Hint"
src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==">`
              )
              const names = []
              for (const [selector, expected] of [["#nested", ""], ["#image", "Hint"]] as const) {
                const steps = [{ _tag: "Css", selector }] as const
                const snapshot = yield* send({ op: "snapshot", steps, interactivity: false, depth: null })
                assert(snapshot._tag === "Snapshot")
                const check = yield* send({
                  op: "expect",
                  steps,
                  cap: 0,
                  expectation: { _tag: "AccessibleName", expected: text(expected, true), ignoreCase: false }
                })
                assert(check._tag === "Expected")
                names.push([snapshot.root.name._tag === "None" ? "" : snapshot.root.name.value, check.observed])
              }
              assert.deepStrictEqual(names, [["", ""], ["Hint", "Hint"]])
            }),
          timeout
        )

        it.effect(
          "an implicit generic role takes an author's name, and an explicit one doesn't",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<span id="label">Labelled</span><a data-t aria-label="Label"></a><a data-t title="Title"></a><a data-t aria-labelledby="label"></a>
<div data-t role="associationlist" aria-label="Unknown"></div><div data-t role="generic" aria-label="Explicit"></div><div data-t>text</div>
<div data-t role="none" aria-label="Conflict"></div><div data-t role="none" aria-roledescription="thing"></div>`
              )
              const response = yield* send(marked)
              assert(response._tag === "Roles", JSON.stringify(response))
              assert.deepStrictEqual(response.roles.map((each) => [each.role, each.name]), [
                ["generic", "Label"],
                ["generic", "Title"],
                ["generic", "Labelled"],
                ["generic", "Unknown"],
                ["generic", ""],
                ["generic", ""],
                ["generic", "Conflict"],
                ["generic", ""]
              ])
            }),
          timeout
        )

        it.effect(
          "role=none is ignored only where focus goes: in an editor, its editing host",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<div contenteditable><p data-t role="none">a</p><p data-t contenteditable role="none">b</p>
<svg><foreignObject><p data-t contenteditable role="none">c</p></foreignObject></svg><a data-t href="#a" role="none">d</a>
<svg><a data-t href="#chart" role="none"><text y="20">Chart</text></a></svg>
<img data-t alt=""><ul role="none"><li data-t>e</li></ul>
<span contenteditable="false"><a data-t href="#f" role="none">f</a><p data-t contenteditable role="none">g</p></span>
<div><template shadowrootmode="open"><p data-t contenteditable role="none">h</p></template></div></div>
<div contenteditable><div><template shadowrootmode="open"><slot></slot></template><p data-t role="none">i</p></div></div>
<div data-t contenteditable role="none">j</div><a data-t href="#k" contenteditable role="none">k</a>
<details data-t role="none"><summary>l</summary></details>
<svg><a data-t href="#chart" role="none"><text y="20">Chart</text></a></svg>`
              )
              assert.deepStrictEqual(rolesOf(yield* send(marked)), [
                "none",
                "none",
                "none",
                "none",
                "none",
                "presentation",
                "none",
                "link",
                "paragraph",
                "paragraph",
                "none",
                "generic",
                "link",
                "none",
                "link"
              ])
            }),
          timeout
        )

        it.effect("in design mode, the document is the editing host that takes focus", () =>
          Effect.gen(function*() {
            const { send } = yield* open(
              backend,
              `<body data-t role="none"><p data-t role="none">a</p><p data-t contenteditable role="none">b</p>
<a data-t href="#c" role="none">c</a><svg><a data-t href="#chart" role="none"><text y="20">Chart</text></a></svg><img data-t alt=""><ul role="none"><li data-t>d</li></ul>
<div contenteditable="false"><a data-t href="#e" role="none">e</a><p data-t contenteditable role="none">f</p></div>`,
              `() => { document.designMode = "on" }`
            )
            // The body keeps its own implicit role, which is none at all
            assert.deepStrictEqual(rolesOf(yield* send(marked)), [
              null,
              "none",
              "none",
              "none",
              "none",
              "presentation",
              "none",
              "link",
              "paragraph"
            ])
          }), timeout)

        it.effect(
          "an element that lists itself in aria-labelledby gives its own label there",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<span id="file">Documentation.pdf</span><button data-t id="self" aria-label="Delete" aria-labelledby="self file">x</button>
<input data-t id="search" value="typed" aria-label="Search" aria-labelledby="search">`
              )
              assert.deepStrictEqual(namesOf(yield* send(marked)), ["Delete Documentation.pdf", "Search"])
            }),
          timeout
        )

        it.effect("ID reference lists split on ASCII whitespace only", () =>
          Effect.gen(function*() {
            const { send } = yield* open(
              backend,
              `<span id="for&nbsp;save">Label</span><button data-t id="save" aria-labelledby="for&nbsp;save\n\tsave">More</button>`
            )
            assert.deepStrictEqual(namesOf(yield* send(marked)), ["Label More"])
          }), timeout)

        it.effect(
          "an image input is named by its label, then alt, value and title, then Submit",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<label for="flag">States</label><input data-t id="flag" type="image" alt="Flag">
<input data-t type="image" alt="Go" value="Send" title="Tip">
<input data-t type="image" value="Send" title="Tip">
<input data-t type="image" title="Tip">
<input data-t type="image">
<input data-t type="submit" title="Tip">`
              )
              assert.deepStrictEqual(namesOf(yield* send(marked)), ["States", "Go", "Send", "Tip", "Submit", "Submit"])
            }),
          timeout
        )

        it.effect(
          "button-like inputs use their associated label before their value or default",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<label for="send">Send form</label><input data-t id="send" type="submit" value="Go">
<label for="clear">Clear form</label><input data-t id="clear" type="reset">
<label for="run">Run action</label><input data-t id="run" type="button" value="Go">`
              )
              assert.deepStrictEqual(namesOf(yield* send(marked)), ["Send form", "Clear form", "Run action"])
            }),
          timeout
        )

        it.effect(
          "an empty label blocks only a field's placeholders; a blank legend or reference leaves the title",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<label for="hint"></label><input data-t id="hint" placeholder="P">
<label for="aria"> </label><textarea data-t id="aria" aria-placeholder="H"></textarea>
<label><input data-t placeholder="P"></label>
<label for="titled"></label><input data-t id="titled" title="T" placeholder="P">
<label for="button"></label><button data-t id="button" title="T">Go</button>
<fieldset data-t title="T"><legend></legend></fieldset>
<label title="Tip"><svg></svg> <input data-t placeholder="P"></label>
<div data-t role="group" aria-labelledby="blank"></div><div id="blank" title="Tip"><div></div></div>
<div data-t role="group" aria-labelledby="spaced"></div><div id="spaced">Read<span title="Tip"> </span>More</div>
<div data-t role="button" id="self" aria-labelledby="self other" title="T"> </div><span id="other">Other</span>`
              )
              assert.deepStrictEqual(namesOf(yield* send(marked)), [
                "",
                "",
                "",
                "T",
                "Go",
                "T",
                "Tip",
                "Tip",
                "Read More",
                "T Other"
              ])
            }),
          timeout
        )

        it.effect(
          "an image input ignores placeholder when falling back to its default name",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(backend, `<input data-t type="image" placeholder="Wrong">`)
              assert.deepStrictEqual(namesOf(yield* send(marked)), ["Submit"])
            }),
          timeout
        )

        it.effect(
          "a button-like input's empty value gives way to its title, not a default; a blank one names it",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<input data-t type="submit" value=" " title="Send form">
<input data-t type="reset" value="" title="Clear form">
<input data-t type="image" value="" title="Search">
<input data-t type="submit" value="">
<input data-t type="image" value="">
<div data-t role="group" aria-labelledby="referenced"></div>
<input type="submit" id="referenced" value="" title="Apply">`
              )
              const names = namesOf(yield* send(marked))
              // A title that names the input doesn't describe it too
              const described = count(
                yield* send({ op: "count", steps: [{ ...role("button"), description: text("Clear form", true) }] })
              )
              assert.deepStrictEqual(
                { names, described },
                { names: ["", "Clear form", "Search", "", "", "Apply"], described: 0 }
              )
            }),
          timeout
        )

        it.effect("a summary is named by its content, then its title", () =>
          Effect.gen(function*() {
            const { send } = yield* open(
              backend,
              `<details><summary data-t title="Show shipping">Shipping</summary>Free</details>
<details><summary data-t title="Show returns"></summary>Free</details>`
            )
            assert.deepStrictEqual(namesOf(yield* send(marked)), ["Shipping", "Show returns"])
          }), timeout)

        it.effect(
          "a table's caption replaces its summary, and an empty one, as a figcaption, leaves the title",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<table data-t summary="Totals" title="Tip"><caption>Sales</caption><tr><td>1</td></tr></table>
<table data-t summary="Totals" title="Tip"><caption></caption><tr><td>1</td></tr></table>
<table data-t title="Tip"><caption> </caption><tr><td>1</td></tr></table>
<table data-t summary="Totals"><caption></caption><tr><td>1</td></tr></table>
<table data-t summary="Totals" title="Tip"><tr><td>1</td></tr></table>
<figure data-t title="Tip"><figcaption></figcaption>Chart</figure>
<figure data-t title="Tip">Chart</figure>
<div data-t role="group" aria-labelledby="referenced"></div>
<table id="referenced" title="Tip"><caption></caption><tr><td>2</td></tr></table>
<div data-t role="group" aria-labelledby="empty"></div>
<table id="empty" title="Tip"><caption></caption></table>
<div data-t role="button">Read <table title="Tip"><caption></caption><tr><td>Two</td></tr></table></div>
<div data-t role="button">Read <table><caption></caption><tr><td>Two</td></tr></table></div>
<div data-t role="button">Read <table title="Tip"><tr><td>Two</td></tr></table></div>
<label>Read <table title="Tip"><caption></caption><tr><td>Two</td></tr></table><input data-t type="checkbox"></label>
<div data-t role="button">Read <table role="none" title="Tip"><caption></caption><tr><td>Two</td></tr></table></div>
<div data-t role="group" aria-labelledby="wrapper"></div>
<div id="wrapper">Read <table><caption></caption><tr><td>Two</td></tr></table></div>
<button data-t aria-labelledby="fields"></button>
<fieldset id="fields"><legend>Read <table><caption></caption><tr><td>Two</td></tr></table></legend></fieldset>
<button data-t aria-labelledby="outer"></button>
<table id="outer"><caption>Read <table title="Tip"><caption></caption><tr><td>Two</td></tr></table></caption></table>
<table aria-label="Sales"><caption>Read <table title="Tip"><caption></caption><tr><td>Two</td></tr></table></caption></table>`
              )
              const names = namesOf(yield* send(marked))
              // Only the tables named by their caption or summary are described by their title
              const described = count(
                yield* send({ op: "count", steps: [{ ...role("table"), description: text("Tip", true) }] })
              )
              // A caption that didn't name its table describes it, and is read as a native caption there too
              const describedByCaption = count(
                yield* send({ op: "count", steps: [{ ...role("table"), description: text("Read Tip", true) }] })
              )
              assert.deepStrictEqual(
                { names, described, describedByCaption },
                {
                  names: [
                    "Sales",
                    "Tip",
                    "Tip",
                    "",
                    "Totals",
                    "Tip",
                    "Tip",
                    "2",
                    "Tip",
                    "Read Tip",
                    "Read",
                    "Read Two",
                    "Read Tip",
                    "Read Two",
                    "Read Two",
                    "Read",
                    "Read Tip"
                  ],
                  described: 2,
                  describedByCaption: 1
                }
              )
            }),
          timeout
        )

        it.effect(
          "an SVG element is named by its title child, and an SVG link by xlink:title",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<svg><g data-t><title>Chart</title><circle r="1"></circle></g><a data-t href="#" xlink:title="Home"><text>x</text></a></svg>`
              )
              assert.deepStrictEqual(namesOf(yield* send(marked)), ["Chart", "Home"])
            }),
          timeout
        )

        it.effect("an SVG a with href or xlink:href is a link, named by its content", () =>
          Effect.gen(function*() {
            const svgLink = (attributes: string) => `<svg><a data-t ${attributes}><text>word</text></a></svg>`
            const { send } = yield* open(
              backend,
              [
                svgLink(`xlink:href="#"`),
                svgLink(`xlink:href=""`),
                svgLink(`href="#"`),
                svgLink(`href="#" xlink:href="#"`),
                svgLink(""),
                `<a data-t xlink:href="#">word</a>`,
                // A link takes focus outside an editor, which cancels a presentation role on it
                svgLink(`xlink:href="#" role="none"`),
                `<div contenteditable>${svgLink(`xlink:href="#" role="none"`)}</div>`
              ].join("")
            )
            const response = yield* send(marked)
            assert(response._tag === "Roles", JSON.stringify(response))
            assert.deepStrictEqual(response.roles, [
              { role: "link", name: "word" },
              { role: "link", name: "word" },
              { role: "link", name: "word" },
              { role: "link", name: "word" },
              { role: "generic", name: "" },
              { role: "generic", name: "" },
              { role: "link", name: "word" },
              { role: "none", name: "" }
            ])
          }), timeout)

        it.effect(
          "text drawn in an svg names the element around it, unless the svg is marked as an image",
          () =>
            Effect.gen(function*() {
              const text = "<text>word</text>"
              const button = (content: string) => `<button data-t>${content}</button>`
              const svg = (attributes: string, content = text) => `<svg ${attributes}>${content}</svg>`
              const path = `<path d="M0 0h5v5z"/>`
              const capitalized = (content: string) =>
                `<button data-t style="text-transform: capitalize">${content}</button>`
              const rows: ReadonlyArray<readonly [html: string, name: string]> = [
                [button(svg("")), "word"],
                [`<div role="listbox"><div data-t role="option">${svg("")}</div></div>`, "word"],
                [button(`one${svg("")}two`), "one word two"],
                [button(svg(`role="presentation"`)), "word"],
                [button(svg(`aria-hidden="true"`)), ""],
                [button(svg(`role="img"`)), ""],
                [button(svg(`role="image"`)), ""],
                [button(svg(`role="Graphics-Document"`)), ""],
                [button(svg(`role="foo graphics-symbol"`)), ""],
                [button(`one${svg(`role="comment image"`)}two`), "one two"],
                [button(`one${svg(`role="graphics-object image"`)}two`), "one word two"],
                [button(svg(`role="graphics-document"`, `<title>tip</title>${text}`)), "tip"],
                [button(svg("", `<g role="graphics-symbol">${text}</g>`)), ""],
                [button(`<span role="image">word</span>`), ""],
                [button(svg("", `<title>tip</title>${text}`)), "tip"],
                [button(svg("", `<title></title>${text}`)), "word"],
                [button(`one${svg("", `<title> </title>${text}`)}two`), "one two"],
                [button(svg(`title="attr"`)), "word"],
                [button(svg(`title="attr"`, "<text></text>")), "attr"],
                [button(svg(`title="attr"`, `<text aria-hidden="true">word</text>`)), "attr"],
                [button(svg(`role="graphics-symbol button"`)), ""],
                [button(`<span role="image link">word</span>`), ""],
                [`<div data-t role="button">one<h3 role="graphics-document">word</h3>two</div>`, "one two"],
                // A blank svg goes on to its title attribute, as an icon's markup on several lines has it
                [button(svg(`title="attr"`, `\n  ${path}\n`)), "attr"],
                [button(`one${svg(`title="attr"`, ` ${path} `)}two`), "one attr two"],
                [button(svg("", `<g title="attr"><text></text></g>`)), "attr"],
                [button(`one${svg("", `<text title="attr"> </text>`)}two`), "one two"],
                [button(`one${svg("", `<text><tspan title="attr"></tspan></text>`)}two`), "one two"],
                // Inside another element's name, a title attribute counts on SVG that draws something other than text, or
                // that has a role or takes focus, and through a reference on any
                [button(svg(`title="outer"`, `<text title="attr"></text>`)), "outer"],
                [button(svg("", `<text>word<tspan title="attr"></tspan>more</text>`)), "wordmore"],
                [button(`one${svg("", `<text><a title="attr"></a></text>`)}two`), "one two"],
                [button(`one${svg("", `<text><a href="#" title="attr"></a></text>`)}two`), "one attr two"],
                [button(`one${svg("", `<a xlink:href="#" role="none" title="attr"></a>`)}two`), "one attr two"],
                // A link in a text counts inside an editor too, where it takes no focus
                [
                  `<div contenteditable>${
                    button(`one${svg("", `<text><a href="#" title="attr"></a></text>`)}two`)
                  }</div>`,
                  "one attr two"
                ],
                [
                  `<div contenteditable>${
                    button(`one${svg("", `<text><a xlink:href="#" title="attr"></a></text>`)}two`)
                  }</div>`,
                  "one attr two"
                ],
                // Inside an editor a link takes no focus, so a role that can't be named leaves its title out
                [
                  `<div contenteditable>${
                    button(`one${svg("", `<text><a xlink:href="#" role="strong" title="attr"></a></text>`)}two`)
                  }</div>`,
                  "one two"
                ],
                [button(`one${svg("", `<text role="img" title="attr"></text>`)}two`), "one attr two"],
                [button(`one${svg("", `<text tabindex="0" title="attr"></text>`)}two`), "one attr two"],
                [button(`one${svg("", `<defs title="attr"></defs>`)}two`), "one two"],
                [
                  `<span id="r">one${svg("", `<text title="attr"></text>`)}two</span>` +
                  `<button data-t aria-labelledby="r"></button>`,
                  "one attr two"
                ],
                [
                  `<label for="f">one${svg("", `<text title="attr"></text>`)}two</label><input data-t id="f">`,
                  "one two"
                ],
                [
                  `<label for="xl">one${svg("", `<text><a xlink:href="#" title="attr"></a></text>`)}two</label>` +
                  `<input data-t id="xl">`,
                  "one attr two"
                ],
                [
                  `<label for="gs">one${svg("", `<text role="graphics-symbol" title="attr"></text>`)}two</label>` +
                  `<input data-t id="gs">`,
                  "one attr two"
                ],
                [
                  `<label for="fn">one${
                    svg("", `<text onfocus="1" title="attr"></text>`)
                  }two</label><input data-t id="fn">`,
                  "one attr two"
                ],
                [button(`one${svg("", `<defs tabindex="-1" title="attr"></defs>`)}two`), "one two"],
                [button(`one${svg("", `<text role="strong" title="attr"></text>`)}two`), "one two"],
                [
                  `<button data-t title="bt">${svg(`role="presentation" title="attr"`, "<text></text>")}</button>`,
                  "bt"
                ],
                [
                  button(`one${svg("", `<g role="presentation" aria-live="polite" title="attr"></g>`)}two`),
                  "one attr two"
                ],
                // An image role keeps content out of the element's own name, but not out of a reference to it
                [`<h3 data-t role="image">word</h3>`, ""],
                [svg(`data-t role="image button"`), ""],
                [`<span id="k" role="image">word</span><button data-t aria-labelledby="k"></button>`, "word"],
                [button(svg("", "<text>one</text><text>two</text>")), "one two"],
                [button(svg("", "<text><tspan>one</tspan><tspan>two</tspan></text>")), "onetwo"],
                [
                  button(svg("", `<text>one</text><foreignObject width="9" height="9"><b>two</b></foreignObject>`)),
                  "one two"
                ],
                [button(svg("", `<rect width="5" height="5"><title>tip</title></rect>${text}`)), "tip word"],
                [svg("data-t"), ""],
                [svg(`data-t role="img"`), ""],
                [svg("data-t", `<title>tip</title>${text}`), "tip"],
                [svg(`data-t title="attr"`), "attr"],
                [svg(`data-t title="attr"`, `<title> </title>${text}`), ""],
                // A word ends at each svg text, in an SVG link too, but not between the spans of one
                [capitalized(svg("", "<text>one</text><text>two</text>")), "One Two"],
                [capitalized(svg("", "<a><text>one</text><text>two</text></a>")), "One Two"],
                [capitalized(svg("", "<text><tspan>one</tspan><tspan>two</tspan></text>")), "Onetwo"],
                [capitalized(`<span>one<div>two</div>three${svg("")}</span>`), "One Two three Word"],
                [capitalized(`one${svg(`title="attr"`, ` ${path} `)}two`), "One attr Two"],
                // An svg element draws no generated content, whatever its computed style says, but a foreignObject does
                [button(svg(`class="b"`, path)), ""],
                [button(svg(`class="b" title="attr"`, path)), "attr"],
                [button(`one${svg(`class="b"`)}two`), "one word two"],
                [button(svg(`role="presentation" class="b"`, path)), ""],
                [button(svg("", `<text class="b">word</text>`)), "word"],
                [capitalized(svg("", `<text class="b">word</text>`)), "Word"],
                [
                  button(svg("", `<foreignObject class="b" width="50" height="50"><span>word</span></foreignObject>`)),
                  "Bword"
                ],
                [svg(`data-t role="button" class="b"`), "word"],
                // Read through a hidden reference, where nothing has a box
                [
                  `<div id="hidden" hidden>${svg("", "<text>one</text><text>two</text>")}</div>` +
                  `<button data-t aria-labelledby="hidden"></button>`,
                  "one two"
                ]
              ]
              const { send } = yield* open(
                backend,
                `<style>.b::before { content: "B" }</style>` +
                  rows.map(([html]) => `<div>${html}</div>`).join("")
              )
              const names = namesOf(yield* send(marked))
              assert.deepStrictEqual(
                rows.map(([html], index) => [html, names[index]]),
                rows.map(([html, name]) => [html, name])
              )
            }),
          timeout
        )

        it.effect("a name from content goes by a role that role queries pass over", () =>
          Effect.gen(function*() {
            const button = (content: string) => `<button data-t>one${content}two</button>`
            const span = (role: string, attributes = "") => `<span role="${role}" ${attributes}>word</span>`
            const rows: ReadonlyArray<readonly [html: string, role: string, name: string]> = [
              [button(span("comment")), "button", "onetwo"],
              [`<label for="f">one${span("doc-chapter")}two</label><input data-t id="f">`, "textbox", "onetwo"],
              [button(span("comment button")), "button", "onetwo"],
              [button(span("doc-noteref button")), "button", "onewordtwo"],
              // No browser knows doc-foo, so the next token decides
              [button(span("doc-foo button")), "button", "one word two"],
              [button(span("comment", `title="tip"`)), "button", "one tip two"],
              [button(span("suggestion", `title="tip"`)), "button", "onetwo"],
              [button(`<svg><g role="comment"><text>word</text></g></svg>`), "button", "one two"],
              [button(`<svg role="graphics-symbol"></svg>`), "button", "one two"],
              // A native text field gives its value whatever its role
              [button(`<input role="comment" value="val">`), "button", "one val two"],
              [button(span("comment textbox")), "button", "onetwo"],
              [button(`<input role="comment button" value="val">`), "button", "one val two"],
              [button(`<textarea role="comment slider">val</textarea>`), "button", "one val two"],
              [button(span("suggestion", `tabindex="0" title="tip"`)), "button", "one tip two"],
              [button(`<svg role="comment none"><text>word</text></svg>`), "button", "one two"],
              [button(`<canvas role="comment none"></canvas>`), "button", "one two"],
              [button(`<br role="comment none">`), "button", "one two"],
              [
                button(`<select role="doc-noteref"><option>a</option><option selected>b</option></select>`),
                "button",
                "one two"
              ],
              [
                `<button data-t aria-labelledby="ref"></button>` +
                `<div id="ref">one<select role="comment slider"><option>red</option></select>two</div>`,
                "button",
                "one two"
              ],
              [
                `<button data-t aria-labelledby="box"></button>` +
                `<div id="box">one<span role="comment none" style="display:inline-block"></span>two</div>`,
                "button",
                "one two"
              ],
              [
                `<button data-t aria-labelledby="wrap"></button>` +
                `<div id="wrap">one<span role="comment none"><b aria-label="tag">word</b></span>two</div>`,
                "button",
                "onetagtwo"
              ],
              // An empty text field goes on to its placeholder, and a `select` or `meter` gives none of what it holds
              [button(`<input role="comment" placeholder="hint">`), "button", "one hint two"],
              [button(`<textarea role="combobox">val</textarea>`), "button", "one val two"],
              [button(`<select role="button"><option>a</option></select>`), "button", "one two"],
              [
                `<button data-t aria-labelledby="meter"></button>` +
                `<div id="meter">one<meter role="comment textbox" value="0.5">m</meter>two</div>`,
                "button",
                "one two"
              ],
              // Strider puts no password in a name, so the field keeps its label
              [button(`<input type="password" aria-label="L" value="v">`), "button", "one L two"],
              // A disabled select with a presentation role gives its options
              [
                button(`<select role="none" disabled><option>a</option><option selected>b</option></select>`),
                "button",
                "one a b two"
              ],
              // A progress inside display: none gives what it holds
              [
                `<button data-t aria-labelledby="bar"></button>` +
                `<div id="bar" hidden>one<progress role="button" value="0.5">p</progress>two</div>`,
                "button",
                "one p two"
              ],
              // A hidden reference skips disabled number and search fields with presentation roles
              [
                `<button data-t aria-labelledby="fields"></button>` +
                `<div id="fields" hidden>Order <input type="number" disabled role="none" value="12"> ` +
                `<input type="search" disabled role="presentation" value="tea"> now</div>`,
                "button",
                "Order now"
              ],
              // It reads the text of a text field there
              [
                `<button data-t aria-labelledby="text"></button>` +
                `<div id="text" hidden>one <input disabled role="none" value="tea"> two</div>`,
                "button",
                "one tea two"
              ],
              // A role query passes these roles over
              [`<a href="#x" data-t role="doc-noteref">1</a>`, "link", "1"],
              [`<svg data-t role="comment"><text>word</text></svg>`, "img", ""]
            ]
            const { send } = yield* open(
              backend,
              rows.map(([html]) => `<div>${html}</div>`).join("")
            )
            const response = yield* send(marked)
            assert(response._tag === "Roles", JSON.stringify(response))
            assert.deepStrictEqual(
              rows.map(([html], index) => [html, response.roles[index]?.role, response.roles[index]?.name]),
              rows.map((row) => [...row])
            )
          }), timeout)

        it.effect(
          "an svg use names the element around it from the copy it draws of an element of its own tree",
          () =>
            Effect.gen(function*() {
              const path = `<path d="M0 0h5v5z"/>`
              const tip = `<title>tip</title>${path}`
              const word = "<text>word</text>"
              const symbol = (id: string, content = tip, attributes = "") =>
                `<symbol id="${id}" ${attributes}>${content}</symbol>`
              const sprite = (content: string, hiding = `style="display:none"`) => `<svg ${hiding}>${content}</svg>`
              const use = (id: string, attributes = "", content = "") =>
                `<use href="#${id}" ${attributes}>${content}</use>`
              const icon = (content: string, attributes = "") => `<svg ${attributes}>${content}</svg>`
              const button = (content: string) => `<button data-t>${content}</button>`
              const between = (content: string) => button(`one${icon(content)}two`)
              const shadow = (content: string) => `<span><template shadowrootmode="open">${content}</template></span>`
              const rows: ReadonlyArray<readonly [html: string, name: string]> = [
                [sprite(symbol("a")) + button(icon(use("a"))), "tip"],
                [button(icon(`<use xlink:href="#a"/>`)), "tip"],
                [sprite(symbol("b", word)) + button(icon(use("b"))), "word"],
                [button(icon(use("none", "", "<title>tip</title>"))), "tip"],
                [sprite(symbol("c", tip + word)) + between(use("c")), "one tip two"],
                [sprite(symbol("d", tip, `title="attr"`)) + between(use("d")), "one tip two"],
                [sprite(symbol("e", path, `title="attr"`)) + between(use("e")), "one attr two"],
                [sprite(symbol("f", tip, `aria-label="lab"`)) + between(use("f")), "one lab two"],
                [
                  sprite(symbol(
                    "g",
                    `<title id="gt">Close</title><desc id="gd">window</desc>${path}`,
                    `aria-labelledby="gt gd"`
                  )) + between(use("g")),
                  "one Close window two"
                ],
                // The use's own label comes before the copy, and its title attribute after it
                [between(use("a", `aria-label="lab"`)), "one lab two"],
                [between(use("b", `title="attr"`)), "one word two"],
                [sprite(symbol("h", path)) + between(use("h", `title="attr"`)), "one attr two"],
                [
                  sprite(symbol("la", `<a xlink:href="#" title="attr">${path}</a>`)) + between(use("la")),
                  "one attr two"
                ],
                // What a use draws a copy of
                [sprite(`<defs><g id="i">${tip}</g></defs>`) + between(use("i")), "one tip two"],
                [sprite(`<svg id="j">${word}</svg>`) + between(use("j")), "one word two"],
                [sprite(`<clipPath id="k">${tip}</clipPath>`) + between(use("k")), "one two"],
                [sprite(`<text><tspan id="l">word</tspan></text>`) + between(use("l")), "one two"],
                [between(use("none")), "one two"],
                [between(`<use href="#none" xlink:href="#a"/>`), "one two"],
                [sprite(symbol("é")) + between(use("%C3%A9")), "one tip two"],
                [between(`<use id="own"/>`), "one tip two"],
                // A use of itself, of what it is in, or of a copy it is already in would never end
                [between(use("m", `id="m"`)), "one two"],
                [between(`<g id="n">${word}${use("n")}</g>`), "one word two"],
                [sprite(symbol("o", use("p")) + symbol("p", word + use("o"))) + between(use("o")), "one word two"],
                [sprite(symbol("q", use("a"))) + between(use("q")), "one tip two"],
                [between(use("a") + use("a")), "one tip tip two"],
                [between(`<g id="r">${word}</g>${use("r")}`), "one word word two"],
                // What hides the sprite doesn't hide the copy, and what hides something inside it does
                [sprite(symbol("s"), `aria-hidden="true"`) + button(icon(use("s"))), "tip"],
                [sprite(symbol("t"), `style="visibility:hidden"`) + button(icon(use("t"))), "tip"],
                [`<details><summary></summary>${sprite(symbol("u"), "")}</details>` + button(icon(use("u"))), "tip"],
                [
                  sprite(symbol(
                    "v",
                    `<g aria-hidden="true"><text>no</text></g><g style="display:none"><text>no</text></g>` +
                      `<g style="visibility:hidden"><text>no</text></g>${word}`
                  )) + button(icon(use("v"))),
                  "word"
                ],
                // Unlike Chromium, which reads the copy in a hidden svg
                [button(`${icon(use("a"), `aria-hidden="true"`)} Save`), "Save"],
                [button(`one${icon(use("a"), `role="img"`)}two`), "one two"],
                // A symbol where it's written draws nothing, so only its text counts
                [between(symbol("w")), "one two"],
                [between(symbol("x", word)), "one word two"],
                [between(symbol("y") + use("y")), "one tip two"],
                // A use finds only what is in its own tree
                [button(`one${shadow(sprite(symbol("z")) + icon(use("z")))}two`), "one tip two"],
                [button(`one${shadow(icon(use("a")))}two`), "one two"],
                [button(`one${shadow(sprite(symbol("a", word)) + icon(use("a")))}two`), "one word two"],
                [`<label>${icon(use("a"))}<input data-t></label>`, "tip"],
                [`<span id="ref" hidden>${icon(use("a"))}</span><button data-t aria-labelledby="ref"></button>`, "tip"]
              ]
              const { send } = yield* open(
                backend,
                rows.map(([html]) => `<div>${html}</div>`).join("") +
                  // The document's own address, which only the page can say
                  `<script>document.getElementById("own").setAttribute("href", location.href + "#a")</script>`
              )
              const names = namesOf(yield* send(marked))
              assert.deepStrictEqual(
                rows.map(([html], index) => [html, names[index]]),
                rows.map(([html, name]) => [html, name])
              )
            }),
          timeout
        )

        it.effect("a symbol in a label or reference keeps the names of its contents", () =>
          Effect.gen(function*() {
            const { send } = yield* open(
              backend,
              `<label><svg><symbol><title>tip</title><path/></symbol></svg><input data-t></label>
              <svg id="icon"><symbol><title>tip</title></symbol></svg>
              <button data-t aria-labelledby="icon"></button>
              <div hidden><svg id="text"><symbol><text><tspan aria-label="name">word</tspan></text></symbol></svg></div>
              <button data-t aria-labelledby="text"></button>
              <div hidden><svg id="group"><symbol><g aria-labelledby="title"><text>fallback</text></g>
              <title id="title">title</title></symbol></svg></div>
              <button data-t aria-labelledby="group"></button>`
            )
            assert.deepStrictEqual(namesOf(yield* send(marked)), ["tip", "tip", "name", "title"])
          }), timeout)

        it.effect("a copied svg switch contributes only its first matching branch", () =>
          Effect.gen(function*() {
            const { send } = yield* open(
              backend,
              `<svg style="display:none"><symbol id="icon"><switch>
                <text requiredExtensions="urn:unsupported">unsupported</text>
                <text>first</text><text>second</text>
              </switch></symbol></svg>
              <button data-t><svg><use href="#icon"/></svg></button>`
            )
            assert.deepStrictEqual(namesOf(yield* send(marked)), ["first"])
          }), timeout)

        it.effect("a copied svg switch takes the branch that has no language of its own", () =>
          Effect.gen(function*() {
            const { send } = yield* open(
              backend,
              `<svg style="display:none"><symbol id="icon"><switch>
                <text systemLanguage="fr">non</text><text>yes</text>
              </switch></symbol></svg>
              <button data-t><svg><use href="#icon"/></svg></button>`
            )
            assert.deepStrictEqual(namesOf(yield* send(marked)), ["yes"])
          }), timeout)

        it.effect("a copied svg element keeps an ARIA reference to a title in the copy", () =>
          Effect.gen(function*() {
            const { send } = yield* open(
              backend,
              `<svg style="display:none"><symbol id="icon"><g aria-labelledby="t"><title id="t">Close</title>
              <path/></g></symbol></svg><button data-t><svg><use href="#icon"/></svg></button>`
            )
            assert.deepStrictEqual(namesOf(yield* send(marked)), ["Close"])
          }), timeout)

        it.effect("every svg use written on the page counts, however many", () =>
          Effect.gen(function*() {
            const { send } = yield* open(
              backend,
              `<svg style="display:none"><symbol id="icon"><title>tip</title></symbol></svg>
              <button data-t><svg id="all"></svg></button>
              <script>document.getElementById("all").innerHTML = '<use href="#icon"/>'.repeat(501)</script>`
            )
            assert.deepStrictEqual(namesOf(yield* send(marked)), [Array(501).fill("tip").join(" ")])
          }), timeout)

        it.effect(
          "a copied svg element resolves ARIA references only to elements in the copy",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<span id="outside">outside</span>
              <svg style="display:none">
                <symbol id="a"><g aria-owns="outside"><path/></g></symbol>
                <symbol id="b"><g aria-labelledby="alt"/><defs><text id="alt">alt</text></defs></symbol>
              </svg>
              <button data-t><svg><use href="#a"/></svg></button>
              <button data-t><svg><use href="#b"/></svg></button>`
              )
              assert.deepStrictEqual(namesOf(yield* send(marked)), ["", ""])
            }),
          timeout
        )

        it.effect(
          "a document member shadowed by a named form still identifies a local svg use",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<form name="URL"></form><form name="baseURI"></form>
              <svg style="display:none"><symbol id="icon"><title>tip</title></symbol></svg>
              <button data-t><svg><use id="copy"/></svg></button>
              <script>document.getElementById("copy").setAttribute("href", location.href + "#icon")</script>`
              )
              assert.deepStrictEqual(namesOf(yield* send(marked)), ["tip"])
            }),
          timeout
        )

        it.effect(
          "a missing URL constructor fails only a query that needs to resolve a document address",
          () =>
            Effect.gen(function*() {
              const { send, call } = yield* open(
                backend,
                `<svg style="display:none"><symbol id="icon"><title>tip</title></symbol></svg>
              <button data-t><svg><use href="#icon"/></svg></button>
              <button id="full"><svg><use id="copy"/></svg></button>
              <script>document.getElementById("copy").setAttribute("href", location.href + "#icon")</script>`,
                `() => { Object.defineProperty(globalThis, "URL", { value: undefined, configurable: true }) }`
              )
              assert.deepStrictEqual(namesOf(yield* send(marked)), ["tip"])
              const request: Engine.Request = { op: "role", steps: [{ _tag: "Css", selector: "#full" }] }
              if (backend.name.startsWith("WebKit")) {
                assert.deepStrictEqual(namesOf(yield* send(request)), ["tip"])
                return
              }
              const result = yield* call(Engine.run, [string(JSON.stringify(request))])
              assert(result._tag === "Exception", JSON.stringify(result))
              assert.include(result.text, "The page has no URL")
            }),
          timeout
        )

        it.effect(
          "a hidden label can follow a deep chain of svg copies within the copy limit",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<svg id="sprite" style="display:none"></svg>
              <script>
                let sprite = '<symbol id="s0"><path/></symbol>'
                for (let i = 1; i <= 30; i++) {
                  sprite += '<symbol id="s' + i + '">' + '<g>'.repeat(48) +
                    '<use href="#s' + (i - 1) + '"/>' + '</g>'.repeat(48) + '</symbol>'
                }
                document.getElementById("sprite").innerHTML = sprite
              </script>
              <span id="ref" hidden><svg><use href="#s30"/></svg></span>
              <button data-t aria-labelledby="ref">Save</button>`
              )
              assert.deepStrictEqual(namesOf(yield* send(marked)), ["Save"])
            }),
          timeout
        )

        it.effect("a group in an undrawn symbol can still refer to its title", () =>
          Effect.gen(function*() {
            const { send } = yield* open(
              backend,
              `<button data-t><svg><symbol><g aria-labelledby="t"><title id="t">title</title></g></symbol></svg></button>
              <button data-t><svg><symbol><g aria-labelledby="d"/><desc id="d">description</desc></symbol></svg></button>`
            )
            assert.deepStrictEqual(namesOf(yield* send(marked)), ["title", "description"])
          }), timeout)

        it.effect("a copied listbox takes selected options only from the copy", () =>
          Effect.gen(function*() {
            const { send } = yield* open(
              backend,
              `<span role="option" aria-selected="true" id="outside">outside</span>
              <svg style="display:none">
                <symbol id="a"><g role="listbox" aria-owns="outside"/></symbol>
                <symbol id="b"><g role="listbox"><defs><text role="option" aria-selected="true">hidden</text></defs></g></symbol>
              </svg>
              <button data-t><svg><use href="#a"/></svg></button>
              <button data-t><svg><use href="#b"/></svg></button>`
            )
            assert.deepStrictEqual(namesOf(yield* send(marked)), ["", ""])
          }), timeout)

        it.effect("a copied listbox ignores a large owned subtree outside the copy", () =>
          Effect.gen(function*() {
            const { send } = yield* open(
              backend,
              `<div hidden id="outside"></div>
              <script>document.getElementById("outside").innerHTML = "<i></i>".repeat(140000)</script>
              <svg style="display:none"><symbol id="s"><g role="listbox" aria-owns="outside"/></symbol></svg>
              <button data-t>Save<svg><use href="#s"/></svg></button>
              <button data-t>Save<div role="listbox" aria-owns="outside"></div></button>`
            )
            assert.deepStrictEqual(namesOf(yield* send(marked)), ["Save", "Save"])
          }), timeout)

        it.effect("a copied group owning a desc gains no text from it", () =>
          Effect.gen(function*() {
            const { send } = yield* open(
              backend,
              `<svg style="display:none"><symbol id="a"><g aria-owns="d"/><desc id="d">description</desc></symbol></svg>
              <button data-t><svg><use href="#a"/></svg></button>`
            )
            assert.deepStrictEqual(namesOf(yield* send(marked)), [""])
          }), timeout)

        it.effect("a wide copied switch reads its first branch once", () =>
          Effect.gen(function*() {
            const { send, call } = yield* open(
              backend,
              `<svg style="display:none"><symbol id="s"><switch>${"<g/>".repeat(100)}</switch></symbol></svg>
              <button data-t>Save<svg><use href="#s"/></svg></button>`,
              `() => {
                const children = Object.getOwnPropertyDescriptor(Element.prototype, "children")
                globalThis.reads = 0
                Object.defineProperty(Element.prototype, "children", {
                  ...children,
                  get() {
                    if (this.localName === "switch") globalThis.reads++
                    return children.get.call(this)
                  }
                })
              }`
            )
            assert.deepStrictEqual(namesOf(yield* send(marked)), ["Save"])
            // Count reads instead of timing the query. Choosing again for each child takes over 100.
            const result = yield* call("() => globalThis.reads", [])
            assert(result._tag === "Value" && result.value.type === "number")
            assert.isAbove(Number(result.value.value), 0)
            assert.isBelow(Number(result.value.value), 10)
          }), timeout)

        it.effect("a desc is the first branch of a copied switch when it precedes text", () =>
          Effect.gen(function*() {
            const { send } = yield* open(
              backend,
              `<svg style="display:none"><symbol id="a"><switch><desc>desc</desc><text>fallback</text></switch></symbol></svg>
              <button data-t><svg><use href="#a"/></svg></button>`
            )
            assert.deepStrictEqual(namesOf(yield* send(marked)), [""])
          }), timeout)

        it.effect("a copy's roles and references read what the copy draws or keeps", () =>
          Effect.gen(function*() {
            const path = `<path d="M0 0h5v5z"/>`
            const option = `role="option" aria-selected="true"`
            const rows: ReadonlyArray<readonly [symbol: string, name: string]> = [
              // A textbox gives what the copy draws, which a title isn't
              [`<g role="textbox"><title>tip</title>${path}</g>`, "one two"],
              [`<g role="textbox"><path d="M0 0h5v5z"><title>tip</title></path></g>`, "one two"],
              [`<g role="listbox"><switch><text>first</text><text ${option}>opt</text></switch></g>`, "one two"],
              [`<g role="listbox" aria-owns="o"/><defs><text ${option} id="o">opt</text></defs>`, "one two"],
              // A label reference finds what the copy keeps, drawn or not
              [`<g aria-labelledby="m"/><metadata id="m">owned</metadata>`, "one owned two"],
              [`<switch><metadata>m</metadata><text>a</text><text>b</text></switch>`, "one two"]
            ]
            const { send } = yield* open(
              backend,
              rows.map(([content], index) =>
                `<svg style="display:none"><symbol id="s${index}">${content}</symbol></svg>` +
                `<button data-t>one<svg><use href="#s${index}"/></svg>two</button>`
              ).join("")
            )
            const names = namesOf(yield* send(marked))
            assert.deepStrictEqual(
              rows.map(([content], index) => [content, names[index]]),
              rows.map(([content, name]) => [content, name])
            )
          }), timeout)

        it.effect("a symbol in place follows aria-labelledby to its titles alone", () =>
          Effect.gen(function*() {
            const rows: ReadonlyArray<readonly [symbol: string, name: string]> = [
              [`<g aria-labelledby="t w"/><title id="t">t</title><text id="w">w</text>`, "one t w two"],
              [
                `<g aria-labelledby="outside" aria-label="own"><title>tip</title><text>word</text></g>`,
                "one word two"
              ],
              [`<g role="menu"><text>word</text></g>`, "one two"]
            ]
            const { send } = yield* open(
              backend,
              `<span id="outside">outside</span>` +
                rows.map(([content]) => `<button data-t>one<svg><symbol>${content}</symbol></svg>two</button>`).join("")
            )
            const names = namesOf(yield* send(marked))
            assert.deepStrictEqual(
              rows.map(([content], index) => [content, names[index]]),
              rows.map(([content, name]) => [content, name])
            )
          }), timeout)

        it.effect(
          "a hidden label with nested svg copies takes bounded work even when each level doubles",
          () =>
            Effect.gen(function*() {
              const levels = Array.from(
                { length: 12 },
                (_, i) => `<symbol id="s${i + 1}"><use href="#s${i}"/><use href="#s${i}"/></symbol>`
              )
              const { send, call } = yield* open(
                backend,
                `<svg style="display:none"><symbol id="s0"><path/></symbol>${levels.join("")}</svg>
              <span id="ref" hidden><svg><use href="#s12"/></svg></span>
              <button data-t aria-labelledby="ref">Save</button>`,
                `() => {
                const lookup = Document.prototype.getElementById
                globalThis.lookups = 0
                Document.prototype.getElementById = function(id) {
                  globalThis.lookups++
                  return lookup.call(this, id)
                }
              }`
              )
              assert.deepStrictEqual(namesOf(yield* send(marked)), ["Save"])
              // Count lookups instead of timing the query. Expanding the whole tree takes over 8000.
              const result = yield* call("() => globalThis.lookups", [])
              assert(result._tag === "Value" && result.value.type === "number")
              assert.isBelow(Number(result.value.value), 1000)
            }),
          timeout
        )

        it.effect("a snapshot reads no generated content of an svg element", () =>
          Effect.gen(function*() {
            const { send } = yield* open(
              backend,
              `<style>.b::before { content: "B" }</style><button><svg class="b"><path d="M0 0h5v5z"/></svg></button>`
            )
            const snapshot = yield* send({ op: "snapshot", steps: null, interactivity: false, depth: null })
            assert(snapshot._tag === "Snapshot")
            assert.notInclude(JSON.stringify(snapshot.root), `"B"`)
          }), timeout)

        it.effect(
          "a snapshot keeps an svg's image and text under the button its text names",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(backend, `<button><svg><text>word</text></svg></button>`)
              const snapshot = yield* send({ op: "snapshot", steps: null, interactivity: false, depth: null })
              assert(snapshot._tag === "Snapshot")
              const button = snapshot.root.children[0]!
              assert.deepStrictEqual(button.role, { _tag: "Aria", role: "button" })
              assert.deepStrictEqual(button.name, { _tag: "Accessible", value: "word" })
              assert.deepStrictEqual(button.children[0]!.role, { _tag: "Aria", role: "img" })
              assert.include(JSON.stringify(button.children[0]), `"word"`)
            }),
          timeout
        )

        it.effect("names from content follow aria-owns after the children", () =>
          Effect.gen(function*() {
            const { send } = yield* open(
              backend,
              `<button data-t aria-owns="extra">Open</button><div id="extra">menu</div>`
            )
            assert.deepStrictEqual(namesOf(yield* send(marked)), ["Open menu"])
          }), timeout)

        it.effect("snapshot text includes ::before and ::after content", () =>
          Effect.gen(function*() {
            const { send } = yield* open(
              backend,
              `<style>#p::before { content: "Hello " } #p::after { content: " world" }
h2::before { content: counter(n) ". " }</style><p id="p">there</p><h2>The <q>best</q> one</h2>`
            )
            const snapshot = yield* send({ op: "snapshot", steps: null, interactivity: false, depth: null })
            assert(snapshot._tag === "Snapshot")
            assert.include(JSON.stringify(snapshot.root), `"Hello there world"`)
            assert.include(JSON.stringify(snapshot.root), `". The “best” one"`)
          }), timeout)

        it.effect("snapshot text separates block siblings with a space, as a name does", () =>
          Effect.gen(function*() {
            const { send } = yield* open(backend, `<div>One</div><div>Two</div><div>Three</div>`)
            const snapshot = yield* send({ op: "snapshot", steps: null, interactivity: false, depth: null })
            assert(snapshot._tag === "Snapshot")
            assert.deepStrictEqual(
              snapshot.root.children.map((child) => child.name),
              [
                { _tag: "Accessible", value: "One Two Three" }
              ]
            )
          }), timeout)

        it.effect(
          "a closed details gives only its summary, in a snapshot and in a name that references it",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<details id="details"><summary>Summary</summary>Hidden text<p>Hidden paragraph</p></details>
<button data-t aria-labelledby="details"></button>`
              )
              assert.deepStrictEqual(namesOf(yield* send(marked)), ["Summary"])
              const snapshot = yield* send({ op: "snapshot", steps: null, interactivity: false, depth: null })
              assert(snapshot._tag === "Snapshot")
              const tree = JSON.stringify(snapshot.root)
              assert.include(tree, `"Summary"`)
              assert.notInclude(tree, "Hidden")
            }),
          timeout
        )

        it.effect(
          "text a closed details hides doesn't make a roleless element a generic node",
          () =>
            Effect.gen(function*() {
              const { send, call } = yield* open(
                backend,
                `<div><details role="generic"><summary></summary>Hidden text</details></div>`
              )
              const snapshot = send({ op: "snapshot", steps: null, interactivity: true, depth: null })
              const closed = yield* snapshot
              assert(closed._tag === "Snapshot")
              assert.deepStrictEqual(closed.root.children, [])
              yield* call(`() => { document.querySelector('details').open = true }`, [])
              const opened = yield* snapshot
              assert(opened._tag === "Snapshot")
              assert.deepStrictEqual(
                opened.root.children.map((child) => child.role),
                [{ _tag: "Aria", role: "generic" }]
              )
              assert.include(JSON.stringify(opened.root), `"Hidden text"`)
            }),
          timeout
        )

        it.effect("snapshots place visible aria-owns targets only under eligible owners", () =>
          Effect.gen(function*() {
            const image =
              "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a56kAAAAASUVORK5CYII="
            const { call, send } = yield* open(
              backend,
              `<div style="display:none"><div role="group" aria-owns="none-move none-stay"></div></div>
<details><summary>Closed</summary><div role="group" style="display:contents" aria-owns="closed-move closed-stay"></div></details>
<object id="image" type="image/png" data="${image}" onload="this.dataset.loaded = 'true'">
  <div role="group" aria-owns="object-move object-stay">Fallback owner</div>
</object>
<div id="first" role="group" aria-label="First owner" aria-owns="none-move closed-move object-move"></div>
<div role="group" aria-label="Second owner" aria-owns="none-move closed-move object-move"></div>
<p id="original">
  <a href="#" id="none-move">None moved</a><a href="#" id="none-stay">None stayed</a>
  <a href="#" id="closed-move">Closed moved</a><a href="#" id="closed-stay">Closed stayed</a>
  <a href="#" id="object-move">Object moved</a><a href="#" id="object-stay">Object stayed</a>
</p>`
            )
            const loaded = yield* call(`() => document.querySelector("#image").dataset.loaded === "true"`, [])
            assert(loaded._tag === "Value" && loaded.value.type === "boolean" && loaded.value.value)
            assert.strictEqual(count(yield* send({ op: "count", steps: [role("link")] })), 6)

            const moved = ["None moved", "Closed moved", "Object moved"].map((name) => [name, "First owner"])
            const stayed = ["None stayed", "Closed stayed", "Object stayed"].map((name) => [name, "paragraph"])
            for (const interactivity of [false, true]) {
              const snapshot = yield* send({ op: "snapshot", steps: null, interactivity, depth: null })
              assert(snapshot._tag === "Snapshot")
              assert.deepStrictEqual(linkParents(snapshot.root), [...moved, ...stayed])
            }
            for (const [selector, expected] of [["#first", moved], ["#original", stayed]] as const) {
              const snapshot = yield* send({
                op: "snapshot",
                steps: [{ _tag: "Css", selector }],
                interactivity: false,
                depth: null
              })
              assert(snapshot._tag === "Snapshot")
              assert.deepStrictEqual(linkParents(snapshot.root), expected)
            }
          }), timeout)

        it.effect("snapshots never place an aria-owns target under an iframe", () =>
          Effect.gen(function*() {
            const { send } = yield* open(
              backend,
              `<iframe aria-owns="move stay"></iframe><div role="group" aria-label="Owner" aria-owns="move"></div>
<p><a href="#" id="move">Moved</a><a href="#" id="stay">Stayed</a></p>`
            )
            assert.strictEqual(count(yield* send({ op: "count", steps: [role("link")] })), 2)
            for (const interactivity of [false, true]) {
              const snapshot = yield* send({ op: "snapshot", steps: null, interactivity, depth: null })
              assert(snapshot._tag === "Snapshot")
              // An iframe's children are its document's, so it can't show what it names
              assert.deepStrictEqual(linkParents(snapshot.root), [["Moved", "Owner"], ["Stayed", "paragraph"]])
            }
          }), timeout)

        it.effect(
          "snapshots keep an aria-owns target whose owner is in a hidden element another owns",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<div role="group" aria-label="Outer" aria-owns="hidden suppressed"></div>
<div id="hidden" style="visibility:hidden">
  Hidden text
  <div role="group" aria-label="Inner" style="visibility:visible" aria-owns="target"></div>
  <a href="#" style="visibility:visible">Direct link</a>
  <span style="visibility:visible">Visible text</span>
</div>
<div aria-hidden="true"><div id="suppressed" style="visibility:hidden">
  <a href="#" style="visibility:visible">Suppressed link</a>
</div></div>
<p><a href="#" id="target">Target</a></p>`
              )
              assert.strictEqual(count(yield* send({ op: "count", steps: [role("link")] })), 2)
              assert.strictEqual(
                count(
                  yield* send({ op: "count", steps: [role("group", { _tag: "String", value: "Inner", exact: true })] })
                ),
                1
              )
              for (const interactivity of [false, true]) {
                const snapshot = yield* send({ op: "snapshot", steps: null, interactivity, depth: null })
                assert(snapshot._tag === "Snapshot")
                assert.deepStrictEqual(linkParents(snapshot.root), [["Target", "Inner"], ["Direct link", "Outer"]])
                assert.include(JSON.stringify(snapshot.root), "\"Visible text\"")
                assert.notInclude(JSON.stringify(snapshot.root), "Hidden text")
              }
            }),
          timeout
        )

        it.effect(
          "an owner gets display contents text inside details only while the details is open",
          () =>
            Effect.gen(function*() {
              const { send, call } = yield* open(
                backend,
                `<div aria-owns="extra"></div><details><summary>More</summary><span role="presentation" id="extra" style="display:contents">Extra</span></details>`
              )
              const capture = Effect.fnUntraced(function*(interactivity: boolean) {
                const result = yield* send({ op: "snapshot", steps: null, interactivity, depth: null })
                assert(result._tag === "Snapshot")
                return result.root.children
              })
              const closed = yield* capture(true)
              const closedAria = yield* capture(false)
              yield* call(`() => { document.querySelector('details').open = true }`, [])
              const opened = yield* capture(true)
              assert.deepStrictEqual(opened[0]?.role, { _tag: "Aria", role: "generic" })
              assert.include(JSON.stringify(opened[0]), "\"Extra\"")
              assert.deepStrictEqual(
                [closed, closedAria].map((children) => children.map((child) => child.role)),
                [[{ _tag: "Aria", role: "group" }], [{ _tag: "Aria", role: "group" }]]
              )
            }),
          timeout
        )

        it.effect(
          "an owner gets nothing a closed details or a textarea doesn't render, with a box or without",
          () =>
            Effect.gen(function*() {
              const { send, call } = yield* open(
                backend,
                `<div aria-owns="inside box nested second boxed-value value"></div>
<details><summary>More <span id="inside" style="display:contents">Inside</span></summary><span id="box">Box</span>
<div style="display:contents"><span id="nested" style="display:contents">Nested</span></div>
<summary id="second" style="display:contents">Second</summary></details><textarea></textarea>`
              )
              yield* call(
                `() => {
                for (const [id, display] of [["boxed-value", "inline"], ["value", "contents"]]) {
                  const span = document.createElement("span")
                  span.id = id
                  span.style.display = display
                  span.textContent = "Value"
                  document.querySelector("textarea").append(span)
                }
              }`,
                []
              )
              for (const interactivity of [true, false]) {
                const snapshot = yield* send({ op: "snapshot", steps: null, interactivity, depth: null })
                assert(snapshot._tag === "Snapshot")
                assert.include(JSON.stringify(snapshot.root.children[0]), `"Inside"`)
                assert.notMatch(JSON.stringify(snapshot.root), /Box|Nested|Second|Value/)
              }
            }),
          timeout
        )

        it.effect(
          "a role query finds a display: contents element in a details only where it is rendered",
          () =>
            Effect.gen(function*() {
              const { send, call } = yield* open(
                backend,
                `<details><summary>More <button style="display:contents">Inside</button></summary>
<button style="display:contents">Outside</button></details>`
              )
              const buttons = (name: string, includeHidden = false) =>
                send({ op: "count", steps: [role("button", text(name, true), includeHidden)] })
              assert.strictEqual(count(yield* buttons("Inside")), 1)
              assert.strictEqual(count(yield* buttons("Outside")), 0)
              assert.strictEqual(count(yield* buttons("Outside", true)), 1)
              yield* call(`() => { document.querySelector('details').open = true }`, [])
              assert.strictEqual(count(yield* buttons("Outside")), 1)
            }),
          timeout
        )

        it.effect("a textarea's initial text is its value, not a child of its textbox", () =>
          Effect.gen(function*() {
            const { send } = yield* open(backend, `<textarea>Initial</textarea>`)
            const snapshot = yield* send({ op: "snapshot", steps: null, interactivity: false, depth: null })
            assert(snapshot._tag === "Snapshot")
            const [textbox] = snapshot.root.children
            assert(textbox !== undefined && textbox.role._tag === "Aria", JSON.stringify(snapshot.root))
            assert.strictEqual(textbox.role.role, "textbox")
            assert.deepStrictEqual(textbox.children, [])
          }), timeout)

        it.effect("snapshot text keeps display contents transparent to inline text", () =>
          Effect.gen(function*() {
            const { send } = yield* open(backend, `<span>One<span style="display:contents">Two</span>Three</span>`)
            const snapshot = yield* send({ op: "snapshot", steps: null, interactivity: false, depth: null })
            assert(snapshot._tag === "Snapshot")
            assert.deepStrictEqual(
              snapshot.root.children.map((child) => child.name),
              [
                { _tag: "Accessible", value: "OneTwoThree" }
              ]
            )
          }), timeout)

        it.effect("snapshot text puts a block boundary after its owned inline content", () =>
          Effect.gen(function*() {
            const { send } = yield* open(
              backend,
              `<div aria-owns="owned">One</div><span>Three</span><span id="owned">Two</span>`
            )
            const snapshot = yield* send({ op: "snapshot", steps: null, interactivity: false, depth: null })
            assert(snapshot._tag === "Snapshot")
            assert.deepStrictEqual(
              snapshot.root.children.map((child) => child.name),
              [
                { _tag: "Accessible", value: "OneTwo Three" }
              ]
            )
          }), timeout)

        it.effect("snapshot inferred text excludes the hidden content of closed details", () =>
          Effect.gen(function*() {
            const { send } = yield* open(
              backend,
              `<div tabindex="0"><details><summary>Summary</summary>Hidden</details></div>`
            )
            const snapshot = yield* send({
              op: "snapshot",
              steps: [{ _tag: "Css", selector: "div" }],
              interactivity: true,
              depth: 0
            })
            assert(snapshot._tag === "Snapshot")
            assert.deepStrictEqual(snapshot.root.name, { _tag: "Inferred", value: "Summary", from: "text" })
          }), timeout)

        it.effect("snapshot nearby labels exclude the hidden content of closed details", () =>
          Effect.gen(function*() {
            const { send } = yield* open(
              backend,
              `<details><summary>Summary</summary>Hidden</details><div tabindex="0"></div>`
            )
            const snapshot = yield* send({
              op: "snapshot",
              steps: [{ _tag: "Css", selector: "div" }],
              interactivity: true,
              depth: 0
            })
            assert(snapshot._tag === "Snapshot")
            assert.deepStrictEqual(snapshot.root.name, { _tag: "Inferred", value: "Summary", from: "nearbyLabel" })
          }), timeout)

        it.effect("snapshot inferred text separates rendered block children", () =>
          Effect.gen(function*() {
            const { send } = yield* open(backend, `<div tabindex="0"><div>One</div><div>Two</div></div>`)
            const snapshot = yield* send({
              op: "snapshot",
              steps: [{ _tag: "Css", selector: "[tabindex]" }],
              interactivity: true,
              depth: 0
            })
            assert(snapshot._tag === "Snapshot")
            assert.deepStrictEqual(snapshot.root.name, { _tag: "Inferred", value: "One Two", from: "text" })
          }), timeout)

        it.effect("snapshot inferred text excludes unrendered descendant elements", () =>
          Effect.gen(function*() {
            const { send } = yield* open(backend, `<div tabindex="0">Shown<span hidden>Hidden</span></div>`)
            const snapshot = yield* send({
              op: "snapshot",
              steps: [{ _tag: "Css", selector: "[tabindex]" }],
              interactivity: true,
              depth: 0
            })
            assert(snapshot._tag === "Snapshot")
            assert.deepStrictEqual(snapshot.root.name, { _tag: "Inferred", value: "Shown", from: "text" })
          }), timeout)

        it.effect(
          "snapshot rendered text caches stay separate from raw filters and refresh with details state",
          () =>
            Effect.gen(function*() {
              const { send, call } = yield* open(
                backend,
                `<div tabindex="0"><details><summary>Summary</summary><span contenteditable>Private</span></details></div>`
              )
              const capture = () =>
                send({
                  op: "snapshot",
                  steps: [
                    { _tag: "Css", selector: "[tabindex]" },
                    {
                      _tag: "Filter",
                      hasText: text("Private"),
                      hasNotText: null,
                      has: null,
                      hasNot: null,
                      visible: null
                    }
                  ],
                  interactivity: true,
                  depth: 0,
                  provenance: true
                })
              const closed = yield* capture()
              assert(closed._tag === "Snapshot")
              assert.deepStrictEqual(closed.root.name, { _tag: "Inferred", value: "Summary", from: "text" })
              yield* call(`() => { document.querySelector('details').open = true }`, [])
              const opened = yield* capture()
              assert(opened._tag === "Snapshot")
              assert(opened.root.name._tag === "Inferred")
              assert.include(opened.root.name.value, "Private")
              assert.strictEqual(opened.root.name.fieldContent, true)
              yield* call(
                `() => { document.querySelector('details').open = false; document.querySelector('summary').textContent = 'Changed' }`,
                []
              )
              const changed = yield* capture()
              assert(changed._tag === "Snapshot")
              assert.deepStrictEqual(changed.root.name, { _tag: "Inferred", value: "Changed", from: "text" })
              assert.deepStrictEqual(
                yield* send({ op: "read", steps: [{ _tag: "Css", selector: "[tabindex]" }], read: { _tag: "Text" } }),
                { _tag: "Read", value: "ChangedPrivate" }
              )
            }),
          timeout
        )

        it.effect(
          "names preserve child boundaries in owned display contents elements and owned breaks",
          () =>
            Effect.gen(function*() {
              const { send, call } = yield* open(
                backend,
                `<button data-t aria-owns="owned br tail">One</button><span id="owned" style="display:contents">Two</span><br id="br"><span id="tail">Three</span>`
              )
              assert.deepStrictEqual(namesOf(yield* send(marked)), ["One Two Three"])
              yield* call(`() => { document.querySelector('#owned').innerHTML = '<div>Two</div>' }`, [])
              assert.deepStrictEqual(namesOf(yield* send(marked)), ["One Two Three"])
            }),
          timeout
        )

        it.effect("snapshot drops text that repeats a name apart from its spaces", () =>
          Effect.gen(function*() {
            const { send } = yield* open(backend, `<button>one<wbr>two</button>`)
            const snapshot = yield* send({ op: "snapshot", steps: null, interactivity: false, depth: null })
            assert(snapshot._tag === "Snapshot")
            const button = snapshot.root.children[0]!
            assert(button.name._tag === "Accessible", JSON.stringify(button.name))
            assert.strictEqual(button.name.value, "one two")
            assert.deepStrictEqual(button.children, [])
          }), timeout)

        it.effect(
          "snapshot keeps text that differs in spaces from a name not from content",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(backend, `<button aria-label="Now here">Nowhere</button>`)
              const snapshot = yield* send({ op: "snapshot", steps: null, interactivity: false, depth: null })
              assert(snapshot._tag === "Snapshot")
              const texts = snapshot.root.children[0]!.children.map((child) =>
                child.name._tag === "None" ? null : child.name.value
              )
              assert.deepStrictEqual(texts, ["Nowhere"])
            }),
          timeout
        )

        it.effect("aria-hidden hides in any case", () =>
          Effect.gen(function*() {
            const { send } = yield* open(backend, `<button aria-hidden=TRUE>Buy</button><button>Buy</button>`)
            assert.strictEqual(count(yield* send({ op: "count", steps: [role("button", text("Buy"))] })), 1)
          }), timeout)

        it.effect(
          "snapshot names show a non-breaking space as a space, and names keep it",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(backend, `<button data-t>a&nbsp;b</button>`)
              assert.deepStrictEqual(namesOf(yield* send(marked)), ["a\u00a0b"])
              const snapshot = yield* send({ op: "snapshot", steps: null, interactivity: false, depth: null })
              assert(snapshot._tag === "Snapshot")
              const name = snapshot.root.children[0]!.name
              assert(name._tag === "Accessible", JSON.stringify(name))
              assert.strictEqual(name.value, "a b")
            }),
          timeout
        )

        it.effect(
          "finds by role and name: substring by default, exact when asked, hidden only when asked",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<button>Add to cart</button><button>Add to wishlist</button>
<button style="display:none">Add to cart</button><div aria-hidden="true"><button>Add to cart</button></div>`
              )
              assert.strictEqual(count(yield* send({ op: "count", steps: [role("button", text("add to"))] })), 2)
              assert.strictEqual(
                count(yield* send({ op: "count", steps: [role("button", text("Add to cart", true))] })),
                1
              )
              assert.strictEqual(
                count(yield* send({ op: "count", steps: [role("button", text("add to cart", true))] })),
                0
              )
              assert.strictEqual(
                count(
                  yield* send({ op: "count", steps: [role("button", { _tag: "RegExp", source: "^Add", flags: "" })] })
                ),
                2
              )
              assert.strictEqual(
                count(yield* send({ op: "count", steps: [role("button", text("Add to cart", true), true)] })),
                3
              )
            }),
          timeout
        )

        it.effect(
          "finds a display: contents element by role, unless aria-hidden, its visibility or a display: none ancestor hides it",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<button id="shown" style="display:contents">Buy</button>
<div aria-hidden="true"><button style="display:contents">Buy</button></div>
<button style="display:contents;visibility:hidden">Buy</button>
<div style="display:none"><button style="display:contents">Buy</button></div>`
              )
              assert.strictEqual(count(yield* send({ op: "count", steps: [role("button", text("Buy", true))] })), 1)
              assert.strictEqual(
                count(yield* send({ op: "count", steps: [role("button", text("Buy", true), true)] })),
                4
              )
            }),
          timeout
        )

        it.effect(
          "names an element through a slot's assigned nodes and fallback content",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<div id="button"><span>foo</span></div><div id="assigned"><span>Email</span></div><div id="fallback"></div>`,
                `() => {
                document.getElementById('button').attachShadow({mode:'open'}).innerHTML = '<button><slot></slot></button>'
                document.getElementById('assigned').attachShadow({mode:'open'}).innerHTML = '<label><slot></slot><input></label>'
                document.getElementById('fallback').attachShadow({mode:'open'}).innerHTML = '<label><slot>Phone</slot><input></label>'
              }`
              )
              assert.strictEqual(count(yield* send({ op: "count", steps: [role("button", text("foo", true))] })), 1)
              assert.strictEqual(count(yield* send({ op: "count", steps: [role("textbox", text("Email", true))] })), 1)
              assert.strictEqual(count(yield* send({ op: "count", steps: [role("textbox", text("Phone", true))] })), 1)
            }),
          timeout
        )

        it.effect(
          "counts a display: contents element's text as visible, unless its visibility or opacity hides it",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<span id="shown" style="display:contents">hello</span>
<span id="hidden" style="display:contents;visibility:hidden">hello</span>
<span id="transparent" style="display:contents;opacity:0">hello</span>`
              )
              const shown = yield* send({ op: "visible", steps: [{ _tag: "Css", selector: "#shown" }] })
              assert.deepStrictEqual(shown, { _tag: "Visible", count: 1, visible: true })
              const hidden = yield* send({ op: "visible", steps: [{ _tag: "Css", selector: "#hidden" }] })
              assert.deepStrictEqual(hidden, { _tag: "Visible", count: 1, visible: false })
              const transparent = yield* send({ op: "visible", steps: [{ _tag: "Css", selector: "#transparent" }] })
              assert.deepStrictEqual(transparent, { _tag: "Visible", count: 1, visible: false })
            }),
          timeout
        )

        it.effect(
          "resolves a pointer action on display: contents by its text or its children, scrolling to them",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<span id="go" style="display:contents">hello</span>
<div id="children" style="display:contents"><button>Buy</button></div>
<div style="height:3000px"></div><span id="far" style="display:contents">below</span>`
              )
              const text = yield* send(point(0))
              assert(text._tag === "Ready", JSON.stringify(text))
              const children = yield* send({ ...point(0), steps: [{ _tag: "Css", selector: "#children" }] })
              assert(children._tag === "Ready", JSON.stringify(children))
              const far = yield* send({ ...point(0), steps: [{ _tag: "Css", selector: "#far" }] })
              assert(far._tag === "Ready", JSON.stringify(far))
            }),
          timeout
        )

        it.effect(
          "scrolls display: contents text using a transformed container's scroll coordinates",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<div style="position:absolute;top:20px;left:20px;width:200px;height:80px;overflow:auto;transform:scale(2);transform-origin:top left">
<div style="height:1000px"></div><span id="go" style="display:contents">hello</span><div style="height:1000px"></div></div>`
              )
              const response = yield* send(point(0))
              assert(response._tag === "Ready", JSON.stringify(response))
            }),
          timeout
        )

        it.effect("scrolls display: contents text into view in a right-to-left scroller", () =>
          Effect.gen(function*() {
            const { call, send } = yield* open(
              backend,
              `<div dir="rtl" style="width:200px;overflow:auto;white-space:nowrap">
<span style="display:inline-block;width:1000px"></span><span id="go" style="display:contents">hello</span></div>
<div style="display:flex;flex-direction:column-reverse;height:80px;overflow:auto">
<div style="flex:none;height:1000px"></div><span id="up" style="display:contents">above</span></div>`
            )
            const request = { ...point(0), checks: { ...all, stable: 0, receivesPointer: false } }
            const response = yield* send(request)
            yield* call("() => { document.getElementById('go').parentElement.scrollLeft = -1000 }", [])
            const reachable = yield* send(request)
            assert(reachable._tag === "Ready", JSON.stringify(reachable))
            assert(response._tag === "Ready", JSON.stringify(response))
            const vertical = yield* send({ ...request, steps: [{ _tag: "Css", selector: "#up" }] })
            assert(vertical._tag === "Ready", JSON.stringify(vertical))
          }), timeout)

        it.effect(
          "scrolls display: contents text clipped by a container inside the viewport",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<div style="position:absolute;top:20px;left:20px;width:200px;height:80px;overflow:auto">
<div style="height:200px"></div><span id="go" style="display:contents">hello</span></div>`
              )
              const response = yield* send(point(0))
              assert(response._tag === "Ready", JSON.stringify(response))
            }),
          timeout
        )

        // Real-clock Viewport checks below use a 1000 ms round cap (matching point() and Runtime.roundCap)
        // so IntersectionObserver can deliver its initial observation even on slower headless frames.
        for (
          const [name, html, inViewport] of [
            [
              "ignores overflow on a boxless ancestor",
              "<div style=\"display:contents;overflow:hidden\"><span id=\"go\" style=\"display:contents\">hello</span></div>",
              true
            ],
            [
              "clips only the overflow axis",
              "<div style=\"width:50px;height:20px;overflow-x:clip;overflow-y:visible\"><span id=\"go\" style=\"display:contents\"><span style=\"display:block;position:relative;top:60px;width:20px;height:20px\">text</span></span></div>",
              true
            ],
            [
              "preserves a fixed child escaping overflow",
              "<div style=\"width:50px;height:20px;overflow:hidden\"><span id=\"go\" style=\"display:contents\"><span style=\"position:fixed;left:100px;top:100px\">hello</span></span></div>",
              true
            ],
            [
              "counts ancestor clip paths",
              "<div style=\"clip-path:inset(100%)\"><span id=\"go\" style=\"display:contents\">hello</span></div>",
              false
            ]
          ] as const
        ) {
          it.effect(`display: contents viewport ${name}`, () =>
            Effect.gen(function*() {
              const { send } = yield* open(backend, html)
              const response = yield* send({
                op: "expect",
                steps: [{ _tag: "Css", selector: "#go" }],
                expectation: { _tag: "Viewport", ratio: 0, inViewport },
                cap: 1000
              })
              assert(response._tag === "Expected" && response.passed, JSON.stringify(response))
            }), timeout)
        }

        it.effect("scrolls past an empty boxed child to display: contents text", () =>
          Effect.gen(function*() {
            const { send } = yield* open(
              backend,
              "<div style=\"padding-top:3000px\"><span id=\"go\" style=\"display:contents\"><span style=\"position:absolute;top:0;left:0;width:0;height:0\"></span>hello</span></div>"
            )
            const response = yield* send(point(0))
            assert(response._tag === "Ready", JSON.stringify(response))
          }), timeout)

        it.effect("scrolls display: contents text in a rotated scroller", () =>
          Effect.gen(function*() {
            const { send } = yield* open(
              backend,
              "<div style=\"position:absolute;top:20px;left:220px;width:200px;height:80px;overflow:auto;transform:rotate(90deg);transform-origin:top left\"><div style=\"height:1000px\"></div><span id=\"go\" style=\"display:contents\">hello</span><div style=\"height:1000px\"></div></div>"
            )
            const response = yield* send(point(0))
            assert(response._tag === "Ready", JSON.stringify(response))
          }), timeout)

        it.effect(
          "measures nested slotted display: contents with wrapped text and boxed children",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                "<div id=\"host\" style=\"width:100px\">one two three four five six <b>boxed</b></div>",
                `() => { document.getElementById('host').attachShadow({mode:'open'}).innerHTML = '<span id="go" style="display:contents"><span style="display:contents"><slot></slot></span></span>' }`
              )
              const response = yield* send(point(0))
              assert(response._tag === "Ready", JSON.stringify(response))
              const viewport = yield* send({
                op: "expect",
                steps: [{ _tag: "Css", selector: "#go" }],
                expectation: { _tag: "Viewport", ratio: 1, inViewport: true },
                cap: 1000
              })
              assert(viewport._tag === "Expected" && viewport.passed, JSON.stringify(viewport))
            }),
          timeout
        )

        it.effect(
          "uses kept Range and ShadowRoot methods for display: contents readiness and viewport checks",
          () =>
            Effect.gen(function*() {
              const { call, send } = yield* open(
                backend,
                `<div id="host"></div>`,
                `() => {
                document.getElementById('host').attachShadow({mode:'open'}).innerHTML =
                  '<div style="clip-path:inset(0)"><span id="go" style="display:contents">hello</span></div>'
              }`
              )
              yield* call(
                `() => {
                Range.prototype.selectNodeContents = () => { throw new Error("patched selectNodeContents") }
                Range.prototype.getClientRects = () => { throw new Error("patched getClientRects") }
                ShadowRoot.prototype.elementFromPoint = () => { throw new Error("patched shadow elementFromPoint") }
                ShadowRoot.prototype.elementsFromPoint = () => { throw new Error("patched shadow elementsFromPoint") }
              }`,
                []
              )
              const ready = yield* send(point(0))
              assert(ready._tag === "Ready", JSON.stringify(ready))
              const viewport = yield* send({
                op: "expect",
                steps: [{ _tag: "Css", selector: "#go" }],
                expectation: { _tag: "Viewport", ratio: 1, inViewport: true },
                cap: 1000
              })
              assert(viewport._tag === "Expected" && viewport.passed, JSON.stringify(viewport))
            }),
          timeout
        )

        it.effect("does not count a hidden slot's text as visible display: contents", () =>
          Effect.gen(function*() {
            const { send } = yield* open(
              backend,
              `<div id="host">secret</div>`,
              `() => {
                document.getElementById('host').attachShadow({mode:'open'}).innerHTML =
                  '<span id="contents" style="display:contents"><slot style="visibility:hidden"></slot></span>'
              }`
            )
            const response = yield* send({ op: "visible", steps: [{ _tag: "Css", selector: "#contents" }] })
            assert.deepStrictEqual(response, { _tag: "Visible", count: 1, visible: false })
          }), timeout)

        it.effect(
          "leaves the text of a visibility: hidden display: contents element out of snapshots",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<p>public</p><span style="display:contents;visibility:hidden">secret</span>`
              )
              const snapshot = yield* send({ op: "snapshot", steps: null, interactivity: false, depth: null })
              assert(snapshot._tag === "Snapshot")
              const serialized = JSON.stringify(snapshot.root)
              assert.include(serialized, "public")
              assert.notInclude(serialized, "secret")
            }),
          timeout
        )

        // HTML takes inert nodes out of the accessibility tree: `inert` on the element or a flat-tree ancestor, and,
        // while a modal dialog is open, everything outside the topmost one.
        const roles = Effect.fnUntraced(
          function*(send: Effect.Success<ReturnType<typeof open>>["send"], step: Engine.Step) {
            const found = yield* send({ op: "role", steps: [step] })
            assert(found._tag === "Roles", JSON.stringify(found))
            return found.roles.map((each) => each.name)
          }
        )
        const snapshotText = Effect.fnUntraced(function*(send: Effect.Success<ReturnType<typeof open>>["send"]) {
          const snapshot = yield* send({ op: "snapshot", steps: null, interactivity: false, depth: null })
          assert(snapshot._tag === "Snapshot", JSON.stringify(snapshot))
          return JSON.stringify(snapshot.root)
        })
        const showModal = (ids: ReadonlyArray<string>) =>
          `() => { for (const id of ${JSON.stringify(ids)}) document.getElementById(id).showModal() }`

        it.effect(
          "leaves inert elements out of role queries and snapshots unless hidden ones are asked for",
          () =>
            Effect.gen(function*() {
              const { call, send } = yield* open(
                backend,
                `<button inert>Self</button><div inert><button>Ancestor</button></div><div id="host" inert></div>
<button>Shown</button>`
              )
              const attached = yield* call(
                `() => { document.getElementById("host").attachShadow({ mode: "open" }).innerHTML = "<button>Shadow</button>" }`,
                []
              )
              assert(attached._tag === "Value", attached._tag === "Exception" ? attached.text : "")
              assert.deepStrictEqual(yield* roles(send, role("button")), ["Shown"])
              assert.deepStrictEqual(yield* roles(send, role("button", null, true)), [
                "Self",
                "Ancestor",
                "Shadow",
                "Shown"
              ])
              const snapshot = yield* snapshotText(send)
              assert.include(snapshot, "Shown")
              for (const name of ["Self", "Ancestor", "Shadow"]) {
                assert.notInclude(snapshot, name)
              }
            }),
          timeout
        )

        it.effect("leaves inert descendants out of an accessible name", () =>
          Effect.gen(function*() {
            const { send } = yield* open(backend, `<button>Save <span inert>later</span></button>`)
            assert.deepStrictEqual(yield* roles(send, role("button")), ["Save"])
          }), timeout)

        it.effect(
          "leaves out what is outside an open modal dialog, an open non-modal dialog included",
          () =>
            Effect.gen(function*() {
              const { call, send } = yield* open(
                backend,
                `<button>Outside</button><dialog open><button>Modeless</button></dialog>
<dialog id="modal"><button>Inside</button></dialog>`
              )
              yield* call(showModal(["modal"]), [])
              assert.deepStrictEqual(yield* roles(send, role("button")), ["Inside"])
              assert.strictEqual(count(yield* send({ op: "count", steps: [role("dialog")] })), 1)
              assert.deepStrictEqual(yield* roles(send, role("button", null, true)), ["Outside", "Modeless", "Inside"])
              const snapshot = yield* snapshotText(send)
              assert.include(snapshot, "Inside")
              for (const name of ["Outside", "Modeless"]) {
                assert.notInclude(snapshot, name)
              }
            }),
          timeout
        )

        it.effect("lets only the topmost of several open modal dialogs block the rest", () =>
          Effect.gen(function*() {
            const { call, send } = yield* open(
              backend,
              `<dialog id="first"><button>First</button></dialog>
<dialog id="outer"><button>Outer</button><dialog id="inner"><button id="go">Inner</button></dialog></dialog>`
            )
            yield* call(showModal(["first", "outer", "inner"]), [])
            assert.deepStrictEqual(yield* roles(send, role("button")), ["Inner"])
            const ready = yield* send({ ...point(0), checks: { ...all, stable: 0, receivesPointer: false } })
            assert.strictEqual(ready._tag, "Ready", JSON.stringify(ready))
            const blocked = yield* send({
              ...point(0),
              steps: [{ _tag: "Css", selector: "#first button" }],
              checks: { ...all, stable: 0, receivesPointer: false }
            })
            assert(blocked._tag === "NotReady", JSON.stringify(blocked))
            assert.strictEqual(blocked.reason._tag, "BlockedByModal")
          }), timeout)

        it.effect("lets a modal dialog escape the inert subtree it opens in", () =>
          Effect.gen(function*() {
            const { call, send } = yield* open(
              backend,
              `<div inert><button>Under</button><dialog id="modal"><input id="go" aria-label="Inner"></dialog></div>
<button>Outside</button>`
            )
            yield* call(showModal(["modal"]), [])
            assert.deepStrictEqual(yield* roles(send, role("textbox")), ["Inner"])
            assert.deepStrictEqual(yield* roles(send, role("button")), [])
            const snapshot = yield* snapshotText(send)
            assert.include(snapshot, "Inner")
            for (const name of ["Under", "Outside"]) {
              assert.notInclude(snapshot, name)
            }
            const focused = yield* send({
              ...point(0),
              checks: { ...all, stable: 0, receivesPointer: false },
              action: { _tag: "Focus" },
              apply: true
            })
            assert.strictEqual(focused._tag, "Ready", JSON.stringify(focused))
          }), timeout)

        it.effect(
          "refreshes inertness between role queries, readiness checks and snapshots",
          () =>
            Effect.gen(function*() {
              const { call, send } = yield* open(
                backend,
                `<button id="go">Outside</button><dialog id="modal"><button>Inside</button></dialog>`
              )
              for (const state of ["plain", "inert", "modal", "plain"]) {
                yield* call(
                  `() => {
                const button = document.getElementById("go")
                const dialog = document.getElementById("modal")
                dialog.close()
                button.inert = ${state === "inert"}
                ${state === "modal" ? "dialog.showModal()" : ""}
              }`,
                  []
                )
                assert.deepStrictEqual(
                  yield* roles(send, role("button")),
                  state === "plain" ? ["Outside"] : state === "modal" ? ["Inside"] : []
                )
                const ready = yield* send({ ...point(0), checks: { ...all, stable: 0, receivesPointer: false } })
                assert.strictEqual(ready._tag, state === "plain" ? "Ready" : "NotReady", JSON.stringify(ready))
                const snapshot = yield* snapshotText(send)
                assert.strictEqual(snapshot.includes("Outside"), state === "plain")
                assert.strictEqual(snapshot.includes("Inside"), state === "modal")
              }
            }),
          timeout
        )

        it.effect(
          "finds an escaped modal through inert slots, shadow hosts and display contents",
          () =>
            Effect.gen(function*() {
              const { call, send } = yield* open(
                backend,
                `<div id="host" inert><dialog id="modal"><button>Inside</button></dialog><button>Outside</button></div>`
              )
              yield* call(
                `() => {
              document.getElementById("host").attachShadow({ mode: "open" }).innerHTML =
                '<div style="display: contents">Hidden text<slot inert></slot></div>'
              document.getElementById("modal").showModal()
            }`,
                []
              )
              assert.deepStrictEqual(yield* roles(send, role("button")), ["Inside"])
              const snapshot = yield* snapshotText(send)
              assert.include(snapshot, "Inside")
              assert.notInclude(snapshot, "Outside")
              assert.notInclude(snapshot, "Hidden text")
            }),
          timeout
        )

        it.effect(
          "does not repeat every ancestor walk in snapshots when an unrelated inert element exists",
          () =>
            Effect.gen(function*() {
              const { call, send } = yield* open(
                backend,
                `<div inert></div>`,
                `() => {
              globalThis.inertParentReads = 0
              const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, "assignedSlot")
              Object.defineProperty(Element.prototype, "assignedSlot", {
                ...descriptor, get() { globalThis.inertParentReads++; return descriptor.get.call(this) }
              })
            }`
              )
              const reads: Array<number> = []
              for (const depth of [80, 160]) {
                yield* call(
                  `() => {
                document.body.innerHTML = '<div inert></div>' + '<div>'.repeat(${depth}) +
                  '<button>Visible</button>' + '</div>'.repeat(${depth})
                globalThis.inertParentReads = 0
              }`,
                  []
                )
                assert.include(yield* snapshotText(send), "Visible")
                const measured = yield* call(`() => globalThis.inertParentReads`, [])
                assert(measured._tag === "Value" && measured.value.type === "number")
                reads.push(Number(measured.value.value))
              }
              // Doubling a branch should not quadruple the work of classifying its inertness.
              assert.isAtMost(reads[1]!, reads[0]! * 3, JSON.stringify(reads))
            }),
          timeout
        )

        it.effect(
          "finds the smallest element that says a text, outside head and scripts",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<title>1 item</title><div><p id="p">1 <b>item</b></p></div><script>"1 item"</script>
<div><span>2 items</span></div>`
              )
              const found = yield* send({ op: "role", steps: [{ _tag: "Text", matcher: text("1 item") }] })
              assert(found._tag === "Roles")
              assert.deepStrictEqual(found.roles, [{ role: "paragraph", name: "" }])
              assert.strictEqual(
                count(yield* send({ op: "count", steps: [{ _tag: "Text", matcher: text("item") }] })),
                2
              )
              assert.strictEqual(
                count(yield* send({ op: "count", steps: [{ _tag: "Text", matcher: text("1 item", true) }] })),
                1
              )
            }),
          timeout
        )

        it.effect(
          "matches a text's scope element itself, and still the smallest element under it",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(backend, `<div class="row"><span class="badge">Resolved</span></div>`)
              const className = (scope: string) =>
                send({
                  op: "read",
                  steps: [{ _tag: "Css", selector: scope }, { _tag: "Text", matcher: text("Resolved") }],
                  read: { _tag: "Attribute", name: "class" }
                })
              assert.deepStrictEqual(yield* className(".row"), { _tag: "Read", value: "badge" })
              assert.deepStrictEqual(yield* className(".badge"), { _tag: "Read", value: "badge" })
            }),
          timeout
        )

        it.effect("counts the candidate itself when a filter has a text", () =>
          Effect.gen(function*() {
            const { send } = yield* open(backend, `<div class="row"><span class="badge">Resolved</span></div>`)
            const resolved = [{ _tag: "Text", matcher: text("Resolved") }] as const
            const filtered = (has: typeof resolved | null, hasNot: typeof resolved | null) =>
              send({
                op: "count",
                steps: [
                  { _tag: "Css", selector: "span" },
                  { _tag: "Filter", hasText: null, hasNotText: null, has, hasNot, visible: null }
                ]
              })
            assert.strictEqual(count(yield* filtered(resolved, null)), 1)
            assert.strictEqual(count(yield* filtered(null, resolved)), 0)
          }), timeout)

        it.effect(
          "deduplicates text matches across overlapping element scopes in tree order",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<div class="scope"><div class="scope" id="first">Resolved</div></div><div class="scope" id="second">Resolved</div>`
              )
              const steps: ReadonlyArray<Engine.Step> = [
                { _tag: "Css", selector: ".scope" },
                { _tag: "Text", matcher: text("Resolved") }
              ]
              assert.strictEqual(count(yield* send({ op: "count", steps })), 2)
              for (const [index, id] of ["first", "second"].entries()) {
                assert.deepStrictEqual(
                  yield* send({
                    op: "read",
                    steps: [...steps, { _tag: "Nth", index }],
                    read: { _tag: "Attribute", name: "id" }
                  }),
                  { _tag: "Read", value: id }
                )
              }
            }),
          timeout
        )

        it.effect(
          "matches text scopes around assigned and fallback slots without matching slots",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<div id="assigned">Checkout</div><div id="fallback"></div>
<script>
document.getElementById("assigned").attachShadow({ mode: "open" }).innerHTML =
  '<button id="checkout"><slot></slot></button>'
document.getElementById("fallback").attachShadow({ mode: "open" }).innerHTML =
  '<button id="default"><slot>Default</slot></button>'
</script>`
              )
              for (const [id, said] of [["checkout", "Checkout"], ["default", "Default"]] as const) {
                assert.deepStrictEqual(
                  yield* send({
                    op: "read",
                    steps: [{ _tag: "Css", selector: `#${id}` }, { _tag: "Text", matcher: text(said) }],
                    read: { _tag: "Attribute", name: "id" }
                  }),
                  { _tag: "Read", value: id }
                )
                assert.strictEqual(
                  count(
                    yield* send({
                      op: "count",
                      steps: [{ _tag: "Css", selector: "slot" }, { _tag: "Text", matcher: text(said) }]
                    })
                  ),
                  0
                )
              }
            }),
          timeout
        )

        it.effect("never matches a role's scope element itself", () =>
          Effect.gen(function*() {
            const { send } = yield* open(backend, `<button>Go</button>`)
            const found = yield* send({ op: "count", steps: [{ _tag: "Css", selector: "button" }, role("button")] })
            assert.strictEqual(count(found), 0)
          }), timeout)

        it.effect(
          "finds the element around a slot as the smallest that says a slotted text",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<div id="assigned">Checkout</div><div id="fallback"></div><div id="list"><li id="item">Pear</li></div>
<script>
document.getElementById("assigned").attachShadow({ mode: "open" }).innerHTML =
  '<button id="checkout"><slot></slot></button>'
document.getElementById("fallback").attachShadow({ mode: "open" }).innerHTML =
  '<button id="default"><slot>Default</slot></button>'
document.getElementById("list").attachShadow({ mode: "open" }).innerHTML = '<ul><slot></slot></ul>'
</script>`
              )
              const id = (said: string) =>
                send({
                  op: "read",
                  steps: [{ _tag: "Text", matcher: text(said) }],
                  read: { _tag: "Attribute", name: "id" }
                })
              assert.deepStrictEqual(
                [yield* id("Checkout"), yield* id("Default"), yield* id("Pear")],
                [
                  { _tag: "Read", value: "checkout" },
                  { _tag: "Read", value: "default" },
                  { _tag: "Read", value: "item" }
                ]
              )
            }),
          timeout
        )

        it.effect("boolean operands in a has filter start at each candidate", () =>
          Effect.gen(function*() {
            const { send } = yield* open(
              backend,
              "<b>Outside</b><section><a>A</a><b>B</b></section><section><b>C</b><b>D</b></section><section></section>"
            )
            const css = (selector: string): Engine.Step => ({ _tag: "Css", selector })
            const matching = (has: ReadonlyArray<Engine.Step>) =>
              send({
                op: "count",
                steps: [css("section"), {
                  _tag: "Filter",
                  has,
                  hasNot: null,
                  hasText: null,
                  hasNotText: null,
                  visible: null
                }]
              })
            assert.strictEqual(count(yield* matching([css("a"), { _tag: "Or", other: [css("b")] }])), 2)
            assert.strictEqual(
              count(
                yield* matching([css("b"), {
                  _tag: "And",
                  other: [css("b"), { _tag: "First" }]
                }])
              ),
              2
            )
          }), timeout)

        it.effect("searches open shadow roots, and chains, filters and picks", () =>
          Effect.gen(function*() {
            const { send } = yield* open(
              backend,
              `<div id="host"></div>
<script>document.getElementById("host").attachShadow({ mode: "open" }).innerHTML = "<button>Inside</button>"</script>
<ul><li>Apple <button>Buy</button></li><li>Pear <button>Buy</button></li></ul>`
            )
            assert.strictEqual(count(yield* send({ op: "count", steps: [role("button", text("Inside"))] })), 1)
            assert.strictEqual(count(yield* send({ op: "count", steps: [{ _tag: "Css", selector: "button" }] })), 3)
            const pear: ReadonlyArray<Engine.Step> = [
              role("listitem"),
              { _tag: "Filter", hasText: text("pear"), hasNotText: null, has: null, hasNot: null, visible: null },
              role("button")
            ]
            assert.strictEqual(count(yield* send({ op: "count", steps: pear })), 1)
            assert.strictEqual(
              count(yield* send({ op: "count", steps: [role("button", text("Buy")), { _tag: "Last" }] })),
              1
            )
            const invalid = yield* send({ op: "count", steps: [{ _tag: "Css", selector: "button[" }] })
            assert.strictEqual(invalid._tag, "InvalidSelector")
          }), timeout)

        it.effect(
          "keeps list and shadow combinator boundaries after a CSS comment-open token followed by a URL token",
          () =>
            Effect.gen(function*() {
              const { call, send } = yield* open(backend, "<main><div id=\"host\"><p></p></div></main><aside></aside>")
              const selector = "main :is(div, <!--url([)) > p, aside"
              const matches = () => send({ op: "count", steps: [{ _tag: "Css", selector }] }).pipe(Effect.map(count))
              const native = yield* call("(selector) => document.querySelectorAll(selector).length", [string(selector)])
              assert.deepStrictEqual(native, { _tag: "Value", value: { type: "number", value: 2 } })
              const plain = yield* matches()
              yield* call(
                `() => { document.getElementById("host").attachShadow({ mode: "open" }).innerHTML = "<p></p>" }`,
                []
              )
              assert.deepStrictEqual([plain, yield* matches()], [2, 3])
            }),
          timeout
        )

        it.effect(
          "keeps a CSS URL token in a forgiving pseudo-class from changing attribute boundaries",
          () =>
            Effect.gen(function*() {
              const { call, send } = yield* open(backend, "<div><p data-a=\"b c\"></p></div>")
              const selector = ":is(div, url(])) > [data-a~=b]"
              const native = yield* call("(selector) => document.querySelectorAll(selector).length", [string(selector)])
              assert.deepStrictEqual(native, { _tag: "Value", value: { type: "number", value: 1 } })
              assert.strictEqual(count(yield* send({ op: "count", steps: [{ _tag: "Css", selector }] })), 1)
            }),
          timeout
        )

        it.effect("preserves CSS scope after a URL token in a forgiving pseudo-class", () =>
          Effect.gen(function*() {
            const { call, send } = yield* open(backend, "<div><p></p></div>")
            const selector = ":is(div, url(])):scope > p"
            const native = yield* call("(selector) => document.querySelectorAll(selector).length", [string(selector)])
            assert.deepStrictEqual(native, { _tag: "Value", value: { type: "number", value: 0 } })
            assert.strictEqual(count(yield* send({ op: "count", steps: [{ _tag: "Css", selector }] })), 0)
          }), timeout)

        it.effect("keeps CSS block contents inside a forgiving pseudo-class", () =>
          Effect.gen(function*() {
            const { call, send } = yield* open(backend, "<div><p></p><p></p></div>")
            const selector = ":is(div, {) > p"
            // Some browsers reject this syntax; those that accept it consume the unclosed block through EOF.
            const native = yield* call(
              `(selector) => {
              try { return document.querySelectorAll(selector).length }
              catch { return -1 }
            }`,
              [string(selector)]
            )
            assert(native._tag === "Value" && native.value.type === "number")
            const actual = yield* send({ op: "count", steps: [{ _tag: "Css", selector }] })
            if (native.value.value === -1) {
              assert.strictEqual(actual._tag, "InvalidSelector")
            } else assert.strictEqual(count(actual), native.value.value)
          }), timeout)

        it.effect("ends a CSS bad string at a newline inside a forgiving pseudo-class", () =>
          Effect.gen(function*() {
            const { call, send } = yield* open(
              backend,
              `<div id="host"></div>
<script>document.getElementById("host").attachShadow({ mode: "open" }).innerHTML = '<p></p>'</script>`
            )
            const selector = ":is(div, \"\n) > p"
            const native = yield* call(
              `(selector) => {
              const box = document.createElement('section');
              box.innerHTML = '<div><p></p></div>';
              try { return box.querySelectorAll(selector).length }
              catch { return -1 }
            }`,
              [string(selector)]
            )
            assert(native._tag === "Value" && native.value.type === "number")
            const actual = yield* send({ op: "count", steps: [{ _tag: "Css", selector }] })
            if (native.value.value === -1) {
              assert.strictEqual(actual._tag, "InvalidSelector")
            } else {
              assert.strictEqual(native.value.value, 1)
              assert.strictEqual(count(actual), 1)
            }
          }), timeout)

        it.effect("reads a CSS nesting selector outside a style rule as the scope", () =>
          Effect.gen(function*() {
            const { call, send } = yield* open(backend, "<div><p></p></div>")
            const selector = "& > p, :is(&) > div > p"
            const native = yield* call("(selector) => document.querySelectorAll(selector).length", [string(selector)])
            assert.deepStrictEqual(native, { _tag: "Value", value: { type: "number", value: 0 } })
            assert.strictEqual(count(yield* send({ op: "count", steps: [{ _tag: "Css", selector }] })), 0)
          }), timeout)

        it.effect(
          "crosses an open shadow boundary with a CSS combinator, from the host to its shadow tree",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<section><host-tag id="host"></host-tag></section>
<script>document.getElementById("host").attachShadow({ mode: "open" }).innerHTML = '<p class="child">Inside</p>'</script>`
              )
              const css = (selector: string) =>
                send({ op: "count", steps: [{ _tag: "Css", selector }] }).pipe(Effect.map(count))
              assert.strictEqual(yield* css(".child"), 1)
              // The host is the parent of its shadow tree's top-level elements, and an ancestor of all of it.
              assert.strictEqual(yield* css("host-tag > .child"), 1)
              assert.strictEqual(yield* css("section .child"), 1)
            }),
          timeout
        )

        it.effect(
          "walks CSS combinators over open shadow trees, keeping siblings and pseudo-class arguments in one tree",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<section><span class="before"></span><outer-host id="outer"></outer-host><closed-host id="closed"></closed-host></section>
<script>
document.getElementById("outer").attachShadow({ mode: "open" }).innerHTML =
  '<i class="first"></i><div class="mid"><inner-host id="inner"></inner-host></div>'
document.getElementById("outer").shadowRoot.getElementById("inner").attachShadow({ mode: "open" }).innerHTML =
  '<p class="deep">Deep</p>'
document.getElementById("closed").attachShadow({ mode: "closed" }).innerHTML = '<p class="deep">Closed</p>'
</script>`
              )
              const css = (selector: string) => send({ op: "count", steps: [{ _tag: "Css", selector }] })
              // A descendant combinator crosses each open boundary on the way up, through a nested root
              assert.strictEqual(count(yield* css("section .deep")), 1)
              assert.strictEqual(count(yield* css(".mid .deep")), 1)
              assert.strictEqual(count(yield* css("section > outer-host .mid > inner-host > .deep")), 1)
              // Siblings stay in their tree: the host's light siblings aren't its shadow tree's
              assert.strictEqual(count(yield* css(".first + .mid")), 1)
              assert.strictEqual(count(yield* css(".before + .first")), 0)
              assert.strictEqual(count(yield* css(".before ~ .mid")), 0)
              // A combinator inside a pseudo-class's argument keeps its native meaning, within one tree
              assert.strictEqual(count(yield* css(":is(outer-host > .mid)")), 0)
              assert.strictEqual(count(yield* css("outer-host:has(> .mid)")), 0)
              // A closed root is never searched
              assert.strictEqual(count(yield* css("closed-host > .deep")), 0)
              const invalid = yield* css("section > p[")
              assert.strictEqual(invalid._tag, "InvalidSelector")
            }),
          timeout
        )

        it.effect("matches CSS compounds under a shadow host scope", () =>
          Effect.gen(function*() {
            const { send } = yield* open(
              backend,
              `<section><host-tag id="host"></host-tag></section>
<script>document.getElementById("host").attachShadow({ mode: "open" }).innerHTML = '<div class="a"><p data-label="x > y, (z)" class="b"></p></div>'</script>`
            )
            for (
              const selector of [
                ".a > .b",
                "host-tag > .a > .b",
                "section .b",
                ":is(.a, :not(div)) > [data-label=\"x > y, (z)\"]"
              ]
            ) {
              assert.strictEqual(
                count(
                  yield* send({
                    op: "count",
                    steps: [
                      { _tag: "Css", selector: "host-tag" },
                      { _tag: "Css", selector }
                    ]
                  })
                ),
                1,
                selector
              )
            }
            assert.strictEqual(
              count(
                yield* send({
                  op: "count",
                  steps: [
                    { _tag: "Css", selector: ".a" },
                    { _tag: "Css", selector: ":scope > .b" }
                  ]
                })
              ),
              1
            )
          }), timeout)

        it.effect("preserves a CSS scope name separated from its colon by a comment", () =>
          Effect.gen(function*() {
            const { send } = yield* open(backend, "<section><p></p><div><p></p></div></section>")
            assert.strictEqual(
              count(
                yield* send({
                  op: "count",
                  steps: [
                    { _tag: "Css", selector: "section" },
                    { _tag: "Css", selector: ":/**/scope > p" }
                  ]
                })
              ),
              1
            )
          }), timeout)

        it.effect("consumes a CRLF ending a CSS hex escape as one newline", () =>
          Effect.gen(function*() {
            const { send } = yield* open(backend, "<div class=\"abc\"></div>")
            assert.strictEqual(
              count(
                yield* send({
                  op: "count",
                  steps: [
                    { _tag: "Css", selector: ".a\\62\r\nc" }
                  ]
                })
              ),
              1
            )
          }), timeout)

        it.effect("keeps CSS comments inside compounds", () =>
          Effect.gen(function*() {
            const { send } = yield* open(backend, "<div class=\"target\"></div>")
            assert.strictEqual(
              count(yield* send({ op: "count", steps: [{ _tag: "Css", selector: "div/**/.target" }] })),
              1
            )
          }), timeout)

        it.effect("keeps non-ASCII whitespace in CSS identifiers", () =>
          Effect.gen(function*() {
            const { send } = yield* open(backend, "<div class=\"a\u00a0b\"></div>")
            assert.strictEqual(count(yield* send({ op: "count", steps: [{ _tag: "Css", selector: ".a\u00a0b" }] })), 1)
          }), timeout)

        it.effect("preserves escaped CSS scope in a chained selector", () =>
          Effect.gen(function*() {
            const { send } = yield* open(backend, "<section><p></p><div><p></p></div></section>")
            const steps: ReadonlyArray<Engine.Step> = [
              { _tag: "Css", selector: "section" },
              { _tag: "Css", selector: ":sc\\6f pe > p" }
            ]
            assert.strictEqual(count(yield* send({ op: "count", steps })), 1)
          }), timeout)

        it.effect("does not treat CSS attribute text as the scope pseudo-class", () =>
          Effect.gen(function*() {
            const { send } = yield* open(
              backend,
              `<host-tag id="host" data-label=":scope"></host-tag>
<script>document.getElementById("host").attachShadow({ mode: "open" }).innerHTML = '<p class="child"></p>'</script>`
            )
            assert.strictEqual(
              count(
                yield* send({
                  op: "count",
                  steps: [
                    { _tag: "Css", selector: "host-tag[data-label=\":scope\"] > .child" }
                  ]
                })
              ),
              1
            )
          }), timeout)

        it.effect("rejects malformed CSS after an empty scope", () =>
          Effect.gen(function*() {
            const { send } = yield* open(backend, "<p></p>")
            const result = yield* send({
              op: "count",
              steps: [
                { _tag: "Css", selector: ".missing" },
                { _tag: "Css", selector: "section > p[" }
              ]
            })
            assert.strictEqual(result._tag, "InvalidSelector")
          }), timeout)

        it.effect("matches test ids exactly as written, by string or by pattern", () =>
          Effect.gen(function*() {
            const { send } = yield* open(
              backend,
              `<p data-testid="row-1">a</p><p data-testid="row-2">b</p><p data-testid="Row-3">c</p>` +
                `<p data-testid="row  4">d</p><p data-testid=" row-5">e</p><p>none</p>`
            )
            const testId = (matcher: Engine.TextMatcher) =>
              send({ op: "count", steps: [{ _tag: "TestId", matcher, attribute: "data-testid" }] }).pipe(
                Effect.map(count)
              )
            const pattern = (source: string, flags = ""): Engine.TextMatcher => ({ _tag: "RegExp", source, flags })
            // A string is exact, case-sensitive and compared with the raw value.
            assert.strictEqual(yield* testId(text("row-1", true)), 1)
            assert.strictEqual(yield* testId(text("row", true)), 0)
            assert.strictEqual(yield* testId(text("row-3", true)), 0)
            assert.strictEqual(yield* testId(text("row-5", true)), 0)
            // A pattern is tested against the raw value, with its own flags.
            assert.strictEqual(yield* testId(pattern("^row-")), 2)
            assert.strictEqual(yield* testId(pattern("^row-", "i")), 3)
            assert.strictEqual(yield* testId(pattern("row  4")), 1)
            assert.strictEqual(yield* testId(pattern("^row 4$")), 0)
            assert.strictEqual(yield* testId(pattern("^ row-5$")), 1)
            // An element without the attribute never matches, even a pattern that matches the empty string.
            assert.strictEqual(yield* testId(pattern("")), 5)
          }), timeout)

        it.effect(
          "searches a scope's own open shadow root, and a root nested in it, with every kind of step",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<div id="host"></div><div id="outer"></div>
<script>
document.getElementById("host").attachShadow({ mode: "open" }).innerHTML =
  '<button title="tip" data-testid="go">Go</button><label>Name <input placeholder="who"></label>' +
  '<img alt="logo"><p>Hello</p><div id="inner"></div>'
document.getElementById("host").shadowRoot.getElementById("inner").attachShadow({ mode: "open" }).innerHTML =
  "<button>Deep</button>"
document.getElementById("outer").attachShadow({ mode: "open" }).innerHTML =
  "<div><span>chained</span></div>"
</script>`
              )
              const host: Engine.Step = { _tag: "Css", selector: "#host" }
              const inHost = (step: Engine.Step) => send({ op: "count", steps: [host, step] }).pipe(Effect.map(count))
              assert.strictEqual(yield* inHost({ _tag: "Css", selector: "button" }), 2)
              assert.strictEqual(yield* inHost(role("button", text("Go"))), 1)
              assert.strictEqual(yield* inHost(role("button", text("Deep"))), 1)
              assert.strictEqual(yield* inHost({ _tag: "Text", matcher: text("Hello") }), 1)
              assert.strictEqual(yield* inHost({ _tag: "Label", matcher: text("Name") }), 1)
              assert.strictEqual(yield* inHost({ _tag: "Placeholder", matcher: text("who") }), 1)
              assert.strictEqual(yield* inHost({ _tag: "AltText", matcher: text("logo") }), 1)
              assert.strictEqual(yield* inHost({ _tag: "Title", matcher: text("tip") }), 1)
              assert.strictEqual(
                yield* inHost({ _tag: "TestId", matcher: text("go", true), attribute: "data-testid" }),
                1
              )
              const hasDeep: Engine.Step = {
                _tag: "Filter",
                hasText: null,
                hasNotText: null,
                has: [role("button", text("Deep"))],
                hasNot: null,
                visible: null
              }
              // The host and the nested root's host both have the button under them.
              assert.strictEqual(
                count(yield* send({ op: "count", steps: [{ _tag: "Css", selector: "div" }, hasDeep] })),
                2
              )
              const chain = [
                { _tag: "Css", selector: "div" },
                { _tag: "Css", selector: "div" },
                { _tag: "Css", selector: "span" }
              ] as const
              assert.strictEqual(count(yield* send({ op: "count", steps: chain })), 1)
            }),
          timeout
        )

        it.effect(
          "times out a rendered action with a zero cap without changing the target",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(backend, "<select><option>Red</option><option>Blue</option></select>")
              const steps = [{ _tag: "Css", selector: "select" }] as const
              const response = yield* send({
                op: "act",
                steps,
                checks: { ...all, rendered: true, stable: 0, inViewport: false, receivesPointer: false },
                cap: 0,
                action: { _tag: "Select", choices: [{ label: "Blue" }] },
                apply: true
              })
              const value = yield* send({ op: "read", steps, read: { _tag: "Value" } })
              assert.deepStrictEqual(
                { response, value },
                {
                  response: {
                    _tag: "NotReady",
                    reason: { _tag: "NoMatch" },
                    history: [],
                    scrolled: false,
                    checked: false
                  },
                  value: { _tag: "Read", value: "Red" }
                }
              )
            }),
          timeout
        )

        it.effect("rechecks a label's enabled state after focusing its control for fill", () =>
          Effect.gen(function*() {
            const { send, adapter, page } = yield* open(
              backend,
              // aria-disabled disables only an element whose role supports it, so the label's part is a group
              `<label for="field"><span id="part" role="group">Date</span></label>
<input id="field" type="date" value="2026-01-01"
  onfocus="document.getElementById('part').setAttribute('aria-disabled', 'true')">`
            )
            yield* adapter.activatePage(page)
            const response = yield* send({
              op: "act",
              steps: [{ _tag: "Css", selector: "#part" }],
              checks: { ...all, editable: true, inViewport: false, stable: 0, receivesPointer: false },
              cap: 1000,
              action: { _tag: "Fill", value: "2026-02-02" },
              apply: true,
              sample: true
            })
            const value = yield* send({
              op: "read",
              steps: [{ _tag: "Css", selector: "#field" }],
              read: { _tag: "Value" }
            })
            const disabled = yield* send({
              op: "read",
              steps: [{ _tag: "Css", selector: "#part" }],
              read: { _tag: "Attribute", name: "aria-disabled" }
            })
            assert.deepStrictEqual(disabled, { _tag: "Read", value: "true" })
            assert.deepStrictEqual(value, { _tag: "Read", value: "2026-01-01" })
            assert(response._tag === "NotReady", JSON.stringify(response))
            assert.deepStrictEqual(response.reason, { _tag: "Disabled" })
          }), timeout)

        it.effect("reads and acts on the control a label stands for", () =>
          Effect.gen(function*() {
            const { send } = yield* open(
              backend,
              `<label id="off">Off <input disabled value="x"></label>
<label id="locked">Locked <input readonly value="kept"></label>
<label id="agree">Agree <input type="checkbox" checked></label>
<label id="own" role="checkbox" aria-checked="false">Own <input type="checkbox" checked></label>
<label id="name">Name <input value="Ada"></label>
<label id="colour">Colour <select><option>Red</option><option>Blue</option></select></label>
<label id="upload">Upload <input type="file"></label>`
            )
            const steps = (id: string): ReadonlyArray<Engine.Step> => [{ _tag: "Css", selector: `#${id}` }]
            const read = Effect.fnUntraced(function*(id: string, read: Engine.Read) {
              const response = yield* send({ op: "read", steps: steps(id), read })
              assert(response._tag === "Read", JSON.stringify(response))
              return response.value
            })
            const expect = Effect.fnUntraced(function*(id: string, expectation: Engine.Expectation) {
              const response = yield* send({ op: "expect", steps: steps(id), cap: 0, expectation })
              assert(response._tag === "Expected", JSON.stringify(response))
              return response.passed
            })
            const edit: Engine.Checks = { ...all, editable: true, inViewport: false, stable: 0, receivesPointer: false }
            const act = (id: string, action: Engine.Action, checks: Engine.Checks = edit) =>
              send({ op: "act", steps: steps(id), checks, cap: 1000, action, apply: true, sample: true })
            assert.isFalse(yield* read("off", { _tag: "Enabled" }))
            assert.isTrue(yield* expect("off", { _tag: "Disabled" }))
            assert.isFalse(yield* read("locked", { _tag: "Editable" }))
            assert.isFalse(yield* expect("locked", { _tag: "Editable" }))
            assert.isTrue(yield* read("name", { _tag: "Editable" }))
            assert.isTrue(yield* read("agree", { _tag: "Checked" }))
            assert.isTrue(yield* expect("agree", { _tag: "Checked", expected: "checked" }))
            // An ARIA checkable label keeps its own state
            assert.isFalse(yield* read("own", { _tag: "Checked" }))
            assert.strictEqual(yield* read("name", { _tag: "Value" }), "Ada")
            assert.isTrue(
              yield* expect("name", { _tag: "Value", expected: { _tag: "String", value: "Ada", exact: true } })
            )
            const disabled = yield* act("off", { _tag: "Fill", value: "y" })
            assert(disabled._tag === "NotReady", JSON.stringify(disabled))
            assert.deepStrictEqual(disabled.reason, { _tag: "Disabled" })
            const locked = yield* act("locked", { _tag: "Fill", value: "y" })
            assert(locked._tag === "NotReady", JSON.stringify(locked))
            assert.deepStrictEqual(locked.reason, { _tag: "ReadOnly" })
            const filled = yield* act("name", { _tag: "Fill", value: "Grace" })
            assert(filled._tag === "Ready", JSON.stringify(filled))
            assert.strictEqual(filled.fill, "type")
            const focused = yield* send({
              op: "expect",
              steps: [{ _tag: "Css", selector: "#name input" }],
              cap: 0,
              expectation: { _tag: "Focused" }
            })
            assert(focused._tag === "Expected" && focused.passed, JSON.stringify(focused))
            const selected = yield* act(
              "colour",
              { _tag: "Select", choices: [{ label: "Blue" }] },
              { ...edit, editable: false }
            )
            assert(selected._tag === "Ready", JSON.stringify(selected))
            assert.deepStrictEqual(selected.selected, ["Blue"])
            assert.strictEqual(yield* read("colour", { _tag: "Value" }), "Blue")
            const upload = yield* act("upload", { _tag: "FileInput" }, { ...edit, editable: false, visible: false })
            assert(upload._tag === "Ready", JSON.stringify(upload))
          }), timeout)
        it.effect(
          "checks actionability at each frame: ready, covered, disabled, scrolled into view",
          () =>
            Effect.gen(function*() {
              const { adapter, call, page, send } = yield* open(
                backend,
                `<button id="go">Go</button>
<div style="position:relative"><button id="under">Under</button>
<div style="position:absolute;inset:0;background:white" class="overlay">Saving</div></div>
<button id="off" disabled>Off</button>
<div style="height:3000px"></div><button id="far" onclick="this.dataset.clicked = 'yes'">Far</button>`,
                countFrames(`document.querySelector("#far").hidden = false`)
              )
              const act = (selector: string, checks = all, sample = false) =>
                send({
                  op: "act",
                  steps: [{ _tag: "Css", selector }],
                  checks,
                  sample,
                  cap: 1000,
                  action: { _tag: "Point", position: null, guard: false },
                  apply: false
                })
              const ready = yield* act("#go")
              assert(ready._tag === "Ready", JSON.stringify(ready))
              assert.isAbove(ready.point?.x ?? 0, 0)
              const covered = yield* act("#under")
              assert(covered._tag === "NotReady")
              assert.deepStrictEqual(covered.reason, { _tag: "Covered", by: `div.overlay "Saving"` })
              const disabled = yield* act("#off")
              assert(disabled._tag === "NotReady")
              assert.deepStrictEqual(disabled.reason, { _tag: "Disabled" })
              const far = yield* act("#far")
              assert(far._tag === "Ready", JSON.stringify(far))
              assert.isTrue(far.scrolled)
              const hide = yield* call(
                `() => {
              window.scrollTo(0, 0);
              document.querySelector("#far").hidden = true;
              document.querySelector("#off").hidden = true;
            }`,
                []
              )
              assert(hide._tag === "Value")
              const immediate = { ...all, rendered: false, visible: false, stable: 0 }
              const hiddenDisabled = yield* act("#off", immediate, true)
              assert(hiddenDisabled._tag === "NotReady", JSON.stringify(hiddenDisabled))
              assert.deepStrictEqual(hiddenDisabled.reason, { _tag: "Disabled" })
              const shownLater = yield* act("#far", immediate)
              assert(shownLater._tag === "Ready" && shownLater.point !== null, JSON.stringify(shownLater))
              assert.isTrue(shownLater.scrolled)
              const modifiers = { alt: false, control: false, meta: false, shift: false }
              yield* adapter.dispatchInput(page, [
                {
                  _tag: "Mouse",
                  type: "down",
                  ...shownLater.point,
                  button: "left",
                  clickCount: 1,
                  modifiers,
                  buttons: 1
                },
                { _tag: "Mouse", type: "up", ...shownLater.point, button: "left", clickCount: 1, modifiers, buttons: 0 }
              ])
              const clicked = yield* send({
                op: "read",
                steps: [{ _tag: "Css", selector: "#far" }],
                read: { _tag: "Attribute", name: "data-clicked" }
              })
              assert.deepStrictEqual(clicked, { _tag: "Read", value: "yes" })
              const none = yield* act("#missing")
              assert(none._tag === "NotReady")
              assert.deepStrictEqual(none.reason, { _tag: "NoMatch" })
              const twice = yield* act("button")
              assert(twice._tag === "Strict")
              assert.strictEqual(twice.count, 4)
            }),
          timeout
        )
        it.effect(
          "rejects a raw-engine service worker registration left for the next case",
          () =>
            Effect.gen(function*() {
              const { origin } = yield* site
              const call = Effect.fnUntraced(
                function*(opened: Effect.Success<ReturnType<typeof open>>, functionDeclaration: string) {
                  const realm = yield* opened.adapter.realm(opened.document, { _tag: "Main" })
                  return yield* opened.adapter.evaluate(realm, {
                    functionDeclaration,
                    arguments: [],
                    awaitPromise: true,
                    result: "value",
                    userActivation: false
                  })
                }
              )
              const leaked = yield* Effect.scoped(Effect.gen(function*() {
                const opened = yield* open(backend, "<p>register</p>", undefined, origin)
                const registered = yield* call(
                  opened,
                  `async () => {
                await navigator.serviceWorker.register("/sw.js");
                await navigator.serviceWorker.ready;
                return (await navigator.serviceWorker.getRegistrations()).length;
              }`
                )
                assert.deepStrictEqual(registered, { _tag: "Value", value: { type: "number", value: 1 } })
              })).pipe(Effect.exit)
              const next = yield* Effect.scoped(Effect.gen(function*() {
                const opened = yield* open(backend, "<p>next</p>", undefined, origin)
                return yield* call(
                  opened,
                  `async () => {
                const registrations = await navigator.serviceWorker.getRegistrations();
                await Promise.all(registrations.map(registration => registration.unregister()));
                return registrations.length;
              }`
                )
              })).pipe(Effect.exit)
              assert.isTrue(
                Exit.isFailure(leaked),
                `cleanup accepted a service worker; next case: ${JSON.stringify(next)}`
              )
              assert.include(String(Exit.isFailure(leaked) ? leaked.cause : ""), "worker")
              assert.deepStrictEqual(next, Exit.succeed({ _tag: "Value", value: { type: "number", value: 0 } }))
            }),
          timeout
        )

        it.effect("rejects raw-engine storage left by a closed second page", () =>
          Effect.gen(function*() {
            const { origin, crossSite } = yield* site
            const leaked = yield* Effect.scoped(Effect.gen(function*() {
              const opened = yield* open(backend, "<p>first</p>", undefined, origin)
              const second = yield* opened.adapter.createPage(opened.context)
              const navigation = yield* opened.adapter.navigate(second, `${crossSite}/fixture`, {
                referrer: Option.none(),
                referrerPolicy: Option.none()
              })
              const ended = yield* opened.facts.when("NavigationEnded", (fact) => fact.navigation === navigation)
              assert(ended.outcome._tag === "Committed")
              const realm = yield* opened.adapter.realm(ended.outcome.document, { _tag: "Main" })
              const written = yield* opened.adapter.evaluate(realm, {
                functionDeclaration:
                  "() => { localStorage.setItem(\"closed-page\", \"left\"); return localStorage.getItem(\"closed-page\") }",
                arguments: [],
                awaitPromise: true,
                result: "value",
                userActivation: false
              })
              assert.deepStrictEqual(written, { _tag: "Value", value: { type: "string", value: "left" } })
              yield* opened.adapter.closePage(second, { runBeforeUnload: false })
              yield* opened.facts.when("NavigableRemoved", (fact) => fact.navigable === second)
            })).pipe(Effect.exit)
            const next = yield* Effect.scoped(Effect.gen(function*() {
              const opened = yield* open(backend, "<p>next</p>", undefined, crossSite)
              return yield* opened.call(
                "() => { const value = localStorage.getItem(\"closed-page\"); localStorage.clear(); return value }",
                []
              )
            }))
            assert.isTrue(
              Exit.isFailure(leaked),
              `cleanup accepted the closed page's storage; next case: ${JSON.stringify(next)}`
            )
            assert.include(String(Exit.isFailure(leaked) ? leaked.cause : ""), "localStorage")
            assert.deepStrictEqual(next, { _tag: "Value", value: { type: "null" } })
          }), timeout)

        it.effect("rejects a raw-engine popup left open after its opener closes", () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const leaked = yield* Effect.scoped(Effect.gen(function*() {
              const opened = yield* open(backend, "<p>opener</p>", undefined, origin)
              const realm = yield* opened.adapter.realm(opened.document, { _tag: "Main" })
              const result = yield* opened.adapter.evaluate(realm, {
                functionDeclaration: `() => new Promise(resolve => {
                  const popup = window.open("/fixture?popup");
                  if (!popup) return resolve(false);
                  popup.addEventListener("load", () => resolve(true), { once: true });
                })`,
                arguments: [],
                awaitPromise: true,
                result: "value",
                userActivation: true
              })
              assert.deepStrictEqual(result, { _tag: "Value", value: { type: "boolean", value: true } })
            })).pipe(Effect.exit)
            assert.isTrue(Exit.isFailure(leaked))
            assert.include(String(Exit.isFailure(leaked) ? leaked.cause : ""), "page(s) open")
            yield* Effect.scoped(open(backend, "<p>next</p>", undefined, origin))
          }), timeout)

        for (const source of ["previous document", "cross-origin frame"] as const) {
          it.effect(
            `rejects raw-engine storage left by a ${source} and replaces the context`,
            () =>
              Effect.gen(function*() {
                const { origin, crossSite } = yield* site
                // Keep the server alive across both cases, as a suite-level fixture would be.
                const leaked = yield* Effect.scoped(Effect.gen(function*() {
                  const child = `${crossSite}/fixture?html=${
                    encodeURIComponent(
                      "<script>localStorage.setItem(\"left\", \"1\")</script>"
                    )
                  }`
                  const opened = yield* open(
                    backend,
                    source === "cross-origin frame" ? `<iframe src="${child}"></iframe>` : "<p>first</p>",
                    source === "previous document" ? "() => localStorage.setItem(\"left\", \"1\")" : undefined,
                    origin
                  )
                  if (source === "previous document") {
                    const navigation = yield* opened.adapter.navigate(opened.page, `${crossSite}/fixture`, {
                      referrer: Option.none(),
                      referrerPolicy: Option.none()
                    })
                    const ended = yield* opened.facts.when("NavigationEnded", (fact) => fact.navigation === navigation)
                    assert(ended.outcome._tag === "Committed")
                    const document = ended.outcome.document
                    yield* opened.facts.when(
                      "DocumentReadiness",
                      (fact) => fact.document === document && fact.readiness === "complete"
                    )
                  }
                  return opened.context
                })).pipe(Effect.exit)
                // Read and clear the actual leftover before asserting, so this regression cannot poison later cases.
                const next = yield* Effect.scoped(Effect.gen(function*() {
                  const child = `${crossSite}/fixture?html=${
                    encodeURIComponent(
                      "<script>parent.postMessage(localStorage.getItem(\"left\"), \"*\"); localStorage.clear()</script>"
                    )
                  }`
                  const opened = yield* open(
                    backend,
                    source === "previous document" ?
                      "<p>next</p>" :
                      `<script>globalThis.stored = new Promise(resolve => addEventListener("message", event => resolve(event.data), { once: true }))</script><iframe src="${child}"></iframe>`,
                    undefined,
                    origin
                  )
                  const realm = yield* opened.adapter.realm(opened.document, { _tag: "Main" })
                  const stored = yield* opened.adapter.evaluate(realm, {
                    functionDeclaration: source === "previous document"
                      ? "() => { const value = localStorage.getItem(\"left\"); localStorage.clear(); return value }"
                      : "() => globalThis.stored",
                    arguments: [],
                    awaitPromise: true,
                    result: "value",
                    userActivation: false
                  })
                  return { context: opened.context, stored }
                }))
                assert.isTrue(
                  Exit.isFailure(leaked),
                  `cleanup accepted the leak; the next case read ${JSON.stringify(next.stored)}`
                )
                assert.include(String(Exit.isFailure(leaked) ? leaked.cause : ""), "localStorage")
                assert.deepStrictEqual(next.stored, { _tag: "Value", value: { type: "null" } })
              }),
            timeout
          )
        }

        // About the harness's contexts themselves, so each half opens a context of its own
        it.effect(
          "keeps raw-engine documents, realms and storage private to each scoped context",
          () =>
            Effect.gen(function*() {
              const { origin } = yield* site
              const first = yield* Effect.scoped(Effect.gen(function*() {
                const opened = yield* open(backend, "<p>First</p>", undefined, origin, "fresh")
                const written = yield* opened.call(
                  `() => {
                localStorage.setItem("engine-fixture", "first");
                document.cookie = "engineFixture=first; path=/";
                globalThis.engineFixture = "first";
                return JSON.stringify({
                  storage: localStorage.getItem("engine-fixture"),
                  cookie: document.cookie,
                  global: globalThis.engineFixture
                });
              }`,
                  []
                )
                assert(written._tag === "Value" && written.value.type === "string")
                assert.deepStrictEqual(JSON.parse(written.value.value), {
                  storage: "first",
                  cookie: "engineFixture=first",
                  global: "first"
                })
                return opened
              }))
              yield* Effect.scoped(Effect.gen(function*() {
                const second = yield* open(backend, "<p>Second</p>", undefined, origin, "fresh")
                assert.strictEqual(first.adapter, second.adapter)
                assert.notStrictEqual(first.context, second.context)
                assert.notStrictEqual(first.page, second.page)
                assert.notStrictEqual(first.document, second.document)
                assert.notStrictEqual(first.realm, second.realm)
                const fresh = yield* second.call(
                  `() => JSON.stringify({
                storage: localStorage.getItem("engine-fixture"),
                cookie: document.cookie,
                global: typeof globalThis.engineFixture
              })`,
                  []
                )
                assert(fresh._tag === "Value" && fresh.value.type === "string")
                assert.deepStrictEqual(JSON.parse(fresh.value.value), {
                  storage: null,
                  cookie: "",
                  global: "undefined"
                })
                assert.strictEqual(
                  count(yield* second.send({ op: "count", steps: [{ _tag: "Text", matcher: text("Second") }] })),
                  1
                )
              }))
            }),
          timeout
        )

        // A form's named controls, and the document's named images, forms and embeds, are properties of the form or
        // the document that win over the built-in ones, in whichever worlds the browser exposes them to.
        it.effect(
          "reads a form's role, name and action point when its controls are named for DOM members",
          () =>
            Effect.gen(function*() {
              const controls = ["localName", "tagName", "nodeName", "id", "getAttribute", "hasAttribute"]
                .map((name) => `<input name="${name}">`).join("")
              const { send } = yield* open(backend, `<form aria-label="Signup">${controls}<button>Join</button></form>`)
              const form = role("form", text("Signup", true))
              assert.strictEqual(count(yield* send({ op: "count", steps: [form] })), 1)
              const response = yield* send({ ...point(0), steps: [form], checks: { ...all, stable: 0 } })
              assert.strictEqual(response._tag, "Ready", JSON.stringify(response))
            }),
          timeout
        )

        it.effect(
          "finds roles elsewhere on a page whose form has a control named getAttribute",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(backend, `<form><input name="getAttribute"></form><button>Go</button>`)
              assert.strictEqual(count(yield* send({ op: "count", steps: [role("button")] })), 1)
            }),
          timeout
        )

        for (const member of ["firstElementChild", "nextElementSibling"] as const) {
          it.effect(`walks the real tree when a form control is named ${member}`, () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<form><button>Inside</button><input name="${member}"></form><button>Outside</button>`
              )
              assert.strictEqual(count(yield* send({ op: "count", steps: [role("button")] })), 2)
            }), timeout)
        }

        it.effect(
          "infers a nearby snapshot label when a form control is named previousElementSibling",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<span>Nearby</span><form tabindex="0"><input name="previousElementSibling"></form>`
              )
              const response = yield* send({
                op: "snapshot",
                steps: [{ _tag: "Css", selector: "form" }],
                interactivity: true,
                depth: 0
              })
              assert(response._tag === "Snapshot")
              assert.deepStrictEqual(response.root.name, { _tag: "Inferred", value: "Nearby", from: "nearbyLabel" })
            }),
          timeout
        )

        for (const member of ["scrollWidth", "clientWidth", "scrollHeight", "clientHeight"] as const) {
          it.effect(`scrolls a form ancestor when its control is named ${member}`, () =>
            Effect.gen(function*() {
              const horizontal = member.endsWith("Width")
              const { send } = yield* open(
                backend,
                `<form style="width:100px;height:100px;overflow:auto;position:relative">` +
                  `<input type="hidden" name="${member}">` +
                  `<div style="${horizontal ? "width:400px;height:50px" : "height:400px;width:50px"}">` +
                  `<button id="go" style="position:absolute;${
                    horizontal ? "left:200px;top:10px" : "top:200px;left:10px"
                  }">Go</button>` +
                  `</div></form>`
              )
              const response = yield* send({ ...point(0), checks: { ...all, stable: 0 } })
              assert.strictEqual(response._tag, "Ready", JSON.stringify(response))
            }), timeout)
        }

        it.effect("does not treat form controls named labels as native labels", () =>
          Effect.gen(function*() {
            const { send } = yield* open(
              backend,
              `<form aria-labelledby="missing" title="Signup"><input type="submit" name="labels" value="Wrong"><input type="submit" name="labels" value="Name"></form>`
            )
            assert.strictEqual(count(yield* send({ op: "count", steps: [role("form", text("Signup", true))] })), 1)
          }), timeout)

        it.effect(
          "describes strict form matches whose controls shadow description members",
          () =>
            Effect.gen(function*() {
              const controls = ["id", "matches", "closest"].map((name) => `<input name="${name}">`).join("")
              const { send } = yield* open(backend, `<form id="first">${controls}</form><form id="second"></form>`)
              const response = yield* send({ ...point(0), steps: [{ _tag: "Css", selector: "form" }] })
              assert(response._tag === "Strict")
              assert.deepStrictEqual(
                response.candidates.map((candidate) => candidate.description),
                ["form#first", "form#second"]
              )
            }),
          timeout
        )

        it.effect("reads the document root and hit test through named document elements", () =>
          Effect.gen(function*() {
            const { send } = yield* open(
              backend,
              `<form name="documentElement"></form><img name="elementFromPoint"><img name="elementsFromPoint"><button id="go">Go</button>`
            )
            const response = yield* send({ ...point(0), checks: { ...all, stable: 0 } })
            assert.strictEqual(response._tag, "Ready", JSON.stringify(response))
            const snapshot = yield* send({ op: "snapshot", steps: null, interactivity: false, depth: null })
            assert(snapshot._tag === "Snapshot")
            assert.include(JSON.stringify(snapshot.root), "\"Go\"")
          }), timeout)

        it.effect(
          "scrolls a body's explicit point on a page with a form named documentElement",
          () =>
            Effect.gen(function*() {
              const { send } = yield* open(
                backend,
                `<!doctype html><style>html{overflow:hidden}body{margin:0;width:100px;overflow:auto}</style>
                <form name="documentElement"></form><div id="go" style="width:4000px;height:30px"></div>`
              )
              const request = point(0)
              const response = yield* send({
                ...request,
                checks: { ...request.checks, receivesPointer: false },
                action: { _tag: "Point", position: { x: 1900, y: 8 }, guard: false }
              })
              assert(response._tag === "Ready", JSON.stringify(response))
            }),
          timeout
        )

        it.effect("scrolls an explicit point inside a form named body", () =>
          Effect.gen(function*() {
            const { send } = yield* open(
              backend,
              `<!doctype html><form name="body" style="width:100px;overflow:hidden">
                <div id="go" style="width:4000px;height:30px"></div>
              </form>`
            )
            const request = point(0)
            const response = yield* send({
              ...request,
              checks: { ...request.checks, receivesPointer: false },
              action: { _tag: "Point", position: { x: 1900, y: 8 }, guard: false }
            })
            assert(response._tag === "Ready", JSON.stringify(response))
          }), timeout)

        it.effect("sees focus on a page with an image named activeElement", () =>
          Effect.gen(function*() {
            const { send } = yield* open(backend, `<img name="activeElement"><input id="go">`)
            const focused = yield* send({
              ...point(0),
              checks: { ...all, stable: 0, receivesPointer: false },
              action: { _tag: "Focus" },
              apply: true
            })
            assert.strictEqual(focused._tag, "Ready", JSON.stringify(focused))
            const response = yield* send({
              op: "expect",
              steps: [{ _tag: "Css", selector: "#go" }],
              cap: 0,
              expectation: { _tag: "Focused" }
            })
            assert(response._tag === "Expected" && response.passed, JSON.stringify(response))
          }), timeout)
      }
    )
    beforeEach(({ task }) =>
      Effect.runPromise(
        isolated.has(task.name) ? shared.reset : shared.prepare
      )
    )
  })
