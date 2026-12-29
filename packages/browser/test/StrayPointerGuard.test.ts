/**
 * Fast unit tests for the multi-document pointer guard: target `decided` precedence, lightweight stray-document
 * arm/disarm scripts (including out-of-order disarm before arm and gesture-start filtering), zero extra work on
 * single-document pages, skipping navigating siblings, and tolerating broken/sandboxed sibling frames.
 */
import { assert, beforeEach, describe, it } from "@effect/vitest"
import { Browser, Deadline, type Dialog, Locator, type PageNavigation, Target, type Url } from "@usestrider/browser"
import * as Clock from "effect/Clock"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import * as TestClock from "effect/testing/TestClock"
import * as Adapter from "../src/internal/adapter.ts"
import * as BrowserImpl from "../src/internal/browser.ts"
import * as BrowserClock from "../src/internal/browserClock.ts"
import * as Engine from "../src/internal/engine.ts"
import * as Fake from "../src/internal/fake.ts"
import * as Runtime from "../src/internal/runtime.ts"
import * as Protocol from "../src/protocol/Protocol.ts"

/** What a harness's adapter says of its answers where the case doesn't. */
let defaultAnswersInTurn = false

const makeHarness = Effect.fnUntraced(function*(options: {
  readonly onEngine?: (
    document: Target.DocumentId,
    request: Engine.Request
  ) => Engine.Response | undefined
  readonly onRealm?: (
    document: Target.DocumentId,
    world: Adapter.World
  ) => Effect.Effect<Target.RealmId, Adapter.AdapterError> | undefined
  readonly onEvaluate?: (
    document: Target.DocumentId,
    realm: Target.RealmId,
    call: Parameters<Adapter.AdapterConnection["evaluate"]>[1]
  ) => Effect.Effect<Adapter.RemoteResult, Adapter.AdapterError> | undefined
  readonly onInput?: (
    events: ReadonlyArray<Adapter.InputEvent>
  ) => Effect.Effect<void | Adapter.FrameEnded, Adapter.AdapterError>
  readonly contentFrame?: Adapter.AdapterConnection["contentFrame"]
  readonly releaseNodes?: Adapter.AdapterConnection["releaseNodes"]
  readonly guardVerdicts?: string
  readonly answersInTurn?: boolean
  /**
   * What a document's stray guard sees of the first press, which it reports as it sees it on a backend that takes
   * turns, as Firefox does.
   */
  readonly sees?: (document: Target.DocumentId) => string | undefined
} = {}) {
  let emitFact!: (fact: Adapter.Fact) => Effect.Effect<void>
  const engineInstalls: Array<Target.DocumentId> = []
  const strayArms: Array<
    {
      readonly document: Target.DocumentId
      readonly guardId: string
      readonly witness: boolean
      /** The arm's scope and sequence number, as its guard reports them. */
      readonly token: string
    }
  > = []
  const strayDisarms: Array<{ readonly document: Target.DocumentId; readonly guardId: string }> = []
  let inputDispatches = 0
  const clock = BrowserClock.fromClock(yield* Effect.service(Clock.Clock))

  const layer = BrowserImpl.layer((sink) =>
    Fake.connect([], {
      info: new Browser.Info(Fake.info),
      capabilities: new Browser.CapabilitySet({
        entries: Fake.capabilities.map((entry) =>
          entry.name === "isolatedWorlds" ? { ...entry, status: "supported" as const, limitations: [] } : entry
        )
      })
    })(sink).pipe(Effect.map((fake): Adapter.AdapterConnection => {
      emitFact = sink
      return {
        ...fake,
        ...(options.guardVerdicts === undefined ? {} : { guardVerdicts: options.guardVerdicts }),
        answersInTurn: options.answersInTurn ?? defaultAnswersInTurn,
        ...((options.answersInTurn ?? defaultAnswersInTurn) ? { guardReports: "test-guard-reports" } : {}),
        realm: (document, world) => {
          const custom = options.onRealm?.(document, world)
          if (custom !== undefined) return custom
          return Effect.succeed(
            Target.RealmId.make(`${document}:${world._tag === "Main" ? "main" : world.name}`)
          )
        },
        contentFrame: options.contentFrame ?? (() => Effect.succeedNone),
        releaseNodes: options.releaseNodes ?? fake.releaseNodes,
        dispatchInput: (_page, events) => {
          inputDispatches++
          const reports = inputDispatches === 1 && (options.answersInTurn ?? defaultAnswersInTurn)
            ? strayArms.flatMap((arm) => {
              const saw = options.sees?.(arm.document)
              return saw === undefined ? [] : [`${arm.token} ${saw}`]
            })
            : []
          return Effect.andThen(
            Effect.forEach(reports, (report) => sink({ _tag: "GuardReported", report }), { discard: true }),
            options.onInput ? options.onInput(events) : Effect.void
          )
        },
        evaluate: Effect.fnUntraced(function*(realm, call) {
          const document = realm.slice(0, realm.lastIndexOf(":")) as Target.DocumentId
          if (call.functionDeclaration === Engine.install) {
            engineInstalls.push(document)
            return { _tag: "Value", value: { type: "string", value: "installed" } } as const
          }
          const readStrayGuardId = () => {
            const scopeArg = call.arguments[0]
            const seqArg = call.arguments[1]
            const scope = scopeArg?._tag === "Value" && scopeArg.value.type === "string" ? scopeArg.value.value : ""
            const seq = seqArg?._tag === "Value" && seqArg.value.type === "number" ? seqArg.value.value : 0
            const pagePart = scope.includes(":") ? scope.slice(scope.indexOf(":") + 1) : scope
            return `${pagePart}:${seq}`
          }
          if (call.functionDeclaration === Runtime.strayPointerGuardArm) {
            const [scope, seq, witness] = call.arguments.map((argument) =>
              argument._tag === "Value" && "value" in argument.value ? argument.value.value : undefined
            )
            strayArms.push({
              document,
              guardId: readStrayGuardId(),
              witness: witness === true,
              token: `${scope} ${seq}`
            })
          }
          if (call.functionDeclaration === Runtime.strayPointerGuardDisarm) {
            strayDisarms.push({ document, guardId: readStrayGuardId() })
          }
          if (options.onEvaluate !== undefined) {
            const custom = options.onEvaluate(document, realm, call)
            if (custom !== undefined) return yield* custom
          }
          if (call.functionDeclaration === Runtime.strayPointerGuardArm) {
            return { _tag: "Value", value: { type: "undefined" } } as const
          }
          if (call.functionDeclaration === Runtime.strayPointerGuardDisarm) {
            return { _tag: "Value", value: { type: "null" } } as const
          }
          if (call.functionDeclaration === Engine.run) {
            const raw = call.arguments[0]
            const request = JSON.parse(
              raw?._tag === "Value" && raw.value.type === "string" ? raw.value.value : "{}"
            ) as Engine.Request
            const override = options.onEngine?.(document, request)
            if (override !== undefined) {
              return { _tag: "Value", value: { type: "string", value: JSON.stringify(override) } } as const
            }
            switch (request.op) {
              case "frame":
                return {
                  _tag: "Value",
                  value: {
                    type: "string",
                    value: JSON.stringify({
                      _tag: "Frame",
                      held: true,
                      scrolled: false,
                      covered: null,
                      scroll: { x: 0, y: 0 },
                      matrix: [1, 0, 0, 0, 1, 0, 0, 0, 1],
                      viewport: { left: 0, top: 0, right: 100, bottom: 100 }
                    })
                  }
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
                  value: {
                    type: "string",
                    value: JSON.stringify({ _tag: "Guarded", blocked: null, decided: true })
                  }
                } as const
              default:
                return {
                  _tag: "Value",
                  value: { type: "string", value: JSON.stringify({ _tag: "Count", count: 0 }) }
                } as const
            }
          }
          if (call.functionDeclaration === Engine.element) {
            return {
              _tag: "Value",
              value: {
                type: "array",
                value: [
                  { type: "node", node: { document, binding: `node:${document}` } },
                  { type: "string", value: `id:${document}` },
                  { type: "string", value: "visible" }
                ]
              }
            } as const
          }
          return { _tag: "Value", value: { type: "undefined" } } as const
        })
      }
    }))
  )

  const commitFrame = Effect.fnUntraced(function*(
    page: Target.NavigableId,
    frame: Target.NavigableId,
    document: Target.DocumentId,
    url: string,
    parent: Target.NavigableId = page
  ) {
    yield* emitFact({ _tag: "FrameAdded", frame, parent, page })
    yield* emitFact({
      _tag: "NavigationStarted",
      navigation: `init:${frame}` as PageNavigation.Id,
      navigable: frame,
      url: url as Url.Url,
      initiatedAs: "crossDocument",
      sameDocument: false
    })
    yield* emitFact({
      _tag: "DocumentCommitted",
      navigable: frame,
      document,
      url: url as Url.Url,
      origin: "https://example.com",
      name: Option.none(),
      createdBy: { _tag: "Navigation", navigation: `init:${frame}` as PageNavigation.Id },
      replaced: Option.none(),
      evidence: "test"
    })
    yield* emitFact({
      _tag: "NavigationEnded",
      navigation: `init:${frame}` as PageNavigation.Id,
      outcome: { _tag: "Committed", document, response: Option.none() },
      evidence: "test"
    })
  })

  return {
    layer,
    clock,
    emit: (fact: Adapter.Fact) => emitFact(fact),
    commitFrame,
    engineInstalls,
    strayArms,
    strayDisarms,
    get inputDispatches() {
      return inputDispatches
    }
  }
})

