/**
 * A failure's `diagnostics.operationId` leads to its operation: the span's `browser.operation.id`, and the same
 * parameter of its step in a trace.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { assert, describe, it } from "@effect/vitest"
import { Browser, Deadline, Dialog, FileChooser, FileInput, Operation, Target, Trace } from "@usestrider/browser"
import { Chromium } from "@usestrider/browser/chromium"
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Zip from "effect/encoding/Zip"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Stream from "effect/Stream"
import * as Tracer from "effect/Tracer"
import * as Adapter from "../src/internal/adapter.ts"
import * as BrowserImpl from "../src/internal/browser.ts"
import * as BrowserClock from "../src/internal/browserClock.ts"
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

/** The fake, with a file chooser on an input, whose page answers evaluations as `evaluate` says. */
const inputChooser = (
  evaluate: Adapter.AdapterConnection["evaluate"],
  clock: BrowserClock.BrowserClock = BrowserClock.live
) => {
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
    })(sink).pipe(Effect.map((adapter): Adapter.AdapterConnection => ({
      ...adapter,
      realm: () => Effect.succeed("upload-realm" as Target.RealmId),
      evaluate,
      resolve: () => Effect.void
    })))
  })
  const node: Adapter.NodeBinding = { document: "upload-document" as Target.DocumentId, binding: "upload-input" }
  /** Registers `handler`, opens a chooser for it, and gives the decision's ended span. */
  const decide = Effect.fnUntraced(function*(
    handler: (chooser: FileChooser.Pending) => Effect.Effect<FileChooser.Decision, unknown>,
    spans: ReadonlyArray<Tracer.NativeSpan>
  ) {
    const page = yield* Browser.newPage()
    yield* FileChooser.handle(page, handler).pipe(Effect.provideService(BrowserClock.CurrentClock, clock))
    yield* send({
      _tag: "ObligationOpened",
      obligation: "input-chooser" as Adapter.ObligationId,
      subject: {
        _tag: "FileChooser",
        navigable: Handles.page(page).entry.id,
        multiple: true,
        element: Option.some(node)
      }
    })
    return yield* ended(spans, "FileChooser.handle")
  }, Effect.provide(layer))
  return decide
}

/** A page that answers until the made files are assigned to the input, where `assign` answers. */
const assigning =
  (assign: ReturnType<Adapter.AdapterConnection["evaluate"]>): Adapter.AdapterConnection["evaluate"] =>
  (_realm, call) =>
    /function (uploadAll|beginUpload)\b/.test(call.functionDeclaration)
      ? assign
      : Effect.succeed({ _tag: "Value", value: { type: "undefined" } })

const files = [FileInput.local("/tmp/a"), FileInput.local("/tmp/b")]

interface Failed {
  readonly operation?: string
  readonly phase?: string
  readonly budget?: Duration.Duration
  readonly diagnostics: { readonly operationId: string }
}

