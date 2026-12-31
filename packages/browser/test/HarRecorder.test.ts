/**
 * HAR recorder unit tests without a real browser: publication ordering across stop/export drains, full vs minimal
 * detail, trace silence, single title reads per document load, best-effort fallback on failures/defects, flush and
 * `inFlightAtStop: "wait"` waiting, shutdown after remove, and shared-world engine fallback.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import {
  Browser,
  Deadline,
  Har,
  NetworkConnection,
  NetworkRequest,
  NetworkResponse,
  type Page,
  PageNavigation,
  Target,
  Trace,
  Url
} from "@usestrider/browser"
import * as ByteSize from "effect/ByteSize"
import * as Clock from "effect/Clock"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Headers from "effect/http/Headers"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import type * as Scope from "effect/Scope"
import * as TestClock from "effect/testing/TestClock"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import * as zlib from "node:zlib"
import { vi } from "vitest"
import * as Adapter from "../src/internal/adapter.ts"
import * as BrowserImpl from "../src/internal/browser.ts"
import * as BrowserClock from "../src/internal/browserClock.ts"
import * as Engine from "../src/internal/engine.ts"
import * as Events from "../src/internal/events.ts"
import * as Fake from "../src/internal/fake.ts"
import * as Handles from "../src/internal/handles.ts"
import * as HarImpl from "../src/internal/har.ts"
import type * as Model from "../src/internal/model.ts"
import { harness } from "./utils/WebSocketHostHarness.ts"

const directory = () => fs.mkdtempSync(path.join(os.tmpdir(), "strider-har-recorder-"))

interface RecordedLog {
  readonly log: {
    readonly pages: ReadonlyArray<{
      readonly id: string
      readonly title: string
      readonly startedDateTime: string
      readonly pageTimings: {
        readonly onContentLoad?: number
        readonly onLoad?: number
      }
    }>
    readonly entries: ReadonlyArray<{
      readonly pageref?: string
      readonly _frameref?: string
      readonly _incomplete?: boolean
      readonly request: { readonly url: string }
      readonly response: {
        readonly status: number
        readonly content: { readonly size: number; readonly text?: string }
      }
      readonly _webSocketMessages?: ReadonlyArray<{ readonly data: string }>
    }>
  }
}

interface HarnessOptions {
  readonly isolatedWorlds?: boolean
  readonly evaluate?: Adapter.AdapterConnection["evaluate"]
  readonly realm?: Adapter.AdapterConnection["realm"]
  readonly responseBody?: Adapter.AdapterConnection["responseBody"]
  readonly fulfilledContent?: Adapter.AdapterConnection["fulfilledContent"]
}

const withFakeBrowser = Effect.fnUntraced(function*(
  options: HarnessOptions,
  test: (calls: {
    readonly publish: Adapter.Sink
    readonly realms: Array<{ readonly document: Target.DocumentId; readonly world: Adapter.World }>
    readonly evaluates: Array<
      { readonly realm: Target.RealmId; readonly fn: string; readonly args: ReadonlyArray<Adapter.LocalValue> }
    >
  }) => Effect.Effect<void, unknown, Browser.Browser | NodeServices.NodeServices | Scope.Scope>
) {
  const realms: Array<{ readonly document: Target.DocumentId; readonly world: Adapter.World }> = []
  const evaluates: Array<{
    readonly realm: Target.RealmId
    readonly fn: string
    readonly args: ReadonlyArray<Adapter.LocalValue>
  }> = []
  let realmCounter = 0
  const clock = yield* Clock.clockWith(Effect.succeed)
  const capabilities = new Browser.CapabilitySet({
    entries: Fake.capabilities.map((entry) =>
      entry.name === "isolatedWorlds"
        ? options.isolatedWorlds === false
          ? { ...entry, status: "unsupported" as const, limitations: ["shared world"] }
          : { ...entry, status: "supported" as const, limitations: [] }
        : entry
    )
  })
  const connected = yield* Deferred.make<Adapter.Sink>()
  const backend = BrowserImpl.layer((sink) =>
    Fake.connect([], { info: new Browser.Info(Fake.info), capabilities })(sink).pipe(
      Effect.tap(() => Deferred.succeed(connected, sink)),
      Effect.map((fake): Adapter.AdapterConnection => ({
        ...fake,
        responseBody: options.responseBody ?? fake.responseBody,
        fulfilledContent: options.fulfilledContent ?? fake.fulfilledContent,
        realm: (document, world) => {
          realms.push({ document, world })
          if (options.realm !== undefined) return options.realm(document, world)
          return Effect.succeed(`R_HAR_${++realmCounter}` as Target.RealmId)
        },
        evaluate: (realm, call) => {
          evaluates.push({ realm, fn: call.functionDeclaration, args: call.arguments })
          if (options.evaluate !== undefined) return options.evaluate(realm, call)
          return Effect.succeed({
            _tag: "Value",
            value: { type: "string", value: JSON.stringify({ _tag: "Title", title: "Document Title" }) }
          })
        }
      }))
    )
  )
  yield* Effect.scoped(Effect.flatMap(Deferred.await(connected), (publish) => test({ realms, evaluates, publish })))
    .pipe(
      Effect.provide(Layer.provideMerge(backend, NodeServices.layer)),
      Effect.provideService(BrowserClock.CurrentClock, BrowserClock.fromClock(clock))
    )
})

const titleResult = (title: string): Adapter.RemoteResult => ({
  _tag: "Value",
  value: { type: "string", value: JSON.stringify({ _tag: "Title", title }) }
})

const readHar = (file: string): RecordedLog => JSON.parse(fs.readFileSync(file, "utf8"))

describe("A HAR recording", () => {
  const page = Target.NavigableId.make("page")
  const start = Effect.fnUntraced(function*() {
    const context = yield* Browser.newContext()
    const found = Handles.target(context)
    const target = found.behind.entry as Model.ContextEntry
    const started = yield* HarImpl.start(found.behind.runtime, target, {
      content: "omit",
      responseBodyLimit: yield* NetworkResponse.BodyLimit,
      requestBodies: false,
      readTitles: false,
      matches: () => true,
      webSocketFrames: undefined,
      inFlightAtStop: "markIncomplete"
    }, yield* Effect.scope)
    return { target, ...started }
  })
  // A document load and its request, as the browser reports them before the navigation's caller resumes
  const load = (target: Model.ContextEntry, id = "1") => {
    Events.publish(
      target.events.request,
      new NetworkRequest.NetworkRequest({
        hop: NetworkRequest.HopId.make(`Q${id}`),
        method: "GET",
        url: Url.Url.make("http://example.com/"),
        resourceType: "document",
        headers: Headers.empty,
        headerFields: [],
        cause: Option.none(),
        initiator: { _tag: "Document", navigable: page, navigation: Option.none() },
        wallTime: 0,
        at: 0 as NetworkRequest.NetworkRequest["at"]
      })
    )
    Events.publish(target.events.navigation, {
      navigation: PageNavigation.Id.make(`N${id}`),
      page,
      frame: page,
      url: Url.Url.make("http://example.com/"),
      outcome: { _tag: "Committed", document: Target.DocumentId.make(`D${id}`), response: Option.none() }
    })
  }

  it.effect("keeps what was published before it stopped, though its consumers hadn't taken it yet", () =>
    harness(() =>
      Effect.gen(function*() {
        const { target, recorder, stop } = yield* start()
        load(target)
        yield* stop
        assert.deepStrictEqual(recorder.entries.map((entry) => String(entry.request.hop)), ["Q1"])
        assert.deepStrictEqual(recorder.loads.map((load) => String(load.document)), ["D1"])
        load(target)
        yield* recorder.flush
        assert.strictEqual(recorder.entries.length, 1, "nothing published after it stopped")
        assert.strictEqual(recorder.loads.length, 1, "nothing published after it stopped")
      })
    ))

  it.effect("exports what was published before the export, though its consumers hadn't taken it yet", () =>
    harness(() =>
      Effect.gen(function*() {
        const { target, recorder } = yield* start()
        load(target)
        yield* recorder.flush
        assert.deepStrictEqual(recorder.entries.map((entry) => String(entry.request.hop)), ["Q1"])
        assert.deepStrictEqual(recorder.loads.map((load) => String(load.document)), ["D1"])
      })
    ))
  it.effect("keeps publication order when live consumers overlap an export drain", () =>
    harness(() =>
      Effect.gen(function*() {
        const { target, recorder } = yield* start()
        for (let i = 0; i < 1000; i++) load(target, String(i))
        const later = yield* Effect.forkChild(Effect.sync(() => load(target, "1000")))
        yield* recorder.flush
        yield* Fiber.join(later)
        yield* recorder.flush
        assert.deepStrictEqual(
          recorder.entries.map((entry) => String(entry.request.hop)),
          Array.from({ length: 1001 }, (_, i) => `Q${i}`)
        )
        assert.deepStrictEqual(
          recorder.loads.map((entry) => String(entry.document)),
          Array.from({ length: 1001 }, (_, i) => `D${i}`)
        )
      })
    ))
})

const publishResponse = Effect.fnUntraced(function*(
  publish: Adapter.Sink,
  page: Page.Page,
  bodyBytes: Option.Option<number>
) {
  const hop = NetworkRequest.HopId.make("oversized.0")
  const url = Url.Url.make("https://example.test/oversized")
  yield* publish({
    _tag: "RequestSent",
    request: new NetworkRequest.NetworkRequest({
      hop,
      method: "GET",
      url,
      headers: Headers.empty,
      headerFields: [],
      resourceType: "fetch",
      initiator: { _tag: "Document", navigable: page.id, navigation: Option.none() },
      cause: Option.none(),
      wallTime: 0,
      at: Adapter.now()
    })
  })
  yield* publish({
    _tag: "ResponseReceived",
    response: new NetworkResponse.NetworkResponse({
      hop,
      url,
      status: 200 as NetworkResponse.StatusCode,
      statusText: "OK",
      httpVersion: Option.some("http/1.1"),
      headers: Headers.fromInput({ "content-type": "text/plain" }),
      headerFields: [{ name: "content-type", value: "text/plain" }],
      servedBy: "network",
      serverAddress: Option.none(),
      securityDetails: Option.none(),
      at: Adapter.now()
    })
  })
  yield* publish({
    _tag: "RequestFinished",
    hop,
    transferBytes: Option.none(),
    bodyBytes,
    requestHeadersBytes: Option.none(),
    responseHeadersBytes: Option.none(),
    at: Adapter.now()
  })
})

describe("HarRecorder", () => {
  it.effect.each(["known", "unknown"] as const)(
    "omits an oversized response body with %s size",
    (size) => {
      const body = new TextEncoder().encode("hello")
      const responseBody = vi.fn(() => Effect.succeed(body))
      return withFakeBrowser({ responseBody }, ({ publish }) =>
        Effect.gen(function*() {
          const page = yield* Browser.newPage()
          const har = yield* Har.record(page, { content: "embed" }).pipe(NetworkResponse.withBodyLimit(4))
          yield* publishResponse(publish, page, size === "known" ? Option.some(body.length) : Option.none())
          const dir = yield* Effect.acquireRelease(
            Effect.sync(directory),
            (dir) => Effect.sync(() => fs.rmSync(dir, { recursive: true, force: true }))
          )
          const file = path.join(dir, "oversized.har")
          yield* har.exportHar(file)
          const entries = readHar(file).log.entries
          assert.strictEqual(entries.length, 1)
          const { content, status } = entries[0]!.response
          assert.strictEqual(status, 200)
          assert.deepStrictEqual(
            { reads: responseBody.mock.calls.length, size: content.size, text: content.text },
            { reads: size === "known" ? 0 : 1, size: -1, text: undefined }
          )
        }))
    }
  )

  it.effect("enforces each overlapping recording's limit against the reported size", () => {
    const responseBody = vi.fn(() => Effect.succeed(new TextEncoder().encode("hello")))
    return withFakeBrowser({ responseBody }, ({ publish }) =>
      Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const smaller = yield* Har.record(page, { content: "embed" }).pipe(NetworkResponse.withBodyLimit(3))
        const larger = yield* Har.record(page, { content: "embed" }).pipe(NetworkResponse.withBodyLimit(4))
        // The reported size fits the larger limit exactly, even though the decoded body is bigger.
        yield* publishResponse(publish, page, Option.some(4))
        const dir = yield* Effect.acquireRelease(
          Effect.sync(directory),
          (dir) => Effect.sync(() => fs.rmSync(dir, { recursive: true, force: true }))
        )
        const smallFile = path.join(dir, "smaller.har")
        const largeFile = path.join(dir, "larger.har")
        yield* smaller.exportHar(smallFile)
        yield* larger.exportHar(largeFile)
        const smallEntries = readHar(smallFile).log.entries
        assert.strictEqual(smallEntries.length, 1)
        assert.strictEqual(smallEntries[0]!.response.content.text, undefined)
        assert.strictEqual(readHar(largeFile).log.entries[0]?.response.content.text, "hello")
        assert.strictEqual(responseBody.mock.calls.length, 1)
      }))
  })

  it.effect("reads titles on full detail, and makes zero title reads on minimal detail or traces", () =>
    Effect.gen(function*() {
      const dir = directory()
      yield* withFakeBrowser({}, (calls) =>
        Effect.gen(function*() {
          const page = yield* Browser.newPage()
          const har = yield* Har.record(page, { content: "embed" })
          yield* page.goto("https://example.test/one")
          const fullFile = path.join(dir, "full.har")
          yield* har.exportHar(fullFile)
          const full = readHar(fullFile).log
          assert.strictEqual(full.pages.length, 1)
          assert.strictEqual(full.pages[0]!.title, "Document Title")
          assert.notStrictEqual(full.pages[0]!.id, page.id)
          assert.isNumber(full.pages[0]!.pageTimings.onContentLoad)
          assert.isNumber(full.pages[0]!.pageTimings.onLoad)
          assert.strictEqual(calls.evaluates.length, 1)
          assert.deepStrictEqual(calls.realms.map((entry) => entry.world._tag), ["Isolated"])
        }))

      yield* withFakeBrowser({}, (calls) =>
        Effect.gen(function*() {
          const page = yield* Browser.newPage()
          const har = yield* Har.record(page, { content: "embed", detail: "minimal" })
          yield* page.goto("https://example.test/minimal")
          const minimalFile = path.join(dir, "minimal.har")
          yield* har.exportHar(minimalFile)
          assert.deepStrictEqual(readHar(minimalFile).log.pages, [])
          assert.strictEqual(calls.realms.length, 0)
          assert.strictEqual(calls.evaluates.length, 0)
        }))

      yield* withFakeBrowser({}, (calls) =>
        Effect.gen(function*() {
          const page = yield* Browser.newPage()
          const found = Handles.target(page)
          const { recorder: withoutTitles } = yield* HarImpl.start(
            found.behind.runtime,
            found.behind.entry as Model.PageEntry,
            {
              content: "omit",
              responseBodyLimit: yield* NetworkResponse.BodyLimit,
              requestBodies: false,
              readTitles: false,
              matches: () => true,
              webSocketFrames: undefined,
              inFlightAtStop: "markIncomplete"
            },
            yield* Effect.scope
          )
          yield* page.goto("https://example.test/no-title-read")
          yield* withoutTitles.flush
          assert.strictEqual(withoutTitles.loads.length, 1)
          assert.strictEqual(calls.realms.length, 0)
          assert.strictEqual(calls.evaluates.length, 0)
        }))

      yield* withFakeBrowser({}, (calls) =>
        Effect.gen(function*() {
          const page = yield* Browser.newPage()
          const trace = yield* Trace.record(page, { network: true })
          yield* page.goto("https://example.test/traced")
          yield* trace.exportTrace(path.join(dir, "trace.zip"))
          assert.strictEqual(calls.realms.length, 0)
          assert.strictEqual(calls.evaluates.length, 0)
        }))
    }))

  it.effect("reads a document's title once, ignoring later document.open() loads and iframe lifecycle events", () =>
    Effect.gen(function*() {
      const dir = directory()
      let count = 0
      yield* withFakeBrowser(
        {
          evaluate: () => Effect.succeed(titleResult(`Title ${++count}`))
        },
        (calls) =>
          Effect.gen(function*() {
            const page = yield* Browser.newPage()
            const entry = Handles.target(page).behind.entry as Model.PageEntry
            const har = yield* Har.record(page, { content: "embed" })
            yield* page.goto("https://example.test/first")
            const status = entry.state.getUnsafe().status
            assert(status._tag === "Open")
            const document = status.document.id
            // Simulate document.open() / setContent firing a second DomContentLoaded and Loaded on the same document
            Events.publish(entry.events.lifecycle, {
              _tag: "DomContentLoaded",
              page: entry.id,
              frame: entry.id,
              document,
              url: Url.Url.make("https://example.test/rewritten")
            })
            Events.publish(entry.events.lifecycle, {
              _tag: "Loaded",
              page: entry.id,
              frame: entry.id,
              document,
              url: Url.Url.make("https://example.test/rewritten")
            })
            // Simulate an iframe's DomContentLoaded and Loaded events
            const iframe = "N_IFRAME" as Target.NavigableId
            Events.publish(entry.events.lifecycle, {
              _tag: "DomContentLoaded",
              page: entry.id,
              frame: iframe,
              document: "D_IFRAME" as Target.DocumentId,
              url: Url.Url.make("https://example.test/child")
            })
            Events.publish(entry.events.lifecycle, {
              _tag: "Loaded",
              page: entry.id,
              frame: iframe,
              document: "D_IFRAME" as Target.DocumentId,
              url: Url.Url.make("https://example.test/child")
            })
            const file = path.join(dir, "once.har")
            yield* har.exportHar(file)
            const log = readHar(file).log
            assert.strictEqual(calls.evaluates.length, 1)
            assert.strictEqual(log.pages.length, 1)
            assert.strictEqual(log.pages[0]!.id, document)
            assert.strictEqual(log.pages[0]!.title, "Title 1")
          })
      )
    }))

  it.effect("falls back to the redacted document URL on title read error or defect, and preserves empty titles", () =>
    Effect.gen(function*() {
      const dir = directory()
      let step = 0
      yield* withFakeBrowser(
        {
          evaluate: () => {
            step++
            if (step === 1) {
              return Effect.fail(
                new Adapter.AdapterError({
                  reason: {
                    _tag: "Gone",
                    target: { _tag: "Document", id: "D1" as Target.DocumentId },
                    reason: new Target.DocumentReplaced({})
                  }
                })
              )
            }
            if (step === 2) return Effect.die(new Error("unexpected title defect"))
            return Effect.succeed(titleResult(""))
          }
        },
        () =>
          Effect.gen(function*() {
            const page = yield* Browser.newPage()
            const har = yield* Har.record(page, { content: "embed" })
            yield* page.goto("https://user:secret@example.test/errored")
            yield* page.goto("https://user:secret@example.test/defected")
            yield* page.goto("https://example.test/empty")
            const redactedFile = path.join(dir, "redacted.har")
            const fullFile = path.join(dir, "credentials.har")
            yield* har.exportHar(redactedFile)
            yield* har.exportHar(fullFile, { include: ["credentials"] })
            assert.deepStrictEqual(
              readHar(redactedFile).log.pages.map((p) => p.title),
              [
                "https://REDACTED@example.test/errored",
                "https://REDACTED@example.test/defected",
                ""
              ]
            )
            assert.deepStrictEqual(
              readHar(fullFile).log.pages.map((p) => p.title),
              [
                "https://user:secret@example.test/errored",
                "https://user:secret@example.test/defected",
                ""
              ]
            )
          })
      )
    }))

  it.effect("waits in flush/exportHar for an in-flight title read before exporting", () =>
    Effect.gen(function*() {
      const dir = directory()
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      yield* withFakeBrowser(
        {
          evaluate: Effect.fnUntraced(function*() {
            yield* Deferred.succeed(started, undefined)
            yield* Deferred.await(release)
            return titleResult("Resolved Later")
          })
        },
        () =>
          Effect.gen(function*() {
            const page = yield* Browser.newPage()
            const har = yield* Har.record(page, { content: "embed" })
            yield* page.goto("https://example.test/slow")
            const file = path.join(dir, "waited.har")
            const exporting = yield* har.exportHar(file).pipe(Effect.forkChild)
            yield* Deferred.await(started)
            yield* Effect.yieldNow
            assert.isUndefined(exporting.pollUnsafe(), "exportHar waits for the title read")
            yield* Deferred.succeed(release, undefined)
            yield* Fiber.join(exporting)
            assert.strictEqual(readHar(file).log.pages[0]!.title, "Resolved Later")
          })
      )
    }))

  it.effect("exports a consistent title when a document loads during export", () =>
    Effect.gen(function*() {
      const file = path.join(directory(), "during-export.har")
      const resolving = yield* Deferred.make<void>()
      const resumeExport = yield* Deferred.make<void>()
      const reading = yield* Deferred.make<void>()
      const resumeRead = yield* Deferred.make<void>()
      yield* withFakeBrowser(
        {
          evaluate: Effect.fnUntraced(function*() {
            yield* Deferred.succeed(reading, undefined)
            yield* Deferred.await(resumeRead)
            return titleResult("During export")
          })
        },
        () =>
          Effect.gen(function*() {
            const page = yield* Browser.newPage()
            const har = yield* Har.record(page, { content: "omit" })
            const fs = Option.getOrThrow(Handles.target(page).behind.runtime.fileSystem)
            // A slow path lookup lets a document load while the export is in progress.
            const lookup = vi.spyOn(fs, "realPath").mockImplementationOnce((dir) =>
              Effect.gen(function*() {
                yield* Deferred.succeed(resolving, undefined)
                yield* Deferred.await(resumeExport)
                return dir
              })
            )
            yield* Effect.addFinalizer(() => Effect.sync(() => lookup.mockRestore()))
            const exporting = yield* har.exportHar(file).pipe(Effect.forkChild)
            yield* Deferred.await(resolving)
            yield* page.goto("https://example.test/during-export")
            yield* Deferred.await(reading)
            yield* Deferred.succeed(resumeExport, undefined)
            yield* Effect.yieldNow
            yield* Deferred.succeed(resumeRead, undefined)
            yield* Fiber.join(exporting)
            const first = readHar(file).log.pages
            yield* har.exportHar(file)
            assert.deepStrictEqual(readHar(file).log.pages.map((entry) => entry.title), ["During export"])
            // The earlier export may omit the overlapping load. If included, it has the same successful read.
            for (const entry of first) assert.strictEqual(entry.title, "During export")
          })
      )
    }))

  it.effect("keeps a response received after the export cutoff for the next HAR", () =>
    Effect.gen(function*() {
      const awaitingResponse = yield* Deferred.make<void>()
      const deliverResponse = yield* Deferred.make<void>()
      const finished = yield* Deferred.make<void>()
      const backend = BrowserImpl.layer((sink) =>
        Fake.connect([{ _tag: "Response", name: "late" }], {
          info: new Browser.Info(Fake.info),
          capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
        })((fact) => {
          if (fact._tag === "ResponseReceived") {
            return Deferred.succeed(awaitingResponse, undefined).pipe(
              Effect.andThen(Deferred.await(deliverResponse)),
              Effect.andThen(sink(fact))
            )
          }
          return fact._tag === "RequestFinished"
            ? sink(fact).pipe(Effect.andThen(Deferred.succeed(finished, undefined)), Effect.asVoid)
            : sink(fact)
        })
      )
      yield* Effect.scoped(Effect.gen(function*() {
        const context = yield* Browser.newContext()
        const har = yield* Har.record(context, { content: "omit" })
        yield* context.newPage
        yield* Deferred.await(awaitingResponse)
        const file = path.join(directory(), "response.har")
        const fs = Option.getOrThrow(Handles.target(context).behind.runtime.fileSystem)
        // Deliver the response once flush has returned, before the writer serializes its snapshot.
        const lookup = vi.spyOn(fs, "realPath").mockImplementationOnce((dir) =>
          Deferred.succeed(deliverResponse, undefined).pipe(
            Effect.andThen(Deferred.await(finished)),
            Effect.as(dir)
          )
        )
        yield* Effect.addFinalizer(() => Effect.sync(() => lookup.mockRestore()))
        yield* har.exportHar(file)
        const first = readHar(file).log.entries.map((entry) => entry.response.status)
        yield* har.exportHar(file)
        assert.deepStrictEqual(readHar(file).log.entries.map((entry) => entry.response.status), [200])
        assert.deepStrictEqual(first, [-1])
      })).pipe(Effect.provide(Layer.provideMerge(backend, NodeServices.layer)))
    }))

  it.effect("keeps frames on a finished handshake at the cutoff while export waits for a title", () =>
    Effect.gen(function*() {
      const reading = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      yield* withFakeBrowser({
        evaluate: () =>
          Deferred.succeed(reading, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as(titleResult("Socket page"))
          )
      }, ({ publish }) =>
        Effect.gen(function*() {
          const page = yield* Browser.newPage()
          const har = yield* Har.record(page, { content: "omit", webSocketFrames: true, inFlightAtStop: "wait" })
          yield* page.goto("https://example.test/chat")
          yield* Deferred.await(reading)
          const hop = NetworkRequest.HopId.make("socket.0")
          const connection = NetworkConnection.Id.make("socket")
          const url = Url.Url.make("wss://example.test/socket")
          yield* publish({
            _tag: "ConnectionOpened",
            connection,
            kind: "webSocket",
            navigable: Option.some(page.id),
            url,
            handshake: hop
          })
          yield* publish({
            _tag: "RequestSent",
            request: new NetworkRequest.NetworkRequest({
              hop,
              method: "GET",
              url,
              headers: Headers.empty,
              headerFields: [],
              resourceType: "webSocket",
              initiator: { _tag: "Document", navigable: page.id, navigation: Option.none() },
              cause: Option.none(),
              wallTime: 0,
              at: Adapter.now()
            })
          })
          yield* publish({
            _tag: "ResponseReceived",
            response: new NetworkResponse.NetworkResponse({
              hop,
              url,
              status: 101 as NetworkResponse.StatusCode,
              statusText: "Switching Protocols",
              httpVersion: Option.some("http/1.1"),
              headers: Headers.empty,
              headerFields: [],
              servedBy: "network",
              serverAddress: Option.none(),
              securityDetails: Option.none(),
              at: Adapter.now()
            })
          })
          yield* publish({
            _tag: "RequestFinished",
            hop,
            transferBytes: Option.none(),
            bodyBytes: Option.none(),
            requestHeadersBytes: Option.none(),
            responseHeadersBytes: Option.none(),
            at: Adapter.now()
          })
          const message = (text: string) =>
            publish({
              _tag: "ConnectionFrame",
              connection,
              frame: new NetworkConnection.Frame({
                direction: "received",
                payload: { _tag: "Text", text },
                at: Adapter.now()
              })
            })
          yield* message("before")
          const file = path.join(directory(), "frames.har")
          const exporting = yield* har.exportHar(file).pipe(Effect.forkChild)
          yield* Effect.yieldNow
          assert.isUndefined(exporting.pollUnsafe())
          yield* message("after")
          yield* Deferred.succeed(release, undefined)
          yield* Fiber.join(exporting)
          const messages = () => readHar(file).log.entries[0]!._webSocketMessages?.map((frame) => frame.data)
          const first = messages()
          yield* har.exportHar(file)
          assert.deepStrictEqual(messages(), ["before", "after"])
          assert.deepStrictEqual(first, ["before"])
        }))
    }))

  it.effect(
    "captures an in-flight response that finishes during settle while keeping cutoff frames and frozen post-wait state",
    () =>
      Effect.gen(function*() {
        yield* withFakeBrowser({}, ({ publish }) =>
          Effect.gen(function*() {
            const page = yield* Browser.newPage()
            const har = yield* Har.record(page, { content: "omit", webSocketFrames: true, inFlightAtStop: "wait" })
            const socketHop = NetworkRequest.HopId.make("socket.0")
            const connection = NetworkConnection.Id.make("socket")
            const socketUrl = Url.Url.make("wss://example.test/socket")
            const settledHop = NetworkRequest.HopId.make("settled.0")
            const settledUrl = Url.Url.make("https://example.test/settled")
            const lateHop = NetworkRequest.HopId.make("late.0")
            const lateUrl = Url.Url.make("https://example.test/late")
            const sendRequest = (
              hop: NetworkRequest.HopId,
              url: Url.Url,
              resourceType: NetworkRequest.ResourceType
            ) =>
              publish({
                _tag: "RequestSent",
                request: new NetworkRequest.NetworkRequest({
                  hop,
                  method: "GET",
                  url,
                  headers: Headers.empty,
                  headerFields: [],
                  resourceType,
                  initiator: { _tag: "Document", navigable: page.id, navigation: Option.none() },
                  cause: Option.none(),
                  wallTime: 0,
                  at: Adapter.now()
                })
              })
            const finishRequest = (
              hop: NetworkRequest.HopId,
              url: Url.Url,
              status: number,
              statusText: string
            ) =>
              Effect.andThen(
                publish({
                  _tag: "ResponseReceived",
                  response: new NetworkResponse.NetworkResponse({
                    hop,
                    url,
                    status: status as NetworkResponse.StatusCode,
                    statusText,
                    httpVersion: Option.some("http/1.1"),
                    headers: Headers.empty,
                    headerFields: [],
                    servedBy: "network",
                    serverAddress: Option.none(),
                    securityDetails: Option.none(),
                    at: Adapter.now()
                  })
                }),
                publish({
                  _tag: "RequestFinished",
                  hop,
                  transferBytes: Option.none(),
                  bodyBytes: Option.none(),
                  requestHeadersBytes: Option.none(),
                  responseHeadersBytes: Option.none(),
                  at: Adapter.now()
                })
              )
            const message = (text: string) =>
              publish({
                _tag: "ConnectionFrame",
                connection,
                frame: new NetworkConnection.Frame({
                  direction: "received",
                  payload: { _tag: "Text", text },
                  at: Adapter.now()
                })
              })
            yield* publish({
              _tag: "ConnectionOpened",
              connection,
              kind: "webSocket",
              navigable: Option.some(page.id),
              url: socketUrl,
              handshake: socketHop
            })
            yield* sendRequest(socketHop, socketUrl, "webSocket")
            yield* finishRequest(socketHop, socketUrl, 101, "Switching Protocols")
            yield* message("before")
            yield* sendRequest(settledHop, settledUrl, "fetch")
            yield* sendRequest(lateHop, lateUrl, "fetch")
            const file = path.join(directory(), "settle.har")
            const fs = Option.getOrThrow(Handles.target(page).behind.runtime.fileSystem)
            // Deliver lateHop after settle returns, before logOf serializes the snapshot.
            const lookup = vi.spyOn(fs, "realPath").mockImplementationOnce((dir) =>
              finishRequest(lateHop, lateUrl, 200, "OK").pipe(Effect.as(dir))
            )
            yield* Effect.addFinalizer(() => Effect.sync(() => lookup.mockRestore()))
            const exporting = yield* har.exportHar(file).pipe(Deadline.within("100 millis"), Effect.forkChild)
            yield* Effect.yieldNow
            assert.isUndefined(exporting.pollUnsafe(), "exportHar waits for in-flight requests in settle")
            yield* message("after")
            yield* finishRequest(settledHop, settledUrl, 200, "OK")
            yield* TestClock.adjust("10 millis")
            assert.isUndefined(exporting.pollUnsafe(), "exportHar still waits for lateHop until the deadline")
            yield* TestClock.adjust("90 millis")
            yield* Fiber.join(exporting)
            const firstEntries = readHar(file).log.entries
            const firstByUrl = new Map(firstEntries.map((entry) => [entry.request.url, entry]))
            assert.deepStrictEqual(
              firstByUrl.get(socketUrl)?._webSocketMessages?.map((frame) => frame.data),
              ["before"]
            )
            assert.strictEqual(firstByUrl.get(settledUrl)?.response.status, 200)
            assert.isUndefined(firstByUrl.get(settledUrl)?._incomplete)
            assert.strictEqual(firstByUrl.get(lateUrl)?.response.status, -1)
            assert.strictEqual(firstByUrl.get(lateUrl)?._incomplete, true)
            yield* har.exportHar(file)
            const secondEntries = readHar(file).log.entries
            const secondByUrl = new Map(secondEntries.map((entry) => [entry.request.url, entry]))
            assert.deepStrictEqual(
              secondByUrl.get(socketUrl)?._webSocketMessages?.map((frame) => frame.data),
              ["before", "after"]
            )
            assert.strictEqual(secondByUrl.get(settledUrl)?.response.status, 200)
            assert.strictEqual(secondByUrl.get(lateUrl)?.response.status, 200)
            assert.isUndefined(secondByUrl.get(lateUrl)?._incomplete)
          }))
      })
  )

  it.effect("omits a second document that loads while exportHar awaits the first document's title read", () =>
    Effect.gen(function*() {
      const dir = directory()
      const firstReading = yield* Deferred.make<void>()
      const releaseFirst = yield* Deferred.make<void>()
      const secondReading = yield* Deferred.make<void>()
      const releaseSecond = yield* Deferred.make<void>()
      let calls = 0
      yield* withFakeBrowser(
        {
          evaluate: Effect.fnUntraced(function*() {
            const index = ++calls
            if (index === 1) {
              yield* Deferred.succeed(firstReading, undefined)
              yield* Deferred.await(releaseFirst)
              return titleResult("First Title")
            }
            yield* Deferred.succeed(secondReading, undefined)
            yield* Deferred.await(releaseSecond)
            return titleResult("Second Title")
          })
        },
        () =>
          Effect.gen(function*() {
            const page = yield* Browser.newPage()
            const har = yield* Har.record(page, { content: "omit" })
            yield* page.goto("https://example.test/first")
            yield* Deferred.await(firstReading)
            const firstFile = path.join(dir, "first.har")
            const exporting = yield* har.exportHar(firstFile).pipe(Effect.forkChild)
            yield* Effect.yieldNow
            assert.isUndefined(exporting.pollUnsafe(), "exportHar awaits the first title read")
            // A second document loads while exportHar is still waiting on the first document's title read.
            yield* page.goto("https://example.test/second")
            yield* Deferred.await(secondReading)
            yield* Deferred.succeed(releaseFirst, undefined)
            yield* Fiber.join(exporting)
            const firstLog = readHar(firstFile).log
            assert.deepStrictEqual(firstLog.pages.map((entry) => entry.title), ["First Title"])
            // Once the second title read resolves, a subsequent export includes both with their titles.
            yield* Deferred.succeed(releaseSecond, undefined)
            const secondFile = path.join(dir, "second.har")
            yield* har.exportHar(secondFile)
            assert.deepStrictEqual(
              readHar(secondFile).log.pages.map((entry) => entry.title),
              ["First Title", "Second Title"]
            )
          })
      )
    }))

  it.effect("keeps cutoff state when a committed document reaches Loaded while exportHar awaits an earlier read", () =>
    Effect.gen(function*() {
      const dir = directory()
      const firstReading = yield* Deferred.make<void>()
      const releaseFirst = yield* Deferred.make<void>()
      const secondReading = yield* Deferred.make<void>()
      const releaseSecond = yield* Deferred.make<void>()
      let calls = 0
      yield* withFakeBrowser(
        {
          evaluate: Effect.fnUntraced(function*() {
            const index = ++calls
            if (index === 1) {
              yield* Deferred.succeed(firstReading, undefined)
              yield* Deferred.await(releaseFirst)
              return titleResult("First Title")
            }
            yield* Deferred.succeed(secondReading, undefined)
            yield* Deferred.await(releaseSecond)
            return titleResult("Second Title")
          })
        },
        () =>
          Effect.gen(function*() {
            const page = yield* Browser.newPage()
            const entry = Handles.target(page).behind.entry as Model.PageEntry
            const har = yield* Har.record(page, { content: "omit" })
            yield* page.goto("https://example.test/first")
            yield* Deferred.await(firstReading)
            // A second document commits before the export starts, without reaching Loaded yet.
            const secondDoc = Target.DocumentId.make("D_COMMITTED_BEFORE_EXPORT")
            Events.publish(entry.events.navigation, {
              navigation: PageNavigation.Id.make("N_COMMITTED_BEFORE_EXPORT"),
              page: entry.id,
              frame: entry.id,
              url: Url.Url.make("https://example.test/second"),
              outcome: { _tag: "Committed", document: secondDoc, response: Option.none() }
            })
            const firstFile = path.join(dir, "cutoff.har")
            const exporting = yield* har.exportHar(firstFile).pipe(Effect.forkChild)
            yield* Effect.yieldNow
            assert.isUndefined(exporting.pollUnsafe(), "exportHar awaits the first title read")
            // While exportHar awaits the first read, the committed document reaches DomContentLoaded and Loaded.
            Events.publish(entry.events.lifecycle, {
              _tag: "DomContentLoaded",
              page: entry.id,
              frame: entry.id,
              document: secondDoc,
              url: Url.Url.make("https://example.test/second#loaded")
            })
            Events.publish(entry.events.lifecycle, {
              _tag: "Loaded",
              page: entry.id,
              frame: entry.id,
              document: secondDoc,
              url: Url.Url.make("https://example.test/second#loaded")
            })
            yield* Deferred.await(secondReading)
            yield* Deferred.succeed(releaseFirst, undefined)
            yield* Fiber.join(exporting)
            const firstPages = readHar(firstFile).log.pages
            assert.strictEqual(firstPages.length, 2)
            assert.strictEqual(firstPages[0]!.title, "First Title")
            assert.isNumber(firstPages[0]!.pageTimings.onLoad)
            assert.strictEqual(firstPages[1]!.id, secondDoc)
            assert.strictEqual(firstPages[1]!.title, "https://example.test/second")
            assert.isUndefined(firstPages[1]!.pageTimings.onContentLoad)
            assert.isUndefined(firstPages[1]!.pageTimings.onLoad)
            // After the second read finishes, the next export gets the resolved title and lifecycle timings.
            yield* Deferred.succeed(releaseSecond, undefined)
            const secondFile = path.join(dir, "after-second-load.har")
            yield* har.exportHar(secondFile)
            const secondPages = readHar(secondFile).log.pages
            assert.strictEqual(secondPages.length, 2)
            assert.strictEqual(secondPages[1]!.id, secondDoc)
            assert.strictEqual(secondPages[1]!.title, "Second Title")
            assert.isNumber(secondPages[1]!.pageTimings.onContentLoad)
            assert.isNumber(secondPages[1]!.pageTimings.onLoad)
          })
      )
    }))

  it.effect("does not hang when exportHar runs after remove interrupts an in-flight title read", () =>
    Effect.gen(function*() {
      const dir = directory()
      const started = yield* Deferred.make<void>()
      yield* withFakeBrowser(
        {
          evaluate: Effect.fnUntraced(function*() {
            yield* Deferred.succeed(started, undefined)
            return yield* Effect.never
          })
        },
        () =>
          Effect.gen(function*() {
            const page = yield* Browser.newPage()
            const har = yield* Har.record(page, { content: "embed" })
            yield* page.goto("https://example.test/removed")
            yield* Deferred.await(started)
            yield* har.remove
            const file = path.join(dir, "after-remove.har")
            yield* har.exportHar(file)
            const log = readHar(file).log
            assert.strictEqual(log.pages.length, 1)
            assert.strictEqual(log.pages[0]!.title, "https://example.test/removed")
          })
      )
    }))

  it.effect("waits in remove for an in-flight title read when inFlightAtStop is wait", () =>
    Effect.gen(function*() {
      const dir = directory()
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      yield* withFakeBrowser(
        {
          evaluate: Effect.fnUntraced(function*() {
            yield* Deferred.succeed(started, undefined)
            yield* Deferred.await(release)
            return titleResult("Resolved Before Stop")
          })
        },
        () =>
          Effect.gen(function*() {
            const page = yield* Browser.newPage()
            const har = yield* Har.record(page, { content: "embed", inFlightAtStop: "wait" })
            yield* page.goto("https://example.test/wait-on-stop")
            yield* Deferred.await(started)
            const removing = yield* har.remove.pipe(Effect.forkChild)
            yield* Effect.yieldNow
            assert.isUndefined(removing.pollUnsafe(), "remove waits for the in-flight title read")
            yield* Deferred.succeed(release, undefined)
            yield* Fiber.join(removing)
            const file = path.join(dir, "wait-on-stop.har")
            yield* har.exportHar(file)
            const log = readHar(file).log
            assert.strictEqual(log.pages.length, 1)
            assert.strictEqual(log.pages[0]!.title, "Resolved Before Stop")
          })
      )
    }))

  it.effect("uses the engine path and retries once on Engine.missing when the backend shares the page world", () =>
    Effect.gen(function*() {
      const dir = directory()
      let titleAttempts = 0
      yield* withFakeBrowser(
        {
          isolatedWorlds: false,
          evaluate: (_realm, call) => {
            if (call.functionDeclaration === Engine.install) {
              return Effect.succeed({ _tag: "Value", value: { type: "undefined" } })
            }
            if (call.functionDeclaration === Engine.run) {
              titleAttempts++
              if (titleAttempts === 1) {
                return Effect.succeed({ _tag: "Value", value: { type: "string", value: Engine.missing } })
              }
              return Effect.succeed(titleResult("Shared World Title"))
            }
            return Effect.die(new Error("unexpected direct evaluation on shared-world backend"))
          }
        },
        (calls) =>
          Effect.gen(function*() {
            const page = yield* Browser.newPage()
            const har = yield* Har.record(page, { content: "embed" })
            yield* page.goto("https://example.test/webkit")
            const file = path.join(dir, "webkit.har")
            yield* har.exportHar(file)
            assert.strictEqual(readHar(file).log.pages[0]!.title, "Shared World Title")
            assert.strictEqual(titleAttempts, 2)
            assert.isTrue(calls.realms.every((entry) => entry.world._tag === "Main"))
            assert.strictEqual(calls.evaluates.filter((entry) => entry.fn === Engine.install).length, 2)
          })
      )
    }))
})

describe("HarRecorder, of a response a route fulfilled", () => {
  const text = "compressed text ".repeat(8)
  const gzipped = zlib.gzipSync(text)

  interface Answer {
    readonly status?: number
    readonly headers?: Readonly<Record<string, string>>
    readonly body?: Uint8Array
    readonly resourceType?: NetworkRequest.ResourceType
    readonly failed?: boolean
    readonly fulfilled?: boolean
    readonly limit?: number
    /** What the browser gives where it's asked for the body. */
    readonly browserBody?: string
    /** Set where the adapter doesn't have the fulfilled content. */
    readonly fulfilledContent?: Adapter.AdapterConnection["fulfilledContent"]
  }

  // The recorder's own read of a hop whose model entry a route fulfilled: the body it kept, and the browser's reads
  const record = (answer: Answer) => {
    const responseBody = vi.fn(() => Effect.succeed(new TextEncoder().encode(answer.browserBody ?? "the browser's")))
    let kept: string | undefined
    const { fulfilledContent } = answer
    return withFakeBrowser(
      { responseBody, ...(fulfilledContent === undefined ? {} : { fulfilledContent }) },
      ({ publish }) =>
        Effect.gen(function*() {
          const page = yield* Browser.newPage()
          const { behind } = Handles.target(page)
          const { recorder } = yield* HarImpl.start(behind.runtime, behind.entry as Model.PageEntry, {
            content: "embed",
            responseBodyLimit: ByteSize.bytes(answer.limit ?? 1024),
            requestBodies: false,
            readTitles: false,
            skipResponses: ["script"],
            matches: () => true,
            webSocketFrames: undefined,
            inFlightAtStop: "wait"
          }, yield* Effect.scope)
          const hop = NetworkRequest.HopId.make("fulfilled.0")
          const url = Url.Url.make("https://example.test/data")
          const status = answer.status ?? 200
          const headers = answer.headers ?? {}
          const request = new NetworkRequest.NetworkRequest({
            hop,
            method: "GET",
            url,
            headers: Headers.empty,
            headerFields: [],
            resourceType: answer.resourceType ?? "fetch",
            initiator: { _tag: "Document", navigable: page.id, navigation: Option.none() },
            cause: Option.none(),
            wallTime: 0,
            at: Adapter.now()
          })
          yield* publish({ _tag: "RequestSent", request })
          if (answer.fulfilled !== false) {
            Option.getOrThrow(behind.runtime.model.observedHop(request)).fulfilled = Option.some({
              _tag: "Fulfill",
              status,
              headers,
              body: answer.body ?? new TextEncoder().encode(text)
            })
          }
          yield* publish({
            _tag: "ResponseReceived",
            response: new NetworkResponse.NetworkResponse({
              hop,
              url,
              status: status as NetworkResponse.StatusCode,
              statusText: "OK",
              httpVersion: Option.some("http/1.1"),
              headers: Headers.fromInput(headers),
              headerFields: [],
              servedBy: "route",
              serverAddress: Option.none(),
              securityDetails: Option.none(),
              at: Adapter.now()
            })
          })
          yield* publish(
            answer.failed === true
              ? {
                _tag: "RequestFailed",
                hop,
                error: "net::ERR_ABORTED",
                canceled: true,
                requestHeadersBytes: Option.none(),
                responseHeadersBytes: Option.none(),
                at: Adapter.now()
              }
              : {
                _tag: "RequestFinished",
                hop,
                transferBytes: Option.none(),
                bodyBytes: Option.none(),
                requestHeadersBytes: Option.none(),
                responseHeadersBytes: Option.none(),
                at: Adapter.now()
              }
          )
          const { entries } = yield* recorder.settle
          assert.strictEqual(entries.length, 1)
          kept = Option.getOrUndefined(Option.map(entries[0]!.body, (bytes) => new TextDecoder().decode(bytes)))
        })
    ).pipe(Effect.map(() => ({ text: kept, reads: responseBody.mock.calls.length })))
  }

  it.effect.each([false, true])(
    "records the route's body without reading the browser's, failed: %s",
    (failed) => Effect.map(record({ failed }), (got) => assert.deepStrictEqual(got, { text, reads: 0 }))
  )

  it.effect("reads the browser's body where the adapter doesn't have the content", () =>
    Effect.map(
      record({ headers: { "content-encoding": "gzip" }, body: gzipped, fulfilledContent: () => Option.none() }),
      (got) => assert.deepStrictEqual(got, { text: "the browser's", reads: 1 })
    ))

  it.effect("records a gzip body decoded", () =>
    Effect.map(
      record({ headers: { "content-encoding": "gzip" }, body: gzipped }),
      (got) => assert.deepStrictEqual(got, { text, reads: 0 })
    ))

  it.effect("leaves out a body over the limit once decoded", () =>
    Effect.map(
      record({ headers: { "content-encoding": "gzip" }, body: gzipped, limit: text.length - 1 }),
      (got) => assert.deepStrictEqual(got, { text: undefined, reads: 0 })
    ))

  it.effect("leaves out a body whose encoded length is over the limit, without reading the browser's", () =>
    Effect.map(
      record({
        headers: { "content-encoding": "gzip" },
        body: gzipped,
        limit: gzipped.length - 1,
        fulfilledContent: () => Option.none()
      }),
      (got) => assert.deepStrictEqual(got, { text: undefined, reads: 0 })
    ))

  it.effect("records a body within the limit as encoded, though over it decoded", () =>
    Effect.map(
      record({
        headers: { "content-encoding": "gzip" },
        body: gzipped,
        limit: gzipped.length,
        fulfilledContent: () => Option.none(),
        browserBody: text
      }),
      (got) => assert.deepStrictEqual(got, { text, reads: 1 })
    ))

  it.effect("records nothing for a status without a body", () =>
    Effect.map(record({ status: 204 }), (got) => assert.deepStrictEqual(got, { text: undefined, reads: 0 })))

  it.effect("records nothing for a skipped resource type", () =>
    Effect.map(record({ resourceType: "script" }), (got) => assert.deepStrictEqual(got, { text: undefined, reads: 0 })))

  it.effect("records nothing for a failed hop no route fulfilled", () =>
    Effect.map(
      record({ failed: true, fulfilled: false }),
      (got) => assert.deepStrictEqual(got, { text: undefined, reads: 0 })
    ))
})