describe.each([false, true])("multi-document pointer guard, answersInTurn: %s", (answersInTurn) => {
  beforeEach(() => {
    defaultAnswersInTurn = answersInTurn
  })

  it.effect("makes zero stray guard calls on single-document pages, hover, and receivesPointer: false", () =>
    Effect.gen(function*() {
      const child = Target.NavigableId.make("child-1")
      const childDoc = Target.DocumentId.make("child-doc-1")
      const h = yield* makeHarness({ contentFrame: () => Effect.succeedSome(child) })
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        yield* page.locator("#btn").click()
        assert.deepStrictEqual(h.strayArms, [])
        assert.deepStrictEqual(h.strayDisarms, [])

        // Add a child frame: hover and receivesPointer: false still arm nothing.
        yield* h.commitFrame(page.id, child, childDoc, "https://example.com/child")
        yield* page.locator("#btn").hover()
        yield* page.locator("#btn").click({ checks: { receivesPointer: false } })
        assert.deepStrictEqual(h.strayArms, [])
        assert.deepStrictEqual(h.strayDisarms, [])
      })).pipe(Effect.provide(h.layer), Effect.provideService(BrowserClock.CurrentClock, h.clock))
    }))

  it.effect("arms lightweight stray guards without installing engine.ts into unrelated frames", () =>
    Effect.gen(function*() {
      const targetFrame = Target.NavigableId.make("frame-target")
      const targetDoc = Target.DocumentId.make("doc-target")
      const siblingFrame = Target.NavigableId.make("frame-sibling")
      const siblingDoc = Target.DocumentId.make("doc-sibling")
      const h = yield* makeHarness({ contentFrame: () => Effect.succeedSome(targetFrame) })
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        yield* h.commitFrame(page.id, targetFrame, targetDoc, "https://example.com/target")
        yield* h.commitFrame(page.id, siblingFrame, siblingDoc, "https://example.com/sibling")

        yield* page.frame(page.locator("#target")).locator("#pay").click()

        assert.notInclude(h.engineInstalls, siblingDoc)
        assert.include(h.strayArms.map((entry) => entry.document), siblingDoc)
        assert.include(h.strayDisarms.map((entry) => entry.document), siblingDoc)
        assert.notInclude(h.strayArms.map((entry) => entry.document), targetDoc)
        assert.strictEqual(h.strayArms.length, 2) // main doc + sibling doc
        assert.strictEqual(h.strayDisarms.length, 2)
      })).pipe(Effect.provide(h.layer), Effect.provideService(BrowserClock.CurrentClock, h.clock))
    }))

  for (const interruption of ["dialog", "navigation", "deadline"] as const) {
    it.effect(`handles a ${interruption} during the frame lookup for a click`, () =>
      Effect.gen(function*() {
        const held = Deferred.makeUnsafe<void>()
        const release = Deferred.makeUnsafe<void>()
        let disarms = 0
        const h = yield* makeHarness({
          releaseNodes: () =>
            interruption === "deadline"
              ? Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release)))
              : Effect.void,
          onEngine: (_document, request) => {
            if (request.op === "disarm") disarms++
            if (request.op !== "act") return undefined
            return {
              _tag: "Ready",
              element: "<iframe>",
              scrolled: false,
              point: { x: 10, y: 10 },
              shows: true,
              draggable: false,
              checked: null,
              fill: null,
              selected: null,
              box: { rect: { x: 0, y: 0, width: 100, height: 100 }, scroll: { x: 0, y: 0 } }
            }
          },
          onEvaluate: (_document, _realm, call) =>
            interruption !== "deadline" && call.functionDeclaration === Engine.element
              ? Deferred.succeed(held, undefined).pipe(Effect.andThen(Effect.never))
              : undefined
        })
        yield* Effect.scoped(Effect.gen(function*() {
          const page = yield* Browser.newPage({ dialogs: "leaveOpen" })
          yield* h.commitFrame(
            page.id,
            Target.NavigableId.make("child"),
            Target.DocumentId.make("doc"),
            "https://example.com/child"
          )
          const clicking = yield* page.locator("#target").click().pipe(
            Deadline.within("5 seconds"),
            Effect.flip,
            Effect.forkScoped
          )
          yield* Deferred.await(held)
          if (interruption === "deadline") {
            // The browser has answered both lookups but has not yet acknowledged releasing the node.
            yield* TestClock.adjust("6 seconds")
            const answered = clicking.pollUnsafe() !== undefined
            yield* Deferred.succeed(release, undefined)
            assert.isTrue(answered, "node cleanup held the caller past its deadline")
            return
          }
          if (interruption === "dialog") {
            yield* h.emit({
              _tag: "ObligationOpened",
              obligation: "prompt-1" as Adapter.ObligationId,
              subject: {
                _tag: "Prompt",
                page: page.id,
                prompt: "prompt-1" as Dialog.PromptId,
                kind: "alert",
                message: "Hold on",
                defaultValue: ""
              }
            })
          } else {
            yield* h.emit({
              _tag: "NavigationStarted",
              navigation: "next" as PageNavigation.Id,
              navigable: page.id,
              url: "https://example.com/next" as Url.Url,
              initiatedAs: "crossDocument",
              sameDocument: false
            })
          }
          yield* TestClock.adjust("10 millis")
          const earlyDisarms = disarms
          const answered = clicking.pollUnsafe() !== undefined
          // Let a held call reach its deadline so the scope can close even on failure.
          yield* TestClock.adjust("5 seconds")
          assert.strictEqual(h.inputDispatches, 0)
          assert.strictEqual(earlyDisarms, 1)
          if (interruption === "dialog") {
            assert.isTrue(answered)
            const error = yield* Fiber.join(clicking)
            assert.isTrue(Locator.isLocatorError(error))
            if (Locator.isLocatorError(error)) assert.strictEqual(error.reason._tag, "PromptBlocking")
          }
        })).pipe(Effect.provide(h.layer), Effect.provideService(BrowserClock.CurrentClock, h.clock))
      }))
  }

  for (
    const { change, landed } of [
      { change: "starts navigating", landed: true },
      { change: "starts navigating", landed: false },
      { change: "commits a navigation", landed: true },
      { change: "commits a navigation", landed: false },
      { change: "detaches", landed: true },
      { change: "detaches", landed: false }
    ]
  ) {
    const title = landed
      ? `never replays a double-click when the witness ${change} during target removal`
      : `retries a stopped click when the blocking frame ${change} during target removal`
    it.effect(title, () =>
      Effect.gen(function*() {
        const frame = Target.NavigableId.make("frame-shown")
        const shown = Target.DocumentId.make("doc-shown")
        const sibling = Target.DocumentId.make("doc-sibling")
        const release = Deferred.makeUnsafe<void>()
        const other = Target.NavigableId.make("sibling")
        let gestures = 0
        const h = yield* makeHarness({
          contentFrame: () => Effect.succeedSome(frame),
          sees: (document) => document === shown ? "!" : "div#cover (in another document)",
          onInput: () =>
            Effect.sync(() => {
              gestures++
            }),
          onEngine: (_document, request) =>
            landed && request.op === "act"
              ? {
                _tag: "Ready",
                element: "<iframe>",
                scrolled: false,
                point: { x: 10, y: 10 },
                shows: true,
                draggable: false,
                checked: null,
                fill: null,
                selected: null
              }
              : undefined,
          onEvaluate: (document, _realm, call) => {
            if (gestures !== 1) return undefined
            if (call.functionDeclaration === Engine.run) {
              const raw = call.arguments[0]
              if (
                raw?._tag === "Value" && raw.value.type === "string" &&
                (JSON.parse(raw.value.value) as Engine.Request).op === "disarm"
              ) {
                return Deferred.await(release).pipe(Effect.as({
                  _tag: "Value" as const,
                  value: {
                    type: "string" as const,
                    value: JSON.stringify({ _tag: "Guarded", blocked: null, decided: false })
                  }
                }))
              }
            }
            if (call.functionDeclaration !== Runtime.strayPointerGuardDisarm) return undefined
            // A sibling stopped the only press, or the second after the first landed in the shown frame.
            const answer: Effect.Effect<Adapter.RemoteResult> = document === shown
              ? Effect.succeed({ _tag: "Value" as const, value: { type: "boolean" as const, value: true } })
              : Effect.succeed({
                _tag: "Value" as const,
                value: { type: "string" as const, value: "div#cover (in another document)" }
              })
            // Allow a round trip before the old document ends. An answer still in flight then is lost.
            return change === "starts navigating" ? answer : Effect.delay(answer, "1 millis")
          }
        })
        yield* Effect.scoped(Effect.gen(function*() {
          const page = yield* Browser.newPage()
          if (landed) yield* h.commitFrame(page.id, frame, shown, "https://example.com/shown")
          yield* h.commitFrame(page.id, other, sibling, "https://example.com/other")
          const target = page.locator("#target")
          const clicking = yield* (landed ? target.dblclick() : target.click()).pipe(Effect.forkScoped)
          yield* TestClock.adjust(change === "starts navigating" ? "1 millis" : "2 millis")
          assert.strictEqual(h.inputDispatches, 1)
          const navigable = landed ? frame : other
          if (change === "detaches") {
            yield* h.emit({
              _tag: "NavigableRemoved",
              navigable,
              reason: new Target.FrameDetached({}),
              evidence: "test"
            })
          } else {
            const navigation = "next" as PageNavigation.Id
            const url = "https://example.com/next" as Url.Url
            yield* h.emit({
              _tag: "NavigationStarted",
              navigation,
              navigable,
              url,
              initiatedAs: "crossDocument",
              sameDocument: false
            })
            if (change === "commits a navigation") {
              const document = Target.DocumentId.make("doc-next")
              yield* h.emit({
                _tag: "DocumentCommitted",
                navigable,
                document,
                url,
                origin: "https://example.com",
                name: Option.none(),
                createdBy: { _tag: "Navigation", navigation },
                replaced: Option.some(landed ? shown : sibling),
                evidence: "test"
              })
              yield* h.emit({
                _tag: "NavigationEnded",
                navigation,
                outcome: { _tag: "Committed", document, response: Option.none() },
                evidence: "test"
              })
            }
          }
          yield* TestClock.adjust("1 millis")
          yield* Deferred.succeed(release, undefined)
          if (change !== "starts navigating") yield* TestClock.adjust("2 millis")
          yield* Fiber.join(clicking)
          assert.strictEqual(h.inputDispatches, landed ? 1 : 2)
        })).pipe(Effect.provide(h.layer), Effect.provideService(BrowserClock.CurrentClock, h.clock))
      }))
  }

  it.effect("never replays a gesture a witness in a frame nested in the target's saw land", () =>
    Effect.gen(function*() {
      const targetFrame = Target.NavigableId.make("frame-target")
      const nestedDoc = Target.DocumentId.make("doc-nested")
      const siblingDoc = Target.DocumentId.make("doc-sibling")
      const h = yield* makeHarness({
        contentFrame: () => Effect.succeedSome(targetFrame),
        onEngine: (_document, request) =>
          request.op === "act"
            ? {
              _tag: "Ready",
              element: "<iframe>",
              scrolled: false,
              point: { x: 10, y: 10 },
              shows: true,
              draggable: false,
              checked: null,
              fill: null,
              selected: null,
              box: { rect: { x: 0, y: 0, width: 100, height: 100 }, scroll: { x: 0, y: 0 } }
            }
            : request.op === "disarm"
            ? { _tag: "Guarded", blocked: null, decided: false }
            : undefined,
        onEvaluate: (document, _realm, call) => {
          if (call.functionDeclaration !== Runtime.strayPointerGuardDisarm) return undefined
          return document === nestedDoc
            ? Effect.succeed({ _tag: "Value" as const, value: { type: "boolean" as const, value: true } })
            : document === siblingDoc
            ? Effect.succeed({
              _tag: "Value" as const,
              value: { type: "string" as const, value: "div#cover (in another document)" }
            })
            : undefined
        }
      })
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        yield* h.commitFrame(page.id, targetFrame, Target.DocumentId.make("doc-target"), "https://example.com/target")
        yield* h.commitFrame(
          page.id,
          Target.NavigableId.make("frame-nested"),
          nestedDoc,
          "https://example.com/nested",
          targetFrame
        )
        yield* h.commitFrame(page.id, Target.NavigableId.make("frame-sibling"), siblingDoc, "https://example.com/other")
        yield* page.locator("#target").dblclick()
        assert.strictEqual(h.inputDispatches, 1)
        assert.sameMembers(
          h.strayArms.filter((entry) => entry.witness).map((entry) => entry.document),
          [Target.DocumentId.make("doc-target"), nestedDoc]
        )
      })).pipe(Effect.provide(h.layer), Effect.provideService(BrowserClock.CurrentClock, h.clock))
    }))

  const shownHarness = Effect.fnUntraced(function*(options: {
    readonly shows: boolean
    readonly lookup?: Effect.Effect<Option.Option<Target.NavigableId>, Adapter.AdapterError>
  }) {
    const calls = { contentFrame: 0, elementAt: 0 }
    const childDoc = Target.DocumentId.make("child-doc-1")
    const h = yield* makeHarness({
      contentFrame: () =>
        Effect.suspend(() => {
          calls.contentFrame++
          return options.lookup ?? Effect.succeedNone
        }),
      onEngine: (_document, request) =>
        request.op === "act"
          ? {
            _tag: "Ready",
            element: "<iframe>",
            scrolled: false,
            point: { x: 10, y: 10 },
            ...(options.shows ? { shows: true } : {}),
            draggable: false,
            checked: null,
            fill: null,
            selected: null,
            box: { rect: { x: 0, y: 0, width: 100, height: 100 }, scroll: { x: 0, y: 0 } }
          }
          : undefined,
      onEvaluate: (_document, _realm, call) => {
        if (call.functionDeclaration === Engine.element) {
          const raw = call.arguments[0]
          if (raw?._tag === "Value" && raw.value.type === "string" && raw.value.value.includes(`"at"`)) {
            calls.elementAt++
          }
        }
        return undefined
      }
    })
    const click = Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      yield* h.commitFrame(page.id, Target.NavigableId.make("child-1"), childDoc, "https://example.com/child")
      yield* page.locator("#target").click()
    })).pipe(Effect.provide(h.layer), Effect.provideService(BrowserClock.CurrentClock, h.clock))
    yield* click
    return { calls, h, childDoc }
  })

  it.effect("looks up no frame for a target that isn't over one", () =>
    Effect.gen(function*() {
      const { calls, childDoc, h } = yield* shownHarness({ shows: false })
      assert.deepStrictEqual(calls, { contentFrame: 0, elementAt: 0 })
      assert.deepStrictEqual(h.strayArms.map((entry) => entry.document), [childDoc])
    }))

  it.effect("clicks when the frame lookup finds its document gone", () =>
    Effect.gen(function*() {
      const gone = new Adapter.AdapterError({
        reason: {
          _tag: "Gone",
          target: { _tag: "Document", id: Target.DocumentId.make("gone") },
          reason: new Target.DocumentReplaced({})
        }
      })
      const { calls, childDoc, h } = yield* shownHarness({ shows: true, lookup: Effect.fail(gone) })
      assert.deepStrictEqual(calls, { contentFrame: 1, elementAt: 1 })
      assert.strictEqual(h.inputDispatches, 1)
      assert.deepStrictEqual(h.strayArms.map((entry) => entry.document), [childDoc])
    }))

  it.effect("arms a witness in each child frame when the backend can't say which one the target shows", () =>
    Effect.gen(function*() {
      const unsupported = new Adapter.AdapterError({
        reason: { _tag: "Unsupported", capability: "frames.contentFrame", hint: "" }
      })
      const { h } = yield* shownHarness({ shows: true, lookup: Effect.fail(unsupported) })
      assert.strictEqual(h.inputDispatches, 1)
      assert.deepStrictEqual(h.strayArms.map((entry) => entry.witness), [true])
    }))

  // What a gesture whose target's frame detached under it does, by what is known of it: the presses written to that
  // frame, its guard's answer, and what another document's guard or witness saw
  const silent = { blocked: null, decided: false }
  const stopped = "+button#decoy (in another document)"
  const accepted = { blocked: null, decided: true }
  for (
    const [title, presses, target, stray, outcome, gesture] of [
      ["counts as sent where the target's guard accepted it", 1, { blocked: null, decided: true }, undefined, "sent"],
      ["completes a drag whose source's guard accepted it", 1, accepted, undefined, "sent", "dragTo"],
      ["checks a drag again where no press was written", 0, silent, undefined, "again", "dragTo"],
      [
        "fails a drag whose press was written and nothing says where it went",
        1,
        silent,
        undefined,
        "unknown",
        "dragTo"
      ],
      ["counts as sent where a witness saw it land", 1, silent, true, "sent"],
      ["is sent again where the target's guard stopped it", 1, { blocked: "div", decided: true }, undefined, "again"],
      ["is sent again where no press was written", 0, silent, undefined, "again"],
      ["is sent again where its one press was stopped in another document", 1, silent, stopped, "again"],
      ["fails where its press was written and nothing says where it went", 1, silent, undefined, "unknown"],
      ["fails where one of two presses was stopped and nothing says of the other", 2, silent, stopped, "unknown"]
    ] as const
  ) {
    it.effect(`a gesture whose frame detached ${title}`, () =>
      Effect.gen(function*() {
        const frame = Target.NavigableId.make("gone-frame")
        const doc = Target.DocumentId.make("gone-document")
        const siblingFrame = Target.NavigableId.make("sibling-frame")
        const siblingDoc = Target.DocumentId.make("sibling-document")
        let gestures = 0
        const h = yield* makeHarness({
          contentFrame: () => Effect.succeedSome(frame),
          // The frame detaches under the first gesture alone
          onInput: () => Effect.sync(() => ++gestures === 1 ? { presses } : undefined),
          onEngine: (document, request) =>
            document === doc && request.op === "disarm" && gestures === 1
              ? { _tag: "Guarded", ...target }
              : undefined,
          onEvaluate: (document, _realm, call) =>
            document === siblingDoc && call.functionDeclaration === Runtime.strayPointerGuardDisarm &&
              gestures === 1 && stray !== undefined
              ? Effect.succeed({
                _tag: "Value" as const,
                // A witness answers `true`; a guard that stopped a press, what it landed on
                value: stray === true
                  ? { type: "boolean" as const, value: stray }
                  : { type: "string" as const, value: stray }
              })
              : undefined
        })
        yield* Effect.scoped(Effect.gen(function*() {
          const page = yield* Browser.newPage()
          yield* h.commitFrame(page.id, frame, doc, "https://example.com/child")
          yield* h.commitFrame(page.id, siblingFrame, siblingDoc, "https://example.com/sibling")
          const source = page.frame(page.locator("#target")).locator("#go")
          const exit = yield* (gesture === "dragTo" ? source.dragTo(page.locator("#drop")) : source.dblclick()).pipe(
            Effect.exit
          )
          assert.strictEqual(h.inputDispatches, outcome === "again" ? 2 : 1)
          if (outcome !== "unknown") return assert.isTrue(Exit.isSuccess(exit))
          const error = yield* Effect.flip(Effect.suspend(() => exit))
          assert.instanceOf(error, Locator.LocatorError)
          assert.strictEqual(error.reason._tag, "BackendFailure")
          assert.include(error.message, "whether the press landed is unknown")
          assert.strictEqual(error.diagnostics.dispatch._tag, "MayHaveBeenSent")
        })).pipe(Effect.provide(h.layer), Effect.provideService(BrowserClock.CurrentClock, h.clock))
      }))
  }

  it.effect("never retries dblclick once the target guard already decided (accepted click 1)", () =>
    Effect.gen(function*() {
      const targetFrame = Target.NavigableId.make("frame-target")
      const targetDoc = Target.DocumentId.make("doc-target")
      const siblingFrame = Target.NavigableId.make("frame-sibling")
      const siblingDoc = Target.DocumentId.make("doc-sibling")
      const h = yield* makeHarness({
        contentFrame: () => Effect.succeedSome(targetFrame),
        onEngine: (document, request) =>
          document === targetDoc && request.op === "disarm"
            ? { _tag: "Guarded", blocked: null, decided: true }
            : undefined,
        onEvaluate: (document, _realm, call) =>
          document === siblingDoc && call.functionDeclaration === Runtime.strayPointerGuardDisarm
            ? Effect.succeed({
              _tag: "Value" as const,
              value: { type: "string" as const, value: "button#decoy (in another document)" }
            })
            : undefined
      })
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        yield* h.commitFrame(page.id, targetFrame, targetDoc, "https://example.com/target")
        yield* h.commitFrame(page.id, siblingFrame, siblingDoc, "https://example.com/sibling")

        yield* page.frame(page.locator("#target")).locator("#pay").dblclick()
        assert.strictEqual(h.inputDispatches, 1)
      })).pipe(Effect.provide(h.layer), Effect.provideService(BrowserClock.CurrentClock, h.clock))
    }))

  it.effect("keeps Chromium's accepted verdict when the target document cannot confirm it on removal", () =>
    Effect.gen(function*() {
      const frame = Target.NavigableId.make("tap-frame")
      const doc = Target.DocumentId.make("tap-document")
      const h = yield* makeHarness({
        guardVerdicts: "__striderGuardVerdict",
        contentFrame: () => Effect.succeedSome(frame),
        onInput: (): Effect.Effect<void> =>
          h.emit({ _tag: "GuardDecided", token: h.strayArms.at(-1)!.guardId, blocked: null }),
        onEngine: (_document, request) =>
          request.op === "disarm" ? { _tag: "Guarded", blocked: null, decided: false } : undefined,
        onEvaluate: (_document, _realm, call): Effect.Effect<Adapter.RemoteResult> | undefined =>
          call.functionDeclaration === Runtime.strayPointerGuardDisarm && h.inputDispatches === 1
            ? Effect.succeed({ _tag: "Value", value: { type: "string", value: "body (in another document)" } })
            : undefined
      })
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        yield* h.commitFrame(page.id, frame, doc, "https://example.com/child")
        yield* page.frame(page.locator("iframe")).locator("#go").tap()
        assert.strictEqual(h.inputDispatches, 1, "the accepted gesture must not be replayed")
      })).pipe(Effect.provide(h.layer), Effect.provideService(BrowserClock.CurrentClock, h.clock))
    }))

  it.effect("honors a blocked target verdict received while an unblocked sibling finishes cleanup", () =>
    Effect.gen(function*() {
      const frame = Target.NavigableId.make("target-frame")
      const doc = Target.DocumentId.make("target-document")
      const targetReplied = Deferred.makeUnsafe<void>()
      const releaseSibling = Deferred.makeUnsafe<void>()
      const h = yield* makeHarness({
        guardVerdicts: "__striderGuardVerdict",
        contentFrame: () => Effect.succeedSome(frame),
        onEngine: (document, request) => {
          if (document !== doc || request.op !== "disarm" || h.inputDispatches !== 1) return undefined
          Deferred.doneUnsafe(targetReplied, Effect.void)
          return { _tag: "Guarded", blocked: null, decided: false }
        },
        onEvaluate: (_document, _realm, call): Effect.Effect<Adapter.RemoteResult> | undefined =>
          call.functionDeclaration === Runtime.strayPointerGuardDisarm && h.inputDispatches === 1
            ? Deferred.await(releaseSibling).pipe(Effect.as({ _tag: "Value", value: { type: "null" } }))
            : undefined
      })
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        yield* h.commitFrame(page.id, frame, doc, "https://example.com/child")
        const click = yield* page.frame(page.locator("iframe")).locator("#go").click().pipe(Effect.forkScoped)
        yield* Deferred.await(targetReplied)
        yield* Effect.yieldNow
        yield* h.emit({ _tag: "GuardDecided", token: h.strayArms[0]!.guardId, blocked: "div#cover" })
        yield* Deferred.succeed(releaseSibling, undefined)
        yield* Fiber.join(click)
        assert.strictEqual(h.inputDispatches, 2, "a blocked first gesture must be retried")
      })).pipe(Effect.provide(h.layer), Effect.provideService(BrowserClock.CurrentClock, h.clock))
    }))

  it.effect("retries when target guard was undecided and a stray document reported a block", () =>
    Effect.gen(function*() {
      const targetFrame = Target.NavigableId.make("frame-target")
      const targetDoc = Target.DocumentId.make("doc-target")
      const siblingFrame = Target.NavigableId.make("frame-sibling")
      const siblingDoc = Target.DocumentId.make("doc-sibling")
      let attempt = 0
      const h = yield* makeHarness({
        contentFrame: () => Effect.succeedSome(targetFrame),
        onEngine: (document, request) => {
          if (document === targetDoc && request.op === "disarm") {
            return { _tag: "Guarded", blocked: null, decided: attempt > 1 }
          }
          return undefined
        },
        onInput: () =>
          Effect.sync(() => {
            attempt++
          }),
        onEvaluate: (document, _realm, call) =>
          document === siblingDoc && call.functionDeclaration === Runtime.strayPointerGuardDisarm
            ? Effect.succeed({
              _tag: "Value" as const,
              value: attempt === 1
                ? { type: "string" as const, value: "button#decoy (in another document)" }
                : { type: "null" as const }
            })
            : undefined
      })
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        yield* h.commitFrame(page.id, targetFrame, targetDoc, "https://example.com/target")
        yield* h.commitFrame(page.id, siblingFrame, siblingDoc, "https://example.com/sibling")

        yield* page.frame(page.locator("#target")).locator("#pay").click()
        assert.strictEqual(h.inputDispatches, 2)
      })).pipe(Effect.provide(h.layer), Effect.provideService(BrowserClock.CurrentClock, h.clock))
    }))

  it.effect("does not stall on held target disarm when a stray document blocked and sourceFrame starts navigating", () =>
    Effect.gen(function*() {
      const targetFrame = Target.NavigableId.make("frame-target")
      const targetDoc1 = Target.DocumentId.make("doc-target-1")
      const targetDoc2 = Target.DocumentId.make("doc-target-2")
      const siblingFrame = Target.NavigableId.make("frame-sibling")
      const siblingDoc = Target.DocumentId.make("doc-sibling")
      const targetDisarmStarted = Deferred.makeUnsafe<void>()
      const releaseTargetDisarm = Deferred.makeUnsafe<void>()
      let attempt = 0
      const h = yield* makeHarness({
        guardVerdicts: "__strider_guard__",
        contentFrame: () => Effect.succeedSome(targetFrame),
        onInput: () =>
          Effect.sync(() => {
            attempt++
          }),
        onEvaluate: (document, _realm, call) => {
          if (document === targetDoc1 && call.functionDeclaration === Engine.run) {
            const raw = call.arguments[0]
            const request = JSON.parse(
              raw?._tag === "Value" && raw.value.type === "string" ? raw.value.value : "{}"
            ) as Engine.Request
            if (request.op === "disarm") {
              // Chromium holds target disarm while targetFrame navigates; target never saw the click.
              return Deferred.succeed(targetDisarmStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseTargetDisarm)),
                Effect.as({
                  _tag: "Value" as const,
                  value: {
                    type: "string" as const,
                    value: JSON.stringify({ _tag: "Guarded", blocked: null, decided: false })
                  }
                })
              )
            }
          }
          if (document === siblingDoc && call.functionDeclaration === Runtime.strayPointerGuardDisarm) {
            return Effect.succeed({
              _tag: "Value" as const,
              value: attempt === 1
                ? { type: "string" as const, value: "button#decoy (in another document)" }
                : { type: "null" as const }
            })
          }
          return undefined
        }
      })
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        yield* h.commitFrame(page.id, targetFrame, targetDoc1, "https://example.com/target")
        yield* h.commitFrame(page.id, siblingFrame, siblingDoc, "https://example.com/sibling")

        const clickFiber = yield* page.frame(page.locator("#target")).locator("#pay").click().pipe(
          Deadline.within("5 seconds"),
          Effect.forkScoped
        )
        yield* Deferred.await(targetDisarmStarted)
        // Start navigation on sourceFrame while target disarm is held and stray already reported a block.
        yield* h.emit({
          _tag: "NavigationStarted",
          navigation: "nav-target" as PageNavigation.Id,
          navigable: targetFrame,
          url: "https://example.com/target-2" as Url.Url,
          initiatedAs: "crossDocument",
          sameDocument: false
        })
        // Because disarmSent stopped waiting on targetDoc1's held disarm, clickFiber released page.input and is now
        // waiting for targetFrame's navigation — so an unrelated main-frame click succeeds immediately.
        yield* page.locator("#main").click().pipe(Deadline.within("1 second"))
        // Commit the new document and end navigation; targetDoc1's held disarm is still blocked until we release it.
        yield* h.emit({
          _tag: "DocumentCommitted",
          navigable: targetFrame,
          document: targetDoc2,
          url: "https://example.com/target-2" as Url.Url,
          origin: "https://example.com",
          name: Option.none(),
          createdBy: { _tag: "Navigation", navigation: "nav-target" as PageNavigation.Id },
          replaced: Option.some(targetDoc1),
          evidence: "test"
        })
        yield* h.emit({
          _tag: "NavigationEnded",
          navigation: "nav-target" as PageNavigation.Id,
          outcome: {
            _tag: "Committed",
            document: targetDoc2,
            response: Option.none()
          },
          evidence: "test"
        })
        yield* Fiber.join(clickFiber)
        // 1 diverted click on targetDoc1 + 1 main-frame click + 1 retried click on targetDoc2
        assert.strictEqual(h.inputDispatches, 3)
        yield* Deferred.succeed(releaseTargetDisarm, undefined)
      })).pipe(Effect.provide(h.layer), Effect.provideService(BrowserClock.CurrentClock, h.clock))
    }))

  it.effect("skips navigating sibling frames and does not stall if a sibling starts navigating while arming", () =>
    Effect.gen(function*() {
      const targetFrame = Target.NavigableId.make("frame-target")
      const targetDoc = Target.DocumentId.make("doc-target")
      const alreadyNavigating = Target.NavigableId.make("frame-nav-1")
      const alreadyNavigatingDoc = Target.DocumentId.make("doc-nav-1")
      const stallsWhileArming = Target.NavigableId.make("frame-nav-2")
      const stallsWhileArmingDoc = Target.DocumentId.make("doc-nav-2")
      const armStalled = Deferred.makeUnsafe<void>()
      const releaseStalled = Deferred.makeUnsafe<void>()
      const h = yield* makeHarness({
        contentFrame: () => Effect.succeedSome(targetFrame),
        onEvaluate: (document, _realm, call) => {
          if (document === stallsWhileArmingDoc && call.functionDeclaration === Runtime.strayPointerGuardArm) {
            return Deferred.succeed(armStalled, undefined).pipe(
              Effect.andThen(Deferred.await(releaseStalled)),
              Effect.as({ _tag: "Value" as const, value: { type: "undefined" as const } })
            )
          }
          if (document === stallsWhileArmingDoc && call.functionDeclaration === Runtime.strayPointerGuardDisarm) {
            return Deferred.await(releaseStalled).pipe(
              Effect.as({ _tag: "Value" as const, value: { type: "null" as const } })
            )
          }
          return undefined
        }
      })
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        yield* h.commitFrame(page.id, targetFrame, targetDoc, "https://example.com/target")
        yield* h.commitFrame(page.id, alreadyNavigating, alreadyNavigatingDoc, "https://example.com/nav1")
        yield* h.commitFrame(page.id, stallsWhileArming, stallsWhileArmingDoc, "https://example.com/nav2")

        // First sibling is already navigating before click starts.
        yield* h.emit({
          _tag: "NavigationStarted",
          navigation: "nav-sib-1" as PageNavigation.Id,
          navigable: alreadyNavigating,
          url: "https://example.com/slow1" as Url.Url,
          initiatedAs: "crossDocument",
          sameDocument: false
        })

        const clickFiber = yield* page.frame(page.locator("#target")).locator("#pay").click().pipe(
          Deadline.within("5 seconds"),
          Effect.forkScoped
        )
        // Second sibling begins navigating while its arm call is in flight.
        yield* Deferred.await(armStalled)
        yield* h.emit({
          _tag: "NavigationStarted",
          navigation: "nav-sib-2" as PageNavigation.Id,
          navigable: stallsWhileArming,
          url: "https://example.com/slow2" as Url.Url,
          initiatedAs: "crossDocument",
          sameDocument: false
        })

        yield* Fiber.join(clickFiber)
        assert.notInclude(h.strayArms.map((entry) => entry.document), alreadyNavigatingDoc)
        assert.notInclude(h.strayDisarms.map((entry) => entry.document), alreadyNavigatingDoc)
        // Second sibling was recorded in armedOthers before arming, so detached disarm was queued for it.
        assert.include(h.strayDisarms.map((entry) => entry.document), stallsWhileArmingDoc)
        yield* Deferred.succeed(releaseStalled, undefined)
      })).pipe(Effect.provide(h.layer), Effect.provideService(BrowserClock.CurrentClock, h.clock))
    }))

  it.effect("keeps subsequent mouse input behind live sibling cleanup after interruption", () =>
    Effect.gen(function*() {
      const child = Target.NavigableId.make("child")
      const doc = Target.DocumentId.make("child-document")
      const lookingUpRealm = Deferred.makeUnsafe<void>()
      const releaseRealm = Deferred.makeUnsafe<void>()
      let sent = false
      const h = yield* makeHarness({
        onInput: () =>
          Effect.sync(() => {
            sent = true
          }),
        onRealm: (document, world) =>
          document === doc && sent
            ? Deferred.succeed(lookingUpRealm, undefined).pipe(
              Effect.andThen(Deferred.await(releaseRealm)),
              Effect.as(Target.RealmId.make(`${document}:${world._tag === "Main" ? "main" : world.name}`))
            )
            : undefined
      })
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        yield* h.commitFrame(page.id, child, doc, "https://example.com/child")
        const first = yield* page.locator("#main").click().pipe(Effect.forkScoped)
        yield* Deferred.await(lookingUpRealm)
        yield* Fiber.interrupt(first).pipe(Effect.forkScoped)
        const next = yield* page.mouse.click({ x: 10, y: 10 }).pipe(Effect.forkScoped)
        yield* TestClock.adjust("10 millis")
        assert.isEmpty(h.strayDisarms)
        assert.strictEqual(h.inputDispatches, 1, "the next gesture must wait for the installed guard to come off")
        yield* Deferred.succeed(releaseRealm, undefined)
        yield* Fiber.join(next)
        assert.strictEqual(h.inputDispatches, 2)
      })).pipe(Effect.provide(h.layer), Effect.provideService(BrowserClock.CurrentClock, h.clock))
    }))

  it.effect("waits for the drag destination if its navigation begins while stray guards are arming", () =>
    Effect.gen(function*() {
      const frame = Target.NavigableId.make("destination")
      const doc = Target.DocumentId.make("destination-doc")
      const arming = Deferred.makeUnsafe<void>()
      const h = yield* makeHarness({
        contentFrame: () => Effect.succeedSome(frame),
        onEvaluate: (document, _realm, call) =>
          document === doc && call.functionDeclaration === Runtime.strayPointerGuardArm
            ? Deferred.succeed(arming, undefined).pipe(Effect.andThen(Effect.never))
            : undefined
      })
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        yield* h.commitFrame(page.id, frame, doc, "https://example.com/destination")
        yield* page.locator("#source").dragTo(page.frame(page.locator("iframe")).locator("#drop")).pipe(
          Effect.forkScoped
        )
        yield* Deferred.await(arming)
        yield* h.emit({
          _tag: "NavigationStarted",
          navigation: "destination-navigation" as PageNavigation.Id,
          navigable: frame,
          url: "https://example.com/next" as Url.Url,
          initiatedAs: "crossDocument",
          sameDocument: false
        })
        yield* TestClock.adjust("10 millis")
        assert.strictEqual(h.inputDispatches, 0, "drag input must wait for the destination navigation")
      })).pipe(Effect.provide(h.layer), Effect.provideService(BrowserClock.CurrentClock, h.clock))
    }))

  it.effect("tolerates sandboxed, crashed, throwing, and tampered sibling frames while preserving PromptBlocking", () =>
    Effect.gen(function*() {
      const targetFrame = Target.NavigableId.make("frame-target")
      const targetDoc = Target.DocumentId.make("doc-target")
      const sandboxedFrame = Target.NavigableId.make("frame-sandbox")
      const sandboxedDoc = Target.DocumentId.make("doc-sandbox")
      const crashedFrame = Target.NavigableId.make("frame-crashed")
      const crashedDoc = Target.DocumentId.make("doc-crashed")
      const throwingFrame = Target.NavigableId.make("frame-throwing")
      const throwingDoc = Target.DocumentId.make("doc-throwing")
      const tamperedFrame = Target.NavigableId.make("frame-tampered")
      const tamperedDoc = Target.DocumentId.make("doc-tampered")
      const h = yield* makeHarness({
        contentFrame: () => Effect.succeedSome(targetFrame),
        onRealm: (document) => {
          if (document === sandboxedDoc) {
            return Effect.fail(
              new Adapter.AdapterError({
                reason: {
                  _tag: "Protocol",
                  error: new Protocol.ProtocolError({
                    reason: new Protocol.Rejected({
                      method: "Page.createIsolatedWorld",
                      reason: "Unrecognized",
                      code: -32000,
                      description: "Sandboxed iframe without allow-scripts"
                    })
                  })
                }
              })
            )
          }
          if (document === crashedDoc) {
            return Effect.fail(
              new Adapter.AdapterError({
                reason: {
                  _tag: "Gone",
                  target: { _tag: "Frame", id: crashedFrame },
                  reason: new Target.PageCrashed({})
                }
              })
            )
          }
          return undefined
        },
        onEvaluate: (document, _realm, call) => {
          if (
            document === throwingDoc &&
            (call.functionDeclaration === Runtime.strayPointerGuardArm ||
              call.functionDeclaration === Runtime.strayPointerGuardDisarm)
          ) {
            return Effect.succeed({
              _tag: "Exception" as const,
              text: "TypeError: frozen global",
              exception: { type: "string" as const, value: "TypeError: frozen global" },
              stack: Option.none()
            })
          }
          if (document === tamperedDoc && call.functionDeclaration === Runtime.strayPointerGuardDisarm) {
            // Invalid forged text must be rejected defensively by validateStrayBlocked.
            return Effect.succeed({
              _tag: "Value" as const,
              value: { type: "string" as const, value: "forged secret payload" }
            })
          }
          return undefined
        }
      })
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        yield* h.commitFrame(page.id, targetFrame, targetDoc, "https://example.com/target")
        yield* h.commitFrame(page.id, sandboxedFrame, sandboxedDoc, "https://example.com/sandbox")
        yield* h.commitFrame(page.id, crashedFrame, crashedDoc, "https://example.com/crashed")
        yield* h.commitFrame(page.id, throwingFrame, throwingDoc, "https://example.com/throwing")
        yield* h.commitFrame(page.id, tamperedFrame, tamperedDoc, "https://example.com/tampered")

        yield* page.frame(page.locator("#target")).locator("#pay").click()
        assert.strictEqual(h.inputDispatches, 1)
      })).pipe(Effect.provide(h.layer), Effect.provideService(BrowserClock.CurrentClock, h.clock))

      // PromptBlocking during stray arming is still surfaced promptly.
      const blockedArm = Deferred.makeUnsafe<void>()
      const hPrompt = yield* makeHarness({
        contentFrame: () => Effect.succeedSome(targetFrame),
        onEvaluate: (document, _realm, call) =>
          document === sandboxedDoc && call.functionDeclaration === Runtime.strayPointerGuardArm
            ? Deferred.succeed(blockedArm, undefined).pipe(Effect.andThen(Effect.never))
            : undefined
      })
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage({ dialogs: "leaveOpen" })
        yield* hPrompt.commitFrame(page.id, targetFrame, targetDoc, "https://example.com/target")
        yield* hPrompt.commitFrame(page.id, sandboxedFrame, sandboxedDoc, "https://example.com/sandbox")
        const clicking = yield* page.frame(page.locator("#target")).locator("#pay").click().pipe(
          Deadline.within("5 seconds"),
          Effect.flip,
          Effect.forkScoped
        )
        yield* Deferred.await(blockedArm)
        yield* hPrompt.emit({
          _tag: "ObligationOpened",
          obligation: "prompt-1" as Adapter.ObligationId,
          subject: {
            _tag: "Prompt",
            page: page.id,
            prompt: "prompt-1" as Dialog.PromptId,
            kind: "alert",
            message: "Hold on",
            defaultValue: ""
          }
        })
        yield* TestClock.adjust("10 millis")
        const error = yield* Fiber.join(clicking)
        assert.isTrue(Locator.isLocatorError(error))
        if (Locator.isLocatorError(error)) {
          assert.strictEqual(error.reason._tag, "PromptBlocking")
        }
      })).pipe(Effect.provide(hPrompt.layer), Effect.provideService(BrowserClock.CurrentClock, hPrompt.clock))
    }))

  it("handles out-of-order disarm before arm via per-scope watermark, isolates scopes, and triggers only on trusted gesture starts", () => {
    const key = Symbol.for("@usestrider/browser/strayPointerGuard")
    const listeners = new Map<string, Set<(event: any) => void>>()
    const fakeWindow = {
      addEventListener: (type: string, fn: (event: any) => void, capture: boolean) => {
        assert.isTrue(capture)
        let set = listeners.get(type)
        if (!set) {
          set = new Set()
          listeners.set(type, set)
        }
        set.add(fn)
      },
      removeEventListener: (type: string, fn: (event: any) => void, capture: boolean) => {
        assert.isTrue(capture)
        listeners.get(type)?.delete(fn)
      }
    }
    class FakeElement {
      readonly localName: string
      readonly id: string
      readonly classList: { readonly length: number; readonly item: (i: number) => string | null }
      constructor(localName: string, id: string, classes: ReadonlyArray<string>) {
        this.localName = localName
        this.id = id
        this.classList = { length: classes.length, item: (i: number) => classes[i] ?? null }
      }
      getAttribute(name: string) {
        return name === "id" ? this.id : null
      }
      // The guard tells an element by Node's nodeType getter, which, as a browser's does, refuses what isn't a node
      get nodeType() {
        if (!(this instanceof FakeElement)) throw new TypeError("Illegal invocation")
        return 1
      }
    }
    const observers = new Set<() => void>()
    class FakeMutationObserver {
      constructor(readonly callback: () => void) {}
      observe() {
        observers.add(this.callback)
      }
      disconnect() {
        observers.delete(this.callback)
      }
    }
    const fakeGlobal: Record<PropertyKey, any> = {}
    const arm = new Function(
      "globalThis",
      "window",
      "Node",
      "MutationObserver",
      "document",
      `return (${Runtime.strayPointerGuardArm})`
    )(
      fakeGlobal,
      fakeWindow,
      FakeElement,
      FakeMutationObserver,
      {}
    ) as (scope: string, seq: number) => void
    const disarm = new Function("globalThis", "window", "Node", `return (${Runtime.strayPointerGuardDisarm})`)(
      fakeGlobal,
      fakeWindow,
      FakeElement
    ) as (scope: string, seq: number) => string | null
    const countListeners = () => Array.from(listeners.values()).reduce((sum, set) => sum + set.size, 0)
    const dispatch = (type: string, isTrusted: boolean, target: unknown) => {
      let prevented = false
      let stopped = false
      const event = {
        type,
        isTrusted,
        target,
        composedPath: () => [target],
        preventDefault: () => {
          prevented = true
        },
        stopImmediatePropagation: () => {
          stopped = true
        }
      }
      for (const fn of listeners.get(type) ?? []) fn(event)
      return { prevented, stopped }
    }
    const scopeA = "conn-a:page-1"
    const scopeB = "conn-b:page-1"

    // 1. Out-of-order disarm before arm turns late arm into a no-op with zero leaked listeners.
    assert.isNull(disarm(scopeA, 1))
    arm(scopeA, 1)
    assert.strictEqual(countListeners(), 0)
    assert.strictEqual(fakeGlobal[key].scopes.get(scopeA).active.size, 0)
    assert.strictEqual(fakeGlobal[key].scopes.get(scopeA).maxDisarmed, 1)

    // 2. Monotonic watermark keeps O(1) state per scope without evicting earlier sequences.
    for (let seq = 2; seq <= 81; seq++) assert.isNull(disarm(scopeA, seq))
    assert.strictEqual(fakeGlobal[key].scopes.get(scopeA).active.size, 0)
    assert.strictEqual(fakeGlobal[key].scopes.get(scopeA).maxDisarmed, 81)

    // 3. Independent scopes (e.g. another connection on stock WebKit) stay isolated.
    arm(scopeB, 1)
    assert.strictEqual(countListeners(), 10)
    assert.isNull(disarm(scopeA, 82))
    assert.strictEqual(countListeners(), 10)
    assert.isNull(disarm(scopeB, 1))
    assert.strictEqual(countListeners(), 0)

    // 4. Cross-frame dragTo drop (pointerup / mouseup) and untrusted events are NOT blocked.
    arm(scopeA, 83)
    assert.strictEqual(countListeners(), 10)
    const btn = new FakeElement("button", "drop", ["zone", "active", "ignored-third"])
    assert.deepStrictEqual(dispatch("pointerup", true, btn), { prevented: false, stopped: false })
    assert.deepStrictEqual(dispatch("mouseup", true, btn), { prevented: false, stopped: false })
    assert.deepStrictEqual(dispatch("pointerdown", false, btn), { prevented: false, stopped: false })
    assert.isNull(disarm(scopeA, 83))
    assert.strictEqual(countListeners(), 0)

    // 5. A trusted gesture start (pointerdown) triggers blocked with safe description and stops rest of gesture.
    arm(scopeA, 84)
    assert.deepStrictEqual(dispatch("pointerdown", true, btn), { prevented: true, stopped: true })
    assert.deepStrictEqual(dispatch("mousedown", true, btn), { prevented: true, stopped: true })
    assert.deepStrictEqual(dispatch("mouseup", true, btn), { prevented: true, stopped: true })
    assert.deepStrictEqual(dispatch("click", true, btn), { prevented: true, stopped: true })
    assert.strictEqual(disarm(scopeA, 84), "button#drop.zone.active (in another document)")
    assert.strictEqual(countListeners(), 0)

    // 6. Non-Element target falls back to "another document".
    arm(scopeA, 85)
    assert.deepStrictEqual(dispatch("pointerdown", true, {}), { prevented: true, stopped: true })
    assert.strictEqual(disarm(scopeA, 85), "another document")
    assert.strictEqual(countListeners(), 0)

    // A press whose pointerdown never gets here is stopped too, and reported as such.
    for (const [seq, start] of [[86, "mousedown"], [87, "touchstart"]] as const) {
      arm(scopeA, seq)
      assert.deepStrictEqual(dispatch(start, true, btn), { prevented: true, stopped: true })
      assert.deepStrictEqual(dispatch("click", true, btn), { prevented: true, stopped: true })
      assert.strictEqual(disarm(scopeA, seq), "button#drop.zone.active (in another document)")
    }

    // 7. A replaced document, which `document.open()` does along with removing the window's listeners, gets the guard
    // back, and disarming stops watching it.
    arm(scopeA, 88)
    listeners.clear()
    for (const changed of observers) changed()
    assert.strictEqual(countListeners(), 10)
    assert.isNull(disarm(scopeA, 88))
    assert.strictEqual(countListeners(), 0)
    assert.strictEqual(observers.size, 0)

    // A call still in flight can arrive after other interrupted actions have also requested cleanup.
    arm(scopeA, 2)
    assert.strictEqual(countListeners(), 0, "a delayed arm must leave the document free of gesture listeners")
  })
})

