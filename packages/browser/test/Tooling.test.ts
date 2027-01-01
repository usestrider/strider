/**
 * The tooling, without a browser: launch profiles as values, the diagnostics presets, the span helper
 * and its references, roles, made files, `Browser.layerTest`'s fake and the Vitest adapter.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import {
  AriaRole,
  Browser,
  Deadline,
  Diagnostics,
  Dialog,
  Expect,
  FileInput,
  Har,
  LaunchProfile,
  NetworkResponse,
  Operation as PublicOperation,
  type Page,
  PageNavigation,
  Popup,
  Reason,
  type Snapshot,
  Target,
  Trace
} from "@usestrider/browser"
import { BrowserToolkit, CapturePolicy } from "@usestrider/browser/ai"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Zip from "effect/encoding/Zip"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import * as Stream from "effect/Stream"
import { TestClock } from "effect/testing"
import * as Tracer from "effect/Tracer"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { inspect } from "node:util"
import * as Chromium from "../src/internal/chromiumLauncher.ts"
import * as ExportTest from "../src/internal/cli/exportTest.ts"
import * as CliSession from "../src/internal/cli/session.ts"
import * as Engine from "../src/internal/engine.ts"
import * as Fake from "../src/internal/fake.ts"
import * as Firefox from "../src/internal/firefoxLauncher.ts"
import * as Handles from "../src/internal/handles.ts"
import * as Operation from "../src/internal/operation.ts"
import * as Recorders from "../src/internal/recorders.ts"
import * as Redaction from "../src/internal/redaction.ts"
import * as Spans from "../src/internal/spans.ts"
import * as ToolkitImpl from "../src/internal/toolkit.ts"

/** A tracer that keeps every span it makes. */
const recording = () => {
  const spans: Array<Tracer.NativeSpan> = []
  const tracer = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options)
      spans.push(span)
      return span
    }
  })
  return { spans, tracer }
}

describe("LaunchProfile", () => {
  it("names the arguments and preferences each launcher applies", () => {
    assert.deepStrictEqual(LaunchProfile.stock.args, [])
    assert.deepStrictEqual(LaunchProfile.stock.prefs, {})
    for (const profile of [LaunchProfile.automation, LaunchProfile.concurrent]) {
      const name = profile.name as Chromium.Profile
      assert.deepStrictEqual(profile.args, Chromium.profileArgs[name])
      assert.deepStrictEqual(profile.prefs, Firefox.profilePrefs[name])
    }
    assert.include(LaunchProfile.concurrent.args, "--disable-renderer-backgrounding")
    assert.notInclude(LaunchProfile.automation.args, "--disable-renderer-backgrounding")
  })

  it("builds concurrent on automation without enabling CDPScreenshotNewSurface", () => {
    assert.deepStrictEqual(
      LaunchProfile.concurrent.args.slice(0, LaunchProfile.automation.args.length),
      LaunchProfile.automation.args
    )
    for (const profile of [LaunchProfile.stock, LaunchProfile.automation, LaunchProfile.concurrent]) {
      assert.isFalse(profile.args.some((arg) => arg.includes("CDPScreenshotNewSurface")))
    }
  })

  it("turns off Chromium's in-place CORS redirect only in the automation profiles", () => {
    const disables = (profile: LaunchProfile.LaunchProfile) =>
      profile.args.filter((arg) => arg.startsWith("--disable-features=")).flatMap((arg) =>
        arg.slice("--disable-features=".length).split(",")
      )
    assert.include(disables(LaunchProfile.automation), "AvoidCorsURLLoaderRestartOnRedirect")
    assert.include(disables(LaunchProfile.concurrent), "AvoidCorsURLLoaderRestartOnRedirect")
    assert.notInclude(disables(LaunchProfile.stock), "AvoidCorsURLLoaderRestartOnRedirect")
  })

  it("turns off Chromium's frame source check in event timing only in the automation profiles", () => {
    const disables = (profile: LaunchProfile.LaunchProfile) =>
      profile.args.filter((arg) => arg.startsWith("--disable-features=")).flatMap((arg) =>
        arg.slice("--disable-features=".length).split(",")
      )
    const feature = "EventTimingIgnorePresentationTimeFromUnexpectedFrameSource"
    assert.include(disables(LaunchProfile.automation), feature)
    assert.include(disables(LaunchProfile.concurrent), feature)
    assert.notInclude(disables(LaunchProfile.stock), feature)
  })

  it("turns off Chromium's HTTPS upgrade of http: navigations only in the automation profiles", () => {
    const disables = (profile: LaunchProfile.LaunchProfile) =>
      profile.args.filter((arg) => arg.startsWith("--disable-features=")).flatMap((arg) =>
        arg.slice("--disable-features=".length).split(",")
      )
    for (const feature of ["HttpsUpgrades", "HttpsFirstBalancedMode"]) {
      assert.include(disables(LaunchProfile.automation), feature)
      assert.include(disables(LaunchProfile.concurrent), feature)
      assert.notInclude(disables(LaunchProfile.stock), feature)
    }
  })

  it("keeps caller feature switches verbatim after the preset", () => {
    const caller = [
      "--enable-features=CDPScreenshotNewSurface",
      "--disable-features=Other",
      "--enable-features=Final"
    ] as const
    const args = Chromium.argsFor(
      { startupWindow: true, profile: "automation", args: [...caller] },
      "/tmp/profile",
      "pipe"
    )
    const presetDisable = LaunchProfile.automation.args.find((arg) => arg.startsWith("--disable-features="))
    assert.isDefined(presetDisable)
    const index = args.indexOf(caller[0])
    assert.isAtLeast(index, 0)
    assert.deepStrictEqual(args.slice(index, index + caller.length), [...caller])
    assert.strictEqual(args.filter((arg) => arg === "--enable-features=CDPScreenshotNewSurface").length, 1)
    const presetIndex = args.indexOf(presetDisable!)
    assert.isAtLeast(presetIndex, 0)
    assert.isBelow(presetIndex, index)
  })

  it("launches with a profile value's own arguments, in place of its name's", () => {
    const args = Chromium.argsFor(
      { startupWindow: true, profile: "automation", profileArgs: ["--custom"] },
      "/tmp/profile",
      "pipe"
    )
    assert.strictEqual(args[0], "--custom")
    for (const arg of LaunchProfile.automation.args) {
      assert.notInclude(args, arg)
    }
  })
})

