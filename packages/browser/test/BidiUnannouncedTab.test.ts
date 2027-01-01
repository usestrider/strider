/**
 * Firefox 158 can run a context's preload scripts in a new tab's first document, and answer a change to them, before
 * it sends `browsingContext.contextCreated` for that tab, though `browsingContext.getTree` already lists it. What a
 * context adds to or removes from its documents must reach such a tab too. A tab it never announces holds a change
 * up once and briefly, and one that ends first, or is another context's, not at all. Played over a fake transport.
 */
import { assert, describe, it } from "@effect/vitest"
import { Browser, Deadline, type UserContext } from "@usestrider/browser"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import type * as Scope from "effect/Scope"
import * as BidiAdapter from "../src/internal/bidiAdapter.ts"
import * as BrowserImpl from "../src/internal/browser.ts"
import * as BrowserClock from "../src/internal/browserClock.ts"
import { makeBrowser, type Sent } from "./utils/FakeBrowser.ts"

/**
 * A Firefox with one new context. After `openLateTab`, a second tab exists in it, listed by every tree, whose
 * `contextCreated` and realm are sent only once the next preload script change has been answered. Its document has
 * run the preload scripts registered as it opened, each of which sends over its channel, if it has one.
 */
const firefox = Effect.gen(function*() {
  const browser = yield* makeBrowser
  /** The functions sent to each realm, in order. */
  const calls: Array<{ readonly realm: string; readonly source: string }> = []
  const tabs: Array<string> = []
  /** Each tab's user context. */
  const userContexts = new Map<string, string>()
  /** How long the creation of a blank tab, which keeps a closing page's window, takes to be answered. */
  let blankTakes = 0
  /**
   * Whether the late tab is left out of the next tree, as Firefox's hidden preload is, and how many trees rooted at
   * it, which Strider asks for to add it once a tree lists it, have been refused.
   */
  let unlisted = false
  let refused = 0
  let late: "none" | "waiting" | "due" | "announced" = "none"
  /** What becomes of the late tab once a tree has listed it, and the user context it is in. */
  let fate: "announced" | "never" | "closed" = "announced"
  let owner = "U1"
  let trees = 0
  const listedLate = yield* Deferred.make<void>()
  let preloads = 0
  /** The preload scripts registered, each with its channel's name, and those the late tab's document ran. */
  const registered = new Map<string, string | undefined>()
  const sources = new Map<string, string>()
  let ran: ReadonlyArray<string | undefined> = []

  const info = (context: string) => ({
    context,
    userContext: context === "late" ? owner : userContexts.get(context) ?? "U1",
    originalOpener: null,
    parent: null,
    children: [],
    clientWindow: "window",
    url: "about:blank"
  })
  const event = (method: string, params: unknown) => browser.receive({ type: "event", method, params })
  const announce = Effect.fnUntraced(function*(context: string) {
    yield* event("browsingContext.contextCreated", { ...info(context), children: null })
    yield* event("script.realmCreated", { realm: `realm-${context}`, context, type: "window", origin: "null" })
  })
  /** Sends the late tab's events, if they are still held back. */
  const announceLate = Effect.suspend(() => {
    if (late === "none" || late === "announced") return Effect.void
    late = "announced"
    return Effect.andThen(
      announce("late"),
      Effect.forEach(ran.filter((channel) => channel !== undefined), (channel) =>
        event("script.message", {
          channel,
          data: { type: "object", handle: "handle-late" },
          source: { realm: "realm-late", context: "late" }
        }), { discard: true })
    )
  })

  const answer = Effect.fnUntraced(function*(command: Sent) {
    const params = command.params as any
    const reply = (result: unknown) => browser.receive({ type: "success", id: command.id, result })
    switch (command.method) {
      case "session.new":
        return yield* reply({
          sessionId: "session",
          capabilities: {
            acceptInsecureCerts: false,
            browserName: "firefox",
            browserVersion: "158.0",
            platformName: "linux",
            setWindowRect: false,
            userAgent: "Firefox/158.0"
          }
        })
      case "session.subscribe":
        return yield* reply({ subscription: "subscription" })
      case "browser.createUserContext":
        return yield* reply({ userContext: "U1" })
      case "browsingContext.create": {
        const context = `tab-${tabs.length + 1}`
        tabs.push(context)
        userContexts.set(context, params.userContext)
        const create = Effect.andThen(announce(context), reply({ context }))
        // Only a blank tab is opened behind the others
        if (params.background !== true) return yield* create
        yield* Effect.sleep(`${blankTakes} millis`).pipe(Effect.andThen(create), Effect.forkDetach)
        return
      }
      case "browsingContext.getTree": {
        if (params.root === "late") {
          refused++
          return yield* browser.receive({ type: "error", id: command.id, error: "unknown error", message: "gone" })
        }
        if (unlisted && params.root === undefined) {
          unlisted = false
          return yield* reply({ contexts: tabs.map(info) })
        }
        const all = [...tabs, ...(late === "none" ? [] : ["late"])]
        const listed = params.root === undefined ? all : all.filter((context) => context === params.root)
        yield* reply({ contexts: listed.map(info) })
        // Announced some time after a tree has listed it, so that asking for the tree alone isn't enough
        if (late === "due" && params.root === undefined) {
          trees++
          yield* Deferred.succeed(listedLate, undefined)
          if (fate === "announced") {
            yield* Effect.sleep("20 millis").pipe(Effect.andThen(announceLate), Effect.forkDetach)
          } else if (fate === "closed") {
            late = "none"
            yield* Effect.sleep("20 millis").pipe(
              Effect.andThen(event("browsingContext.contextDestroyed", info("late"))),
              Effect.forkDetach
            )
          }
        }
        return
      }
      case "browsingContext.close": {
        tabs.splice(tabs.indexOf(params.context), 1)
        yield* event("browsingContext.contextDestroyed", info(params.context))
        return yield* reply({})
      }
      case "script.getRealms":
        return yield* reply({ realms: [] })
      case "script.addPreloadScript": {
        const script = `preload-${++preloads}`
        registered.set(script, params.arguments?.[0]?.value?.channel)
        sources.set(script, params.functionDeclaration)
        yield* reply({ script })
        if (late === "waiting") late = "due"
        return
      }
      case "script.removePreloadScript":
        registered.delete(params.script)
        yield* reply({})
        if (late === "waiting") late = "due"
        return
      case "script.callFunction":
      case "script.evaluate": {
        const realm: string = params.target.realm ?? `realm-${params.target.context}`
        calls.push({ realm, source: params.functionDeclaration ?? params.expression })
        return yield* reply({
          type: "success",
          realm,
          result: params.expression === undefined
            ? params.resultOwnership === "root" ? { type: "object", handle: "handle" } : { type: "undefined" }
            : { type: "string", value: "complete" }
        })
      }
      case "network.addIntercept":
        return yield* reply({ intercept: "intercept" })
      case "network.addDataCollector":
        return yield* reply({ collector: "collector" })
      default:
        return yield* reply({})
    }
  })

  yield* Effect.gen(function*() {
    while (true) yield* answer(yield* browser.next)
  }).pipe(Effect.forkScoped)

  const layer = BrowserImpl.layer((sink) => BidiAdapter.connect(browser.transport, { sink, ownership: "attached" }))
    .pipe(BrowserClock.layerLive)

  return {
    layer,
    openLateTab: (options?: { readonly fate?: "never" | "closed"; readonly userContext?: string }) =>
      Effect.sync(() => {
        late = "waiting"
        fate = options?.fate ?? "announced"
        owner = options?.userContext ?? "U1"
        ran = [...registered.values()]
      }),
    slowBlankTabs: (millis: number) => Effect.sync(() => void (blankTakes = millis)),
    /** The trees asked for while the late tab was open and unannounced. */
    trees: () => trees,
    registeredCount: () => registered.size,
    registeredSources: () => [...registered.keys()].map((script) => sources.get(script)!),
    lose: browser.lose("Firefox closed"),
    listedLate: Deferred.await(listedLate),
    announceLate,
    hideFromNextTree: Effect.sync(() => void (unlisted = true)),
    refused: () => refused,
    /** What the late tab's document was sent. */
    sentToLateTab: () => calls.filter((call) => call.realm === "realm-late").map((call) => call.source),
    sentTo: (realm: string) => calls.filter((call) => call.realm === realm).map((call) => call.source)
  }
})