describe("a file chooser selection's check", () => {
  const stalled = () => Effect.never

  it.live("keeps a named step's earlier write when its selection check times out", () =>
    traced((spans) =>
      Effect.gen(function*() {
        yield* inputChooser(stalled)((chooser) => {
          if (chooser._tag !== "Multiple") return Effect.die("a single chooser")
          return Effect.andThen(
            Operation.markSent.pipe(Operation.named("Probe.send")),
            chooser.select(files).pipe(Deadline.within("100 millis"))
          ).pipe(Operation.named("Probe.choose"))
        }, spans)
        const span = named(spans, "Probe.choose")
        const error = failureOf(span)
        assert(Deadline.isTimeout(error))
        assert.strictEqual(error.diagnostics.operationId, span.attributes.get(attribute))
        assert.strictEqual(error.operation, "Probe.choose")
        assert.strictEqual(error.phase, "resolving")
        assert.deepStrictEqual(error.diagnostics.dispatch, { _tag: "Acknowledged", result: "ok" })
        assert.include(error.diagnostics.progress.map(({ step }) => step), "Probe.send")
      })
    ).pipe(Effect.provideService(Deadline.DefaultBudget, Duration.seconds(2)), Effect.scoped))

  it.live("ends at a deadline the handler puts around it, under the decision's id", () =>
    traced((spans) =>
      Effect.gen(function*() {
        const failed = yield* Deferred.make<readonly [unknown, number]>()
        const span = yield* inputChooser(stalled)((chooser) => {
          if (chooser._tag !== "Multiple") return Effect.die("a single chooser")
          const started = performance.now()
          return chooser.select(files).pipe(
            Deadline.within("100 millis"),
            Effect.tapError((error) => Deferred.succeed(failed, [error, performance.now() - started]))
          )
        }, spans)
        const [error, elapsed] = yield* Deferred.await(failed)
        assert.isBelow(elapsed, 1000)
        assert.isAtMost(Duration.toMillis((error as Failed).budget!), 100)
        assert.strictEqual((error as Failed).operation, "FileChooser.handle")
        assert.strictEqual(idOf(error), span.attributes.get(attribute))
      })
    ).pipe(Effect.provideService(Deadline.DefaultBudget, Duration.seconds(2)), Effect.scoped))

  it.live("carries the id and name of a step of the handler's that runs it", () =>
    traced((spans) =>
      Effect.gen(function*() {
        const failed = yield* Deferred.make<unknown>()
        yield* inputChooser(stalled)((chooser) => {
          if (chooser._tag !== "Multiple") return Effect.die("a single chooser")
          return chooser.select(files).pipe(
            Deadline.within("100 millis"),
            Internal.named("Probe.choose"),
            Effect.tapError((error) => Deferred.succeed(failed, error))
          )
        }, spans)
        const error = yield* Deferred.await(failed)
        assert.isAtMost(Duration.toMillis((error as Failed).budget!), 100)
        assert.strictEqual((error as Failed).operation, "Probe.choose")
        assert.strictEqual(idOf(error), named(spans, "Probe.choose").attributes.get(attribute))
      })
    ).pipe(Effect.provideService(Deadline.DefaultBudget, Duration.seconds(2)), Effect.scoped))
})

describe("made files set on a chooser's input", () => {
  const made = FileChooser.choose(FileInput.bytes("a.txt", "text/plain", new Uint8Array([1])))

  it.live("fail under the decision's id when the page has gone", () =>
    traced((spans) =>
      Effect.gen(function*() {
        const gone = assigning(
          Effect.fail(
            new Adapter.AdapterError({
              reason: {
                _tag: "Gone",
                target: { _tag: "Document", id: "upload-document" as Target.DocumentId },
                reason: new Target.Vanished({})
              }
            })
          )
        )
        const span = yield* inputChooser(gone)(made, spans)
        const error = failureOf(span)
        assert(Target.isTargetGone(error))
        assert.strictEqual(error.diagnostics.operationId, span.attributes.get(attribute))
        assert.strictEqual(error.diagnostics.dispatch._tag, "MayHaveBeenSent")
      })
    ).pipe(Effect.scoped))

  it.live("fail under the decision's id when the page never answers", () =>
    traced((spans) =>
      Effect.gen(function*() {
        const span = yield* inputChooser(assigning(Effect.never))(made, spans)
        const error = failureOf(span) as Failed
        assert.strictEqual(idOf(error), span.attributes.get(attribute))
        assert.strictEqual(error.phase, "dispatchedUnconfirmed")
      })
    ).pipe(Effect.provideService(Deadline.DefaultBudget, Duration.millis(200)), Effect.scoped))

  it.live("time out by what was sent to set them, not what the handler did before", () =>
    traced((spans) =>
      Effect.gen(function*() {
        const acted = Effect.flatMap(Internal.record, (record) =>
          Effect.sync(() => {
            record.markSent()
            record.markConfirmed()
          })).pipe(Internal.named("Probe.acts"))
        // Too large to assign in one call, so the page stalls before any file reaches the input
        const large = FileChooser.choose(FileInput.bytes("a.bin", "text/plain", new Uint8Array(100_000)))
        const span = yield* inputChooser(assigning(Effect.never))(
          (chooser) => Effect.andThen(acted, large(chooser)),
          spans
        )
        const error = failureOf(span) as Failed
        assert.strictEqual(idOf(error), span.attributes.get(attribute))
        assert.strictEqual(error.phase, "resolving")
      })
    ).pipe(Effect.provideService(Deadline.DefaultBudget, Duration.millis(200)), Effect.scoped))
})

