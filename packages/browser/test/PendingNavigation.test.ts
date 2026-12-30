/**
 * Waiting for a frame's pending cross-document navigation before acting, reading, expecting, or evaluating, and
 * naming the pending navigation (redacted by `Diagnostics.CurrentPreset`) when the deadline passes first.
 */
import { assert, describe, it } from "@effect/vitest"
import {
  Browser,
  Deadline,
  Diagnostics,
  type Dialog,
  Expect,
  FileInput,
  PageNavigation,
  Reason,
  Target,
  type Url,
  type UserContext
} from "@usestrider/browser"
import { BrowserToolkit, CapturePolicy } from "@usestrider/browser/ai"
import * as Clock from "effect/Clock"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as FileSystem from "effect/FileSystem"
import * as Logger from "effect/Logger"
import * as Option from "effect/Option"
import * as Stream from "effect/Stream"
import * as TestClock from "effect/testing/TestClock"
import * as Adapter from "../src/internal/adapter.ts"
import * as Kit from "../src/internal/adapterKit.ts"
import * as BrowserImpl from "../src/internal/browser.ts"
import * as BrowserClock from "../src/internal/browserClock.ts"
import * as Engine from "../src/internal/engine.ts"
import * as Fake from "../src/internal/fake.ts"
import * as Fold from "../src/internal/fold.ts"
import * as Handles from "../src/internal/handles.ts"
import * as Operation from "../src/internal/operation.ts"
import * as Runtime from "../src/internal/runtime.ts"

const makeHarness = Effect.fnUntraced(function*(options: {
  readonly onEngine?: (
    document: Target.DocumentId,
    request: Engine.Request,
    round: number
  ) => Engine.Response | undefined
  readonly onEvaluate?: (
    document: Target.DocumentId,
    realm: Target.RealmId,
    call: Parameters<Adapter.AdapterConnection["evaluate"]>[1]
  ) => Effect.Effect<Adapter.RemoteResult, Adapter.AdapterError> | undefined
  readonly ownership?: Adapter.AdapterConnection["ownership"]
  readonly capabilities?: ReadonlyArray<Browser.CapabilityEntry>
  readonly onInput?: () => Effect.Effect<void, Adapter.AdapterError>
  readonly contentFrame?: Adapter.AdapterConnection["contentFrame"]
  readonly guardVerdicts?: string
} = {}) {
  let emitFact!: (fact: Adapter.Fact) => Effect.Effect<void>
  const evaluatedDocuments: Array<Target.DocumentId> = []
  let engineCalls = 0
  const clock = BrowserClock.fromClock(yield* Effect.service(Clock.Clock))

  const layer = BrowserImpl.layer((sink) =>
    Fake.connect([], {
      info: new Browser.Info(Fake.info),
      capabilities: new Browser.CapabilitySet({
        entries: [
          ...Fake.capabilities.map((entry) =>
            entry.name === "isolatedWorlds" ? { ...entry, status: "supported" as const, limitations: [] } : entry
          ),
          ...(options.capabilities ?? [])
        ]
      })
    })(sink).pipe(Effect.map((fake): Adapter.AdapterConnection => {
      emitFact = sink
      return {
        ...fake,
        ownership: options.ownership ?? fake.ownership,
        ...(options.guardVerdicts === undefined ? {} : { guardVerdicts: options.guardVerdicts }),
        realm: (document, world) =>
          Effect.succeed(
            Target.RealmId.make(`${document}:${world._tag === "Main" ? "main" : world.name}`)
          ),
        contentFrame: options.contentFrame ?? (() => Effect.succeedNone),
        dispatchInput: () => options.onInput ? options.onInput() : Effect.void,
        evaluate: Effect.fnUntraced(function*(realm, call) {
          const document = realm.slice(0, realm.lastIndexOf(":")) as Target.DocumentId
          if (call.functionDeclaration === Engine.install) {
            return { _tag: "Value", value: { type: "string", value: "installed" } } as const
          }
          if (options.onEvaluate !== undefined) {
            const custom = options.onEvaluate(document, realm, call)
            if (custom !== undefined) return yield* custom
          }
          if (call.functionDeclaration === Engine.run) {
            const raw = call.arguments[0]
            const request = JSON.parse(
              raw?._tag === "Value" && raw.value.type === "string" ? raw.value.value : "{}"
            ) as Engine.Request
            engineCalls++
            evaluatedDocuments.push(document)
            const override = options.onEngine?.(document, request, engineCalls)
            if (override !== undefined) {
              return { _tag: "Value", value: { type: "string", value: JSON.stringify(override) } } as const
            }
            switch (request.op) {
              case "title":
                return {
                  _tag: "Value",
                  value: { type: "string", value: JSON.stringify({ _tag: "Title", title: `title:${document}` }) }
                } as const
              case "count":
                return {
                  _tag: "Value",
                  value: { type: "string", value: JSON.stringify({ _tag: "Count", count: 1 }) }
                } as const
              case "act":
                return {
                  _tag: "Value",
                  value: {
                    type: "string",
                    value: JSON.stringify({
                      _tag: "Ready",
                      element: "<button>",
                      scrolled: false,
                      point: { x: 10, y: 10 },
                      draggable: false,
                      checked: null,
                      fill: null,
                      selected: null,
                      box: { rect: { x: 0, y: 0, width: 100, height: 100 }, scroll: { x: 0, y: 0 } }
                    })
                  }
                } as const
              case "disarm":
                return {
                  _tag: "Value",
                  value: { type: "string", value: JSON.stringify({ _tag: "Guarded", blocked: null }) }
                } as const
              case "expect":
                return {
                  _tag: "Value",
                  value: {
                    type: "string",
                    value: JSON.stringify({ _tag: "Expected", passed: true, observed: true, changed: false })
                  }
                } as const
              case "change":
                return {
                  _tag: "Value",
                  value: {
                    type: "string",
                    value: JSON.stringify({ _tag: "Watching", token: "w1", changed: false })
                  }
                } as const
              default:
                return {
                  _tag: "Value",
                  value: { type: "string", value: JSON.stringify({ _tag: "Count", count: 0 }) }
                } as const
            }
          }
          if (call.functionDeclaration.includes("document.title")) {
            evaluatedDocuments.push(document)
            return {
              _tag: "Value",
              value: { type: "string", value: JSON.stringify({ _tag: "Title", title: `title:${document}` }) }
            } as const
          }
          if (call.functionDeclaration === Engine.element) {
            evaluatedDocuments.push(document)
            return {
              _tag: "Value",
              value: {
                type: "node",
                node: { document, binding: `node:${document}` }
              }
            } as const
          }
          evaluatedDocuments.push(document)
          if (call.functionDeclaration.includes("localStorage")) {
            return {
              _tag: "Value",
              value: {
                type: "array",
                value: [{
                  type: "array",
                  value: [
                    { type: "string", value: "doc" },
                    { type: "string", value: document }
                  ]
                }]
              }
            } as const
          }
          return { _tag: "Value", value: { type: "string", value: `eval:${document}` } } as const
        })
      }
    }))
  )

  const startNavigation = (
    navigable: Target.NavigableId,
    navigation: string,
    url: string,
    sameDocument = false
  ) =>
    emitFact({
      _tag: "NavigationStarted",
      navigation: navigation as PageNavigation.Id,
      navigable,
      url: url as Url.Url,
      initiatedAs: sameDocument ? "fragment" : "crossDocument",
      sameDocument
    })

  const commitNavigation = Effect.fnUntraced(function*(
    navigable: Target.NavigableId,
    navigation: string,
    document: string,
    url: string,
    replaced: Option.Option<Target.DocumentId> = Option.none()
  ) {
    const docId = document as Target.DocumentId
    yield* emitFact({
      _tag: "DocumentCommitted",
      navigable,
      document: docId,
      url: url as Url.Url,
      origin: "https://example.com",
      name: Option.none(),
      createdBy: { _tag: "Navigation", navigation: navigation as PageNavigation.Id },
      replaced,
      evidence: "test"
    })
    yield* emitFact({
      _tag: "NavigationEnded",
      navigation: navigation as PageNavigation.Id,
      outcome: { _tag: "Committed", document: docId, response: Option.none() },
      evidence: "test"
    })
  })

  const endNavigation = (navigation: string, outcome: Adapter.NavigationOutcome) =>
    emitFact({
      _tag: "NavigationEnded",
      navigation: navigation as PageNavigation.Id,
      outcome,
      evidence: "test"
    })

  return {
    layer,
    clock,
    emit: (fact: Adapter.Fact) => emitFact(fact),
    evaluatedDocuments,
    startNavigation,
    commitNavigation,
    endNavigation
  }
})

