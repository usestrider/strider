/** The raw-engine fixture owns each case's resources and never retries uncertain work. */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { assert, describe, layer } from "@effect/vitest"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import * as Scope from "effect/Scope"
import { TestClock } from "effect/testing"
import * as Browser from "../src/Browser.ts"
import type * as Adapter from "../src/internal/adapter.ts"
import * as Fake from "../src/internal/fake.ts"
import * as Target from "../src/Target.ts"
import * as Url from "../src/Url.ts"
import type * as UserContext from "../src/UserContext.ts"
import * as Fixture from "./integration/adapter/engineConnection.ts"
import type { Backend } from "./integration/adapter/harness.ts"

const backend = (
  change: (adapter: Adapter.AdapterConnection) => Adapter.AdapterConnection = (adapter) => adapter,
  report: (sink: Adapter.Sink) => Adapter.Sink = (sink) => sink,
  cookies: Browser.CapabilityEntry["status"] = "supported"
) => {
  let connects = 0
  let disposals = 0
  const removed: Array<string> = []
  const sinks: Array<Adapter.Sink> = []
  const connect: Backend["connect"] = Effect.fnUntraced(function*(given) {
    const sink = report(given)
    connects++
    sinks.push(sink)
    yield* Effect.addFinalizer(() => Effect.sync(() => void disposals++))
    const adapter = yield* Fake.connect([], {
      info: new Browser.Info(Fake.info),
      // The fake's table has no entry for cookies, which the fixture's cleanup reads
      capabilities: new Browser.CapabilitySet({
        entries: [...Fake.capabilities, { name: "cookies", status: cookies, evidence: "this test", limitations: [] }]
      })
    })(sink)
    return {
      adapter: change({
        ...adapter,
        closePage: (page, options) =>
          adapter.closePage(page, options).pipe(
            Effect.tap(() => Effect.sync(() => void removed.push("page:" + page)))
          ),
        removeUserContext: (context) =>
          adapter.removeUserContext(context).pipe(
            Effect.tap(() => Effect.sync(() => void removed.push("context:" + context)))
          )
      }),
      kill: Effect.void
    }
  })
  return { name: "fake", connect, connects: () => connects, disposals: () => disposals, removed, sinks }
}