describe("Diagnostics presets", () => {
  it("shows a URL's query values only locally", () => {
    const url = "https://user:secret@shop.example.com/cart?token=abc&id=1&id=2#top"
    assert.strictEqual(Spans.redactUrl(url, "local"), url)
    assert.strictEqual(
      Spans.redactUrl(url, "strict"),
      "https://shop.example.com/cart?token=REDACTED&id=REDACTED"
    )
    assert.strictEqual(Spans.redactUrl("not a url", "strict"), "REDACTED")
  })

  it("shows an endpoint with no // after its scheme only locally", () => {
    const endpoint = "user:secret@host/?token=abc"
    assert.strictEqual(Redaction.attribute("browser.endpoint", endpoint, "local"), endpoint)
    assert.strictEqual(Redaction.attribute("browser.endpoint", endpoint, "strict"), "REDACTED")
    assert.strictEqual(
      Redaction.attribute("browser.endpoint", "ws://user:secret@host/p?token=abc", "strict"),
      "ws://host/p?token=REDACTED"
    )
    assert.strictEqual(Redaction.attribute("url.full", "about:blank", "strict"), "about:blank")
  })

  it("describes rejected URLs by preset across authority, special, non-authority, and runtime inputs", () => {
    const authority = "https://reader:secret@shop.example.com/cart?token=abc#frag"
    assert.strictEqual(Redaction.describeUrl(authority, "local"), JSON.stringify(authority))
    assert.strictEqual(
      Redaction.describeUrl(authority, "strict"),
      JSON.stringify("https://shop.example.com/cart?token=REDACTED")
    )
    assert.strictEqual(Redaction.describeUrl("http://reader:secret@host:badport/", "strict"), "the URL")
    assert.strictEqual(
      Redaction.describeUrl("http://reader:secret@host:badport/", "strict", "the origin"),
      "the origin"
    )
    assert.strictEqual(Redaction.describeUrl("user:secret@host", "strict"), "the URL")
    assert.strictEqual(Redaction.describeUrl("data:text/plain,secret", "strict"), JSON.stringify("data:REDACTED"))
    assert.strictEqual(Redaction.describeUrl("data:///,secret", "strict"), JSON.stringify("data:REDACTED"))
    assert.strictEqual(Redaction.describeUrl("javascript:alert('secret')", "strict"), "the URL")
    assert.strictEqual(Redaction.describeUrl("javascript://user:secret@host/%0aalert(1)", "strict"), "the URL")
    assert.strictEqual(Redaction.describeUrl("about:blank?token=secret#frag", "strict"), JSON.stringify("about:blank"))
    assert.strictEqual(
      Redaction.describeUrl("about:srcdoc?token=secret#frag", "strict"),
      JSON.stringify("about:srcdoc")
    )
    assert.strictEqual(Redaction.describeUrl("about://user:secret@host/blank", "strict"), "the URL")
    assert.strictEqual(Redaction.describeUrl("about:config", "strict"), "the URL")
    assert.strictEqual(Redaction.describeUrl("blob:https://user:secret@host/uuid", "strict"), "the URL")
    assert.strictEqual(Redaction.describeUrl("view-source:https://user:secret@host/a?token=1", "strict"), "the URL")
    const runtimeUrl = new URL(authority)
    assert.strictEqual(Redaction.describeUrl(runtimeUrl, "strict"), "the URL")
    assert.strictEqual(Redaction.describeUrl(runtimeUrl, "local"), authority)
    const throwing = {
      toString(): string {
        throw new Error("secret")
      }
    }
    assert.strictEqual(Redaction.describeUrl(throwing, "strict"), "the URL")
    assert.strictEqual(Redaction.describeUrl(throwing, "local"), "[Unreadable]")
  })

  it("redacts route patterns and browser.route.pattern attributes across structured snapshots, authority strings, and opaque forms", () => {
    const parseable = "https://reader:secret@*.shop.example.com/api/**?token=abc#frag"
    const asString = (value: string): Redaction.RoutePattern => Redaction.makeRoutePattern({ _tag: "String", value })
    const asUrlPattern = (
      entries: ReadonlyArray<readonly [Redaction.PatternComponent, string]>
    ): Redaction.RoutePattern => Redaction.makeRoutePattern({ _tag: "URLPattern", entries })

    assert.strictEqual(Redaction.attribute("browser.route.pattern", parseable, "local"), parseable)
    assert.strictEqual(
      Redaction.attribute("browser.route.pattern", parseable, "strict"),
      "https://*.shop.example.com/api/**?token=REDACTED"
    )
    assert.strictEqual(
      Redaction.attribute("browser.route.pattern", asString(parseable), "strict"),
      "https://*.shop.example.com/api/**?token=REDACTED"
    )
    assert.strictEqual(
      Redaction.routePattern(asString("http://reader:secret@host/:id("), "strict"),
      "http://host/:id("
    )
    assert.strictEqual(Redaction.routePattern(asString("//reader:secret@host/api?token=abc"), "strict"), "REDACTED")
    assert.strictEqual(Redaction.routePattern(asString("/api?token=abc"), "strict"), "REDACTED")
    assert.strictEqual(Redaction.routePattern(asString("user:secret@host"), "strict"), "REDACTED")
    assert.strictEqual(
      Redaction.routePattern({ _tag: "RegExp", source: "reader:secret", flags: "i" }, "strict"),
      "REDACTED"
    )
    assert.strictEqual(
      Redaction.routePattern({ _tag: "RegExp", source: "reader:secret", flags: "i" }, "local"),
      "/reader:secret/i"
    )
    assert.strictEqual(Redaction.routePattern({ _tag: "Other", description: "[Unreadable]" }, "strict"), "REDACTED")
    assert.strictEqual(Redaction.routePattern({ _tag: "Other", description: "[Unreadable]" }, "local"), "[Unreadable]")
    assert.strictEqual(Redaction.routePattern(asString("data:text/plain,secret"), "strict"), "data:REDACTED")
    assert.strictEqual(Redaction.routePattern(asString("data:///,secret"), "strict"), "data:REDACTED")
    assert.strictEqual(Redaction.routePattern(asString("javascript:alert(1)"), "strict"), "REDACTED")
    assert.strictEqual(Redaction.routePattern(asString("about:blank?token=abc#frag"), "strict"), "about:blank")
    assert.strictEqual(Redaction.routePattern(asString("about://reader:secret@host/blank"), "strict"), "REDACTED")
    // A raw string resembling a displayed URLPattern is never parsed as a structured URLPattern object
    assert.strictEqual(
      Redaction.routePattern(asString(`URLPattern { protocol: "https", pathname: "/items" }`), "strict"),
      "REDACTED"
    )
    assert.strictEqual(
      Redaction.attribute("browser.route.pattern", `URLPattern { protocol: "https", pathname: "/items" }`, "strict"),
      "REDACTED"
    )

    assert.strictEqual(Redaction.routePattern(asUrlPattern([]), "strict"), "URLPattern {}")
    assert.strictEqual(
      Redaction.routePattern(
        asUrlPattern([
          ["protocol", "https"],
          ["username", "reader"],
          ["password", "secret"],
          ["hostname", "shop.example.com"],
          ["port", "443"],
          ["pathname", `/api/a, "b": "c"`],
          ["search", "token=abc"],
          ["hash", "frag"]
        ]),
        "strict"
      ),
      `URLPattern { protocol: "https", hostname: "shop.example.com", port: "443", pathname: "/api/a, \\"b\\": \\"c\\"", search: "REDACTED" }`
    )
    assert.strictEqual(
      Redaction.routePattern(asUrlPattern([["protocol", "data"], ["pathname", "text/plain,secret"]]), "strict"),
      `URLPattern { protocol: "data", pathname: "REDACTED" }`
    )
    assert.strictEqual(
      Redaction.routePattern(asUrlPattern([["protocol", "javascript"], ["pathname", "alert(1)"]]), "strict"),
      "REDACTED"
    )
    assert.strictEqual(
      Redaction.routePattern(
        asUrlPattern([
          ["protocol", "about"],
          ["pathname", "blank"],
          ["search", "token=abc"],
          ["hash", "frag"]
        ]),
        "strict"
      ),
      `URLPattern { protocol: "about", pathname: "blank", search: "REDACTED" }`
    )
    assert.strictEqual(
      Redaction.routePattern(asUrlPattern([["protocol", "about"], ["hostname", ""], ["pathname", "srcdoc"]]), "strict"),
      `URLPattern { protocol: "about", hostname: "", pathname: "srcdoc" }`
    )
    assert.strictEqual(
      Redaction.routePattern(
        asUrlPattern([["protocol", "about"], ["hostname", "host"], ["pathname", "blank"]]),
        "strict"
      ),
      "REDACTED"
    )
    assert.strictEqual(
      Redaction.routePattern(asUrlPattern([["protocol", "about"], ["pathname", "config"]]), "strict"),
      "REDACTED"
    )
    assert.strictEqual(
      Redaction.routePattern(asUrlPattern([["username", "reader"], ["password", "secret"]]), "strict"),
      "URLPattern {}"
    )
    for (
      const entries of [
        [["pathname", "sample-payload"]] as const,
        [["protocol", "data*"], ["pathname", "sample-payload"]] as const,
        [["protocol", "javascript*"], ["pathname", "sample-payload"]] as const,
        [["protocol", "blob"], ["pathname", "sample-payload"]] as const,
        [["protocol", "user"], ["pathname", "sample-payload"]] as const,
        [["protocol", "http*"], ["pathname", "sample-payload"]] as const
      ]
    ) {
      assert.strictEqual(Redaction.routePattern(asUrlPattern(entries), "strict"), "REDACTED")
    }
    const unbranded = { _tag: "URLPattern" }
    assert.strictEqual(Redaction.attribute("browser.route.pattern", unbranded, "strict"), unbranded)
    const { proxy, revoke } = Proxy.revocable({}, {})
    revoke()
    assert.strictEqual(Redaction.attribute("browser.route.pattern", proxy, "strict"), proxy)
  })

  it.effect("a caller's tagged operation attribute cannot be mistaken for an internal route snapshot", () =>
    Effect.gen(function*() {
      const result = yield* Effect.succeed(42).pipe(
        PublicOperation.named("user.step", { attributes: { "browser.route.pattern": { _tag: "URLPattern" } } })
      )
      assert.strictEqual(result, 42)
    }))

  it("shows an error whole only locally, and otherwise a redacted copy of all it holds", () => {
    const url = "http://user:secret@a.example/?token=abc"
    const inner = Object.assign(new Error(`refused ${url}`), { code: "ECONNREFUSED", port: 80, url })
    const outer = new AggregateError([inner, url], "fetch failed", { cause: inner })
    inner.cause = outer
    assert.strictEqual(Redaction.error(outer, "local"), outer)

    const copy = Redaction.error(outer, "strict") as AggregateError
    const cause = copy.cause as typeof inner
    assert.instanceOf(copy, Error)
    assert.strictEqual(copy.name, "AggregateError")
    assert.strictEqual(copy.message, "fetch failed")
    assert.strictEqual(cause.message, "refused http://a.example/?token=REDACTED")
    assert.deepStrictEqual(
      [cause.code, cause.port, cause.url],
      ["ECONNREFUSED", 80, "http://a.example/?token=REDACTED"]
    )
    assert.strictEqual(copy.errors[0], cause)
    assert.strictEqual(copy.errors[1], "http://a.example/?token=REDACTED")
    assert.strictEqual(cause.cause, copy, "the cycle ends at the copy")
    assert.notInclude(inspect(copy, { depth: null, showHidden: true }), "secret")
    assert.strictEqual(inner.url, url, "the original is unchanged")
  })

  describe("an error that can't all be read", () => {
    const url = "http://user:secret@a.example/?token=secret"
    const unreadable = (): never => {
      throw new Error(`Can't read ${url}`)
    }
    const strict = (error: unknown) => {
      const copy = Redaction.error(error, "strict") as Error & Record<string, unknown>
      assert.instanceOf(copy, Error)
      assert.notInclude(inspect(copy, { depth: null, showHidden: true }), "secret")
      return copy
    }

    it("keeps the rest when its message throws", () => {
      const error = Object.assign(new TypeError("x", { cause: new Error(`refused ${url}`) }), { code: "ECONNREFUSED" })
      const copy = strict(Object.defineProperty(error, "message", { get: unreadable }))
      assert.strictEqual(copy.message, "[Unreadable]")
      assert.deepStrictEqual([copy.name, copy.code], ["TypeError", "ECONNREFUSED"])
      assert.strictEqual((copy.cause as Error).message, "refused http://a.example/?token=REDACTED")
    })

    it("keeps the rest when a field, a string's conversion, or an item throws", () => {
      const tried = Object.defineProperty(["a", "b"], 0, { get: unreadable })
      const error = Object.assign(new Error("fetch failed"), {
        code: "ECONNREFUSED",
        tried,
        name: { toString: unreadable }
      })
      const copy = strict(Object.defineProperty(error, "address", { enumerable: true, get: unreadable }))
      assert.deepStrictEqual([copy.message, copy.name, copy.code], ["fetch failed", "[Unreadable]", "ECONNREFUSED"])
      assert.deepStrictEqual([copy.address, copy.tried], ["[Unreadable]", ["[Unreadable]", "b"]])
    })

    it("shows a fixed text for a Proxy whose traps throw", () => {
      const proxy = new Proxy(new Error(url), {
        get: unreadable,
        getOwnPropertyDescriptor: unreadable,
        getPrototypeOf: unreadable,
        has: unreadable,
        ownKeys: unreadable
      })
      assert.strictEqual(strict(proxy).message, "[Unreadable]")
      const copy = strict(new Error("fetch failed", { cause: proxy }))
      assert.deepStrictEqual([copy.message, copy.cause], ["fetch failed", "[Unreadable]"])
      const revoked = Proxy.revocable([], {})
      revoked.revoke()
      assert.strictEqual(strict(new Error("fetch failed", { cause: revoked.proxy })).cause, "[Unreadable]")
    })
  })

  it("shows the URLs inside a text the same way, up to the text's own punctuation", () => {
    const text =
      "Can't open 'WSS://user:secret@a.example/it's?token=x'y)z', then (GET http://b.example/?token=abc). Done"
    assert.strictEqual(Redaction.text(text, "local"), text)
    assert.strictEqual(
      Redaction.text(text, "strict"),
      "Can't open 'wss://a.example/it's?token=REDACTED', then (GET http://b.example/?token=REDACTED). Done"
    )
    assert.strictEqual(Redaction.text("no https://host:port/?token=abc", "strict"), "no REDACTED")
  })

  it.effect("is strict unless set", () =>
    Effect.gen(function*() {
      assert.strictEqual(yield* Diagnostics.CurrentPreset, "strict")
      assert.strictEqual(yield* Diagnostics.withPreset(Diagnostics.CurrentPreset, "local"), "local")
      assert.strictEqual(yield* Diagnostics.CurrentPreset.pipe(Diagnostics.withPreset("local")), "local")
    }))
})

