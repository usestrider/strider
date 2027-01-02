/** Controlled CDP ordering for races that need not rely on browser timing. */
import { assert, describe, it } from "@effect/vitest"
import { Url } from "@usestrider/browser"
import { CdpConnection } from "@usestrider/browser/protocol"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import * as Scope from "effect/Scope"
import * as Kit from "../src/internal/adapterKit.ts"
import * as Claims from "../src/internal/cdpAdapter/claims.ts"
import { removeUserContext } from "../src/internal/cdpAdapter/contexts.ts"
import { ContextEntry, type PageEntry, type State } from "../src/internal/cdpAdapter/state.ts"
import type * as ProtocolClient from "../src/internal/protocolClient.ts"
import { makeBrowser } from "./utils/FakeBrowser.ts"

const harness = Effect.fnUntraced(
  function*(sibling?: "closing" | "empty", dropped?: "connection" | "subscription", emptyTabs = 0) {
    const wire = yield* makeBrowser
    const client = yield* CdpConnection.make(wire.transport)
    const subscriptionScope = yield* Scope.fork(yield* Effect.scope)
    const identity = {
      ...client,
      session: (id: Parameters<typeof client.session>[0]) =>
        client.session(id).pipe(Effect.map((session) => ({
          ...session,
          subscribe:
            ((...args: Parameters<typeof session.subscribe>) =>
              session.subscribe(...args).pipe(Scope.provide(subscriptionScope))) as unknown as typeof session.subscribe
        })))
    }
    const ids = Kit.makeIds()
    const id = ids.navigable()
    const page = {
      id,
      targetId: "subject-page",
      ended: false,
      context: { browserContextId: "context" },
      target: { kind: "page" },
      ready: Deferred.makeUnsafe(),
      treeRead: Deferred.makeUnsafe(),
      rendererChecked: Deferred.makeUnsafe()
    } as PageEntry
    Deferred.doneUnsafe(page.ready, Effect.void)
    Deferred.doneUnsafe(page.treeRead, Effect.void)
    const pages = new Map([[id, page]])
    const published = new Set<string>()
    const waiting = yield* Deferred.make<void>()
    const buffer = yield* Kit.makeFactBuffer((fact) =>
      Effect.sync(() => {
        if (fact._tag === "PageAdded") published.add(fact.page)
      })
    )
    buffer.connect({ run: (effect) => effect } as ProtocolClient.FoldControl)
    const waitFor = buffer.waitFor
    Object.assign(buffer, {
      waitFor: <A>(check: () => A | undefined) =>
        Deferred.succeed(waiting, undefined).pipe(Effect.andThen(waitFor(check)))
    })
    const state = { ids, pages, buffer, root: () => client.browser } as unknown as State
    // Whether the page's own tab names no page, so a claim waits
    // `child` is the page that tab names, and `listed` whether Chromium still lists it
    const probing = { silent: false, child: "subject-page", listed: true }
    // What a claim sends the context's pages again, and how many probe sessions had closed by then
    let detached = 0
    const media = yield* Deferred.make<number>()
    const restores: Array<number> = []
    const start = buffer.start
    Object.assign(buffer, {
      start: (...args: Parameters<typeof start>) => {
        restores.push(detached)
        return start(...args)
      }
    })
    const info = (targetId: string, type: string) => ({
      targetId,
      type,
      title: "",
      url: "https://same.example/",
      attached: false,
      browserContextId: "context"
    })
    yield* Effect.forever(Effect.gen(function*() {
      const command = yield* wire.next
      const reply = (result: object) =>
        wire.receive({
          id: command.id,
          result,
          ...(command.sessionId === undefined ? {} : { sessionId: command.sessionId })
        })
      switch (command.method) {
        case "Target.getTargets":
          yield* reply({
            targetInfos: [
              ...(sibling === undefined ? [] : [info("sibling", "tab")]),
              ...Array.from({ length: emptyTabs }, (_, at) => info(`empty-${at}`, "tab")),
              ...(probing.listed ? [info("subject", "tab")] : []),
              info(probing.child, "page")
            ]
          })
          break
        case "Target.getBrowserContexts":
          yield* reply({ browserContextIds: ["context"] })
          break
        case "Target.attachToTarget": {
          const target = String(command.params?.targetId)
          if (target === "sibling" && sibling === "closing") {
            yield* wire.receive({ id: command.id, error: { code: -32602, message: "No target with given id found" } })
            break
          }
          const sessionId = `tab-${target}`
          yield* wire.receive({
            method: "Target.attachedToTarget",
            params: { sessionId, targetInfo: info(target, "tab"), waitingForDebugger: false }
          })
          yield* reply({ sessionId })
          break
        }
        case "Target.setAutoAttach":
          if (dropped) {
            yield* reply({})
            yield* wire.delivered
            if (dropped === "connection") yield* wire.lose("identity connection dropped with a live tab")
            else yield* Scope.close(subscriptionScope, Exit.void)
            break
          }
          if (command.sessionId === "tab-subject" && !probing.silent) {
            yield* wire.receive({
              sessionId: command.sessionId,
              method: "Target.attachedToTarget",
              params: { sessionId: "active-page", targetInfo: info(probing.child, "page"), waitingForDebugger: false }
            })
          }
          yield* reply({})
          break
        case "Target.disposeBrowserContext":
          yield* reply({})
          break
        case "Emulation.setEmulatedMedia":
          yield* Deferred.succeed(media, detached)
          yield* reply({})
          break
        case "Target.detachFromTarget":
          detached++
          yield* reply({})
          break
        default:
          return yield* Effect.die(new Error(`Unexpected ${command.method}`))
      }
    })).pipe(Effect.forkChild)
    return {
      state,
      id,
      page,
      pages,
      buffer,
      waiting,
      published,
      restores,
      media,
      probing,
      claims: Claims.make(state, "browser", Effect.succeed(identity))
    }
  }
)