/**
 * Runs `change` with a tab unannounced, then announces it if nothing has, and returns what the first tab's document
 * and the late tab's were sent from the change on.
 */
const acrossLateTab = Effect.fnUntraced(function*(
  setup: (context: UserContext.UserContext) => Effect.Effect<
    Effect.Effect<unknown, unknown, Scope.Scope>,
    unknown,
    Scope.Scope
  >
) {
  const fake = yield* firefox
  return yield* Effect.gen(function*() {
    const browser = yield* Browser.Browser
    const context = yield* browser.newContext()
    yield* context.newPage
    const change = yield* setup(context)
    const before = fake.sentTo("realm-tab-1").length
    yield* fake.openLateTab()
    yield* change
    yield* fake.announceLate
    yield* Effect.sleep("100 millis")
    return { first: fake.sentTo("realm-tab-1").slice(before), late: fake.sentToLateTab() }
  }).pipe(Effect.scoped, Effect.provide(fake.layer))
}, Effect.scoped)

/** The late tab's document got what the first tab's did. */
const reached = (
  { first, late }: { readonly first: ReadonlyArray<string>; readonly late: ReadonlyArray<string> },
  marker: RegExp
) => {
  assert.isTrue(first.some((source) => marker.test(source)), `the first tab was not sent ${marker}: ${first}`)
  assert.isTrue(late.some((source) => marker.test(source)), `the late tab was not sent ${marker}: ${late}`)
}

