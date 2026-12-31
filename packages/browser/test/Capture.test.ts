import { assert, describe, it } from "@effect/vitest"
import { Browser, type Page } from "@usestrider/browser"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import * as CapturePolicy from "../src/ai/CapturePolicy.ts"
import type * as Adapter from "../src/internal/adapter.ts"
import * as BrowserImpl from "../src/internal/browser.ts"
import * as Engine from "../src/internal/engine.ts"
import * as Fake from "../src/internal/fake.ts"
import * as SnapshotImpl from "../src/internal/snapshot.ts"
import * as Toolkit from "../src/internal/toolkit.ts"
import * as MonotonicInstant from "../src/MonotonicInstant.ts"
import * as Snapshot from "../src/Snapshot.ts"
import * as Target from "../src/Target.ts"
import * as UncaughtException from "../src/UncaughtException.ts"

it.effect("rejects an unknown screenshot format before asking for WebP quality", () =>
  Effect.scoped(Effect.gen(function*() {
    const page = yield* Browser.newPage()
    const error = yield* page.screenshot({ format: "gif" } as unknown as Page.ScreenshotOptions).pipe(Effect.flip)
    assert.strictEqual(error._tag, "PageError")
    if (error._tag === "PageError") {
      assert.strictEqual(error.reason._tag, "InvalidInput")
      if (error.reason._tag === "InvalidInput") {
        assert.strictEqual(error.reason.input, "format")
      }
    }
  })).pipe(Effect.provide(Browser.layerTest(""))))

it.effect("refuses screenshot checks on an area that isn't an element", () =>
  Effect.scoped(Effect.gen(function*() {
    const page = yield* Browser.newPage()
    for (const area of ["viewport", "fullPage", undefined] as const) {
      const error = yield* page.screenshot({ area, checks: { visible: false } }).pipe(Effect.flip)
      assert.strictEqual(error._tag, "PageError")
      if (error._tag === "PageError") {
        assert.strictEqual(error.reason._tag, "InvalidInput")
        if (error.reason._tag === "InvalidInput") assert.strictEqual(error.reason.input, "checks")
      }
    }
  })).pipe(Effect.provide(Browser.layerTest(""))))

it.effect("forwards omitBackground as false for JPEG and true for PNG and WebP", () =>
  Effect.gen(function*() {
    const received: Array<Adapter.ScreenshotOptions> = []
    const layer = BrowserImpl.layer((sink) =>
      Fake.connect([], {
        info: new Browser.Info(Fake.info),
        capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
      })(sink).pipe(Effect.map((adapter): Adapter.AdapterConnection => ({
        ...adapter,
        screenshot: (_id, options) =>
          Effect.sync(() => {
            received.push(options)
            return new Uint8Array([1])
          })
      })))
    )
    yield* Effect.gen(function*() {
      const page = yield* Browser.newPage()
      yield* page.screenshot({ caret: "initial", omitBackground: true })
      yield* page.screenshot({ caret: "initial", format: "png", omitBackground: true })
      yield* page.screenshot({ caret: "initial", format: "webp", quality: 80, omitBackground: true })
      yield* page.screenshot({ caret: "initial", format: "jpeg", quality: 80, omitBackground: true })
    }).pipe(Effect.scoped, Effect.provide(layer))
    assert.deepStrictEqual(
      received.map((options) => ({ format: options.format, omitBackground: options.omitBackground })),
      [
        { format: "png", omitBackground: true },
        { format: "png", omitBackground: true },
        { format: "webp", omitBackground: true },
        { format: "jpeg", omitBackground: false }
      ]
    )
  }))

/** A browser whose engine answers an element capture's requests with `answer`, keeping each request it is sent. */
const measuring = (answer: (request: Engine.Request) => Effect.Effect<unknown>) => {
  const requests: Array<Engine.Request> = []
  const layer = BrowserImpl.layer((sink) =>
    Fake.connect([], {
      info: new Browser.Info(Fake.info),
      capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
    })(sink).pipe(Effect.map((adapter): Adapter.AdapterConnection => ({
      ...adapter,
      realm: (document) => Effect.succeed(Target.RealmId.make(`realm of ${document}`)),
      screenshot: () => Effect.succeed(new Uint8Array([1])),
      evaluate: Effect.fnUntraced(function*(_realm, call) {
        if (call.functionDeclaration === Engine.install) {
          return { _tag: "Value", value: { type: "string", value: "installed" } } as const
        }
        const argument = call.arguments[0]
        assert(argument?._tag === "Value" && argument.value.type === "string")
        const request = JSON.parse(argument.value.value) as Engine.Request
        requests.push(request)
        return { _tag: "Value", value: { type: "string", value: JSON.stringify(yield* answer(request)) } } as const
      })
    })))
  )
  return { layer, requests }
}