/** Resolves as a lookup starts waiting for delivery, behind facts held until `release`. */
const holding = Effect.fnUntraced(function*(h: Effect.Success<ReturnType<typeof harness>>) {
  const fill = h.buffer.hold()
  const waiting = yield* Deferred.make<void>()
  Object.assign(h.buffer, {
    delivered: Deferred.succeed(waiting, undefined).pipe(Effect.andThen(h.buffer.delivered))
  })
  return { waiting: Deferred.await(waiting), release: h.buffer.run(() => fill(() => {})) }
})

/** A context of Chromium's, its addition held, and `findContext` waiting for it to reach the model. */
const findingContext = Effect.gen(function*() {
  const h = yield* harness()
  const id = h.state.ids.userContext()
  const context = new ContextEntry(id, "context", false)
  h.pages.clear()
  Object.assign(h.state, {
    defaultContext: h.state.ids.userContext(),
    contexts: new Map([[id, context]]),
    contextsByCdp: new Map([["context", context]]),
    registry: { downloads: () => Option.none() },
    downloads: new Map(),
    crashedTargets: new Map()
  })
  const held = yield* holding(h)
  yield* h.buffer.run(() => h.buffer.emit({ _tag: "UserContextAdded", context: id, isDefault: false }))
  const result = yield* h.claims.findContext("context").pipe(Effect.forkChild)
  yield* held.waiting
  return { h, id, context, result, release: held.release }
})

/** `findPage` waiting for the subject page to reach the model, which ends meanwhile. */
const findingEndedPage = Effect.gen(function*() {
  const h = yield* harness()
  const held = yield* holding(h)
  const added = (page: typeof h.id) =>
    h.buffer.emit({
      _tag: "PageAdded",
      page,
      context: h.state.ids.userContext(),
      kind: "tab",
      origin: { _tag: "Created" },
      url: Url.Url.make("https://same.example/")
    })
  yield* h.buffer.run(() => added(h.id))
  const result = yield* h.claims.findPage({ browser: "browser", context: "context", tab: "subject" }).pipe(
    Effect.forkChild
  )
  yield* held.waiting
  h.page.ended = true
  return { h, added, result, release: held.release }
})

