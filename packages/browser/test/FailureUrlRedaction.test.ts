import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import {
  Browser,
  Diagnostics,
  Expect,
  Frame,
  Locator,
  Page,
  PageNavigation,
  Target,
  Trace,
  Url
} from "@usestrider/browser"
import * as Effect from "effect/Effect"
import * as Zip from "effect/encoding/Zip"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Path from "effect/Path"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import { expect } from "vitest"
import * as Adapter from "../src/internal/adapter.ts"
import * as BrowserImpl from "../src/internal/browser.ts"
import * as Engine from "../src/internal/engine.ts"
import * as Fake from "../src/internal/fake.ts"
import * as Redaction from "../src/internal/redaction.ts"

const fullUrl = "https://reader:example-password@example.test/resource?token=example-token#example-fragment"
const strictUrl = "https://example.test/resource?token=REDACTED"

type TagReply =
  | { readonly _tag: "Failed"; readonly url: string }
  | { readonly _tag: "Refused"; readonly directive: string; readonly blocked: string }

const failureBackend = (outcome: Adapter.NavigationOutcome, reply: TagReply) =>
  BrowserImpl.layer((sink) =>
    Fake.connect([], {
      info: new Browser.Info(Fake.info),
      capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
    })(sink).pipe(Effect.map((fake): Adapter.AdapterConnection => {
      const ids = Adapter.makeIds()
      const navigate = Effect.fnUntraced(function*(navigable: Target.NavigableId, url: string) {
        const navigation = ids.navigation()
        yield* sink({
          _tag: "NavigationStarted",
          navigation,
          navigable,
          url: Url.Url.make(url),
          initiatedAs: "crossDocument",
          sameDocument: false
        })
        yield* sink({ _tag: "NavigationEnded", navigation, outcome, evidence: "test navigation outcome" })
        return navigation
      })
      return {
        ...fake,
        navigate,
        reload: (id) => navigate(id, fullUrl),
        realm: () => Effect.succeed(Target.RealmId.make("tag-realm")),
        evaluate: () => Effect.succeed({ _tag: "Value", value: { type: "string", value: JSON.stringify(reply) } })
      }
    }))
  )

const networkFailure = {
  _tag: "Failed",
  error: `ERR_CONNECTION_REFUSED: ${fullUrl}`,
  errorDocument: Option.none()
} as const
const failedTag = { _tag: "Failed", url: fullUrl } as const
const refusedTag = (blocked: string) => ({ _tag: "Refused", directive: "style-src-elem", blocked }) as const
const download = { _tag: "Download", download: Option.none() } as const

const navigationCases = [
  { tag: "NavigationFailed", outcome: networkFailure },
  { tag: "NavigationCanceled", outcome: { _tag: "Canceled", reason: "beforeunload" } },
  { tag: "NavigationSuperseded", outcome: { _tag: "Superseded", by: PageNavigation.Id.make("replacement") } },
  { tag: "BecameDownload", outcome: download },
  { tag: "NoContent", outcome: { _tag: "NoContent", status: 204, response: Option.none() } }
] as const satisfies ReadonlyArray<{ readonly tag: string; readonly outcome: Adapter.NavigationOutcome }>

const tagCases = [
  { tag: "ResourceFailed", field: "url", reply: failedTag },
  { tag: "RefusedByPolicy", field: "blocked", reply: refusedTag(fullUrl) }
] as const

const traceEvents = Effect.fnUntraced(function*(archive: string) {
  const fs = yield* FileSystem.FileSystem
  const bytes = yield* fs.readFile(archive)
  const entries = yield* Stream.make(bytes).pipe(
    Stream.pipeThroughChannel(Zip.decode()),
    Stream.mapEffect((entry) =>
      Stream.mkString(Stream.decodeText(entry.body)).pipe(Effect.map((body) => [entry.header.path, body] as const))
    ),
    Stream.runCollect
  )
  const traceText = new Map(entries).get("trace.trace")
  if (traceText === undefined) return assert.fail("Missing trace.trace")
  return traceText.trim().split("\n").map((line) => JSON.parse(line))
})