describe("AriaRole", () => {
  it("knows the roles its type names", () => {
    assert.isTrue(AriaRole.all.has("button"))
    assert.isTrue(AriaRole.isAriaRole("treeitem"))
    assert.isFalse(AriaRole.isAriaRole("buton"))
    assert.isFalse(AriaRole.isAriaRole(1))
    assert.isTrue(AriaRole.isAriaRole("mark"))
  })

  it("lists in its type the roles in all", () => {
    const source = fs.readFileSync(new URL("../src/AriaRole.ts", import.meta.url), "utf8")
    const type = source.slice(source.indexOf("export type AriaRole ="), source.indexOf("| (string & {})"))
    assert.deepStrictEqual(Array.from(type.matchAll(/\| "([^"]+)"/g), (match) => match[1]), [...AriaRole.all])
  })

  it("gives the engine its roles", () => {
    assert.include(Engine.install, `${JSON.stringify([...AriaRole.all])})`)
  })
})

describe("FileInput.bytes", () => {
  it("is a file input", () => {
    assert.isTrue(FileInput.isFileInput(FileInput.bytes("a.txt", "text/plain", new Uint8Array([104, 105]))))
  })
})

describe("Spans", () => {
  it.effect("names each operation's span, attributes its target, and redacts its URL", () =>
    Effect.gen(function*() {
      const { spans, tracer } = recording()
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        yield* page.goto("https://shop.example.com/?q=shoes")
      })).pipe(
        Effect.provide(Browser.layerTest("")),
        Effect.withTracer(tracer),
        Effect.provideService(Browser.SpanNameGenerator, (operation) => `strider ${operation.name}`)
      )
      const goto = spans.find((span) => span.name === "strider Page.goto")
      assert.isDefined(goto, spans.map((span) => span.name).join(", "))
      assert.strictEqual(goto!.attributes.get("browser.operation"), "Page.goto")
      assert.strictEqual(goto!.attributes.get("url.full"), "https://shop.example.com/?q=REDACTED")
      assert.isString(goto!.attributes.get("browser.page.id"))
      assert.isDefined(spans.find((span) => span.name === "strider Browser.newPage"))
    }))

  it.effect("records a toolkit bad modifier as a Keyboard.press failure like a bad key", () =>
    Effect.gen(function*() {
      const { spans, tracer } = recording()
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const session = yield* ToolkitImpl.makeSession({
          context: page.context,
          secrets: {},
          capture: CapturePolicy.local
        })
        for (const key of ["NotAKey", "Ctrl+k"]) {
          const start = spans.length
          const last = yield* session.toolkit.handle("press", { page: "p1", key }).pipe(
            Effect.flatMap(Stream.runLast),
            Effect.map(Option.getOrThrow)
          )
          assert.isTrue(last.isFailure)
          const press = spans.slice(start).find((span) => span.attributes.get("browser.operation") === "Keyboard.press")
          assert.isDefined(press, `${key}: ${spans.slice(start).map((span) => span.name).join(", ")}`)
          assert.strictEqual(press!.attributes.get("error.type"), "KeyboardError.InvalidInput")
          assert.strictEqual(press!.attributes.get("browser.page.id"), page.id)
        }
      })).pipe(Effect.provide(Browser.layerTest("")), Effect.withTracer(tracer))
    }))

  it.effect("names a failed operation's error by its tag and its reason's", () =>
    Effect.gen(function*() {
      const { spans, tracer } = recording()
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        // Browser.layerTest has no DOM, so a read is Unsupported
        yield* page.locator("#missing").readText.pipe(Effect.ignore)
      })).pipe(Effect.provide(Browser.layerTest("")), Effect.withTracer(tracer))
      const read = spans.find((span) => span.name === "Locator.readText")
      assert.strictEqual(read?.attributes.get("error.type"), "LocatorError.Unsupported")
      assert.isFalse(spans.find((span) => span.name === "Browser.newPage")!.attributes.has("error.type"))
      assert.strictEqual(Spans.errorType({ _tag: "Timeout" }), "Timeout")
      assert.strictEqual(Spans.errorType(new Error("boom")), "_OTHER")
    }))

  it.effect("suppresses the spans a predicate picks, and shows URLs whole under the local preset", () =>
    Effect.gen(function*() {
      const { spans, tracer } = recording()
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        yield* page.goto("https://shop.example.com/?q=shoes")
      })).pipe(
        Effect.provide(Browser.layerTest("")),
        Effect.withTracer(tracer),
        Effect.provideService(Browser.TracerDisabledWhen, (operation) => operation.name === "Browser.newPage"),
        Diagnostics.withPreset("local")
      )
      assert.isUndefined(spans.find((span) => span.name === "Browser.newPage"))
      const goto = spans.find((span) => span.name === "Page.goto")
      assert.strictEqual(goto?.attributes.get("url.full"), "https://shop.example.com/?q=shoes")
    }))
})

