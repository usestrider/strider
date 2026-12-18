/**
 * HAR recorder title reads and lifecycle tracking without a real browser: verifying full vs minimal detail,
 * trace silence, single reads per document load, best-effort fallback on failures/defects, flush waiting,
 * shutdown after remove, and shared-world engine fallback.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Browser, Har, Target, Trace, Url } from "@usestrider/browser"
import * as Clock from "effect/Clock"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import type * as Scope from "effect/Scope"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import * as Adapter from "../src/internal/adapter.ts"
import * as BrowserImpl from "../src/internal/browser.ts"
import * as BrowserClock from "../src/internal/browserClock.ts"
import * as Engine from "../src/internal/engine.ts"
import * as Events from "../src/internal/events.ts"
import * as Fake from "../src/internal/fake.ts"
import * as Handles from "../src/internal/handles.ts"
import * as HarImpl from "../src/internal/har.ts"
import type * as Model from "../src/internal/model.ts"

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
      readonly request: { readonly url: string }
    }>
  }
}

interface HarnessOptions {
  readonly isolatedWorlds?: boolean
  readonly evaluate?: Adapter.AdapterConnection["evaluate"]
  readonly realm?: Adapter.AdapterConnection["realm"]
}

const withFakeBrowser = Effect.fnUntraced(function*(
  options: HarnessOptions,
  test: (calls: {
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
  const backend = BrowserImpl.layer((sink) =>
    Fake.connect([], { info: new Browser.Info(Fake.info), capabilities })(sink).pipe(
      Effect.map((fake): Adapter.AdapterConnection => ({
        ...fake,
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
  yield* Effect.scoped(test({ realms, evaluates })).pipe(
    Effect.provide(Layer.provideMerge(backend, NodeServices.layer)),
    Effect.provideService(BrowserClock.CurrentClock, BrowserClock.fromClock(clock))
  )
})

const titleResult = (title: string): Adapter.RemoteResult => ({
  _tag: "Value",
  value: { type: "string", value: JSON.stringify({ _tag: "Title", title }) }
})

const readHar = (file: string): RecordedLog => JSON.parse(fs.readFileSync(file, "utf8"))

describe("HarRecorder", () => {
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
