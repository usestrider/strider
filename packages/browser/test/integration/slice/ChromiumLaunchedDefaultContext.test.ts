/** A Chromium launch's `defaultContext` options (`launchedDefaultContext.ts`), from one launch with its startup window. */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, it } from "@effect/vitest"
import { Browser, Route } from "@usestrider/browser"
import { Chromium } from "@usestrider/browser/chromium"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Layer from "effect/Layer"
import { chromium } from "../browsers.ts"
import { launchedDefaultContext } from "./launchedDefaultContext.ts"

launchedDefaultContext(
  "Chromium",
  (defaultContext, process) =>
    Chromium.layer({ executablePath: chromium.executable, startupWindow: true, defaultContext, ...process }).pipe(
      Layer.provide(NodeServices.layer)
    ),
  ["bypassCSP", "interception.auth", "downloads", "acceptInsecureCerts", "userContexts.proxy.credentials"]
)

for (const source of ["arguments", "explicit environment", "inherited environment"] as const) {
  it.effect(
    `refuses to fetch a paused request on the host when a proxy comes from the launch's ${source}`,
    () =>
      Effect.scoped(Effect.gen(function*() {
        const proxy = "http://127.0.0.1:9"
        if (source === "inherited environment") {
          yield* Effect.acquireRelease(
            Effect.sync(() => {
              const previous = process.env.http_proxy
              process.env.http_proxy = proxy
              return previous
            }),
            (previous) =>
              Effect.sync(() => {
                if (previous === undefined) delete process.env.http_proxy
                else process.env.http_proxy = previous
              })
          )
        }
        const backend = Chromium.layer({
          executablePath: chromium.executable,
          args: source === "arguments" ? [`--proxy-server=${proxy}`] : undefined,
          env: source === "explicit environment" ? { ...process.env, http_proxy: proxy } : undefined
        }).pipe(Layer.provide(NodeServices.layer))
        yield* Effect.gen(function*() {
          const page = yield* Browser.newPage()
          const fetched = yield* Deferred.make<unknown, unknown>()
          yield* page.route("http://site.example.test/", (paused) =>
            Route.fetch(paused).pipe(
              Effect.flip,
              Deferred.into(fetched),
              Effect.andThen(Route.fulfill(HttpServerResponse.text("decided")))
            ))
          yield* page.goto("http://site.example.test/")
          const error = yield* Deferred.await(fetched)
          assert(Route.isRouteError(error) && error.reason._tag === "Unsupported")
          assert.strictEqual(error.reason.capability, "interception.fetch.networkPolicy")
        }).pipe(
          Effect.provide(backend),
          Effect.provideService(HttpClient.HttpClient, HttpClient.make(() => Effect.die("the host sent the request")))
        )
      })),
    60_000
  )
}