describe("Raw engine connection fixture", () => {
  layer(Layer.mergeAll(NodeServices.layer, NodeSocket.layerWebSocketConstructor))((it) => {
    it.effect("reuses the connection and the shared context, and confirms each page's cleanup", () =>
      Effect.scoped(Effect.gen(function*() {
        const source = backend()
        const fixture = yield* Fixture.make(source)
        yield* fixture.prepare
        const first = yield* Effect.scoped(fixture.page)
        assert.strictEqual(first.facts.size(), 0)
        const second = yield* Effect.scoped(fixture.page)
        assert.strictEqual(first.context, second.context)
        assert.notStrictEqual(first.page, second.page)
        const fresh = yield* Effect.scoped(fixture.freshPage)
        assert.notStrictEqual(fresh.context, first.context)
        assert.strictEqual(source.connects(), 1)
        assert.deepStrictEqual(source.removed, [
          "page:" + first.page,
          "page:" + second.page,
          "page:" + fresh.page,
          "context:" + fresh.context
        ])
        yield* fixture.reset
        assert.strictEqual(source.disposals(), 1)
      })))

    it.effect("fails a case that leaves a cookie in the shared context, and gives the next case a new one", () =>
      Effect.scoped(Effect.gen(function*() {
        const source = backend()
        const fixture = yield* Fixture.make(source)
        yield* fixture.prepare
        let context: UserContext.Id | undefined
        const exit = yield* Effect.scoped(Effect.gen(function*() {
          const opened = yield* fixture.page
          context = opened.context
          yield* opened.adapter.setCookies(opened.context, [{
            name: "left",
            value: Redacted.make("1"),
            domain: "example.com",
            path: "/",
            expires: Option.none(),
            httpOnly: false,
            secure: false,
            sameSite: Option.none(),
            partitionKey: Option.none(),
            priority: Option.none()
          }])
        })).pipe(Effect.exit)
        assert.isTrue(Exit.isFailure(exit))
        assert.include(String(Exit.isFailure(exit) ? exit.cause : ""), "a cookie left for example.com")
        assert.include(source.removed, "context:" + context)
        const next = yield* Effect.scoped(fixture.page)
        assert.notStrictEqual(next.context, context)
        assert.strictEqual(source.connects(), 1)
      })))

    for (const resource of ["page", "worker with context", "worker with page"] as const) {
      it.effect(`rejects a leftover ${resource} and replaces the shared context`, () =>
        Effect.scoped(Effect.gen(function*() {
          const source = backend()
          const fixture = yield* Fixture.make(source)
          yield* fixture.prepare
          let context: UserContext.Id | undefined
          const exit = yield* Effect.scoped(Effect.gen(function*() {
            const opened = yield* fixture.page
            context = opened.context
            if (resource === "page") yield* opened.adapter.createPage(opened.context)
            else {
              yield* source.sinks[0]!({
                _tag: "RealmAdded",
                realm: "leftover-worker" as Target.RealmId,
                origin: "https://example.com",
                kind: {
                  _tag: "Worker",
                  worker: { _tag: "Shared" },
                  url: Url.Url.make("https://example.com/worker.js"),
                  page: resource === "worker with page" ? Option.some(opened.page) : Option.none(),
                  context: resource === "worker with context" ? Option.some(opened.context) : Option.none()
                }
              })
            }
          })).pipe(Effect.exit)
          assert.isTrue(Exit.isFailure(exit))
          assert.include(
            String(Exit.isFailure(exit) ? exit.cause : ""),
            resource === "page" ? "page(s) open" : "a worker at"
          )
          const next = yield* Effect.scoped(fixture.page)
          assert.notStrictEqual(next.context, context)
        })))
    }

    it.effect("discards uncertain cleanup and preserves the original case failure without retry", () =>
      Effect.scoped(Effect.gen(function*() {
        const source = backend((adapter) => ({ ...adapter, closePage: () => Effect.die("cleanup") }))
        const fixture = yield* Fixture.make(source)
        yield* fixture.prepare
        let attempts = 0
        const exit = yield* Effect.scoped(Effect.gen(function*() {
          yield* fixture.page
          attempts++
          return yield* Effect.fail("original")
        })).pipe(Effect.exit)
        assert.deepStrictEqual(Exit.findErrorOption(exit), Option.some("original"))
        assert.strictEqual(attempts, 1)
        assert.strictEqual(source.disposals(), 1)
        yield* fixture.prepare
        assert.strictEqual(source.connects(), 2)
      })))

    it.effect("fails a successful case when cleanup is uncertain and replaces its connection", () =>
      Effect.scoped(Effect.gen(function*() {
        const source = backend((adapter) => ({ ...adapter, closePage: () => Effect.die("cleanup") }))
        const fixture = yield* Fixture.make(source)
        yield* fixture.prepare
        const exit = yield* Effect.scoped(fixture.page).pipe(Effect.exit)
        assert.isTrue(Exit.isFailure(exit))
        assert.strictEqual(source.disposals(), 1)
        yield* fixture.prepare
        assert.strictEqual(source.connects(), 2)
      })))

    it.effect("removes the acquired context if page creation fails", () =>
      Effect.scoped(Effect.gen(function*() {
        const source = backend((adapter) => ({ ...adapter, createPage: () => Effect.die("create page") }))
        const fixture = yield* Fixture.make(source)
        yield* fixture.prepare
        const exit = yield* Effect.scoped(fixture.freshPage).pipe(Effect.exit)
        assert.isTrue(Exit.isFailure(exit))
        assert.strictEqual(source.removed.length, 1)
        assert(source.removed[0]!.startsWith("context:"))
        assert.strictEqual(source.disposals(), 1)
      })))

    it.effect("cleans and discards an interrupted case before another connection is prepared", () =>
      Effect.scoped(Effect.gen(function*() {
        const source = backend()
        const fixture = yield* Fixture.make(source)
        yield* fixture.prepare
        const ready = yield* Deferred.make<void>()
        const fiber = yield* Effect.scoped(Effect.gen(function*() {
          yield* fixture.page
          yield* Deferred.succeed(ready, undefined)
          return yield* Effect.never
        })).pipe(Effect.forkChild)
        yield* Deferred.await(ready)
        yield* Fiber.interrupt(fiber)
        // The page; the shared context goes with the discarded connection
        assert.strictEqual(source.removed.length, 1)
        assert.strictEqual(source.disposals(), 1)
        yield* fixture.prepare
        assert.strictEqual(source.connects(), 2)
      })))

    for (const boundary of ["unanswered close", "missing removal fact"] as const) {
      it.effect(`discards cleanup after ${boundary} reaches its existing fact deadline`, () =>
        Effect.scoped(Effect.gen(function*() {
          const source = backend((adapter) => ({
            ...adapter,
            closePage: () => boundary === "unanswered close" ? Effect.never : Effect.void
          }))
          const fixture = yield* Fixture.make(source)
          yield* fixture.prepare
          const pending = yield* Effect.scoped(fixture.page).pipe(Effect.exit, Effect.forkChild)
          yield* TestClock.adjust("10 seconds")
          assert.isTrue(Exit.isFailure(yield* Fiber.join(pending)))
          assert.strictEqual(source.disposals(), 1)
          yield* fixture.prepare
          assert.strictEqual(source.connects(), 2)
        })))
    }

    it.effect("discards acquisition interrupted before the page identity returns", () =>
      Effect.scoped(Effect.gen(function*() {
        const entered = yield* Deferred.make<void>()
        const source = backend((adapter) => ({
          ...adapter,
          createPage: (context) =>
            adapter.createPage(context).pipe(
              Effect.andThen(Deferred.succeed(entered, undefined)),
              Effect.andThen(Effect.never)
            )
        }))
        const fixture = yield* Fixture.make(source)
        yield* fixture.prepare
        const pending = yield* Effect.scoped(fixture.page).pipe(Effect.forkChild)
        yield* Deferred.await(entered)
        yield* Fiber.interrupt(pending)
        assert.strictEqual(source.disposals(), 1)
        assert.strictEqual(source.removed.length, 1)
        assert(source.removed[0]!.startsWith("context:"))
      })))

    it.effect("clears evidence, filters identities, cancels waiters and bounds retained facts", () =>
      Effect.gen(function*() {
        const facts = Fixture.recorder()
        const first = "first" as UserContext.Id
        const second = "second" as UserContext.Id
        const pending = yield* facts.when("UserContextRemoved", (fact) => fact.context === second).pipe(
          Effect.forkChild
        )
        yield* facts.sink({ _tag: "UserContextRemoved", context: first })
        yield* Effect.yieldNow
        assert.isUndefined(pending.pollUnsafe())
        yield* facts.sink({ _tag: "UserContextRemoved", context: second })
        assert.strictEqual((yield* Fiber.join(pending)).context, second)
        const canceled = yield* facts.when("NavigableRemoved", () => true).pipe(Effect.forkChild)
        yield* Effect.yieldNow
        yield* Fiber.interrupt(canceled)
        yield* facts.check
        yield* facts.clear
        assert.strictEqual(facts.size(), 0)
        for (let i = 0; i < 257; i++) yield* facts.sink({ _tag: "UserContextRemoved", context: first })
        assert.strictEqual(facts.size(), 256)
        assert.isTrue(Exit.isFailure(yield* facts.check.pipe(Effect.exit)))
      }))

    it.effect("ignores late facts from a discarded connection and closes before isolated work", () =>
      Effect.scoped(Effect.gen(function*() {
        const source = backend()
        const fixture = yield* Fixture.make(source)
        yield* fixture.prepare
        yield* Effect.scoped(fixture.page)
        yield* fixture.reset
        assert.strictEqual(source.disposals(), 1)
        yield* fixture.prepare
        yield* Effect.scoped(Effect.gen(function*() {
          const current = yield* fixture.page
          const before = current.facts.size()
          yield* source.sinks[0]!({ _tag: "UserContextRemoved", context: current.context })
          yield* source.sinks[0]!({
            _tag: "NavigableRemoved",
            navigable: current.page as Target.NavigableId,
            reason: new Target.PageClosed({ by: "command" }),
            evidence: "late"
          })
          assert.strictEqual(current.facts.size(), before)
        }))
      })))

    for (const resource of ["page", "context", "declaration"] as const) {
      it.effect(`fails a conformance case that leaves a ${resource}, and reconnects for the next`, () =>
        Effect.scoped(Effect.gen(function*() {
          const source = backend()
          const fixture = yield* Fixture.make(source)
          yield* fixture.prepare
          const kept = yield* Scope.make()
          const exit = yield* Effect.scoped(Effect.gen(function*() {
            const world = yield* fixture.conformance
            const { context } = yield* world.newPage(false)
            if (resource === "page") yield* world.adapter.createPage(context)
            else if (resource === "context") {
              yield* world.adapter.createUserContext({ proxy: Option.none(), acceptInsecureCerts: false })
            } else {
              yield* world.adapter.declare(
                { _tag: "UserContext", context },
                { _tag: "Override", override: { _tag: "Offline", offline: true } }
              ).pipe(Scope.provide(kept))
            }
          })).pipe(Effect.exit)
          assert.include(
            String(Exit.isFailure(exit) ? exit.cause : ""),
            {
              page: "The case left: 1 page(s) open in the shared context",
              context: "The case left: 1 user context(s)",
              declaration: "The case left: a declaration: Override on UserContext"
            }[resource]
          )
          assert.strictEqual(source.disposals(), 1)
          yield* fixture.prepare
          assert.strictEqual(source.connects(), 2)
          yield* Scope.close(kept, Exit.void)
        })))
    }

    it.effect("rejects a cookie left by a conformance case that closed its shared page", () =>
      Effect.scoped(Effect.gen(function*() {
        const source = backend()
        const fixture = yield* Fixture.make(source)
        yield* fixture.prepare
        const exit = yield* Effect.scoped(Effect.gen(function*() {
          const world = yield* fixture.conformance
          const opened = yield* world.newPage(false)
          yield* world.adapter.setCookies(opened.context, [{
            name: "left",
            value: Redacted.make("1"),
            domain: "example.com",
            path: "/",
            expires: Option.none(),
            httpOnly: false,
            secure: false,
            sameSite: Option.none(),
            partitionKey: Option.none(),
            priority: Option.none()
          }])
          yield* world.adapter.closePage(opened.page, { runBeforeUnload: false })
        })).pipe(Effect.exit)
        assert.isTrue(Exit.isFailure(exit))
        assert.include(String(Exit.isFailure(exit) ? exit.cause : ""), "a cookie left for example.com")
        assert.strictEqual(source.disposals(), 1)
      })))

    it.effect("replaces the context after a case closed its page, where cookies are listed for open pages only", () =>
      Effect.scoped(Effect.gen(function*() {
        let pages = 0
        const source = backend(
          (adapter) => ({
            ...adapter,
            createPage: (context) => adapter.createPage(context).pipe(Effect.tap(() => Effect.sync(() => pages++))),
            closePage: (page, options) =>
              adapter.closePage(page, options).pipe(Effect.tap(() => Effect.sync(() => pages--))),
            cookies: (context) => Effect.suspend(() => pages === 0 ? Effect.succeed([]) : adapter.cookies(context))
          }),
          undefined,
          "partial"
        )
        const fixture = yield* Fixture.make(source)
        yield* fixture.prepare
        const first = yield* Effect.scoped(Effect.gen(function*() {
          const world = yield* fixture.conformance
          const opened = yield* world.newPage(false)
          yield* world.adapter.closePage(opened.page, { runBeforeUnload: false })
          return opened
        }))
        const next = yield* Effect.scoped(Effect.gen(function*() {
          const world = yield* fixture.conformance
          return yield* world.newPage(false)
        }))
        assert.notStrictEqual(next.context, first.context)
        assert.include(source.removed, "context:" + first.context)
        assert.strictEqual(source.connects(), 1)
        assert.strictEqual(source.disposals(), 0)
      })))

    it.effect("closes what a conformance case opened, and keeps the connection for the next", () =>
      Effect.scoped(Effect.gen(function*() {
        const source = backend()
        const fixture = yield* Fixture.make(source)
        yield* fixture.prepare
        const run = (own: boolean) =>
          Effect.scoped(Effect.gen(function*() {
            const world = yield* fixture.conformance
            assert.deepStrictEqual(world.facts.facts, [])
            const opened = yield* world.newPage(own)
            yield* world.adapter.declare(
              { _tag: "Page", page: opened.page },
              { _tag: "Override", override: { _tag: "Offline", offline: true } }
            )
            return opened
          }))
        const first = yield* run(false)
        const second = yield* run(false)
        const own = yield* run(true)
        assert.strictEqual(first.context, second.context)
        assert.notStrictEqual(own.context, first.context)
        assert.deepStrictEqual(source.removed, ["page:" + first.page, "page:" + second.page, "context:" + own.context])
        assert.strictEqual(source.connects(), 1)
        assert.strictEqual(source.disposals(), 0)
      })))

    it.effect("waits for a removal reported late before the next conformance case records", () =>
      Effect.scoped(Effect.gen(function*() {
        const late = yield* Deferred.make<void>()
        const held = yield* Deferred.make<void>()
        const source = backend(undefined, (sink) => (fact) =>
          fact._tag === "NavigableRemoved"
            ? Deferred.succeed(held, undefined).pipe(
              Effect.andThen(Deferred.await(late)),
              Effect.andThen(sink(fact)),
              Effect.forkDetach,
              Effect.asVoid
            )
            : sink(fact))
        const fixture = yield* Fixture.make(source)
        yield* fixture.prepare
        const first = yield* Effect.scoped(Effect.gen(function*() {
          const world = yield* fixture.conformance
          yield* world.newPage(false)
        })).pipe(Effect.forkChild)
        yield* Deferred.await(held)
        yield* Effect.yieldNow
        assert.isUndefined(first.pollUnsafe(), "the case waits for its page's removal")
        yield* Deferred.succeed(late, undefined)
        yield* Fiber.join(first)
        yield* Effect.scoped(Effect.gen(function*() {
          const world = yield* fixture.conformance
          assert.deepStrictEqual(world.facts.facts, [])
        }))
        assert.strictEqual(source.connects(), 1)
      })))
  })
})
