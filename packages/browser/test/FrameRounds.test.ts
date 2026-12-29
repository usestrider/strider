/** What the host decides about a round's cap and hint around its iframes, on the fake adapter. */
import { assert, describe, it } from "@effect/vitest"
import { Browser, Deadline, Target } from "@usestrider/browser"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import { TestClock } from "effect/testing"
import type * as Adapter from "../src/internal/adapter.ts"
import * as BrowserImpl from "../src/internal/browser.ts"
import * as BrowserClock from "../src/internal/browserClock.ts"
import * as Engine from "../src/internal/engine.ts"
import * as Fake from "../src/internal/fake.ts"
import type { LocatorImpl } from "../src/internal/locator.ts"
import * as Operation from "../src/internal/operation.ts"
import * as Runtime from "../src/internal/runtime.ts"
import * as Urls from "../src/internal/urls.ts"

interface Scenario {
  /** How many iframes, each in the one before, hold the element. */
  readonly depth: number
  /** The milliseconds each document takes to install the engine, outermost first. */
  readonly install?: ReadonlyArray<number>
  /** The milliseconds each document's watch of its iframe takes to be collected, outermost first. */
  readonly collect?: ReadonlyArray<number>
  /** The document that renders no frame, counted from the page's: it answers once the cap it was given has passed. */
  readonly unrendered?: number
  /**
   * The answer to whether a scroller hides an iframe never comes: its document answers once the cap it was given has
   * passed, having rendered no update (`blank`) or some (`rendered`), or finding a different set of matches.
   */
  readonly unanswered?: "blank" | "rendered" | "replaced" | "several" | "removed"
  /** Whether a second iframe appears as a point is first mapped through the one the route entered. */
  readonly ambiguous?: boolean
  /** Whether the iframes are scaled, so their documents map through them only given the browser's plane. */
  readonly scaled?: boolean
}

const act = (depth: number, options?: {
  readonly apply?: boolean
  readonly rendered?: boolean
}): Extract<Engine.Request, { readonly op: "act" }> => ({
  op: "act",
  steps: [
    ...Array.from({ length: depth }, () => [{ _tag: "Css", selector: "iframe" }, { _tag: "Frame" }] as const).flat(),
    { _tag: "Css", selector: "#go" }
  ],
  cap: 400,
  apply: options?.apply ?? true,
  checks: {
    rendered: options?.rendered ?? true,
    visible: false,
    enabled: false,
    editable: false,
    notInert: false,
    inViewport: false,
    stable: 2,
    receivesPointer: false
  },
  action: { _tag: "Focus" }
})