/**
 * A click in one of three child frames, so the page's other documents are its own, `first` and `second`, with the calls
 * in `held` left unanswered until released. `sent` names the document of each call of the kind, in the order sent.
 */
const heldGuardCalls = Effect.fnUntraced(function*(options: {
  readonly answersInTurn: boolean
  readonly kind: "arm" | "disarm"
  readonly held: ReadonlyArray<string>
  /** Clicks an element of the page's own document that shows a frame, which is looked up until `found`. */
  readonly shows?: boolean
  /** A document whose arm is left unanswered for good. */
  readonly unarmed?: string
  /** A document whose stray guard stopped the press; the target's then decided nothing. */
  readonly stopped?: string
  /** Round trip for the stopped press, in milliseconds. Defaults to one. */
  readonly stoppedMillis?: number
}) {
  const frames = ["target", "first", "second"].map((name) => ({
    name,
    frame: Target.NavigableId.make(`frame-${name}`),
    document: Target.DocumentId.make(`doc-${name}`)
  }))
  const nameOf = (document: Target.DocumentId) => frames.find((entry) => entry.document === document)?.name ?? "page"
  const sent: Array<string> = []
  const replies = new Map(
    ["page", "target", "first", "second"].map((name) => [name, Deferred.makeUnsafe<void>()] as const)
  )
  const found = Deferred.makeUnsafe<void>()
  /** The calls of the kind that had been sent as each input was dispatched. */
  const inputs: Array<Array<string>> = []
  const h = yield* makeHarness({
    answersInTurn: options.answersInTurn,
    contentFrame: () => Effect.succeedSome(frames[0]!.frame),
    sees: (document) => nameOf(document) === options.stopped ? "div#cover (in another document)" : undefined,
    onInput: () =>
      Effect.sync(() => {
        inputs.push([...sent])
      }),
    onEngine: (_document, request) =>
      options.shows === true && request.op === "act"
        ? {
          _tag: "Ready",
          element: "<iframe>",
          scrolled: false,
          point: { x: 10, y: 10 },
          shows: true,
          draggable: false,
          checked: null,
          fill: null,
          selected: null
        }
        : undefined,
    onEvaluate: (document, _realm, call) => {
      if (options.shows === true && call.functionDeclaration === Engine.element) {
        // The lookup goes on to the harness's own answer once `found`
        return Deferred.await(found).pipe(
          Effect.as({
            _tag: "Value" as const,
            value: {
              type: "array" as const,
              value: [
                { type: "node" as const, node: { document, binding: `node:${document}` } },
                { type: "string" as const, value: `id:${document}` },
                { type: "string" as const, value: "visible" }
              ]
            }
          })
        )
      }
      const raw = call.arguments[0]
      const isKind = options.kind === "arm"
        ? call.functionDeclaration === Runtime.strayPointerGuardArm
        : call.functionDeclaration === Runtime.strayPointerGuardDisarm ||
          (call.functionDeclaration === Engine.run && raw?._tag === "Value" && raw.value.type === "string" &&
            (JSON.parse(raw.value.value) as Engine.Request).op === "disarm")
      if (call.functionDeclaration === Runtime.strayPointerGuardArm && nameOf(document) === options.unarmed) {
        return Effect.never
      }
      if (!isKind) return undefined
      const name = nameOf(document)
      sent.push(name)
      if (name === options.stopped && inputs.length === 1) {
        // A round trip, so that what happens as the call is sent comes before its answer
        return Effect.sleep(options.stoppedMillis ?? 1).pipe(
          Effect.as({
            _tag: "Value" as const,
            value: { type: "string" as const, value: "div#cover (in another document)" }
          })
        )
      }
      if (!options.held.includes(name)) return undefined
      return Deferred.await(replies.get(name)!).pipe(
        Effect.as(
          call.functionDeclaration === Engine.run
            ? {
              _tag: "Value" as const,
              value: {
                type: "string" as const,
                value: JSON.stringify({ _tag: "Guarded", blocked: null, decided: options.stopped === undefined })
              }
            }
            : { _tag: "Value" as const, value: { type: "null" as const } }
        )
      )
    }
  })
  const open = Effect.gen(function*() {
    const page = yield* Browser.newPage({ dialogs: "leaveOpen" })
    for (const entry of frames) {
      yield* h.commitFrame(page.id, entry.frame, entry.document, `https://example.com/${entry.name}`)
    }
    return page
  })
  return {
    h,
    sent,
    inputs,
    /** Starts a navigation in the named document's frame. */
    navigate: (name: string) =>
      h.emit({
        _tag: "NavigationStarted",
        navigation: "next" as PageNavigation.Id,
        navigable: frames.find((entry) => entry.name === name)!.frame,
        url: "https://example.com/next" as Url.Url,
        initiatedAs: "crossDocument",
        sameDocument: false
      }),
    release: (name: string) => Deferred.succeed(replies.get(name)!, undefined),
    found: Deferred.succeed(found, undefined),
    frameOf: (name: string) => frames.find((entry) => entry.name === name)!.frame,
    open,
    /** Opens the page and starts the click. */
    click: Effect.gen(function*() {
      const page = yield* open
      const target = options.shows === true
        ? page.locator("#target")
        : page.frame(page.locator("#target")).locator("#pay")
      const clicking = yield* target.click().pipe(Effect.forkScoped)
      return { page, clicking }
    })
  }
})

