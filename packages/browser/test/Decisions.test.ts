/** Decision constructors produce Effects whose results are ordinary, branded decisions. */
import { assert, describe, it } from "@effect/vitest"
import {
  AutoResolution,
  Browser,
  Diagnostics,
  Dialog,
  FileChooser,
  FileInput,
  FilePath,
  NetworkRequest,
  type Page,
  Route
} from "@usestrider/browser"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Headers from "effect/http/Headers"
import * as HttpBody from "effect/http/HttpBody"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Logger from "effect/Logger"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import { TestClock } from "effect/testing"
import * as Adapter from "../src/internal/adapter.ts"
import * as BrowserImpl from "../src/internal/browser.ts"
import * as Fake from "../src/internal/fake.ts"
import * as Handles from "../src/internal/handles.ts"
import * as RouteDecision from "../src/internal/routeDecision.ts"

/** Observes the decisions sent by the real route fold to a deterministic adapter. */
const routed = (
  refuse: (decision: Adapter.Decision) => string | undefined = () => undefined,
  headers: Headers.Input = { "x-one": "1", "x-two": "2" }
) => {
  let send!: Adapter.Sink
  const calls: Array<Adapter.Decision> = []
  const done = Deferred.makeUnsafe<void>()
  const connection = BrowserImpl.layer((sink) => {
    send = sink
    return Fake.connect([], {
      info: new Browser.Info(Fake.info),
      capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
    })(sink).pipe(Effect.map((adapter) => ({
      ...adapter,
      resolve: (_obligation: Adapter.ObligationId, decision: Adapter.Decision) => {
        calls.push(decision)
        const hint = refuse(decision)
        return hint !== undefined
          ? Effect.fail(
            new Adapter.AdapterError({
              reason: { _tag: "Unsupported", capability: "interception.continueUrl", hint }
            })
          )
          : Deferred.succeed(done, undefined).pipe(Effect.asVoid)
      }
    })))
  })
  const pause = Effect.fnUntraced(function*(page: Page.Page, url = "https://example.com/original") {
    yield* send({
      _tag: "ObligationOpened",
      obligation: "request-contract" as Adapter.ObligationId,
      subject: {
        _tag: "PausedRequest",
        phase: "request",
        response: Option.none(),
        challenge: Option.none(),
        request: new NetworkRequest.NetworkRequest({
          hop: "Q1.0" as NetworkRequest.HopId,
          method: "GET",
          url: url as NetworkRequest.NetworkRequest["url"],
          headerFields: [],
          headers: Headers.fromInput(headers),
          resourceType: "fetch",
          cause: Option.none(),
          initiator: { _tag: "Document", navigable: Handles.page(page).entry.id, navigation: Option.none() },
          wallTime: 0,
          at: Adapter.now()
        })
      }
    })
    yield* Deferred.await(done)
    return calls
  })
  return { connection, pause }
}

