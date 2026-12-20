/** Chromium's definitive sent headers, including a response held by a route handler and an emulated device's Client Hints. */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, layer } from "@effect/vitest"
import { Browser, Deadline, Device, NetworkRequest, type Page, Route } from "@usestrider/browser"
import { Chromium } from "@usestrider/browser/chromium"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import { HttpClientRequest } from "effect/http"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import { site } from "../adapter/harness.ts"
import { assertPinned, chromium } from "../browsers.ts"

const backend = Chromium.layer({ executablePath: chromium.executable }).pipe(Layer.provide(NodeServices.layer))

/** The Client Hints and language the page's browser sends with a navigation to `/hello`. */
const sentHints = Effect.fnUntraced(function*(page: Page.Page, origin: string) {
  const request = yield* NetworkRequest.next(page, { url: `${origin}/hello` })
  yield* page.goto(`${origin}/hello`)
  const sent = yield* NetworkRequest.headersSent(page, yield* request).pipe(Deadline.within("1 second"))
  return {
    hints: [sent["sec-ch-ua"], sent["sec-ch-ua-mobile"], sent["sec-ch-ua-platform"]],
    language: sent["accept-language"]
  }
})

describe("Chromium sent-header waiting", () => {
  layer(backend, { excludeTestServices: true, timeout: 60_000 })((it) => {
    it.effect("reaches the deadline when a response handler awaits headers before continuing that response", () =>
      Effect.scoped(Effect.gen(function*() {
        const info = (yield* Browser.Browser).info
        assertPinned("Chromium", info.version, chromium.version)
        const { origin } = yield* site
        const page = yield* Browser.newPage()
        yield* page.goto(`${origin}/hello`)
        const observed = yield* Deferred.make<Option.Option<Deadline.Timeout>>()
        const request = yield* NetworkRequest.next(page, { url: `${origin}/json` })
        yield* page.route(`${origin}/json`, ({ request }) =>
          Effect.gen(function*() {
            const timeout = yield* NetworkRequest.headersSent(page, request).pipe(
              Deadline.within("100 millis"),
              Effect.match({
                onFailure: (error) => {
                  assert(Deadline.isTimeout(error), String(error))
                  return Option.some(error)
                },
                onSuccess: () => Option.none()
              })
            )
            yield* Deferred.succeed(observed, timeout)
            return yield* Route.continue
          }), { phase: "response" })
        const response = yield* page.evaluateInMainWorld(async () => (await fetch("/json")).status)
        assert.strictEqual(response, 200)
        const timeout = Option.getOrThrow(yield* Deferred.await(observed))
        assert(Deadline.isTimeout(timeout))
        assert.strictEqual(timeout.phase, "waitingForEvent")
        // Once the handler has allowed the response through, attribution can settle with the network headers.
        const sent = yield* NetworkRequest.headersSent(page, yield* request).pipe(Deadline.within("1 second"))
        assert.strictEqual(sent.host, new URL(origin).host)
      })))

    it.effect("reports the headers a route continued the request with, without one it removed", () =>
      Effect.scoped(Effect.gen(function*() {
        const { origin } = yield* site
        const page = yield* Browser.newPage()
        yield* page.goto(`${origin}/hello`)
        const intercepted = yield* Deferred.make<NetworkRequest.NetworkRequest>()
        yield* page.route(`${origin}/headers`, ({ request }) =>
          Deferred.succeed(intercepted, request).pipe(
            Effect.andThen(Route.continueWith(HttpClientRequest.removeHeader("foo")))
          ))
        const received = yield* page.evaluateInMainWorld(async () =>
          (await fetch("/headers", { headers: { foo: "a", bar: "b" } })).json() as Promise<Record<string, string>>
        )
        assert.isUndefined(received["foo"])
        assert.strictEqual(received["bar"], "b")
        const sent = yield* NetworkRequest.headersSent(page, yield* Deferred.await(intercepted)).pipe(
          Deadline.within("1 second")
        )
        assert.isUndefined(sent["foo"])
        assert.strictEqual(sent["bar"], "b")
      })))

    it.effect("settles an outstanding headersSent when its page closes", () =>
      Effect.scoped(Effect.gen(function*() {
        const { origin } = yield* site
        const page = yield* Browser.newPage()
        yield* page.goto(`${origin}/hello`)
        const paused = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const next = yield* NetworkRequest.next(page, { url: `${origin}/json` })
        yield* page.route(`${origin}/json`, () =>
          Effect.gen(function*() {
            yield* Deferred.succeed(paused, undefined)
            yield* Deferred.await(release)
            return yield* Route.continue
          }), { phase: "response" })
        yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
        yield* page.evaluateInMainWorld(() => {
          void fetch("/json").catch(() => {})
          return true
        })
        yield* Deferred.await(paused)
        const request = yield* next
        const waiting = yield* NetworkRequest.headersSent(page, request).pipe(
          Deadline.within("10 seconds"),
          Effect.forkScoped
        )
        yield* Effect.yieldNow
        assert.isUndefined(waiting.pollUnsafe())
        yield* page.close()
        const sent = yield* Fiber.join(waiting).pipe(Deadline.within("1 second"))
        assert.deepStrictEqual(sent, request.headers)
      })))

    it.effect("sends a device's Client Hints and reports them in navigator.userAgentData", () =>
      Effect.scoped(Effect.gen(function*() {
        const { origin } = yield* site
        const context = yield* Browser.newContext({ emulation: Device.descriptors["Pixel 7"] })
        const page = yield* context.newPage
        const request = yield* NetworkRequest.next(page, { url: `${origin}/hello` })
        yield* page.goto(`${origin}/hello`)
        const sent = yield* NetworkRequest.headersSent(page, yield* request).pipe(Deadline.within("1 second"))
        assert.deepStrictEqual(
          {
            "sec-ch-ua": sent["sec-ch-ua"] !== undefined,
            "sec-ch-ua-mobile": sent["sec-ch-ua-mobile"],
            "sec-ch-ua-platform": sent["sec-ch-ua-platform"]
          },
          { "sec-ch-ua": true, "sec-ch-ua-mobile": "?1", "sec-ch-ua-platform": "\"Android\"" }
        )
        const reported = yield* page.evaluateInMainWorld(() => {
          const data = (navigator as unknown as { userAgentData: { mobile: boolean; platform: string } })
            .userAgentData
          return { mobile: data.mobile, platform: data.platform }
        })
        assert.deepStrictEqual(reported, { mobile: true, platform: "Android" })
      })))

    it.effect("restores Client Hints through page and context user-agent removal", () =>
      Effect.scoped(Effect.gen(function*() {
        const { origin } = yield* site
        const context = yield* Browser.newContext()
        const page = yield* context.newPage
        const headers = sentHints(page, origin).pipe(Effect.map(({ hints }) => hints))
        const baseline = yield* headers
        assert.isDefined(baseline[0])
        const device = Device.descriptors["Pixel 7"]
        const inherited = yield* context.emulate({ userAgent: device.userAgent, clientHints: device.clientHints })
        const withHints = yield* headers
        assert.deepStrictEqual(withHints.slice(1), ["?1", "\"Android\""])
        const plain = yield* page.emulate({ userAgent: "Strider/1" })
        assert.deepStrictEqual(yield* headers, [undefined, undefined, undefined])
        yield* plain.remove
        assert.deepStrictEqual(yield* headers, withHints)
        yield* inherited.remove
        assert.deepStrictEqual(yield* headers, baseline)
      })))

    it.effect("keeps the browser's own Client Hints under a locale alone", () =>
      Effect.scoped(Effect.gen(function*() {
        const { origin } = yield* site
        const { hints } = yield* sentHints(yield* Browser.newPage(), origin)
        assert.match(hints[0] ?? "", /"Chromium";v="\d+"/)
        const page = yield* Browser.newPage({ emulation: { locale: "de-DE" } })
        assert.deepStrictEqual(yield* sentHints(page, origin), { hints, language: "de-DE" })
      })))
  })
})
