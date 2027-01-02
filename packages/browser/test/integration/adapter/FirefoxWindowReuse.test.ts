/**
 * Firefox keeps a closed page's window for the next page, in any user context, by a blank tab of the adapter's own in
 * the default user context. These cases read the browser's own tree, over the same connection, to see windows and
 * tabs the model never holds.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { assert, describe, layer } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import type * as Adapter from "../../../src/internal/adapter.ts"
import * as BidiAdapter from "../../../src/internal/bidiAdapter.ts"
import * as FirefoxLauncher from "../../../src/internal/firefoxLauncher.ts"
import type * as Transport from "../../../src/protocol/Transport.ts"
import type * as Target from "../../../src/Target.ts"
import { firefox } from "../browsers.ts"
import { makeRecorder, site } from "./harness.ts"

const timeout = 60_000

interface Top {
  readonly context: string
  readonly userContext: string
  readonly clientWindow: string
}

/** The transport, with commands of the test's own whose replies the adapter never sees, and the adapter's messages. */
const tapped = (transport: Transport.Transport) => {
  const waiting = new Map<number, (result: unknown) => void>()
  const wire: Array<{ readonly sent: boolean; readonly message: any }> = []
  let next = 1_000_000_000
  const wrapped: Transport.Transport = {
    ...transport,
    send: (message) => {
      wire.push({ sent: true, message: JSON.parse(message) })
      return transport.send(message)
    },
    messages: transport.messages.pipe(Stream.filter((message) => {
      wire.push({ sent: false, message: JSON.parse(message) })
      if (!message.startsWith("{\"type\":\"success\"") && !message.includes("\"id\":1000000")) return true
      const parsed = JSON.parse(message) as { readonly id?: number; readonly result?: unknown }
      const resume = parsed.id === undefined ? undefined : waiting.get(parsed.id)
      if (resume === undefined) return true
      waiting.delete(parsed.id!)
      resume(parsed.result)
      return false
    }))
  }
  const send = (method: string, params: object) =>
    Effect.callback<unknown>((resume) => {
      const id = next++
      waiting.set(id, (result) => resume(Effect.succeed(result)))
      Effect.runFork(Effect.ignore(transport.send(JSON.stringify({ id, method, params }))))
    })
  const tops = Effect.map(
    send("browsingContext.getTree", { maxDepth: 0 }),
    (result) => (result as { readonly contexts: ReadonlyArray<Top> }).contexts
  )
  return { transport: wrapped, tops, wire }
}

/** Connects over `transport`, noting the browser's top-level contexts there before any case's page. */
const connect = Effect.fnUntraced(function*(
  transport: Transport.Transport,
  ownership: "launched" | "attached",
  exited?: Effect.Effect<unknown, unknown>
) {
  const facts = makeRecorder()
  const tap = tapped(transport)
  const adapter = yield* BidiAdapter.connect(tap.transport, { sink: facts.sink, ownership, exited })
  const context = () => adapter.createUserContext({ proxy: Option.none(), acceptInsecureCerts: false })
  // Firefox's own first tab, there before any case's page
  const initial = new Set(facts.facts.flatMap((fact) => fact._tag === "PageAdded" ? [fact.page] : []))
  const added = () =>
    facts.facts.flatMap((fact) => fact._tag === "PageAdded" && !initial.has(fact.page) ? [fact.page] : [])
  const before = new Set((yield* tap.tops).map((top) => top.context))
  /** The adapter's blank tabs: the default user context's tops that weren't there at connect. */
  const blanks = Effect.map(
    tap.tops,
    (tops) => tops.filter((top) => top.userContext === "default" && !before.has(top.context))
  )
  return { adapter, facts, tops: tap.tops, blanks, context, added, wire: tap.wire }
})

const open = Effect.gen(function*() {
  const { transport } = yield* FirefoxLauncher.launch({ executablePath: firefox.executable })
  return yield* connect(transport, "launched")
})

type World = Effect.Success<typeof open>

const realmOf = Effect.fnUntraced(function*(world: World, page: Target.NavigableId) {
  const served = yield* site
  const navigation = yield* world.adapter.navigate(page, `${served.origin}/hello`, {
    referrer: Option.none(),
    referrerPolicy: Option.none()
  })
  const ended = yield* world.facts.when("NavigationEnded", (fact) => fact.navigation === navigation)
  assert(ended.outcome._tag === "Committed")
  return yield* world.adapter.realm(ended.outcome.document, { _tag: "Main" })
})

const evaluate = (
  adapter: Adapter.AdapterConnection,
  realm: Target.RealmId,
  functionDeclaration: string,
  activate = false
) =>
  Effect.map(
    adapter.evaluate(realm, {
      functionDeclaration,
      arguments: [],
      awaitPromise: true,
      result: "value",
      userActivation: activate
    }),
    (result) => result._tag === "Value" ? (result.value as { readonly value?: unknown }).value : undefined
  )