describe("route diagnostics", () => {
  const requestUrl = "https://example.test/original?token=request-query-marker"
  const changedUrl = "http://example.test/replacement?token=changed-query-marker"
  const invalidUrl = "https://example.test:invalid-port-marker/replacement"

  for (const preset of ["strict", "local"] as const) {
    for (
      const { name, pattern, decide, diagnostic, markers } of [
        {
          name: "failed handler",
          pattern: /request-query-marker|pattern-only-marker/,
          decide: () => Effect.fail("synthetic handler failure"),
          diagnostic: "it failed",
          markers: ["request-query-marker", "pattern-only-marker"]
        },
        {
          name: "changed scheme",
          pattern: "https://example.test/**",
          decide: () => Route.continueWith(HttpClientRequest.setUrl(changedUrl)),
          diagnostic: "has another scheme",
          markers: ["request-query-marker", "changed-query-marker"]
        },
        {
          name: "unparseable rewrite",
          pattern: "https://example.test/**",
          decide: () => Route.continueWith(HttpClientRequest.setUrl(invalidUrl)),
          diagnostic: "its URL doesn't parse",
          markers: ["request-query-marker"]
        }
      ]
    ) {
      it.effect(`formats the ${name} warning under ${preset}`, () => {
        const fixture = routed()
        const reports: Array<string> = []
        return Effect.scoped(Effect.gen(function*() {
          const page = yield* Browser.newPage()
          // The model fiber handles the paused request outside the registration's preset.
          yield* page.route(pattern, decide).pipe(Diagnostics.withPreset(preset))
          assert.deepStrictEqual(yield* fixture.pause(page, requestUrl), [
            { _tag: "Continue", overrides: Option.none() }
          ])
          const report = reports.join("\n")
          assert.include(report, diagnostic)
          if (preset === "local") {
            for (const marker of markers) assert.include(report, marker)
          } else {
            assert.deepStrictEqual(
              [...markers, "invalid-port-marker"].filter((marker) => report.includes(marker)),
              [],
              report
            )
          }
        })).pipe(
          Effect.provide(fixture.connection),
          Effect.provideService(
            Logger.CurrentLoggers,
            new Set([Logger.make((entry) => reports.push(JSON.stringify(Logger.formatStructured.log(entry))))])
          )
        )
      })
    }
  }
})