/**
 * A browser clock whose timers end only when told to, so a test says which of two timers set for one deadline wins:
 * the decision's own, which `handlers.ts` sets, or those of the waits inside it.
 */
const heldClock = () => {
  let time = 0
  const timers: Array<{ readonly decision: boolean; readonly at: number; readonly wake: Deferred.Deferred<void> }> = []
  const clock: BrowserClock.BrowserClock = {
    now: () => time as ReturnType<BrowserClock.BrowserClock["now"]>,
    sleep: (millis) => {
      // Read where the wait is made, which names its caller
      const decision = new Error().stack!.includes("internal/handlers.ts")
      return Effect.suspend(() => {
        const wake = Deferred.makeUnsafe<void>()
        timers.push({ decision, at: time + millis * 1e6, wake })
        return Deferred.await(wake)
      })
    }
  }
  const end = (timer: "decision" | "inner") => {
    for (const { at, decision, wake } of timers) {
      if (decision !== (timer === "decision")) continue
      time = Math.max(time, at)
      Deferred.doneUnsafe(wake, Effect.void)
    }
  }
  const advance = (millis: number) => {
    time += millis * 1e6
  }
  /** The waits set so far, other than the decision's, which `endAll` ends alone. */
  const waits = () => timers.filter((timer) => !timer.decision)
  const endAll = (ending: ReturnType<typeof waits>) => {
    for (const { at, wake } of ending) {
      time = Math.max(time, at)
      Deferred.doneUnsafe(wake, Effect.void)
    }
  }
  return { clock, end, advance, waits, endAll }
}

/** An operation of the handler's that sends something the browser confirms. */
const acted = Effect.flatMap(Internal.record, (record) =>
  Effect.sync(() => {
    record.markSent()
    record.markConfirmed()
  })).pipe(Internal.named("Probe.acts"))

/**
 * Runs `handler` against a page that stops answering at the evaluation `stall` matches, then ends `timer`, and gives
 * what the decision's span failed with.
 */
const timedOutBy = Effect.fnUntraced(function*(
  timer: "decision" | "inner",
  stall: RegExp,
  handler: (chooser: FileChooser.Pending, reached: Deferred.Deferred<void>) => Effect.Effect<unknown, unknown>,
  spans: ReadonlyArray<Tracer.NativeSpan>,
  owner = "FileChooser.handle"
) {
  const { clock, end } = heldClock()
  const reached = yield* Deferred.make<void>()
  const evaluate: Adapter.AdapterConnection["evaluate"] = (_realm, call) =>
    stall.test(call.functionDeclaration)
      ? Effect.andThen(Deferred.succeed(reached, undefined), Effect.never)
      : Effect.succeed({ _tag: "Value", value: { type: "undefined" } })
  const ending = yield* Effect.gen(function*() {
    yield* Deferred.await(reached)
    while (!spans.some((span) => span.name === "FileChooser.handle" && span.status._tag === "Ended")) {
      yield* Effect.sleep("5 millis")
      end(timer)
    }
  }).pipe(Effect.forkChild)
  const span = yield* inputChooser(evaluate, clock)(
    (chooser) => handler(chooser, reached) as Effect.Effect<FileChooser.Decision, unknown>,
    spans
  )
  yield* Fiber.join(ending)
  const error = failureOf(span) as Failed
  // The decision's timer fails the decision's own operation; a step of the handler's that an inner one fails keeps its id
  assert.strictEqual(
    idOf(error),
    (owner === "FileChooser.handle" ? span : named(spans, owner)).attributes.get(attribute)
  )
  return error
})

