/** How the BiDi adapter closes a browser it launched, played over a fake transport, without launching one. */
import { assert, describe, it } from "@effect/vitest"
import { Deadline } from "@usestrider/browser"
import { Protocol } from "@usestrider/browser/protocol"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import * as Scope from "effect/Scope"
import { TestClock } from "effect/testing"
import type * as Adapter from "../src/internal/adapter.ts"
import * as BidiAdapter from "../src/internal/bidiAdapter.ts"
import * as Obligations from "../src/internal/bidiAdapter/obligations.ts"
import { makeBrowser } from "./utils/FakeBrowser.ts"
import { onTestClock, withProtocolScheduler } from "./utils/ProtocolScheduler.ts"

const results: Record<string, unknown> = {
  "session.new": {
    sessionId: "session",
    capabilities: {
      acceptInsecureCerts: false,
      browserName: "firefox",
      browserVersion: "158.0",
      platformName: "linux",
      setWindowRect: false,
      userAgent: "Firefox/158.0"
    }
  },
  "session.subscribe": { subscription: "subscription" },
  "browsingContext.getTree": { contexts: [] }
}

describe("BiDi owned Firefox shutdown", () => {
  for (
    const mode of [
      "order",
      "no reply",
      "disconnect before exit",
      "hung child",
      "signal exit",
      "interrupted caller",
      "expired deadline",
      "failed handshake",
      "attached"
    ] as const
  ) {
    it.effect(mode, () =>
      withProtocolScheduler((drain) =>
        Effect.gen(function*() {
          const browser = yield* makeBrowser
          const exited = yield* Deferred.make<void, string>()
          const closeSent = yield* Deferred.make<void>()
          const scope = yield* Scope.make()
          const commands: Array<string> = []
          let fallback = false
          yield* Scope.addFinalizer(
            scope,
            Effect.sync(() => {
              fallback = true
            })
          )
          yield* Effect.gen(function*() {
            while (true) {
              const command = yield* browser.next
              commands.push(command.method)
              if (command.method === "browser.close") {
                assert.strictEqual(fallback, false)
                yield* Deferred.succeed(closeSent, undefined)
                // Firefox answers before it has written its profile: the exit, not the reply, ends shutdown
                if (mode !== "no reply") yield* browser.receive({ type: "success", id: command.id, result: {} })
                continue
              }
              if (mode === "failed handshake" && command.method === "session.subscribe") {
                yield* browser.receive({
                  type: "error",
                  id: command.id,
                  error: "unknown error",
                  message: "handshake rejected"
                })
                continue
              }
              yield* browser.receive({ type: "success", id: command.id, result: results[command.method] ?? {} })
            }
          }).pipe(Effect.forkScoped)
          const acquisition = yield* Effect.exit(
            BidiAdapter.connect(browser.transport, {
              ownership: mode === "attached" ? "attached" : "launched",
              sink: () => Effect.void,
              exited: Deferred.await(exited)
            }).pipe(Scope.provide(scope))
          )
          assert.strictEqual(Exit.isFailure(acquisition), mode === "failed handshake")
          if (mode === "attached" || mode === "failed handshake") {
            yield* Scope.close(scope, Exit.void)
            assert.strictEqual(commands.includes("browser.close"), false)
            assert.strictEqual(fallback, true)
            return
          }
          assert(Exit.isSuccess(acquisition))
          let connectionLost = false
          yield* acquisition.value.closed.pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                connectionLost = true
              })
            ),
            Effect.forkScoped
          )
          const closing = yield* (mode === "interrupted caller"
            ? Effect.gen(function*() {
              yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
              return yield* Effect.never
            }).pipe(Effect.scoped, Effect.forkChild)
            : Scope.close(scope, Exit.void).pipe(
              mode === "expired deadline" ? Deadline.within("0 millis") : (self) => self,
              Effect.forkChild
            ))
          yield* drain
          const interrupted = mode === "interrupted caller"
            ? yield* Fiber.interrupt(closing).pipe(Effect.forkChild)
            : undefined
          yield* drain
          yield* Deferred.await(closeSent)
          // `browser.close` ends the session itself, so it goes before `session.end`, which waits for the exit
          assert.deepStrictEqual(commands.slice(-1), ["browser.close"])
          assert.strictEqual(connectionLost, false)
          assert.strictEqual(fallback, false)
          if (mode === "disconnect before exit") {
            yield* browser.lose("closed before process exit")
            yield* drain
            assert.strictEqual(fallback, false)
          }
          if (mode === "hung child" || mode === "expired deadline") {
            yield* TestClock.adjust("4999 millis")
            assert.strictEqual(fallback, false)
            yield* TestClock.adjust("1 millis")
          } else if (mode === "signal exit") {
            yield* Deferred.fail(exited, "SIGTERM")
          } else {
            yield* Deferred.succeed(exited, undefined)
          }
          yield* drain
          // The browser's exit closes its socket; `session.end` then fails at once rather than waiting
          if (mode !== "disconnect before exit") yield* browser.lose("the browser exited")
          if (interrupted !== undefined) yield* Fiber.join(interrupted)
          else yield* Fiber.join(closing)
          yield* drain
          assert.strictEqual(connectionLost, true)
          assert.strictEqual(fallback, true)
        }).pipe(onTestClock)
      ))
  }
})