/** Lets every fiber that can run do so, well within the 40 ms the calls take turns for. */
const settle = TestClock.adjust("1 millis")

it("distinguishes target, stray and witness reports even when a target report fits the stray description pattern", () => {
  const by = "button#cover (in another document)"
  assert.deepStrictEqual(Runtime.reportedStrayVerdict(by), Option.some({ _tag: "Blocked", by }))
  assert.deepStrictEqual(Runtime.reportedStrayVerdict("!"), Option.some({ _tag: "Landed" }))
  assert.deepStrictEqual(Runtime.reportedTargetVerdict(by), Option.none())
  assert.deepStrictEqual(Runtime.reportedTargetVerdict("!"), Option.none())
  for (const blocked of [null, by]) {
    const report = "=" + (blocked ?? "")
    assert.deepStrictEqual(Runtime.reportedTargetVerdict(report), Option.some({ blocked }))
    assert.deepStrictEqual(Runtime.reportedStrayVerdict(report), Option.none())
  }
})

describe("a target's guard that reports as its document ends", () => {
  for (
    const { target, sibling, presses, change, sent } of [
      // `sibling`: whether another document's guard stops the second press, or the only press there is
      { target: "accepted", sibling: true, presses: 2, change: "ends", sent: 1 },
      { target: "accepted", sibling: true, presses: 2, change: "navigates", sent: 1 },
      { target: "accepted", sibling: true, presses: 2, change: "awaits a response", sent: 1 },
      { target: "stopped", sibling: true, presses: 2, change: "ends", sent: 2 },
      { target: "stopped", sibling: false, presses: 2, change: "ends", sent: 2 },
      { target: "stopped", sibling: false, presses: 2, change: "navigates", sent: 2 },
      { target: "silent", sibling: true, presses: 2, change: "ends", sent: 2 },
      { target: "silent", sibling: true, presses: 2, change: "navigates", sent: 2 },
      { target: "silent", sibling: true, presses: 1, change: "ends", sent: 2 },
      // The only document there is
      { target: "stopped", sibling: undefined, presses: 2, change: "ends", sent: 2 }
    ] as const
  ) {
    const frames = sibling !== undefined
    const gesture = presses === 1 ? "click" : "double-click"
    const title = `sends a ${gesture} ${sent === 1 ? "once" : "again"} when its target's guard ${
      change === "awaits a response"
        ? `answers that it ${target}`
        : target === "silent"
        ? "reports nothing"
        : `reports it ${target}`
    }${sibling ? ", another document stops a press" : ""}, and the target's document ${change}`
    it.effect(title, () =>
      Effect.gen(function*() {
        const targetFrame = Target.NavigableId.make("frame-target")
        const targetDoc = Target.DocumentId.make("doc-target")
        const nextDoc = Target.DocumentId.make("doc-target-next")
        const siblingFrame = Target.NavigableId.make("frame-sibling")
        const siblingDoc = Target.DocumentId.make("doc-sibling")
        const removing = Deferred.makeUnsafe<void>()
        const release = Deferred.makeUnsafe<void>()
        let reportAs: string | undefined
        let channel: Adapter.LocalValue | undefined
        let removals = 0
        const h = yield* makeHarness({
          answersInTurn: true,
          contentFrame: () => Effect.succeedSome(targetFrame),
          sees: (document) =>
            sibling === true && document === siblingDoc ? "div#cover (in another document)" : undefined,
          onEvaluate: (_document, _realm, call): Effect.Effect<Adapter.RemoteResult> | undefined => {
            if (call.functionDeclaration !== Engine.run) return undefined
            const raw = call.arguments[0]
            const request = JSON.parse(
              raw?._tag === "Value" && raw.value.type === "string" ? raw.value.value : "{}"
            ) as Engine.Request
            if (request.op === "act" && request.action._tag === "Point" && reportAs === undefined) {
              reportAs = request.action.reportAs
              channel = call.arguments[1]
            }
            if (request.op !== "disarm" || ++removals !== 1) return undefined
            const held = Deferred.succeed(removing, undefined).pipe(
              Effect.andThen(change === "ends" ? Effect.void : Deferred.await(release))
            )
            // A navigation still waiting for its response leaves the document to answer
            if (change === "awaits a response") {
              return held.pipe(Effect.as({
                _tag: "Value" as const,
                value: {
                  type: "string" as const,
                  value: JSON.stringify({ _tag: "Guarded", blocked: null, decided: true })
                }
              }))
            }
            // A document that ends reports as it goes, and its removal gets no answer
            return held.pipe(
              Effect.andThen(
                target === "silent" ? Effect.void : h.emit({
                  _tag: "GuardReported",
                  report: `${reportAs} =${target === "stopped" ? "div#cover" : ""}`
                })
              ),
              Effect.as({ _tag: "Value" as const, value: { type: "undefined" as const } })
            )
          }
        })
        yield* Effect.scoped(Effect.gen(function*() {
          const page = yield* Browser.newPage()
          if (frames) {
            yield* h.commitFrame(page.id, targetFrame, targetDoc, "https://example.com/target")
            yield* h.commitFrame(page.id, siblingFrame, siblingDoc, "https://example.com/sibling")
          }
          const locator = frames ? page.frame(page.locator("#target")).locator("#pay") : page.locator("#pay")
          const clicking = yield* (presses === 1 ? locator.click() : locator.dblclick()).pipe(
            Deadline.within("5 seconds"),
            Effect.forkScoped
          )
          yield* Deferred.await(removing)
          if (change !== "ends") {
            const navigation = "nav-target" as PageNavigation.Id
            const url = "https://example.com/target-2" as Url.Url
            yield* h.emit({
              _tag: "NavigationStarted",
              navigation,
              navigable: targetFrame,
              url,
              initiatedAs: "crossDocument",
              sameDocument: false
            })
            if (change === "navigates") {
              yield* h.emit({
                _tag: "DocumentCommitted",
                navigable: targetFrame,
                document: nextDoc,
                url,
                origin: "https://example.com",
                name: Option.none(),
                createdBy: { _tag: "Navigation", navigation },
                replaced: Option.some(targetDoc),
                evidence: "test"
              })
              yield* h.emit({
                _tag: "NavigationEnded",
                navigation,
                outcome: { _tag: "Committed", document: nextDoc, response: Option.none() },
                evidence: "test"
              })
            }
            // The wait for the removal is over by now, if a pending navigation ends it
            yield* settle
            yield* Deferred.succeed(release, undefined)
            // The response ends the navigation with no new document, once the removal has been answered
            if (change === "awaits a response") {
              yield* h.emit({
                _tag: "NavigationEnded",
                navigation,
                outcome: { _tag: "NoContent", status: 204, response: Option.none() },
                evidence: "test"
              })
            }
          }
          yield* Fiber.join(clicking)
          assert.deepStrictEqual(channel, { _tag: "Channel", name: "test-guard-reports" })
          assert.strictEqual(h.inputDispatches, sent)
        })).pipe(Effect.provide(h.layer), Effect.provideService(BrowserClock.CurrentClock, h.clock))
      }))
  }
})