const measured = {
  _tag: "Ready",
  element: "p#target",
  scrolled: false,
  point: null,
  draggable: false,
  checked: null,
  fill: null,
  selected: null,
  box: { rect: { x: 0, y: 0, width: 10, height: 10 }, scroll: { x: 0, y: 0 } }
}

const unmeasured = {
  _tag: "NotReady",
  reason: { _tag: "NotVisible" },
  history: [{ _tag: "NotVisible" }],
  scrolled: false,
  checked: true
}

const samples: Engine.StabilitySamples = {
  element: "1:1",
  box: { x: 0.1, y: 0, width: 10, height: 10 },
  still: 2,
  taken: 3,
  timed: true,
  sampledAt: 100.5
}

describe("an element capture's samples", () => {
  it.effect("go from each round's answer to the next round's request", () =>
    Effect.gen(function*() {
      const answers = [{ ...unmeasured, samples }, unmeasured, measured]
      let round = 0
      const { layer, requests } = measuring(() => Effect.sync(() => answers[round++]))
      yield* Effect.gen(function*() {
        const page = yield* Browser.newPage()
        yield* page.screenshot({ area: { element: page.locator("#target") }, caret: "initial" })
        assert.deepStrictEqual(
          requests.map((request) => request.op === "act" ? request.samples : request.op),
          [undefined, samples, undefined]
        )
      }).pipe(Effect.scoped, Effect.provide(layer))
    }))

  it.effect("leave nothing to send the page when the capture is interrupted", () =>
    Effect.gen(function*() {
      const sent = yield* Deferred.make<void>()
      const { layer, requests } = measuring(() =>
        requests.length === 1
          ? Effect.succeed({ ...unmeasured, samples })
          : Effect.andThen(Deferred.succeed(sent, undefined), Effect.never)
      )
      yield* Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const capture = yield* page.screenshot({ area: { element: page.locator("#target") }, caret: "initial" }).pipe(
          Effect.forkChild
        )
        yield* Deferred.await(sent)
        yield* Fiber.interrupt(capture)
        assert.deepStrictEqual(requests.map((request) => request.op), ["act", "act"])
      }).pipe(Effect.scoped, Effect.provide(layer))
    }))
})

it.effect("refuses a PDF outline without tags, printed whole or streamed", () =>
  Effect.scoped(Effect.gen(function*() {
    const page = yield* Browser.newPage()
    const printed = yield* page.pdf({ outline: true }).pipe(Effect.flip)
    const streamed = yield* Stream.runDrain(page.pdfStream({ outline: true, tagged: false })).pipe(Effect.flip)
    for (const error of [printed, streamed]) {
      assert.strictEqual(error._tag, "PageError")
      if (error._tag === "PageError") assert.deepInclude(error.reason, { _tag: "InvalidInput", input: "outline" })
    }
  })).pipe(Effect.provide(Browser.layerTest(""))))

const node = (options: Partial<Snapshot.Node> = {}): Snapshot.Node => ({
  ref: Option.some(Snapshot.RefId.make("e1")),
  role: { _tag: "Aria", role: "article" },
  name: { _tag: "Accessible", value: "Label [name from: text] \"quoted\"" },
  states: new Set(["invalid"]),
  validationMessage: Option.some("private \"message\"\n[ref=fake]"),
  children: [],
  ...options
})

