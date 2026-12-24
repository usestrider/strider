/**
 * A failure's `diagnostics.operationId` leads to its operation: the span's `browser.operation.id`, and the same
 * parameter of its step in a trace.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { assert, describe, it } from "@effect/vitest"
import { Browser, Deadline, Dialog, FileChooser, FileInput, Trace } from "@usestrider/browser"
import { Chromium } from "@usestrider/browser/chromium"
import * as Cause from "effect/Cause"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Zip from "effect/encoding/Zip"
import * as Exit from "effect/Exit"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Stream from "effect/Stream"
import * as Tracer from "effect/Tracer"
import type * as Adapter from "../src/internal/adapter.ts"
import * as BrowserImpl from "../src/internal/browser.ts"
import * as ChromiumLauncher from "../src/internal/chromiumLauncher.ts"
import * as Fake from "../src/internal/fake.ts"
import * as FirefoxLauncher from "../src/internal/firefoxLauncher.ts"
import * as Handles from "../src/internal/handles.ts"
import * as Internal from "../src/internal/operation.ts"
import * as Recorders from "../src/internal/recorders.ts"

const attribute = "browser.operation.id"

/** Runs `self` with a tracer that keeps every span. */
const traced = <A, E, R>(self: (spans: ReadonlyArray<Tracer.NativeSpan>) => Effect.Effect<A, E, R>) => {
  const spans: Array<Tracer.NativeSpan> = []
  const tracer = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options)
      spans.push(span)
      return span
    }
  })
  return self(spans).pipe(Effect.withTracer(tracer))
}

const named = (spans: ReadonlyArray<Tracer.NativeSpan>, name: string) => {
  const found = spans.filter((span) => span.attributes.get("browser.operation") === name)
  assert.strictEqual(found.length, 1, `spans of ${name}`)
  return found[0]!
}

/** What a span ended with. */
const failureOf = (span: Tracer.NativeSpan): unknown => {
  if (span.status._tag !== "Ended" || !Exit.isFailure(span.status.exit)) return assert.fail("The span didn't fail")
  return Option.getOrThrow(Cause.findErrorOption(span.status.exit.cause))
}

const idOf = (error: unknown): string => (error as { diagnostics: { operationId: string } }).diagnostics.operationId

/** An operation that fails with its own diagnostics, as the library's failures do. */
const failing = (name: string, options: { readonly attributes?: Record<string, unknown> } = {}) =>
  Internal.currentDiagnostics.pipe(
    Effect.flatMap((diagnostics) => Effect.fail({ _tag: "Probe" as const, diagnostics })),
    Internal.named(name, options)
  )

const steps = Effect.fnUntraced(function*(archive: string) {
  const fs = yield* FileSystem.FileSystem
  const entries = yield* fs.stream(archive).pipe(
    Stream.pipeThroughChannel(Zip.decode()),
    Stream.mapEffect((entry) =>
      Stream.mkString(Stream.decodeText(entry.body)).pipe(
        Effect.map((body) => [entry.header.path, body] as const)
      )
    ),
    Stream.runCollect
  )
  return new Map(entries).get("trace.trace")!.trim().split("\n")
    .map((line) => JSON.parse(line))
    .filter((event) => event.type === "before")
})

/** Fails a probe operation on a page while it is traced, and reads its step from the exported trace. */
const tracedFailure = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped()
  const page = yield* Browser.newPage()
  const trace = yield* Trace.record(page)
  const error = yield* Effect.flip(failing("Probe.traced", { attributes: { "browser.page.id": page.id } }))
  yield* trace.exportTrace(`${directory}/trace.zip`)
  const params = (yield* steps(`${directory}/trace.zip`))
    .flatMap((step) =>
      step.params?.["browser.page.id"] === page.id && step.params[attribute] !== undefined
        ? [step.params[attribute]]
        : []
    )
  return { error, params }
})

const tracing = Browser.layerTest("").pipe(Layer.provideMerge(NodeServices.layer))