const scenario = Effect.fnUntraced(function*(options: Scenario) {
  const clock = BrowserClock.fromClock(yield* Effect.service(Clock.Clock))
  const frames = Array.from({ length: options.depth }, (_, index) => ({
    frame: Target.NavigableId.make(`frame-${index}`),
    document: Target.DocumentId.make(`doc-${index}`)
  }))
  const documents = new Map<Target.RealmId, Target.DocumentId>()
  /** The cap of each round sent for the element. */
  const caps: Array<number> = []
  /** The cap of each collect of a watch. */
  const collects: Array<number> = []

  // How far a document is from the page's own, which is none of the frames'
  const depthOf = (document: Target.DocumentId) => frames.findIndex((frame) => frame.document === document) + 1

  let joined = false
  const several = () => {
    const candidate = { description: "<iframe>", visible: true }
    return { _tag: "Strict", count: 2, visible: 2, candidates: [candidate, candidate] } as const
  }

  const round = (document: Target.DocumentId, cap: number): Effect.Effect<Engine.Response> => {
    caps.push(cap)
    if (options.unrendered !== depthOf(document)) {
      return Effect.succeed({
        _tag: "Ready",
        element: "<button>",
        scrolled: false,
        point: options.ambiguous === true ? { x: 10, y: 10 } : null,
        draggable: false,
        checked: null,
        fill: null,
        selected: null
      })
    }
    const reason = { _tag: cap >= 100 ? "NoRenderingOpportunity" as const : "NotStable" as const }
    return Effect.as(Effect.sleep(cap), {
      _tag: "NotReady",
      reason,
      history: [reason],
      scrolled: false,
      checked: true
    })
  }

  const frameAnswer = Effect.fnUntraced(function*(
    document: Target.DocumentId,
    request: Extract<Engine.Request, { readonly op: "frame" }>
  ) {
    const depth = depthOf(document)
    const answer = {
      _tag: "Frame",
      matrix: [1, 0, 0, 0, 1, 0, 0, 0, 1],
      viewport: { left: 0, top: 0, right: 200, bottom: 150 },
      scrolled: false,
      covered: null,
      scroll: { x: 0, y: 0 },
      held: true,
      shown: "visible"
    } satisfies Engine.Response
    // Only a mapping of the point asks what is hit there
    if (options.ambiguous === true && request.point !== null) {
      joined = true
      return several()
    }
    const mapped = options.scaled === true && request.plane === undefined ? { ...answer, matrix: null } : answer
    if (request.scroll && options.unanswered !== undefined) {
      yield* Effect.sleep(request.cap!)
      if (options.unanswered === "removed") return { _tag: "NoMatch" } as const
      if (options.unanswered === "replaced") return { ...answer, matrix: null, held: false }
      if (options.unanswered === "several") return several()
      return { ...answer, matrix: null, unrendered: true, ...(options.unanswered === "blank" ? { blank: true } : {}) }
    }
    if (request.collect === undefined) return mapped
    collects.push(request.cap!)
    if (options.unrendered === depth) {
      yield* Effect.sleep(request.cap!)
      return { ...mapped, unrendered: true, blank: true }
    }
    yield* Effect.sleep(options.collect?.[depth] ?? 0)
    return mapped
  })

  const text = (value: unknown): Adapter.RemoteResult => ({
    _tag: "Value",
    value: { type: "string", value: JSON.stringify(value) }
  })

  const layer = BrowserImpl.layer((sink) =>
    Fake.connect([], {
      info: new Browser.Info(Fake.info),
      capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
    })(sink).pipe(Effect.map((adapter): Adapter.AdapterConnection => ({
      ...adapter,
      createPage: (context) =>
        adapter.createPage(context).pipe(
          Effect.tap((page) =>
            Effect.forEach(
              frames.flatMap(({ document, frame }, index): Array<Adapter.Fact> => [
                { _tag: "FrameAdded", frame, parent: index === 0 ? page : frames[index - 1]!.frame, page },
                {
                  _tag: "DocumentCommitted",
                  document,
                  navigable: frame,
                  url: Urls.reported("https://example.test/child"),
                  origin: "https://example.test",
                  name: Option.none(),
                  createdBy: { _tag: "InitialBlank" },
                  replaced: Option.none(),
                  evidence: "test: child frame"
                }
              ]),
              sink
            )
          )
        ),
      realm: (document) =>
        Effect.sync(() => {
          const realm = Target.RealmId.make(`realm-${document}`)
          documents.set(realm, document)
          return realm
        }),
      geometry: (node) =>
        Effect.succeed({
          document: node.document,
          data: {
            matrix: [0.5, 0, 0, 0, 0.5, 0, 0, 0, 1],
            width: 200,
            height: 150,
            contentX: 0,
            contentY: 0,
            pixelRatio: 1,
            hint: null,
            quads: [[{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 75 }, { x: 0, y: 75 }]]
          }
        }),
      contentFrame: (node) => Effect.succeedSome(Target.NavigableId.make(node.binding)),
      evaluate: Effect.fnUntraced(function*(realm, call) {
        const document = documents.get(realm)!
        if (call.functionDeclaration === Engine.install) {
          yield* Effect.sleep(options.install?.[depthOf(document)] ?? 0)
          return { _tag: "Value", value: { type: "string", value: "installed" } } as const
        }
        if (call.functionDeclaration === Engine.element) {
          const node = { type: "node", node: { document, binding: frames[depthOf(document)]!.frame } } as const
          // The route asks for the iframe with its identity; reading its plane asks for the node alone
          const asked = call.arguments[0]
          assert(asked?._tag === "Value" && asked.value.type === "string")
          if (JSON.parse(asked.value.value).identify !== true) return { _tag: "Value", value: node } as const
          if (joined) return text(several())
          return {
            _tag: "Value",
            value: {
              type: "array",
              value: [
                node,
                { type: "string", value: `iframe-${depthOf(document)}` },
                { type: "string", value: "visible" }
              ]
            }
          } as const
        }
        const arg = call.arguments[0]
        assert(arg?._tag === "Value" && arg.value.type === "string")
        if (call.functionDeclaration === Engine.cooperate) {
          const command = JSON.parse(arg.value.value) as Engine.CooperativeCommand
          assert(command.command === "start" && command.request.op === "act", command.command)
          return text({ _tag: "Done", response: yield* round(document, command.request.cap) })
        }
        const request = JSON.parse(arg.value.value) as Engine.Request
        if (request.op === "frame") return text(yield* frameAnswer(document, request))
        assert(request.op === "act", request.op)
        return text(yield* round(document, request.cap))
      })
    })))
  )

  /** Sends the request within a deadline, and answers with what the round or the iframes' check said. */
  const send = Effect.fnUntraced(
    function*(
      request: Extract<Engine.Request, { readonly op: "act" }>,
      handlers: boolean,
      deadline: `${number} millis`
    ) {
      const page = yield* Browser.newPage()
      const owner = (page.locator("#go") as LocatorImpl).owner
      const fiber = yield* Effect.gen(function*() {
        const record = yield* Operation.record
        return handlers
          ? yield* Runtime.sendCooperative(
            owner.runtime,
            owner.page,
            request,
            record.id,
            record.budget.at,
            () => Effect.succeed("continue" as const)
          )
          : yield* Runtime.sendRouted(owner.runtime, owner.page, request, record.id, record.budget.at)
      }).pipe(Operation.named("Test.frameRound"), Deadline.within(deadline), Effect.forkScoped)
      yield* TestClock.adjust(deadline)
      const answer = yield* Fiber.join(fiber)
      assert("response" in answer, JSON.stringify(answer))
      return answer.response
    },
    Effect.scoped,
    Effect.provide(layer),
    Effect.provideService(BrowserClock.CurrentClock, clock)
  )

  /** Maps a point through the iframes, collecting a watch or checking clipping without one. */
  const translate = Effect.fnUntraced(
    function*(deadline: `${number} millis`, rendered?: boolean) {
      const page = yield* Browser.newPage()
      const locator = page.locator("#go") as LocatorImpl
      const request = act(options.depth, { apply: false, ...(rendered === undefined ? {} : { rendered }) })
      const fiber = yield* Effect.gen(function*() {
        const record = yield* Operation.record
        const answer = yield* Runtime.sendRouted(
          locator.owner.runtime,
          locator.owner.page,
          { ...request, checks: { ...request.checks, stable: 0 } },
          record.id,
          record.budget.at
        )
        return yield* locator.translate(
          answer.routed,
          { x: 10, y: 10 },
          options.unanswered === undefined ? request.checks : { ...request.checks, inViewport: true },
          record.id,
          undefined,
          options.unanswered === undefined ? "watch" : undefined
        )
      }).pipe(Operation.named("Test.translate"), Deadline.within(deadline), Effect.forkScoped)
      yield* TestClock.adjust(deadline)
      return yield* Fiber.join(fiber)
    },
    Effect.scoped,
    Effect.provide(layer),
    Effect.provideService(BrowserClock.CurrentClock, clock)
  )

  /** Clicks the element within a deadline, and answers with the click's failure. */
  const click = Effect.fnUntraced(
    function*(deadline: `${number} millis`) {
      const page = yield* Browser.newPage()
      const fiber = yield* page.frame(page.locator("iframe")).locator("#go").click().pipe(
        Deadline.within(deadline),
        Effect.flip,
        Effect.forkScoped
      )
      yield* TestClock.adjust(deadline)
      return yield* Fiber.join(fiber)
    },
    Effect.scoped,
    Effect.provide(layer),
    Effect.provideService(BrowserClock.CurrentClock, clock)
  )

  return { send, translate, click, caps, collects }
})