describe("decision Effects", () => {
  it.effect("resolves every Route constructor to its wire decision", () =>
    Effect.gen(function*() {
      const cases = [
        [Route.continue, "Continue"],
        [Route.fallthrough, "Fallthrough"],
        [Route.fallthroughWith(HttpClientRequest.setHeader("x-test", "yes")), "FallthroughWith"],
        [Route.abort(), "Abort"],
        [Route.fulfill(HttpServerResponse.text("ok")), "Fulfill"],
        [Route.continueWith(HttpClientRequest.setHeader("x-test", "yes")), "ContinueWith"],
        [Route.continueWith({ status: 201 }), "ContinueResponse"],
        [Route.provideCredentials({ username: "user", password: Redacted.make("secret") }), "ProvideCredentials"]
      ] as const
      for (const [effect, tag] of cases) {
        assert.isTrue(Effect.isEffect(effect))
        const decision = yield* effect
        assert.isTrue(Route.isDecision(decision))
        assert.isFalse(Effect.isEffect(decision))
        assert.strictEqual(RouteDecision.data(decision)?._tag, tag)
      }
    }))

  for (
    const [label, change, expected] of [
      ["unchanged copied headers", HttpClientRequest.setHeaders({ "x-two": "2", "x-one": "1" }), undefined],
      ["changed header values", HttpClientRequest.setHeader("x-one", "changed"), { "x-one": "changed", "x-two": "2" }],
      ["removed headers", HttpClientRequest.removeHeader("x-one"), { "x-two": "2" }]
    ] as const
  ) {
    it.effect(`diffs ${label} against the paused request`, () => {
      const fixture = routed()
      return Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        yield* page.route("https://example.com/**", () => Route.continueWith(change))
        yield* page.route("https://example.com/**", () => Route.fallthroughWith((request) => request))
        const calls = yield* fixture.pause(page)
        assert.strictEqual(calls.length, 1)
        const decision = calls[0]!
        assert(decision._tag === "Continue")
        assert.deepStrictEqual(Option.getOrThrow(decision.overrides).headers, expected)
      })).pipe(Effect.provide(fixture.connection))
    })
  }

  for (
    const [label, routes, expected] of [
      ["leaves the browser's body alone", [(request) => request], undefined],
      ["clears the browser's body", [HttpClientRequest.setBody(HttpBody.empty)], 0],
      ["sends a body set above", [
        (request) => request,
        (request) => request.pipe(HttpClientRequest.setMethod("POST"), HttpClientRequest.bodyText("set"))
      ], 3]
    ] as ReadonlyArray<
      readonly [
        string,
        ReadonlyArray<(request: HttpClientRequest.HttpClientRequest) => HttpClientRequest.HttpClientRequest>,
        number | undefined
      ]
    >
  ) {
    it.effect(`${label} with fallthroughWith`, () => {
      const fixture = routed()
      return Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        for (const change of routes) {
          yield* page.route("https://example.com/**", () => Route.fallthroughWith(change))
        }
        const calls = yield* fixture.pause(page)
        const decision = calls[0]!
        assert(decision._tag === "Continue")
        assert.strictEqual(Option.getOrThrow(decision.overrides).body?.length, expected)
      })).pipe(Effect.provide(fixture.connection))
    })
  }

  const toFile = HttpClientRequest.setUrl("file:///tmp/foo")
  for (
    const [label, routes] of [
      ["continueWith", [Route.continueWith(toFile)]],
      ["continue after fallthroughWith", [Route.continue, Route.fallthroughWith(toFile)]]
    ] as const
  ) {
    it.effect(`continues the request unchanged when ${label} changes its URL's scheme`, () => {
      const fixture = routed()
      return Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        let asked = 0
        for (const decision of routes) {
          yield* page.route("**", () => {
            asked++
            return decision
          })
        }
        const calls = yield* fixture.pause(page)
        assert.strictEqual(asked, routes.length)
        assert.deepStrictEqual(calls, [{ _tag: "Continue", overrides: Option.none() }])
      })).pipe(Effect.provide(fixture.connection))
    })
  }

  for (const [preset, otherPreset] of [["strict", "local"], ["local", "strict"]] as const) {
    it.effect(`warns under the ${preset} rewrite preset and continues unchanged after a pending scheme change`, () => {
      const requestUrl = "https://example.com/original?token=request-query-marker"
      const changedUrl = "http://example.com/changed?token=changed-query-marker"
      const shownRequest = preset === "strict" ? "https://example.com/original?token=REDACTED" : requestUrl
      const shownChange = preset === "strict" ? "http://example.com/changed?token=REDACTED" : changedUrl
      const reports: Array<unknown> = []
      const fixture = routed()
      return Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const passed = yield* page.route(changedUrl, () => Route.fallthrough).pipe(Diagnostics.withPreset(otherPreset))
        const rewritten = yield* page.route(
          requestUrl,
          () => Route.fallthroughWith(HttpClientRequest.setUrl(changedUrl))
        ).pipe(Diagnostics.withPreset(preset))
        assert.deepStrictEqual(yield* fixture.pause(page, requestUrl), [{ _tag: "Continue", overrides: Option.none() }])
        assert.strictEqual(yield* rewritten.hits, 1)
        assert.strictEqual(yield* passed.hits, 1)
        assert.deepStrictEqual(
          reports.filter((report) => typeof report === "string" && report.startsWith("The changes routes made to")),
          [
            `The changes routes made to "${shownRequest}" couldn't be applied, so it continues unchanged: its new URL, "${shownChange}", has another scheme than the request's, "${shownRequest}"`
          ]
        )
      })).pipe(
        Effect.provide(fixture.connection),
        Diagnostics.withPreset(otherPreset),
        Effect.provideService(
          Logger.CurrentLoggers,
          new Set([Logger.make((entry) => reports.push(Logger.formatStructured.log(entry).message))])
        )
      )
    })
  }

  it.effect("lets a route below fulfill a URL of another scheme that fallthroughWith set", () => {
    const fixture = routed()
    return Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      yield* page.route("file:///tmp/**", ({ request }) => {
        assert.strictEqual(request.url, "file:///tmp/foo")
        return Route.fulfill(HttpServerResponse.text("ok"))
      })
      yield* page.route("https://example.com/**", () => Route.fallthroughWith(toFile))
      const calls = yield* fixture.pause(page)
      assert.deepStrictEqual(calls.map((decision) => decision._tag), ["Fulfill"])
    })).pipe(Effect.provide(fixture.connection))
  })

  for (
    const [name, decide] of [["continueWith", Route.continueWith], ["fallthroughWith", Route.fallthroughWith]] as const
  ) {
    it.effect(`preserves the original content type with a header-only ${name}`, () => {
      const fixture = routed(undefined, { "content-type": "application/json" })
      return Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        yield* page.route("https://example.com/**", () => decide(HttpClientRequest.setHeader("x-added", "yes")))
        const calls = yield* fixture.pause(page)
        const decision = calls[0]!
        assert(decision._tag === "Continue")
        assert.deepStrictEqual(Option.getOrThrow(decision.overrides).headers, {
          "content-type": "application/json",
          "x-added": "yes"
        })
      })).pipe(Effect.provide(fixture.connection))
    })
  }

  it.effect("matches later routes after a fragment-only rewrite without sending a URL override", () => {
    const fixture = routed()
    return Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const url = "https://example.com/original"
      const seen: Array<string> = []
      yield* page.route(url, ({ request }) => {
        seen.push(request.url)
        return Route.continueWith(HttpClientRequest.setUrl(`${url}#last`))
      })
      yield* page.route(url, () => Route.fallthroughWith(HttpClientRequest.setUrl(`${url}#first`)))
      assert.deepStrictEqual(yield* fixture.pause(page), [{ _tag: "Continue", overrides: Option.some({}) }])
      assert.deepStrictEqual(seen, [url])
    })).pipe(Effect.provide(fixture.connection))
  })

  for (const pendingRefused of [false, true]) {
    it.effect(`preserves pending changes after a refusal, with pending changes refused: ${pendingRefused}`, () => {
      const requestUrl = "https://example.com/original?token=request-query-marker"
      const strictUrl = "https://example.com/original?token=REDACTED"
      const refusalUrl = "https://example.com/refused?token=adapter-query-marker"
      const strictRefusalUrl = "https://example.com/refused?token=REDACTED"
      const reports: Array<unknown> = []
      const fixture = routed((decision) =>
        decision._tag === "Continue" && Option.isSome(decision.overrides) &&
          (pendingRefused || decision.overrides.value.url !== undefined)
          ? `refused by test adapter for ${refusalUrl}`
          : undefined
      )
      return Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const missed = yield* page.route("https://example.com/miss", () => Route.abort())
        yield* page.route(
          requestUrl,
          () => Route.continueWith(HttpClientRequest.setUrl("https://example.com/changed"))
        ).pipe(Diagnostics.withPreset(pendingRefused ? "local" : "strict"))
        const passed = yield* page.route(requestUrl, () => Route.fallthrough).pipe(Diagnostics.withPreset("local"))
        yield* page.route(
          requestUrl,
          () => Route.fallthroughWith(HttpClientRequest.setHeader("x-pending", "yes"))
        ).pipe(Diagnostics.withPreset(pendingRefused ? "strict" : "local"))
        const calls = yield* fixture.pause(page, requestUrl)
        assert.strictEqual(calls.length, pendingRefused ? 3 : 2)
        const retry = calls[1]!
        assert(retry._tag === "Continue")
        assert.deepStrictEqual(Option.getOrThrow(retry.overrides), {
          headers: { "x-one": "1", "x-two": "2", "x-pending": "yes" }
        })
        if (pendingRefused) assert.deepStrictEqual(calls[2], { _tag: "Continue", overrides: Option.none() })
        assert.strictEqual(yield* passed.hits, 1)
        assert.strictEqual(yield* missed.hits, 0)
        assert.strictEqual((yield* AutoResolution.history(page)).entries.length, 1)

        const warnings = reports.filter((report) =>
          typeof report === "string" &&
          (report.startsWith("A route's decision for") || report.startsWith("The changes routes made to"))
        )
        const refusal = (url: string) => `Unsupported: interception.continueUrl (refused by test adapter for ${url})`
        const expected = [
          `A route's decision for "${pendingRefused ? requestUrl : strictUrl}" couldn't be applied, so it continues: ${
            refusal(pendingRefused ? refusalUrl : strictRefusalUrl)
          }`
        ]
        if (pendingRefused) {
          expected.push(
            `The changes routes made to "${strictUrl}" couldn't be applied, so it continues unchanged: ${
              refusal(strictRefusalUrl)
            }`
          )
        }
        assert.deepStrictEqual(warnings, expected)
      })).pipe(
        Effect.provide(fixture.connection),
        Diagnostics.withPreset("local"),
        Effect.provideService(
          Logger.CurrentLoggers,
          new Set([Logger.make((entry) => reports.push(Logger.formatStructured.log(entry).message))])
        )
      )
    })
  }

  it.effect("does not count or publish an automatic decision for unmatched routes", () => {
    const fixture = routed()
    return Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const missed = yield* page.route("https://example.com/miss", () => Route.abort())
      assert.deepStrictEqual(yield* fixture.pause(page), [{ _tag: "Continue", overrides: Option.none() }])
      assert.strictEqual(yield* missed.hits, 0)
      assert.strictEqual((yield* AutoResolution.history(page)).entries.length, 0)
    })).pipe(Effect.provide(fixture.connection))
  })

  for (const kind of ["alert", "confirm", "prompt", "beforeunload", "unknown"] as const) {
    it.effect(`resolves every pending ${kind} decision and convenience handler`, () => {
      let send!: Adapter.Sink
      const connection = BrowserImpl.layer((sink) => {
        send = sink
        return Fake.connect([], {
          info: new Browser.Info(Fake.info),
          capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
        })(sink)
      })
      return Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const captured = yield* Deferred.make<Dialog.Pending>()
        const handler = yield* Dialog.handle(
          page,
          (pending) => Deferred.succeed(captured, pending).pipe(Effect.andThen(Dialog.dismissAll(pending)))
        )
        if (kind === "unknown") {
          yield* send({
            _tag: "ObligationOpened",
            obligation: "dialog-contract" as Adapter.ObligationId,
            subject: {
              _tag: "Prompt",
              prompt: "prompt-contract" as Dialog.PromptId,
              page: Handles.page(page).entry.id,
              kind,
              message: "question",
              defaultValue: "default"
            }
          })
          yield* Effect.yieldNow
        } else yield* TestClock.adjust("10 millis")
        const pending = yield* Deferred.await(captured)
        const effects = pending._tag === "BeforeUnload" ?
          [pending.leave, pending.stay]
          : pending._tag === "Alert" ?
          [pending.accept]
          : pending._tag === "Confirm" ?
          [pending.accept, pending.dismiss]
          : [pending.accept, pending.dismiss, pending.respond("answer")]
        for (const effect of effects) {
          assert.isTrue(Effect.isEffect(effect))
          assert.isTrue(Dialog.isDecision(yield* effect))
        }
        assert.isTrue(Dialog.isDecision(yield* Dialog.acceptAll(pending)))
        assert.isTrue(Dialog.isDecision(yield* Dialog.dismissAll(pending)))
        if (kind !== "unknown") assert.strictEqual(yield* handler.handled, 1)
      })).pipe(Effect.provide(kind === "unknown" ? connection : Browser.layerTest(`-dialog(${kind})`)))
    })
  }

  for (const multiple of [false, true]) {
    it.effect(`resolves selection and cancellation for a ${multiple ? "multiple" : "single"} chooser`, () => {
      let send!: Adapter.Sink
      const connection = BrowserImpl.layer((sink) => {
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
      return Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const captured = yield* Deferred.make<FileChooser.Pending>()
        yield* FileChooser.handle(
          page,
          (pending) => Deferred.succeed(captured, pending).pipe(Effect.andThen(Effect.never))
        )
        yield* send({
          _tag: "ObligationOpened",
          obligation: "chooser-contract" as Adapter.ObligationId,
          subject: { _tag: "FileChooser", navigable: Handles.page(page).entry.id, multiple, element: Option.none() }
        })
        const pending = yield* Deferred.await(captured)
        const file = FileInput.local("/tmp/decision-contract")
        const select = pending._tag === "Single" ? pending.select(file) : pending.select([file])
        for (
          const effect of [
            select,
            pending.cancel,
            FileChooser.choose(file)(pending),
            FileChooser.choose([])(pending)
          ]
        ) {
          assert.isTrue(Effect.isEffect(effect))
          assert.isTrue(FileChooser.isDecision(yield* effect))
        }
      })).pipe(Effect.provide(connection))
    })
  }

  for (const multiple of [false, true]) {
    it.effect(`refuses choose([]) on an unidentified ${multiple ? "multiple" : "single"} chooser`, () => {
      let send!: Adapter.Sink
      const calls: Array<Adapter.Decision> = []
      const reports: Array<string> = []
      const connection = BrowserImpl.layer((sink) => {
        send = sink
        return Fake.connect([], {
          info: new Browser.Info(Fake.info),
          capabilities: new Browser.CapabilitySet({
            entries: Fake.capabilities.map((entry) =>
              entry.name === "fileChooser" ? { ...entry, status: "supported", limitations: [] } : entry
            )
          })
        })(sink).pipe(Effect.map((adapter) => ({
          ...adapter,
          resolve: (_obligation: Adapter.ObligationId, decision: Adapter.Decision) => {
            calls.push(decision)
            return Effect.void
          }
        })))
      })
      return Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const registration = yield* FileChooser.handle(page, FileChooser.choose([]))
        const resolution = yield* AutoResolution.next(page, { subject: "FileChooser" })
        yield* send({
          _tag: "ObligationOpened",
          obligation: "chooser-unidentified" as Adapter.ObligationId,
          subject: { _tag: "FileChooser", navigable: Handles.page(page).entry.id, multiple, element: Option.none() }
        })
        assert.strictEqual((yield* resolution).decision, "cancel")
        assert.deepStrictEqual(calls.map((call) => call._tag), ["Cancel"])
        assert.strictEqual(yield* registration.handled, 0)
        assert.isTrue(reports.some((report) => report.includes("Unsupported")))
        assert.isTrue(
          reports.some((report) => report.includes("The browser didn't say which input opened the chooser"))
        )
      })).pipe(
        Effect.provide(connection),
        Effect.provideService(
          Logger.CurrentLoggers,
          new Set([
            Logger.make((entry) => reports.push(JSON.stringify(Logger.formatStructured.log(entry))))
          ])
        )
      )
    })
  }

  it.effect("cancels a chooser whose handler's files the backend refuses, and reports it", () => {
    let send!: Adapter.Sink
    const calls: Array<Adapter.Decision> = []
    const connection = BrowserImpl.layer((sink) => {
      send = sink
      return Fake.connect([], {
        info: new Browser.Info(Fake.info),
        capabilities: new Browser.CapabilitySet({
          entries: Fake.capabilities.map((entry) =>
            entry.name === "fileChooser" ? { ...entry, status: "supported", limitations: [] } : entry
          )
        })
      })(sink).pipe(Effect.map((adapter) => ({
        ...adapter,
        resolve: (_obligation: Adapter.ObligationId, decision: Adapter.Decision) => {
          calls.push(decision)
          return decision._tag === "SetFiles"
            ? Effect.fail(
              new Adapter.AdapterError({
                reason: { _tag: "Unsupported", capability: "fileChooser", hint: "refused by test adapter" }
              })
            )
            : Effect.void
        }
      })))
    })
    return Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      yield* FileChooser.handle(page, FileChooser.choose(FileInput.remote(FilePath.Remote.make("/remote/file"))))
      const resolution = yield* AutoResolution.next(page, { subject: "FileChooser" })
      yield* send({
        _tag: "ObligationOpened",
        obligation: "chooser-refused" as Adapter.ObligationId,
        subject: {
          _tag: "FileChooser",
          navigable: Handles.page(page).entry.id,
          multiple: false,
          element: Option.none()
        }
      })
      assert.strictEqual((yield* resolution).decision, "cancel")
      assert.deepStrictEqual(calls.map((call) => call._tag), ["SetFiles", "Cancel"])
    })).pipe(Effect.provide(connection))
  })
})