describe("a failure's operationId", () => {
  it.live("is on its operation's span and its trace step", () =>
    traced((spans) =>
      Effect.gen(function*() {
        const { error, params } = yield* tracedFailure
        assert.strictEqual(named(spans, "Probe.traced").attributes.get(attribute), idOf(error))
        assert.deepStrictEqual(params, [idOf(error)])
      })
    ).pipe(Effect.scoped, Effect.provide(tracing)))

  it.live("is on its trace step with its span suppressed", () =>
    traced((spans) =>
      Effect.gen(function*() {
        const { error, params } = yield* tracedFailure
        assert.isFalse(spans.some((span) => span.attributes.has("browser.operation")))
        assert.deepStrictEqual(params, [idOf(error)])
      })
    ).pipe(
      Effect.provideService(Browser.TracerDisabledWhen, () => true),
      Effect.scoped,
      Effect.provide(tracing)
    ))

  it.live("is its own for a step and for the operation around it", () =>
    traced((spans) =>
      Effect.gen(function*() {
        const error = yield* failing("Probe.step").pipe(Internal.named("Probe.outer"), Effect.flip)
        const step = named(spans, "Probe.step").attributes.get(attribute)
        const outer = named(spans, "Probe.outer").attributes.get(attribute)
        assert.strictEqual(step, idOf(error))
        assert.isString(outer)
        assert.notStrictEqual(outer, step)
      })
    ))

  it.live("leads to the operation's span for a step's Timeout that leaves as the operation's", () =>
    traced((spans) =>
      Effect.gen(function*() {
        const step = Effect.flatMap(Internal.record, (record) => record.bound(Effect.never)).pipe(
          Internal.named("Probe.step")
        )
        const error = yield* step.pipe(
          Internal.named("Probe.outer"),
          Effect.provideService(Deadline.DefaultBudget, Duration.millis(20)),
          Effect.flip
        )
        assert.strictEqual(named(spans, "Probe.outer").attributes.get(attribute), idOf(error))
      })
    ))

  it.live("is new for each run of one effect, whatever the caller's attributes say", () =>
    traced((spans) =>
      Effect.gen(function*() {
        const once = failing("Probe.twice", { attributes: { [attribute]: "mine" } })
        const ids = [idOf(yield* Effect.flip(once)), idOf(yield* Effect.flip(once))]
        assert.notStrictEqual(ids[0], ids[1])
        assert.deepStrictEqual(spans.map((span) => span.attributes.get(attribute)), ids)
      })
    ))

  it.live("is minted before a recording's `before`, which the deadline doesn't count", () =>
    Effect.gen(function*() {
      yield* Recorders.register({
        covers: () => true,
        begin: () => ({ before: Effect.sleep("300 millis"), end: () => Effect.void })
      })
      const left = yield* Effect.flatMap(Internal.record, (record) => Effect.succeed(record.left())).pipe(
        Internal.named("Probe.slow"),
        Effect.provideService(Deadline.DefaultBudget, Duration.millis(200))
      )
      assert.isAbove(left, 100)
    }).pipe(Effect.scoped))
})

describe("a failed launch's or connect's operationId", () => {
  const platform = Layer.mergeAll(NodeServices.layer, NodeSocket.layerWebSocketConstructor)
  const cases = {
    "Chromium.launch": ChromiumLauncher.launch({ startupWindow: true, executablePath: "/nowhere/chrome" }),
    "Firefox.launch": FirefoxLauncher.launch({ executablePath: "/nowhere/firefox" }),
    "Chromium.resolveEndpoint": Layer.build(Chromium.layerConnect("http://127.0.0.1:1")),
    "Browser.connect": Layer.build(Chromium.layerConnect("ws://127.0.0.1:1/devtools/browser/x"))
  }
  for (const [name, run] of Object.entries(cases)) {
    it.live(`is on the span of ${name}`, () =>
      traced((spans) =>
        Effect.gen(function*() {
          const error = yield* Effect.flip(Effect.scoped(run as Effect.Effect<unknown, unknown, never>))
          const again = yield* Effect.flip(Effect.scoped(run as Effect.Effect<unknown, unknown, never>))
          assert.notStrictEqual(idOf(error), idOf(again))
          assert.deepStrictEqual(
            spans.filter((span) => span.attributes.get("browser.operation") === name)
              .map((span) => span.attributes.get(attribute)),
            [idOf(error), idOf(again)]
          )
        })
      ).pipe(Effect.provide(platform)))
  }
})