const invalidSelectorLayer = (selector: string) =>
  BrowserImpl.layer((sink) =>
    Fake.connect([], {
      info: new Browser.Info(Fake.info),
      capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
    })(sink).pipe(Effect.map((fake): Adapter.AdapterConnection => ({
      ...fake,
      realm: () => Effect.succeed(Target.RealmId.make("locator-realm")),
      evaluate: (_realm, call) =>
        Effect.succeed({
          _tag: "Value",
          value: {
            type: "string",
            value: call.functionDeclaration === Engine.install ? "installed" : JSON.stringify({
              _tag: "InvalidSelector",
              selector,
              message: `Invalid selector: ${selector}`
            })
          }
        })
    })))
  )

describe("diagnostics for navigation and tag failures", () => {
  for (const preset of ["strict", "local"] as const) {
    const visibleUrl = preset === "strict" ? strictUrl : fullUrl

    for (const { outcome, tag } of navigationCases) {
      it.effect(`${tag} preserves its schema and shows the ${preset} URL`, () =>
        Effect.gen(function*() {
          const page = yield* Browser.newPage()
          const error = yield* Effect.flip(page.goto(fullUrl))
          if (error._tag !== "PageError" || error.reason._tag !== tag) {
            return assert.fail(`Expected PageError with reason ${tag}, got ${error.message}`)
          }
          expect.soft(error.reason.url, "reason.url").toEqual(Option.some(visibleUrl))
          expect.soft(error.reason.message, "reason.message").toContain(visibleUrl)
          expect.soft(error.message, "PageError.message").toContain(visibleUrl)
          if (error.reason._tag === "NavigationFailed") {
            expect.soft(error.reason.netError, "reason.netError").toBe(`ERR_CONNECTION_REFUSED: ${visibleUrl}`)
          }

          const encoded = Schema.encodeSync(Page.PageError)(error)
          expect.soft(encoded.reason, "encoded reason").toMatchObject({
            _tag: tag,
            url: { _tag: "Some", value: visibleUrl }
          })
          assert.strictEqual(Schema.decodeUnknownSync(Page.PageError)(encoded).message, error.message)
        }).pipe(Effect.scoped, Diagnostics.withPreset(preset), Effect.provide(failureBackend(outcome, failedTag))))
    }

    for (const { field, reply, tag } of tagCases) {
      it.effect(`${tag} preserves its schema and shows the ${preset} URL`, () =>
        Effect.gen(function*() {
          const page = yield* Browser.newPage()
          const error = yield* (tag === "ResourceFailed"
            ? Effect.flip(page.addScriptTag({ url: fullUrl }))
            : Effect.flip(page.addStyleTag({ url: fullUrl })))
          if (error._tag !== "PageError" || error.reason._tag !== tag) {
            return assert.fail(`Expected PageError with reason ${tag}, got ${error.message}`)
          }
          expect.soft(error.reason, `reason.${field}`).toMatchObject({ [field]: visibleUrl })
          expect.soft(error.reason.message, "reason.message").toContain(visibleUrl)
          expect.soft(error.message, "PageError.message").toContain(visibleUrl)

          const encoded = Schema.encodeSync(Page.PageError)(error)
          expect.soft(encoded.reason, "encoded reason").toMatchObject({ _tag: tag, [field]: visibleUrl })
          assert.strictEqual(Schema.decodeUnknownSync(Page.PageError)(encoded).message, error.message)
        }).pipe(Effect.scoped, Diagnostics.withPreset(preset), Effect.provide(failureBackend(networkFailure, reply))))
    }
  }

  it.effect("keeps unknown destinations and accepted download URLs", () =>
    Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const error = yield* Effect.flip(page.reload())
      if (error._tag !== "PageError" || error.reason._tag !== "BecameDownload") {
        return assert.fail(`Expected PageError with reason BecameDownload, got ${error.message}`)
      }
      assert.deepStrictEqual(error.reason.url, Option.none())
      const encoded = Schema.encodeSync(Page.PageError)(error)
      assert.deepStrictEqual(encoded.reason, { _tag: "BecameDownload", url: Option.none(), hint: error.reason.hint })

      const accepted = yield* page.goto(fullUrl, { accept: ["download"] })
      assert.strictEqual(accepted.url, fullUrl)
    }).pipe(Effect.scoped, Effect.provide(failureBackend(download, failedTag))))

  it.effect("keeps the CSP inline keyword under strict diagnostics", () =>
    Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const error = yield* Effect.flip(page.addStyleTag({ source: "body { color: red }" }))
      if (error._tag !== "PageError" || error.reason._tag !== "RefusedByPolicy") {
        return assert.fail(`Expected PageError with reason RefusedByPolicy, got ${error.message}`)
      }
      assert.strictEqual(error.reason.blocked, "inline")
      assert.include(error.message, "refused inline under style-src-elem")
    }).pipe(Effect.scoped, Effect.provide(failureBackend(networkFailure, refusedTag("inline")))))

  it.effect("strict export redacts opaque URL payloads in locally recorded page, frame, and tag failures", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const directory = yield* fs.makeTempDirectoryScoped()
      const page = yield* Browser.newPage()
      const frame = yield* page.frameById(page.id)
      const trace = yield* Trace.record(page).pipe(Diagnostics.withPreset("local"))

      const scriptUrl = "javascript:void('private-script-payload')"
      const dataUrl = "data:text/css,private-style-payload"
      const pageError = yield* Effect.flip(page.goto(scriptUrl).pipe(Diagnostics.withPreset("local")))
      const frameError = yield* Effect.flip(frame.goto(scriptUrl).pipe(Diagnostics.withPreset("local")))
      const tagError = yield* Effect.flip(page.addStyleTag({ url: dataUrl }).pipe(Diagnostics.withPreset("local")))
      assert.include(pageError.message, scriptUrl)
      assert.include(frameError.message, scriptUrl)
      assert.include(tagError.message, dataUrl)
      if (frameError._tag !== "FrameError" || frameError.reason._tag !== "NavigationFailed") {
        return assert.fail(`Expected FrameError with reason NavigationFailed, got ${frameError.message}`)
      }
      const encoded = Schema.encodeSync(Frame.FrameError)(frameError)
      assert.strictEqual(Schema.decodeUnknownSync(Frame.FrameError)(encoded).message, frameError.message)

      const archive = path.join(directory, "failure.zip")
      yield* trace.exportTrace(archive).pipe(Diagnostics.withPreset("strict"))
      const events = yield* traceEvents(archive)
      for (
        const { detail, operation, payload } of [
          { operation: "Page.goto", detail: "noop: javascriptNonString", payload: "private-script-payload" },
          { operation: "Frame.goto", detail: "noop: javascriptNonString", payload: "private-script-payload" },
          { operation: "Page.addStyleTag", detail: "refused data:REDACTED", payload: "private-style-payload" }
        ]
      ) {
        const before = events.find((event) => event.type === "before" && event.title === operation)
        assert.isDefined(before, operation)
        const after = events.find((event) => event.type === "after" && event.callId === before.callId)
        assert.isString(after?.error?.message, operation)
        expect.soft(after.error.message, operation).toContain(detail)
        expect.soft(after.error.message, operation).not.toContain(payload)
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(
        failureBackend(
          { _tag: "NoOp", reason: "javascriptNonString" },
          refusedTag("data:text/css,private-style-payload")
        ).pipe(Layer.provideMerge(NodeServices.layer))
      )
    ))

  it.effect("locator diagnostics redact embedded URLs in live errors, trace parameters, and repeated selector text", () => {
    const dataUrl = "data:text/plain,private data payload"
    const scriptUrl = "javascript:void('private script payload')"
    const selector = `a[href='${fullUrl}'], img[src='${dataUrl}'], a[href="${scriptUrl}"] [`
    const strictSelector = `a[href='${strictUrl}'], img[src='data:REDACTED'], a[href="REDACTED"] [`
    const description = (css: string) => `page.locator(${JSON.stringify(css)})`
    const layer = invalidSelectorLayer(selector)
    return Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const directory = yield* fs.makeTempDirectoryScoped()
      const page = yield* Browser.newPage()
      const locator = page.locator(selector)
      const strictError = yield* locator.readText.pipe(Diagnostics.withPreset("strict"), Effect.flip)
      assert(Locator.isLocatorError(strictError) && strictError.reason._tag === "InvalidInput", strictError.message)
      expect.soft(strictError.locator).toBe(description(strictSelector))
      expect.soft(strictError.message).toContain(description(strictSelector))
      expect.soft(strictError.reason.message).toContain(JSON.stringify(strictSelector))
      expect.soft(strictError.reason.message).toContain(`Invalid selector: ${strictSelector}`)

      const trace = yield* Trace.record(page).pipe(Diagnostics.withPreset("local"))
      const localError = yield* locator.readText.pipe(Diagnostics.withPreset("local"), Effect.flip)
      assert(Locator.isLocatorError(localError) && localError.reason._tag === "InvalidInput", localError.message)
      assert.strictEqual(localError.locator, description(selector))
      assert.include(localError.reason.message, JSON.stringify(selector))
      assert.include(localError.reason.message, `Invalid selector: ${selector}`)
      const targetLabel =
        `Drop target https://example.test/drop?token=example-token'continued ${dataUrl} "quoted payload"`
      const target = page.locator("#drop").describe(targetLabel)
      yield* locator.dragTo(target).pipe(Diagnostics.withPreset("local"), Effect.flip)

      for (const preset of ["strict", "local"] as const) {
        const archive = path.join(directory, `${preset}.zip`)
        yield* trace.exportTrace(archive).pipe(Diagnostics.withPreset(preset))
        const events = yield* traceEvents(archive)
        const read = events.find((event) => event.type === "before" && event.title === "Locator.readText")
        const drag = events.find((event) => event.type === "before" && event.title === "Locator.dragTo")
        const expected = preset === "strict" ? strictSelector : selector
        expect.soft(read?.params["browser.locator"], preset).toBe(description(expected))
        expect.soft(drag?.params["browser.locator"], preset).toBe(description(expected))
        expect.soft(drag?.params["browser.locator.target"], preset).toBe(
          preset === "strict" ? "Drop target https://example.test/drop?token=REDACTED data:REDACTED" : targetLabel
        )
        const after = events.find((event) => event.type === "after" && event.callId === read?.callId)
        expect.soft(after?.error?.message, preset).toBe(preset === "strict" ? strictError.message : localError.message)
        if (preset === "strict") {
          const output = JSON.stringify(events)
          for (
            const secret of [
              "example-password",
              "example-token",
              "example-fragment",
              "continued",
              "private data",
              "private script",
              "quoted payload"
            ]
          ) {
            expect.soft(output).not.toContain(secret)
          }
        }
      }
    }).pipe(Effect.scoped, Effect.provide(layer.pipe(Layer.provideMerge(NodeServices.layer))))
  })

  it.effect("expectations on a locator redact URLs in its description in live errors and trace parameters", () => {
    const dataUrl = "data:text/plain,private data payload"
    const selector = `a[href='${fullUrl}'], img[src='${dataUrl}'] [`
    const strictSelector = `a[href='${strictUrl}'], img[src='data:REDACTED'] [`
    const description = (css: string) => `page.locator(${JSON.stringify(css)})`
    const secrets = ["example-password", "example-token", "example-fragment", "private data"]
    return Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const directory = yield* fs.makeTempDirectoryScoped()
      const page = yield* Browser.newPage()
      const locator = page.locator(selector)
      const strictError = yield* Expect.toBeVisible(locator).pipe(Diagnostics.withPreset("strict"), Effect.flip)
      for (const secret of secrets) expect.soft(String(strictError), secret).not.toContain(secret)
      assert(Expect.isExpectationFailed(strictError))
      expect.soft(JSON.stringify(strictError.last)).toContain("data:REDACTED")
      for (const secret of secrets) expect.soft(JSON.stringify(strictError.history), secret).not.toContain(secret)

      const trace = yield* Trace.record(page).pipe(Diagnostics.withPreset("local"))
      const local = yield* Expect.toBeVisible(locator).pipe(Diagnostics.withPreset("local"), Effect.flip)
      assert(Expect.isExpectationFailed(local))
      expect.soft(JSON.stringify(local.last)).toContain(fullUrl)
      const capture = (preset: Diagnostics.Preset) =>
        page.screenshot({ area: { element: locator }, checks: { visible: false, stable: false }, caret: "initial" })
          .pipe(
            Diagnostics.withPreset(preset),
            Effect.flip
          )
      const strictCapture = yield* capture("strict")
      const localCapture = yield* capture("local")
      expect.soft(strictCapture.message).toContain(description(strictSelector))
      expect.soft(localCapture.message).toContain(description(selector))
      for (const preset of ["strict", "local"] as const) {
        const archive = path.join(directory, `${preset}.zip`)
        yield* trace.exportTrace(archive).pipe(Diagnostics.withPreset(preset))
        const events = yield* traceEvents(archive)
        const before = events.find((event) => event.type === "before" && event.title === "Expect.toBeVisible")
        expect.soft(before?.params["browser.subject"], preset).toBe(
          description(preset === "strict" ? strictSelector : selector)
        )
        const screenshot = events.find((event) => event.type === "before" && event.title === "Page.screenshot")
        const captureFailure = events.find((event) => event.type === "after" && event.callId === screenshot?.callId)
        expect.soft(captureFailure?.error?.message).toBe(
          preset === "strict" ? strictCapture.message : localCapture.message
        )
        if (preset === "strict") {
          const output = JSON.stringify(events)
          for (const secret of secrets) expect.soft(output, secret).not.toContain(secret)
        }
      }
    }).pipe(Effect.scoped, Effect.provide(invalidSelectorLayer(selector).pipe(Layer.provideMerge(NodeServices.layer))))
  })

  it.effect("strict diagnostics hide structured RegExp arguments and preserve CSS pseudo-classes", () => {
    const pattern = /https:\/\/example\.test\/\?token=private-pattern/i
    const css = "data:hover:not(:focus)"
    return Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const locator = page.locator(css).getByRole("link", { name: pattern }).filter({ hasText: /private-filter/ })
      for (const preset of ["strict", "local"] as const) {
        const error = yield* locator.readText.pipe(Diagnostics.withPreset(preset), Effect.flip)
        assert(Locator.isLocatorError(error))
        expect.soft(error.locator).toBe(
          preset === "strict"
            ? `page.locator("${css}").getByRole("link", { name: REDACTED }).filter({ hasText: REDACTED })`
            : `page.locator("${css}").getByRole("link", { name: ${pattern} }).filter({ hasText: /private-filter/ })`
        )
      }
    }).pipe(Effect.scoped, Effect.provide(invalidSelectorLayer(css)))
  })

  it.effect("strict locator descriptions keep ordinary selector and text values that only resemble a scheme", () =>
    Effect.gen(function*() {
      const page = yield* Browser.newPage()
      for (
        const locator of [
          page.locator(`div[style="color:red"]`),
          page.locator(`[title="Note: hello"]`),
          page.locator(`[data-state='open:true']`),
          page.locator(`[data-href="urn:note"][title='Tel:']`),
          page.getByText("About: our team"),
          page.getByLabel("Tel:"),
          page.getByText("SMS: 555"),
          page.getByText("Pricing data: monthly"),
          page.locator("#drop").describe("Drop zone: about: the target")
        ]
      ) {
        const local = yield* locator.readText.pipe(Diagnostics.withPreset("local"), Effect.flip)
        const strict = yield* locator.readText.pipe(Diagnostics.withPreset("strict"), Effect.flip)
        assert(Locator.isLocatorError(local) && Locator.isLocatorError(strict))
        expect.soft(strict.locator, local.locator).toBe(local.locator)
      }
    }).pipe(Effect.scoped, Effect.provide(invalidSelectorLayer("div"))))

  const relativeLocatorCases = [
    [
      `a[href="/reset?token=private-relative-token#private-fragment"]`,
      `a[href="/reset?token=REDACTED"]`
    ],
    [
      `iframe[src='//reader:private-password@cdn.example.test:443/embed/../view?key=private-protocol-relative']`,
      `iframe[src='//cdn.example.test:443/embed/../view?key=REDACTED']`
    ],
    [
      `a[href="?token=private-query-only"]`,
      `a[href="?token=REDACTED"]`
    ],
    [
      `a[href^="../reset?token=private-parent-relative"][href$="#private-anchor"]`,
      `a[href^="../reset?token=REDACTED"][href$=""]`
    ],
    [
      `a[ping="/audit?t=private-first //cdn.example.test/notice?t=private-second#private-anchor"]`,
      `a[ping="/audit?t=REDACTED //cdn.example.test/notice?t=REDACTED"]`
    ],
    [
      `img[srcset="../small.png?t=private-small, data:image/png,private-data 2x, //cdn.example.test/large.png?t=private-large 3x"]`,
      `img[srcset="../small.png?t=REDACTED, data:REDACTED 2x, //cdn.example.test/large.png?t=REDACTED 3x"]`
    ],
    [
      `img[srcset="/small.png 1x /large.png?t=private-malformed"]`,
      `img[srcset="REDACTED"]`
    ]
  ] as const

  it.effect("strict locator descriptions redact query values of relative URLs in URL attributes", () =>
    Effect.gen(function*() {
      const page = yield* Browser.newPage()
      for (const [selector, shown] of relativeLocatorCases) {
        const locator = page.locator(selector)
        const local = yield* locator.readText.pipe(Diagnostics.withPreset("local"), Effect.flip)
        const strict = yield* locator.readText.pipe(Diagnostics.withPreset("strict"), Effect.flip)
        assert(Locator.isLocatorError(local) && Locator.isLocatorError(strict))
        expect.soft(local.locator, selector).toBe(`page.locator(${JSON.stringify(selector)})`)
        expect.soft(strict.locator, selector).toBe(`page.locator(${JSON.stringify(shown)})`)
        expect.soft(strict.message, selector).not.toContain("private-")
      }
    }).pipe(Effect.scoped, Effect.provide(invalidSelectorLayer("a"))))

  it.effect("a local recording exports relative locator URLs in strict trace parameters and error hints", () => {
    const selector = relativeLocatorCases.map(([raw]) => raw).join(", ") + " ["
    const shown = relativeLocatorCases.map(([, strict]) => strict).join(", ") + " ["
    return Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const directory = yield* fs.makeTempDirectoryScoped()
      const page = yield* Browser.newPage()
      const trace = yield* Trace.record(page).pipe(Diagnostics.withPreset("local"))
      const localError = yield* page.locator(selector).readText.pipe(Diagnostics.withPreset("local"), Effect.flip)
      for (const preset of ["strict", "local"] as const) {
        const archive = path.join(directory, `${preset}.zip`)
        yield* trace.exportTrace(archive).pipe(Diagnostics.withPreset(preset))
        const events = yield* traceEvents(archive)
        const before = events.find((event) => event.type === "before" && event.title === "Locator.readText")
        const after = events.find((event) => event.type === "after" && event.callId === before?.callId)
        const expected = `page.locator(${JSON.stringify(preset === "strict" ? shown : selector)})`
        expect.soft(before?.params["browser.locator"], preset).toBe(expected)
        if (preset === "strict") {
          expect.soft(after?.error?.message).toContain(expected)
          expect.soft(after?.error?.message).toContain(`Invalid selector: ${shown}`)
          expect.soft(JSON.stringify(events)).not.toContain("private-")
        } else {
          expect.soft(after?.error?.message).toBe(localError.message)
        }
      }
    }).pipe(Effect.scoped, Effect.provide(invalidSelectorLayer(selector).pipe(Layer.provideMerge(NodeServices.layer))))
  })

  it("locator descriptions withhold non-authority URLs under strict, as other URL fields do", () => {
    for (
      const href of [
        "mailto:alice@example.test?body=private-mail-payload",
        "tel:+15550100;ext=private-tel-payload",
        "sms:+15550100?body=private-sms-payload",
        "urn:example:private-urn-payload"
      ]
    ) {
      const description = `page.locator(${JSON.stringify(`a[href="${href}"]`)})`
      expect.soft(Redaction.urlValue(href, "strict"), href).toBeUndefined()
      expect.soft(Redaction.attribute("browser.locator", description, "strict"), href).toBe(
        `page.locator(${JSON.stringify(`a[href="REDACTED"]`)})`
      )
      expect.soft(Redaction.attribute("browser.locator", description, "local"), href).toBe(description)
    }
  })

  it("locator descriptions redact recognizable URLs alongside labels and in URL attributes", () => {
    const selector =
      `[title="About: our team"][HREF ^= 'urn:private-destination'][xlink\\:href=" javascript: private()"][class='${fullUrl}']`
    expect(Redaction.locatorText(selector, "strict")).toBe(
      `[title="About: our team"][HREF ^= 'REDACTED'][xlink\\:href=" REDACTED"][class='${strictUrl}']`
    )
    expect(Redaction.locatorDescription("Tel: tel:+15550100", "strict")).toBe("Tel: REDACTED")
    expect(Redaction.locatorDescription(`About: our team at ${fullUrl}`, "strict")).toBe(
      `About: our team at ${strictUrl}`
    )
  })

  it("strict locator text redacts quoted opaque URLs and URL attributes with wildcard or empty namespaces", () => {
    const selector =
      `[title="tel:+15550100;ext=private-tel"][aria-label='mailto:alice@example.test?body=private-mail']` +
      `a[*|href="/reset?token=private-any-namespace"][|href^="../path?token=private-empty-namespace"]` +
      `[data-label="Tel:"][title="About: our team"]`
    const shown = `[title="REDACTED"][aria-label='REDACTED']a[*|href="/reset?token=REDACTED"]` +
      `[|href^="../path?token=REDACTED"][data-label="Tel:"][title="About: our team"]`
    const description = (value: string) => `page.locator(${JSON.stringify(value)})`
    expect.soft(Redaction.locatorText(selector, "strict")).toBe(shown)
    expect.soft(Redaction.locatorDescription(description(selector), "strict")).toBe(description(shown))
    expect.soft(Redaction.locatorText(selector, "local")).toBe(selector)
    expect.soft(Redaction.locatorDescription(description(selector), "local")).toBe(description(selector))
  })

  it("XPath starts-with redacts a relative URL for a URL-bearing attribute", () => {
    const expression = `//a[starts-with(@href, '/reset?token=private-starts-with#private-fragment')]`
    const shown = `//a[starts-with(@href, '/reset?token=REDACTED')]`
    const description = (value: string) => `page.locator(Locator.xpath(${JSON.stringify(value)}))`
    expect.soft(Redaction.locatorText(expression, "strict")).toBe(shown)
    expect.soft(Redaction.locatorDescription(description(expression), "strict")).toBe(description(shown))
    expect.soft(Redaction.locatorText(expression, "local")).toBe(expression)
    expect.soft(Redaction.locatorDescription(description(expression), "local")).toBe(description(expression))
  })

  it("redacts bare query values for URL substring and suffix matchers while preserving paths and labels", () => {
    for (
      const [raw, shown] of [
        [`a[*|href*="token=private&next=another"]`, `a[*|href*="token=REDACTED&next=REDACTED"]`],
        [`a[|href$="&token=private#fragment"]`, `a[|href$="&token=REDACTED"]`],
        [`//a[contains(@href, 'token=private')]`, `//a[contains(@href, 'token=REDACTED')]`],
        [
          `a[href*="assets/icon=dark.svg"][href$="../reports/name=value"]`,
          `a[href*="assets/icon=dark.svg"][href$="../reports/name=value"]`
        ],
        [`a[href="report=public"][href^="report=public"]`, `a[href="report=public"][href^="report=public"]`],
        [`//a[starts-with(@href, 'report=public')]`, `//a[starts-with(@href, 'report=public')]`],
        [
          `a[title*="token=example"][aria-label$="About: our team"]`,
          `a[title*="token=example"][aria-label$="About: our team"]`
        ]
      ] as const
    ) {
      expect.soft(Redaction.locatorText(raw, "strict"), raw).toBe(shown)
      expect.soft(Redaction.locatorText(raw, "local"), raw).toBe(raw)
    }
  })

  it("redacts bare query fragments that start at a value or inside one", () => {
    for (
      const [raw, shown] of [
        [`a[href$="=private"]`, `a[href$="=REDACTED"]`],
        [`a[href*="=private&next=another"]`, `a[href*="=REDACTED&next=REDACTED"]`],
        [`//a[contains(@href, '=private')]`, `//a[contains(@href, '=REDACTED')]`]
      ] as const
    ) {
      expect.soft(Redaction.locatorText(raw, "strict"), raw).toBe(shown)
      expect.soft(Redaction.locatorText(raw, "local"), raw).toBe(raw)
    }
    // The text before the first "&" is the end of an earlier value.
    const midValue = `a[href*="private&next=another"]`
    expect.soft(Redaction.locatorText(midValue, "strict")).not.toMatch(/private|another/)
    expect.soft(Redaction.locatorText(midValue, "local")).toBe(midValue)
  })

  it("redacts bare query fragments whose leading value holds a slash or has no later key's value", () => {
    // A redirect value such as `/settings` ends before `&token=…`, and a fragment can end at the next key.
    for (
      const [raw, shown] of [
        [`a[href*="/settings&token=private"]`, `a[href*="REDACTED&token=REDACTED"]`],
        [`//a[contains(@href, '/settings&token=private')]`, `//a[contains(@href, 'REDACTED&token=REDACTED')]`],
        [`a[href*="private&next"]`, `a[href*="REDACTED&next=REDACTED"]`],
        [`a[href$="private&"]`, `a[href$="REDACTED&"]`]
      ] as const
    ) {
      expect.soft(Redaction.locatorText(raw, "strict"), raw).toBe(shown)
      expect.soft(Redaction.locatorText(raw, "local"), raw).toBe(raw)
    }
  })

  it("withholds padded value tails and preserves explicit query and path context", () => {
    for (
      const [raw, shown] of [
        [`a[href$="c2VjcmV0=="]`, `a[href$="REDACTED"]`],
        [`a[href*="c2VjcmV0%3D%3D&token=private"]`, `a[href*="REDACTED&token=REDACTED"]`],
        [
          `a[href*="/settings?next=/profile&token=private"]`,
          `a[href*="/settings?next=REDACTED&token=REDACTED"]`
        ],
        [`a[href$="assets/icon=dark.svg"]`, `a[href$="assets/icon=dark.svg"]`],
        [`a[href="/settings&help"]`, `a[href="/settings&help"]`]
      ] as const
    ) {
      expect.soft(Redaction.locatorText(raw, "strict"), raw).toBe(shown)
      expect.soft(Redaction.locatorText(raw, "local"), raw).toBe(raw)
    }
  })

  it.effect("XPath contains redacts a relative URL for a URL-bearing attribute", () => {
    const expression =
      `//a[contains(@href, '/reset?token=private-xpath#private-fragment')][contains(@title, "About: our team")]`
    const shown = `//a[contains(@href, '/reset?token=REDACTED')][contains(@title, "About: our team")]`
    return Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const locator = page.locator(Locator.xpath(expression))
      for (const preset of ["strict", "local"] as const) {
        const error = yield* locator.readText.pipe(Diagnostics.withPreset(preset), Effect.flip)
        assert(Locator.isLocatorError(error))
        const expected = preset === "strict" ? shown : expression
        expect.soft(error.locator).toBe(`page.locator(Locator.xpath(${JSON.stringify(expected)}))`)
        expect.soft(error.message).toContain(`Invalid selector: ${expected}`)
      }
    }).pipe(Effect.scoped, Effect.provide(invalidSelectorLayer(expression)))
  })
})