describe("guard calls on a backend whose answers are asked for in turn", () => {
  const removals = ["target", "page", "first", "second"]
  const arms = ["page", "first", "second"]

  for (const [kind, order] of [["disarm", removals], ["arm", arms]] as const) {
    it.effect(`sends each ${kind} once the one before it is answered`, () =>
      Effect.gen(function*() {
        const calls = yield* heldGuardCalls({ answersInTurn: true, kind, held: order })
        yield* Effect.scoped(Effect.gen(function*() {
          const { clicking } = yield* calls.click
          for (const [index, name] of order.entries()) {
            yield* settle
            assert.deepStrictEqual(calls.sent, order.slice(0, index + 1))
            assert.strictEqual(calls.h.inputDispatches, kind === "arm" ? 0 : 1)
            yield* calls.release(name)
          }
          yield* Fiber.join(clicking)
          assert.strictEqual(calls.h.inputDispatches, 1)
        })).pipe(Effect.provide(calls.h.layer), Effect.provideService(BrowserClock.CurrentClock, calls.h.clock))
      }))

    it.effect(`sends every ${kind} together elsewhere`, () =>
      Effect.gen(function*() {
        const calls = yield* heldGuardCalls({ answersInTurn: false, kind, held: order })
        yield* Effect.scoped(Effect.gen(function*() {
          const { clicking } = yield* calls.click
          yield* settle
          assert.deepStrictEqual(calls.sent, order)
          for (const name of order) yield* calls.release(name)
          yield* Fiber.join(clicking)
        })).pipe(Effect.provide(calls.h.layer), Effect.provideService(BrowserClock.CurrentClock, calls.h.clock))
      }))
  }

  it.effect("sends each arm in turn however long the frame the target shows took to find", () =>
    Effect.gen(function*() {
      const order = ["target", "first", "second"]
      const calls = yield* heldGuardCalls({ answersInTurn: true, kind: "arm", held: order, shows: true })
      yield* Effect.scoped(Effect.gen(function*() {
        const { clicking } = yield* calls.click
        yield* TestClock.adjust("41 millis")
        assert.deepStrictEqual(calls.sent, [])
        yield* calls.found
        for (const [index, name] of order.entries()) {
          yield* settle
          assert.deepStrictEqual(calls.sent, order.slice(0, index + 1))
          yield* calls.release(name)
        }
        yield* Fiber.join(clicking)
      })).pipe(Effect.provide(calls.h.layer), Effect.provideService(BrowserClock.CurrentClock, calls.h.clock))
    }))

  for (const held of ["target", "first"] as const) {
    const before = removals.slice(0, removals.indexOf(held) + 1)

    it.effect(`sends the other removals 40 ms on while the ${held} document's goes unanswered`, () =>
      Effect.gen(function*() {
        const calls = yield* heldGuardCalls({ answersInTurn: true, kind: "disarm", held: [held] })
        yield* Effect.scoped(Effect.gen(function*() {
          const { clicking } = yield* calls.click
          yield* TestClock.adjust("39 millis")
          assert.deepStrictEqual(calls.sent, before)
          yield* TestClock.adjust("1 millis")
          assert.deepStrictEqual(calls.sent, removals)
          yield* calls.release(held)
          yield* Fiber.join(clicking)
        })).pipe(Effect.provide(calls.h.layer), Effect.provideService(BrowserClock.CurrentClock, calls.h.clock))
      }))

    it.effect(`sends the other removals once the ${held} document's frame starts navigating`, () =>
      Effect.gen(function*() {
        const calls = yield* heldGuardCalls({ answersInTurn: true, kind: "disarm", held: [held] })
        yield* Effect.scoped(Effect.gen(function*() {
          yield* calls.click
          yield* settle
          assert.deepStrictEqual(calls.sent, before)
          yield* calls.h.emit({
            _tag: "NavigationStarted",
            navigation: "next" as PageNavigation.Id,
            navigable: calls.frameOf(held),
            url: "https://example.com/next" as Url.Url,
            initiatedAs: "crossDocument",
            sameDocument: false
          })
          yield* settle
          assert.deepStrictEqual(calls.sent, removals)
          yield* calls.release(held)
        })).pipe(Effect.provide(calls.h.layer), Effect.provideService(BrowserClock.CurrentClock, calls.h.clock))
      }))
  }

  it.effect("removes a navigating frame's guard at once while the target's removal is unanswered", () =>
    Effect.gen(function*() {
      const calls = yield* heldGuardCalls({ answersInTurn: true, kind: "disarm", held: ["target"] })
      yield* Effect.scoped(Effect.gen(function*() {
        const { clicking, page } = yield* calls.click
        yield* settle
        const next = yield* page.mouse.click({ x: 10, y: 10 }).pipe(Effect.forkScoped)
        yield* calls.navigate("second")
        yield* settle
        assert.deepStrictEqual(calls.sent, ["target", "second"])
        assert.lengthOf(calls.inputs, 1)
        yield* calls.release("target")
        yield* Fiber.join(clicking)
        yield* Fiber.join(next)
        assert.include(calls.inputs[1]!, "second")
      })).pipe(Effect.provide(calls.h.layer), Effect.provideService(BrowserClock.CurrentClock, calls.h.clock))
    }))

  it.effect("remembers an out-of-turn removal's navigation after a 204 while earlier calls are pending", () =>
    Effect.gen(function*() {
      const calls = yield* heldGuardCalls({ answersInTurn: true, kind: "disarm", held: ["target", "page", "first"] })
      yield* Effect.scoped(Effect.gen(function*() {
        const { clicking } = yield* calls.click
        yield* settle
        yield* calls.navigate("first")
        yield* settle
        assert.deepStrictEqual(calls.sent, ["target", "first"])
        yield* calls.h.emit({
          _tag: "NavigationEnded",
          navigation: "next" as PageNavigation.Id,
          outcome: { _tag: "NoContent", status: 204, response: Option.none() },
          evidence: "test"
        })
        yield* calls.release("target")
        yield* settle
        assert.deepStrictEqual(calls.sent, ["target", "first", "page"])
        yield* calls.release("page")
        yield* settle
        // The first frame already started navigating, so the second needn't wait for its answer.
        assert.deepStrictEqual(calls.sent, ["target", "first", "page", "second"])
        yield* calls.release("first")
        yield* Fiber.join(clicking)
      })).pipe(Effect.provide(calls.h.layer), Effect.provideService(BrowserClock.CurrentClock, calls.h.clock))
    }))

  it.effect("a stopped click retries when source navigation ends before the blocking frame answers", () =>
    Effect.gen(function*() {
      const calls = yield* heldGuardCalls({
        answersInTurn: true,
        kind: "disarm",
        held: ["target"],
        stopped: "first",
        stoppedMillis: 4
      })
      yield* Effect.scoped(Effect.gen(function*() {
        const { clicking } = yield* calls.click
        // With concurrent removals the block is known before navigation starts. With turns it arrives after the 204.
        yield* TestClock.adjust("6 millis")
        yield* calls.navigate("target")
        yield* TestClock.adjust("2 millis")
        yield* calls.h.emit({
          _tag: "NavigationEnded",
          navigation: "next" as PageNavigation.Id,
          outcome: { _tag: "NoContent", status: 204, response: Option.none() },
          evidence: "test"
        })
        yield* TestClock.adjust("50 millis")
        assert.lengthOf(calls.inputs, 2)
        yield* calls.release("target")
        yield* Fiber.join(clicking)
      })).pipe(Effect.provide(calls.h.layer), Effect.provideService(BrowserClock.CurrentClock, calls.h.clock))
    }))

  it.effect("removes a navigating drag destination's guard at once before trying again", () =>
    Effect.gen(function*() {
      const calls = yield* heldGuardCalls({
        answersInTurn: true,
        kind: "disarm",
        held: ["page"],
        unarmed: "second"
      })
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* calls.open
        yield* page.locator("#source").dragTo(page.frame(page.locator("iframe")).locator("#drop")).pipe(
          Effect.forkScoped
        )
        yield* settle
        yield* calls.navigate("target")
        yield* settle
        assert.deepStrictEqual(calls.sent.slice(0, 2), ["page", "target"])
        assert.lengthOf(calls.inputs, 0)
        yield* calls.release("page")
      })).pipe(Effect.provide(calls.h.layer), Effect.provideService(BrowserClock.CurrentClock, calls.h.clock))
    }))

  it.effect("removes a navigating frame's guard at once in the cleanup after an interruption", () =>
    Effect.gen(function*() {
      const calls = yield* heldGuardCalls({
        answersInTurn: true,
        kind: "disarm",
        held: ["target"],
        unarmed: "second"
      })
      yield* Effect.scoped(Effect.gen(function*() {
        const { clicking, page } = yield* calls.click
        yield* settle
        yield* Fiber.interrupt(clicking)
        const next = yield* page.mouse.click({ x: 10, y: 10 }).pipe(Effect.forkScoped)
        yield* settle
        assert.deepStrictEqual(calls.sent, ["target"])
        yield* calls.navigate("first")
        yield* settle
        assert.deepStrictEqual(calls.sent, ["target", "first"])
        yield* calls.release("target")
        yield* TestClock.adjust("40 millis")
        yield* Fiber.join(next)
        assert.include(calls.inputs[0]!, "first")
      })).pipe(Effect.provide(calls.h.layer), Effect.provideService(BrowserClock.CurrentClock, calls.h.clock))
    }))

  it.effect("keeps a stopped press's verdict when a dialog opens before its guard is asked", () =>
    Effect.gen(function*() {
      const calls = yield* heldGuardCalls({ answersInTurn: true, kind: "disarm", held: ["target"], stopped: "first" })
      yield* Effect.scoped(Effect.gen(function*() {
        const { clicking, page } = yield* calls.click
        // Long enough for the removals sent with the target's to be answered, before the dialog opens
        yield* TestClock.adjust("2 millis")
        yield* calls.h.emit(
          {
            _tag: "ObligationOpened",
            obligation: "prompt-obligation",
            subject: {
              _tag: "Prompt",
              prompt: "prompt",
              page: page.id,
              kind: "alert",
              message: "",
              defaultValue: ""
            }
          } as unknown as Adapter.Fact
        )
        yield* settle
        yield* calls.release("target")
        yield* settle
        // Sent again, or failed on the dialog: never done with the one press that was stopped
        const exit = clicking.pollUnsafe()
        assert.isFalse(
          exit !== undefined && Exit.isSuccess(exit) && calls.h.inputDispatches === 1,
          "a stopped press reported success"
        )
      })).pipe(Effect.provide(calls.h.layer), Effect.provideService(BrowserClock.CurrentClock, calls.h.clock))
    }))

  it.effect("removes every guard when the action is interrupted partway through the removals", () =>
    Effect.gen(function*() {
      const calls = yield* heldGuardCalls({ answersInTurn: true, kind: "disarm", held: removals })
      yield* Effect.scoped(Effect.gen(function*() {
        const { clicking, page } = yield* calls.click
        yield* settle
        yield* Fiber.interrupt(clicking).pipe(Effect.forkScoped)
        const next = yield* page.mouse.click({ x: 10, y: 10 }).pipe(Effect.forkScoped)
        yield* settle
        assert.deepStrictEqual(calls.sent, ["target"])
        for (const name of removals) {
          yield* calls.release(name)
          yield* settle
        }
        assert.deepStrictEqual(calls.sent, removals)
        yield* Fiber.join(next)
      })).pipe(Effect.provide(calls.h.layer), Effect.provideService(BrowserClock.CurrentClock, calls.h.clock))
    }))

  it.effect("removes every guard armed when the action is interrupted partway through arming", () =>
    Effect.gen(function*() {
      const calls = yield* heldGuardCalls({ answersInTurn: true, kind: "arm", held: ["first"] })
      yield* Effect.scoped(Effect.gen(function*() {
        const { clicking } = yield* calls.click
        yield* settle
        assert.deepStrictEqual(calls.sent, ["page", "first"])
        yield* Fiber.interrupt(clicking)
        yield* TestClock.adjust("40 millis")
        const disarmed = calls.h.strayDisarms.map((entry) => entry.document)
        for (const { document } of calls.h.strayArms) assert.include(disarmed, document)
        assert.lengthOf(calls.h.strayArms, 2)
      })).pipe(Effect.provide(calls.h.layer), Effect.provideService(BrowserClock.CurrentClock, calls.h.clock))
    }))
})