const closed = (world: World, page: Target.NavigableId) =>
  Effect.andThen(
    world.adapter.closePage(page, { runBeforeUnload: false }),
    world.facts.when("NavigableRemoved", (fact) => fact.navigable === page)
  )

/** What `read` gives once it has `count` entries, or what it gave at 5 s. */
const settledOn = Effect.fnUntraced(function*<A>(read: Effect.Effect<ReadonlyArray<A>>, count: number) {
  for (let attempt = 0; attempt < 50; attempt++) {
    const found = yield* read
    if (found.length === count) return found
    yield* Effect.sleep("100 millis")
  }
  return yield* read
})

/** The browser's top-level contexts in a user context, once there are `count` of them, or what there were at 5 s. */
const settled = (world: World, userContext: string, count: number) =>
  settledOn(Effect.map(world.tops, (tops) => tops.filter((top) => top.userContext === userContext)), count)

/** The user context of the newest top-level context outside the default one. */
const userContextOf = (world: World, known: ReadonlyArray<string> = []) =>
  Effect.map(
    world.tops,
    (tops) => tops.find((top) => top.userContext !== "default" && !known.includes(top.userContext))!.userContext
  )

const fullRate =
  "() => new Promise((resolve) => { let frames = 0; const start = performance.now(); const tick = () => { frames++; if (performance.now() - start < 500) requestAnimationFrame(tick); else resolve(document.visibilityState + ' ' + frames) }; requestAnimationFrame(tick) })"