describe("Browser.layerTest", () => {
  it("fails at once on a step it can't read, naming where", () => {
    assert.throws(() => Fake.parse("--resp(cart)--wat"), /"wat" at 14/)
    assert.throws(() => Fake.parse("dialog(popup)"), /isn't alert, confirm, prompt, or beforeunload/)
    assert.deepStrictEqual(Fake.parse(" - | ").map((step) => step._tag), ["Tick", "Close"])
  })

  it.effect("plays the first page's timeline on Effect's clock", () =>
    Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const cart = yield* NetworkResponse.next(page, { url: "https://example.test/cart" })
      const navigation = yield* PageNavigation.next(page, { waitUntil: "load" })
      yield* TestClock.adjust("20 millis")
      const response = yield* cart
      assert.strictEqual(response.status, 200)
      assert.strictEqual((yield* page.status)._tag, "Open")
      yield* TestClock.adjust("40 millis")
      const committed = yield* navigation
      assert.strictEqual(committed._tag, "Committed")
      assert.strictEqual(committed.url, "https://example.test/")
      yield* TestClock.adjust("20 millis")
      const reason = yield* page.closed
      assert.deepStrictEqual(reason, new Target.PageClosed({ by: "script" }))
    })).pipe(Effect.provide(Browser.layerTest("--resp(cart)--commit--load--|"))))

  it.effect("opens a timeline's dialogs and popups, decided and reported as a browser's are", () =>
    Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const handler = yield* Dialog.handle(page, Dialog.dismissAll)
      const popups = yield* Popup.next(page)
      // The dialog opens a tick in: a handler decides what opens after it is registered
      yield* TestClock.adjust("10 millis")
      assert.strictEqual(yield* handler.handled, 1)
      assert.strictEqual((yield* Dialog.history(page)).entries[0]?._tag, "Confirm")
      yield* TestClock.adjust("10 millis")
      const popup = yield* popups
      assert.strictEqual((yield* popup.status)._tag, "Open")
      yield* TestClock.adjust("10 millis")
      assert.deepStrictEqual(yield* page.closed, new Target.PageCrashed({}))
    })).pipe(Effect.provide(Browser.layerTest("-dialog(confirm)-popup-crash"))))

  it.effect("reports a beforeunload dialog with its message", () =>
    Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const handler = yield* Dialog.handle(page, Dialog.acceptAll)
      yield* TestClock.adjust("10 millis")
      assert.strictEqual(yield* handler.handled, 1)
      const [dialog] = (yield* Dialog.history(page)).entries
      assert.deepStrictEqual(dialog && { _tag: dialog._tag, message: dialog.message }, {
        _tag: "BeforeUnload",
        message: ""
      })
    })).pipe(Effect.provide(Browser.layerTest("-dialog(beforeunload)"))))

  it.effect("has no DOM: the engine is unsupported", () =>
    Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const error = yield* page.title.pipe(Effect.flip)
      assert(error._tag === "PageError", String(error))
      assert.strictEqual(error.reason._tag, "Unsupported")
      const browser = yield* Browser.Browser
      assert.strictEqual(browser.info.protocol, "fake")
    })).pipe(Effect.provide(Browser.layerTest(""))))
})

/** A fresh directory for a test's files. */
const directory = () => fs.mkdtempSync(path.join(os.tmpdir(), "strider-recordings-"))

/** A zip's entries, as text. */
const unzip = (file: string) =>
  Stream.make(new Uint8Array(fs.readFileSync(file))).pipe(
    Stream.pipeThroughChannel(Zip.decode()),
    Stream.mapEffect((entry) =>
      Stream.mkString(Stream.decodeText(entry.body)).pipe(Effect.map((text) => [entry.header.path, text] as const))
    ),
    Stream.runCollect,
    Effect.map((entries) => new Map(entries))
  )