describe("CDP claim discovery", () => {
  it.live("does not return a context disposed while its addition is held", () =>
    Effect.scoped(Effect.gen(function*() {
      const { h, id, release, result } = yield* findingContext
      yield* removeUserContext(h.state, id)
      yield* h.buffer.waitFor(() => h.state.contexts.has(id) ? undefined : true)
      yield* release
      assert.isUndefined(yield* Fiber.join(result))
    })))

  it.live("does not return a context disposed while its pages' sessions are still ending", () =>
    Effect.scoped(Effect.gen(function*() {
      const { context, h, id, release, result } = yield* findingContext
      // Its removal waits for this session to end, so the disposed context stays mapped
      Object.assign(h.page, { context, target: { session: { ended: Effect.never } } })
      h.pages.set(h.id, h.page)
      yield* removeUserContext(h.state, id)
      yield* release
      assert.isUndefined(yield* Fiber.join(result))
      assert.isTrue(h.state.contexts.has(id))
    })))

  it.live("looks a tab up again where its page ends as the model catches up", () =>
    Effect.scoped(Effect.gen(function*() {
      const { added, h, release, result } = yield* findingEndedPage
      const next = h.state.ids.navigable()
      yield* h.buffer.run(() => {
        h.pages.set(next, { ...h.page, id: next, targetId: "next-page", ended: false })
        added(next)
      })
      h.probing.child = "next-page"
      yield* release
      assert.strictEqual(yield* Fiber.join(result), next)
      assert.isTrue(h.published.has(next))
    })))

  it.live("finds no page where its tab closes as the model catches up", () =>
    Effect.scoped(Effect.gen(function*() {
      const { h, release, result } = yield* findingEndedPage
      h.probing.listed = false
      yield* release
      assert.isUndefined(yield* Fiber.join(result))
    })))

  it.live("does not report Gone when the identity stream ends for a live tab", () =>
    Effect.scoped(Effect.gen(function*() {
      const h = yield* harness(undefined, "connection")
      const exit = yield* h.claims.findPage({ browser: "browser", context: "context", tab: "subject" }).pipe(
        Effect.exit
      )
      assert.isTrue(h.pages.has(h.id), "the known native page remains live")
      assert.isTrue(Exit.isFailure(exit), "dropped identity observation must fail, not report the tab missing")
      const error = Option.getOrThrow(Exit.findErrorOption(exit))
      assert.strictEqual(error.reason._tag, "Protocol")
      if (error.reason._tag === "Protocol") {
        assert.strictEqual(error.reason.error.reason._tag, "SessionEnded")
      }
    })))

  it.live("does not report Gone when only the identity subscription ends", () =>
    Effect.scoped(Effect.gen(function*() {
      const h = yield* harness(undefined, "subscription")
      const exit = yield* h.claims.findPage({ browser: "browser", context: "context", tab: "subject" }).pipe(
        Effect.exit
      )
      assert.isTrue(h.pages.has(h.id))
      assert.isTrue(Exit.isFailure(exit), "ending an identity stream is not evidence of target destruction")
      const error = Option.getOrThrow(Exit.findErrorOption(exit))
      assert.strictEqual(error.reason._tag, "Protocol")
    })))

  it.live("waits for a live active page to reach the model instead of returning Gone", () =>
    Effect.scoped(Effect.gen(function*() {
      const h = yield* harness()
      h.pages.clear()
      const result = yield* h.claims.findPage({ browser: "browser", context: "context", tab: "subject" }).pipe(
        Effect.forkChild
      )
      const observed = yield* Effect.raceFirst(
        Fiber.join(result).pipe(Effect.as("returned")),
        Deferred.await(h.waiting).pipe(Effect.as("waiting"))
      )
      assert.strictEqual(observed, "waiting", "a live native target is not Gone while the model catches up")
      yield* h.buffer.run(() => {
        h.pages.set(h.id, h.page)
        h.buffer.emit({
          _tag: "PageAdded",
          page: h.id,
          context: h.state.ids.userContext(),
          kind: "tab",
          origin: { _tag: "Created" },
          url: Url.Url.make("https://same.example/")
        })
      })
      assert.strictEqual(yield* Fiber.join(result), h.id)
      assert.isTrue(h.published.has(h.id), "the page fact must reach L1 before lookup returns")
    })))

  it.live("returns a page only once the model has it, behind a held fact", () =>
    Effect.scoped(Effect.gen(function*() {
      const h = yield* harness()
      const fill = h.buffer.hold()
      yield* h.buffer.run(() =>
        h.buffer.emit({
          _tag: "PageAdded",
          page: h.id,
          context: h.state.ids.userContext(),
          kind: "tab",
          origin: { _tag: "Created" },
          url: Url.Url.make("https://same.example/")
        })
      )
      const result = yield* h.claims.findPage({ browser: "browser", context: "context", tab: "subject" }).pipe(
        Effect.forkChild
      )
      assert.isTrue(Option.isNone(yield* Fiber.await(result).pipe(Effect.timeoutOption("200 millis"))))
      yield* h.buffer.run(() => fill(() => {}))
      assert.strictEqual(yield* Fiber.join(result), h.id)
      assert.isTrue(h.published.has(h.id))
    })))

  it.live("returns a context only once the model has it, behind a held fact", () =>
    Effect.scoped(Effect.gen(function*() {
      const h = yield* harness()
      const id = h.state.ids.userContext()
      const context = { id, isDefault: false }
      Object.assign(h.state, {
        defaultContext: id,
        contexts: new Map([[id, context]]),
        contextsByCdp: new Map([["context", context]])
      })
      const fill = h.buffer.hold()
      yield* h.buffer.run(() => h.buffer.emit({ _tag: "UserContextAdded", context: id, isDefault: false }))
      const result = yield* h.claims.findContext("context").pipe(Effect.forkChild)
      assert.isTrue(Option.isNone(yield* Fiber.await(result).pipe(Effect.timeoutOption("200 millis"))))
      yield* h.buffer.run(() => fill(() => {}))
      assert.strictEqual(yield* Fiber.join(result), id)
    })))

  for (const sibling of ["closing", "empty"] as const) {
    it.live(`claims its own tab despite a ${sibling} sibling`, () =>
      Effect.scoped(Effect.gen(function*() {
        const h = yield* harness(sibling)
        const identity = yield* h.claims.page(h.id).pipe(Effect.timeoutOption("1 second"))
        assert(Option.isSome(identity), "an unrelated tab must not consume the claim's deadline")
        assert.strictEqual(identity.value.tab, "subject")
      })))
  }

  it.live("restores print after a claim without another event on the page connection", () =>
    Effect.scoped(Effect.gen(function*() {
      const h = yield* harness()
      Object.assign(h.page.target, { page: h.page, renderer: "main", session: h.state.root() })
      Object.assign(h.state, {
        targets: new Map([[h.page.targetId, h.page.target]]),
        registry: {
          overrides: () => new Map([["Media", { _tag: "Media", media: Option.some("print"), features: {} }]])
        }
      })
      yield* h.claims.page(h.id)
      // No navigation, evaluation or other traffic flushes the main connection after the probe detaches.
      const after = yield* Deferred.await(h.media).pipe(Effect.timeoutOption("200 millis"))
      assert.deepStrictEqual(after, Option.some(1))
    })))

  it.live("sends a context's pages their settings once, after every probe of a claim has closed", () =>
    Effect.scoped(Effect.gen(function*() {
      const h = yield* harness(undefined, undefined, 5)
      yield* h.claims.page(h.id)
      assert.deepStrictEqual(h.restores, [6])
    })))

  it.live("sends a context's pages their settings once where a claim is interrupted", () =>
    Effect.scoped(Effect.gen(function*() {
      const h = yield* harness(undefined, undefined, 5)
      // No tab names the page, so the claim waits until it's interrupted
      h.probing.silent = true
      const claimed = yield* h.claims.page(h.id).pipe(Effect.timeoutOption("200 millis"))
      assert.isTrue(Option.isNone(claimed))
      assert.deepStrictEqual(h.restores, [6])
    })))
})