describe("a chooser's timeout, whichever timer ends it", () => {
  const select = (chooser: FileChooser.Pending) =>
    chooser._tag === "Multiple" ? chooser.select(files) : Effect.die("a single chooser")
  const made = (size: number) => FileChooser.choose(FileInput.bytes("a.bin", "text/plain", new Uint8Array(size)))
  const cases = [
    ["a selection check", /webkitdirectory/, select, "resolving"],
    [
      "a selection check in a step of the handler's",
      /webkitdirectory/,
      (chooser: FileChooser.Pending) => select(chooser).pipe(Internal.named("Probe.choose")),
      "resolving"
    ],
    ["the preparation of made files", /function beginUpload\b/, made(100_000), "resolving"],
    ["the assignment of made files", /function uploadAll\b/, made(1), "dispatchedUnconfirmed"]
  ] as const
  for (const [stage, stall, choose, phase] of cases) {
    for (const timer of ["decision", "inner"] as const) {
      it.live(`is ${phase} for ${stage} that stalls after an earlier send, ended by the ${timer} timer`, () =>
        traced((spans) =>
          Effect.gen(function*() {
            const error = yield* timedOutBy(
              timer,
              stall,
              (chooser) => Effect.andThen(acted, choose(chooser)),
              spans,
              timer === "inner" && stage.includes("step") ? "Probe.choose" : undefined
            )
            assert.strictEqual(error.phase, phase)
          })
        ).pipe(Effect.scoped))
    }
  }

  it.live("drops an interrupted step's phase before the enclosing decision's later deadline", () =>
    traced((spans) =>
      Effect.gen(function*() {
        const { clock, advance, end } = heldClock()
        const reached = yield* Deferred.make<void>()
        const decide = inputChooser(() => Effect.andThen(Deferred.succeed(reached, undefined), Effect.never), clock)
        const span = yield* decide(
          (chooser) =>
            Effect.gen(function*() {
              const check = yield* select(chooser).pipe(
                Operation.named("Probe.choose"),
                Deadline.within("100 millis"),
                Effect.forkChild
              )
              yield* Deferred.await(reached)
              // Cancellation wins at the step's deadline, before its own timer wakes.
              advance(100)
              yield* Fiber.interrupt(check)
              yield* acted
              end("decision")
              return yield* Effect.never
            }),
          spans
        )
        const error = failureOf(span)
        assert(Deadline.isTimeout(error))
        assert.deepStrictEqual(error.diagnostics.dispatch, { _tag: "Acknowledged", result: "ok" })
        assert.strictEqual(error.phase, "postcondition")
      })
    ).pipe(Effect.provideService(Deadline.DefaultBudget, Duration.seconds(2)), Effect.scoped))

  it.live("is resolving for a selection check that the handler's `Operation.bound` ends after an earlier send", () =>
    traced((spans) =>
      Effect.gen(function*() {
        const { clock, endAll, waits } = heldClock()
        const reached = yield* Deferred.make<void>()
        const go = yield* Deferred.make<void>()
        // The bound's own wait is the one set before the selection starts, so it can be ended alone
        const ending = yield* Effect.gen(function*() {
          while (waits().length === 0) yield* Effect.sleep("5 millis")
          const bound = waits()
          yield* Deferred.succeed(go, undefined)
          yield* Deferred.await(reached)
          endAll(bound)
        }).pipe(Effect.forkChild)
        const decide = inputChooser(() => Effect.andThen(Deferred.succeed(reached, undefined), Effect.never), clock)
        const span = yield* decide(
          (chooser) =>
            acted.pipe(
              Effect.andThen(Operation.bound(Effect.andThen(Deferred.await(go), select(chooser)))),
              Operation.named("Probe.choose")
            ),
          spans
        )
        yield* Fiber.join(ending)
        const error = failureOf(span)
        assert(Deadline.isTimeout(error))
        assert.strictEqual(error.diagnostics.operationId, named(spans, "Probe.choose").attributes.get(attribute))
        assert.strictEqual(error.phase, "resolving")
      })
    ).pipe(Effect.scoped))

  it.live("takes no phase from a selection the handler interrupted", () =>
    traced((spans) =>
      Effect.gen(function*() {
        const error = yield* timedOutBy(
          "decision",
          /webkitdirectory/,
          (chooser, reached) =>
            acted.pipe(
              Effect.andThen(Effect.raceFirst(select(chooser), Deferred.await(reached))),
              Effect.andThen(Effect.never)
            ),
          spans
        )
        assert.strictEqual(error.phase, "postcondition")
      })
    ).pipe(Effect.scoped))
})