describe("the content BiDi has of a fulfilled response", () => {
  const body = new TextEncoder().encode("as given")
  const read = (headers: Readonly<Record<string, string>>, given: Uint8Array = body) =>
    Option.getOrUndefined(
      Obligations.fulfilledContent({ _tag: "Fulfill", status: 200, headers, body: given })
    )

  it("is the body as given without a coding, or with identity", () => {
    assert.deepStrictEqual(read({}), body)
    assert.deepStrictEqual(read({ "Content-Encoding": "identity" }), body)
    assert.notStrictEqual(read({}), body)
  })

  it("is left to the browser for any other coding, known to Node or not", () => {
    assert.isUndefined(read({ "content-encoding": "gzip" }))
    assert.isUndefined(read({ "Content-Encoding": "compress" }))
  })

  it("is empty for an empty body, whatever its coding", () => {
    assert.deepStrictEqual(read({ "content-encoding": "gzip" }, new Uint8Array()), new Uint8Array())
  })
})

describe("the dedicated workers pages already had when BiDi connects", () => {
  const contexts = ["C1", "C2"]
  const info = (context: string) => ({
    context,
    parent: null,
    url: `http://past.example/${context}`,
    userContext: "default",
    originalOpener: null,
    clientWindow: "window",
    children: []
  })
  const windowRealm = (context: string) => ({
    realm: `realm-of-${context}`,
    context,
    type: "window",
    origin: "http://past.example"
  })
  const worker = (realm: string, owners: ReadonlyArray<string>) => ({
    realm,
    type: "dedicated-worker",
    origin: `http://past.example/${realm}.js`,
    owners
  })

  /**
   * Connects to a browser with two tabs, which announces `workers` on subscribing as Firefox does: before the windows,
   * with no owner. `script.getRealms` lists, for a context, its window and the workers `owned` there.
   */
  const connect = Effect.fnUntraced(function*(options: {
    readonly workers?: ReadonlyArray<string>
    readonly owned?: Readonly<Record<string, ReadonlyArray<string>>>
    readonly refused?: string
    readonly disconnect?: boolean
    /** A context whose realms are never answered. */
    readonly unanswered?: string
    /** Ends while the realms are being read. */
    readonly ends?: string
  }) {
    const browser = yield* makeBrowser
    const facts: Array<Adapter.Fact> = []
    const asked: Array<string> = []
    const owned = options.owned ?? {}
    const event = (method: string, params: unknown) => browser.receive({ type: "event", method, params })
    yield* Effect.gen(function*() {
      while (true) {
        const command = yield* browser.next
        const reply = (result: unknown) => browser.receive({ type: "success", id: command.id, result })
        if (command.method === "session.subscribe") {
          for (const context of contexts) yield* event("browsingContext.contextCreated", info(context))
          for (const each of options.workers ?? []) yield* event("script.realmCreated", worker(each, []))
          for (const context of contexts) yield* event("script.realmCreated", windowRealm(context))
        }
        if (command.method === "script.getRealms") {
          const context = String(command.params!.context)
          if (options.disconnect) {
            yield* browser.lose("lost during worker lookup")
            return
          }
          asked.push(context)
          if (context === options.unanswered) continue
          if (context === options.refused) {
            yield* browser.receive({ type: "error", id: command.id, error: "unknown error", message: "refused" })
            continue
          }
          const listed = owned[context] ?? []
          if (options.ends !== undefined && listed.includes(options.ends)) {
            yield* event("script.realmDestroyed", { realm: options.ends })
          }
          yield* reply({
            realms: [windowRealm(context), ...listed.map((each) => worker(each, [`realm-of-${context}`]))]
          })
          continue
        }
        yield* reply(
          command.method === "browsingContext.getTree"
            ? { contexts: contexts.map(info) }
            : command.method === "browser.getUserContexts"
            ? { userContexts: [{ userContext: "default" }] }
            : results[command.method] ?? {}
        )
      }
    }).pipe(Effect.forkScoped)
    const connection = yield* BidiAdapter.connect(browser.transport, {
      ownership: "attached",
      sink: (fact) => Effect.sync(() => void facts.push(fact))
    })
    /** The workers reported, each with whether a page was named. */
    const reported = () =>
      facts.flatMap((fact) =>
        fact._tag === "RealmAdded" && fact.kind._tag === "Worker"
          ? [[String(fact.kind.url).slice("http://past.example/".length), Option.isSome(fact.kind.page)]]
          : []
      )
    return { connection, browser, event, facts, asked, reported }
  })

  it.effect("are listed under their pages once connected", () =>
    Effect.gen(function*() {
      const { reported } = yield* connect({ workers: ["W1", "W2"], owned: { C1: ["W1"], C2: ["W2"] } })
      assert.deepStrictEqual(reported(), [["W1.js", true], ["W2.js", true]])
    }))

  it.effect("fail the handshake if the connection is lost while reading the workers", () =>
    Effect.gen(function*() {
      const result = yield* Effect.result(connect({ workers: ["W1"], disconnect: true }))
      assert.strictEqual(result._tag, "Failure")
      if (result._tag !== "Failure") return
      const error = result.failure
      assert.strictEqual(error.reason._tag, "ConnectionFailed")
      assert.include(error.message, "lost during worker lookup")
    }))

  it.effect("cost no script.getRealms where none was running", () =>
    Effect.gen(function*() {
      const { asked } = yield* connect({})
      assert.deepStrictEqual(asked, [])
    }))

  it.effect("leave out one that ends before the reply", () =>
    Effect.gen(function*() {
      const { reported } = yield* connect({ workers: ["W1", "W2"], owned: { C1: ["W1"], C2: ["W2"] }, ends: "W1" })
      assert.deepStrictEqual(reported(), [["W2.js", true]])
    }))

  it.effect("keep a page's where another page's read is refused", () =>
    Effect.gen(function*() {
      const { reported } = yield* connect({
        workers: ["W1", "W2"],
        owned: { C1: ["W1"], C2: ["W2"] },
        refused: "C1"
      })
      assert.deepStrictEqual(reported(), [["W2.js", true]])
    }))

  it.live("keep a page's where another page's read times out", () =>
    Effect.gen(function*() {
      const { reported } = yield* connect({
        workers: ["W1", "W2"],
        owned: { C1: ["W1"], C2: ["W2"] },
        unanswered: "C1"
      }).pipe(Protocol.withCommandTimeout("100 millis"))
      assert.deepStrictEqual(reported(), [["W2.js", true]])
    }))

  it.effect("list one no page named at connect once a later announcement names its owner", () =>
    Effect.gen(function*() {
      const { browser, event, reported } = yield* connect({ workers: ["W1"] })
      assert.deepStrictEqual(reported(), [])
      // As a later `script.getRealms` reply lists it, which the adapter folds as this announcement
      yield* event("script.realmCreated", worker("W1", ["realm-of-C1"]))
      yield* browser.delivered
      yield* Effect.yieldNow
      assert.deepStrictEqual(reported(), [["W1.js", true]])
    }))

  it.effect("leave their page's console messages with no frame", () =>
    Effect.gen(function*() {
      const { browser, event, facts } = yield* connect({ workers: ["W1"], owned: { C1: ["W1"] } })
      yield* event("log.entryAdded", {
        type: "console",
        level: "info",
        method: "log",
        args: [{ type: "string", value: "either" }],
        text: "either",
        timestamp: 5,
        source: { realm: "realm-of-C1", context: "C1" }
      })
      yield* browser.delivered
      yield* Effect.yieldNow
      assert.deepStrictEqual(
        facts.flatMap((fact) => fact._tag === "ConsoleMessage" ? [fact.message.frame] : []),
        [Option.none()]
      )
    }))
})