describe("a tab Firefox announces after answering a preload script change", () => {
  it.live("loses a context's binding as it is removed", () =>
    Effect.gen(function*() {
      const sent = yield* acrossLateTab((context) =>
        Effect.map(
          context.exposeBinding("late", { arguments: Schema.Tuple([]), result: Schema.Void }, () => Effect.void),
          (binding) => binding.remove
        )
      )
      reached(sent, /\?\.remove\(\)/)
    }))

  it.live("gets a context's binding as it is added", () =>
    Effect.gen(function*() {
      const sent = yield* acrossLateTab((context) =>
        Effect.succeed(
          context.exposeBinding("late", { arguments: Schema.Tuple([]), result: Schema.Void }, () => Effect.void)
        )
      )
      reached(sent, /"late"/)
    }))

  it.live("loses a context's WebSocket route as it is removed", () =>
    Effect.gen(function*() {
      const sent = yield* acrossLateTab((context) =>
        Effect.map(
          context.routeWebSocket("**", () => Effect.die("no socket is opened"), { implementation: "script" }),
          (route) => route.remove
        )
      )
      reached(sent, /"remove"/)
    }))

  it.live("loses a context's WebSocket observation as it is removed", () =>
    Effect.gen(function*() {
      const sent = yield* acrossLateTab((context) =>
        Effect.map(context.observeWebSockets({ implementation: "script" }), (observation) => observation.remove)
      )
      reached(sent, /"remove"/)
    }))

  it.live("gets a context's WebSocket route as it is added", () =>
    Effect.gen(function*() {
      const sent = yield* acrossLateTab((context) =>
        Effect.succeed(
          context.routeWebSocket("**", () => Effect.die("no socket is opened"), { implementation: "script" })
        )
      )
      reached(sent, /holder\.add\(/)
    }))

  it.live("gets a context's WebSocket observation as it is added", () =>
    Effect.gen(function*() {
      const sent = yield* acrossLateTab((context) =>
        Effect.succeed(context.observeWebSockets({ implementation: "script" }))
      )
      reached(sent, /holder\.observe\(/)
    }))

  it.live("gets a context's clock as it is installed", () =>
    Effect.gen(function*() {
      const sent = yield* acrossLateTab((context) =>
        Effect.succeed(context.clock.install({ mode: "controlled", at: "2026-01-01T09:00:00Z" }))
      )
      reached(sent, /function\(\) \{ return /)
    }))
})

/** Exposes and removes a context's binding with a tab open that isn't announced, and times each step. */
const changesBeside = Effect.fnUntraced(
  function*(options: Parameters<Effect.Success<typeof firefox>["openLateTab"]>[0]) {
    const fake = yield* firefox
    return yield* Effect.gen(function*() {
      const browser = yield* Browser.Browser
      const context = yield* browser.newContext()
      yield* context.newPage
      yield* fake.openLateTab(options)
      const expose = context.exposeBinding(
        "late",
        { arguments: Schema.Tuple([]), result: Schema.Void },
        () => Effect.void
      )
      const timed = <A, E, R>(change: Effect.Effect<A, E, R>) =>
        Effect.map(Effect.timed(change), ([took, value]) => ({ millis: Duration.toMillis(took), value }))
      const added = yield* timed(expose)
      const removed = yield* timed(added.value.remove)
      return { added: added.millis, removed: removed.millis, trees: fake.trees() }
    }).pipe(Effect.scoped, Effect.provide(fake.layer))
  },
  Effect.scoped
)

describe("a tab Firefox lists and doesn't announce", () => {
  it.live("holds a change up briefly, and only once", () =>
    Effect.gen(function*() {
      const { added, removed, trees } = yield* changesBeside({ fate: "never" })
      assert.isAtLeast(added, 150)
      assert.isBelow(added, 900)
      assert.isBelow(removed, 150)
      // The first tree, the one more before giving up, and the removal's
      assert.strictEqual(trees, 3)
    }))

  it.live("is waited for past that once announced, while a blank tab's creation holds it back", () =>
    Effect.gen(function*() {
      const fake = yield* firefox
      const sent = yield* Effect.gen(function*() {
        const browser = yield* Browser.Browser
        const context = yield* browser.defaultContext.control
        yield* context.newPage
        const other = yield* browser.newContext()
        const closing = yield* other.newPage
        yield* fake.slowBlankTabs(600)
        yield* Effect.forkScoped(closing.close())
        yield* Effect.sleep("50 millis")
        // Announced while the creation is unanswered, it may be the blank tab, so it is held back
        yield* fake.openLateTab({ userContext: "default" })
        yield* fake.announceLate
        const [took] = yield* Effect.timed(
          context.exposeBinding("late", { arguments: Schema.Tuple([]), result: Schema.Void }, () => Effect.void)
        )
        assert.isAtLeast(Duration.toMillis(took), 400)
        return fake.sentToLateTab()
      }).pipe(Effect.scoped, Effect.provide(fake.layer))
      assert.isTrue(
        sent.some((source) => source.includes("\"late\"")),
        `the held tab was not sent the binding: ${sent}`
      )
    }).pipe(Effect.scoped))

  it.live("is not waited for once adding it has failed, and is tried again by the next change", () =>
    Effect.gen(function*() {
      const fake = yield* firefox
      yield* Effect.gen(function*() {
        const browser = yield* Browser.Browser
        const context = yield* browser.defaultContext.control
        yield* context.newPage
        // Announced as a preload is, and left out of the tree that would tell it apart: held back as one
        yield* fake.openLateTab({ userContext: "default" })
        yield* fake.hideFromNextTree
        yield* fake.announceLate
        yield* Effect.sleep("50 millis")
        const [added, binding] = yield* Effect.timed(
          context.exposeBinding("late", { arguments: Schema.Tuple([]), result: Schema.Void }, () => Effect.void)
        )
        assert.isBelow(Duration.toMillis(added), 900)
        assert.strictEqual(fake.refused(), 1)
        const [removed] = yield* Effect.timed(binding.remove)
        assert.isBelow(Duration.toMillis(removed), 900)
        assert.strictEqual(fake.refused(), 2)
      }).pipe(Effect.scoped, Effect.provide(fake.layer))
    }).pipe(Effect.scoped))

  it.live("ends the wait as it closes", () =>
    Effect.gen(function*() {
      const { added, trees } = yield* changesBeside({ fate: "closed" })
      assert.isBelow(added, 150)
      assert.strictEqual(trees, 1)
    }))

  it.live("is not waited for in another context", () =>
    Effect.gen(function*() {
      const { added, removed } = yield* changesBeside({ fate: "never", userContext: "U2" })
      assert.isBelow(added, 150)
      assert.isBelow(removed, 150)
    }))
})

it.live("replaces the clock script after an adjustment is interrupted waiting for a tab", () =>
  Effect.gen(function*() {
    const fake = yield* firefox
    yield* Effect.gen(function*() {
      const browser = yield* Browser.Browser
      const context = yield* browser.newContext()
      yield* context.newPage
      yield* context.clock.install({ mode: "controlled", at: "2026-01-01T09:00:00Z" })
      const installed = fake.registeredCount()
      yield* fake.openLateTab({ fate: "never" })
      const adjusting = yield* Effect.forkScoped(context.clock.adjust("1 second"))
      yield* fake.listedLate
      yield* Fiber.interrupt(adjusting)
      yield* fake.announceLate
      yield* context.clock.adjust("1 second")
      assert.strictEqual(fake.registeredCount(), installed)
    }).pipe(Effect.scoped, Effect.provide(fake.layer))
  }).pipe(Effect.scoped))

it.live("unregisters an observation interrupted waiting for a tab while its scope stays open", () =>
  Effect.gen(function*() {
    const fake = yield* firefox
    yield* Effect.gen(function*() {
      const browser = yield* Browser.Browser
      const context = yield* browser.newContext()
      yield* context.newPage
      const before = fake.registeredCount()
      yield* fake.openLateTab({ fate: "never" })
      const observing = yield* Effect.forkScoped(context.observeWebSockets({ implementation: "script" }))
      yield* fake.listedLate
      yield* Fiber.interrupt(observing)
      assert.strictEqual(fake.registeredCount(), before)
    }).pipe(Effect.scoped, Effect.provide(fake.layer))
  }).pipe(Effect.scoped))

it.live("still reaches an announced tab held past an earlier operation's deadline", () =>
  Effect.gen(function*() {
    const fake = yield* firefox
    yield* Effect.gen(function*() {
      const browser = yield* Browser.Browser
      const context = yield* browser.defaultContext.control
      yield* context.newPage
      const other = yield* browser.newContext()
      const closing = yield* other.newPage
      yield* fake.slowBlankTabs(600)
      yield* Effect.forkScoped(closing.close())
      yield* Effect.sleep("50 millis")
      yield* fake.openLateTab({ userContext: "default" })
      yield* fake.announceLate
      const expose = (name: string) =>
        context.exposeBinding(name, { arguments: Schema.Tuple([]), result: Schema.Void }, () => Effect.void)
      const error = yield* expose("early").pipe(Deadline.within("150 millis"), Effect.flip)
      assert.isTrue(Deadline.isTimeout(error))
      yield* expose("late")
      assert.isTrue(fake.sentToLateTab().some((source) => source.includes("\"late\"")))
    }).pipe(Effect.scoped, Effect.provide(fake.layer))
  }).pipe(Effect.scoped))

it.live("ends a held tab wait when Firefox disconnects", () =>
  Effect.gen(function*() {
    const fake = yield* firefox
    yield* Effect.gen(function*() {
      const browser = yield* Browser.Browser
      const context = yield* browser.defaultContext.control
      yield* context.newPage
      const other = yield* browser.newContext()
      const closing = yield* other.newPage
      yield* fake.slowBlankTabs(1500)
      yield* Effect.forkScoped(closing.close())
      yield* Effect.sleep("50 millis")
      yield* fake.openLateTab({ userContext: "default" })
      yield* fake.announceLate
      const adding = yield* Effect.forkScoped(
        context.exposeBinding("late", { arguments: Schema.Tuple([]), result: Schema.Void }, () => Effect.void)
      )
      // Past the short wait, only the announced tab held behind the blank tab is still awaited.
      yield* Effect.sleep("350 millis")
      yield* fake.lose
      const ended = yield* Fiber.await(adding).pipe(Effect.timeoutOption("1 second"))
      assert.isTrue(Option.isSome(ended), "still waiting for a tab on the lost connection")
    }).pipe(Effect.scoped, Effect.provide(fake.layer))
  }).pipe(Effect.scoped))

it.live("leaves no script from a clock install interrupted waiting for a tab, and installs later", () =>
  Effect.gen(function*() {
    const fake = yield* firefox
    yield* Effect.gen(function*() {
      const browser = yield* Browser.Browser
      const context = yield* browser.newContext()
      yield* context.newPage
      const before = fake.registeredCount()
      yield* fake.openLateTab({ fate: "never" })
      const install = context.clock.install({ mode: "controlled", at: "2026-01-01T09:00:00Z" })
      const installing = yield* Effect.forkScoped(install)
      yield* fake.listedLate
      yield* Fiber.interrupt(installing)
      assert.strictEqual(fake.registeredCount(), before)
      yield* install
      assert.strictEqual(fake.registeredCount(), before + 1)
    }).pipe(Effect.scoped, Effect.provide(fake.layer))
  }).pipe(Effect.scoped))

it.live("keeps the script with the adjusted time when an adjustment is interrupted waiting for a tab", () =>
  Effect.gen(function*() {
    const fake = yield* firefox
    yield* Effect.gen(function*() {
      const browser = yield* Browser.Browser
      const context = yield* browser.newContext()
      yield* context.newPage
      yield* context.clock.install({ mode: "controlled", at: "2026-01-01T09:00:00Z" })
      const installed = fake.registeredSources()
      yield* fake.openLateTab({ fate: "never" })
      const adjusting = yield* Effect.forkScoped(context.clock.adjust("1 hour"))
      yield* fake.listedLate
      yield* Fiber.interrupt(adjusting)
      const adjusted = String(Date.parse("2026-01-01T10:00:00Z"))
      const left = fake.registeredSources()
      assert.strictEqual(left.length, installed.length)
      assert.isFalse(installed.some((source) => source.includes(adjusted)))
      assert.isTrue(left.some((source) => source.includes(adjusted)), `no script has the adjusted time: ${left}`)
    }).pipe(Effect.scoped, Effect.provide(fake.layer))
  }).pipe(Effect.scoped))