describe("Recordings", () => {
  it.effect("records a HAR of the timeline's responses, with the library's timings", () =>
    Effect.gen(function*() {
      // The directories on the way don't exist yet: the export creates them
      const out = path.join(directory(), "test-results", "cart", "cart.har")
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const har = yield* Har.record(page, { content: "embed" })
        yield* TestClock.adjust("20 millis")
        yield* har.entries.waitFor((count) => count === 1)
        assert.strictEqual(yield* har.exportHar(out), out)
      })).pipe(Effect.provide(Browser.layerTest("--resp(cart)--")))
      const { log } = JSON.parse(fs.readFileSync(out, "utf8"))
      assert.strictEqual(log.version, "1.2")
      assert.strictEqual(log.entries.length, 1)
      const [entry] = log.entries
      assert.strictEqual(entry.request.url, "https://example.test/cart")
      assert.deepInclude(entry.response, { status: 200, statusText: "OK", httpVersion: "http/1.1" })
      assert.deepInclude(entry.timings, { blocked: -1, dns: -1, connect: -1, ssl: -1, send: 0 })
      assert.isAtLeast(entry.timings.wait, 0)
      assert.strictEqual(entry.response.content.text, "")
      assert.isUndefined(entry._incomplete)
      assert.strictEqual(entry._resourceType, "fetch")
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("writes an attached HAR's bodies into resourcesDir, named relative to the HAR", () =>
    Effect.gen(function*() {
      const root = directory()
      const out = path.join(root, "cart.har")
      const resources = path.join(root, "bodies", "cart")
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const har = yield* Har.record(page, { content: "attach", resourcesDir: resources })
        yield* TestClock.adjust("20 millis")
        yield* har.entries.waitFor((count) => count === 1)
        yield* har.exportHar(out)
        // A resourcesDir outside the HAR's directory couldn't be replayed, so it is refused
        const outside = yield* Effect.flip(har.exportHar(path.join(root, "nested", "cart.har")))
        assert.strictEqual(outside.reason._tag, "WriteFailed")
        assert.include(outside.message, resources)
      })).pipe(Effect.provide(Browser.layerTest("--resp(cart)--")))
      // The HAR is plain JSON, not a zip
      const { log } = JSON.parse(fs.readFileSync(out, "utf8"))
      const file: string = log.entries[0].response.content._file
      assert.match(file, /^bodies\/cart\/[^/]+$/)
      assert.isTrue(fs.existsSync(path.join(root, file)))
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("validates the HAR before writing attached body files", () =>
    Effect.gen(function*() {
      const root = directory()
      const out = path.join(root, "cart.har")
      const resources = path.join(root, "bodies")
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        // Invalid adapter metadata makes the generated log fail its schema.
        const info = Handles.target(page).behind.runtime.model.adapter.info
        Object.defineProperty(info, "version", { value: undefined, configurable: true })
        const har = yield* Har.record(page, { content: "attach", resourcesDir: resources })
        yield* TestClock.adjust("20 millis")
        yield* har.entries.waitFor((count) => count === 1)
        const error = yield* Effect.flip(har.exportHar(out))
        assert.strictEqual(error.reason._tag, "WriteFailed")
        assert.include(error.message, "The HAR couldn't be encoded")
        assert.isFalse(fs.existsSync(resources), "schema failure must precede body-file writes")
        assert.isFalse(fs.existsSync(out))
      })).pipe(Effect.provide(Browser.layerTest("--resp(cart)--")))
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("refuses resourcesDir that is a symlink outside the HAR directory", () =>
    Effect.gen(function*() {
      const root = directory()
      const outside = directory()
      const resources = path.join(root, "bodies")
      fs.symlinkSync(outside, resources, "dir")
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const har = yield* Har.record(page, { content: "attach", resourcesDir: resources })
        yield* TestClock.adjust("20 millis")
        yield* har.entries.waitFor((count) => count === 1)
        const error = yield* Effect.flip(har.exportHar(path.join(root, "cart.har")))
        assert.strictEqual(error.reason._tag, "WriteFailed")
        assert.deepStrictEqual(fs.readdirSync(outside), [])
      })).pipe(Effect.provide(Browser.layerTest("--resp(cart)--")))
    }).pipe(Effect.provide(NodeServices.layer)))

  // On POSIX a backslash is an ordinary filename character, so the HAR's directory is the one before its last slash
  it.effect.skipIf(process.platform === "win32")(
    "accepts resourcesDir beside a HAR whose POSIX filename holds a literal backslash",
    () =>
      Effect.gen(function*() {
        const root = directory()
        const out = path.join(root, "x\\y.har")
        const resources = path.join(root, "bodies")
        yield* Effect.scoped(Effect.gen(function*() {
          const page = yield* Browser.newPage()
          const har = yield* Har.record(page, { content: "attach", resourcesDir: resources })
          yield* TestClock.adjust("20 millis")
          yield* har.entries.waitFor((count) => count === 1)
          assert.strictEqual(yield* har.exportHar(out), out)
        })).pipe(Effect.provide(Browser.layerTest("--resp(cart)--")))
        const { log } = JSON.parse(fs.readFileSync(out, "utf8"))
        const file: string = log.entries[0].response.content._file
        assert.match(file, /^bodies\/[^/]+$/)
        assert.isTrue(fs.existsSync(path.join(root, file)))
      }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("refuses an attached body symlink whose outside target does not exist yet", () =>
    Effect.gen(function*() {
      const root = directory()
      const out = path.join(root, "cart.har")
      const outside = path.join(directory(), "new-body.txt")
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const har = yield* Har.record(page, { content: "attach", resourcesDir: path.join(root, "bodies") })
        yield* TestClock.adjust("20 millis")
        yield* har.entries.waitFor((count) => count === 1)
        yield* har.exportHar(out)
        const { log } = JSON.parse(fs.readFileSync(out, "utf8"))
        const body = path.join(root, log.entries[0].response.content._file)
        fs.unlinkSync(body)
        fs.symlinkSync(outside, body)
        const result = yield* har.exportHar(out).pipe(Effect.exit)
        assert.isFalse(fs.existsSync(outside), "export must not create the dangling link's outside target")
        assert.strictEqual(result._tag, "Failure")
      })).pipe(Effect.provide(Browser.layerTest("--resp(cart)--")))
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("refuses resourcesDir unless bodies are attached", () =>
    Effect.gen(function*() {
      for (const content of ["embed", "omit"] as const) {
        const error = yield* Effect.scoped(Effect.gen(function*() {
          const page = yield* Browser.newPage()
          return yield* Effect.flip(Har.record(page, { content, resourcesDir: directory() }))
        })).pipe(Effect.provide(Browser.layerTest("")))
        assert.strictEqual(error._tag, "HarError")
        assert.strictEqual(error._tag === "HarError" ? error.reason._tag : "", "InvalidInput")
      }
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("exports expectation evidence in the viewer's error message", () =>
    Effect.gen(function*() {
      const out = path.join(directory(), "expectation.zip")
      const first = Operation.observed(false)
      const last = Operation.observed({ text: "Loading", count: 2 })
      const details = {
        subject: "cart",
        condition: "to be visible",
        last: Option.some(last),
        history: [first, last],
        elapsed: Duration.millis(125),
        checks: { count: 3, triggeredBy: ["initial", "change"] as const },
        nearest: Option.some("- button \"Cart\""),
        suggestions: ["getByRole(\"button\", { name: \"Cart\" })"],
        diagnostics: Operation.diagnostics("OP-test" as Diagnostics.OperationId)
      }
      const circular: { self?: unknown } = {}
      circular.self = circular
      const unprintable = {
        toJSON() {
          throw new Error("cannot encode")
        },
        toString() {
          throw new Error("cannot display")
        }
      }
      const errors = [
        new Expect.ExpectationFailed(details),
        new Expect.ExpectationFailed({
          ...details,
          last: Option.none(),
          history: [],
          nearest: Option.none(),
          suggestions: [],
          checks: { count: 0, triggeredBy: [] }
        }),
        new Expect.ExpectationFailed({
          ...details,
          last: Option.some(Operation.observed(circular)),
          history: [
            Operation.observed(1n),
            Operation.observed(undefined),
            Operation.observed(circular),
            Operation.observed(unprintable),
            Operation.observed(Redacted.make("wrapped-secret"))
          ]
        }),
        new Error("ordinary failure")
      ]
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const trace = yield* Trace.record(page)
        for (const error of errors) {
          const result = yield* Recorders.observe(
            "Expect.test",
            { "browser.page.id": page.id },
            false,
            Effect.fail(error)
          ).pipe(Effect.flip)
          assert.strictEqual(result, error)
        }
        yield* trace.exportTrace(out)
      })).pipe(Effect.provide(Browser.layerTest("")))
      const files = yield* unzip(out)
      const failures = files.get("trace.trace")!.trim().split("\n").map((line) => JSON.parse(line))
        .filter((event) => event.type === "after" && event.error).map((event) => event.error)
      assert.strictEqual(failures.length, 4)
      assert.strictEqual(failures[0].name, "ExpectationFailed")
      for (
        const evidence of [
          "Expected cart to be visible",
          "Last observed:",
          "Loading",
          "History:",
          "false",
          "Checks: 3 (initial, change)",
          "Elapsed: 125 ms",
          "Nearest match:\n- button \"Cart\"",
          "Suggestions:\ngetByRole(\"button\", { name: \"Cart\" })"
        ]
      ) assert.include(failures[0].message, evidence)
      assert.include(failures[1].message, "Checks: 0")
      for (const absent of ["Last observed:", "History:", "Nearest match:", "Suggestions:"]) {
        assert.notInclude(failures[1].message, absent)
      }
      assert.include(failures[2].message, "History:")
      assert.include(failures[2].message, "undefined")
      assert.include(failures[2].message, "1")
      assert.include(failures[2].message, "[Unprintable observed value]")
      assert.notInclude(files.get("trace.trace")!, "wrapped-secret")
      assert.deepStrictEqual(failures[3], { name: "Error", message: "ordinary failure" })
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("projects locator handler failures into trace messages without serializing original callback data", () =>
    Effect.gen(function*() {
      const out = path.join(directory(), "handler-error.zip")
      const original: { message: string; custom: string; self?: unknown } = {
        message: "dismiss callback failed",
        custom: "private-custom-payload"
      }
      original.self = original
      const handlerFailure = new Reason.LocatorHandlerFailed({
        error: original,
        trigger: "#overlay",
        hint: original.message
      })
      const error = new Expect.ExpectationFailed({
        subject: "cart",
        condition: "to be visible",
        handlerFailure,
        last: Option.none(),
        history: [],
        elapsed: Duration.millis(1),
        checks: { count: 1, triggeredBy: ["initial"] },
        nearest: Option.none(),
        suggestions: [],
        diagnostics: Operation.diagnostics("OP-handler" as Diagnostics.OperationId)
      })
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const trace = yield* Trace.record(page)
        const received = yield* Recorders.observe(
          "Expect.toBeVisible",
          { "browser.page.id": page.id },
          false,
          Effect.fail(error)
        ).pipe(Effect.flip)
        assert.strictEqual(received, error)
        assert.strictEqual(error.handlerFailure!.error, original)
        yield* trace.exportTrace(out)
      })).pipe(Effect.provide(Browser.layerTest("")))
      const content = (yield* unzip(out)).get("trace.trace")!
      assert.include(content, "dismiss callback failed")
      assert.include(content, "#overlay")
      assert.notInclude(content, "private-custom-payload")
      assert.strictEqual(original.self, original)
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("strips classified value evidence from exported expectation errors", () =>
    Effect.gen(function*() {
      const out = path.join(directory(), "value.zip")
      const value = Operation.observed("typed-password-secret")
      const error = new Expect.ExpectationFailed({
        subject: "getByLabel(\"Password\")",
        condition: "to have the value \"expected-password-secret\"",
        last: Option.some(value),
        history: [value],
        elapsed: Duration.millis(100),
        checks: { count: 1, triggeredBy: ["initial"] },
        nearest: Option.none(),
        suggestions: [],
        diagnostics: Operation.diagnostics("OP-test" as Diagnostics.OperationId)
      })
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const trace = yield* Trace.record(page)
        const result = yield* Recorders.observe(
          "Expect.toHaveValue",
          { "browser.page.id": page.id },
          false,
          Effect.fail(error)
        ).pipe(Effect.flip)
        assert.strictEqual(result, error)
        for (const preset of ["strict", "local"] as const) {
          yield* trace.exportTrace(out).pipe(Diagnostics.withPreset(preset))
          const content = (yield* unzip(out)).get("trace.trace")!
          assert.notInclude(content, "typed-password-secret")
          assert.notInclude(content, "expected-password-secret")
          assert.include(content, "Last observed: REDACTED")
        }
        assert.include(error.message, "expected-password-secret")
        assert.deepStrictEqual(error.last, Option.some(value))
      })).pipe(Effect.provide(Browser.layerTest("")))
    }).pipe(Effect.provide(NodeServices.layer)))

  for (
    const [matcher, condition, observed, secrets] of [
      [
        "toHaveValues",
        "to have the values [\"expected-password-secret\"]",
        ["typed-password-secret"],
        ["expected-password-secret", "typed-password-secret"]
      ],
      ["toHaveValue", "to have the value \"expected-password-secret\"", "typed-password-secret", [
        "expected-password-secret",
        "typed-password-secret"
      ]],
      [
        "toHaveURL",
        "to have the URL \"https://user:password@example.test/done?token=expected-secret#expected-fragment\"",
        "https://user:password@example.test/start?token=observed-secret#observed-fragment",
        ["user:", "password@", "expected-secret", "observed-secret", "expected-fragment", "observed-fragment"]
      ],
      ["toHaveTitle", "to have the title \"expected-title-secret\"", "observed-title-secret", [
        "expected-title-secret",
        "observed-title-secret"
      ]]
    ] as const
  ) {
    for (const delivered of [true, false]) {
      it.effect(`keeps ${matcher} classification with ${delivered ? "delivered" : "empty"} history through enclosing operations and rethrows`, () =>
        Effect.gen(function*() {
          const out = path.join(directory(), "enclosing.zip")
          const value = Operation.observed(observed)
          const error = new Expect.ExpectationFailed({
            subject: "subject",
            condition,
            last: delivered ? Option.some(value) : Option.none(),
            history: delivered ? [value] : [],
            elapsed: Duration.millis(100),
            checks: { count: 1, triggeredBy: ["initial"] },
            nearest: Option.none(),
            suggestions: [],
            diagnostics: Operation.diagnostics("OP-test" as Diagnostics.OperationId)
          })
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* Browser.newPage()
            const trace = yield* Trace.record(page)
            const attributes = { "browser.page.id": page.id }
            const caught = yield* Recorders.observe(`Expect.${matcher}`, attributes, false, Effect.fail(error)).pipe(
              PublicOperation.named("checkout", { attributes }),
              Effect.flip
            )
            assert.strictEqual(caught, error)
            yield* trace.remove
            // The originating recording has stopped; classification follows the same error into a new one.
            const later = yield* Trace.record(page)
            const rethrown = yield* Effect.fail(caught).pipe(
              PublicOperation.named(matcher === "toHaveURL" ? "Expect.toHaveValue" : "Expect.toHaveURL", {
                attributes
              }),
              Effect.flip
            )
            assert.strictEqual(rethrown, error)
            for (const [index, preset] of (["strict", "local", "strict"] as const).entries()) {
              for (const [recording, count] of [[trace, 2], [later, 1]] as const) {
                yield* recording.exportTrace(`${out}-${index}-${count}`).pipe(Diagnostics.withPreset(preset))
                const content = (yield* unzip(`${out}-${index}-${count}`)).get("trace.trace")!
                const failures = content.trim().split("\n").map((line) => JSON.parse(line))
                  .filter((event) => event.type === "after" && event.error).map((event) => event.error)
                assert.strictEqual(failures.length, count)
                assert.isTrue(failures.every((failure) => failure.message === failures[0].message))
                assert.strictEqual(failures[0].name, "ExpectationFailed")
                if (delivered) {
                  assert.include(failures[0].message, "Last observed:")
                  assert.include(failures[0].message, "History:")
                } else {
                  assert.notInclude(failures[0].message, "Last observed:")
                  assert.notInclude(failures[0].message, "History:")
                }
                if (matcher !== "toHaveURL") {
                  const hidden = (matcher === "toHaveValue" || matcher === "toHaveValues") || preset === "strict"
                  const expectedCondition = hidden
                    ? (matcher === "toHaveValue" || matcher === "toHaveValues")
                      ? "to have the value REDACTED"
                      : "to have the title REDACTED"
                    : condition
                  const expectedValue = hidden ? "REDACTED" : observed
                  assert.strictEqual(
                    failures[0].message,
                    [
                      `Expected subject ${expectedCondition}`,
                      ...(delivered ? [`Last observed: ${expectedValue}`, "History:", `  ${expectedValue}`] : []),
                      "Checks: 1 (initial)",
                      "Elapsed: 100 ms"
                    ].join("\n")
                  )
                }
                for (const secret of secrets) {
                  if ((matcher === "toHaveValue" || matcher === "toHaveValues") || preset === "strict") {
                    assert.notInclude(content, secret)
                  } else if (delivered || condition.includes(secret)) assert.include(failures[0].message, secret)
                  else assert.notInclude(content, secret)
                }
              }
            }
          })).pipe(Effect.provide(Browser.layerTest("")))
        }).pipe(Effect.provide(NodeServices.layer)))
    }
  }

  it.effect("keeps a real URL failure classified when caught before recording and rethrown", () =>
    Effect.gen(function*() {
      const out = path.join(directory(), "real-rethrow.zip")
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const pending = yield* page.pipe(
          Expect.toHaveURL("https://example.test/done?token=expected-secret#fragment-secret"),
          Deadline.within("100 millis"),
          Effect.flip,
          Effect.forkChild
        )
        yield* TestClock.adjust("2 seconds")
        const caught = yield* Fiber.join(pending)
        assert(Expect.isExpectationFailed(caught), String(caught))
        const trace = yield* Trace.record(page)
        const rethrown = yield* Effect.fail(caught).pipe(
          PublicOperation.named("checkout", { attributes: { "browser.page.id": page.id } }),
          Effect.flip
        )
        assert.strictEqual(rethrown, caught)
        for (const preset of ["strict", "local", "strict"] as const) {
          yield* trace.exportTrace(out).pipe(Diagnostics.withPreset(preset))
          const content = (yield* unzip(out)).get("trace.trace")!
          if (preset === "strict") {
            assert.notInclude(content, "expected-secret")
            assert.notInclude(content, "fragment-secret")
          } else assert.include(content, "expected-secret#fragment-secret")
        }
      })).pipe(Effect.provide(Browser.layerTest("")))
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("hides title evidence only under strict and URL regexps under strict", () =>
    Effect.gen(function*() {
      const out = path.join(directory(), "classified.zip")
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const trace = yield* Trace.record(page)
        for (
          const [name, condition] of [
            ["Expect.toHaveTitle", "to have the title \"expected-title-secret\""],
            ["Expect.toHaveURL", "to have the URL /expected-regexp-secret/"]
          ]
        ) {
          const value = Operation.observed("observed-title-secret")
          const error = new Expect.ExpectationFailed({
            subject: `page ${page.id}`,
            condition: condition!,
            last: Option.some(value),
            history: [value],
            elapsed: Duration.millis(1.703511),
            checks: { count: 1, triggeredBy: ["initial"] },
            nearest: Option.none(),
            suggestions: [],
            diagnostics: Operation.diagnostics("OP-test" as Diagnostics.OperationId)
          })
          yield* Recorders.observe(name!, { "browser.page.id": page.id }, false, Effect.fail(error)).pipe(Effect.flip)
        }
        for (const preset of ["strict", "local"] as const) {
          yield* trace.exportTrace(out).pipe(Diagnostics.withPreset(preset))
          const content = (yield* unzip(out)).get("trace.trace")!
          for (const secret of ["expected-title-secret", "observed-title-secret", "expected-regexp-secret"]) {
            if (preset === "strict") assert.notInclude(content, secret)
            else assert.include(content, secret)
          }
          assert.include(content, "Elapsed: 2 ms")
        }
      })).pipe(Effect.provide(Browser.layerTest("")))
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("records a failed URL expectation as a step of the page's trace", () =>
    Effect.gen(function*() {
      const out = path.join(directory(), "url-expectation.zip")
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const trace = yield* Trace.record(page)
        yield* page.goto("https://shop.example.com/account?token=secret-token")
        const pending = yield* page.pipe(
          Expect.toHaveURL("https://shop.example.com/done"),
          Deadline.within("100 millis"),
          Effect.flip,
          Effect.forkChild
        )
        yield* TestClock.adjust("2 seconds")
        const error = yield* Fiber.join(pending)
        assert(Expect.isExpectationFailed(error), String(error))
        yield* trace.exportTrace(out)
      })).pipe(Effect.provide(Browser.layerTest("")))
      const files = yield* unzip(out)
      const failures = files.get("trace.trace")!.trim().split("\n").map((line) => JSON.parse(line))
        .filter((event) => event.type === "after" && event.error).map((event) => event.error)
      // The page's URL expectation is a step of the page's trace, as its locator expectations are
      const failure = failures.find((error) => error.name === "ExpectationFailed")
      assert.isDefined(failure, JSON.stringify(failures))
    }).pipe(Effect.provide(NodeServices.layer)))

  for (const loadState of [false, true]) {
    it.effect(`redacts observed URLs in an exported expectation message under the strict preset (load state: ${loadState})`, () =>
      Effect.gen(function*() {
        const folder = directory()
        const actual =
          "https://observed-user:observed-password@shop.example.com/account?token=secret-token#observed-fragment"
        const expected =
          "https://expected-user:expected-password@shop.example.com/done?token=expected-token#expected-fragment"
        const observedURL = (url: string) => loadState ? { url, readiness: "loading" } : url
        const suffix = loadState ? " once its document is loaded" : ""
        const earlier = Operation.observed(
          observedURL("https://shop.example.com/start?token=earlier-token#earlier-fragment")
        )
        const url = Operation.observed(observedURL(actual))
        const error = new Expect.ExpectationFailed({
          subject: "page N1",
          condition: `to have the URL ${JSON.stringify(expected)}${suffix}`,
          last: Option.some(url),
          history: [earlier, url],
          elapsed: Duration.millis(100),
          checks: { count: 2, triggeredBy: ["initial", "change"] },
          nearest: Option.none(),
          suggestions: [],
          diagnostics: Operation.diagnostics("OP-test" as Diagnostics.OperationId)
        })
        yield* Effect.scoped(Effect.gen(function*() {
          const page = yield* Browser.newPage()
          const trace = yield* Trace.record(page)
          const original = yield* Recorders.observe(
            "Expect.toHaveURL",
            { "browser.page.id": page.id },
            false,
            Effect.fail(error)
          ).pipe(Effect.flip)
          assert.strictEqual(original, error)
          for (const [index, preset] of (["strict", "local", "strict"] as const).entries()) {
            const out = path.join(folder, `${index}.zip`)
            yield* trace.exportTrace(out).pipe(Diagnostics.withPreset(preset))
            const files = yield* unzip(out)
            const content = files.get("trace.trace")!
            const failure = content.trim().split("\n").map((line) => JSON.parse(line))
              .find((event) => event.type === "after" && event.error)?.error
            if (loadState) {
              assert.include(failure.message, "once its document is loaded")
              assert.include(failure.message, "loading")
            }
            if (preset === "local") {
              assert.include(failure.message, actual)
              assert.include(failure.message, expected)
              assert.include(failure.message, "earlier-token#earlier-fragment")
            } else {
              assert.include(failure.message, "https://shop.example.com/account?token=REDACTED")
              assert.include(failure.message, "https://shop.example.com/done?token=REDACTED")
              assert.include(failure.message, "https://shop.example.com/start?token=REDACTED")
              for (
                const secret of [
                  "secret-token",
                  "expected-token",
                  "earlier-token",
                  "observed-user",
                  "observed-password",
                  "expected-user",
                  "expected-password",
                  "observed-fragment",
                  "expected-fragment",
                  "earlier-fragment"
                ]
              ) assert.notInclude(content, secret)
            }
          }
          assert.deepStrictEqual(error.last, Option.some(url))
          assert.strictEqual(error.condition, `to have the URL ${JSON.stringify(expected)}${suffix}`)
        })).pipe(Effect.provide(Browser.layerTest("")))
      }).pipe(Effect.provide(NodeServices.layer)))
  }

  it.effect("records a trace whose steps nest in the caller's spans", () =>
    Effect.gen(function*() {
      const out = path.join(directory(), "test-results", "trace.zip")
      const checkout = Effect.fn("checkout")(function*(page: Page.Page) {
        yield* page.goto("https://example.test/cart")
        yield* Effect.ignore(page.title)
      })
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const trace = yield* Trace.record(page)
        yield* checkout(page)
        yield* trace.exportTrace(out)
      })).pipe(Effect.provide(Browser.layerTest("")))
      const files = yield* unzip(out)
      const events = files.get("trace.trace")!.trim().split("\n").map((line) => JSON.parse(line))
      assert.deepInclude(events[0], { version: 9, type: "context-options", origin: "library", browserName: "fake" })
      const before = events.filter((event) => event.type === "before")
      const group = before.find((event) => event.title === "checkout")
      const goto = before.find((event) => event.title === "Page.goto")
      assert.isDefined(group)
      assert.deepInclude(goto, { class: "Page", method: "goto", parentId: group.callId })
      assert.strictEqual(goto.params["url.full"], "https://example.test/cart")
      const title = before.find((event) => event.title === "Page.title")
      const failed = events.find((event) => event.type === "after" && event.callId === title.callId)
      assert.strictEqual(failed.error.name, "PageError")
      const groupEnd = events.find((event) => event.type === "after" && event.callId === group.callId)
      assert.isAtLeast(groupEnd.endTime, group.startTime)
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("records the emulation a context was created with in the trace's header, without its headers", () =>
    Effect.gen(function*() {
      const emulated = path.join(directory(), "test-results", "emulated.zip")
      const plain = path.join(directory(), "test-results", "plain.zip")
      yield* Effect.scoped(Effect.gen(function*() {
        const context = yield* Browser.newContext({
          emulation: {
            viewport: { width: 500, height: 600, deviceScaleFactor: 2, mobile: false },
            userAgent: "custom-ua",
            extraHTTPHeaders: { "x-secret": "secret-header" }
          }
        })
        const page = yield* context.newPage
        const trace = yield* Trace.record(page)
        yield* trace.exportTrace(emulated)
        const other = yield* Browser.newContext()
        const recorded = yield* Trace.record(other)
        yield* recorded.exportTrace(plain)
      })).pipe(Effect.provide(Browser.layerTest("")))
      const files = yield* unzip(emulated)
      const header = JSON.parse(files.get("trace.trace")!.split("\n")[0]!)
      assert.deepStrictEqual(header.options, {
        viewport: { width: 500, height: 600 },
        deviceScaleFactor: 2,
        isMobile: false,
        userAgent: "custom-ua"
      })
      for (const [name, content] of files) assert.notInclude(content, "secret-header", name)
      const other = JSON.parse((yield* unzip(plain)).get("trace.trace")!.split("\n")[0]!)
      assert.deepStrictEqual(other.options, {})
    }).pipe(Effect.provide(NodeServices.layer)))
})