describe("capture tree", () => {
  it("keeps the strict and local capture presets explicit", () => {
    assert.deepStrictEqual(
      CapturePolicy.strict,
      new CapturePolicy.CapturePolicy({
        screenshots: "denied",
        snapshotText: "redacted",
        consoleText: "omitted"
      })
    )
    assert.deepStrictEqual(
      CapturePolicy.local,
      new CapturePolicy.CapturePolicy({
        screenshots: "allowed",
        snapshotText: "full",
        consoleText: "full"
      })
    )
  })

  it("renders quoted labels without treating their text as masking metadata", () => {
    for (const value of ["Label [name from: text]", "x [validationMessage=", "Label \"quoted\" \\ tail\nnext"]) {
      const root = node({ editable: true, name: { _tag: "Accessible", value } })
      const text = SnapshotImpl.render(Toolkit.redacted(root))
      assert.include(text, `article ${JSON.stringify(value)}`)
      assert.include(text, "[validationMessage=\"•••\"]")
      assert.include(text, "[ref=e1]")
      assert.include(text, "[invalid]")
    }
  })

  it("masks editable content independently of role, preserving labels, refs and state", () => {
    const root = node({ editable: true, children: [node({ name: { _tag: "Accessible", value: "private" } })] })
    const redacted = Toolkit.redacted(root)
    assert.deepStrictEqual(redacted.name, root.name)
    assert.deepStrictEqual(redacted.ref, root.ref)
    assert.deepStrictEqual(redacted.states, root.states)
    assert.deepStrictEqual(redacted.validationMessage, Option.some("•••"))
    assert.deepStrictEqual(redacted.children[0]!.name, { _tag: "Accessible", value: "•••" })
    assert.strictEqual(root.children[0]!.name._tag === "Accessible" && root.children[0]!.name.value, "private")
  })

  it("masks text-derived editable names, including semantic roles", () => {
    for (const role of ["article", "paragraph", "editable", "textbox"]) {
      const root = node({
        editable: true,
        role: { _tag: "Aria", role },
        name: { _tag: "Inferred", value: "private", from: "text" }
      })
      assert.deepStrictEqual(Toolkit.redacted(root).name, { _tag: "Inferred", value: "•••", from: "text" })
    }
  })

  it("redacts all exception details, keeping event time and preserving full diagnostics", () => {
    const exception = new UncaughtException.UncaughtException({
      kind: "thrown",
      name: "private-name",
      message: "private-message",
      stack: Option.some("private-stack"),
      stackTrace: [],
      location: Option.none(),
      origin: { _tag: "Page", page: Target.NavigableId.make("private-origin") },
      at: MonotonicInstant.MonotonicInstant.make(123456789)
    })
    assert.strictEqual(Toolkit.exceptionLine(exception, true), "uncaught exception at 123456789")
    assert.strictEqual(Toolkit.exceptionLine(exception, false), "private-name: private-message")
  })

  it("keeps quoted labels and masks validation text on every role", () => {
    for (const role of ["textbox", "combobox", "button"]) {
      const root = node({ role: { _tag: "Aria", role } })
      const redacted = Toolkit.redacted(root)
      assert.deepStrictEqual(redacted.name, root.name)
      assert.deepStrictEqual(redacted.validationMessage, Option.some("•••"))
    }
    const ordinary = node({
      role: { _tag: "Aria", role: "text" },
      name: { _tag: "Accessible", value: "[validationMessage=\"ordinary text\"]" }
    })
    assert.deepStrictEqual(Toolkit.redacted(ordinary).name, ordinary.name)
  })

  it("masks accessible names taken from editable content without masking labels", () => {
    const root = node({ editable: true, name: { _tag: "Accessible", value: "private", from: "text" } })
    assert.deepStrictEqual(Toolkit.redacted(root).name, { _tag: "Accessible", value: "•••", from: "text" })
  })

  it("masks field-content names on other nodes without changing public labels or the source tree", () => {
    for (
      const name of [
        { _tag: "Accessible" as const, value: "private", fieldContent: true },
        { _tag: "Inferred" as const, value: "private", from: "nearbyLabel" as const, fieldContent: true }
      ]
    ) {
      const root = node({ name })
      const decoded = Schema.decodeUnknownSync(Snapshot.Node)(root)
      assert.deepStrictEqual(decoded.name, name)
      assert.deepStrictEqual(Toolkit.redacted(decoded).name, { ...name, value: "•••" })
      assert.deepStrictEqual(root.name, name)
      const publicLabel = node({ name: { ...name, value: "Public", fieldContent: false } })
      assert.deepStrictEqual(Toolkit.redacted(publicLabel).name, publicLabel.name)
    }
  })

  it("decodes old snapshot nodes without editability and preserves the new signal", () => {
    const decode = Schema.decodeUnknownSync(Snapshot.Node)
    assert.isUndefined(decode(node()).editable)
    assert.strictEqual(decode(node({ editable: true })).editable, true)
  })
})