describe("Firefox window reuse", () => {
  layer(Layer.mergeAll(NodeServices.layer, NodeSocket.layerWebSocketConstructor), { excludeTestServices: true })(
    (it) => {
      it.effect(
        "keeps a closed page's window for another context's next page, and hides the tab that keeps it",
        () =>
          Effect.gen(function*() {
            const world = yield* open
            const a = yield* world.context()
            const b = yield* world.context()
            const first = yield* world.adapter.createPage(a)
            const inA = yield* userContextOf(world)
            const [firstTop] = yield* settled(world, inA, 1)
            yield* closed(world, first)
            // The window stays, with one blank tab in the default user context that the model never saw
            const kept = yield* settledOn(world.blanks, 1)
            assert.strictEqual(kept.length, 1)
            assert.strictEqual(kept[0]!.clientWindow, firstTop!.clientWindow)
            const second = yield* world.adapter.createPage(b)
            const [secondTop] = yield* settled(world, yield* userContextOf(world, [inA]), 1)
            assert.strictEqual(
              secondTop!.clientWindow,
              firstTop!.clientWindow,
              "another context's page didn't reuse it"
            )
            assert.sameMembers(world.added(), [first, second])
            // It renders as a window's only page does
            const realm = yield* realmOf(world, second)
            const [visibility, frames] = String(yield* evaluate(world.adapter, realm, fullRate)).split(" ")
            assert.strictEqual(visibility, "visible")
            assert.isAbove(Number(frames), 20, "a reused window's page renders at full rate")
          }),
        timeout
      )

      it.effect(
        "keeps two idle windows across the browser, closing the oldest beyond them",
        () =>
          Effect.gen(function*() {
            const world = yield* open
            const pages = []
            for (let i = 0; i < 3; i++) {
              const context = yield* world.context()
              pages.push(yield* world.adapter.createPage(context))
            }
            for (const page of pages) yield* closed(world, page)
            const idle = yield* settledOn(world.blanks, 2)
            assert.strictEqual(idle.length, 2)
            assert.strictEqual(new Set(idle.map((top) => top.clientWindow)).size, 2)
            assert.sameMembers(world.added(), pages)
          }),
        timeout
      )

      it.effect("leaves a removed context's idle window with only its blank tab", () =>
        Effect.gen(function*() {
          const world = yield* open
          const a = yield* world.context()
          const page = yield* world.adapter.createPage(a)
          const inA = yield* userContextOf(world)
          yield* closed(world, page)
          yield* world.adapter.removeUserContext(a)
          assert.deepStrictEqual(yield* settled(world, inA, 0), [])
          const [blank] = yield* settledOn(world.blanks, 1)
          assert.isDefined(blank, "the idle window closed with the context")
          const inWindow = (yield* world.tops).filter((top) => top.clientWindow === blank!.clientWindow)
          assert.deepStrictEqual(inWindow.map((top) => top.context), [blank!.context])
          // And a later context's page still reuses it
          const b = yield* world.context()
          yield* world.adapter.createPage(b)
          const [reused] = yield* settled(world, yield* userContextOf(world, [inA]), 1)
          assert.strictEqual(reused!.clientWindow, blank!.clientWindow)
        }), timeout)

      it.effect("closes the browser with idle windows, which exits on its own", () =>
        Effect.gen(function*() {
          const { launched, transport } = yield* FirefoxLauncher.launch({ executablePath: firefox.executable })
          const scope = yield* Scope.make()
          const world = yield* connect(transport, "launched", launched.handle.exitCode).pipe(Scope.provide(scope))
          const a = yield* world.context()
          yield* closed(world, yield* world.adapter.createPage(a))
          assert.strictEqual((yield* settledOn(world.blanks, 1)).length, 1)
          yield* Scope.close(scope, Exit.void)
          // It exited at `browser.close`, not at the release's signal, which hasn't run yet
          const exit = yield* launched.handle.exitCode.pipe(Effect.timeoutOption("100 millis"), Effect.orDie)
          assert.isTrue(Option.isSome(exit), "the browser hadn't exited")
        }), timeout)

      it.effect(
        "closes its idle windows as it disconnects from a browser it didn't launch",
        () =>
          Effect.gen(function*() {
            const { transport } = yield* FirefoxLauncher.launch({ executablePath: firefox.executable })
            const scope = yield* Scope.make()
            const first = yield* connect(transport, "attached").pipe(Scope.provide(scope))
            const a = yield* first.context()
            const page = yield* first.adapter.createPage(a)
            yield* first.adapter.createPage(a)
            yield* closed(first, page)
            const blanks = (yield* settledOn(first.blanks, 1)).map((top) => top.context)
            assert.strictEqual(blanks.length, 1)
            yield* Scope.close(scope, Exit.void)
            // The browser outlives the connection; the blank tab closed, and only then did the session end
            const closing = first.wire.find(({ message, sent }) =>
              sent && message.method === "browsingContext.close" && message.params.context === blanks[0]
            )
            assert.isDefined(closing, "the idle window wasn't closed")
            const answered = first.wire.findIndex(({ message, sent }) =>
              !sent && message.id === closing!.message.id && message.type === "success"
            )
            const ended = first.wire.findIndex(({ message, sent }) => sent && message.method === "session.end")
            assert.notStrictEqual(answered, -1, "the idle window's close failed")
            assert.isAbove(ended, answered)
          }),
        timeout
      )

      it.effect(
        "closes the blank tab behind a live reused page when disconnecting",
        () =>
          Effect.gen(function*() {
            const { transport } = yield* FirefoxLauncher.launch({ executablePath: firefox.executable })
            const scope = yield* Scope.make()
            const first = yield* connect(transport, "attached").pipe(Scope.provide(scope))
            const a = yield* first.context()
            const page = yield* first.adapter.createPage(a)
            yield* first.adapter.createPage(a)
            yield* closed(first, page)
            const blanks = (yield* settledOn(first.blanks, 1)).map((top) => top.context)
            assert.strictEqual(blanks.length, 1)
            yield* first.adapter.createPage(a)
            yield* Scope.close(scope, Exit.void)
            // The browser outlives the connection; the blank tab closed, and only then did the session end
            const closing = first.wire.find(({ message, sent }) =>
              sent && message.method === "browsingContext.close" && message.params.context === blanks[0]
            )
            assert.isDefined(closing, "the adapter's blank tab wasn't closed")
            const answered = first.wire.findIndex(({ message, sent }) =>
              !sent && message.id === closing!.message.id && message.type === "success"
            )
            const ended = first.wire.findIndex(({ message, sent }) => sent && message.method === "session.end")
            assert.notStrictEqual(answered, -1, "the idle window's close failed")
            assert.isAbove(ended, answered)
          }),
        timeout
      )

      it.effect(
        "closes the blank tab when a reused page close overlaps disconnect",
        () =>
          Effect.gen(function*() {
            const { transport } = yield* FirefoxLauncher.launch({ executablePath: firefox.executable })
            const scope = yield* Scope.make()
            const first = yield* connect(transport, "attached").pipe(Scope.provide(scope))
            const a = yield* first.context()
            const page = yield* first.adapter.createPage(a)
            yield* first.adapter.createPage(a)
            yield* closed(first, page)
            const blanks = (yield* settledOn(first.blanks, 1)).map((top) => top.context)
            assert.strictEqual(blanks.length, 1)
            const reused = yield* first.adapter.createPage(a)
            yield* first.adapter.closePage(reused, { runBeforeUnload: false })
            yield* Scope.close(scope, Exit.void)
            // The browser outlives the connection; the blank tab closed, and only then did the session end
            const closing = first.wire.find(({ message, sent }) =>
              sent && message.method === "browsingContext.close" && message.params.context === blanks[0]
            )
            assert.isDefined(closing, "the adapter's blank tab wasn't closed")
            const answered = first.wire.findIndex(({ message, sent }) =>
              !sent && message.id === closing!.message.id && message.type === "success"
            )
            const ended = first.wire.findIndex(({ message, sent }) => sent && message.method === "session.end")
            assert.notStrictEqual(answered, -1, "the idle window's close failed")
            assert.isAbove(ended, answered)
          }),
        timeout
      )

      it.effect("never keeps a window the browser had when it connected", () =>
        Effect.gen(function*() {
          const world = yield* open
          const [initial] = world.facts.facts.flatMap((fact) => fact._tag === "PageAdded" ? [fact.page] : [])
          const a = yield* world.context()
          yield* world.adapter.createPage(a)
          yield* closed(world, initial!)
          const tops = yield* settledOn(world.tops, 1)
          assert.strictEqual(tops.length, 1, "the first window stayed")
          assert.notStrictEqual(tops[0]!.userContext, "default")
        }), timeout)

      it.effect(
        "reports a page created while a closing page's blank tab is being created",
        () =>
          Effect.gen(function*() {
            const world = yield* open
            const a = yield* world.context()
            const first = yield* world.adapter.createPage(a)
            yield* world.adapter.closePage(first, { runBeforeUnload: false })
            const next = yield* world.adapter.createPage(world.adapter.defaultContext)
            yield* world.facts.when("NavigableRemoved", (fact) => fact.navigable === first)
            assert.isTrue(world.facts.facts.some((fact) => fact._tag === "PageAdded" && fact.page === next))
          }),
        timeout
      )
      it.effect(
        "sets a reused window's page in a context without routes to the cache once its creation answers",
        () =>
          Effect.gen(function*() {
            const world = yield* open
            const served = yield* site
            const routed = yield* world.context()
            const plain = yield* world.context()
            yield* closed(world, yield* world.adapter.createPage(plain))
            assert.strictEqual((yield* settledOn(world.blanks, 1)).length, 1)
            // Another context's route makes the session bypass the cache
            yield* world.adapter.declare(
              { _tag: "UserContext", context: routed },
              { _tag: "Intercept", patterns: [`${served.origin}/json*`], phases: ["request"] }
            )
            yield* world.adapter.createPage(plain)
            const create = world.wire.findIndex(({ message, sent }) =>
              sent && message.method === "browsingContext.create" && message.params.type === "tab" &&
              message.params.background === false
            )
            assert.notStrictEqual(create, -1, "the page didn't reuse the idle window")
            const id = world.wire[create]!.message.id
            const reply = world.wire.findIndex(({ message, sent }) => !sent && message.id === id)
            assert.strictEqual(world.wire[reply]!.message.type, "success")
            const page = world.wire[reply]!.message.result.context as string
            const sets = world.wire.flatMap(({ message, sent }, at) =>
              sent && message.method === "network.setCacheBehavior" && message.params.cacheBehavior === "default" &&
                message.params.contexts?.includes(page)
                ? [at]
                : []
            )
            // Firefox gives a tab the session's setting as its top-level browsing context attaches again during
            // its creation, so a setting of its own sent before the reply is sent once more after it
            assert.isTrue(sets.some((at) => at > reply), "no setting of its own after the reply")
          }),
        timeout
      )
      it.effect(
        "takes back the blank tab a refused close added, leaving the page alone in its window",
        () =>
          Effect.gen(function*() {
            const world = yield* open
            const served = yield* site
            const a = yield* world.context()
            const page = yield* world.adapter.createPage(a)
            const navigation = yield* world.adapter.navigate(page, `${served.origin}/beforeunload`, {
              referrer: Option.none(),
              referrerPolicy: Option.none()
            })
            const ended = yield* world.facts.when("NavigationEnded", (fact) => fact.navigation === navigation)
            assert(ended.outcome._tag === "Committed")
            const document = ended.outcome.document
            // The page's inline script adds the beforeunload listener the close below runs into
            yield* world.facts.when(
              "DocumentReadiness",
              (fact) => fact.document === document && fact.readiness === "complete"
            )
            const realm = yield* world.adapter.realm(document, { _tag: "Main" })
            yield* evaluate(world.adapter, realm, "() => document.title", true)
            const userContext = yield* userContextOf(world)
            yield* world.adapter.closePage(page, { runBeforeUnload: true })
            const opened = yield* world.facts.when("ObligationOpened", (fact) => fact.subject._tag === "Prompt")
            yield* world.adapter.resolve(opened.obligation, { _tag: "Dismiss" })
            yield* world.facts.when("PromptClosed")
            const [left] = yield* settled(world, userContext, 1)
            assert.deepStrictEqual(yield* settledOn(world.blanks, 0), [], "the refused close's blank tab stayed")
            const inWindow = (yield* world.tops).filter((top) => top.clientWindow === left!.clientWindow)
            assert.strictEqual(inWindow.length, 1)
          }),
        timeout
      )
    }
  )
})