describe("BrowserToolkit", () => {
  it("defines its tools, each returning failures as data", () => {
    const names = Object.keys(BrowserToolkit.toolkit.tools).sort()
    assert.deepStrictEqual(names, [
      "await",
      "back",
      "click",
      "control",
      "dialog",
      "expect",
      "fill",
      "find",
      "goto",
      "history",
      "newPage",
      "next",
      "pages",
      "press",
      "release",
      "route",
      "screenshot",
      "scroll",
      "select",
      "snapshot",
      "tabs"
    ])
    for (const tool of Object.values(BrowserToolkit.toolkit.tools)) assert.strictEqual(tool.failureMode, "return")
  })

  it.effect("puts in a secret for its own name alone, and sends any other text between % signs as written", () =>
    Effect.scoped(Effect.gen(function*() {
      const first = yield* Browser.newPage()
      const tools = yield* BrowserToolkit.make({
        context: first.context,
        secrets: { token: Redacted.make("abc%hidden%") },
        capture: CapturePolicy.local
      })
      const call = (name: BrowserToolkit.ToolName, params: Record<string, unknown>) =>
        Effect.flatMap(tools.handle(name, params as never), Stream.runLast).pipe(
          Effect.map((last) => Option.getOrThrow(last).result as any)
        )
      // A URL's percent-escapes are its own, not secrets
      const opened = yield* call("newPage", { name: "shop", url: "https://example.test/caf%C3%A9" })
      assert.deepStrictEqual(opened.outcome, { page: "shop", url: "https://example.test/caf%C3%A9" })
      assert.notInclude(opened.sinceLast.join("\n"), "names no secret")
      // A mistyped name is sent as written too; the result shows the secret's value as its name again
      const url = "https://example.test/caf%C3%A9?token=%token%&typo=%tokn%"
      const went = yield* call("goto", { page: "shop", url })
      assert.deepStrictEqual(went.outcome, { url })
      assert.include(went.sinceLast.join("\n"), "%tokn% names no secret")
      assert.include(went.sinceLast.join("\n"), "Did you mean %token%?")
      assert.notInclude(went.sinceLast.join("\n"), "abc")
      assert.notInclude(went.sinceLast.join("\n"), "%hidden% names no secret")
      const shop = (yield* first.context.pages).find((page) => page.id !== first.id)!
      assert.strictEqual(yield* shop.url, "https://example.test/caf%C3%A9?token=abc%hidden%&typo=%tokn%")
      const real = yield* call("goto", { page: "shop", url: "https://example.test/?token=%token%" })
      assert.notInclude(real.sinceLast.join("\n"), "names no secret")
    })).pipe(Effect.provide(Browser.layerTest(""))))

  it.effect("keeps typed tool failures and redaction while diagnosing original inputs", () =>
    Effect.scoped(Effect.gen(function*() {
      const first = yield* Browser.newPage()
      const tools = yield* BrowserToolkit.make({
        context: first.context,
        secrets: { password: Redacted.make("private-secret"), token: Redacted.make("other-secret%hidden%") },
        capture: CapturePolicy.local
      })
      const last = yield* tools.handle("goto", {
        page: "private-secret",
        url: "https://example.test/?real=%password%-%token%&typo=%pasword%&again=%pasword%"
      }).pipe(Effect.flatMap(Stream.runLast), Effect.map(Option.getOrThrow))
      assert.isTrue(last.isFailure)
      const failure = last.result as BrowserToolkit.ToolFailure
      assert.strictEqual(failure.error, "PageNotFound")
      assert.strictEqual(failure.reason, undefined)
      assert.include(failure.message, "No page named %password%; the pages are")
      assert.include(failure.message, "%pasword% names no secret")
      assert.include(failure.message, "Did you mean %password%?")
      assert.lengthOf(failure.message.match(/%pasword% names no secret/g) ?? [], 1)
      assert.notInclude(failure.message, "was sent")
      assert.notInclude(failure.message, "%hidden% names no secret")
      assert.notInclude(JSON.stringify(last), "private-secret")
      assert.notInclude(JSON.stringify(last), "other-secret")
      const plain = yield* tools.handle("goto", { page: "missing", url: "https://example.test/caf%C3%A9" })
        .pipe(Effect.flatMap(Stream.runLast), Effect.map(Option.getOrThrow))
      assert.isTrue(plain.isFailure)
      assert.notInclude((plain.result as BrowserToolkit.ToolFailure).message, "names no secret")
    })).pipe(Effect.provide(Browser.layerTest(""))))

  it.effect("tells of each page it comes to know that no tool opened: one listed in the context, and each popup", () =>
    Effect.scoped(Effect.gen(function*() {
      const first = yield* Browser.newPage()
      const seen: Array<ToolkitImpl.Seen> = []
      const session = yield* ToolkitImpl.makeSession({
        context: first.context,
        secrets: {},
        capture: CapturePolicy.local,
        seen: (each) => void seen.push(each)
      })
      // What it told, once it has told `count`: a popup is told as its opener's events are drained
      const told = Effect.fnUntraced(function*(count: number) {
        for (let turn = 0; turn < 100 && seen.length < count; turn++) yield* Effect.yieldNow
        return seen.map((each) =>
          each._tag === "Listed" ? [each._tag, each.name, each.index] : [each._tag, each.name, each.openerName]
        )
      })
      // The page opened before the toolkit is found among the context's pages, at its place there
      assert.deepStrictEqual(yield* told(1), [["Listed", "p1", 0]])
      assert.strictEqual(seen[0]!.page, first)
      // The timeline's popups, the second after its opener is renamed
      yield* TestClock.adjust("10 millis")
      assert.deepStrictEqual((yield* told(2))[1], ["Popup", "p2", "p1"])
      assert.strictEqual(Option.getOrThrow(session.named("p2")), seen[1]!.page)
      yield* session.rename("p1", "shop")
      yield* TestClock.adjust("10 millis")
      assert.deepStrictEqual((yield* told(3))[2], ["Popup", "p3", "shop"])
    })).pipe(Effect.provide(Browser.layerTest("-popup-popup"))))
})