const reasonOf = (response: Engine.Response) => response._tag === "NotReady" ? response.reason._tag : response._tag

describe("rounds through iframes", () => {
  it.effect("reports no rendering update in a nested iframe after waiting for the outer iframe", () =>
    Effect.gen(function*() {
      const { send } = yield* scenario({ depth: 2, collect: [360], unrendered: 1 })
      const response = yield* send(act(2), false, "600 millis")
      assert.strictEqual(reasonOf(response), "NoRenderingOpportunity")
    }))

  for (const handlers of [false, true]) {
    const path = handlers ? ", with a locator handler" : ""

    it.effect(`reports no rendering update in an element's document after waiting for its iframe${path}`, () =>
      Effect.gen(function*() {
        const { send } = yield* scenario({ depth: 1, collect: [360], unrendered: 1 })
        const response = yield* send(act(1), handlers, "600 millis")
        assert.strictEqual(reasonOf(response), "NoRenderingOpportunity")
      }))

    // Installing the engine takes 200 ms of 500, so a cap worked out again as the round is sent would be 150 ms
    it.effect(`a top-level round keeps its cap when installing the engine takes time${path}`, () =>
      Effect.gen(function*() {
        const { send, caps } = yield* scenario({ depth: 0, install: [200] })
        yield* send(act(0), handlers, "500 millis")
        assert.deepStrictEqual(caps, [400])
      }))

    it.effect(`a round in an iframe it didn't wait for keeps its cap${path}`, () =>
      Effect.gen(function*() {
        const { send, caps } = yield* scenario({ depth: 1, install: [0, 200] })
        // A round that only reads has its iframe watched beside it, and collected after
        yield* send(act(1, { apply: false }), handlers, "500 millis")
        assert.deepStrictEqual(caps, [400])
      }))
  }

  for (
    const [unanswered, rendered, hinted] of [
      ["blank", true, true],
      ["rendered", true, false],
      ["blank", false, false]
    ] as const
  ) {
    it.effect(
      `${hinted ? "says no frame was rendered" : "records nothing"} for an unanswered clipping in a ${unanswered} ` +
        `document with rendered ${rendered ? "on" : "off"}`,
      () =>
        Effect.gen(function*() {
          const { send, caps } = yield* scenario({ depth: 1, unanswered })
          const request = act(1, { rendered })
          const response = yield* send(
            { ...request, checks: { ...request.checks, stable: 0, inViewport: true, receivesPointer: true } },
            false,
            "600 millis"
          )
          assert(response._tag === "NotReady", JSON.stringify(response))
          assert.deepStrictEqual(
            { history: response.history.map((reason) => reason._tag), checked: response.checked, rounds: caps },
            { history: hinted ? ["NoRenderingOpportunity"] : [], checked: hinted, rounds: [] }
          )
        })
    )
  }

  it.effect("reports no frame when clipping goes unanswered while mapping a point without a watch", () =>
    Effect.gen(function*() {
      const { translate } = yield* scenario({ depth: 1, unanswered: "blank" })
      assert.deepStrictEqual(yield* translate("600 millis"), {
        _tag: "NotReady",
        reason: { _tag: "NoRenderingOpportunity" }
      })
    }))

  it.effect("starts over when the iframe is replaced while mapping a point through a scroller", () =>
    Effect.gen(function*() {
      const { translate } = yield* scenario({ depth: 1, unanswered: "replaced" })
      assert.deepStrictEqual(yield* translate("600 millis"), { _tag: "Unsettled" })
    }))

  it.effect("does not report two matching iframes as missing while mapping a point through a scroller", () =>
    Effect.gen(function*() {
      const { translate } = yield* scenario({ depth: 1, unanswered: "several" })
      const result = yield* translate("600 millis")
      assert.include(["Strict", "Unsettled"], result._tag, JSON.stringify(result))
    }))

  it.effect("reports an iframe removed while mapping a point through a scroller as missing", () =>
    Effect.gen(function*() {
      const { translate } = yield* scenario({ depth: 1, unanswered: "removed" })
      assert.deepStrictEqual(yield* translate("600 millis"), { _tag: "NotReady", reason: { _tag: "NoMatch" } })
    }))

  it.effect("fails a click as ambiguous when a second iframe appears while its point is mapped", () =>
    Effect.gen(function*() {
      const { click } = yield* scenario({ depth: 1, ambiguous: true })
      const error = yield* click("600 millis")
      assert(error._tag === "LocatorError", String(error))
      assert.strictEqual(error.reason._tag, "StrictViolation")
    }))

  it.effect("waits once for a scaled iframe that renders no frame", () =>
    Effect.gen(function*() {
      const { translate, collects } = yield* scenario({ depth: 1, scaled: true, unrendered: 0 })
      const translated = yield* translate("600 millis")
      assert.deepStrictEqual(translated, { _tag: "NotReady", reason: { _tag: "NoRenderingOpportunity" } })
      assert.strictEqual(collects.length, 1)
    }))

  it.effect("gives no reason for an unrendered iframe when mapping a point with rendered off", () =>
    Effect.gen(function*() {
      const { translate } = yield* scenario({ depth: 1, unrendered: 0 })
      assert.deepStrictEqual(yield* translate("600 millis", false), { _tag: "Unsettled" })
    }))

  it.effect("caps each wait for a scaled iframe by the time left when it is sent", () =>
    Effect.gen(function*() {
      const { translate, collects } = yield* scenario({ depth: 1, scaled: true, collect: [200] })
      const translated = yield* translate("600 millis")
      assert.strictEqual(translated._tag, "Point")
      // Half the time left: 600 ms at the first request, 400 at the second
      assert.deepStrictEqual(collects, [300, 200])
    }))

  for (const rendered of [true, false]) {
    it.effect(
      `${rendered ? "names" : "omits"} the rendering hint for an unrendered iframe with rendered ${
        rendered ? "on" : "off"
      }`,
      () =>
        Effect.gen(function*() {
          const { send } = yield* scenario({ depth: 1, unrendered: 0 })
          const response = yield* send(act(1, { rendered }), false, "600 millis")
          assert.strictEqual(reasonOf(response), rendered ? "NoRenderingOpportunity" : "NotStable")
        })
    )
  }
})
