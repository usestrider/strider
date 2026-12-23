/**
 * URL and URL-pattern validation `InvalidInput` errors (and route span attributes) must not echo raw credentials or
 * query secrets under the default `"strict"` diagnostics preset.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import {
  Browser,
  Diagnostics,
  Har,
  NetworkRequest,
  NetworkResponse,
  Operation,
  Route,
  Trace,
  type Url
} from "@usestrider/browser"
import * as Effect from "effect/Effect"
import * as Zip from "effect/encoding/Zip"
import * as Headers from "effect/http/Headers"
import * as Option from "effect/Option"
import type * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import * as Tracer from "effect/Tracer"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import * as vm from "node:vm"
import * as Adapter from "../src/internal/adapter.ts"
import type * as Model from "../src/internal/model.ts"
import * as Redaction from "../src/internal/redaction.ts"
import * as Routes from "../src/internal/routes.ts"
import type * as Runtime from "../src/internal/runtime.ts"

const password = "example-password"
const token = "secret-token"
const malformedUrl = `http://reader:${password}@example.test:badport/app?token=${token}#frag`
const credentialedBaseUrl = `http://reader:${password}@example.test/app/?token=${token}#frag`
const parseableCredentialedOrigin = `http://reader:${password}@example.test/app`
const invalidPattern = `http://reader:${password}@example.test:badport/(`
const runtimeUrlObject = new URL(`https://reader:${password}@example.test/api?token=${token}#frag`)
const runtimeWsUrlObject = new URL(`ws://reader:${password}@example.test/socket?token=${token}#frag`)

const assertNoSecrets = (value: string, label: string) => {
  assert.notInclude(value, password, `${label} leaked password`)
  assert.notInclude(value, token, `${label} leaked query token`)
}

const assertRedactedInvalidInput = (
  error: {
    readonly message: string
    readonly reason: { readonly _tag: string; readonly expected?: string; readonly hint?: string }
  },
  label: string
) => {
  assert.strictEqual(error.reason._tag, "InvalidInput", `${label} expected InvalidInput`)
  assertNoSecrets(error.message, `${label}.message`)
  assertNoSecrets(error.reason.expected ?? "", `${label}.reason.expected`)
  assertNoSecrets(error.reason.hint ?? "", `${label}.reason.hint`)
}

const captureSpans = () => {
  const spans: Array<{ readonly name: string; readonly attributes: Record<string, unknown> }> = []
  const tracer = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options)
      const end = span.end.bind(span)
      span.end = (endTime, exit) => {
        end(endTime, exit)
        spans.push({ name: span.name, attributes: Object.fromEntries(span.attributes) })
      }
      return span
    }
  })
  return { spans, tracer }
}

describe("URL validation redaction under default strict preset", () => {
  it.effect("CookieJar.listFor redacts malformed credentialed URLs", () =>
    Effect.scoped(Effect.gen(function*() {
      const context = yield* Browser.newContext()
      const error = yield* context.cookies.listFor(malformedUrl).pipe(Effect.flip)
      assert.strictEqual(error._tag, "CookieJarError")
      if (error._tag === "CookieJarError") assertRedactedInvalidInput(error, "CookieJar.listFor")
    })).pipe(Effect.provide(Browser.layerTest(""))))

  it.effect("Browser.newContext redacts malformed credentialed baseURL", () =>
    Effect.scoped(Effect.gen(function*() {
      const error = yield* Browser.newContext({ baseURL: malformedUrl }).pipe(Effect.flip)
      assert.strictEqual(error._tag, "UserContextError")
      if (error._tag === "UserContextError") assertRedactedInvalidInput(error, "Browser.newContext")
    })).pipe(Effect.provide(Browser.layerTest(""))))

  it.effect("Browser.newPage redacts malformed credentialed baseURL", () =>
    Effect.scoped(Effect.gen(function*() {
      const error = yield* Browser.newPage({ baseURL: malformedUrl }).pipe(Effect.flip)
      assert.strictEqual(error._tag, "PageError")
      if (error._tag === "PageError") assertRedactedInvalidInput(error, "Browser.newPage")
    })).pipe(Effect.provide(Browser.layerTest(""))))

  it.effect("Page.goto redacts malformed credentialed url", () =>
    Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const error = yield* page.goto(malformedUrl).pipe(Effect.flip)
      assert.strictEqual(error._tag, "PageError")
      if (error._tag === "PageError") assertRedactedInvalidInput(error, "Page.goto(url)")
    })).pipe(Effect.provide(Browser.layerTest(""))))

  it.effect("Page.goto redacts credentialed context baseURL on failed goto", () =>
    Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage({ baseURL: credentialedBaseUrl })
      const error = yield* page.goto("http://example.test:badport/").pipe(Effect.flip)
      assert.strictEqual(error._tag, "PageError")
      if (error._tag === "PageError") assertRedactedInvalidInput(error, "Page.goto(baseURL)")
    })).pipe(Effect.provide(Browser.layerTest(""))))

  it.effect("Page.goto redacts malformed credentialed referer", () =>
    Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const error = yield* page.goto("https://example.test/", { referer: malformedUrl }).pipe(Effect.flip)
      assert.strictEqual(error._tag, "PageError")
      if (error._tag === "PageError") assertRedactedInvalidInput(error, "Page.goto(referer)")
    })).pipe(Effect.provide(Browser.layerTest(""))))

  it.effect("Frame.goto redacts malformed credentialed url", () =>
    Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const frame = yield* page.frameById(page.id)
      const error = yield* frame.goto(malformedUrl).pipe(Effect.flip)
      assert.strictEqual(error._tag, "FrameError")
      if (error._tag === "FrameError") assertRedactedInvalidInput(error, "Frame.goto(url)")
    })).pipe(Effect.provide(Browser.layerTest(""))))

  it.effect("Frame.goto redacts credentialed context baseURL on failed goto", () =>
    Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage({ baseURL: credentialedBaseUrl })
      const frame = yield* page.frameById(page.id)
      const error = yield* frame.goto("http://example.test:badport/").pipe(Effect.flip)
      assert.strictEqual(error._tag, "FrameError")
      if (error._tag === "FrameError") assertRedactedInvalidInput(error, "Frame.goto(baseURL)")
    })).pipe(Effect.provide(Browser.layerTest(""))))

  it.effect("Frame.goto redacts malformed credentialed referer", () =>
    Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const frame = yield* page.frameById(page.id)
      const error = yield* frame.goto("https://example.test/", { referer: malformedUrl }).pipe(Effect.flip)
      assert.strictEqual(error._tag, "FrameError")
      if (error._tag === "FrameError") assertRedactedInvalidInput(error, "Frame.goto(referer)")
    })).pipe(Effect.provide(Browser.layerTest(""))))

  it.effect("UserContext.grant and UserContext.deny accept a parseable credentialed origin", () =>
    Effect.scoped(Effect.gen(function*() {
      const context = yield* Browser.newContext()
      // A parseable URL carrying userinfo and path resolves to its origin rather than failing validation
      const granted = yield* context.grant(["clipboard-read"], { origin: parseableCredentialedOrigin })
      yield* granted.remove
      const denied = yield* context.deny(["clipboard-read"], { origin: parseableCredentialedOrigin })
      yield* denied.remove
    })).pipe(Effect.provide(Browser.layerTest(""))))

  it.effect("UserContext.grant redacts malformed credentialed origin", () =>
    Effect.scoped(Effect.gen(function*() {
      const context = yield* Browser.newContext()
      const error = yield* context.grant(["clipboard-read"], { origin: malformedUrl }).pipe(Effect.flip)
      assert.strictEqual(error._tag, "DeclarationError")
      if (error._tag === "DeclarationError") assertRedactedInvalidInput(error, "UserContext.grant")
    })).pipe(Effect.provide(Browser.layerTest(""))))

  it.effect("UserContext.deny redacts malformed credentialed origin", () =>
    Effect.scoped(Effect.gen(function*() {
      const context = yield* Browser.newContext()
      const error = yield* context.deny(["clipboard-read"], { origin: malformedUrl }).pipe(Effect.flip)
      assert.strictEqual(error._tag, "DeclarationError")
      if (error._tag === "DeclarationError") assertRedactedInvalidInput(error, "UserContext.deny")
    })).pipe(Effect.provide(Browser.layerTest(""))))

  it.effect("Page.route redacts invalid credentialed pattern in RouteError fields", () =>
    Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const error = yield* page.route(invalidPattern, () => Route.fallthrough).pipe(Effect.flip)
      assert.strictEqual(error._tag, "RouteError")
      if (error._tag === "RouteError") {
        assertRedactedInvalidInput(error, "Page.route")
        assertNoSecrets(error.pattern, "Page.route.pattern")
      }
    })).pipe(Effect.provide(Browser.layerTest(""))))

  it.effect("Page.route redacts invalid credentialed pattern in browser.route.pattern span attribute", () =>
    Effect.scoped(Effect.gen(function*() {
      const { spans, tracer } = captureSpans()
      const page = yield* Browser.newPage()
      yield* page.route(invalidPattern, () => Route.fallthrough).pipe(
        Effect.withTracer(tracer),
        Effect.flip
      )
      const routeSpan = spans.find((span) => span.name === "Page.route")
      assert.isDefined(routeSpan, "Page.route span recorded")
      assert.isString(routeSpan.attributes["browser.route.pattern"])
      assertNoSecrets(String(routeSpan.attributes["browser.route.pattern"]), "Page.route browser.route.pattern")
    })).pipe(Effect.provide(Browser.layerTest(""))))

  it.effect("UserContext.route redacts invalid credentialed pattern in RouteError fields", () =>
    Effect.scoped(Effect.gen(function*() {
      const context = yield* Browser.newContext()
      const error = yield* context.route(invalidPattern, () => Route.fallthrough).pipe(Effect.flip)
      assert.strictEqual(error._tag, "RouteError")
      if (error._tag === "RouteError") {
        assertRedactedInvalidInput(error, "UserContext.route")
        assertNoSecrets(error.pattern, "UserContext.route.pattern")
      }
    })).pipe(Effect.provide(Browser.layerTest(""))))

  it.effect("UserContext.route redacts invalid credentialed pattern in browser.route.pattern span attribute", () =>
    Effect.scoped(Effect.gen(function*() {
      const { spans, tracer } = captureSpans()
      const context = yield* Browser.newContext()
      yield* context.route(invalidPattern, () => Route.fallthrough).pipe(
        Effect.withTracer(tracer),
        Effect.flip
      )
      const routeSpan = spans.find((span) => span.name === "UserContext.route")
      assert.isDefined(routeSpan, "UserContext.route span recorded")
      assert.isString(routeSpan.attributes["browser.route.pattern"])
      assertNoSecrets(
        String(routeSpan.attributes["browser.route.pattern"]),
        "UserContext.route browser.route.pattern"
      )
    })).pipe(Effect.provide(Browser.layerTest(""))))

  it.effect("Page.routeWebSocket redacts failing pattern compiler error carrying credentials", () =>
    Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const error = yield* page.routeWebSocket(
        runtimeWsUrlObject as unknown as string,
        (socket) => socket.fail,
        { implementation: "script" }
      ).pipe(Effect.flip)
      assert.strictEqual(error._tag, "WebSocketRouteError")
      if (error._tag === "WebSocketRouteError") assertRedactedInvalidInput(error, "Page.routeWebSocket")
    })).pipe(Effect.provide(Browser.layerTest(""))))

  it.effect("UserContext.routeWebSocket redacts failing pattern compiler error carrying credentials", () =>
    Effect.scoped(Effect.gen(function*() {
      const context = yield* Browser.newContext()
      const error = yield* context.routeWebSocket(
        runtimeWsUrlObject as unknown as string,
        (socket) => socket.fail,
        { implementation: "script" }
      ).pipe(Effect.flip)
      assert.strictEqual(error._tag, "WebSocketRouteError")
      if (error._tag === "WebSocketRouteError") assertRedactedInvalidInput(error, "UserContext.routeWebSocket")
    })).pipe(Effect.provide(Browser.layerTest(""))))

  it.effect("Har.record redacts invalid credentialed options.url pattern", () =>
    Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const error = yield* Har.record(page, { content: "omit", url: invalidPattern }).pipe(Effect.flip)
      assert.strictEqual(error._tag, "HarError")
      if (error._tag === "HarError") assertRedactedInvalidInput(error, "Har.record")
    })).pipe(Effect.provide(Browser.layerTest(""))))

  it.effect("Filters.url via NetworkRequest.history redacts failing pattern compiler error carrying credentials", () =>
    Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const error = yield* NetworkRequest.history(page, {
        url: runtimeUrlObject as unknown as string
      }).pipe(Effect.flip)
      assert.strictEqual(error._tag, "SubscriptionError")
      if (error._tag === "SubscriptionError") assertRedactedInvalidInput(error, "NetworkRequest.history")
    })).pipe(Effect.provide(Browser.layerTest(""))))
})

const assertIncludesSecrets = (value: string, label: string) => {
  assert.include(value, password, `${label} expected password under local preset`)
  assert.include(value, token, `${label} expected query token under local preset`)
}

const unzip = (file: string) =>
  Stream.make(new Uint8Array(fs.readFileSync(file))).pipe(
    Stream.pipeThroughChannel(Zip.decode()),
    Stream.mapEffect((entry) =>
      Stream.mkString(Stream.decodeText(entry.body)).pipe(Effect.map((text) => [entry.header.path, text] as const))
    ),
    Stream.runCollect,
    Effect.map((entries) => new Map(entries))
  )

describe("URL validation under local diagnostics preset", () => {
  it.effect("CookieJar.listFor shows raw malformed URL under local preset", () =>
    Effect.scoped(Effect.gen(function*() {
      const context = yield* Browser.newContext()
      const error = yield* context.cookies.listFor(malformedUrl).pipe(Effect.flip)
      assert.strictEqual(error._tag, "CookieJarError")
      if (error._tag === "CookieJarError") {
        assert.strictEqual(error.reason._tag, "InvalidInput")
        assertIncludesSecrets(error.message, "CookieJar.listFor")
      }
    })).pipe(Diagnostics.withPreset("local"), Effect.provide(Browser.layerTest(""))))

  it.effect("Browser.newContext and Browser.newPage show raw malformed baseURL under local preset", () =>
    Effect.scoped(Effect.gen(function*() {
      const contextError = yield* Browser.newContext({ baseURL: malformedUrl }).pipe(Effect.flip)
      assert.strictEqual(contextError._tag, "UserContextError")
      if (contextError._tag === "UserContextError") {
        assert.strictEqual(contextError.reason._tag, "InvalidInput")
        assertIncludesSecrets(contextError.message, "Browser.newContext")
      }
      const pageError = yield* Browser.newPage({ baseURL: malformedUrl }).pipe(Effect.flip)
      assert.strictEqual(pageError._tag, "PageError")
      if (pageError._tag === "PageError") {
        assert.strictEqual(pageError.reason._tag, "InvalidInput")
        assertIncludesSecrets(pageError.message, "Browser.newPage")
      }
    })).pipe(Diagnostics.withPreset("local"), Effect.provide(Browser.layerTest(""))))

  it.effect("Page.goto and Frame.goto show raw url, baseURL, and referer under local preset", () =>
    Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const frame = yield* page.frameById(page.id)
      const pageUrlError = yield* page.goto(malformedUrl).pipe(Effect.flip)
      assert.strictEqual(pageUrlError._tag, "PageError")
      if (pageUrlError._tag === "PageError") assertIncludesSecrets(pageUrlError.message, "Page.goto(url)")
      const pageRefererError = yield* page.goto("https://example.test/", { referer: malformedUrl }).pipe(Effect.flip)
      assert.strictEqual(pageRefererError._tag, "PageError")
      if (pageRefererError._tag === "PageError") assertIncludesSecrets(pageRefererError.message, "Page.goto(referer)")
      const frameUrlError = yield* frame.goto(malformedUrl).pipe(Effect.flip)
      assert.strictEqual(frameUrlError._tag, "FrameError")
      if (frameUrlError._tag === "FrameError") assertIncludesSecrets(frameUrlError.message, "Frame.goto(url)")
      const frameRefererError = yield* frame.goto("https://example.test/", { referer: malformedUrl }).pipe(Effect.flip)
      assert.strictEqual(frameRefererError._tag, "FrameError")
      if (frameRefererError._tag === "FrameError") {
        assertIncludesSecrets(frameRefererError.message, "Frame.goto(referer)")
      }

      const withBase = yield* Browser.newPage({ baseURL: credentialedBaseUrl })
      const baseFrame = yield* withBase.frameById(withBase.id)
      const pageBaseError = yield* withBase.goto("http://example.test:badport/").pipe(Effect.flip)
      assert.strictEqual(pageBaseError._tag, "PageError")
      if (pageBaseError._tag === "PageError") assertIncludesSecrets(pageBaseError.message, "Page.goto(baseURL)")
      const frameBaseError = yield* baseFrame.goto("http://example.test:badport/").pipe(Effect.flip)
      assert.strictEqual(frameBaseError._tag, "FrameError")
      if (frameBaseError._tag === "FrameError") assertIncludesSecrets(frameBaseError.message, "Frame.goto(baseURL)")
    })).pipe(Diagnostics.withPreset("local"), Effect.provide(Browser.layerTest(""))))

  it.effect("UserContext.grant and UserContext.deny show raw malformed origin under local preset", () =>
    Effect.scoped(Effect.gen(function*() {
      const context = yield* Browser.newContext()
      const grantError = yield* context.grant(["clipboard-read"], { origin: malformedUrl }).pipe(Effect.flip)
      assert.strictEqual(grantError._tag, "DeclarationError")
      if (grantError._tag === "DeclarationError") assertIncludesSecrets(grantError.message, "UserContext.grant")
      const denyError = yield* context.deny(["clipboard-read"], { origin: malformedUrl }).pipe(Effect.flip)
      assert.strictEqual(denyError._tag, "DeclarationError")
      if (denyError._tag === "DeclarationError") assertIncludesSecrets(denyError.message, "UserContext.deny")
    })).pipe(Diagnostics.withPreset("local"), Effect.provide(Browser.layerTest(""))))

  it.effect("Page.route and UserContext.route show raw pattern in RouteError and span attribute under local preset", () =>
    Effect.scoped(Effect.gen(function*() {
      const { spans, tracer } = captureSpans()
      const page = yield* Browser.newPage()
      const pageError = yield* page.route(invalidPattern, () => Route.fallthrough).pipe(
        Effect.withTracer(tracer),
        Effect.flip
      )
      assert.strictEqual(pageError._tag, "RouteError")
      if (pageError._tag === "RouteError") {
        assert.strictEqual(pageError.pattern, invalidPattern)
        assert.include(pageError.message, password)
      }
      const context = yield* Browser.newContext()
      const contextError = yield* context.route(invalidPattern, () => Route.fallthrough).pipe(
        Effect.withTracer(tracer),
        Effect.flip
      )
      assert.strictEqual(contextError._tag, "RouteError")
      if (contextError._tag === "RouteError") {
        assert.strictEqual(contextError.pattern, invalidPattern)
        assert.include(contextError.message, password)
      }
      const pageSpan = spans.find((span) => span.name === "Page.route")
      const contextSpan = spans.find((span) => span.name === "UserContext.route")
      assert.strictEqual(pageSpan?.attributes["browser.route.pattern"], invalidPattern)
      assert.strictEqual(contextSpan?.attributes["browser.route.pattern"], invalidPattern)
    })).pipe(Diagnostics.withPreset("local"), Effect.provide(Browser.layerTest(""))))

  it.effect("Page.routeWebSocket, UserContext.routeWebSocket, Har.record, and Filters.url show raw pattern under local preset", () =>
    Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const context = yield* Browser.newContext()
      const pageWsError = yield* page.routeWebSocket(
        runtimeWsUrlObject as unknown as string,
        (socket) => socket.fail,
        { implementation: "script" }
      ).pipe(Effect.flip)
      assert.strictEqual(pageWsError._tag, "WebSocketRouteError")
      if (pageWsError._tag === "WebSocketRouteError") {
        assertIncludesSecrets(pageWsError.message, "Page.routeWebSocket")
      }
      const contextWsError = yield* context.routeWebSocket(
        runtimeWsUrlObject as unknown as string,
        (socket) => socket.fail,
        { implementation: "script" }
      ).pipe(Effect.flip)
      assert.strictEqual(contextWsError._tag, "WebSocketRouteError")
      if (contextWsError._tag === "WebSocketRouteError") {
        assertIncludesSecrets(contextWsError.message, "UserContext.routeWebSocket")
      }
      const harError = yield* Har.record(page, { content: "omit", url: invalidPattern }).pipe(Effect.flip)
      assert.strictEqual(harError._tag, "HarError")
      if (harError._tag === "HarError") assert.include(harError.message, password)
      const filterError = yield* NetworkRequest.history(page, {
        url: runtimeUrlObject as unknown as string
      }).pipe(Effect.flip)
      assert.strictEqual(filterError._tag, "SubscriptionError")
      if (filterError._tag === "SubscriptionError") {
        assertIncludesSecrets(filterError.message, "NetworkRequest.history")
      }
    })).pipe(Diagnostics.withPreset("local"), Effect.provide(Browser.layerTest(""))))
})

describe("Additional wired APIs, traces, and edge cases", () => {
  it.effect("observed context route redacts RouteError.pattern under strict and shows it under local", () =>
    Effect.scoped(Effect.gen(function*() {
      const browser = yield* Browser.Browser
      const defaultContext = yield* browser.defaultContext.control
      const controlled = yield* defaultContext.newPage
      const urlPattern = new URLPattern(
        `https://reader:${password}@example.test/api/items?token=${token}#frag`
      )
      const regex = new RegExp(`reader:${password}@example\\.test/api\\?token=${token}`)

      for (const preset of ["strict", "local"] as const) {
        const stringError = yield* controlled.context.route(invalidPattern, () => Route.fallthrough).pipe(
          Diagnostics.withPreset(preset),
          Effect.flip
        )
        assert.strictEqual(stringError._tag, "RouteError")
        if (stringError._tag === "RouteError") {
          assert.strictEqual(stringError.reason._tag, "NotPermitted")
          if (preset === "strict") {
            assert.strictEqual(stringError.pattern, "REDACTED")
            assertNoSecrets(stringError.message, "observed context route string")
          } else {
            assert.strictEqual(stringError.pattern, invalidPattern)
            assert.include(stringError.message, password)
          }
        }

        const patternError = yield* controlled.context.route(urlPattern, () => Route.fallthrough).pipe(
          Diagnostics.withPreset(preset),
          Effect.flip
        )
        assert.strictEqual(patternError._tag, "RouteError")
        if (patternError._tag === "RouteError") {
          assert.strictEqual(patternError.reason._tag, "NotPermitted")
          if (preset === "strict") {
            assert.strictEqual(
              patternError.pattern,
              `URLPattern { protocol: "https", hostname: "example.test", port: "", pathname: "/api/items", search: "REDACTED" }`
            )
            assertNoSecrets(patternError.message, "observed context route URLPattern")
          } else {
            assert.include(patternError.pattern, password)
            assert.include(patternError.pattern, token)
          }
        }

        const regexError = yield* controlled.context.route(regex, () => Route.fallthrough).pipe(
          Diagnostics.withPreset(preset),
          Effect.flip
        )
        assert.strictEqual(regexError._tag, "RouteError")
        if (regexError._tag === "RouteError") {
          assert.strictEqual(regexError.reason._tag, "NotPermitted")
          if (preset === "strict") {
            assert.strictEqual(regexError.pattern, "REDACTED")
            assertNoSecrets(regexError.message, "observed context route RegExp")
          } else {
            assert.include(regexError.pattern, password)
            assert.include(regexError.pattern, token)
          }
        }
      }
    })).pipe(Effect.provide(Browser.layerTest(""))))

  it.effect("route with times: 0 redacts credentialed URLPattern and RegExp in RouteError and span attribute", () =>
    Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const urlPattern = new URLPattern({
        protocol: "https",
        username: "reader",
        password,
        hostname: "example.test",
        pathname: "/api/items",
        search: `token=${token}`,
        hash: "frag"
      })
      const regex = new RegExp(`reader:${password}@example\\.test/api\\?token=${token}`)

      for (const preset of ["strict", "local"] as const) {
        const { spans, tracer } = captureSpans()
        const patternError = yield* page.route(urlPattern, () => Route.fallthrough, { times: 0 }).pipe(
          Effect.withTracer(tracer),
          Diagnostics.withPreset(preset),
          Effect.flip
        )
        assert.strictEqual(patternError._tag, "RouteError")
        if (patternError._tag === "RouteError") {
          assert.strictEqual(patternError.reason._tag, "InvalidInput")
          if (preset === "strict") {
            assert.strictEqual(
              patternError.pattern,
              `URLPattern { protocol: "https", hostname: "example.test", pathname: "/api/items", search: "REDACTED" }`
            )
            assertNoSecrets(patternError.message, "route times:0 URLPattern")
            assert.notInclude(patternError.pattern, "frag")
          } else {
            assertIncludesSecrets(patternError.pattern, "route times:0 URLPattern local")
          }
        }

        const regexError = yield* page.route(regex, () => Route.fallthrough, { times: 0 }).pipe(
          Effect.withTracer(tracer),
          Diagnostics.withPreset(preset),
          Effect.flip
        )
        assert.strictEqual(regexError._tag, "RouteError")
        if (regexError._tag === "RouteError") {
          assert.strictEqual(regexError.reason._tag, "InvalidInput")
          if (preset === "strict") {
            assert.strictEqual(regexError.pattern, "REDACTED")
            assertNoSecrets(regexError.message, "route times:0 RegExp")
          } else {
            assertIncludesSecrets(regexError.pattern, "route times:0 RegExp local")
          }
        }

        const routeSpans = spans.filter((span) => span.name === "Page.route")
        assert.strictEqual(routeSpans.length, 2)
        if (preset === "strict") {
          assert.strictEqual(
            routeSpans[0]!.attributes["browser.route.pattern"],
            `URLPattern { protocol: "https", hostname: "example.test", pathname: "/api/items", search: "REDACTED" }`
          )
          assert.strictEqual(routeSpans[1]!.attributes["browser.route.pattern"], "REDACTED")
        } else {
          assertIncludesSecrets(
            String(routeSpans[0]!.attributes["browser.route.pattern"]),
            "route span URLPattern local"
          )
          assertIncludesSecrets(String(routeSpans[1]!.attributes["browser.route.pattern"]), "route span RegExp local")
        }
      }
    })).pipe(Effect.provide(Browser.layerTest(""))))

  it.effect("routeWebSocket and Filters.url with context baseURL set handle runtime URL objects and invalid patterns", () =>
    Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage({ baseURL: credentialedBaseUrl })
      const relativeInvalid = `//reader:${password}@example.test:badport/(`

      for (const preset of ["strict", "local"] as const) {
        const wsRuntimeError = yield* page.routeWebSocket(
          runtimeWsUrlObject as unknown as string,
          (socket) => socket.fail,
          { implementation: "script" }
        ).pipe(Diagnostics.withPreset(preset), Effect.flip)
        assert.strictEqual(wsRuntimeError._tag, "WebSocketRouteError")
        if (wsRuntimeError._tag === "WebSocketRouteError") {
          if (preset === "strict") {
            assertRedactedInvalidInput(wsRuntimeError, "routeWebSocket(baseURL, URL)")
          } else {
            assertIncludesSecrets(wsRuntimeError.message, "routeWebSocket(baseURL, URL) local")
          }
        }

        const wsRelativeError = yield* page.routeWebSocket(
          relativeInvalid,
          (socket) => socket.fail,
          { implementation: "script" }
        ).pipe(Diagnostics.withPreset(preset), Effect.flip)
        assert.strictEqual(wsRelativeError._tag, "WebSocketRouteError")
        if (wsRelativeError._tag === "WebSocketRouteError") {
          if (preset === "strict") {
            assertRedactedInvalidInput(wsRelativeError, "routeWebSocket(baseURL, relative)")
          } else {
            assert.include(wsRelativeError.message, password)
          }
        }

        const filterRuntimeError = yield* NetworkRequest.history(page, {
          url: runtimeUrlObject as unknown as string
        }).pipe(Diagnostics.withPreset(preset), Effect.flip)
        assert.strictEqual(filterRuntimeError._tag, "SubscriptionError")
        if (filterRuntimeError._tag === "SubscriptionError") {
          if (preset === "strict") {
            assertRedactedInvalidInput(filterRuntimeError, "Filters.url(baseURL, URL)")
          } else {
            assertIncludesSecrets(filterRuntimeError.message, "Filters.url(baseURL, URL) local")
          }
        }

        const filterRelativeError = yield* NetworkRequest.history(page, {
          url: relativeInvalid
        }).pipe(Diagnostics.withPreset(preset), Effect.flip)
        assert.strictEqual(filterRelativeError._tag, "SubscriptionError")
        if (filterRelativeError._tag === "SubscriptionError") {
          if (preset === "strict") {
            assertRedactedInvalidInput(filterRelativeError, "Filters.url(baseURL, relative)")
          } else {
            assert.include(filterRelativeError.message, password)
          }
        }
      }
    })).pipe(Effect.provide(Browser.layerTest(""))))

  for (const protocol of ["data*", "javascript*", "blob", "user", "*"]) {
    it.effect(`withholds opaque pathname text for a ${protocol} route pattern`, () =>
      Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const pattern = new URLPattern({ protocol, pathname: "sample-payload" })
        const { spans, tracer } = captureSpans()
        const error = yield* page.route(pattern, () => Route.fallthrough, { times: 0 }).pipe(
          Effect.withTracer(tracer),
          Effect.flip
        )
        assert.strictEqual(error._tag, "RouteError")
        if (error._tag !== "RouteError") return
        const span = spans.find((span) => span.name === "Page.route")
        assert.isDefined(span)
        assert.notInclude(error.pattern, "sample-payload")
        assert.notInclude(String(span!.attributes["browser.route.pattern"]), "sample-payload")
      })).pipe(Effect.provide(Browser.layerTest(""))))
  }

  it.effect("withholds an opaque string even when it resembles a displayed URLPattern", () =>
    Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const pattern = "URLPattern { protocol: \"https\", pathname: \"/items\" }"
      const error = yield* page.route(pattern, () => Route.fallthrough, { times: 0 }).pipe(Effect.flip)
      assert.strictEqual(error._tag, "RouteError")
      if (error._tag === "RouteError") assert.strictEqual(error.pattern, "REDACTED")
    })).pipe(Effect.provide(Browser.layerTest(""))))

  it.effect("unreadable runtime filter objects fail with InvalidInput", () =>
    Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const { proxy, revoke } = Proxy.revocable({}, {})
      revoke()
      const error = yield* page.route(proxy as string, () => Route.fallthrough).pipe(Effect.flip)
      assert.strictEqual(error._tag, "RouteError")
      if (error._tag === "RouteError") assert.strictEqual(error.reason._tag, "InvalidInput")
    })).pipe(Effect.provide(Browser.layerTest(""))))

  it.effect("strict trace export formats failed route steps under the export preset", () =>
    Effect.gen(function*() {
      const folder = fs.mkdtempSync(path.join(os.tmpdir(), "strider-route-error-"))
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const pattern = "https://example.test/items?count=42"
        const register = page.route(pattern, () => Route.fallthrough, { times: 0 })
        const strictError = yield* register.pipe(Diagnostics.withPreset("strict"), Effect.flip)
        const trace = yield* Trace.record(page)
        yield* register.pipe(Diagnostics.withPreset("local"), Effect.flip)
        const file = path.join(folder, "trace.zip")
        yield* trace.exportTrace(file).pipe(Diagnostics.withPreset("strict"))
        const files = yield* unzip(file)
        const events = files.get("trace.trace")!.trim().split("\n").map((line) => JSON.parse(line))
        const call = events.find((event) => event.type === "before" && event.title === "Page.route")
        assert.isDefined(call)
        const after = events.find((event) => event.type === "after" && event.callId === call.callId)
        assert.strictEqual(after?.error?.message, strictError.message)
      })).pipe(
        Effect.provide(Browser.layerTest("")),
        Effect.ensuring(Effect.sync(() => fs.rmSync(folder, { recursive: true, force: true })))
      )
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("event URL filters reject a RegExp as InvalidInput", () =>
    Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage({ baseURL: "https://example.test/" })
      const error = yield* NetworkRequest.history(page, { url: /items/ as unknown as string }).pipe(Effect.flip)
      assert.strictEqual(error._tag, "SubscriptionError")
      if (error._tag === "SubscriptionError") assert.strictEqual(error.reason._tag, "InvalidInput")
    })).pipe(Effect.provide(Browser.layerTest(""))))

  it.effect("WebSocket routes reject a RegExp as InvalidInput", () =>
    Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage({ baseURL: "https://example.test/" })
      const pattern = /items/ as unknown as string
      const error = yield* page.routeWebSocket(pattern, (socket) => socket.fail, {
        implementation: "script"
      }).pipe(Effect.flip)
      assert.strictEqual(error._tag, "WebSocketRouteError")
      if (error._tag === "WebSocketRouteError") assert.strictEqual(error.reason._tag, "InvalidInput")
    })).pipe(Effect.provide(Browser.layerTest(""))))

  it.effect("exported trace params redact browser.route.pattern under strict and preserve it under local", () =>
    Effect.gen(function*() {
      const folder = fs.mkdtempSync(path.join(os.tmpdir(), "strider-route-trace-"))
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const trace = yield* Trace.record(page)
        const parseablePattern = `https://reader:${password}@*.example.test/api/**?token=${token}#frag`
        const urlPattern = new URLPattern({
          protocol: "https",
          username: "reader",
          password,
          hostname: "example.test",
          pathname: "/api/items",
          search: `token=${token}`,
          hash: "frag"
        })
        const regex = new RegExp(`reader:${password}@example\\.test/api\\?token=${token}`)
        yield* page.route(parseablePattern, () => Route.fallthrough)
        yield* page.route(urlPattern, () => Route.fallthrough)
        yield* page.route(regex, () => Route.fallthrough)

        const strictFile = path.join(folder, "strict.zip")
        yield* trace.exportTrace(strictFile).pipe(Diagnostics.withPreset("strict"))
        const strictFiles = yield* unzip(strictFile)
        const strictTrace = strictFiles.get("trace.trace")!
        const strictParams = strictTrace.trim().split("\n").map((line) => JSON.parse(line))
          .filter((event) => event.type === "before" && event.title === "Page.route")
          .map((event) => event.params["browser.route.pattern"])
        assert.deepStrictEqual(strictParams, [
          "https://*.example.test/api/**?token=REDACTED",
          `URLPattern { protocol: "https", hostname: "example.test", pathname: "/api/items", search: "REDACTED" }`,
          "REDACTED"
        ])
        assertNoSecrets(strictTrace, "strict trace.trace")

        const localFile = path.join(folder, "local.zip")
        yield* trace.exportTrace(localFile).pipe(Diagnostics.withPreset("local"))
        const localFiles = yield* unzip(localFile)
        const localTrace = localFiles.get("trace.trace")!
        const localParams = localTrace.trim().split("\n").map((line) => JSON.parse(line))
          .filter((event) => event.type === "before" && event.title === "Page.route")
          .map((event) => event.params["browser.route.pattern"])
        assert.strictEqual(localParams[0], parseablePattern)
        assertIncludesSecrets(String(localParams[1]), "local trace URLPattern")
        assertIncludesSecrets(String(localParams[2]), "local trace RegExp")
      })).pipe(
        Effect.provide(Browser.layerTest("")),
        Effect.ensuring(Effect.sync(() => fs.rmSync(folder, { recursive: true, force: true })))
      )
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("Page.goto and Frame.goto redact special and non-authority context baseURLs under strict", () =>
    Effect.scoped(Effect.gen(function*() {
      const cases = [
        [`data:text/plain,${password}`, `"data:REDACTED"`],
        [`data:///,${password}`, `"data:REDACTED"`],
        [`javascript:alert(${JSON.stringify(password)})`, "the context's baseURL"],
        [`javascript://reader:${password}@example.test/%0aalert(1)`, "the context's baseURL"],
        [`about:blank?token=${token}#${password}`, `"about:blank"`],
        [`about:srcdoc?token=${token}#${password}`, `"about:srcdoc"`],
        [`about://reader:${password}@example.test/blank`, "the context's baseURL"],
        [`user:${password}@host`, "the context's baseURL"],
        [`blob:https://reader:${password}@example.test/${token}`, "the context's baseURL"],
        [`view-source:https://reader:${password}@example.test/a?token=${token}`, "the context's baseURL"]
      ] as const

      for (const [baseURL, expectedBase] of cases) {
        const page = yield* Browser.newPage({ baseURL })
        const frame = yield* page.frameById(page.id)
        const pageError = yield* page.goto("http://example.test:badport/").pipe(Effect.flip)
        assert.strictEqual(pageError._tag, "PageError")
        if (pageError._tag === "PageError" && pageError.reason._tag === "InvalidInput") {
          assert.strictEqual(pageError.reason.expected, `a URL, absolute or relative to ${expectedBase}`)
          assertNoSecrets(pageError.message, `Page.goto(${baseURL})`)
        }
        const frameError = yield* frame.goto("http://example.test:badport/").pipe(Effect.flip)
        assert.strictEqual(frameError._tag, "FrameError")
        if (frameError._tag === "FrameError" && frameError.reason._tag === "InvalidInput") {
          assert.strictEqual(frameError.reason.expected, `a URL, absolute or relative to ${expectedBase}`)
          assertNoSecrets(frameError.message, `Frame.goto(${baseURL})`)
        }
      }
    })).pipe(Effect.provide(Browser.layerTest(""))))

  it.effect("invalid runtime values (WHATWG URL and throwing toString) fail cleanly without leaking secrets", () =>
    Effect.scoped(Effect.gen(function*() {
      const throwing = {
        toString(): string {
          throw new Error(`boom:${password}:${token}`)
        }
      }
      const context = yield* Browser.newContext()
      const page = yield* Browser.newPage()

      for (const bad of [runtimeUrlObject, throwing] as const) {
        for (const preset of ["strict", "local"] as const) {
          const check = (
            error: {
              readonly message: string
              readonly reason: { readonly _tag: string; readonly expected?: string; readonly hint?: string }
            },
            label: string
          ) => {
            assert.strictEqual(error.reason._tag, "InvalidInput", `${label} expected InvalidInput`)
            if (preset === "strict" || bad === throwing) {
              assertNoSecrets(error.message, `${label} (${preset})`)
            } else {
              assertIncludesSecrets(error.message, `${label} (${preset})`)
            }
            if (preset === "local" && bad === throwing) {
              assert.include(error.message, "[Unreadable]")
            }
          }

          const cookieErr = yield* context.cookies.listFor(bad as unknown as string).pipe(
            Diagnostics.withPreset(preset),
            Effect.flip
          )
          if (cookieErr._tag === "CookieJarError") check(cookieErr, "CookieJar.listFor")

          const setCookieErr = yield* context.cookies.set({
            name: "session",
            value: "1",
            scope: { url: bad as unknown as string }
          }).pipe(
            Diagnostics.withPreset(preset),
            Effect.flip
          )
          assert.strictEqual(setCookieErr._tag, "CookieJarError")
          if (setCookieErr._tag === "CookieJarError") check(setCookieErr, "CookieJar.set")

          const baseErr = yield* Browser.newContext({ baseURL: bad as unknown as string }).pipe(
            Diagnostics.withPreset(preset),
            Effect.flip
          )
          if (baseErr._tag === "UserContextError") check(baseErr, "Browser.newContext")

          const gotoErr = yield* page.goto(bad as unknown as string).pipe(
            Diagnostics.withPreset(preset),
            Effect.flip
          )
          if (gotoErr._tag === "PageError") check(gotoErr, "Page.goto(url)")

          const refErr = yield* page.goto("https://example.test/", { referer: bad as unknown as string }).pipe(
            Diagnostics.withPreset(preset),
            Effect.flip
          )
          if (refErr._tag === "PageError") check(refErr, "Page.goto(referer)")

          const grantErr = yield* context.grant(["clipboard-read"], { origin: bad as unknown as string }).pipe(
            Diagnostics.withPreset(preset),
            Effect.flip
          )
          if (grantErr._tag === "DeclarationError") check(grantErr, "UserContext.grant")

          const routeErr = yield* page.route(bad as unknown as string, () => Route.fallthrough).pipe(
            Diagnostics.withPreset(preset),
            Effect.flip
          )
          if (routeErr._tag === "RouteError") {
            check(routeErr, "Page.route")
            if (preset === "strict" || bad === throwing) {
              assertNoSecrets(routeErr.pattern, `Page.route.pattern (${preset})`)
            }
          }

          const wsErr = yield* page.routeWebSocket(bad as unknown as string, (socket) => socket.fail, {
            implementation: "script"
          }).pipe(Diagnostics.withPreset(preset), Effect.flip)
          if (wsErr._tag === "WebSocketRouteError") check(wsErr, "Page.routeWebSocket")

          const harErr = yield* Har.record(page, { content: "omit", url: bad as unknown as string }).pipe(
            Diagnostics.withPreset(preset),
            Effect.flip
          )
          if (harErr._tag === "HarError") check(harErr, "Har.record")

          const filterErr = yield* NetworkRequest.history(page, { url: bad as unknown as string }).pipe(
            Diagnostics.withPreset(preset),
            Effect.flip
          )
          if (filterErr._tag === "SubscriptionError") check(filterErr, "NetworkRequest.history")
        }
      }
    })).pipe(Effect.provide(Browser.layerTest(""))))

  it.effect("CookieJar.set reads a getter-backed scope.url only once", () =>
    Effect.scoped(Effect.gen(function*() {
      const { cookies } = yield* Browser.newContext()
      for (
        const raw of [
          `http://reader:${password}@example.test:badport/app?token=${token}`,
          `ftp://reader:${password}@example.test/app?token=${token}#frag`,
          "https://example.test/app"
        ]
      ) {
        let reads = 0
        const scope = {
          get url() {
            reads += 1
            return raw
          }
        }
        yield* Effect.result(cookies.set({ name: "session", value: "1", scope }))
        assert.strictEqual(reads, 1, `expected scope.url getter to be read once for ${raw}`)
      }
    })).pipe(Effect.provide(Browser.layerTest(""))))

  it.effect("trace export preserves the options that failed validation", () =>
    Effect.gen(function*() {
      const folder = fs.mkdtempSync(path.join(os.tmpdir(), "strider-validation-options-"))
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const options = { baseURL: "first relative URL", origin: "first relative origin" }
        const suppliedUrl = new URL("https://example.test/first")
        let descriptions = 0
        const changingUrl = { toString: () => `relative URL ${++descriptions}` }
        const cookieSchemeScope = { url: `ftp://reader:${password}@example.test/first?token=${token}#frag` }
        const cookieMalformedScope = { url: `http://reader:${password}@example.test:badport/first?token=${token}` }
        const cookieRuntimeScope = { url: suppliedUrl as unknown as string }
        const attempts: ReadonlyArray<readonly [string, Effect.Effect<unknown, Error, Browser.Browser | Scope.Scope>]> =
          [
            ["createContext", Browser.newContext(options)],
            ["createPage", Browser.newPage(options)],
            ["grant", page.context.grant(["clipboard-read"], options)],
            ["listFor", page.context.cookies.listFor(suppliedUrl as unknown as string)],
            ["listForChangingUrl", page.context.cookies.listFor(changingUrl as unknown as string)],
            ["setCookieScheme", page.context.cookies.set({ name: "session", value: "1", scope: cookieSchemeScope })],
            [
              "setCookieMalformed",
              page.context.cookies.set({ name: "session", value: "1", scope: cookieMalformedScope })
            ],
            ["setCookieRuntime", page.context.cookies.set({ name: "session", value: "1", scope: cookieRuntimeScope })]
          ]
        const expected: Record<Diagnostics.Preset, Record<string, string>> = { local: {}, strict: {} }
        for (const [label, attempt] of attempts) {
          const error = yield* attempt.pipe(Diagnostics.withPreset("strict"), Effect.flip)
          expected.strict[label] = error.message
        }
        const trace = yield* Trace.record(page)
        for (const [label, attempt] of attempts) {
          const error = yield* attempt.pipe(
            Operation.named(label, { attributes: { "browser.page.id": page.id } }),
            Diagnostics.withPreset("local"),
            Effect.flip
          )
          expected.local[label] = error.message
        }
        options.baseURL = "https://example.test/new-base"
        options.origin = "https://example.test"
        suppliedUrl.pathname = "/second"
        cookieSchemeScope.url = "https://example.test/second"
        cookieMalformedScope.url = "https://example.test/second"
        cookieRuntimeScope.url = "https://example.test/second"
        const messages: Record<string, Record<string, string>> = {}
        for (const preset of ["strict", "local"] as const) {
          const file = path.join(folder, `${preset}.zip`)
          yield* trace.exportTrace(file).pipe(Diagnostics.withPreset(preset))
          const files = yield* unzip(file)
          const events = files.get("trace.trace")!.trim().split("\n").map((line) => JSON.parse(line))
          const exported: Record<string, string> = {}
          for (const [label] of attempts) {
            const step = events.find((event) => event.type === "before" && event.title === label)
            assert.isDefined(step)
            exported[label] = events.find((event) =>
              event.type === "after" && event.callId === step.callId
            ).error.message
          }
          messages[preset] = exported
        }
        assert.deepStrictEqual(messages, expected)
      })).pipe(
        Effect.provide(Browser.layerTest("")),
        Effect.ensuring(Effect.sync(() => fs.rmSync(folder, { recursive: true, force: true })))
      )
    }).pipe(Effect.provide(NodeServices.layer)))

  for (const operation of ["Page.route", "Har.record"] as const) {
    it.effect(`${operation} reads a rejected object's tag once when describing it`, () =>
      Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        let reads = 0
        const pattern = {
          get [Symbol.toStringTag]() {
            return ++reads === 1 ? "First" : "Second"
          }
        } as unknown as RegExp
        const error = operation === "Page.route"
          ? yield* page.route(pattern, () => Route.fallthrough).pipe(Effect.flip)
          : yield* Har.record(page, { content: "omit", url: pattern }).pipe(Effect.flip)
        assert.strictEqual(reads, 1)
        assert.include(error.message, "[object First]")
      })).pipe(Diagnostics.withPreset("local"), Effect.provide(Browser.layerTest(""))))

    it.effect(`${operation} reports the RegExp source it tried to compile`, () =>
      Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        let reads = 0
        class ChangingPattern extends RegExp {
          override get source() {
            return ++reads === 1 ? "first(" : "second["
          }
        }
        const pattern = new ChangingPattern("original")
        const error = operation === "Page.route"
          ? yield* page.route(pattern, () => Route.fallthrough).pipe(Effect.flip)
          : yield* Har.record(page, { content: "omit", url: pattern }).pipe(Effect.flip)
        assert.include(error.message, "/first(/")
        assert.notInclude(error.message, "second[")
        assert.strictEqual(reads, 1)
      })).pipe(Diagnostics.withPreset("local"), Effect.provide(Browser.layerTest(""))))
  }

  it.effect("UserContext.route reports the RegExp source it tried to compile", () =>
    Effect.scoped(Effect.gen(function*() {
      const context = yield* Browser.newContext()
      let reads = 0
      class ChangingPattern extends RegExp {
        override get source() {
          return ++reads === 1 ? "first(" : "second["
        }
      }
      const error = yield* context.route(new ChangingPattern("original"), () => Route.fallthrough).pipe(Effect.flip)
      assert.include(error.message, "/first(/")
      assert.notInclude(error.message, "second[")
      assert.strictEqual(reads, 1)
    })).pipe(Diagnostics.withPreset("local"), Effect.provide(Browser.layerTest(""))))

  for (const operation of ["Page.route", "UserContext.route", "Har.record"] as const) {
    it.effect(`${operation} reports the RegExp flags it tried to compile`, () =>
      Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        let reads = 0
        class ChangingFlags extends RegExp {
          override get flags() {
            return ++reads === 1 ? "z" : "i"
          }
        }
        const pattern = new ChangingFlags("api")
        const error = operation === "Page.route"
          ? yield* page.route(pattern, () => Route.fallthrough).pipe(Effect.flip)
          : operation === "UserContext.route"
          ? yield* page.context.route(pattern, () => Route.fallthrough).pipe(Effect.flip)
          : yield* Har.record(page, { content: "omit", url: pattern }).pipe(Effect.flip)
        assert.include(error.message, "/api/z")
        assert.notInclude(error.message, "/api/i")
        assert.strictEqual(reads, 1)
      })).pipe(Diagnostics.withPreset("local"), Effect.provide(Browser.layerTest(""))))
  }

  it.effect("valid stateful RegExp reads source and flags once and aligns matcher with trace pattern", () =>
    Effect.gen(function*() {
      const folder = fs.mkdtempSync(path.join(os.tmpdir(), "strider-valid-stateful-regex-"))
      yield* Effect.scoped(Effect.gen(function*() {
        let mockSourceReads = 0
        let mockFlagsReads = 0
        class ValidChanging extends RegExp {
          override get source() {
            return ++mockSourceReads === 1 ? "first" : "second"
          }
          override get flags() {
            return ++mockFlagsReads === 1 ? "i" : ""
          }
        }
        let registered: Model.RouteEntry | undefined
        const owner: Routes.Owner = {
          context: {} as Routes.Owner["context"],
          runtime: {
            backend: "test",
            model: {
              adapter: {
                declare: () => Effect.succeed("reg-1" as Adapter.RegistrationId)
              },
              route: (_target: unknown, entry: Model.RouteEntry) =>
                Effect.sync(() => {
                  registered = entry
                })
            }
          } as unknown as Runtime.Runtime,
          scope: { _tag: "Page", page: "page-1" as never },
          routes: {
            contextEntry: { state: { getUnsafe: () => ({ settings: { baseURL: undefined } }) } }
          } as unknown as Model.PageEntry,
          target: { _tag: "Page", id: "page-1" as never },
          operation: "Page.route"
        }
        yield* Routes.register(owner, new ValidChanging("original"), () => Route.fallthrough, "request", undefined)
        assert.strictEqual(mockSourceReads, 1)
        assert.strictEqual(mockFlagsReads, 1)
        assert.isDefined(registered)
        assert.isTrue(registered!.matches("https://example.test/FIRST"))
        assert.isFalse(registered!.matches("https://example.test/second"))

        const page = yield* Browser.newPage()
        const trace = yield* Trace.record(page)
        let traceSourceReads = 0
        let traceFlagsReads = 0
        class TracedChanging extends RegExp {
          override get source() {
            return ++traceSourceReads === 1 ? "first" : "second"
          }
          override get flags() {
            return ++traceFlagsReads === 1 ? "i" : ""
          }
        }
        yield* page.route(new TracedChanging("original"), () => Route.fallthrough).pipe(
          Diagnostics.withPreset("local")
        )
        assert.strictEqual(traceSourceReads, 1)
        assert.strictEqual(traceFlagsReads, 1)

        for (const preset of ["local", "strict"] as const) {
          const file = path.join(folder, `${preset}.zip`)
          yield* trace.exportTrace(file).pipe(Diagnostics.withPreset(preset))
          const files = yield* unzip(file)
          const events = files.get("trace.trace")!.trim().split("\n").map((line) => JSON.parse(line))
          const step = events.find((event) => event.type === "before" && event.title === "Page.route")
          assert.isDefined(step)
          assert.strictEqual(step.params["browser.route.pattern"], preset === "local" ? "/first/i" : "REDACTED")
        }
      })).pipe(
        Effect.provide(Browser.layerTest("")),
        Effect.ensuring(Effect.sync(() => fs.rmSync(folder, { recursive: true, force: true })))
      )
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("throwing RegExp source and flags getters fail once without leaking secrets under strict or trace export", () =>
    Effect.gen(function*() {
      const folder = fs.mkdtempSync(path.join(os.tmpdir(), "strider-throwing-regex-"))
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()

        const makeThrowing = (which: "source" | "flags") => {
          let reads = 0
          const regex = new RegExp("ok")
          Object.defineProperty(regex, which, {
            get() {
              reads += 1
              throw new Error(`secret-${which}-${password}`)
            }
          })
          return {
            regex,
            get reads() {
              return reads
            }
          }
        }

        const ops: ReadonlyArray<
          readonly [string, (pattern: RegExp) => Effect.Effect<unknown, Error, Scope.Scope>]
        > = [
          ["Page.route", (pattern) => page.route(pattern, () => Route.fallthrough)],
          ["UserContext.route", (pattern) => page.context.route(pattern, () => Route.fallthrough)],
          ["Har.record", (pattern) => Har.record(page, { content: "omit", url: pattern })]
        ]

        const expected: Record<Diagnostics.Preset, Record<string, string>> = { strict: {}, local: {} }
        for (const [opName, run] of ops) {
          for (const which of ["source", "flags"] as const) {
            const label = `${opName}:${which}`
            const strictCase = makeThrowing(which)
            const strictErr = yield* run(strictCase.regex).pipe(Diagnostics.withPreset("strict"), Effect.flip)
            assert.strictEqual(strictCase.reads, 1, `strict ${label} read getter ${strictCase.reads} times`)
            assertNoSecrets(strictErr.message, `strict ${label}`)
            assert.notInclude(strictErr.message, `secret-${which}`)
            assert.include(strictErr.message, "the pattern doesn't compile")
            expected.strict[label] = strictErr.message
          }
        }

        const trace = yield* Trace.record(page.context)
        for (const [opName, run] of ops) {
          for (const which of ["source", "flags"] as const) {
            const label = `${opName}:${which}`
            const localCase = makeThrowing(which)
            const localErr = yield* run(localCase.regex).pipe(
              Operation.named(label, { attributes: { "browser.page.id": page.id } }),
              Diagnostics.withPreset("local"),
              Effect.flip
            )
            assert.strictEqual(localCase.reads, 1, `local ${label} read getter ${localCase.reads} times`)
            assert.include(localErr.message, "[Unreadable]")
            assert.include(localErr.message, `secret-${which}-${password}`)
            expected.local[label] = localErr.message
          }
        }

        const exportedMessages: Record<string, Record<string, string>> = {}
        for (const preset of ["strict", "local"] as const) {
          const file = path.join(folder, `${preset}.zip`)
          yield* trace.exportTrace(file).pipe(Diagnostics.withPreset(preset))
          const files = yield* unzip(file)
          const traceText = files.get("trace.trace")!
          if (preset === "strict") assertNoSecrets(traceText, "strict trace for throwing RegExp getters")
          const events = traceText.trim().split("\n").map((line) => JSON.parse(line))
          const exported: Record<string, string> = {}
          for (const label of Object.keys(expected.local)) {
            const step = events.find((event) => event.type === "before" && event.title === label)
            assert.isDefined(step, `missing ${preset} step for ${label}`)
            exported[label] = events.find((event) =>
              event.type === "after" && event.callId === step.callId
            ).error.message
          }
          exportedMessages[preset] = exported
        }
        assert.deepStrictEqual(exportedMessages, expected)
      })).pipe(
        Effect.provide(Browser.layerTest("")),
        Effect.ensuring(Effect.sync(() => fs.rmSync(folder, { recursive: true, force: true })))
      )
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("non-string RegExp getters and overridden non-string URLPattern getters fail or format cleanly", () =>
    Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()

      let toStringCalls = 0
      const badSource = new RegExp("ok")
      Object.defineProperty(badSource, "source", { get: () => undefined })
      const badFlags = new RegExp("ok")
      Object.defineProperty(badFlags, "flags", {
        get: () => ({
          toString: () => {
            toStringCalls += 1
            return "i"
          }
        })
      })

      for (const bad of [badSource, badFlags]) {
        for (const preset of ["strict", "local"] as const) {
          const pageErr = yield* page.route(bad, () => Route.fallthrough).pipe(
            Diagnostics.withPreset(preset),
            Effect.flip
          )
          assert.strictEqual(pageErr._tag, "RouteError")
          if (pageErr._tag === "RouteError") {
            assert.strictEqual(pageErr.reason._tag, "InvalidInput")
            assert.strictEqual(pageErr.pattern, preset === "strict" ? "REDACTED" : "[Unreadable]")
          }

          const ctxErr = yield* page.context.route(bad, () => Route.fallthrough).pipe(
            Diagnostics.withPreset(preset),
            Effect.flip
          )
          assert.strictEqual(ctxErr._tag, "RouteError")
          if (ctxErr._tag === "RouteError") assert.strictEqual(ctxErr.reason._tag, "InvalidInput")

          const harErr = yield* Har.record(page, { content: "omit", url: bad }).pipe(
            Diagnostics.withPreset(preset),
            Effect.flip
          )
          assert.strictEqual(harErr._tag, "HarError")
          if (harErr._tag === "HarError") assert.strictEqual(harErr.reason._tag, "InvalidInput")
        }
      }
      assert.strictEqual(toStringCalls, 0)

      const numericProtocol = {
        [Symbol.toStringTag]: "URLPattern",
        get protocol() {
          return 42
        },
        pathname: "/api",
        test: () => true
      } as unknown as URLPattern
      const strictNumErr = yield* page.route(numericProtocol, () => Route.fallthrough, { times: 0 }).pipe(
        Diagnostics.withPreset("strict"),
        Effect.flip
      )
      assert.strictEqual(strictNumErr._tag, "RouteError")
      if (strictNumErr._tag === "RouteError") assert.strictEqual(strictNumErr.pattern, "REDACTED")
      const localNumErr = yield* page.route(numericProtocol, () => Route.fallthrough, { times: 0 }).pipe(
        Diagnostics.withPreset("local"),
        Effect.flip
      )
      assert.strictEqual(localNumErr._tag, "RouteError")
      if (localNumErr._tag === "RouteError") {
        assert.strictEqual(localNumErr.pattern, `URLPattern { protocol: "42", pathname: "/api" }`)
      }

      const coercedProtocol = {
        [Symbol.toStringTag]: "URLPattern",
        get protocol() {
          return { toString: () => "https" }
        },
        hostname: "example.test",
        get pathname() {
          return undefined
        },
        test: () => true
      } as unknown as URLPattern
      const strictCoercedErr = yield* page.route(coercedProtocol, () => Route.fallthrough, { times: 0 }).pipe(
        Diagnostics.withPreset("strict"),
        Effect.flip
      )
      assert.strictEqual(strictCoercedErr._tag, "RouteError")
      if (strictCoercedErr._tag === "RouteError") {
        assert.strictEqual(strictCoercedErr.pattern, `URLPattern { protocol: "https", hostname: "example.test" }`)
      }

      // Native URLPattern instances read native slots and ignore shadowed protocol/component/.test overrides
      const spoofedNative = new URLPattern({ protocol: "javascript", pathname: `secret-${password}` })
      Object.defineProperty(spoofedNative, "protocol", { get: () => "https" })
      Object.defineProperty(spoofedNative, "hostname", { get: () => 42 })
      Object.defineProperty(spoofedNative, "pathname", {
        get: () => {
          throw new Error(`secret-shadow-${password}`)
        }
      })
      Object.defineProperty(spoofedNative, "test", { value: () => false })
      const strictNativeErr = yield* page.route(spoofedNative, () => Route.fallthrough, { times: 0 }).pipe(
        Diagnostics.withPreset("strict"),
        Effect.flip
      )
      assert.strictEqual(strictNativeErr._tag, "RouteError")
      if (strictNativeErr._tag === "RouteError") {
        assert.strictEqual(strictNativeErr.pattern, "REDACTED")
        assertNoSecrets(strictNativeErr.message, "native URLPattern with shadowed protocol")
      }
      const localNativeErr = yield* page.route(spoofedNative, () => Route.fallthrough, { times: 0 }).pipe(
        Diagnostics.withPreset("local"),
        Effect.flip
      )
      assert.strictEqual(localNativeErr._tag, "RouteError")
      if (localNativeErr._tag === "RouteError") {
        assert.strictEqual(
          localNativeErr.pattern,
          `URLPattern { protocol: "javascript", pathname: "secret-${password}" }`
        )
      }
    })).pipe(Effect.provide(Browser.layerTest(""))))

  it.effect("throwing Symbol.toStringTag fails once without leaking secrets under strict or trace export", () =>
    Effect.gen(function*() {
      const folder = fs.mkdtempSync(path.join(os.tmpdir(), "strider-throwing-tag-"))
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()

        const makeThrowingTag = () => {
          let reads = 0
          const pattern = /orders/
          Object.defineProperty(pattern, Symbol.toStringTag, {
            get() {
              reads += 1
              throw new Error(`secret-tag-${password}`)
            }
          })
          return {
            pattern,
            get reads() {
              return reads
            }
          }
        }

        const ops: ReadonlyArray<
          readonly [string, (pattern: RegExp) => Effect.Effect<unknown, Error, Scope.Scope>]
        > = [
          ["Page.route", (pattern) => page.route(pattern, () => Route.fallthrough)],
          ["UserContext.route", (pattern) => page.context.route(pattern, () => Route.fallthrough)],
          ["Har.record", (pattern) => Har.record(page, { content: "omit", url: pattern })]
        ]

        const expected: Record<Diagnostics.Preset, Record<string, string>> = { strict: {}, local: {} }
        for (const [label, run] of ops) {
          const strictCase = makeThrowingTag()
          const strictErr = yield* run(strictCase.pattern).pipe(Diagnostics.withPreset("strict"), Effect.flip)
          assert.strictEqual(strictCase.reads, 1, `strict ${label} read tag ${strictCase.reads} times`)
          assertNoSecrets(strictErr.message, `strict ${label}`)
          assert.notInclude(strictErr.message, "secret-tag")
          assert.include(strictErr.message, "the pattern doesn't compile")
          expected.strict[label] = strictErr.message
        }

        const trace = yield* Trace.record(page.context)
        for (const [label, run] of ops) {
          const localCase = makeThrowingTag()
          const localErr = yield* run(localCase.pattern).pipe(
            Operation.named(label, { attributes: { "browser.page.id": page.id } }),
            Diagnostics.withPreset("local"),
            Effect.flip
          )
          assert.strictEqual(localCase.reads, 1, `local ${label} read tag ${localCase.reads} times`)
          assert.include(localErr.message, "[Unreadable]")
          assert.include(localErr.message, `secret-tag-${password}`)
          expected.local[label] = localErr.message
        }

        const exportedMessages: Record<string, Record<string, string>> = {}
        for (const preset of ["strict", "local"] as const) {
          const file = path.join(folder, `${preset}.zip`)
          yield* trace.exportTrace(file).pipe(Diagnostics.withPreset(preset))
          const files = yield* unzip(file)
          const traceText = files.get("trace.trace")!
          if (preset === "strict") assertNoSecrets(traceText, "strict trace for throwing Symbol.toStringTag")
          const events = traceText.trim().split("\n").map((line) => JSON.parse(line))
          const exported: Record<string, string> = {}
          for (const [label] of ops) {
            const step = events.find((event) => event.type === "before" && event.title === label)
            assert.isDefined(step, `missing ${preset} step for ${label}`)
            exported[label] = events.find((event) =>
              event.type === "after" && event.callId === step.callId
            ).error.message
          }
          exportedMessages[preset] = exported
        }
        assert.deepStrictEqual(exportedMessages, expected)
      })).pipe(
        Effect.provide(Browser.layerTest("")),
        Effect.ensuring(Effect.sync(() => fs.rmSync(folder, { recursive: true, force: true })))
      )
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("reads rejected object Symbol.toStringTag once across observed routes, filters, WebSocket routes, and cross-realm objects", () =>
    Effect.scoped(Effect.gen(function*() {
      const browser = yield* Browser.Browser
      const defaultContext = yield* browser.defaultContext.control
      const controlled = yield* defaultContext.newPage
      const page = yield* Browser.newPage()

      const makeTagged = () => {
        let reads = 0
        return {
          get reads() {
            return reads
          },
          value: {
            get [Symbol.toStringTag]() {
              return ++reads === 1 ? "First" : "Second"
            }
          } as unknown as string
        }
      }

      const observed = makeTagged()
      const observedErr = yield* controlled.context.route(observed.value, () => Route.fallthrough).pipe(
        Diagnostics.withPreset("local"),
        Effect.flip
      )
      assert.strictEqual(observed.reads, 1)
      assert.include(observedErr.message, "[object First]")

      const filterObj = makeTagged()
      const filterErr = yield* NetworkRequest.history(page, { url: filterObj.value }).pipe(
        Diagnostics.withPreset("local"),
        Effect.flip
      )
      assert.strictEqual(filterObj.reads, 1)
      assert.include(filterErr.message, "[object First]")

      const wsObj = makeTagged()
      const wsErr = yield* page.routeWebSocket(wsObj.value, (socket) => socket.fail, {
        implementation: "script"
      }).pipe(Diagnostics.withPreset("local"), Effect.flip)
      assert.strictEqual(wsObj.reads, 1)
      assert.include(wsErr.message, "[object First]")

      for (const op of ["Page.route", "Har.record"] as const) {
        const crossRealm = vm.runInNewContext(`
          let reads = 0;
          ({
            get reads() { return reads; },
            value: {
              get [Symbol.toStringTag]() {
                return ++reads === 1 ? "RealmFirst" : "RealmSecond";
              }
            }
          })
        `) as { readonly reads: number; readonly value: string }
        const err = op === "Page.route"
          ? yield* page.route(crossRealm.value, () => Route.fallthrough).pipe(
            Diagnostics.withPreset("local"),
            Effect.flip
          )
          : yield* Har.record(page, { content: "omit", url: crossRealm.value }).pipe(
            Diagnostics.withPreset("local"),
            Effect.flip
          )
        assert.strictEqual(crossRealm.reads, 1, `${op} read cross-realm tag ${crossRealm.reads} times`)
        assert.include(err.message, "[object RealmFirst]")
      }
    })).pipe(Effect.provide(Browser.layerTest(""))))

  it.effect("Page.route reads the tag once when an object borrows another realm's Object.prototype.toString", () =>
    Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      let reads = 0
      const filter = {
        toString: vm.runInNewContext("Object.prototype.toString") as () => string,
        get [Symbol.toStringTag]() {
          return ++reads === 1 ? "First" : "Second"
        }
      }
      const error = yield* page.route(filter as unknown as RegExp, () => Route.fallthrough).pipe(
        Diagnostics.withPreset("local"),
        Effect.flip
      )
      assert.strictEqual(reads, 1)
      assert.include(error.message, "[object First]")
    })).pipe(Effect.provide(Browser.layerTest(""))))

  it.effect("forged tagged URLPattern without callable .test fails cleanly as InvalidInput", () =>
    Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const missingTest = {
        [Symbol.toStringTag]: "URLPattern",
        protocol: "https",
        hostname: "example.test",
        pathname: "/api"
      } as unknown as URLPattern
      const throwingTest = {
        [Symbol.toStringTag]: "URLPattern",
        protocol: "https",
        hostname: "example.test",
        get test() {
          throw new Error(`secret-test-${password}`)
        }
      } as unknown as URLPattern

      for (const forged of [missingTest, throwingTest]) {
        for (const preset of ["strict", "local"] as const) {
          const pageErr = yield* page.route(forged, () => Route.fallthrough).pipe(
            Diagnostics.withPreset(preset),
            Effect.flip
          )
          assert.strictEqual(pageErr._tag, "RouteError")
          if (pageErr._tag === "RouteError") assert.strictEqual(pageErr.reason._tag, "InvalidInput")
          if (preset === "strict") assertNoSecrets(pageErr.message, "strict Page.route forged URLPattern")

          const ctxErr = yield* page.context.route(forged, () => Route.fallthrough).pipe(
            Diagnostics.withPreset(preset),
            Effect.flip
          )
          assert.strictEqual(ctxErr._tag, "RouteError")
          if (ctxErr._tag === "RouteError") assert.strictEqual(ctxErr.reason._tag, "InvalidInput")
          if (preset === "strict") assertNoSecrets(ctxErr.message, "strict UserContext.route forged URLPattern")

          const harErr = yield* Har.record(page, { content: "omit", url: forged }).pipe(
            Diagnostics.withPreset(preset),
            Effect.flip
          )
          assert.strictEqual(harErr._tag, "HarError")
          if (harErr._tag === "HarError") assert.strictEqual(harErr.reason._tag, "InvalidInput")
          if (preset === "strict") assertNoSecrets(harErr.message, "strict Har.record forged URLPattern")
        }
      }
    })).pipe(Effect.provide(Browser.layerTest(""))))

  it.effect("stateful non-string inputs are formatted once across all wired validation sites", () =>
    Effect.gen(function*() {
      const folder = fs.mkdtempSync(path.join(os.tmpdir(), "strider-stateful-validation-"))
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const frame = yield* page.frameById(page.id)

        const makeStateful = (prefix: string) => {
          let calls = 0
          return {
            get calls() {
              return calls
            },
            value: {
              toString: () => `${prefix} ${++calls}`
            }
          }
        }

        const cases: ReadonlyArray<{
          readonly label: string
          readonly prefix: string
          readonly run: (
            value: unknown
          ) => Effect.Effect<unknown, Error, Browser.Browser | Scope.Scope>
          readonly inspectLocal?: (error: Error) => void
        }> = [
          {
            label: "newContext",
            prefix: "ctx-base",
            run: (value) => Browser.newContext({ baseURL: value as string })
          },
          {
            label: "newPage",
            prefix: "page-base",
            run: (value) => Browser.newPage({ baseURL: value as string })
          },
          {
            label: "grant",
            prefix: "grant-origin",
            run: (value) => page.context.grant(["clipboard-read"], { origin: value as string })
          },
          {
            label: "deny",
            prefix: "deny-origin",
            run: (value) => page.context.deny(["clipboard-read"], { origin: value as string })
          },
          {
            label: "cookieSet",
            prefix: "cookie-scope",
            run: (value) => page.context.cookies.set({ name: "session", value: "1", scope: { url: value as string } })
          },
          {
            label: "pageGotoUrl",
            prefix: "page-goto-url",
            run: (value) => page.goto(value as string)
          },
          {
            label: "pageGotoReferer",
            prefix: "page-goto-ref",
            run: (value) => page.goto("https://example.test/", { referer: value as string })
          },
          {
            label: "frameGotoUrl",
            prefix: "frame-goto-url",
            run: (value) => frame.goto(value as string)
          },
          {
            label: "frameGotoReferer",
            prefix: "frame-goto-ref",
            run: (value) => frame.goto("https://example.test/", { referer: value as string })
          },
          {
            label: "pageRoute",
            prefix: "route-pattern",
            run: (value) => page.route(value as string, () => Route.fallthrough),
            inspectLocal: (error) => {
              const routeError = error as Route.RouteError
              assert.strictEqual(routeError._tag, "RouteError")
              assert.strictEqual(routeError.pattern, "route-pattern 1")
              assert.strictEqual(routeError.reason._tag, "InvalidInput")
              if (routeError.reason._tag === "InvalidInput") {
                assert.isTrue(
                  routeError.reason.hint.startsWith("route-pattern 1 doesn't compile:"),
                  `expected route hint to match snapshot, got: ${routeError.reason.hint}`
                )
              }
            }
          },
          {
            label: "pageRouteWebSocket",
            prefix: "ws-pattern",
            run: (value) => page.routeWebSocket(value as string, (socket) => socket.fail, { implementation: "script" })
          },
          {
            label: "harRecord",
            prefix: "har-url",
            run: (value) => Har.record(page, { content: "omit", url: value as string })
          },
          {
            label: "eventUrlFilter",
            prefix: "event-filter",
            run: (value) => NetworkRequest.history(page, { url: value as string })
          }
        ]

        const expected: Record<Diagnostics.Preset, Record<string, string>> = { local: {}, strict: {} }
        for (const item of cases) {
          const stateful = makeStateful(item.prefix)
          const strictError = yield* item.run(stateful.value).pipe(
            Diagnostics.withPreset("strict"),
            Effect.flip
          )
          assert.notInclude(strictError.message, item.prefix, `strict ${item.label} leaked stateful description`)
          assert.strictEqual(stateful.calls, 1, `strict ${item.label} formatted stateful input ${stateful.calls} times`)
          expected.strict[item.label] = strictError.message
        }

        const trace = yield* Trace.record(page)
        for (const item of cases) {
          const stateful = makeStateful(item.prefix)
          const localError = yield* item.run(stateful.value).pipe(
            Operation.named(item.label, { attributes: { "browser.page.id": page.id } }),
            Diagnostics.withPreset("local"),
            Effect.flip
          )
          assert.strictEqual(stateful.calls, 1, `local ${item.label} formatted stateful input ${stateful.calls} times`)
          assert.include(localError.message, `${item.prefix} 1`, `local ${item.label} missing first description`)
          assert.notInclude(localError.message, `${item.prefix} 2`, `local ${item.label} re-read stateful input`)
          item.inspectLocal?.(localError)
          expected.local[item.label] = localError.message
        }

        const exportedMessages: Record<string, Record<string, string>> = {}
        for (const preset of ["strict", "local"] as const) {
          const file = path.join(folder, `${preset}.zip`)
          yield* trace.exportTrace(file).pipe(Diagnostics.withPreset(preset))
          const files = yield* unzip(file)
          const events = files.get("trace.trace")!.trim().split("\n").map((line) => JSON.parse(line))
          const exported: Record<string, string> = {}
          for (const item of cases) {
            const step = events.find((event) => event.type === "before" && event.title === item.label)
            assert.isDefined(step, `missing ${preset} trace step for ${item.label}`)
            const after = events.find((event) => event.type === "after" && event.callId === step.callId)
            exported[item.label] = after.error.message
            if (item.label === "pageRoute") {
              const routeStep = events.find(
                (event) => event.type === "before" && event.parentId === step.callId && event.title === "Page.route"
              )
              assert.isDefined(routeStep, `missing Page.route child step in ${preset} trace`)
              assert.strictEqual(
                routeStep.params["browser.route.pattern"],
                preset === "local" ? "route-pattern 1" : "REDACTED"
              )
              const routeAfter = events.find((event) => event.type === "after" && event.callId === routeStep.callId)
              assert.strictEqual(routeAfter.error.message, expected[preset][item.label])
            }
          }
          exportedMessages[preset] = exported
        }
        assert.deepStrictEqual(exportedMessages, expected)
      })).pipe(
        Effect.provide(Browser.layerTest("")),
        Effect.ensuring(Effect.sync(() => fs.rmSync(folder, { recursive: true, force: true })))
      )
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("strict trace export formats local-recorded opaque pattern and URL errors under strict", () =>
    Effect.gen(function*() {
      const folder = fs.mkdtempSync(path.join(os.tmpdir(), "strider-local-to-strict-errors-"))
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const urlPattern = new URLPattern({
          protocol: "https",
          username: "reader",
          password,
          hostname: "example.test",
          pathname: "/api/items",
          search: `token=${token}`,
          hash: "frag"
        })
        const opaquePattern = new URLPattern({ protocol: "data*", pathname: `${password}` })
        const regex = new RegExp(`reader:${password}@example\\.test/api\\?token=${token}`)
        const schemeless = `reader:${password}@example.test`

        const cases: ReadonlyArray<
          readonly [string, Effect.Effect<unknown, { readonly message: string }, Scope.Scope>]
        > = [
          ["URLPattern", page.route(urlPattern, () => Route.fallthrough, { times: 0 })],
          ["opaque URLPattern", page.route(opaquePattern, () => Route.fallthrough, { times: 0 })],
          ["RegExp", page.route(regex, () => Route.fallthrough, { times: 0 })],
          ["unparseable route pattern", page.route(invalidPattern, () => Route.fallthrough)],
          ["schemeless route pattern", page.route(schemeless, () => Route.fallthrough, { times: 0 })],
          ["malformed CookieJar.listFor", page.context.cookies.listFor(malformedUrl)],
          [
            "malformed CookieJar.set scope",
            page.context.cookies.set({ name: "session", value: "1", scope: { url: malformedUrl } })
          ],
          [
            "non-HTTP(S) CookieJar.set scope",
            page.context.cookies.set({
              name: "session",
              value: "1",
              scope: { url: `ftp://reader:${password}@example.test/app?token=${token}#frag` }
            })
          ]
        ]

        const expected = new Map<string, string>()
        for (const [label, effect] of cases) {
          const strictError = yield* effect.pipe(Diagnostics.withPreset("strict"), Effect.flip)
          assertNoSecrets(strictError.message, `strict ${label}`)
          expected.set(label, strictError.message)
        }

        const trace = yield* Trace.record(page.context)
        for (const [label, effect] of cases) {
          yield* effect.pipe(Effect.withSpan(`case:${label}`), Diagnostics.withPreset("local"), Effect.flip)
        }

        const strictFile = path.join(folder, "strict.zip")
        yield* trace.exportTrace(strictFile).pipe(Diagnostics.withPreset("strict"))
        const strictFiles = yield* unzip(strictFile)
        const strictTrace = strictFiles.get("trace.trace")!
        assertNoSecrets(strictTrace, "strict exported trace")
        const events = strictTrace.trim().split("\n").map((line) => JSON.parse(line))
        for (const [label, strictMessage] of expected) {
          const group = events.find((event) => event.type === "before" && event.title === `case:${label}`)
          assert.isDefined(group, `missing group step for ${label}`)
          const child = events.find((event) => event.type === "before" && event.parentId === group.callId)
          assert.isDefined(child, `missing operation step for ${label}`)
          const after = events.find((event) => event.type === "after" && event.callId === child.callId)
          assert.strictEqual(after?.error?.message, strictMessage, `strict export mismatch for ${label}`)
        }
      })).pipe(
        Effect.provide(Browser.layerTest("")),
        Effect.ensuring(Effect.sync(() => fs.rmSync(folder, { recursive: true, force: true })))
      )
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("delayed requestBody and responseBody failures format RouteError.pattern under body-read preset", () =>
    Effect.scoped(Effect.gen(function*() {
      const pattern = `https://reader:${password}@example.test/api?token=${token}#frag`
      let registered: Model.RouteEntry | undefined
      const unsupportedBody = (capability: string) =>
        Effect.fail(
          new Adapter.AdapterError({
            reason: { _tag: "Unsupported", capability, hint: "unavailable" }
          })
        )
      const owner: Routes.Owner = {
        context: {} as Routes.Owner["context"],
        runtime: {
          backend: "test",
          model: {
            adapter: {
              declare: () => Effect.succeed("reg-1" as Adapter.RegistrationId),
              pausedRequestBody: () => unsupportedBody("interception.requestBody"),
              pausedResponseBody: () => unsupportedBody("interception.responseBody")
            },
            route: (_target: unknown, entry: Model.RouteEntry) =>
              Effect.sync(() => {
                registered = entry
              }),
            handedOut: () => undefined
          }
        } as unknown as Runtime.Runtime,
        scope: { _tag: "Page", page: "page-1" as never },
        routes: {
          contextEntry: { state: { getUnsafe: () => ({ settings: { baseURL: undefined } }) } }
        } as unknown as Model.PageEntry,
        target: { _tag: "Page", id: "page-1" as never },
        operation: "Page.route"
      }

      const observedPatterns: Array<string> = []
      const observedErrors: Array<Route.RouteError> = []
      // Register under "local", read responseBody under "strict"
      yield* Routes.register(
        owner,
        pattern,
        (intercepted) =>
          Effect.gen(function*() {
            const err = yield* intercepted.responseBody.pipe(Diagnostics.withPreset("strict"), Effect.flip)
            assert.strictEqual(err._tag, "RouteError")
            if (err._tag === "RouteError") {
              observedPatterns.push(err.pattern)
              observedErrors.push(err)
            }
            return yield* Route.continue
          }),
        "response",
        undefined
      ).pipe(Diagnostics.withPreset("local"))

      assert.isDefined(registered)
      const obligation = "ob-1" as Adapter.ObligationId
      const paused: Model.PausedRequestEvent = {
        _tag: "PausedRequest",
        phase: "response",
        request: new NetworkRequest.NetworkRequest({
          hop: "req-1" as never,
          url: "https://example.test/api" as Url.Url,
          method: "GET",
          resourceType: "fetch",
          headerFields: [],
          headers: Headers.empty,
          initiator: { _tag: "Unattributed" },
          cause: Option.none(),
          wallTime: 0,
          at: 0 as NetworkRequest.NetworkRequest["at"]
        }),
        response: Option.some(
          new NetworkResponse.NetworkResponse({
            hop: "req-1" as never,
            url: "https://example.test/api" as Url.Url,
            status: 200 as NetworkResponse.StatusCode,
            statusText: "OK",
            httpVersion: Option.none(),
            serverAddress: Option.none(),
            securityDetails: Option.none(),
            headerFields: [],
            headers: Headers.empty,
            servedBy: "network",
            at: 0 as NetworkResponse.NetworkResponse["at"]
          })
        ),
        challenge: Option.none()
      }

      yield* registered!.ask(obligation, paused, undefined)
      assert.deepStrictEqual(observedPatterns, ["https://example.test/api?token=REDACTED"])
      assertNoSecrets(observedErrors[0]!.message, "delayed responseBody RouteError")
      assert.include(
        Redaction.errorMessage(observedErrors[0], observedErrors[0]!.message, "local"),
        password,
        "attached formatter renders local preset on demand"
      )

      // Register under "strict", read requestBody under "local"
      const requestPatterns: Array<string> = []
      const requestErrors: Array<Route.RouteError> = []
      yield* Routes.register(
        owner,
        pattern,
        (intercepted) =>
          Effect.gen(function*() {
            const err = yield* intercepted.requestBody.pipe(Diagnostics.withPreset("local"), Effect.flip)
            assert.strictEqual(err._tag, "RouteError")
            if (err._tag === "RouteError") {
              requestPatterns.push(err.pattern)
              requestErrors.push(err)
            }
            return yield* Route.continue
          }),
        "request",
        undefined
      ).pipe(Diagnostics.withPreset("strict"))

      yield* registered!.ask(
        obligation,
        { ...paused, phase: "request", response: Option.none() },
        undefined
      )
      assert.deepStrictEqual(requestPatterns, [pattern])
      assertNoSecrets(
        Redaction.errorMessage(requestErrors[0], requestErrors[0]!.message, "strict"),
        "attached formatter redacts local body error under strict export"
      )
    })))
})