describe("strider", () => {
  it("reads the session and the command without parsing the rest", () => {
    assert.deepStrictEqual(CliSession.scan(["-s", "shop", "-p", "home", "click", "e1"]), {
      session: "shop",
      command: "click"
    })
    assert.deepStrictEqual(CliSession.scan(["--session=shop", "--json", "pages"]), {
      session: "shop",
      command: "pages"
    })
    assert.deepStrictEqual(CliSession.scan(["start", "--name", "x"]), { session: undefined, command: "start" })
    assert.isTrue(CliSession.nameRule.test("checkout-2"))
    assert.isFalse(CliSession.nameRule.test("Checkout"))
  })

  it("exports a target as the locator it means", () => {
    assert.strictEqual(
      ExportTest.locatorOf("shop", `role=button[name="Pay"]`, undefined),
      `shop.getByRole("button", { name: "Pay", exact: true })`
    )
    assert.strictEqual(ExportTest.locatorOf("shop", `text="Add"`, undefined), `shop.getByText("Add", { exact: true })`)
    assert.strictEqual(ExportTest.locatorOf("shop", "label=Email", undefined), `shop.getByLabel("Email")`)
    assert.strictEqual(ExportTest.locatorOf("shop", "testid=cart", undefined), `shop.getByTestId("cart")`)
    assert.strictEqual(ExportTest.locatorOf("shop", "css=#out", undefined), `shop.locator("#out")`)
  })

  it("exports a framed ref in the frame of the iframe a fresh snapshot has at its recorded place", () => {
    const node = (
      role: string,
      ref: string | undefined,
      name: string | undefined,
      children: ReadonlyArray<Snapshot.Node> = []
    ): Snapshot.Node => ({
      ref: ref === undefined ? Option.none() : Option.some(ref as Snapshot.RefId),
      role: { _tag: "Aria", role },
      name: name === undefined ? { _tag: "None" } : { _tag: "Accessible", value: name },
      states: new Set(),
      validationMessage: Option.none(),
      children
    })
    // The page holds two iframes; the second holds a button and two iframes of its own, the second of them a button
    // too. The first iframe's own iframe comes before them in the walk but isn't in the second iframe's document.
    const root = node("document", undefined, "Shop", [
      node("iframe", "e1", undefined, [node("document", undefined, undefined, [node("iframe", "f1e1", undefined)])]),
      node("iframe", "e2", undefined, [
        node("document", undefined, undefined, [
          node("button", "f3e1", "Pay"),
          node("iframe", "f3e2", undefined),
          node("iframe", "f3e3", undefined, [node("button", "f4e1", "Confirm")])
        ])
      ])
    ])
    const refs = new Map<string, Snapshot.Node>()
    const collect = (at: Snapshot.Node) => {
      if (at.ref._tag === "Some") refs.set(at.ref.value, at)
      at.children.forEach(collect)
    }
    collect(root)
    const snapshot = { root, refs } as unknown as Snapshot.Snapshot
    // The snapshot's iframes, depth-first: e1, f1e1, e2, f3e2, f3e3
    const framed = (target: string, place: number, query: string | undefined) => {
      const locator = ExportTest.locatorOf("shop", target, snapshot)
      assert.isTrue(locator.startsWith("(yield* shop.pipe((page) => Effect.gen(function*() {"), locator)
      assert.include(locator, `const found = frames[${place}]`)
      assert.include(locator, `"an iframe at place ${place + 1} among the snapshot's iframes"`)
      assert.isTrue(locator.endsWith(`return ${query ?? "iframe"}\n        })))`), locator)
    }
    framed("f3e1", 2, `page.frame(iframe).getByRole("button", { name: "Pay", exact: true })`)
    framed("f4e1", 4, `page.frame(iframe).getByRole("button", { name: "Confirm", exact: true })`)
    // An iframe's own ref, at the page or in a frame, is that iframe's snapshot ref
    framed("e2", 2, undefined)
    framed("f3e3", 4, undefined)
    const framedClick = (page: string) =>
      ExportTest.render({
        name: "framed click",
        browser: { _tag: "Launch", backend: "chromium", executablePath: "/usr/bin/chromium" },
        secrets: {},
        state: undefined,
        steps: [
          { _tag: "NewPage", page, id: "shop", url: undefined },
          {
            _tag: "Tool",
            tool: "click",
            params: { page, target: "f4e1" },
            pageId: "shop",
            target: ExportTest.queryOf("f4e1", snapshot),
            result: undefined,
            resultId: undefined
          }
        ]
      })
    assert.include(framedClick("shop").text, `import { Browser, Condition, Expect } from "@usestrider/browser"`)
    // A page name must leave the snapshot query's imported Condition in scope.
    const collision = framedClick("Condition")
    assert.include(collision.text, "Condition.make(")
    assert.notInclude(collision.text, "const Condition = yield* context.newPage")
    // Class names in a CSS selector are data, even when they look like module references.
    const selector = "css=button.Expect.Condition.primary"
    const unframed = ExportTest.render({
      name: "click",
      browser: { _tag: "Launch", backend: "chromium", executablePath: "/usr/bin/chromium" },
      secrets: {},
      state: undefined,
      steps: [
        { _tag: "NewPage", page: "shop", id: "shop", url: undefined },
        {
          _tag: "Tool",
          tool: "click",
          params: { page: "shop", target: selector },
          pageId: "shop",
          target: ExportTest.queryOf(selector, snapshot),
          result: undefined,
          resultId: undefined
        }
      ]
    })
    assert.include(unframed.text, `import { Browser } from "@usestrider/browser"`)
  })
})