/** The fake, with file choosers, whose obligations the test opens. */
const choosers = () => {
  let send!: Adapter.Sink
  const layer = BrowserImpl.layer((sink) => {
    send = sink
    return Fake.connect([], {
      info: new Browser.Info(Fake.info),
      capabilities: new Browser.CapabilitySet({
        entries: Fake.capabilities.map((entry) =>
          entry.name === "fileChooser" ? { ...entry, status: "supported", limitations: [] } : entry
        )
      })
    })(sink)
  })
  return { layer, open: (fact: Parameters<Adapter.Sink>[0]) => send(fact) }
}

/** Waits for a decision's span to end. */
const ended = Effect.fnUntraced(function*(spans: ReadonlyArray<Tracer.NativeSpan>, name: string) {
  while (!spans.some((span) => span.name === name && span.status._tag === "Ended")) yield* Effect.sleep("5 millis")
  return named(spans, name)
})

describe("a handler decision's operationId", () => {
  const decideDialog = Effect.fnUntraced(function*(
    handler: (dialog: Dialog.Pending) => Effect.Effect<Dialog.Decision, unknown>,
    spans: ReadonlyArray<Tracer.NativeSpan>
  ) {
    const page = yield* Browser.newPage()
    yield* Dialog.handle(page, handler)
    return yield* ended(spans, "Dialog.handle")
  })

  const decideChooser = (
    handler: (chooser: FileChooser.Pending) => Effect.Effect<FileChooser.Decision, unknown>,
    spans: ReadonlyArray<Tracer.NativeSpan>
  ) => {
    const fake = choosers()
    return Effect.gen(function*() {
      const page = yield* Browser.newPage()
      yield* FileChooser.handle(page, handler)
      yield* fake.open({
        _tag: "ObligationOpened",
        obligation: "chooser-id" as Adapter.ObligationId,
        subject: {
          _tag: "FileChooser",
          navigable: Handles.page(page).entry.id,
          multiple: false,
          element: Option.none()
        }
      })
      return yield* ended(spans, "FileChooser.handle")
    }).pipe(Effect.provide(fake.layer))
  }

  const failingHandler = () =>
    Effect.flatMap(Internal.currentDiagnostics, (diagnostics) => Effect.fail({ _tag: "Probe", diagnostics }))

  it.live("is on a dialog decision's span when it fails", () =>
    traced((spans) =>
      Effect.gen(function*() {
        const span = yield* decideDialog(failingHandler, spans)
        assert.strictEqual(span.attributes.get(attribute), idOf(failureOf(span)))
      })
    ).pipe(Effect.scoped, Effect.provide(Browser.layerTest("-dialog(prompt)"))))

  it.live("is on a dialog decision's span when it times out", () =>
    traced((spans) =>
      Effect.gen(function*() {
        const span = yield* decideDialog(() => Effect.never, spans)
        assert.strictEqual(span.attributes.get(attribute), idOf(failureOf(span)))
      })
    ).pipe(
      Effect.provideService(Deadline.DefaultBudget, Duration.millis(20)),
      Effect.scoped,
      Effect.provide(Browser.layerTest("-dialog(prompt)"))
    ))

  it.live("is on a file chooser decision's span when it fails", () =>
    traced((spans) =>
      Effect.gen(function*() {
        const span = yield* decideChooser(
          FileChooser.choose([FileInput.local("/tmp/a"), FileInput.local("/tmp/b")]),
          spans
        )
        assert.strictEqual(span.attributes.get(attribute), idOf(failureOf(span)))
      })
    ).pipe(Effect.scoped))

  it.live("is on a file chooser decision's span when it times out", () =>
    traced((spans) =>
      Effect.gen(function*() {
        const span = yield* decideChooser(() => Effect.never, spans)
        assert.strictEqual(span.attributes.get(attribute), idOf(failureOf(span)))
      })
    ).pipe(Effect.provideService(Deadline.DefaultBudget, Duration.millis(20)), Effect.scoped))
})