describe("PendingNavigation", () => {
  it.effect("observes validation again when navigation interrupts toolkit click setup, including a 204", () =>
    Effect.gen(function*() {
      const first = yield* Deferred.make<void>()
      const second = yield* Deferred.make<void>()
      const starts: Array<Target.DocumentId> = []
      const stops: Array<Target.DocumentId> = []
      const tokens = new Set<string>()
      const h = yield* makeHarness({
        onEvaluate: (document, _realm, call) => {
          const raw = call.arguments[0]
          if (call.functionDeclaration !== Engine.run || raw?._tag !== "Value" || raw.value.type !== "string") {
            return undefined
          }
          const request = JSON.parse(raw.value.value) as Engine.Request
          if (request.op !== "validationStart" && request.op !== "validationStop") return undefined
          tokens.add(request.token)
          if (request.op === "validationStart") {
            starts.push(document)
            if (starts.length <= 2) {
              return Deferred.succeed(starts.length === 1 ? first : second, undefined).pipe(
                Effect.andThen(Effect.never)
              )
            }
          } else {
            stops.push(document)
          }
          return Effect.succeed(
            {
              _tag: "Value",
              value: {
                type: "string",
                value: JSON.stringify({
                  _tag: "Validation",
                  lines: request.op === "validationStop" ? ["required"] : []
                })
              }
            } as const
          )
        }
      })
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const tools = yield* BrowserToolkit.make({ context: page.context, capture: CapturePolicy.local, secrets: {} })
        const click = yield* tools.handle("click", { page: "p1", target: "css=button" }).pipe(
          Effect.flatMap(Stream.runLast),
          Effect.forkScoped
        )
        yield* Deferred.await(first)
        const url = "https://example.com/next"
        yield* h.startNavigation(page.id, "next", url)
        yield* TestClock.adjust("10 millis")
        assert.lengthOf(starts, 1)
        yield* h.commitNavigation(page.id, "next", "new-doc", url, Option.some(starts[0]!))
        yield* Deferred.await(second)
        yield* h.startNavigation(page.id, "empty", "https://example.com/empty")
        yield* TestClock.adjust("10 millis")
        assert.lengthOf(starts, 2)
        yield* h.endNavigation("empty", { _tag: "NoContent", status: 204, response: Option.none() })
        const result = Option.getOrThrow(yield* Fiber.join(click))
        assert.isFalse(result.isFailure, JSON.stringify(result.result))
        assert.include(JSON.stringify(result.result), "validation observed during click: required")
        assert.deepStrictEqual(starts.slice(1), ["new-doc", "new-doc"])
        assert.deepStrictEqual(stops, ["new-doc"])
        assert.strictEqual(tokens.size, 1)
      })).pipe(Effect.provide(h.layer), Effect.provideService(BrowserClock.CurrentClock, h.clock))
    }))

  it.effect("tracks pending cross-document navigation URLs, ignores same-document, and clears on end/detach/close", () =>
    Effect.gen(function*() {
      const fold = yield* Fold.make({ release: () => Effect.void })
      const page = "page-1" as Target.NavigableId
      const child = "frame-1" as Target.NavigableId
      yield* fold.sink({
        _tag: "PageAdded",
        page,
        context: "ctx-1" as UserContext.Id,
        kind: "tab",
        origin: { _tag: "Created" },
        url: "about:blank" as Url.Url
      })
      yield* fold.sink({ _tag: "FrameAdded", frame: child, parent: page, page })
      const entry = Option.getOrThrow(fold.page(page))

      yield* fold.sink({
        _tag: "NavigationStarted",
        navigation: "same-1" as PageNavigation.Id,
        navigable: page,
        url: "https://example.com/#hash" as Url.Url,
        initiatedAs: "fragment",
        sameDocument: true
      })
      assert.deepStrictEqual((yield* entry.state.get).navigating, [])

      yield* fold.sink({
        _tag: "NavigationStarted",
        navigation: "nav-1" as PageNavigation.Id,
        navigable: page,
        url: "https://example.com/next" as Url.Url,
        initiatedAs: "crossDocument",
        sameDocument: false
      })
      assert.deepStrictEqual((yield* entry.state.get).navigating, [{
        navigation: "nav-1" as PageNavigation.Id,
        frame: page,
        url: "https://example.com/next" as Url.Url
      }])

      yield* fold.sink({
        _tag: "NavigationEnded",
        navigation: "nav-1" as PageNavigation.Id,
        outcome: { _tag: "Committed", document: "doc-2" as Target.DocumentId, response: Option.none() },
        evidence: "test"
      })
      assert.deepStrictEqual((yield* entry.state.get).navigating, [])

      yield* fold.sink({
        _tag: "NavigationStarted",
        navigation: "nav-child" as PageNavigation.Id,
        navigable: child,
        url: "https://example.com/child" as Url.Url,
        initiatedAs: "crossDocument",
        sameDocument: false
      })
      yield* fold.sink({
        _tag: "NavigableRemoved",
        navigable: child,
        reason: new Target.FrameDetached({}),
        evidence: "test"
      })
      assert.deepStrictEqual((yield* entry.state.get).navigating, [])

      yield* fold.sink({
        _tag: "NavigationStarted",
        navigation: "nav-close" as PageNavigation.Id,
        navigable: page,
        url: "https://example.com/closing" as Url.Url,
        initiatedAs: "crossDocument",
        sameDocument: false
      })
      yield* fold.sink({
        _tag: "NavigableRemoved",
        navigable: page,
        reason: new Target.PageClosed({ by: "script" }),
        evidence: "test"
      })
      assert.deepStrictEqual((yield* entry.state.get).navigating, [])
    }))

  it.effect("waits while a cross-document navigation is pending and proceeds on the resulting document", () =>
    Effect.gen(function*() {
      const h = yield* makeHarness()
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const frame = yield* page.frameById(page.id)
        const initialDoc = (yield* Handles.page(page).entry.state.get).status
        assert(initialDoc._tag === "Open")
        const oldDoc = initialDoc.document.id

        yield* h.startNavigation(page.id, "nav-wait", "https://example.com/new")

        const clickFiber = yield* page.locator("button").click().pipe(Effect.forkScoped)
        const countFiber = yield* page.locator("button").count.pipe(Effect.forkScoped)
        const titleFiber = yield* page.title.pipe(Effect.forkScoped)
        const evalFiber = yield* page.evaluate(() => "ok").pipe(Effect.forkScoped)
        const frameEvalFiber = yield* frame.evaluate(() => "ok").pipe(Effect.forkScoped)
        const storageFiber = yield* page.localStorage.entries.pipe(Effect.forkScoped)

        yield* TestClock.adjust("200 millis")
        assert.isUndefined(clickFiber.pollUnsafe(), "click must wait while navigation is pending")
        assert.isUndefined(countFiber.pollUnsafe(), "count must wait while navigation is pending")
        assert.isUndefined(titleFiber.pollUnsafe(), "title must wait while navigation is pending")
        assert.isUndefined(evalFiber.pollUnsafe(), "page.evaluate must wait while navigation is pending")
        assert.isUndefined(frameEvalFiber.pollUnsafe(), "frame.evaluate must wait while navigation is pending")
        assert.isUndefined(storageFiber.pollUnsafe(), "localStorage.entries must wait while navigation is pending")
        assert.deepStrictEqual(h.evaluatedDocuments, [])

        yield* h.commitNavigation(page.id, "nav-wait", "doc-new", "https://example.com/new", Option.some(oldDoc))

        yield* Fiber.join(clickFiber)
        assert.strictEqual(yield* Fiber.join(countFiber), 1)
        assert.strictEqual(yield* Fiber.join(titleFiber), "title:doc-new")
        assert.strictEqual(yield* Fiber.join(evalFiber), "eval:doc-new")
        assert.strictEqual(yield* Fiber.join(frameEvalFiber), "eval:doc-new")
        assert.deepStrictEqual(yield* Fiber.join(storageFiber), [["doc", "doc-new"]])
        assert.isTrue(h.evaluatedDocuments.every((doc) => doc === "doc-new"))
      })).pipe(
        Effect.provide(h.layer),
        Effect.provideService(BrowserClock.CurrentClock, h.clock)
      )
    }))

  for (const preset of ["strict", "local"] as const) {
    it.effect(`formats a committed navigation's unfinished load hint under ${preset}`, () =>
      Effect.gen(function*() {
        const h = yield* makeHarness()
        yield* Effect.scoped(Effect.gen(function*() {
          const page = yield* Browser.newPage()
          const url = "https://example.com/unfinished?token=navigation-query-marker#navigation-fragment-marker"
          const wait = yield* PageNavigation.next(page, { waitUntil: "load" }).pipe(
            Deadline.within("200 millis"),
            Diagnostics.withPreset(preset)
          )
          yield* h.startNavigation(page.id, "nav-incomplete", url)
          yield* h.commitNavigation(page.id, "nav-incomplete", "doc-incomplete", url)
          yield* TestClock.adjust("200 millis")
          const error = yield* Effect.flip(wait)
          assert(Deadline.isTimeout(error))
          assert.strictEqual(error.phase, "waitingForEvent")
          const hint = Option.getOrThrow(error.hint)
          assert.include(hint, "its document hadn't reached load")
          assert.include(error.message, hint)
          if (preset === "local") {
            assert.include(hint, url)
          } else {
            assert.notInclude(hint, "navigation-query-marker")
            assert.notInclude(hint, "navigation-fragment-marker")
          }
        })).pipe(Effect.provide(h.layer), Effect.provideService(BrowserClock.CurrentClock, h.clock))
      }))
  }

  it.effect("redacts credentials, fragment, and query values in Timeout under strict preset and shows whole URL under local", () =>
    Effect.gen(function*() {
      const h = yield* makeHarness()
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        yield* h.startNavigation(
          page.id,
          "nav-1",
          "https://alice:hunter2@example.com/stall?token=secretValue&k=v#frag"
        )

        const strictFiber = yield* page.evaluate(() => 1).pipe(
          Deadline.within("200 millis"),
          Effect.flip,
          Effect.forkScoped({ startImmediately: true })
        )
        yield* TestClock.adjust("250 millis")
        const strictError = yield* Fiber.join(strictFiber)
        assert(Deadline.isTimeout(strictError), String(strictError))
        assert(Option.isSome(strictError.hint))
        assert.include(strictError.hint.value, "https://example.com/stall?token=REDACTED&k=REDACTED")
        assert.include(strictError.hint.value, "nav-1")
        assert.notInclude(strictError.hint.value, "alice")
        assert.notInclude(strictError.hint.value, "hunter2")
        assert.notInclude(strictError.hint.value, "secretValue")
        assert.notInclude(strictError.hint.value, "#frag")
        assert.include(strictError.message, strictError.hint.value)

        const localFiber = yield* page.locator("button").click().pipe(
          Deadline.within("200 millis"),
          Effect.provideService(Diagnostics.CurrentPreset, "local"),
          Effect.flip,
          Effect.forkScoped({ startImmediately: true })
        )
        yield* TestClock.adjust("250 millis")
        const localError = yield* Fiber.join(localFiber)
        assert(Deadline.isTimeout(localError), String(localError))
        assert(Option.isSome(localError.hint))
        assert.include(
          localError.hint.value,
          "https://alice:hunter2@example.com/stall?token=secretValue&k=v#frag"
        )
        assert.include(localError.hint.value, "nav-1")
        assert.include(localError.message, localError.hint.value)
      })).pipe(
        Effect.provide(h.layer),
        Effect.provideService(BrowserClock.CurrentClock, h.clock)
      )
    }))

  it.effect("prefers pending-navigation hint over stale earlier-round observations, while MayHaveBeenSent still wins", () =>
    Effect.gen(function*() {
      let actionRound = 0
      const inputStalled = yield* Deferred.make<void>()
      let stallInput = false
      let startDuringRound!: () => void
      const h = yield* makeHarness({
        onEngine: (_doc, request) => {
          if (request.op !== "act") return undefined
          actionRound++
          if (actionRound === 1) {
            // Earlier round observes Covered, then a navigation starts and stalls
            startDuringRound()
            return {
              _tag: "NotReady",
              reason: { _tag: "Covered", by: "div.overlay" },
              history: [{ _tag: "Covered", by: "div.overlay" }],
              scrolled: false,
              checked: true
            }
          }
          return undefined
        },
        onInput: () => stallInput ? Deferred.await(inputStalled) : Effect.void
      })

      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        let startedNav = false
        startDuringRound = () => {
          if (!startedNav) {
            startedNav = true
            Effect.runFork(h.startNavigation(page.id, "nav-after-covered", "https://example.com/after-covered"))
          }
        }

        const coveredFiber = yield* page.locator("button").click().pipe(
          Deadline.within("300 millis"),
          Effect.flip,
          Effect.forkScoped
        )
        yield* TestClock.adjust("350 millis")
        const coveredError = yield* Fiber.join(coveredFiber)
        assert(Deadline.isTimeout(coveredError), String(coveredError))
        assert(Option.isSome(coveredError.hint))
        assert.include(coveredError.hint.value, "https://example.com/after-covered")
        assert.include(coveredError.hint.value, "nav-after-covered")
        assert.include(coveredError.message, "nav-after-covered")

        // Now end that navigation, start an action that dispatches input (MayHaveBeenSent) and stalls during input
        yield* h.endNavigation("nav-after-covered", { _tag: "NoContent", status: 204, response: Option.none() })
        stallInput = true
        const sentFiber = yield* page.locator("button").click().pipe(
          Deadline.within("300 millis"),
          Effect.flip,
          Effect.forkScoped
        )
        yield* TestClock.adjust("100 millis")
        // A navigation starts while input is already MayHaveBeenSent
        yield* h.startNavigation(page.id, "nav-during-input", "https://example.com/during-input")
        yield* TestClock.adjust("250 millis")
        const sentError = yield* Fiber.join(sentFiber)
        assert(Deadline.isTimeout(sentError), String(sentError))
        assert.strictEqual(sentError.phase, "dispatchedUnconfirmed")
        assert(Option.isSome(sentError.hint))
        assert.notInclude(sentError.hint.value, "nav-during-input")
      })).pipe(
        Effect.provide(h.layer),
        Effect.provideService(BrowserClock.CurrentClock, h.clock)
      )
    }))

  it.effect("fails immediately on undecided dialog (PromptBlocking), page close, and child frame detach", () =>
    Effect.gen(function*() {
      const h = yield* makeHarness()
      yield* Effect.scoped(Effect.gen(function*() {
        const context = yield* Browser.newContext({ dialogs: "leaveOpen" })
        const page = yield* context.newPage
        yield* h.startNavigation(page.id, "nav-dialog", "https://example.com/dialog")

        const evalFiber = yield* page.evaluate(() => 1).pipe(
          Deadline.within("5 seconds"),
          Effect.flip,
          Effect.forkScoped({ startImmediately: true })
        )
        yield* TestClock.adjust("50 millis")
        yield* h.emit({
          _tag: "ObligationOpened",
          obligation: "ob-1" as Adapter.ObligationId,
          subject: {
            _tag: "Prompt",
            page: page.id,
            prompt: "prompt-1" as Dialog.PromptId,
            kind: "beforeunload",
            message: "Leave?",
            defaultValue: ""
          }
        })
        const promptError = yield* Fiber.join(evalFiber)
        assert.strictEqual(promptError._tag, "PageError")
        if (promptError._tag === "PageError") {
          assert.strictEqual(promptError.reason._tag, "PromptBlocking")
        }

        // Page close fails immediately with TargetGone
        const page2 = yield* Browser.newPage()
        yield* h.startNavigation(page2.id, "nav-close", "https://example.com/close")
        const closeFiber = yield* page2.locator("button").click().pipe(
          Deadline.within("5 seconds"),
          Effect.flip,
          Effect.forkScoped
        )
        yield* TestClock.adjust("50 millis")
        yield* h.emit({
          _tag: "NavigableRemoved",
          navigable: page2.id,
          reason: new Target.PageClosed({ by: "script" }),
          evidence: "test"
        })
        const closeError = yield* Fiber.join(closeFiber)
        assert.strictEqual(closeError._tag, "TargetGone")

        // Child frame detach fails Frame.evaluate immediately with TargetGone(FrameDetached)
        const page3 = yield* Browser.newPage()
        const child = "child-detach" as Target.NavigableId
        yield* h.emit({ _tag: "FrameAdded", frame: child, parent: page3.id, page: page3.id })
        yield* h.emit({
          _tag: "DocumentCommitted",
          navigable: child,
          document: "doc-child-detach" as Target.DocumentId,
          url: "https://example.com/child" as Url.Url,
          origin: "https://example.com",
          name: Option.none(),
          createdBy: { _tag: "InitialBlank" },
          replaced: Option.none(),
          evidence: "test"
        })
        const childFrame = yield* page3.frameById(child)
        yield* h.startNavigation(child, "nav-child-detach", "https://example.com/child-next")
        const childFiber = yield* childFrame.evaluate(() => 1).pipe(
          Deadline.within("5 seconds"),
          Effect.flip,
          Effect.forkScoped
        )
        yield* TestClock.adjust("50 millis")
        yield* h.emit({
          _tag: "NavigableRemoved",
          navigable: child,
          reason: new Target.FrameDetached({}),
          evidence: "test"
        })
        const childError = yield* Fiber.join(childFiber)
        assert.strictEqual(childError._tag, "TargetGone")
        if (childError._tag === "TargetGone") {
          assert.strictEqual(childError.reason._tag, "FrameDetached")
        }
      })).pipe(
        Effect.provide(h.layer),
        Effect.provideService(BrowserClock.CurrentClock, h.clock)
      )
    }))

  it.effect("scopes waiting to the target frame and its ancestors, and does not wait for same-document navigations", () =>
    Effect.gen(function*() {
      const childA = "child-a" as Target.NavigableId
      const childB = "child-b" as Target.NavigableId
      const h = yield* makeHarness()
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        yield* h.emit({ _tag: "FrameAdded", frame: childA, parent: page.id, page: page.id })
        yield* h.emit({ _tag: "FrameAdded", frame: childB, parent: page.id, page: page.id })
        yield* h.emit({
          _tag: "DocumentCommitted",
          navigable: childA,
          document: "doc-a" as Target.DocumentId,
          url: "https://example.com/a" as Url.Url,
          origin: "https://example.com",
          name: Option.none(),
          createdBy: { _tag: "InitialBlank" },
          replaced: Option.none(),
          evidence: "test"
        })
        yield* h.emit({
          _tag: "DocumentCommitted",
          navigable: childB,
          document: "doc-b" as Target.DocumentId,
          url: "https://example.com/b" as Url.Url,
          origin: "https://example.com",
          name: Option.none(),
          createdBy: { _tag: "InitialBlank" },
          replaced: Option.none(),
          evidence: "test"
        })
        const frameA = yield* page.frameById(childA)
        const frameB = yield* page.frameById(childB)

        // Same-document navigation does not block
        yield* h.startNavigation(page.id, "nav-same", "https://example.com/#same", true)
        assert.include(yield* page.evaluate(() => ""), "eval:")

        // Child A navigating does NOT block main frame or sibling child B
        yield* h.startNavigation(childA, "nav-a", "https://example.com/a-next")
        assert.include(yield* page.evaluate(() => ""), "eval:")
        assert.strictEqual(yield* frameB.evaluate(() => ""), "eval:doc-b")

        // Child A itself waits and names the frame's navigation on timeout
        const aTimeoutFiber = yield* frameA.evaluate(() => 1).pipe(
          Deadline.within("200 millis"),
          Effect.flip,
          Effect.forkScoped
        )
        yield* TestClock.adjust("250 millis")
        const aError = yield* Fiber.join(aTimeoutFiber)
        assert(Deadline.isTimeout(aError), String(aError))
        assert(Option.isSome(aError.hint))
        assert.include(aError.hint.value, "frame's pending navigation")
        assert.include(aError.hint.value, "https://example.com/a-next")
        assert.include(aError.hint.value, "nav-a")

        yield* h.endNavigation("nav-a", { _tag: "NoContent", status: 204, response: Option.none() })

        // Main frame navigating DOES block descendant child B too
        yield* h.startNavigation(page.id, "nav-main", "https://example.com/main-next")
        const bBlockedFiber = yield* frameB.evaluate(() => 1).pipe(
          Deadline.within("200 millis"),
          Effect.flip,
          Effect.forkScoped
        )
        yield* TestClock.adjust("250 millis")
        const bError = yield* Fiber.join(bBlockedFiber)
        assert(Deadline.isTimeout(bError), String(bError))
        assert(Option.isSome(bError.hint))
        assert.include(bError.hint.value, "page's pending navigation")
        assert.include(bError.hint.value, "https://example.com/main-next")
        assert.include(bError.hint.value, "nav-main")
      })).pipe(
        Effect.provide(h.layer),
        Effect.provideService(BrowserClock.CurrentClock, h.clock)
      )
    }))

  it.effect("records the pending-navigation hint in ExpectationFailed for expectUsing, toSatisfy, and toHaveJSProperty", () =>
    Effect.gen(function*() {
      const h = yield* makeHarness()
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        yield* h.startNavigation(page.id, "nav-expect", "https://example.com/pending?secret=123#hash")

        const visibleFiber = yield* Expect.toBeVisible(page.locator("#target")).pipe(
          Deadline.within("200 millis"),
          Effect.flip,
          Effect.forkScoped({ startImmediately: true })
        )
        yield* TestClock.adjust("250 millis")
        const visibleError = yield* Fiber.join(visibleFiber)
        assert(Expect.isExpectationFailed(visibleError), String(visibleError))
        assert.isTrue(
          visibleError.history.some((entry) =>
            typeof entry.value === "object" && entry.value !== null && "error" in entry.value &&
            typeof entry.value.error === "string" &&
            entry.value.error.includes("https://example.com/pending?secret=REDACTED") &&
            entry.value.error.includes("nav-expect")
          ),
          JSON.stringify(visibleError.history)
        )

        const satisfyFiber = yield* Expect.toSatisfy(page.locator("#target"), () => true).pipe(
          Deadline.within("200 millis"),
          Effect.flip,
          Effect.forkScoped({ startImmediately: true })
        )
        yield* TestClock.adjust("250 millis")
        const satisfyError = yield* Fiber.join(satisfyFiber)
        assert(Expect.isExpectationFailed(satisfyError), String(satisfyError))
        assert.isTrue(
          satisfyError.history.some((entry) =>
            typeof entry.value === "object" && entry.value !== null && "error" in entry.value &&
            typeof entry.value.error === "string" &&
            entry.value.error.includes("https://example.com/pending?secret=REDACTED") &&
            entry.value.error.includes("nav-expect")
          ),
          JSON.stringify(satisfyError.history)
        )

        const propFiber = yield* Expect.toHaveJSProperty(page.locator("#target"), "value", "x").pipe(
          Deadline.within("200 millis"),
          Effect.flip,
          Effect.forkScoped({ startImmediately: true })
        )
        yield* TestClock.adjust("250 millis")
        const propError = yield* Fiber.join(propFiber)
        assert(Expect.isExpectationFailed(propError), String(propError))
        assert.isTrue(
          propError.history.some((entry) =>
            typeof entry.value === "object" && entry.value !== null && "error" in entry.value &&
            typeof entry.value.error === "string" &&
            entry.value.error.includes("https://example.com/pending?secret=REDACTED") &&
            entry.value.error.includes("nav-expect")
          ),
          JSON.stringify(propError.history)
        )
      })).pipe(
        Effect.provide(h.layer),
        Effect.provideService(BrowserClock.CurrentClock, h.clock)
      )
    }))

  it.effect("names a navigation that starts while a new frame is waiting for its first document", () =>
    Effect.gen(function*() {
      const h = yield* makeHarness()
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const child = Target.NavigableId.make("child")
        yield* h.emit({ _tag: "FrameAdded", frame: child, parent: page.id, page: page.id })
        const frame = yield* page.frameById(child)
        const fiber = yield* frame.evaluate(() => 1).pipe(Deadline.within("200 millis"), Effect.flip, Effect.forkScoped)
        yield* TestClock.adjust("50 millis")
        yield* h.startNavigation(child, "nav-first", "https://example.com/first")
        yield* TestClock.adjust("200 millis")
        const error = yield* Fiber.join(fiber)
        assert(Deadline.isTimeout(error), String(error))
        assert.include(error.message, "nav-first")
      })).pipe(Effect.provide(h.layer), Effect.provideService(BrowserClock.CurrentClock, h.clock))
    }))

  it.effect("returns a child-frame predicate failure at the navigation deadline", () =>
    Effect.gen(function*() {
      const child = Target.NavigableId.make("child")
      const h = yield* makeHarness({ contentFrame: () => Effect.succeedSome(child) })
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        yield* h.emit({ _tag: "FrameAdded", frame: child, parent: page.id, page: page.id })
        yield* h.startNavigation(child, "nav-child", "https://example.com/slow")
        const locator = page.frame(page.locator("iframe")).locator("button")
        const fiber = yield* Expect.toSatisfy(locator, () => true).pipe(
          Deadline.within("200 millis"),
          Effect.flip,
          Effect.forkScoped({ startImmediately: true })
        )
        yield* TestClock.adjust("250 millis")
        const atDeadline = fiber.pollUnsafe()
        yield* TestClock.adjust("1 second")
        const error = yield* Fiber.join(fiber)
        assert(Expect.isExpectationFailed(error), String(error))
        assert.include(JSON.stringify(error.history), "nav-child")
        assert.isDefined(atDeadline, "the predicate failure spent its explanation budget waiting on the child frame")
      })).pipe(Effect.provide(h.layer), Effect.provideService(BrowserClock.CurrentClock, h.clock))
    }))

  it.effect("names a navigation that begins while resolving an iframe's content frame", () =>
    Effect.gen(function*() {
      const resolving = yield* Deferred.make<void>()
      const h = yield* makeHarness({
        contentFrame: () => Deferred.succeed(resolving, undefined).pipe(Effect.andThen(Effect.never))
      })
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const fiber = yield* page.frame(page.locator("iframe")).locator("button").count.pipe(
          Deadline.within("200 millis"),
          Effect.flip,
          Effect.forkScoped
        )
        yield* Deferred.await(resolving)
        yield* h.startNavigation(page.id, "nav-parent", "https://example.com/next")
        yield* TestClock.adjust("250 millis")
        const error = yield* Fiber.join(fiber)
        assert(Deadline.isTimeout(error), String(error))
        assert.include(error.message, "nav-parent")
      })).pipe(Effect.provide(h.layer), Effect.provideService(BrowserClock.CurrentClock, h.clock))
    }))

  for (const phase of ["search", "geometry"] as const) {
    it.effect(`handles a navigation that starts during iframe ${phase}`, () =>
      Effect.gen(function*() {
        const child = Target.NavigableId.make("child")
        const childDocument = Target.DocumentId.make("child-doc")
        const reading = yield* Deferred.make<void>()
        const h = yield* makeHarness({
          contentFrame: () => Effect.succeedSome(child),
          onEvaluate: (document, _realm, call) => {
            if (call.functionDeclaration === Engine.element) {
              return Effect.succeed({
                _tag: "Value",
                value: {
                  type: "array",
                  value: [
                    { type: "node", node: { document, binding: "iframe" } },
                    { type: "string", value: "iframe-identity" },
                    { type: "string", value: "visible" }
                  ]
                }
              })
            }
            if (call.functionDeclaration !== Engine.run) return undefined
            const arg = call.arguments[0]
            if (arg?._tag !== "Value" || arg.value.type !== "string") return undefined
            const request = JSON.parse(arg.value.value) as Engine.Request
            if (phase === "search" ? document === childDocument : request.op === "frame") {
              return Deferred.succeed(reading, undefined).pipe(Effect.andThen(Effect.never))
            }
            return undefined
          },
          onEngine: (_document, request) =>
            request.op === "candidates"
              ? { _tag: "Strict", candidates: [], count: 1, visible: 1 }
              : undefined
        })
        yield* Effect.scoped(Effect.gen(function*() {
          const page = yield* Browser.newPage()
          yield* h.emit({ _tag: "FrameAdded", frame: child, parent: page.id, page: page.id })
          yield* h.commitNavigation(child, "loaded", childDocument, "https://example.com/child")
          const action: Effect.Effect<number | void, unknown> = phase === "search" ?
            page.anyFrame.locator("button").count :
            page.frame(page.locator("iframe")).locator("button").click({ trial: true })
          const fiber = yield* action.pipe(
            Deadline.within("200 millis"),
            Effect.result,
            Effect.forkScoped
          )
          yield* Deferred.await(reading)
          yield* h.startNavigation(phase === "search" ? child : page.id, "nav-frame", "https://example.com/stall")
          yield* TestClock.adjust("250 millis")
          const outcome = yield* Fiber.join(fiber)
          if (phase === "search") {
            assert(outcome._tag === "Success", String(outcome))
            assert.strictEqual(outcome.success, 1)
          } else {
            assert(outcome._tag === "Failure" && Deadline.isTimeout(outcome.failure), String(outcome))
            assert.include(outcome.failure.message, "nav-frame")
          }
        })).pipe(Effect.provide(h.layer), Effect.provideService(BrowserClock.CurrentClock, h.clock))
      }))
  }

  it.effect("ends with the page's TargetGone where the frame's document goes before the page's close is known", () =>
    Effect.gen(function*() {
      let lookups = 0
      let close: Effect.Effect<void> = Effect.void
      const h = yield* makeHarness({
        // As an adapter answers when a frame's session ends first: the search waits until the page has ended
        contentFrame: (node) =>
          Effect.suspend(() => {
            lookups++
            // The page's close reaches the model after the refusal reaches the search
            return Effect.yieldNow.pipe(Effect.andThen(close), Effect.forkDetach)
          }).pipe(
            Effect.andThen(Effect.fail(Kit.gone(
              { _tag: "Document", id: node.document },
              new Target.DocumentReplaced({})
            )))
          ),
        onEvaluate: (document, _realm, call) =>
          call.functionDeclaration === Engine.element
            ? Effect.succeed({
              _tag: "Value",
              value: {
                type: "array",
                value: [
                  { type: "node", node: { document, binding: "iframe" } },
                  { type: "string", value: "iframe-identity" },
                  { type: "string", value: "visible" }
                ]
              }
            })
            : undefined
      })
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        close = h.emit({
          _tag: "NavigableRemoved",
          navigable: page.id,
          reason: new Target.PageClosed({ by: "command" }),
          evidence: "test"
        })
        const error = yield* page.frame(page.locator("iframe")).locator("button").click({ trial: true }).pipe(
          Effect.flip
        )
        assert(error._tag === "TargetGone", String(error))
        assert.deepStrictEqual(error.reason, new Target.PageClosed({ by: "command" }))
        assert.strictEqual(lookups, 1)
      })).pipe(Effect.provide(h.layer), Effect.provideService(BrowserClock.CurrentClock, h.clock))
    }))

  it.effect("waits for a pending navigation on a nested frame.anyFrame search root instead of collapsing descendants", () =>
    Effect.gen(function*() {
      const child = Target.NavigableId.make("child")
      const childDocument = Target.DocumentId.make("child-doc")
      const reading = yield* Deferred.make<void>()
      let candidatesCalls = 0
      const h = yield* makeHarness({
        contentFrame: () => Effect.succeedSome(child),
        onEvaluate: (document, _realm, call) => {
          if (call.functionDeclaration === Engine.element) {
            return Effect.succeed({
              _tag: "Value",
              value: {
                type: "array",
                value: [
                  { type: "node", node: { document, binding: "iframe" } },
                  { type: "string", value: "iframe-identity" },
                  { type: "string", value: "visible" }
                ]
              }
            })
          }
          if (call.functionDeclaration !== Engine.run) return undefined
          const arg = call.arguments[0]
          if (arg?._tag !== "Value" || arg.value.type !== "string") return undefined
          const request = JSON.parse(arg.value.value) as Engine.Request
          if (
            document === childDocument && request.op === "count" && request.steps[0]?._tag === "Css" &&
            request.steps[0].selector === "iframe, frame"
          ) {
            return Deferred.succeed(reading, undefined).pipe(Effect.andThen(Effect.never))
          }
          return undefined
        },
        onEngine: (_document, request) => {
          if (request.op === "candidates") {
            candidatesCalls++
            return { _tag: "Strict", candidates: [], count: 0, visible: 0 }
          }
          if (request.op === "count") {
            return { _tag: "Count", count: 0 }
          }
          return undefined
        }
      })
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        yield* h.emit({ _tag: "FrameAdded", frame: child, parent: page.id, page: page.id })
        yield* h.commitNavigation(child, "loaded", childDocument, "https://example.com/child")
        const fiber = yield* page.frame(page.locator("iframe")).anyFrame.locator("button").count.pipe(
          Deadline.within("200 millis"),
          Effect.result,
          Effect.forkScoped
        )
        yield* Deferred.await(reading)
        yield* h.startNavigation(child, "nav-root", "https://example.com/stall")
        yield* TestClock.adjust("250 millis")
        const outcome = yield* Fiber.join(fiber)
        assert(outcome._tag === "Failure" && Deadline.isTimeout(outcome.failure), String(outcome))
        assert.include(outcome.failure.message, "nav-root")
        assert.strictEqual(candidatesCalls, 0)
      })).pipe(Effect.provide(h.layer), Effect.provideService(BrowserClock.CurrentClock, h.clock))
    }))

  it.effect("keeps a handler's caught navigation timeout out of a later property check's history", () =>
    Effect.gen(function*() {
      const h = yield* makeHarness({
        onEngine: (_doc, request) =>
          request.op === "visible" ? { _tag: "Visible", count: 1, visible: true } : undefined,
        onEvaluate: (_doc, _realm, call) => call.functionDeclaration === Engine.element ? Effect.never : undefined
      })
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const other = yield* Browser.newPage()
        yield* h.startNavigation(other.id, "nav-handler", "https://example.com/overlay")
        let caught = false
        yield* page.addLocatorHandler(page.locator("#overlay"), () =>
          Effect.gen(function*() {
            const error = yield* other.title.pipe(Deadline.within("50 millis"), Effect.flip)
            assert(Deadline.isTimeout(error), String(error))
            caught = true
            yield* h.endNavigation("nav-handler", { _tag: "NoContent", status: 204, response: Option.none() })
          }), { times: 1, noWaitAfter: true })
        const fiber = yield* Expect.toHaveJSProperty(page.locator("button"), "disabled", true).pipe(
          Deadline.within("300 millis"),
          Effect.flip,
          Effect.forkScoped
        )
        yield* TestClock.adjust("350 millis")
        const error = yield* Fiber.join(fiber)
        assert.isTrue(caught)
        assert(Expect.isExpectationFailed(error), String(error))
        assert.notInclude(JSON.stringify(error.history), "nav-handler")
      })).pipe(Effect.provide(h.layer), Effect.provideService(BrowserClock.CurrentClock, h.clock))
    }))

  it.effect("does not overwrite prior toSatisfy observations when a later check times out without a pending navigation", () =>
    Effect.gen(function*() {
      let elementCalls = 0
      const h = yield* makeHarness({
        onEvaluate: (_doc, _realm, call) => {
          if (call.functionDeclaration !== Engine.element) return undefined
          elementCalls++
          if (elementCalls === 1) {
            return Effect.succeed(
              {
                _tag: "Value",
                value: { type: "string", value: JSON.stringify({ _tag: "NoMatch" }) }
              } as const
            )
          }
          // Subsequent element check hangs until the deadline without any pending navigation
          return Effect.never
        }
      })
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const satisfyFiber = yield* Expect.toSatisfy(page.locator("#missing"), () => true).pipe(
          Deadline.within("200 millis"),
          Effect.flip,
          Effect.forkScoped({ startImmediately: true })
        )
        yield* TestClock.adjust("250 millis")
        const error = yield* Fiber.join(satisfyFiber)
        assert(Expect.isExpectationFailed(error), String(error))
        assert.deepStrictEqual(error.history.map((entry) => entry.value), [{ matches: 0 }])
        assert.deepStrictEqual(Option.map(error.last, (entry) => entry.value), Option.some({ matches: 0 }))
      })).pipe(
        Effect.provide(h.layer),
        Effect.provideService(BrowserClock.CurrentClock, h.clock)
      )
    }))

  it.effect("leaves pendingNavigation unset on non-deadline interruption and clears it on the idle fast path", () =>
    Effect.gen(function*() {
      const h = yield* makeHarness()
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const entry = Handles.page(page).entry
        yield* h.startNavigation(page.id, "nav-interrupt", "https://example.com/interrupt")

        yield* Effect.gen(function*() {
          const record = yield* Operation.record
          const waiting = yield* Runtime.awaitNavigations(entry, page.id, record.id, record.budget.at).pipe(
            Effect.forkChild({ startImmediately: true })
          )
          yield* TestClock.adjust("50 millis")
          yield* Fiber.interrupt(waiting)
          assert.isUndefined(record.pendingNavigation)

          // Interruption at/past the deadline records the pending-navigation hint
          const expired = yield* Runtime.awaitNavigations(entry, page.id, record.id, record.budget.at).pipe(
            Effect.forkChild({ startImmediately: true })
          )
          yield* TestClock.adjust("1 second")
          yield* Fiber.interrupt(expired)
          assert.isDefined(record.pendingNavigation)
          assert.include(record.pendingNavigation!, "nav-interrupt")

          // Once no navigation is pending, awaitNavigations's idle fast path clears it
          yield* h.endNavigation("nav-interrupt", { _tag: "NoContent", status: 204, response: Option.none() })
          yield* Runtime.awaitNavigations(entry, page.id, record.id, record.budget.at)
          assert.isUndefined(record.pendingNavigation)
        }).pipe(
          Operation.named("test.awaitNavigations"),
          Deadline.within("1 second")
        )
      })).pipe(
        Effect.provide(h.layer),
        Effect.provideService(BrowserClock.CurrentClock, h.clock)
      )
    }))

  for (const missed of [false, true]) {
    const phase = missed
      ? "the outer inert check after a missed iframe hit test"
      : "the hit test for a point inside an iframe"
    it.effect(`names a parent navigation that starts during ${phase}`, () =>
      Effect.gen(function*() {
        const child = Target.NavigableId.make("child")
        const childDoc = Target.DocumentId.make("child-doc")
        const inner = Target.NavigableId.make("inner")
        let checkingOuter = false
        const readingPoint = yield* Deferred.make<void>()
        const h = yield* makeHarness({
          contentFrame: (node) => Effect.succeedSome(node.document === childDoc ? inner : child),
          onEvaluate: (document, _realm, call) => {
            if (call.functionDeclaration === Engine.element) {
              return Effect.succeed({
                _tag: "Value",
                value: {
                  type: "array",
                  value: [
                    { type: "node", node: { document, binding: "iframe" } },
                    { type: "string", value: "iframe-identity" },
                    { type: "string", value: "visible" }
                  ]
                }
              })
            }
            if (call.functionDeclaration !== Engine.run) return undefined
            const arg = call.arguments[0]
            if (arg?._tag !== "Value" || arg.value.type !== "string") return undefined
            const request = JSON.parse(arg.value.value) as Engine.Request
            if (request.op === "frame" && (missed ? checkingOuter && document !== childDoc : request.point !== null)) {
              return Deferred.succeed(readingPoint, undefined).pipe(Effect.andThen(Effect.never))
            }
            return undefined
          },
          onEngine: (document, request) => {
            if (request.op !== "frame") return undefined
            const covered = missed && document === childDoc && request.point !== null
            if (covered) checkingOuter = true
            return {
              _tag: "Frame",
              held: true,
              scrolled: false,
              covered: covered ? { _tag: "Covered", by: "body" } : null,
              scroll: { x: 0, y: 0 },
              matrix: [1, 0, 0, 0, 1, 0, 0, 0, 1],
              viewport: { left: 0, top: 0, right: 100, bottom: 100 }
            }
          }
        })
        yield* Effect.scoped(Effect.gen(function*() {
          const page = yield* Browser.newPage()
          yield* h.emit({ _tag: "FrameAdded", frame: child, parent: page.id, page: page.id })
          yield* h.commitNavigation(child, "loaded", childDoc, "https://example.com/child")
          const outer = page.frame(page.locator("iframe"))
          if (missed) {
            yield* h.emit({ _tag: "FrameAdded", frame: inner, parent: child, page: page.id })
            yield* h.commitNavigation(
              inner,
              "inner-loaded",
              Target.DocumentId.make("inner-doc"),
              "https://example.com/inner"
            )
          }
          const frame = missed ? outer.frame(outer.locator("iframe")) : outer
          const clicking = yield* frame.locator("button").click({ trial: true }).pipe(
            Deadline.within("200 millis"),
            Effect.flip,
            Effect.forkScoped
          )
          yield* Deferred.await(readingPoint)
          yield* h.startNavigation(page.id, "nav-parent", "https://example.com/stall")
          yield* TestClock.adjust("250 millis")
          const error = yield* Fiber.join(clicking)
          assert(Deadline.isTimeout(error), String(error))
          assert.include(error.message, "nav-parent")
          assert.include(error.message, "https://example.com/stall")
        })).pipe(Effect.provide(h.layer), Effect.provideService(BrowserClock.CurrentClock, h.clock))
      }))
  }

  it.effect("names a parent navigation that starts during framesFocused for keyboard input inside an iframe", () =>
    Effect.gen(function*() {
      const child = Target.NavigableId.make("child")
      const checkingFocus = yield* Deferred.make<void>()
      const h = yield* makeHarness({
        contentFrame: () => Effect.succeedSome(child),
        onEvaluate: (document, _realm, call) => {
          if (call.functionDeclaration === Engine.element) {
            return Effect.succeed({
              _tag: "Value",
              value: {
                type: "array",
                value: [
                  { type: "node", node: { document, binding: "iframe" } },
                  { type: "string", value: "iframe-identity" },
                  { type: "string", value: "visible" }
                ]
              }
            })
          }
          if (call.functionDeclaration !== Engine.run) return undefined
          const arg = call.arguments[0]
          if (arg?._tag !== "Value" || arg.value.type !== "string") return undefined
          const request = JSON.parse(arg.value.value) as Engine.Request
          if (request.op === "frameFocus") {
            return Deferred.succeed(checkingFocus, undefined).pipe(Effect.andThen(Effect.never))
          }
          return undefined
        },
        onEngine: (_document, request) =>
          request.op === "frame"
            ? {
              _tag: "Frame",
              held: true,
              scrolled: false,
              covered: null,
              scroll: { x: 0, y: 0 },
              matrix: [1, 0, 0, 0, 1, 0, 0, 0, 1],
              viewport: { left: 0, top: 0, right: 100, bottom: 100 }
            }
            : undefined
      })
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        yield* h.emit({ _tag: "FrameAdded", frame: child, parent: page.id, page: page.id })
        yield* h.commitNavigation(child, "loaded", Target.DocumentId.make("child-doc"), "https://example.com/child")
        const pressing = yield* page.frame(page.locator("iframe")).locator("input").press("Enter").pipe(
          Deadline.within("200 millis"),
          Effect.flip,
          Effect.forkScoped
        )
        yield* Deferred.await(checkingFocus)
        yield* h.startNavigation(page.id, "nav-parent-focus", "https://example.com/stall-focus")
        yield* TestClock.adjust("250 millis")
        const error = yield* Fiber.join(pressing)
        assert(Deadline.isTimeout(error), String(error))
        assert.include(error.message, "nav-parent-focus")
        assert.include(error.message, "https://example.com/stall-focus")
      })).pipe(Effect.provide(h.layer), Effect.provideService(BrowserClock.CurrentClock, h.clock))
    }))

  it.effect("names a parent navigation that starts during normalize on an ancestor iframe hop", () =>
    Effect.gen(function*() {
      const child = Target.NavigableId.make("child")
      const childDoc = Target.DocumentId.make("child-doc")
      const normalizingHop = yield* Deferred.make<void>()
      const h = yield* makeHarness({
        contentFrame: () => Effect.succeedSome(child),
        onEvaluate: (document, _realm, call) => {
          if (call.functionDeclaration === Engine.element) {
            return Effect.succeed({
              _tag: "Value",
              value: {
                type: "array",
                value: [
                  { type: "node", node: { document, binding: "iframe" } },
                  { type: "string", value: "iframe-identity" },
                  { type: "string", value: "visible" }
                ]
              }
            })
          }
          if (call.functionDeclaration !== Engine.run) return undefined
          const arg = call.arguments[0]
          if (arg?._tag !== "Value" || arg.value.type !== "string") return undefined
          const request = JSON.parse(arg.value.value) as Engine.Request
          if (request.op === "normalize" && document !== childDoc) {
            return Deferred.succeed(normalizingHop, undefined).pipe(Effect.andThen(Effect.never))
          }
          return undefined
        },
        onEngine: (document, request) =>
          request.op === "normalize" && document === childDoc
            ? { _tag: "Normalized", steps: [{ _tag: "Css", selector: "button" }] }
            : undefined
      })
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        yield* h.emit({ _tag: "FrameAdded", frame: child, parent: page.id, page: page.id })
        yield* h.commitNavigation(child, "loaded", childDoc, "https://example.com/child")
        const normalizing = yield* page.frame(page.locator("iframe")).locator("button").normalize.pipe(
          Deadline.within("200 millis"),
          Effect.flip,
          Effect.forkScoped
        )
        yield* Deferred.await(normalizingHop)
        yield* h.startNavigation(page.id, "nav-parent-normalize", "https://example.com/stall-normalize")
        yield* TestClock.adjust("250 millis")
        const error = yield* Fiber.join(normalizing)
        assert(Deadline.isTimeout(error), String(error))
        assert.include(error.message, "nav-parent-normalize")
        assert.include(error.message, "https://example.com/stall-normalize")
      })).pipe(Effect.provide(h.layer), Effect.provideService(BrowserClock.CurrentClock, h.clock))
    }))

  const dragTargetHarness = Effect.fnUntraced(function*() {
    const child = Target.NavigableId.make("child")
    const translatingTarget = yield* Deferred.make<void>()
    let frameCalls = 0
    const h = yield* makeHarness({
      contentFrame: () => Effect.succeedSome(child),
      onEvaluate: (document, _realm, call) => {
        if (call.functionDeclaration === Engine.element) {
          return Effect.succeed({
            _tag: "Value",
            value: {
              type: "array",
              value: [
                { type: "node", node: { document, binding: "iframe" } },
                { type: "string", value: "iframe-identity" },
                { type: "string", value: "visible" }
              ]
            }
          })
        }
        if (call.functionDeclaration !== Engine.run) return undefined
        const arg = call.arguments[0]
        if (arg?._tag !== "Value" || arg.value.type !== "string") return undefined
        const request = JSON.parse(arg.value.value) as Engine.Request
        if (request.op === "frame") {
          frameCalls++
          if (frameCalls === 2) {
            return Deferred.succeed(translatingTarget, undefined).pipe(Effect.andThen(Effect.never))
          }
        }
        return undefined
      },
      onEngine: (_document, request) =>
        request.op === "frame"
          ? {
            _tag: "Frame",
            held: true,
            scrolled: false,
            covered: null,
            scroll: { x: 0, y: 0 },
            matrix: [1, 0, 0, 0, 1, 0, 0, 0, 1],
            viewport: { left: 0, top: 0, right: 100, bottom: 100 }
          }
          : undefined
    })
    return { child, translatingTarget, h }
  })

  it.effect("names a parent navigation that starts during dragTo target translation inside an iframe", () =>
    Effect.gen(function*() {
      const { child, translatingTarget, h } = yield* dragTargetHarness()
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        yield* h.emit({ _tag: "FrameAdded", frame: child, parent: page.id, page: page.id })
        yield* h.commitNavigation(child, "loaded", Target.DocumentId.make("child-doc"), "https://example.com/child")
        const dragging = yield* page.locator("#source").dragTo(
          page.frame(page.locator("iframe")).locator("#target")
        ).pipe(
          Deadline.within("200 millis"),
          Effect.flip,
          Effect.forkScoped
        )
        yield* Deferred.await(translatingTarget)
        yield* h.startNavigation(page.id, "nav-parent-drag", "https://example.com/stall-drag")
        yield* TestClock.adjust("250 millis")
        const error = yield* Fiber.join(dragging)
        assert(Deadline.isTimeout(error), String(error))
        assert.include(error.message, "nav-parent-drag")
        assert.include(error.message, "https://example.com/stall-drag")
      })).pipe(Effect.provide(h.layer), Effect.provideService(BrowserClock.CurrentClock, h.clock))
    }))

  it.effect("allows main-frame input while a drag waits for its child-frame target to navigate", () =>
    Effect.gen(function*() {
      const { child, translatingTarget, h } = yield* dragTargetHarness()
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        yield* h.emit({ _tag: "FrameAdded", frame: child, parent: page.id, page: page.id })
        yield* h.commitNavigation(child, "loaded", Target.DocumentId.make("child-doc"), "https://example.com/child")
        const drag = yield* page.locator("#source").dragTo(page.frame(page.locator("iframe")).locator("#target")).pipe(
          Deadline.within("5 seconds"),
          Effect.forkScoped
        )
        yield* Deferred.await(translatingTarget)
        yield* h.startNavigation(child, "nav-target", "https://example.com/next")
        const click = yield* page.locator("#other").click().pipe(
          Deadline.within("200 millis"),
          Effect.result,
          Effect.forkScoped
        )
        yield* TestClock.adjust("250 millis")
        const result = yield* Fiber.join(click)
        assert(result._tag === "Success", String(result))
        assert.isUndefined(drag.pollUnsafe())
      })).pipe(Effect.provide(h.layer), Effect.provideService(BrowserClock.CurrentClock, h.clock))
    }))

  const snapshotWithIframe: Engine.SnapNode = {
    ref: null,
    role: { _tag: "Aria", role: "document" },
    name: { _tag: "None" },
    states: [],
    validationMessage: null,
    frame: false,
    children: [{
      ref: "e1",
      role: { _tag: "Aria", role: "document" },
      name: { _tag: "Accessible", value: "embedded" },
      states: [],
      validationMessage: null,
      frame: true,
      children: []
    }]
  }

  it.effect("skips a navigating child frame during page.snapshot({ frames: true }) without blocking the main frame", () =>
    Effect.gen(function*() {
      const child = Target.NavigableId.make("child")
      const childDoc = Target.DocumentId.make("child-doc")
      const snapshottingChild = yield* Deferred.make<void>()
      let childSnapshots = 0
      const h = yield* makeHarness({
        contentFrame: () => Effect.succeedSome(child),
        onEvaluate: (document, _realm, call) => {
          if (call.functionDeclaration !== Engine.run) return undefined
          const arg = call.arguments[0]
          if (arg?._tag !== "Value" || arg.value.type !== "string") return undefined
          const request = JSON.parse(arg.value.value) as Engine.Request
          if (request.op === "snapshot" && document === childDoc) {
            childSnapshots++
            return Deferred.succeed(snapshottingChild, undefined).pipe(Effect.andThen(Effect.never))
          }
          return undefined
        },
        onEngine: (document, request) =>
          request.op === "snapshot" && document !== childDoc
            ? { _tag: "Snapshot", generation: 1, root: snapshotWithIframe }
            : undefined
      })
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        yield* h.emit({ _tag: "FrameAdded", frame: child, parent: page.id, page: page.id })
        yield* h.commitNavigation(child, "loaded", childDoc, "https://example.com/child")

        // Already-pending child navigation: skipped immediately without querying the child document
        yield* h.startNavigation(child, "nav-child-already", "https://example.com/child-stall-1")
        const alreadySkipped = yield* page.snapshot({ frames: true }).pipe(Deadline.within("200 millis"))
        assert.strictEqual(childSnapshots, 0)
        assert.strictEqual(alreadySkipped.root.children.length, 1)
        assert.strictEqual(alreadySkipped.root.children[0]!.children.length, 0)
        yield* h.endNavigation("nav-child-already", { _tag: "NoContent", status: 204, response: Option.none() })

        // Child navigation starting mid-snapshot: raced against navigationPending, skipped without blocking main frame
        const taking = yield* page.snapshot({ frames: true }).pipe(
          Deadline.within("200 millis"),
          Effect.forkScoped
        )
        yield* Deferred.await(snapshottingChild)
        yield* h.startNavigation(child, "nav-child-mid", "https://example.com/child-stall-2")
        const midSkipped = yield* Fiber.join(taking)
        assert.strictEqual(childSnapshots, 1)
        assert.strictEqual(midSkipped.root.children.length, 1)
        assert.strictEqual(midSkipped.root.children[0]!.children.length, 0)
      })).pipe(Effect.provide(h.layer), Effect.provideService(BrowserClock.CurrentClock, h.clock))
    }))

  it.effect("returns the main snapshot when a child starts navigating while its nested iframe is resolved", () =>
    Effect.gen(function*() {
      const child = Target.NavigableId.make("child")
      const childDoc = Target.DocumentId.make("child-doc")
      const resolvingNested = yield* Deferred.make<void>()
      const h = yield* makeHarness({
        contentFrame: () => Effect.succeedSome(child),
        onEvaluate: (document, _realm, call) => {
          if (call.functionDeclaration !== Engine.element) return undefined
          if (document === childDoc) {
            return Deferred.succeed(resolvingNested, undefined).pipe(Effect.andThen(Effect.never))
          }
          return Effect.succeed({
            _tag: "Value",
            value: {
              type: "array",
              value: [
                { type: "node", node: { document, binding: "iframe" } },
                { type: "string", value: "iframe-identity" },
                { type: "string", value: "visible" }
              ]
            }
          })
        },
        onEngine: (_document, request) =>
          request.op === "snapshot" ? { _tag: "Snapshot", generation: 1, root: snapshotWithIframe } : undefined
      })
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        yield* h.emit({ _tag: "FrameAdded", frame: child, parent: page.id, page: page.id })
        yield* h.commitNavigation(child, "loaded", childDoc, "https://example.com/child")
        const taking = yield* page.snapshot({ frames: true }).pipe(
          Deadline.within("200 millis"),
          Effect.result,
          Effect.forkScoped
        )
        yield* Deferred.await(resolvingNested)
        yield* h.startNavigation(child, "nav-child", "https://example.com/next")
        yield* TestClock.adjust("250 millis")
        const result = yield* Fiber.join(taking)
        assert(result._tag === "Success", String(result))
        assert.strictEqual(result.success.root.children.length, 1)
      })).pipe(Effect.provide(h.layer), Effect.provideService(BrowserClock.CurrentClock, h.clock))
    }))

  it.effect(
    "releases the input permit and retries when dragTo targets a child iframe that is already navigating",
    () =>
      Effect.gen(function*() {
        const child = Target.NavigableId.make("child")
        const childDoc1 = Target.DocumentId.make("child-doc-1")
        const childDoc2 = Target.DocumentId.make("child-doc-2")
        const checkedTargetFrame = yield* Deferred.make<void>()
        const h = yield* makeHarness({
          contentFrame: () => Deferred.succeed(checkedTargetFrame, undefined).pipe(Effect.as(Option.some(child))),
          onEvaluate: (document, _realm, call) => {
            if (call.functionDeclaration !== Engine.element) return undefined
            return Effect.succeed({
              _tag: "Value",
              value: {
                type: "array",
                value: [
                  { type: "node", node: { document, binding: "iframe" } },
                  { type: "string", value: "iframe-identity" },
                  { type: "string", value: "visible" }
                ]
              }
            })
          },
          onEngine: (_document, request) =>
            request.op === "frame"
              ? {
                _tag: "Frame",
                held: true,
                scrolled: false,
                covered: null,
                scroll: { x: 0, y: 0 },
                matrix: [1, 0, 0, 0, 1, 0, 0, 0, 1],
                viewport: { left: 0, top: 0, right: 100, bottom: 100 }
              }
              : undefined
        })
        yield* Effect.scoped(Effect.gen(function*() {
          const page = yield* Browser.newPage()
          yield* h.emit({ _tag: "FrameAdded", frame: child, parent: page.id, page: page.id })
          yield* h.commitNavigation(child, "loaded", childDoc1, "https://example.com/child")
          yield* h.startNavigation(child, "nav-already", "https://example.com/child-2")
          const drag = yield* page.locator("#source").dragTo(page.frame(page.locator("iframe")).locator("#target"))
            .pipe(
              Deadline.within("5 seconds"),
              Effect.forkScoped
            )
          yield* Deferred.await(checkedTargetFrame)
          const click = yield* page.locator("#other").click().pipe(
            Deadline.within("200 millis"),
            Effect.result,
            Effect.forkScoped
          )
          yield* TestClock.adjust("250 millis")
          const clickResult = yield* Fiber.join(click)
          assert(clickResult._tag === "Success", String(clickResult))
          assert.isUndefined(drag.pollUnsafe())
          yield* h.commitNavigation(
            child,
            "nav-already",
            childDoc2,
            "https://example.com/child-2",
            Option.some(childDoc1)
          )
          yield* Fiber.join(drag)
          assert.include(h.evaluatedDocuments, childDoc2)
        })).pipe(Effect.provide(h.layer), Effect.provideService(BrowserClock.CurrentClock, h.clock))
      })
  )

  it.effect(
    "confirms source guard removal under guardVerdicts before releasing permit for child navigation, and does not stall when parent navigates",
    () =>
      Effect.gen(function*() {
        // Part 1: child target navigates while main-frame source is idle; source guard must finish disarming before permit release
        const child = Target.NavigableId.make("child")
        const translatingTarget = yield* Deferred.make<void>()
        const disarmStarted = yield* Deferred.make<void>()
        const disarmRelease = yield* Deferred.make<void>()
        let disarmCompleted = false
        let frameCalls = 0
        const h1 = yield* makeHarness({
          guardVerdicts: "__strider_guard__",
          contentFrame: () => Effect.succeedSome(child),
          onEvaluate: (document, _realm, call) => {
            if (call.functionDeclaration === Engine.element) {
              return Effect.succeed({
                _tag: "Value",
                value: {
                  type: "array",
                  value: [
                    { type: "node", node: { document, binding: "iframe" } },
                    { type: "string", value: "iframe-identity" },
                    { type: "string", value: "visible" }
                  ]
                }
              })
            }
            if (call.functionDeclaration !== Engine.run) return undefined
            const arg = call.arguments[0]
            if (arg?._tag !== "Value" || arg.value.type !== "string") return undefined
            const request = JSON.parse(arg.value.value) as Engine.Request
            if (request.op === "frame") {
              frameCalls++
              if (frameCalls === 2) {
                return Deferred.succeed(translatingTarget, undefined).pipe(Effect.andThen(Effect.never))
              }
            }
            if (request.op === "disarm") {
              return Deferred.succeed(disarmStarted, undefined).pipe(
                Effect.andThen(Deferred.await(disarmRelease)),
                Effect.andThen(Effect.sync(() => {
                  disarmCompleted = true
                })),
                Effect.as({
                  _tag: "Value" as const,
                  value: { type: "string" as const, value: JSON.stringify({ _tag: "Guarded", blocked: null }) }
                })
              )
            }
            return undefined
          },
          onEngine: (_document, request) =>
            request.op === "frame"
              ? {
                _tag: "Frame",
                held: true,
                scrolled: false,
                covered: null,
                scroll: { x: 0, y: 0 },
                matrix: [1, 0, 0, 0, 1, 0, 0, 0, 1],
                viewport: { left: 0, top: 0, right: 100, bottom: 100 }
              }
              : undefined
        })
        yield* Effect.scoped(Effect.gen(function*() {
          const page = yield* Browser.newPage()
          yield* h1.emit({ _tag: "FrameAdded", frame: child, parent: page.id, page: page.id })
          yield* h1.commitNavigation(child, "loaded", Target.DocumentId.make("child-doc"), "https://example.com/child")
          const drag = yield* page.locator("#source").dragTo(page.frame(page.locator("iframe")).locator("#target"))
            .pipe(
              Deadline.within("5 seconds"),
              Effect.forkScoped
            )
          yield* Deferred.await(translatingTarget)
          yield* h1.startNavigation(child, "nav-child", "https://example.com/next")
          yield* Deferred.await(disarmStarted)
          const click = yield* page.locator("#other").click().pipe(
            Deadline.within("500 millis"),
            Effect.result,
            Effect.forkScoped
          )
          yield* TestClock.adjust("50 millis")
          // Permit must still be held until the non-navigating main-frame source guard finishes disarming
          assert.isFalse(disarmCompleted)
          assert.isUndefined(click.pollUnsafe())
          yield* Deferred.succeed(disarmRelease, undefined)
          const clickResult = yield* Fiber.join(click)
          assert.isTrue(disarmCompleted)
          assert(clickResult._tag === "Success", String(clickResult))
          assert.isUndefined(drag.pollUnsafe())
        })).pipe(Effect.provide(h1.layer), Effect.provideService(BrowserClock.CurrentClock, h1.clock))

        // Part 2: parent frame itself navigates while source disarm hangs (Chromium behavior); must not stall
        const translatingParent = yield* Deferred.make<void>()
        const parentDisarmStarted = yield* Deferred.make<void>()
        let parentFrameCalls = 0
        const h2 = yield* makeHarness({
          guardVerdicts: "__strider_guard__",
          contentFrame: () => Effect.succeedSome(child),
          onEvaluate: (document, _realm, call) => {
            if (call.functionDeclaration === Engine.element) {
              return Effect.succeed({
                _tag: "Value",
                value: {
                  type: "array",
                  value: [
                    { type: "node", node: { document, binding: "iframe" } },
                    { type: "string", value: "iframe-identity" },
                    { type: "string", value: "visible" }
                  ]
                }
              })
            }
            if (call.functionDeclaration !== Engine.run) return undefined
            const arg = call.arguments[0]
            if (arg?._tag !== "Value" || arg.value.type !== "string") return undefined
            const request = JSON.parse(arg.value.value) as Engine.Request
            if (request.op === "frame") {
              parentFrameCalls++
              if (parentFrameCalls === 2) {
                return Deferred.succeed(translatingParent, undefined).pipe(Effect.andThen(Effect.never))
              }
            }
            if (request.op === "disarm") {
              return Deferred.succeed(parentDisarmStarted, undefined).pipe(Effect.andThen(Effect.never))
            }
            return undefined
          },
          onEngine: (_document, request) =>
            request.op === "frame"
              ? {
                _tag: "Frame",
                held: true,
                scrolled: false,
                covered: null,
                scroll: { x: 0, y: 0 },
                matrix: [1, 0, 0, 0, 1, 0, 0, 0, 1],
                viewport: { left: 0, top: 0, right: 100, bottom: 100 }
              }
              : undefined
        })
        yield* Effect.scoped(Effect.gen(function*() {
          const page = yield* Browser.newPage()
          yield* h2.emit({ _tag: "FrameAdded", frame: child, parent: page.id, page: page.id })
          yield* h2.commitNavigation(child, "loaded", Target.DocumentId.make("child-doc"), "https://example.com/child")
          const dragging = yield* page.locator("#source").dragTo(page.frame(page.locator("iframe")).locator("#target"))
            .pipe(
              Deadline.within("200 millis"),
              Effect.flip,
              Effect.forkScoped
            )
          yield* Deferred.await(translatingParent)
          yield* h2.startNavigation(page.id, "nav-parent-guard", "https://example.com/parent-stall")
          yield* Deferred.await(parentDisarmStarted)
          yield* TestClock.adjust("250 millis")
          const error = yield* Fiber.join(dragging)
          assert(Deadline.isTimeout(error), String(error))
          assert.include(error.message, "nav-parent-guard")
          assert.include(error.message, "https://example.com/parent-stall")
        })).pipe(Effect.provide(h2.layer), Effect.provideService(BrowserClock.CurrentClock, h2.clock))
      })
  )

  for (const phase of ["ancestor geometry", "final child action check", "fill guard installation"] as const) {
    it.effect(
      `releases the input permit when a child frame starts navigating during ${phase}`,
      () =>
        Effect.gen(function*() {
          const child = Target.NavigableId.make("child")
          const childDoc1 = Target.DocumentId.make("child-doc-1")
          const childDoc2 = Target.DocumentId.make("child-doc-2")
          const inUnderPermitRound = yield* Deferred.make<void>()
          let frameCalls = 0
          const h = yield* makeHarness({
            ...(phase === "ancestor geometry" ? {} : { guardVerdicts: "__strider_guard__" }),
            contentFrame: () => Effect.succeedSome(child),
            onEvaluate: (document, _realm, call) => {
              if (call.functionDeclaration === Engine.element) {
                return Effect.succeed({
                  _tag: "Value",
                  value: {
                    type: "array",
                    value: [
                      { type: "node", node: { document, binding: "iframe" } },
                      { type: "string", value: "iframe-identity" },
                      { type: "string", value: "visible" }
                    ]
                  }
                })
              }
              if (call.functionDeclaration !== Engine.run) return undefined
              const arg = call.arguments[0]
              if (arg?._tag !== "Value" || arg.value.type !== "string") return undefined
              const request = JSON.parse(arg.value.value) as Engine.Request
              if (request.op === "frame") {
                frameCalls++
                // Calls 1 & 2 are the first round's prepareRound + translate; call 3 is underPermit's round prepareRound
                if (phase === "ancestor geometry" && frameCalls === 3) {
                  return Deferred.succeed(inUnderPermitRound, undefined).pipe(Effect.andThen(Effect.never))
                }
              }
              if (request.op === "fillWatch") return Effect.never
              if (phase === "fill guard installation" && document === childDoc1 && request.op === "fillGuard") {
                return Deferred.succeed(inUnderPermitRound, undefined).pipe(Effect.andThen(Effect.never))
              }
              if (
                phase === "final child action check" && document === childDoc1 && request.op === "act" && request.apply
              ) {
                return Deferred.succeed(inUnderPermitRound, undefined).pipe(Effect.andThen(Effect.never))
              }
              return undefined
            },
            onEngine: (document, request) => {
              if (request.op === "act" && request.action._tag === "Fill") {
                return {
                  _tag: "Ready",
                  element: "<input>",
                  scrolled: false,
                  point: null,
                  draggable: false,
                  checked: null,
                  selected: null,
                  fill: request.apply ? (document === childDoc1 ? "guarded" : "set") : null
                }
              }
              if (request.op === "frameFocus") return { _tag: "FrameFocus", held: true, active: null }
              if (request.op === "fillGuard" || request.op === "fillDisarm") {
                return { _tag: "FillGuard", blocked: null, unsafe: false, accepted: false }
              }
              return request.op === "frame"
                ? {
                  _tag: "Frame",
                  held: true,
                  scrolled: false,
                  covered: null,
                  scroll: { x: 0, y: 0 },
                  matrix: [1, 0, 0, 0, 1, 0, 0, 0, 1],
                  viewport: { left: 0, top: 0, right: 100, bottom: 100 }
                }
                : undefined
            }
          })
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* Browser.newPage()
            yield* h.emit({ _tag: "FrameAdded", frame: child, parent: page.id, page: page.id })
            yield* h.commitNavigation(child, "loaded", childDoc1, "https://example.com/child")
            const target = page.frame(page.locator("iframe")).locator("#target")
            const childAction = yield* (phase === "fill guard installation" ? target.fill("text") : target.click())
              .pipe(
                Deadline.within("5 seconds"),
                Effect.forkScoped
              )
            yield* Deferred.await(inUnderPermitRound)
            yield* h.startNavigation(child, "nav-under-permit", "https://example.com/child-2")
            const mainClick = yield* page.locator("#other").click().pipe(
              Deadline.within("200 millis"),
              Effect.result,
              Effect.forkScoped
            )
            yield* TestClock.adjust("250 millis")
            const mainResult = yield* Fiber.join(mainClick)
            assert(mainResult._tag === "Success", String(mainResult))
            assert.isUndefined(childAction.pollUnsafe())
            yield* h.commitNavigation(
              child,
              "nav-under-permit",
              childDoc2,
              "https://example.com/child-2",
              Option.some(childDoc1)
            )
            yield* Fiber.join(childAction)
            assert.include(h.evaluatedDocuments, childDoc2)
          })).pipe(Effect.provide(h.layer), Effect.provideService(BrowserClock.CurrentClock, h.clock))
        })
    )
  }

  it.effect(
    "omits only a navigating grandchild iframe's contents while retaining the child and sibling grandchild trees in page.snapshot({ frames: true })",
    () =>
      Effect.gen(function*() {
        const child = Target.NavigableId.make("child")
        const grandchildA = Target.NavigableId.make("grandchild-a")
        const grandchildB = Target.NavigableId.make("grandchild-b")
        const childDoc = Target.DocumentId.make("child-doc")
        const gcADoc = Target.DocumentId.make("gc-a-doc")
        const gcBDoc = Target.DocumentId.make("gc-b-doc")
        const snapshottingGcA = yield* Deferred.make<void>()
        let hangGcA = false
        const childSnap: Engine.SnapNode = {
          ref: null,
          role: { _tag: "Aria", role: "document" },
          name: { _tag: "None" },
          states: [],
          validationMessage: null,
          frame: false,
          children: [
            {
              ref: "e1",
              role: { _tag: "Aria", role: "document" },
              name: { _tag: "Accessible", value: "grandchild-a" },
              states: [],
              validationMessage: null,
              frame: true,
              children: []
            },
            {
              ref: "e2",
              role: { _tag: "Aria", role: "document" },
              name: { _tag: "Accessible", value: "grandchild-b" },
              states: [],
              validationMessage: null,
              frame: true,
              children: []
            }
          ]
        }
        const buttonSnap = (label: string): Engine.SnapNode => ({
          ref: null,
          role: { _tag: "Aria", role: "document" },
          name: { _tag: "None" },
          states: [],
          validationMessage: null,
          frame: false,
          children: [{
            ref: "e1",
            role: { _tag: "Aria", role: "button" },
            name: { _tag: "Accessible", value: label },
            states: [],
            validationMessage: null,
            frame: false,
            children: []
          }]
        })
        const h = yield* makeHarness({
          contentFrame: (node) =>
            node.binding === "child"
              ? Effect.succeedSome(child)
              : node.binding === "gc-a"
              ? Effect.succeedSome(grandchildA)
              : node.binding === "gc-b"
              ? Effect.succeedSome(grandchildB)
              : Effect.succeedNone,
          onEvaluate: (document, _realm, call) => {
            if (call.functionDeclaration === Engine.element) {
              const arg = call.arguments[0]
              const parsed = arg?._tag === "Value" && arg.value.type === "string"
                ? JSON.parse(arg.value.value) as { readonly steps: ReadonlyArray<Engine.Step> }
                : undefined
              const refStep = parsed?.steps[0]
              const binding = document === childDoc
                ? refStep?._tag === "Ref" && refStep.ref === "e2" ? "gc-b" : "gc-a"
                : "child"
              return Effect.succeed({
                _tag: "Value",
                value: { type: "node", node: { document, binding } }
              })
            }
            if (call.functionDeclaration === Engine.run && document === gcADoc && hangGcA) {
              const arg = call.arguments[0]
              if (arg?._tag === "Value" && arg.value.type === "string") {
                const request = JSON.parse(arg.value.value) as Engine.Request
                if (request.op === "snapshot") {
                  return Deferred.succeed(snapshottingGcA, undefined).pipe(Effect.andThen(Effect.never))
                }
              }
            }
            return undefined
          },
          onEngine: (document, request) => {
            if (request.op !== "snapshot") return undefined
            if (document === childDoc) return { _tag: "Snapshot", generation: 1, root: childSnap }
            if (document === gcADoc) return { _tag: "Snapshot", generation: 1, root: buttonSnap("from-a") }
            if (document === gcBDoc) return { _tag: "Snapshot", generation: 1, root: buttonSnap("from-b") }
            return { _tag: "Snapshot", generation: 1, root: snapshotWithIframe }
          }
        })
        yield* Effect.scoped(Effect.gen(function*() {
          const page = yield* Browser.newPage()
          yield* h.emit({ _tag: "FrameAdded", frame: child, parent: page.id, page: page.id })
          yield* h.commitNavigation(child, "load-child", childDoc, "https://example.com/child")
          yield* h.emit({ _tag: "FrameAdded", frame: grandchildA, parent: child, page: page.id })
          yield* h.commitNavigation(grandchildA, "load-gca", gcADoc, "https://example.com/gc-a")
          yield* h.emit({ _tag: "FrameAdded", frame: grandchildB, parent: child, page: page.id })
          yield* h.commitNavigation(grandchildB, "load-gcb", gcBDoc, "https://example.com/gc-b")

          // Already navigating grandchildA: omitted while child and grandchildB stay intact
          yield* h.startNavigation(grandchildA, "nav-gca-1", "https://example.com/gc-a-next")
          const snap1 = yield* page.snapshot({ frames: true }).pipe(Deadline.within("200 millis"))
          assert.strictEqual(snap1.root.children.length, 1)
          const childNode1 = snap1.root.children[0]!
          assert.strictEqual(childNode1.children.length, 2)
          assert.strictEqual(childNode1.children[0]!.children.length, 0)
          assert.strictEqual(childNode1.children[1]!.children.length, 1)
          assert.deepStrictEqual(childNode1.children[1]!.children[0]!.name, { _tag: "Accessible", value: "from-b" })
          yield* h.endNavigation("nav-gca-1", { _tag: "NoContent", status: 204, response: Option.none() })

          // Mid-snapshot navigation on grandchildA: only grandchildA's subtree is omitted
          hangGcA = true
          const taking = yield* page.snapshot({ frames: true }).pipe(
            Deadline.within("200 millis"),
            Effect.forkScoped
          )
          yield* Deferred.await(snapshottingGcA)
          yield* h.startNavigation(grandchildA, "nav-gca-2", "https://example.com/gc-a-next-2")
          const snap2 = yield* Fiber.join(taking)
          assert.strictEqual(snap2.root.children.length, 1)
          const childNode2 = snap2.root.children[0]!
          assert.strictEqual(childNode2.children.length, 2)
          assert.strictEqual(childNode2.children[0]!.children.length, 0)
          assert.strictEqual(childNode2.children[1]!.children.length, 1)
          assert.deepStrictEqual(childNode2.children[1]!.children[0]!.name, { _tag: "Accessible", value: "from-b" })
        })).pipe(Effect.provide(h.layer), Effect.provideService(BrowserClock.CurrentClock, h.clock))
      })
  )

  it.effect(
    "releases the input permit via detached disarm when a dragTo source child frame starts navigating while target resolves NotReady",
    () =>
      Effect.gen(function*() {
        const child = Target.NavigableId.make("child")
        const childDoc1 = Target.DocumentId.make("child-doc-1")
        const resolvingTarget = yield* Deferred.make<void>()
        const targetRelease = yield* Deferred.make<void>()
        const disarmStarted = yield* Deferred.make<void>()
        let disarmAnswered = false
        const h = yield* makeHarness({
          guardVerdicts: "__strider_guard__",
          contentFrame: () => Effect.succeedSome(child),
          onEvaluate: (document, _realm, call) => {
            if (call.functionDeclaration === Engine.element) {
              return Effect.succeed({
                _tag: "Value",
                value: {
                  type: "array",
                  value: [
                    { type: "node", node: { document, binding: "iframe" } },
                    { type: "string", value: "iframe-identity" },
                    { type: "string", value: "visible" }
                  ]
                }
              })
            }
            if (call.functionDeclaration !== Engine.run) return undefined
            const arg = call.arguments[0]
            if (arg?._tag !== "Value" || arg.value.type !== "string") return undefined
            const request = JSON.parse(arg.value.value) as Engine.Request
            if (
              request.op === "act" &&
              request.steps[0]?._tag === "Css" &&
              request.steps[0].selector === "#target"
            ) {
              return Deferred.succeed(resolvingTarget, undefined).pipe(
                Effect.andThen(Deferred.await(targetRelease)),
                Effect.as({
                  _tag: "Value" as const,
                  value: {
                    type: "string" as const,
                    value: JSON.stringify({
                      _tag: "NotReady",
                      reason: { _tag: "NoMatch" },
                      history: [{ _tag: "NoMatch" }],
                      scrolled: false,
                      checked: true
                    })
                  }
                })
              )
            }
            if (request.op === "disarm" && document === childDoc1) {
              return Deferred.succeed(disarmStarted, undefined).pipe(
                Effect.andThen(Effect.never),
                Effect.map((never) => {
                  disarmAnswered = true
                  return never
                })
              )
            }
            return undefined
          },
          onEngine: (_document, request) =>
            request.op === "frame"
              ? {
                _tag: "Frame",
                held: true,
                scrolled: false,
                covered: null,
                scroll: { x: 0, y: 0 },
                matrix: [1, 0, 0, 0, 1, 0, 0, 0, 1],
                viewport: { left: 0, top: 0, right: 100, bottom: 100 }
              }
              : undefined
        })
        yield* Effect.scoped(Effect.gen(function*() {
          const page = yield* Browser.newPage()
          yield* h.emit({ _tag: "FrameAdded", frame: child, parent: page.id, page: page.id })
          yield* h.commitNavigation(child, "loaded", childDoc1, "https://example.com/child")
          const drag = yield* page.frame(page.locator("iframe")).locator("#source").dragTo(page.locator("#target"))
            .pipe(
              Deadline.within("5 seconds"),
              Effect.forkScoped
            )
          yield* Deferred.await(resolvingTarget)
          yield* h.startNavigation(child, "nav-source-not-ready", "https://example.com/child-2")
          yield* Deferred.succeed(targetRelease, undefined)
          yield* Deferred.await(disarmStarted)
          const click = yield* page.locator("#other").click().pipe(
            Deadline.within("200 millis"),
            Effect.result,
            Effect.forkScoped
          )
          yield* TestClock.adjust("50 millis")
          const earlyClick = click.pollUnsafe()
          yield* TestClock.adjust("200 millis")
          const clickResult = yield* Fiber.join(click)
          assert.isDefined(earlyClick, "main-frame click should finish promptly before its deadline")
          assert(clickResult._tag === "Success", String(clickResult))
          assert.isFalse(disarmAnswered)
          assert.isUndefined(drag.pollUnsafe())
          assert.isTrue((yield* Handles.page(page).entry.state.get).navigating.some((n) => n.frame === child))
        })).pipe(Effect.provide(h.layer), Effect.provideService(BrowserClock.CurrentClock, h.clock))
      })
  )

  it.effect(
    "disarms ancestor fill guard before releasing the input permit when a child frame starts navigating during fill guard installation",
    () =>
      Effect.gen(function*() {
        const child = Target.NavigableId.make("child")
        const childDoc1 = Target.DocumentId.make("child-doc-1")
        const childDoc2 = Target.DocumentId.make("child-doc-2")
        const inChildFillGuard = yield* Deferred.make<void>()
        const mainDisarmStarted = yield* Deferred.make<void>()
        const mainDisarmRelease = yield* Deferred.make<void>()
        const childDisarmStarted = yield* Deferred.make<void>()
        let mainFillGuardToken: string | undefined
        let mainFillDisarmToken: string | undefined
        let mainDisarmCompleted = false
        let childFillGuardAnswered = false
        let childFillDisarmAnswered = false
        let mainClickSawDisarmedAncestor = false
        const h = yield* makeHarness({
          guardVerdicts: "__strider_guard__",
          contentFrame: () => Effect.succeedSome(child),
          onEvaluate: (document, _realm, call) => {
            if (call.functionDeclaration === Engine.element) {
              return Effect.succeed({
                _tag: "Value",
                value: {
                  type: "array",
                  value: [
                    { type: "node", node: { document, binding: "iframe" } },
                    { type: "string", value: "iframe-identity" },
                    { type: "string", value: "visible" }
                  ]
                }
              })
            }
            if (call.functionDeclaration !== Engine.run) return undefined
            const arg = call.arguments[0]
            if (arg?._tag !== "Value" || arg.value.type !== "string") return undefined
            const request = JSON.parse(arg.value.value) as Engine.Request
            if (request.op === "fillWatch") return Effect.never
            if (request.op === "fillGuard") {
              if (document === childDoc1) {
                assert.isFalse(request.ancestor)
                assert.strictEqual(request.guard, mainFillGuardToken)
                return Deferred.succeed(inChildFillGuard, undefined).pipe(
                  Effect.andThen(Effect.never),
                  Effect.map((never) => {
                    childFillGuardAnswered = true
                    return never
                  })
                )
              }
              if (document !== childDoc2) {
                assert.isTrue(request.ancestor)
                assert.isString(request.guard)
                mainFillGuardToken = request.guard
              }
            }
            if (request.op === "fillDisarm") {
              if (document === childDoc1) {
                assert.strictEqual(request.guard, mainFillGuardToken)
                return Deferred.succeed(childDisarmStarted, undefined).pipe(
                  Effect.andThen(Effect.never),
                  Effect.map((never) => {
                    childFillDisarmAnswered = true
                    return never
                  })
                )
              }
              if (document !== childDoc2) {
                mainFillDisarmToken = request.guard
                return Deferred.succeed(mainDisarmStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(mainDisarmRelease)),
                  Effect.andThen(Effect.sync(() => {
                    mainDisarmCompleted = true
                  })),
                  Effect.as({
                    _tag: "Value" as const,
                    value: {
                      type: "string" as const,
                      value: JSON.stringify({ _tag: "FillGuard", blocked: null, unsafe: false, accepted: false })
                    }
                  })
                )
              }
            }
            if (
              request.op === "act" &&
              request.apply &&
              request.steps[0]?._tag === "Css" &&
              request.steps[0].selector === "#other"
            ) {
              mainClickSawDisarmedAncestor = mainDisarmCompleted
            }
            return undefined
          },
          onEngine: (document, request) => {
            if (request.op === "act" && request.action._tag === "Fill") {
              return {
                _tag: "Ready",
                element: "<input>",
                scrolled: false,
                point: null,
                draggable: false,
                checked: null,
                selected: null,
                fill: request.apply ? (document === childDoc1 ? "guarded" : "set") : null
              }
            }
            if (request.op === "frameFocus") return { _tag: "FrameFocus", held: true, active: null }
            if (request.op === "fillGuard" || request.op === "fillDisarm") {
              return { _tag: "FillGuard", blocked: null, unsafe: false, accepted: false, held: true }
            }
            return request.op === "frame"
              ? {
                _tag: "Frame",
                held: true,
                scrolled: false,
                covered: null,
                scroll: { x: 0, y: 0 },
                matrix: [1, 0, 0, 0, 1, 0, 0, 0, 1],
                viewport: { left: 0, top: 0, right: 100, bottom: 100 }
              }
              : undefined
          }
        })
        yield* Effect.scoped(Effect.gen(function*() {
          const page = yield* Browser.newPage()
          yield* h.emit({ _tag: "FrameAdded", frame: child, parent: page.id, page: page.id })
          yield* h.commitNavigation(child, "loaded", childDoc1, "https://example.com/child")
          const childFill = yield* page.frame(page.locator("iframe")).locator("#target").fill("text").pipe(
            Deadline.within("5 seconds"),
            Effect.forkScoped
          )
          yield* Deferred.await(inChildFillGuard)
          yield* h.startNavigation(child, "nav-fill-ancestor", "https://example.com/child-2")
          yield* Deferred.await(mainDisarmStarted)
          const mainClick = yield* page.locator("#other").click().pipe(
            Deadline.within("500 millis"),
            Effect.result,
            Effect.forkScoped
          )
          yield* TestClock.adjust("50 millis")
          assert.isFalse(mainDisarmCompleted)
          assert.isUndefined(mainClick.pollUnsafe())
          yield* Deferred.succeed(mainDisarmRelease, undefined)
          yield* Deferred.await(childDisarmStarted)
          const mainResult = yield* Fiber.join(mainClick)
          assert(mainResult._tag === "Success", String(mainResult))
          assert.isTrue(mainDisarmCompleted)
          assert.isTrue(mainClickSawDisarmedAncestor)
          assert.isDefined(mainFillGuardToken)
          assert.strictEqual(mainFillDisarmToken, mainFillGuardToken)
          assert.isFalse(childFillGuardAnswered)
          assert.isFalse(childFillDisarmAnswered)
          assert.isUndefined(childFill.pollUnsafe())
          yield* h.commitNavigation(
            child,
            "nav-fill-ancestor",
            childDoc2,
            "https://example.com/child-2",
            Option.some(childDoc1)
          )
          yield* Fiber.join(childFill)
          assert.include(h.evaluatedDocuments, childDoc2)
        })).pipe(Effect.provide(h.layer), Effect.provideService(BrowserClock.CurrentClock, h.clock))
      })
  )

  it.effect(
    "releases the input permit on the cooperative path when a child frame starts navigating during the final action check",
    () =>
      Effect.gen(function*() {
        const child = Target.NavigableId.make("child")
        const childDoc1 = Target.DocumentId.make("child-doc-1")
        const childDoc2 = Target.DocumentId.make("child-doc-2")
        const inCooperativeApply = yield* Deferred.make<void>()
        const sessions = new Map<string, { readonly document: Target.DocumentId; readonly apply: boolean }>()
        let completedOnChildDoc2 = false
        const h = yield* makeHarness({
          guardVerdicts: "__strider_guard__",
          contentFrame: () => Effect.succeedSome(child),
          onEvaluate: (document, _realm, call) => {
            if (call.functionDeclaration === Engine.element) {
              return Effect.succeed({
                _tag: "Value",
                value: {
                  type: "array",
                  value: [
                    { type: "node", node: { document, binding: "iframe" } },
                    { type: "string", value: "iframe-identity" },
                    { type: "string", value: "visible" }
                  ]
                }
              })
            }
            if (call.functionDeclaration === Engine.cooperate) {
              const arg = call.arguments[0]
              if (arg?._tag !== "Value" || arg.value.type !== "string") return undefined
              const command = JSON.parse(arg.value.value) as Engine.CooperativeCommand
              if (command.command === "start") {
                const apply = command.request.op === "act" && command.request.apply === true
                sessions.set(command.session, { document, apply })
                return Effect.succeed({
                  _tag: "Value",
                  value: {
                    type: "string",
                    value: JSON.stringify({
                      _tag: "Check",
                      token: command.session,
                      final: command.final || apply
                    })
                  }
                })
              }
              if (command.command === "resume") {
                const session = sessions.get(command.session)
                if (session?.document === childDoc1 && session.apply) {
                  return Deferred.succeed(inCooperativeApply, undefined).pipe(Effect.andThen(Effect.never))
                }
                if (session?.document === childDoc2 && session.apply) {
                  completedOnChildDoc2 = true
                }
                return Effect.succeed({
                  _tag: "Value",
                  value: {
                    type: "string",
                    value: JSON.stringify({
                      _tag: "Done",
                      response: {
                        _tag: "Ready",
                        element: "<button>",
                        scrolled: false,
                        point: { x: 10, y: 10 },
                        draggable: false,
                        checked: null,
                        fill: null,
                        selected: null,
                        box: { rect: { x: 0, y: 0, width: 100, height: 100 }, scroll: { x: 0, y: 0 } }
                      }
                    })
                  }
                })
              }
              if (command.command === "cancel") {
                return document === childDoc1
                  ? Effect.never
                  : Effect.succeed({
                    _tag: "Value",
                    value: { type: "string", value: JSON.stringify({ _tag: "Disposed" }) }
                  })
              }
              return undefined
            }
            if (call.functionDeclaration === Engine.run) {
              const arg = call.arguments[0]
              if (arg?._tag !== "Value" || arg.value.type !== "string") return undefined
              const request = JSON.parse(arg.value.value) as Engine.Request
              if (request.op === "disarm" && document === childDoc1) return Effect.never
            }
            return undefined
          },
          onEngine: (_document, request) => {
            if (request.op === "visible") return { _tag: "Visible", count: 0, visible: false }
            if (request.op === "frame") {
              return {
                _tag: "Frame",
                held: true,
                scrolled: false,
                covered: null,
                scroll: { x: 0, y: 0 },
                matrix: [1, 0, 0, 0, 1, 0, 0, 0, 1],
                viewport: { left: 0, top: 0, right: 100, bottom: 100 }
              }
            }
            return undefined
          }
        })
        yield* Effect.scoped(Effect.gen(function*() {
          const page = yield* Browser.newPage()
          yield* h.emit({ _tag: "FrameAdded", frame: child, parent: page.id, page: page.id })
          yield* h.commitNavigation(child, "loaded", childDoc1, "https://example.com/child")
          yield* page.addLocatorHandler(page.locator("#overlay"), () => Effect.void)
          const childClick = yield* page.frame(page.locator("iframe")).locator("#target").click().pipe(
            Deadline.within("5 seconds"),
            Effect.forkScoped
          )
          yield* Deferred.await(inCooperativeApply)
          yield* h.startNavigation(child, "nav-coop", "https://example.com/child-2")
          const mainClick = yield* page.locator("#other").click().pipe(
            Deadline.within("200 millis"),
            Effect.result,
            Effect.forkScoped
          )
          yield* TestClock.adjust("250 millis")
          const mainResult = yield* Fiber.join(mainClick)
          assert(mainResult._tag === "Success", String(mainResult))
          assert.isUndefined(childClick.pollUnsafe())
          yield* h.commitNavigation(
            child,
            "nav-coop",
            childDoc2,
            "https://example.com/child-2",
            Option.some(childDoc1)
          )
          yield* Fiber.join(childClick)
          assert.isTrue(completedOnChildDoc2)
        })).pipe(Effect.provide(h.layer), Effect.provideService(BrowserClock.CurrentClock, h.clock))
      })
  )

  it.effect(
    "disarms an interrupted guarded Point applying round with its unique guard id when a navigation ends without committing",
    () =>
      Effect.gen(function*() {
        const child = Target.NavigableId.make("child")
        const childDoc1 = Target.DocumentId.make("child-doc-1")
        const inApplyRound = yield* Deferred.make<void>()
        const disarmReceived = yield* Deferred.make<string>()
        const armedGuardIds: Array<string> = []
        const disarmedGuardIds: Array<string> = []
        let interruptedOnce = false
        const h = yield* makeHarness({
          contentFrame: () => Effect.succeedSome(child),
          onEvaluate: (document, _realm, call) => {
            if (call.functionDeclaration === Engine.element) {
              return Effect.succeed({
                _tag: "Value",
                value: {
                  type: "array",
                  value: [
                    { type: "node", node: { document, binding: "iframe" } },
                    { type: "string", value: "iframe-identity" },
                    { type: "string", value: "visible" }
                  ]
                }
              })
            }
            if (call.functionDeclaration !== Engine.run) return undefined
            const arg = call.arguments[0]
            if (arg?._tag !== "Value" || arg.value.type !== "string") return undefined
            const request = JSON.parse(arg.value.value) as Engine.Request
            if (
              document === childDoc1 &&
              request.op === "act" &&
              request.apply &&
              request.action._tag === "Point" &&
              request.action.guard
            ) {
              assert(typeof request.action.guardId === "string")
              armedGuardIds.push(request.action.guardId)
              if (!interruptedOnce) {
                interruptedOnce = true
                return Deferred.succeed(inApplyRound, undefined).pipe(Effect.andThen(Effect.never))
              }
            }
            if (document === childDoc1 && request.op === "disarm") {
              disarmedGuardIds.push(request.guard)
              return Deferred.succeed(disarmReceived, request.guard).pipe(
                Effect.as({
                  _tag: "Value" as const,
                  value: { type: "string" as const, value: JSON.stringify({ _tag: "Guarded", blocked: null }) }
                })
              )
            }
            return undefined
          },
          onEngine: (_document, request) =>
            request.op === "frame"
              ? {
                _tag: "Frame",
                held: true,
                scrolled: false,
                covered: null,
                scroll: { x: 0, y: 0 },
                matrix: [1, 0, 0, 0, 1, 0, 0, 0, 1],
                viewport: { left: 0, top: 0, right: 100, bottom: 100 }
              }
              : undefined
        })
        yield* Effect.scoped(Effect.gen(function*() {
          const page = yield* Browser.newPage()
          yield* h.emit({ _tag: "FrameAdded", frame: child, parent: page.id, page: page.id })
          yield* h.commitNavigation(child, "loaded", childDoc1, "https://example.com/child")
          const childClick = yield* page.frame(page.locator("iframe")).locator("#target").click().pipe(
            Deadline.within("5 seconds"),
            Effect.forkScoped
          )
          yield* Deferred.await(inApplyRound)
          assert.lengthOf(armedGuardIds, 1)
          const firstGuardId = armedGuardIds[0]!
          yield* h.startNavigation(child, "nav-204", "https://example.com/no-content")
          const disarmedGuard = yield* Deferred.await(disarmReceived)
          assert.strictEqual(disarmedGuard, firstGuardId)
          yield* h.endNavigation("nav-204", { _tag: "NoContent", status: 204, response: Option.none() })
          yield* Fiber.join(childClick)
          assert.lengthOf(armedGuardIds, 2)
          assert.notStrictEqual(armedGuardIds[1], firstGuardId)
          assert.include(disarmedGuardIds, firstGuardId)
          assert.include(disarmedGuardIds, armedGuardIds[1]!)
        })).pipe(Effect.provide(h.layer), Effect.provideService(BrowserClock.CurrentClock, h.clock))
      })
  )

  it.effect(
    "releases the input permit during dispatchEvent on a navigating child iframe and dispatches once it commits",
    () =>
      Effect.gen(function*() {
        const child = Target.NavigableId.make("child")
        const childDoc1 = Target.DocumentId.make("child-doc-1")
        const childDoc2 = Target.DocumentId.make("child-doc-2")
        const inChildElement = yield* Deferred.make<void>()
        const dispatchedDocs: Array<Target.DocumentId> = []
        const h = yield* makeHarness({
          contentFrame: () => Effect.succeedSome(child),
          onEvaluate: (document, _realm, call) => {
            if (call.functionDeclaration === Engine.element) {
              if (document === childDoc1) {
                return Deferred.succeed(inChildElement, undefined).pipe(Effect.andThen(Effect.never))
              }
              if (document === childDoc2) {
                return Effect.succeed({
                  _tag: "Value",
                  value: { type: "node", node: { document: childDoc2, binding: "target-2" } }
                })
              }
              return Effect.succeed({
                _tag: "Value",
                value: {
                  type: "array",
                  value: [
                    { type: "node", node: { document, binding: "iframe" } },
                    { type: "string", value: "iframe-identity" },
                    { type: "string", value: "visible" }
                  ]
                }
              })
            }
            if (call.functionDeclaration.includes("element.dispatchEvent")) {
              dispatchedDocs.push(document)
              return Effect.succeed({ _tag: "Value", value: { type: "string", value: "sent" } })
            }
            return undefined
          }
        })
        yield* Effect.scoped(Effect.gen(function*() {
          const page = yield* Browser.newPage()
          yield* h.emit({ _tag: "FrameAdded", frame: child, parent: page.id, page: page.id })
          yield* h.commitNavigation(child, "loaded", childDoc1, "https://example.com/child")
          const dispatch = yield* page.frame(page.locator("iframe")).locator("#target").dispatchEvent("click").pipe(
            Deadline.within("5 seconds"),
            Effect.forkScoped
          )
          yield* Deferred.await(inChildElement)
          yield* h.startNavigation(child, "nav-dispatch", "https://example.com/child-2")
          const mainClick = yield* page.locator("#other").click().pipe(
            Deadline.within("200 millis"),
            Effect.result,
            Effect.forkScoped
          )
          yield* TestClock.adjust("250 millis")
          const mainResult = yield* Fiber.join(mainClick)
          assert(mainResult._tag === "Success", String(mainResult))
          assert.isUndefined(dispatch.pollUnsafe())
          assert.deepStrictEqual(dispatchedDocs, [])
          yield* h.commitNavigation(
            child,
            "nav-dispatch",
            childDoc2,
            "https://example.com/child-2",
            Option.some(childDoc1)
          )
          yield* Fiber.join(dispatch)
          assert.deepStrictEqual(dispatchedDocs, [childDoc2])
        })).pipe(Effect.provide(h.layer), Effect.provideService(BrowserClock.CurrentClock, h.clock))
      })
  )

  const frameElement = (document: Target.DocumentId) =>
    Effect.succeed(
      {
        _tag: "Value",
        value: {
          type: "array",
          value: [
            { type: "node", node: { document, binding: "iframe" } },
            { type: "string", value: "identity" },
            { type: "string", value: "visible" }
          ]
        }
      } as const
    )
  const frameGeometry = {
    _tag: "Frame",
    held: true,
    scrolled: false,
    covered: null,
    scroll: { x: 0, y: 0 },
    matrix: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    viewport: { left: 0, top: 0, right: 100, bottom: 100 }
  } as const

  it.effect("holds page input until the source guard comes off after a drag destination frame is lost", () =>
    Effect.gen(function*() {
      const child = Target.NavigableId.make("child")
      const childDoc = Target.DocumentId.make("child-doc")
      const removing = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      let inputSent = false
      const h = yield* makeHarness({
        contentFrame: () => Effect.succeedSome(child),
        onEngine: (_document, request) => request.op === "frame" ? frameGeometry : undefined,
        onInput: () =>
          Effect.sync(() => {
            inputSent = true
          }),
        onEvaluate: (document, _realm, call) => {
          if (call.functionDeclaration === Engine.element) return frameElement(document)
          if (call.functionDeclaration !== Engine.run) return undefined
          const arg = call.arguments[0]
          if (arg?._tag !== "Value" || arg.value.type !== "string") return undefined
          const request = JSON.parse(arg.value.value) as Engine.Request
          if (document === childDoc && request.op === "act") {
            return Effect.fail(
              new Adapter.AdapterError({
                reason: { _tag: "Gone", target: { _tag: "Frame", id: child }, reason: new Target.FrameDetached({}) }
              })
            )
          }
          if (request.op === "disarm") {
            return Deferred.succeed(removing, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.as({
                _tag: "Value" as const,
                value: { type: "string" as const, value: JSON.stringify({ _tag: "Guarded", blocked: null }) }
              })
            )
          }
          return undefined
        }
      })
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        yield* h.emit({ _tag: "FrameAdded", frame: child, parent: page.id, page: page.id })
        yield* h.commitNavigation(child, "loaded", childDoc, "https://example.com/child")
        const target = page.frame(page.locator("iframe")).locator("#target")
        const drag = yield* page.locator("#source").dragTo(target).pipe(Effect.flip, Effect.forkScoped)
        yield* Deferred.await(removing)
        const click = yield* page.locator("#other").click({ checks: { receivesPointer: false } }).pipe(
          Effect.forkScoped
        )
        yield* TestClock.adjust("10 millis")
        const sentWhileArmed = inputSent
        yield* Deferred.succeed(release, undefined)
        const error = yield* Fiber.join(drag)
        assert.strictEqual(error._tag, "TargetGone")
        yield* Fiber.join(click)
        assert.isFalse(sentWhileArmed, "the next click was dispatched while the source guard was still armed")
      })).pipe(Effect.provide(h.layer), Effect.provideService(BrowserClock.CurrentClock, h.clock))
    }))

  for (const action of ["focus", "ancestor fill guard", "setInputFiles", "drop"] as const) {
    it.effect(`allows main-frame input during child navigation while ${action} is preparing input`, () =>
      Effect.gen(function*() {
        const child = Target.NavigableId.make("child")
        const outgoing = Target.DocumentId.make("outgoing")
        const preparing = yield* Deferred.make<void>()
        const stall = Deferred.succeed(preparing, undefined).pipe(Effect.andThen(Effect.never))
        const h = yield* makeHarness({
          contentFrame: () => Effect.succeedSome(child),
          onEvaluate: (document, _realm, call) => {
            const arg = call.arguments[0]
            if (
              call.functionDeclaration === Engine.element && arg?._tag === "Value" &&
              arg.value.type === "string" && JSON.parse(arg.value.value).frame === true
            ) {
              return frameElement(document)
            }
            if (call.functionDeclaration === Engine.run && arg?._tag === "Value" && arg.value.type === "string") {
              const request = JSON.parse(arg.value.value) as Engine.Request
              if (request.op === "fillGuard" && request.ancestor) return stall
              if (request.op === "fillWatch") return Effect.never
            }
            if (call.functionDeclaration === Engine.cooperate) {
              if (arg?._tag !== "Value" || arg.value.type !== "string") return undefined
              const cmd = JSON.parse(arg.value.value) as Engine.CooperativeCommand
              if (cmd.command === "start" && cmd.final && document === outgoing) return stall
              const response: Engine.CooperativeResponse = cmd.command === "start"
                ? { _tag: "Check", token: cmd.session, final: cmd.final === true }
                : cmd.command === "resume"
                ? {
                  _tag: "Done",
                  response: {
                    _tag: "Ready",
                    element: "<input>",
                    scrolled: false,
                    point: null,
                    draggable: false,
                    checked: null,
                    fill: null,
                    selected: null,
                    box: { rect: { x: 0, y: 0, width: 100, height: 100 }, scroll: { x: 0, y: 0 } }
                  }
                }
                : { _tag: "Disposed" }
              return Effect.succeed({ _tag: "Value", value: { type: "string", value: JSON.stringify(response) } })
            }
            if (call.functionDeclaration.includes("element.dispatchEvent")) {
              return Effect.succeed({ _tag: "Value", value: { type: "string", value: "sent" } })
            }
            if (call.result === "handle") {
              return Effect.succeed({
                _tag: "Value",
                value: { type: "object", handle: "collector" as Adapter.HandleId }
              })
            }
            if (document === outgoing && call.functionDeclaration.includes("function appendChunk")) return stall
            return undefined
          },
          onEngine: (_document, request) => {
            if (request.op === "visible") return { _tag: "Visible", count: 0, visible: false }
            if (request.op === "frame") return frameGeometry
            if (request.op === "frameFocus") return { _tag: "FrameFocus", held: true, active: null }
            if (request.op === "fillDisarm") return { _tag: "FillGuard", blocked: null, unsafe: false, accepted: false }
            if (request.op === "act" && request.action._tag === "Fill") {
              return {
                _tag: "Ready",
                element: "<input>",
                scrolled: false,
                point: null,
                draggable: false,
                checked: null,
                fill: request.apply ? "guarded" : null,
                selected: null,
                box: { rect: { x: 0, y: 0, width: 100, height: 100 }, scroll: { x: 0, y: 0 } }
              }
            }
            return undefined
          }
        })
        yield* Effect.scoped(Effect.gen(function*() {
          const page = yield* Browser.newPage()
          yield* h.emit({ _tag: "FrameAdded", frame: child, parent: page.id, page: page.id })
          yield* h.commitNavigation(child, "loaded", outgoing, "https://example.com/child")
          if (action === "focus") yield* page.addLocatorHandler(page.locator("#overlay"), () => Effect.void)
          const target = page.frame(page.locator("iframe")).locator("input")
          const file = FileInput.bytes("file.bin", "application/octet-stream", new Uint8Array(65_537))
          yield* page.locator("#other").dispatchEvent("click")
          const operation = action === "focus" ?
            target.focus()
            : action === "ancestor fill guard" ?
            target.fill("text")
            : action === "drop"
            ? target.drop({ files: file })
            : target.setInputFiles(file)
          const childAction = yield* operation.pipe(Deadline.within("5 seconds"), Effect.forkScoped)
          yield* Deferred.await(preparing)
          yield* h.startNavigation(child, "pending", "https://example.com/next")
          const main = yield* page.locator("#other").dispatchEvent("click").pipe(
            Deadline.within("200 millis"),
            Effect.result,
            Effect.forkScoped
          )
          yield* TestClock.adjust("250 millis")
          assert.isUndefined(childAction.pollUnsafe())
          const result = yield* Fiber.join(main)
          assert.strictEqual(result._tag, "Success", String(result))
        })).pipe(Effect.provide(h.layer), Effect.provideService(BrowserClock.CurrentClock, h.clock))
      }))
  }

  it.effect("removes the child's pointer guard when interrupted during the final ancestor hit test", () =>
    Effect.gen(function*() {
      const child = Target.NavigableId.make("child")
      const translating = yield* Deferred.make<void>()
      let armed: string | undefined
      const disarmed: Array<string> = []
      const h = yield* makeHarness({
        contentFrame: () => Effect.succeedSome(child),
        onEvaluate: (document, _realm, call) => {
          if (call.functionDeclaration === Engine.element) return frameElement(document)
          const arg = call.arguments[0]
          if (call.functionDeclaration !== Engine.run || arg?._tag !== "Value" || arg.value.type !== "string") {
            return undefined
          }
          const request = JSON.parse(arg.value.value) as Engine.Request
          if (request.op === "act" && request.apply && request.action._tag === "Point") armed = request.action.guardId
          if (request.op === "frame" && armed !== undefined && request.point !== null) {
            return Deferred.succeed(translating, undefined).pipe(Effect.andThen(Effect.never))
          }
          if (request.op === "disarm") disarmed.push(request.guard)
          return undefined
        },
        onEngine: (_document, request) => request.op === "frame" ? frameGeometry : undefined
      })
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        yield* h.emit({ _tag: "FrameAdded", frame: child, parent: page.id, page: page.id })
        yield* h.commitNavigation(child, "loaded", "child-document", "https://example.com/child")
        const click = yield* page.frame(page.locator("iframe")).locator("#target").click().pipe(Effect.forkScoped)
        yield* Deferred.await(translating)
        yield* Fiber.interrupt(click)
        yield* TestClock.adjust(0)
        assert.isString(armed)
        assert.deepStrictEqual(disarmed, [armed])
      })).pipe(Effect.provide(h.layer), Effect.provideService(BrowserClock.CurrentClock, h.clock))
    }))

  it.effect(
    "interrupted guardFill during child navigation disarms the non-navigating ancestor without wedging main-frame input",
    () =>
      Effect.gen(function*() {
        const child = Target.NavigableId.make("child")
        const outgoing = Target.DocumentId.make("outgoing")
        const sending = yield* Deferred.make<void>()
        const ancestorDisarmed: Array<string> = []
        let childDisarmStarted = false
        const h = yield* makeHarness({
          contentFrame: () => Effect.succeedSome(child),
          onInput: () => Deferred.succeed(sending, undefined).pipe(Effect.andThen(Effect.never)),
          onEvaluate: (document, _realm, call) => {
            const arg = call.arguments[0]
            if (
              call.functionDeclaration === Engine.element && arg?._tag === "Value" &&
              arg.value.type === "string" && JSON.parse(arg.value.value).frame === true
            ) {
              return frameElement(document)
            }
            if (call.functionDeclaration === Engine.run && arg?._tag === "Value" && arg.value.type === "string") {
              const request = JSON.parse(arg.value.value) as Engine.Request
              if (request.op === "fillWatch") return Effect.never
              if (request.op === "fillDisarm") {
                if (document === outgoing) {
                  childDisarmStarted = true
                  return Effect.never
                }
                if (request.guard !== undefined) ancestorDisarmed.push(request.guard)
                return Effect.succeed({
                  _tag: "Value",
                  value: {
                    type: "string",
                    value: JSON.stringify({ _tag: "FillGuard", blocked: null, unsafe: false, accepted: false })
                  }
                })
              }
            }
            if (call.functionDeclaration.includes("element.dispatchEvent")) {
              return Effect.succeed({ _tag: "Value", value: { type: "string", value: "sent" } })
            }
            return undefined
          },
          onEngine: (_document, request) => {
            if (request.op === "frame") return frameGeometry
            if (request.op === "frameFocus") return { _tag: "FrameFocus", held: true, active: null }
            if (request.op === "fillGuard") {
              return { _tag: "FillGuard", blocked: null, unsafe: false, accepted: false, held: true }
            }
            if (request.op === "act" && request.action._tag === "Fill") {
              return {
                _tag: "Ready",
                element: "<input>",
                scrolled: false,
                point: null,
                draggable: false,
                checked: null,
                fill: request.apply ? "guarded" : null,
                selected: null,
                box: { rect: { x: 0, y: 0, width: 100, height: 100 }, scroll: { x: 0, y: 0 } }
              }
            }
            return undefined
          }
        })
        yield* Effect.scoped(Effect.gen(function*() {
          const page = yield* Browser.newPage()
          yield* h.emit({ _tag: "FrameAdded", frame: child, parent: page.id, page: page.id })
          yield* h.commitNavigation(child, "loaded", outgoing, "https://example.com/child")
          const target = page.frame(page.locator("iframe")).locator("input")
          const childFill = yield* target.fill("text").pipe(Deadline.within("5 seconds"), Effect.forkScoped)
          yield* Deferred.await(sending)
          yield* h.startNavigation(child, "pending", "https://example.com/next")
          yield* Fiber.interrupt(childFill)
          yield* TestClock.adjust(0)
          assert.strictEqual(ancestorDisarmed.length, 1)
          assert.isTrue(childDisarmStarted)
          const main = yield* page.locator("#other").dispatchEvent("click").pipe(
            Deadline.within("200 millis"),
            Effect.result,
            Effect.forkScoped
          )
          yield* TestClock.adjust("250 millis")
          const result = yield* Fiber.join(main)
          assert.strictEqual(result._tag, "Success", String(result))
        })).pipe(Effect.provide(h.layer), Effect.provideService(BrowserClock.CurrentClock, h.clock))
      })
  )

  for (const action of ["setInputFiles", "drop"] as const) {
    it.effect(`allows main-frame input during child navigation while ${action} is acquiring its collector`, () =>
      Effect.gen(function*() {
        const child = Target.NavigableId.make("child")
        const outgoing = Target.DocumentId.make("outgoing")
        const preparing = yield* Deferred.make<void>()
        const stall = Deferred.succeed(preparing, undefined).pipe(Effect.andThen(Effect.never))
        const h = yield* makeHarness({
          contentFrame: () => Effect.succeedSome(child),
          onEvaluate: (document, _realm, call) => {
            const arg = call.arguments[0]
            if (
              call.functionDeclaration === Engine.element && arg?._tag === "Value" &&
              arg.value.type === "string" && JSON.parse(arg.value.value).frame === true
            ) {
              return frameElement(document)
            }
            if (call.functionDeclaration.includes("element.dispatchEvent")) {
              return Effect.succeed({ _tag: "Value", value: { type: "string", value: "sent" } })
            }
            if (
              document === outgoing &&
              (call.functionDeclaration.includes("function beginUpload") ||
                call.functionDeclaration.includes("function beginDrop"))
            ) {
              return stall
            }
            return undefined
          },
          onEngine: (_document, request) => request.op === "frame" ? frameGeometry : undefined
        })
        yield* Effect.scoped(Effect.gen(function*() {
          const page = yield* Browser.newPage()
          yield* h.emit({ _tag: "FrameAdded", frame: child, parent: page.id, page: page.id })
          yield* h.commitNavigation(child, "loaded", outgoing, "https://example.com/child")
          const target = page.frame(page.locator("iframe")).locator("input")
          const file = FileInput.bytes("file.bin", "application/octet-stream", new Uint8Array(65_537))
          yield* page.locator("#other").dispatchEvent("click")
          const operation = action === "drop" ? target.drop({ files: file }) : target.setInputFiles(file)
          const childAction = yield* operation.pipe(Deadline.within("5 seconds"), Effect.forkScoped)
          yield* Deferred.await(preparing)
          yield* h.startNavigation(child, "pending", "https://example.com/next")
          const main = yield* page.locator("#other").dispatchEvent("click").pipe(
            Deadline.within("200 millis"),
            Effect.result,
            Effect.forkScoped
          )
          yield* TestClock.adjust("250 millis")
          assert.isUndefined(childAction.pollUnsafe())
          const result = yield* Fiber.join(main)
          assert.strictEqual(result._tag, "Success", String(result))
        })).pipe(Effect.provide(h.layer), Effect.provideService(BrowserClock.CurrentClock, h.clock))
      }))
  }

  it.effect("removes the child's pointer guard when the final ancestor hit test fails", () =>
    Effect.gen(function*() {
      const child = Target.NavigableId.make("child")
      let armed: string | undefined
      const disarmed: Array<string> = []
      const h = yield* makeHarness({
        contentFrame: () => Effect.succeedSome(child),
        onEvaluate: (document, _realm, call) => {
          if (call.functionDeclaration === Engine.element) return frameElement(document)
          const arg = call.arguments[0]
          if (call.functionDeclaration !== Engine.run || arg?._tag !== "Value" || arg.value.type !== "string") {
            return undefined
          }
          const request = JSON.parse(arg.value.value) as Engine.Request
          if (request.op === "act" && request.apply && request.action._tag === "Point") armed = request.action.guardId
          if (request.op === "frame" && armed !== undefined && request.point !== null) {
            return Effect.fail(
              new Adapter.AdapterError({
                reason: new Reason.BackendFailure({
                  kind: "Rejected",
                  method: "evaluate",
                  hint: "ancestor hit test failed"
                })
              })
            )
          }
          if (request.op === "disarm") disarmed.push(request.guard)
          return undefined
        },
        onEngine: (_document, request) => request.op === "frame" ? frameGeometry : undefined
      })
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        yield* h.emit({ _tag: "FrameAdded", frame: child, parent: page.id, page: page.id })
        yield* h.commitNavigation(child, "loaded", "child-document", "https://example.com/child")
        const outcome = yield* page.frame(page.locator("iframe")).locator("#target").click().pipe(Effect.result)
        assert.strictEqual(outcome._tag, "Failure")
        yield* TestClock.adjust(0)
        assert.isString(armed)
        assert.deepStrictEqual(disarmed, [armed])
      })).pipe(Effect.provide(h.layer), Effect.provideService(BrowserClock.CurrentClock, h.clock))
    }))

  it.effect("allows main-frame input during child navigation while cooperative restart resume is stalled", () =>
    Effect.gen(function*() {
      const child = Target.NavigableId.make("child")
      const outgoing = Target.DocumentId.make("outgoing")
      const restarting = yield* Deferred.make<void>()
      let inFinalRound = false
      const h = yield* makeHarness({
        contentFrame: () => Effect.succeedSome(child),
        onEvaluate: (document, _realm, call) => {
          const arg = call.arguments[0]
          if (
            call.functionDeclaration === Engine.element && arg?._tag === "Value" &&
            arg.value.type === "string" && JSON.parse(arg.value.value).frame === true
          ) {
            return frameElement(document)
          }
          if (call.functionDeclaration === Engine.cooperate) {
            if (arg?._tag !== "Value" || arg.value.type !== "string") return undefined
            const cmd = JSON.parse(arg.value.value) as Engine.CooperativeCommand
            if (cmd.command === "start" && cmd.final && document === outgoing) {
              inFinalRound = true
              return Effect.succeed({
                _tag: "Value",
                value: { type: "string", value: JSON.stringify({ _tag: "Check", token: cmd.session, final: true }) }
              })
            }
            if (cmd.command === "resume" && cmd.decision === "restart" && document === outgoing) {
              return Deferred.succeed(restarting, undefined).pipe(Effect.andThen(Effect.never))
            }
            const response: Engine.CooperativeResponse = cmd.command === "start"
              ? { _tag: "Check", token: cmd.session, final: cmd.final === true }
              : cmd.command === "resume"
              ? {
                _tag: "Done",
                response: {
                  _tag: "Ready",
                  element: "<input>",
                  scrolled: false,
                  point: null,
                  draggable: false,
                  checked: null,
                  fill: null,
                  selected: null,
                  box: { rect: { x: 0, y: 0, width: 100, height: 100 }, scroll: { x: 0, y: 0 } }
                }
              }
              : { _tag: "Disposed" }
            return Effect.succeed({ _tag: "Value", value: { type: "string", value: JSON.stringify(response) } })
          }
          if (call.functionDeclaration.includes("element.dispatchEvent")) {
            return Effect.succeed({ _tag: "Value", value: { type: "string", value: "sent" } })
          }
          return undefined
        },
        onEngine: (_document, request) => {
          if (request.op === "visible") {
            return inFinalRound
              ? { _tag: "Visible", count: 1, visible: true }
              : { _tag: "Visible", count: 0, visible: false }
          }
          if (request.op === "frame") return frameGeometry
          if (request.op === "frameFocus") return { _tag: "FrameFocus", held: true, active: null }
          return undefined
        }
      })
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        yield* h.emit({ _tag: "FrameAdded", frame: child, parent: page.id, page: page.id })
        yield* h.commitNavigation(child, "loaded", outgoing, "https://example.com/child")
        yield* page.addLocatorHandler(page.locator("#overlay"), () => Effect.void)
        const target = page.frame(page.locator("iframe")).locator("input")
        yield* page.locator("#other").dispatchEvent("click")
        const childFocus = yield* target.focus().pipe(Deadline.within("5 seconds"), Effect.forkScoped)
        yield* Deferred.await(restarting)
        yield* h.startNavigation(child, "pending", "https://example.com/next")
        const main = yield* page.locator("#other").dispatchEvent("click").pipe(
          Deadline.within("200 millis"),
          Effect.result,
          Effect.forkScoped
        )
        yield* TestClock.adjust("250 millis")
        assert.isUndefined(childFocus.pollUnsafe())
        const result = yield* Fiber.join(main)
        assert.strictEqual(result._tag, "Success", String(result))
      })).pipe(Effect.provide(h.layer), Effect.provideService(BrowserClock.CurrentClock, h.clock))
    }))

  for (const action of ["synthetic drag target routing", "local file validation"] as const) {
    it.effect(`allows main-frame input when the source child starts navigating during ${action}`, () =>
      Effect.gen(function*() {
        const child = Target.NavigableId.make("child")
        const preparing = yield* Deferred.make<void>()
        const stall = Deferred.succeed(preparing, undefined).pipe(Effect.andThen(Effect.never))
        const h = yield* makeHarness({
          ownership: "launched",
          contentFrame: () => Effect.succeedSome(child),
          onEvaluate: (document, _realm, call) => {
            const arg = call.arguments[0]
            if (call.functionDeclaration === Engine.element && arg?._tag === "Value" && arg.value.type === "string") {
              if (JSON.parse(arg.value.value).frame === true) {
                return arg.value.value.includes("#target-frame") ? stall : frameElement(document)
              }
            }
            if (call.functionDeclaration.includes("element.dispatchEvent")) {
              return Effect.succeed({ _tag: "Value", value: { type: "string", value: "sent" } })
            }
            return undefined
          },
          onEngine: (_document, request) => {
            if (request.op === "frame") return frameGeometry
            if (request.op === "act" && request.action._tag === "Point") {
              return {
                _tag: "Ready",
                element: "<div draggable>",
                scrolled: false,
                point: { x: 10, y: 10 },
                draggable: true,
                checked: null,
                fill: null,
                selected: null,
                box: { rect: { x: 0, y: 0, width: 100, height: 100 }, scroll: { x: 0, y: 0 } }
              }
            }
            return undefined
          }
        })
        yield* Effect.scoped(Effect.gen(function*() {
          const page = yield* Browser.newPage()
          yield* h.emit({ _tag: "FrameAdded", frame: child, parent: page.id, page: page.id })
          yield* h.commitNavigation(child, "loaded", "outgoing", "https://example.com/child")
          const source = page.frame(page.locator("iframe")).locator("#source")
          // Both selectors identify the same iframe. Its second lookup runs in the main document.
          const target = page.frame(page.locator("#target-frame")).locator("#target")
          const operation = action === "synthetic drag target routing"
            ? source.dragTo(target, { html: "synthetic" })
            : source.setInputFiles(FileInput.local("/tmp/file.txt"))
          yield* page.locator("#other").dispatchEvent("click")
          const childAction = yield* operation.pipe(Deadline.within("5 seconds"), Effect.forkScoped)
          yield* Deferred.await(preparing)
          yield* h.startNavigation(child, "pending", "https://example.com/next")
          const main = yield* page.locator("#other").dispatchEvent("click").pipe(
            Deadline.within("200 millis"),
            Effect.result,
            Effect.forkScoped
          )
          yield* TestClock.adjust("250 millis")
          assert.isUndefined(childAction.pollUnsafe())
          const result = yield* Fiber.join(main)
          assert.strictEqual(result._tag, "Success", String(result))
        })).pipe(
          Effect.provide(h.layer),
          Effect.provideService(FileSystem.FileSystem, FileSystem.makeNoop({ exists: () => stall })),
          Effect.provideService(BrowserClock.CurrentClock, h.clock)
        )
      }))
  }

  it.effect("removes the child fill guard when interrupted while its ancestor is being disarmed", () =>
    Effect.gen(function*() {
      const child = Target.NavigableId.make("child")
      const outgoing = Target.DocumentId.make("outgoing")
      const installing = yield* Deferred.make<void>()
      const removingAncestor = yield* Deferred.make<void>()
      const finishAncestor = yield* Deferred.make<void>()
      const removed: Array<string> = []
      let guard: string | undefined
      const h = yield* makeHarness({
        contentFrame: () => Effect.succeedSome(child),
        onEvaluate: (document, _realm, call) => {
          const arg = call.arguments[0]
          if (arg?._tag !== "Value" || arg.value.type !== "string") return undefined
          if (call.functionDeclaration === Engine.element && JSON.parse(arg.value.value).frame === true) {
            return frameElement(document)
          }
          if (call.functionDeclaration !== Engine.run) return undefined
          const request = JSON.parse(arg.value.value) as Engine.Request
          if (request.op === "fillWatch") return Effect.never
          if (request.op === "fillGuard" && document === outgoing) {
            guard = request.guard
            return Deferred.succeed(installing, undefined).pipe(Effect.andThen(Effect.never))
          }
          if (request.op === "fillDisarm") {
            if (document !== outgoing) {
              return Deferred.succeed(removingAncestor, undefined).pipe(
                Effect.andThen(Deferred.await(finishAncestor)),
                Effect.as({
                  _tag: "Value" as const,
                  value: {
                    type: "string" as const,
                    value: JSON.stringify({ _tag: "FillGuard", blocked: null, unsafe: false, accepted: false })
                  }
                })
              )
            }
            if (request.guard !== undefined) removed.push(request.guard)
          }
          return undefined
        },
        onEngine: (_document, request) => {
          if (request.op === "frame") return frameGeometry
          if (request.op === "frameFocus") return { _tag: "FrameFocus", held: true, active: null }
          if (request.op === "fillGuard" || request.op === "fillDisarm") {
            return { _tag: "FillGuard", held: true, blocked: null, unsafe: false, accepted: false }
          }
          if (request.op === "act" && request.action._tag === "Fill") {
            return {
              _tag: "Ready",
              element: "<input>",
              scrolled: false,
              point: null,
              draggable: false,
              checked: null,
              fill: request.apply ? "guarded" : null,
              selected: null,
              box: { rect: { x: 0, y: 0, width: 100, height: 100 }, scroll: { x: 0, y: 0 } }
            }
          }
          return undefined
        }
      })
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        yield* h.emit({ _tag: "FrameAdded", frame: child, parent: page.id, page: page.id })
        yield* h.commitNavigation(child, "loaded", outgoing, "https://example.com/child")
        const fill = yield* page.frame(page.locator("iframe")).locator("input").fill("text").pipe(Effect.forkScoped)
        yield* Deferred.await(installing)
        yield* h.startNavigation(child, "pending", "https://example.com/next")
        yield* Deferred.await(removingAncestor)
        yield* Fiber.interrupt(fill)
        yield* Deferred.succeed(finishAncestor, undefined)
        yield* TestClock.adjust(0)
        assert.isString(guard)
        assert.include(removed, guard)
      })).pipe(Effect.provide(h.layer), Effect.provideService(BrowserClock.CurrentClock, h.clock))
    }))

  for (const action of ["setInputFiles", "drop"] as const) {
    it.effect(`allows main-frame input when the source child starts navigating during ${action} iframe re-routing`, () =>
      Effect.gen(function*() {
        const child = Target.NavigableId.make("child")
        const outgoing = Target.DocumentId.make("outgoing")
        const rerouting = yield* Deferred.make<void>()
        let applied = false
        const h = yield* makeHarness({
          contentFrame: () => Effect.succeedSome(child),
          onEvaluate: (document, _realm, call) => {
            const arg = call.arguments[0]
            if (call.functionDeclaration === Engine.element && arg?._tag === "Value" && arg.value.type === "string") {
              if (JSON.parse(arg.value.value).frame === true) {
                return applied
                  ? Deferred.succeed(rerouting, undefined).pipe(Effect.andThen(Effect.never))
                  : frameElement(document)
              }
            }
            if (call.functionDeclaration.includes("element.dispatchEvent")) {
              return Effect.succeed({ _tag: "Value", value: { type: "string", value: "sent" } })
            }
            return undefined
          },
          onEngine: (document, request) => {
            if (request.op === "frame") return frameGeometry
            if (document === outgoing && request.op === "act" && request.apply) {
              applied = true
            }
            return undefined
          }
        })
        yield* Effect.scoped(Effect.gen(function*() {
          const page = yield* Browser.newPage()
          yield* h.emit({ _tag: "FrameAdded", frame: child, parent: page.id, page: page.id })
          yield* h.commitNavigation(child, "loaded", outgoing, "https://example.com/child")
          const target = page.frame(page.locator("iframe")).locator("#target")
          const operation = action === "setInputFiles"
            ? target.setInputFiles(FileInput.bytes("a.txt", "text/plain", new Uint8Array([1])))
            : target.drop({ data: { "text/plain": "hello" } })
          yield* page.locator("#other").dispatchEvent("click")
          const childAction = yield* operation.pipe(Deadline.within("5 seconds"), Effect.forkScoped)
          yield* Deferred.await(rerouting)
          yield* h.startNavigation(child, "pending", "https://example.com/next")
          const main = yield* page.locator("#other").dispatchEvent("click").pipe(
            Deadline.within("200 millis"),
            Effect.result,
            Effect.forkScoped
          )
          yield* TestClock.adjust("250 millis")
          assert.isUndefined(childAction.pollUnsafe())
          const result = yield* Fiber.join(main)
          assert.strictEqual(result._tag, "Success", String(result))
        })).pipe(
          Effect.provide(h.layer),
          Effect.provideService(BrowserClock.CurrentClock, h.clock)
        )
      }))
  }

  it.effect("allows main-frame input when the source child starts navigating during local folder stat", () =>
    Effect.gen(function*() {
      const child = Target.NavigableId.make("child")
      const statting = yield* Deferred.make<void>()
      const stall = Deferred.succeed(statting, undefined).pipe(Effect.andThen(Effect.never))
      const h = yield* makeHarness({
        ownership: "launched",
        capabilities: [{ name: "upload.folders", status: "unsupported", evidence: "test", limitations: [] }],
        contentFrame: () => Effect.succeedSome(child),
        onEvaluate: (document, _realm, call) => {
          const arg = call.arguments[0]
          if (call.functionDeclaration === Engine.element && arg?._tag === "Value" && arg.value.type === "string") {
            if (JSON.parse(arg.value.value).frame === true) return frameElement(document)
          }
          if (call.functionDeclaration.includes("element.dispatchEvent")) {
            return Effect.succeed({ _tag: "Value", value: { type: "string", value: "sent" } })
          }
          return undefined
        },
        onEngine: (_document, request) => {
          if (request.op === "frame") return frameGeometry
          return undefined
        }
      })
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        yield* h.emit({ _tag: "FrameAdded", frame: child, parent: page.id, page: page.id })
        yield* h.commitNavigation(child, "loaded", "outgoing", "https://example.com/child")
        const target = page.frame(page.locator("iframe")).locator("#target")
        yield* page.locator("#other").dispatchEvent("click")
        const childAction = yield* target.setInputFiles(FileInput.local("/tmp/file.txt")).pipe(
          Deadline.within("5 seconds"),
          Effect.forkScoped
        )
        yield* Deferred.await(statting)
        yield* h.startNavigation(child, "pending", "https://example.com/next")
        const main = yield* page.locator("#other").dispatchEvent("click").pipe(
          Deadline.within("200 millis"),
          Effect.result,
          Effect.forkScoped
        )
        yield* TestClock.adjust("250 millis")
        assert.isUndefined(childAction.pollUnsafe())
        const result = yield* Fiber.join(main)
        assert.strictEqual(result._tag, "Success", String(result))
      })).pipe(
        Effect.provide(h.layer),
        Effect.provideService(FileSystem.FileSystem, FileSystem.makeNoop({ stat: () => stall })),
        Effect.provideService(BrowserClock.CurrentClock, h.clock)
      )
    }))

  it.effect(
    "reuses the in-flight ancestor fillDisarm on interruption, disarms the navigating child, and reopens page input",
    () =>
      Effect.gen(function*() {
        const child = Target.NavigableId.make("child")
        const outgoing = Target.DocumentId.make("outgoing")
        const installing = yield* Deferred.make<void>()
        const removingAncestor = yield* Deferred.make<void>()
        const finishAncestor = yield* Deferred.make<void>()
        const removed: Array<string> = []
        let ancestorDisarms = 0
        let guard: string | undefined
        const h = yield* makeHarness({
          contentFrame: () => Effect.succeedSome(child),
          onEvaluate: (document, _realm, call) => {
            const arg = call.arguments[0]
            if (call.functionDeclaration.includes("element.dispatchEvent")) {
              return Effect.succeed({ _tag: "Value", value: { type: "string", value: "sent" } })
            }
            if (arg?._tag !== "Value" || arg.value.type !== "string") return undefined
            if (call.functionDeclaration === Engine.element && JSON.parse(arg.value.value).frame === true) {
              return frameElement(document)
            }
            if (call.functionDeclaration !== Engine.run) return undefined
            const request = JSON.parse(arg.value.value) as Engine.Request
            if (request.op === "fillWatch") return Effect.never
            if (request.op === "fillGuard" && document === outgoing) {
              guard = request.guard
              return Deferred.succeed(installing, undefined).pipe(Effect.andThen(Effect.never))
            }
            if (request.op === "fillDisarm") {
              if (document !== outgoing) {
                ancestorDisarms++
                return Deferred.succeed(removingAncestor, undefined).pipe(
                  Effect.andThen(Deferred.await(finishAncestor)),
                  Effect.as({
                    _tag: "Value" as const,
                    value: {
                      type: "string" as const,
                      value: JSON.stringify({ _tag: "FillGuard", blocked: null, unsafe: false, accepted: false })
                    }
                  })
                )
              }
              if (request.guard !== undefined) removed.push(request.guard)
            }
            return undefined
          },
          onEngine: (_document, request) => {
            if (request.op === "frame") return frameGeometry
            if (request.op === "frameFocus") return { _tag: "FrameFocus", held: true, active: null }
            if (request.op === "fillGuard" || request.op === "fillDisarm") {
              return { _tag: "FillGuard", held: true, blocked: null, unsafe: false, accepted: false }
            }
            if (request.op === "act" && request.action._tag === "Fill") {
              return {
                _tag: "Ready",
                element: "<input>",
                scrolled: false,
                point: null,
                draggable: false,
                checked: null,
                fill: request.apply ? "guarded" : null,
                selected: null,
                box: { rect: { x: 0, y: 0, width: 100, height: 100 }, scroll: { x: 0, y: 0 } }
              }
            }
            return undefined
          }
        })
        yield* Effect.scoped(Effect.gen(function*() {
          const page = yield* Browser.newPage()
          yield* h.emit({ _tag: "FrameAdded", frame: child, parent: page.id, page: page.id })
          yield* h.commitNavigation(child, "loaded", outgoing, "https://example.com/child")
          const fill = yield* page.frame(page.locator("iframe")).locator("input").fill("text").pipe(Effect.forkScoped)
          yield* Deferred.await(installing)
          yield* h.startNavigation(child, "pending", "https://example.com/next")
          yield* Deferred.await(removingAncestor)
          yield* Fiber.interrupt(fill)
          const main = yield* page.locator("#other").dispatchEvent("click").pipe(
            Deadline.within("500 millis"),
            Effect.result,
            Effect.forkScoped
          )
          yield* TestClock.adjust("100 millis")
          assert.isUndefined(main.pollUnsafe())
          assert.strictEqual(ancestorDisarms, 1)
          assert.isString(guard)
          assert.include(removed, guard)
          yield* Deferred.succeed(finishAncestor, undefined)
          yield* TestClock.adjust("100 millis")
          const result = yield* Fiber.join(main)
          assert.strictEqual(result._tag, "Success", String(result))
          assert.strictEqual(ancestorDisarms, 1)
        })).pipe(Effect.provide(h.layer), Effect.provideService(BrowserClock.CurrentClock, h.clock))
      })
  )

  it.effect("keeps keyboard input blocked after a 204 leaves a document with unconfirmed fill guard removal", () =>
    Effect.gen(function*() {
      const installing = yield* Deferred.make<void>()
      const removing = yield* Deferred.make<void>()
      let inputs = 0
      const h = yield* makeHarness({
        onEvaluate: (_document, _realm, call) => {
          const arg = call.arguments[0]
          if (call.functionDeclaration !== Engine.run || arg?._tag !== "Value" || arg.value.type !== "string") {
            return undefined
          }
          const request = JSON.parse(arg.value.value) as Engine.Request
          if (request.op === "fillWatch") return Effect.never
          if (request.op === "fillGuard") {
            return Deferred.succeed(installing, undefined).pipe(Effect.andThen(Effect.never))
          }
          if (request.op === "fillDisarm") {
            return Deferred.succeed(removing, undefined).pipe(
              Effect.as({ _tag: "Value" as const, value: { type: "string" as const, value: Engine.missing } })
            )
          }
          return undefined
        },
        onEngine: (_document, request) => {
          if (request.op !== "act" || request.action._tag !== "Fill") return undefined
          return {
            _tag: "Ready",
            element: "<p>",
            scrolled: false,
            point: null,
            draggable: false,
            checked: null,
            fill: request.apply ? "guarded" : null,
            selected: null,
            box: { rect: { x: 0, y: 0, width: 100, height: 100 }, scroll: { x: 0, y: 0 } }
          }
        },
        onInput: () =>
          Effect.sync(() => {
            inputs++
          })
      })
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const fill = yield* page.locator("p").fill("text").pipe(Effect.forkScoped)
        yield* Deferred.await(installing)
        yield* h.startNavigation(page.id, "pending", "https://example.com/no-content")
        yield* Deferred.await(removing)
        yield* Fiber.interrupt(fill)
        yield* h.endNavigation("pending", { _tag: "NoContent", status: 204, response: Option.none() })
        const key = yield* page.keyboard.press("a").pipe(
          Deadline.within("100 millis"),
          Effect.result,
          Effect.forkScoped
        )
        yield* TestClock.adjust("100 millis")
        const result = yield* Fiber.join(key)
        assert.strictEqual(inputs, 0)
        assert.strictEqual(result._tag, "Failure")
      })).pipe(Effect.provide(h.layer), Effect.provideService(BrowserClock.CurrentClock, h.clock))
    }))

  const mainFrame204Cleanup = Effect.fnUntraced(function*(outcome: "confirmed" | "missing") {
    const installing = yield* Deferred.make<void>()
    const removing = yield* Deferred.make<void>()
    const finishDisarm = yield* Deferred.make<void>()
    const warnings: Array<string> = []
    const logger = Logger.make((options) => {
      const message = (options.message as ReadonlyArray<string>).join(" ")
      if (options.logLevel === "Warn") warnings.push(message)
    })
    let inputs = 0
    const h = yield* makeHarness({
      onEvaluate: (_document, _realm, call) => {
        const arg = call.arguments[0]
        if (call.functionDeclaration !== Engine.run || arg?._tag !== "Value" || arg.value.type !== "string") {
          return undefined
        }
        const request = JSON.parse(arg.value.value) as Engine.Request
        if (request.op === "fillWatch") return Effect.never
        if (request.op === "fillGuard") {
          return Deferred.succeed(installing, undefined).pipe(Effect.andThen(Effect.never))
        }
        if (request.op === "fillDisarm") {
          return Deferred.succeed(removing, undefined).pipe(
            Effect.andThen(Deferred.await(finishDisarm)),
            Effect.as({
              _tag: "Value" as const,
              value: {
                type: "string" as const,
                value: outcome === "confirmed"
                  ? JSON.stringify({ _tag: "FillGuard", blocked: null, unsafe: false, accepted: false })
                  : Engine.missing
              }
            })
          )
        }
        return undefined
      },
      onEngine: (_document, request) => {
        if (request.op !== "act" || request.action._tag !== "Fill") return undefined
        return {
          _tag: "Ready",
          element: "<p>",
          scrolled: false,
          point: null,
          draggable: false,
          checked: null,
          fill: request.apply ? "guarded" : null,
          selected: null,
          box: { rect: { x: 0, y: 0, width: 100, height: 100 }, scroll: { x: 0, y: 0 } }
        }
      },
      onInput: () =>
        Effect.sync(() => {
          inputs++
        })
    })
    yield* Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const fill = yield* page.locator("p").fill("text").pipe(Effect.forkScoped)
      yield* Deferred.await(installing)
      yield* h.startNavigation(page.id, "pending", "https://example.com/no-content")
      yield* Deferred.await(removing)
      yield* Fiber.interrupt(fill)
      yield* h.endNavigation("pending", { _tag: "NoContent", status: 204, response: Option.none() })
      const key = yield* page.keyboard.press("a").pipe(
        Deadline.within("200 millis"),
        Effect.result,
        Effect.forkScoped
      )
      yield* TestClock.adjust("50 millis")
      assert.isUndefined(key.pollUnsafe(), "keyboard input must wait while main-frame fillDisarm is still pending")
      assert.strictEqual(inputs, 0)
      yield* Deferred.succeed(finishDisarm, undefined)
      yield* TestClock.adjust("200 millis")
      const result = yield* Fiber.join(key)
      if (outcome === "confirmed") {
        assert.strictEqual(result._tag, "Success", String(result))
        assert.strictEqual(inputs, 1)
        assert.strictEqual(warnings.length, 0)
      } else {
        assert.strictEqual(result._tag, "Failure")
        assert.strictEqual(inputs, 0)
        assert.strictEqual(warnings.length, 1)
      }
    })).pipe(
      Effect.provide(h.layer),
      Effect.provideService(BrowserClock.CurrentClock, h.clock),
      Effect.provideService(Logger.CurrentLoggers, new Set([logger]))
    )
  })

  it.effect("waits after a main-frame 204 until delayed fillDisarm confirms, then allows keyboard input", () =>
    mainFrame204Cleanup("confirmed"))

  it.effect("keeps keyboard input blocked with a warning if delayed fillDisarm returns Engine.missing after a 204", () =>
    mainFrame204Cleanup("missing"))

  it.effect(
    "confirms held main-frame fillDisarm when navigation commits a new document and reopens page input",
    () =>
      Effect.gen(function*() {
        const installing = yield* Deferred.make<void>()
        const removing = yield* Deferred.make<void>()
        const nextDoc = Target.DocumentId.make("next-doc")
        const warnings: Array<string> = []
        const logger = Logger.make((options) => {
          const message = (options.message as ReadonlyArray<string>).join(" ")
          if (options.logLevel === "Warn") warnings.push(message)
        })
        let inputs = 0
        const h = yield* makeHarness({
          onEvaluate: (document, _realm, call) => {
            const arg = call.arguments[0]
            if (call.functionDeclaration !== Engine.run || arg?._tag !== "Value" || arg.value.type !== "string") {
              return undefined
            }
            const request = JSON.parse(arg.value.value) as Engine.Request
            if (request.op === "fillWatch") return Effect.never
            if (request.op === "fillGuard" && document !== nextDoc) {
              return Deferred.succeed(installing, undefined).pipe(Effect.andThen(Effect.never))
            }
            if (request.op === "fillDisarm" && document !== nextDoc) {
              return Deferred.succeed(removing, undefined).pipe(Effect.andThen(Effect.never))
            }
            return undefined
          },
          onEngine: (document, request) => {
            if (request.op === "fillGuard" && document === nextDoc) {
              return { _tag: "FillGuard", held: true, blocked: null, unsafe: false, accepted: false }
            }
            if (request.op === "fillDisarm" && document === nextDoc) {
              return { _tag: "FillGuard", held: true, blocked: null, unsafe: false, accepted: true, taken: true }
            }
            if (request.op === "act" && request.action._tag === "Fill") {
              return {
                _tag: "Ready",
                element: "<p>",
                scrolled: false,
                point: null,
                draggable: false,
                checked: null,
                fill: request.apply ? "guarded" : null,
                selected: null,
                box: { rect: { x: 0, y: 0, width: 100, height: 100 }, scroll: { x: 0, y: 0 } }
              }
            }
            return undefined
          },
          onInput: () =>
            Effect.sync(() => {
              inputs++
            })
        })
        yield* Effect.scoped(Effect.gen(function*() {
          const page = yield* Browser.newPage()
          const initialStatus = Handles.page(page).entry.state.getUnsafe().status
          assert(initialStatus._tag === "Open")
          const outgoingDoc = initialStatus.document.id
          const fill = yield* page.locator("p").fill("text").pipe(
            Deadline.within("500 millis"),
            Effect.result,
            Effect.forkScoped
          )
          yield* Deferred.await(installing)
          yield* h.startNavigation(page.id, "pending", "https://example.com/next")
          yield* Deferred.await(removing)
          yield* TestClock.adjust("50 millis")
          assert.isUndefined(fill.pollUnsafe())
          yield* h.commitNavigation(page.id, "pending", nextDoc, "https://example.com/next", Option.some(outgoingDoc))
          yield* TestClock.adjust("100 millis")
          const fillResult = yield* Fiber.join(fill)
          assert.strictEqual(fillResult._tag, "Success", String(fillResult))
          const keyResult = yield* page.keyboard.press("a").pipe(Deadline.within("200 millis"), Effect.result)
          assert.strictEqual(keyResult._tag, "Success", String(keyResult))
          assert.isAtLeast(inputs, 2)
          assert.strictEqual(warnings.length, 0)
        })).pipe(
          Effect.provide(h.layer),
          Effect.provideService(BrowserClock.CurrentClock, h.clock),
          Effect.provideService(Logger.CurrentLoggers, new Set([logger]))
        )
      })
  )

  const childFrame204Cleanup = Effect.fnUntraced(function*(outcome: "confirmed" | "missing") {
    const child = Target.NavigableId.make("child")
    const childDoc = Target.DocumentId.make("child-doc")
    const installing = yield* Deferred.make<void>()
    const removingChild = yield* Deferred.make<void>()
    const finishChildDisarm = yield* Deferred.make<void>()
    const warnings: Array<string> = []
    const logger = Logger.make((options) => {
      const message = (options.message as ReadonlyArray<string>).join(" ")
      if (options.logLevel === "Warn") warnings.push(message)
    })
    let inputs = 0
    const h = yield* makeHarness({
      contentFrame: () => Effect.succeedSome(child),
      onEvaluate: (document, _realm, call) => {
        const arg = call.arguments[0]
        if (arg?._tag !== "Value" || arg.value.type !== "string") return undefined
        if (call.functionDeclaration === Engine.element && JSON.parse(arg.value.value).frame === true) {
          return frameElement(document)
        }
        if (call.functionDeclaration !== Engine.run) return undefined
        const request = JSON.parse(arg.value.value) as Engine.Request
        if (request.op === "fillWatch") return Effect.never
        if (request.op === "fillGuard" && document === childDoc) {
          return Deferred.succeed(installing, undefined).pipe(Effect.andThen(Effect.never))
        }
        if (request.op === "fillDisarm" && document === childDoc) {
          return Deferred.succeed(removingChild, undefined).pipe(
            Effect.andThen(Deferred.await(finishChildDisarm)),
            Effect.as({
              _tag: "Value" as const,
              value: {
                type: "string" as const,
                value: outcome === "confirmed"
                  ? JSON.stringify({ _tag: "FillGuard", blocked: null, unsafe: false, accepted: false })
                  : Engine.missing
              }
            })
          )
        }
        return undefined
      },
      onEngine: (_document, request) => {
        if (request.op === "frame") return frameGeometry
        if (request.op === "frameFocus") return { _tag: "FrameFocus", held: true, active: null }
        if (request.op === "fillGuard" || request.op === "fillDisarm") {
          return { _tag: "FillGuard", held: true, blocked: null, unsafe: false, accepted: false }
        }
        if (request.op === "act" && request.action._tag === "Fill") {
          return {
            _tag: "Ready",
            element: "<p>",
            scrolled: false,
            point: null,
            draggable: false,
            checked: null,
            fill: request.apply ? "guarded" : null,
            selected: null,
            box: { rect: { x: 0, y: 0, width: 100, height: 100 }, scroll: { x: 0, y: 0 } }
          }
        }
        return undefined
      },
      onInput: () =>
        Effect.sync(() => {
          inputs++
        })
    })
    yield* Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      yield* h.emit({ _tag: "FrameAdded", frame: child, parent: page.id, page: page.id })
      yield* h.commitNavigation(child, "loaded", childDoc, "https://example.com/child")
      const fill = yield* page.frame(page.locator("iframe")).locator("p").fill("text").pipe(Effect.forkScoped)
      yield* Deferred.await(installing)
      yield* h.startNavigation(child, "pending", "https://example.com/child-204")
      yield* Deferred.await(removingChild)
      yield* Fiber.interrupt(fill)

      // While the child navigates (after ancestor disarm confirmed), main-frame input succeeds.
      const during = yield* page.keyboard.press("a").pipe(Deadline.within("200 millis"), Effect.result)
      assert.strictEqual(during._tag, "Success", String(during))
      assert.strictEqual(inputs, 1)

      // End child navigation with 204 leaving childDoc alive; page input must be held synchronously.
      yield* h.endNavigation("pending", { _tag: "NoContent", status: 204, response: Option.none() })
      const after204 = yield* page.keyboard.press("a").pipe(
        Deadline.within("200 millis"),
        Effect.result,
        Effect.forkScoped
      )
      yield* TestClock.adjust("50 millis")
      assert.isUndefined(
        after204.pollUnsafe(),
        "keyboard input must wait after child 204 while child fillDisarm runs"
      )
      assert.strictEqual(inputs, 1)

      yield* Deferred.succeed(finishChildDisarm, undefined)
      yield* TestClock.adjust("200 millis")
      const result = yield* Fiber.join(after204)
      if (outcome === "confirmed") {
        assert.strictEqual(result._tag, "Success", String(result))
        assert.strictEqual(inputs, 2)
        assert.strictEqual(warnings.length, 0)
      } else {
        assert.strictEqual(result._tag, "Failure")
        assert.strictEqual(inputs, 1)
        assert.strictEqual(warnings.length, 1)
      }
    })).pipe(
      Effect.provide(h.layer),
      Effect.provideService(BrowserClock.CurrentClock, h.clock),
      Effect.provideService(Logger.CurrentLoggers, new Set([logger]))
    )
  })

  it.effect(
    "allows main-frame input during child navigation, re-holds after a child 204, and reopens once child fillDisarm confirms",
    () => childFrame204Cleanup("confirmed")
  )

  it.effect(
    "keeps page input permanently blocked with a warning when child fillDisarm returns Engine.missing after a child 204",
    () => childFrame204Cleanup("missing")
  )

  const childFillDuringMainNavigation = Effect.fnUntraced(function*(outcome: "no-content" | "commit") {
    const child = Target.NavigableId.make("child")
    const childDoc = Target.DocumentId.make("child-doc")
    const nextMainDoc = Target.DocumentId.make("next-main-doc")
    const installing = yield* Deferred.make<void>()
    const removingChild = yield* Deferred.make<void>()
    const finishChildDisarm = yield* Deferred.make<void>()
    const warnings: Array<string> = []
    const logger = Logger.make((options) => {
      const message = (options.message as ReadonlyArray<string>).join(" ")
      if (options.logLevel === "Warn") warnings.push(message)
    })
    let inputs = 0
    const h = yield* makeHarness({
      contentFrame: () => Effect.succeedSome(child),
      onEvaluate: (document, _realm, call) => {
        const arg = call.arguments[0]
        if (arg?._tag !== "Value" || arg.value.type !== "string") return undefined
        if (call.functionDeclaration === Engine.element && JSON.parse(arg.value.value).frame === true) {
          return frameElement(document)
        }
        if (call.functionDeclaration !== Engine.run) return undefined
        const request = JSON.parse(arg.value.value) as Engine.Request
        if (request.op === "fillWatch") return Effect.never
        if (request.op === "fillGuard" && document === childDoc) {
          return Deferred.succeed(installing, undefined).pipe(Effect.andThen(Effect.never))
        }
        if (request.op === "fillDisarm" && document === childDoc) {
          return Deferred.succeed(removingChild, undefined).pipe(
            Effect.andThen(Deferred.await(finishChildDisarm)),
            Effect.as({
              _tag: "Value" as const,
              value: {
                type: "string" as const,
                value: JSON.stringify({ _tag: "FillGuard", blocked: null, unsafe: false, accepted: false })
              }
            })
          )
        }
        return undefined
      },
      onEngine: (_document, request) => {
        if (request.op === "frame") return frameGeometry
        if (request.op === "frameFocus") return { _tag: "FrameFocus", held: true, active: null }
        if (request.op === "fillGuard" || request.op === "fillDisarm") {
          return { _tag: "FillGuard", held: true, blocked: null, unsafe: false, accepted: false }
        }
        if (request.op === "act" && request.action._tag === "Fill") {
          return {
            _tag: "Ready",
            element: "<p>",
            scrolled: false,
            point: null,
            draggable: false,
            checked: null,
            fill: request.apply ? "guarded" : null,
            selected: null,
            box: { rect: { x: 0, y: 0, width: 100, height: 100 }, scroll: { x: 0, y: 0 } }
          }
        }
        return undefined
      },
      onInput: () =>
        Effect.sync(() => {
          inputs++
        })
    })
    yield* Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const initialStatus = Handles.page(page).entry.state.getUnsafe().status
      assert(initialStatus._tag === "Open")
      const outgoingMainDoc = initialStatus.document.id
      yield* h.emit({ _tag: "FrameAdded", frame: child, parent: page.id, page: page.id })
      yield* h.commitNavigation(child, "loaded", childDoc, "https://example.com/child")
      const fill = yield* page.frame(page.locator("iframe")).locator("p").fill("text").pipe(Effect.forkScoped)
      yield* Deferred.await(installing)
      yield* h.startNavigation(page.id, "main-nav", "https://example.com/next")
      yield* Deferred.await(removingChild)
      yield* Fiber.interrupt(fill)

      const key = yield* page.keyboard.press("a").pipe(
        Deadline.within("300 millis"),
        Effect.result,
        Effect.forkScoped
      )
      yield* TestClock.adjust("50 millis")
      assert.isUndefined(
        key.pollUnsafe(),
        "keyboard input must stay blocked during a main-frame navigation while child fillDisarm runs"
      )
      assert.strictEqual(inputs, 0)

      if (outcome === "no-content") {
        yield* h.endNavigation("main-nav", { _tag: "NoContent", status: 204, response: Option.none() })
        yield* TestClock.adjust("50 millis")
        assert.isUndefined(
          key.pollUnsafe(),
          "keyboard input must stay blocked after a main-frame 204 until child fillDisarm confirms"
        )
        assert.strictEqual(inputs, 0)
        yield* Deferred.succeed(finishChildDisarm, undefined)
      } else {
        yield* h.emit({
          _tag: "NavigableRemoved",
          navigable: child,
          reason: new Target.FrameDetached({}),
          evidence: "test"
        })
        yield* h.commitNavigation(
          page.id,
          "main-nav",
          nextMainDoc,
          "https://example.com/next",
          Option.some(outgoingMainDoc)
        )
      }
      yield* TestClock.adjust("100 millis")
      const result = yield* Fiber.join(key)
      assert.strictEqual(result._tag, "Success", String(result))
      assert.strictEqual(inputs, 1)
      assert.strictEqual(warnings.length, 0)
    })).pipe(
      Effect.provide(h.layer),
      Effect.provideService(BrowserClock.CurrentClock, h.clock),
      Effect.provideService(Logger.CurrentLoggers, new Set([logger]))
    )
  })

  it.effect(
    "holds page input during a main-frame navigation and after a 204 until child fillDisarm confirms",
    () => childFillDuringMainNavigation("no-content")
  )

  it.effect(
    "holds page input during a main-frame navigation and reopens when child detach confirms child fillDisarm",
    () => childFillDuringMainNavigation("commit")
  )

  it.effect(
    "re-holds page input synchronously when a main-frame navigation starts during a child-frame navigation",
    () =>
      Effect.gen(function*() {
        const child = Target.NavigableId.make("child")
        const childDoc = Target.DocumentId.make("child-doc")
        const installing = yield* Deferred.make<void>()
        const removingChild = yield* Deferred.make<void>()
        const finishChildDisarm = yield* Deferred.make<void>()
        const warnings: Array<string> = []
        const logger = Logger.make((options) => {
          const message = (options.message as ReadonlyArray<string>).join(" ")
          if (options.logLevel === "Warn") warnings.push(message)
        })
        let inputs = 0
        const h = yield* makeHarness({
          contentFrame: () => Effect.succeedSome(child),
          onEvaluate: (document, _realm, call) => {
            const arg = call.arguments[0]
            if (arg?._tag !== "Value" || arg.value.type !== "string") return undefined
            if (call.functionDeclaration === Engine.element && JSON.parse(arg.value.value).frame === true) {
              return frameElement(document)
            }
            if (call.functionDeclaration !== Engine.run) return undefined
            const request = JSON.parse(arg.value.value) as Engine.Request
            if (request.op === "fillWatch") return Effect.never
            if (request.op === "fillGuard" && document === childDoc) {
              return Deferred.succeed(installing, undefined).pipe(Effect.andThen(Effect.never))
            }
            if (request.op === "fillDisarm" && document === childDoc) {
              return Deferred.succeed(removingChild, undefined).pipe(
                Effect.andThen(Deferred.await(finishChildDisarm)),
                Effect.as({
                  _tag: "Value" as const,
                  value: {
                    type: "string" as const,
                    value: JSON.stringify({ _tag: "FillGuard", blocked: null, unsafe: false, accepted: false })
                  }
                })
              )
            }
            return undefined
          },
          onEngine: (_document, request) => {
            if (request.op === "frame") return frameGeometry
            if (request.op === "frameFocus") return { _tag: "FrameFocus", held: true, active: null }
            if (request.op === "fillGuard" || request.op === "fillDisarm") {
              return { _tag: "FillGuard", held: true, blocked: null, unsafe: false, accepted: false }
            }
            if (request.op === "act" && request.action._tag === "Fill") {
              return {
                _tag: "Ready",
                element: "<p>",
                scrolled: false,
                point: null,
                draggable: false,
                checked: null,
                fill: request.apply ? "guarded" : null,
                selected: null,
                box: { rect: { x: 0, y: 0, width: 100, height: 100 }, scroll: { x: 0, y: 0 } }
              }
            }
            return undefined
          },
          onInput: () =>
            Effect.sync(() => {
              inputs++
            })
        })
        yield* Effect.scoped(Effect.gen(function*() {
          const page = yield* Browser.newPage()
          yield* h.emit({ _tag: "FrameAdded", frame: child, parent: page.id, page: page.id })
          yield* h.commitNavigation(child, "loaded", childDoc, "https://example.com/child")
          const fill = yield* page.frame(page.locator("iframe")).locator("p").fill("text").pipe(Effect.forkScoped)
          yield* Deferred.await(installing)
          yield* h.startNavigation(child, "child-nav", "https://example.com/child-204")
          yield* Deferred.await(removingChild)
          yield* Fiber.interrupt(fill)

          // While only the child navigates, main-frame input succeeds.
          const duringChild = yield* page.keyboard.press("a").pipe(Deadline.within("200 millis"), Effect.result)
          assert.strictEqual(duringChild._tag, "Success", String(duringChild))
          assert.strictEqual(inputs, 1)

          // When the main frame starts navigating, page input is held synchronously.
          yield* h.startNavigation(page.id, "main-nav", "https://example.com/main-204")
          const duringMain = yield* page.keyboard.press("a").pipe(
            Deadline.within("200 millis"),
            Effect.result,
            Effect.forkScoped
          )
          yield* TestClock.adjust("50 millis")
          assert.isUndefined(
            duringMain.pollUnsafe(),
            "keyboard input must be held synchronously while a main-frame navigation is pending"
          )
          assert.strictEqual(inputs, 1)

          // Ending the main-frame navigation with 204 while the child still navigates reopens page input.
          yield* h.endNavigation("main-nav", { _tag: "NoContent", status: 204, response: Option.none() })
          yield* TestClock.adjust("50 millis")
          const afterMain204 = yield* Fiber.join(duringMain)
          assert.strictEqual(afterMain204._tag, "Success", String(afterMain204))
          assert.strictEqual(inputs, 2)

          // Ending the child navigation with 204 re-holds page input until child fillDisarm confirms.
          yield* h.endNavigation("child-nav", { _tag: "NoContent", status: 204, response: Option.none() })
          const afterChild204 = yield* page.keyboard.press("a").pipe(
            Deadline.within("200 millis"),
            Effect.result,
            Effect.forkScoped
          )
          yield* TestClock.adjust("50 millis")
          assert.isUndefined(
            afterChild204.pollUnsafe(),
            "keyboard input must wait after child 204 while child fillDisarm runs"
          )
          assert.strictEqual(inputs, 2)

          yield* Deferred.succeed(finishChildDisarm, undefined)
          yield* TestClock.adjust("200 millis")
          const finalResult = yield* Fiber.join(afterChild204)
          assert.strictEqual(finalResult._tag, "Success", String(finalResult))
          assert.strictEqual(inputs, 3)
          assert.strictEqual(warnings.length, 0)
        })).pipe(
          Effect.provide(h.layer),
          Effect.provideService(BrowserClock.CurrentClock, h.clock),
          Effect.provideService(Logger.CurrentLoggers, new Set([logger]))
        )
      })
  )

  it.effect(
    "does not let a later successful fill guard cleanup reopen page input after an earlier cleanup failed",
    () =>
      Effect.gen(function*() {
        const child = Target.NavigableId.make("child")
        const childDoc = Target.DocumentId.make("child-doc")
        const childInstalling = yield* Deferred.make<void>()
        const mainInstalling = yield* Deferred.make<void>()
        const childRemoving = yield* Deferred.make<void>()
        const mainRemoving = yield* Deferred.make<void>()
        const failChildDisarm = yield* Deferred.make<void>()
        const succeedMainDisarm = yield* Deferred.make<void>()
        const warnings: Array<string> = []
        const logger = Logger.make((options) => {
          const message = (options.message as ReadonlyArray<string>).join(" ")
          if (options.logLevel === "Warn") warnings.push(message)
        })
        let inputs = 0
        let mainFillStarted = false
        const h = yield* makeHarness({
          contentFrame: () => Effect.succeedSome(child),
          onEvaluate: (document, _realm, call) => {
            const arg = call.arguments[0]
            if (arg?._tag !== "Value" || arg.value.type !== "string") return undefined
            if (call.functionDeclaration === Engine.element && JSON.parse(arg.value.value).frame === true) {
              return frameElement(document)
            }
            if (call.functionDeclaration !== Engine.run) return undefined
            const request = JSON.parse(arg.value.value) as Engine.Request
            if (request.op === "fillWatch") return Effect.never
            if (request.op === "fillGuard") {
              if (document === childDoc) {
                return Deferred.succeed(childInstalling, undefined).pipe(Effect.andThen(Effect.never))
              }
              if (mainFillStarted) {
                return Deferred.succeed(mainInstalling, undefined).pipe(Effect.andThen(Effect.never))
              }
            }
            if (request.op === "fillDisarm") {
              if (document === childDoc) {
                return Deferred.succeed(childRemoving, undefined).pipe(
                  Effect.andThen(Deferred.await(failChildDisarm)),
                  Effect.as({
                    _tag: "Value" as const,
                    value: { type: "string" as const, value: Engine.missing }
                  })
                )
              }
              if (mainFillStarted) {
                return Deferred.succeed(mainRemoving, undefined).pipe(
                  Effect.andThen(Deferred.await(succeedMainDisarm)),
                  Effect.as({
                    _tag: "Value" as const,
                    value: {
                      type: "string" as const,
                      value: JSON.stringify({ _tag: "FillGuard", blocked: null, unsafe: false, accepted: false })
                    }
                  })
                )
              }
            }
            return undefined
          },
          onEngine: (_document, request) => {
            if (request.op === "frame") return frameGeometry
            if (request.op === "frameFocus") return { _tag: "FrameFocus", held: true, active: null }
            if (request.op === "fillGuard" || request.op === "fillDisarm") {
              return { _tag: "FillGuard", held: true, blocked: null, unsafe: false, accepted: false }
            }
            if (request.op === "act" && request.action._tag === "Fill") {
              return {
                _tag: "Ready",
                element: "<p>",
                scrolled: false,
                point: null,
                draggable: false,
                checked: null,
                fill: request.apply ? "guarded" : null,
                selected: null,
                box: { rect: { x: 0, y: 0, width: 100, height: 100 }, scroll: { x: 0, y: 0 } }
              }
            }
            return undefined
          },
          onInput: () =>
            Effect.sync(() => {
              inputs++
            })
        })
        yield* Effect.scoped(Effect.gen(function*() {
          const page = yield* Browser.newPage()
          yield* h.emit({ _tag: "FrameAdded", frame: child, parent: page.id, page: page.id })
          yield* h.commitNavigation(child, "loaded", childDoc, "https://example.com/child")

          // Cleanup 1: child frame navigates, ancestor disarms, child fillDisarm stays in flight.
          const childFill = yield* page.frame(page.locator("iframe")).locator("p").fill("a").pipe(Effect.forkScoped)
          yield* Deferred.await(childInstalling)
          yield* h.startNavigation(child, "pending", "https://example.com/child-next")
          yield* Deferred.await(childRemoving)
          yield* Fiber.interrupt(childFill)

          // Cleanup 2: while child navigates, main-frame fill arms its guard and is interrupted with fillDisarm in flight.
          mainFillStarted = true
          const mainFill = yield* page.locator("p").fill("b").pipe(Effect.forkScoped)
          yield* Deferred.await(mainInstalling)
          yield* Fiber.interrupt(mainFill)
          yield* Deferred.await(mainRemoving)

          // Fail cleanup 1 first (Engine.missing), then succeed cleanup 2 (FillGuard).
          yield* Deferred.succeed(failChildDisarm, undefined)
          yield* TestClock.adjust("10 millis")
          yield* Deferred.succeed(succeedMainDisarm, undefined)
          yield* TestClock.adjust("10 millis")

          const key = yield* page.keyboard.press("a").pipe(
            Deadline.within("100 millis"),
            Effect.result,
            Effect.forkScoped
          )
          yield* TestClock.adjust("100 millis")
          const result = yield* Fiber.join(key)
          assert.strictEqual(inputs, 0)
          assert.strictEqual(result._tag, "Failure")
          assert.strictEqual(warnings.length, 1)
        })).pipe(
          Effect.provide(h.layer),
          Effect.provideService(BrowserClock.CurrentClock, h.clock),
          Effect.provideService(Logger.CurrentLoggers, new Set([logger]))
        )
      })
  )
})
