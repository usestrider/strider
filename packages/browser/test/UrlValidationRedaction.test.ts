/**
 * URL and URL-pattern validation `InvalidInput` errors (and route span attributes) must not echo raw credentials or
 * query secrets under the default `"strict"` diagnostics preset.
 */
import { assert, describe, it } from "@effect/vitest"
import { Browser, Har, NetworkRequest, Route } from "@usestrider/browser"
import * as Effect from "effect/Effect"
import * as Tracer from "effect/Tracer"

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
