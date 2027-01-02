/**
 * The fifth slice: declarations, through the public API on every backend's layer. Routes at each
 * phase, init scripts and their order, emulation, permission grants and the page clock, with call sites 6, 7,
 * 10 and 11, and `Unsupported` wherever a backend can't do something.
 */
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient"
import { assert, describe, layer } from "@effect/vitest"
import {
  AutoResolution,
  Browser,
  Condition,
  ConsoleMessage,
  Deadline,
  Declaration,
  Device,
  Diagnostics,
  Expect,
  Har,
  NetworkRequest,
  NetworkRequestEnd,
  NetworkResponse,
  Page,
  PageClock,
  PageNavigation,
  Pixels,
  Popup,
  Route,
  Trace,
  UncaughtException,
  Url,
  UserContext
} from "@usestrider/browser"
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Equal from "effect/Equal"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Headers from "effect/http/Headers"
import * as HttpBody from "effect/http/HttpBody"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import type * as Layer from "effect/Layer"
import * as Logger from "effect/Logger"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import { execFileSync } from "node:child_process"
import * as fs from "node:fs"
import * as http from "node:http"
import * as https from "node:https"
import * as net from "node:net"
import * as os from "node:os"
import * as path from "node:path"
import * as zlib from "node:zlib"
import { site, tlsSite } from "../adapter/harness.ts"
import { openssl } from "../browsers.ts"
import { listenOnLoopback } from "../ports.ts"
import {
  cachesFetches,
  continueSendsCurrentCookies,
  fullySupports,
  iframesWithOwnRun,
  preflightRouted,
  responseRouteInFlight,
  screenFollowsViewport,
  status,
  supports,
  workerFetchesBypassCache
} from "./capabilities.ts"
import { backFromPage } from "./leaveFromPage.ts"
import * as SharedContext from "./sharedContext.ts"

const timeout = 60_000

/** The error `effect` failed with, or an assertion that names what succeeded. */
const failure = <A, E, R>(effect: Effect.Effect<A, E, R>, what: string) =>
  Effect.flatMap(Effect.exit(effect), (exit) => {
    if (Exit.isSuccess(exit)) return Effect.die(new Error(`${what} succeeded`))
    const error = Cause.findErrorOption(exit.cause)
    return Option.isSome(error) ? Effect.succeed(error.value) : Effect.die(Cause.squash(exit.cause))
  })

const fixtureUrl = (origin: string, html: string) => `${origin}/fixture?html=${encodeURIComponent(html)}`

/**
 * Runs `code` in a page of the site, as its own script, and reads what it returned: `page.evaluate` isn't built,
 * so the page writes its answer where a locator reads it.
 */
const run = Effect.fnUntraced(function*(page: Page.Page, origin: string, code: string, before = "") {
  yield* page.goto(fixtureUrl(
    origin,
    `${before}<pre id="out">pending</pre><script>(async () => { ${code} })().then((value) => { document.getElementById('out').textContent = JSON.stringify(value) }, (error) => { document.getElementById('out').textContent = JSON.stringify('error: ' + error.message) })</script>`
  ))
  const out = page.locator("#out")
  yield* Expect.that(out.readText, Condition.make("finished", (text: string) => text !== "pending"))
  return JSON.parse(yield* out.readText) as unknown
})

// The child reports its size, title and tag as it parses, on load and on each resize, and the parent keeps the latest:
// an out-of-process iframe can parse before Chromium gives it its frame's geometry, when it measures 0 by 0
const frameBody =
  `<script>const report = () => parent.postMessage(JSON.stringify([innerWidth, innerHeight, document.title, window.__tag ?? null]), '*'); report(); addEventListener('load', report); addEventListener('resize', report)</script>`

const frameReport = (text: string): ReadonlyArray<unknown> | undefined => {
  if (text === "pending") return undefined
  const report = JSON.parse(text) as unknown
  return Array.isArray(report) ? report : undefined
}

/** The child's latest report gives its frame's size, 300 by 200. */
const framed = Condition.make("reports its frame's 300x200", (text: string) => {
  const report = frameReport(text)
  return report?.[0] === 300 && report[1] === 200
})

/** The child's latest report has the tag a declaration set. */
const tagged = (tag: string) =>
  Condition.make(`reports the tag ${tag}`, (text: string) => frameReport(text)?.[3] === tag)

/**
 * A page with a cross-site iframe 300 by 200 pixels. Chromium gives such a frame a target of its own, which declarations
 * reach too, so each kind is declared on the context and on the page, the page loaded, then released: the page's
 * declarations first, then the context's.
 */
const crossSiteFrame = Effect.fnUntraced(function*(
  declare: (target: Page.Page | UserContext.UserContext) => Effect.Effect<unknown, unknown, Scope.Scope>,
  expected: Condition.Condition<string>,
  frameSource = fixtureUrl
) {
  const { crossSite, origin } = yield* site
  yield* Effect.scoped(Effect.gen(function*() {
    const context = yield* Browser.newContext()
    yield* declare(context)
    const page = yield* context.newPage
    yield* Effect.scoped(Effect.gen(function*() {
      yield* declare(page)
      yield* page.goto(fixtureUrl(
        origin,
        `<title>parent</title><pre id="out">pending</pre><script>addEventListener('message', (e) => { document.getElementById('out').textContent = e.data })</script><iframe style="width:300px;height:200px;border:0" src="${
          frameSource(crossSite, frameBody)
        }"></iframe>`
      ))
      yield* Expect.that(page.locator("#out").readText, expected)
    }))
  }))
})

/** What an element's document reports of the emulation in force, and whether its inline handlers run. */
const emulationReading = (element: Element) => {
  const probe = document.createElement("div")
  probe.setAttribute("onclick", "this.title = 'ran'")
  element.append(probe)
  probe.click()
  probe.remove()
  return {
    scripts: probe.title === "ran",
    touchPoints: navigator.maxTouchPoints,
    offset: new Date().getTimezoneOffset(),
    locale: new Intl.NumberFormat().resolvedOptions().locale,
    print: matchMedia("print").matches,
    reducedMotion: matchMedia("(prefers-reduced-motion: reduce)").matches,
    dark: matchMedia("(prefers-color-scheme: dark)").matches,
    online: navigator.onLine
  }
}

type Reading = ReturnType<typeof emulationReading>

/**
 * The emulation a backend can declare before a load, with what a document then reports. Offline is declared once the
 * documents have loaded (`goOffline`).
 */
const emulationSettings = Effect.gen(function*() {
  const javaScript = yield* supports("emulation.javaScript.disabled")
  const touch = yield* supports("emulation.touch")
  const timezone = yield* supports("emulation.timezone")
  const locale = yield* supports("emulation.locale")
  const type = yield* supports("emulation.media.type")
  const reducedMotion = yield* supports("emulation.media.reducedMotion")
  const colorScheme = yield* supports("emulation.media.colorScheme")
  const settings: Parameters<Page.Page["emulate"]>[0] = {
    ...(touch ? { touch: true } : {}),
    ...(timezone ? { timezone: "Asia/Tokyo" } : {}),
    ...(locale ? { locale: "fr-FR" } : {}),
    ...(type || reducedMotion || colorScheme
      ? {
        media: {
          ...(type ? { type: "print" as const } : {}),
          ...(reducedMotion ? { reducedMotion: "reduce" as const } : {}),
          ...(colorScheme ? { colorScheme: "dark" as const } : {})
        }
      }
      : {})
  }
  const expected: Partial<Reading> = {
    ...(touch ? { touchPoints: 5 } : {}),
    ...(timezone ? { offset: -540 } : {}),
    ...(locale ? { locale: "fr-FR" } : {}),
    ...(type ? { print: true } : {}),
    ...(reducedMotion ? { reducedMotion: true } : {}),
    ...(colorScheme ? { dark: true } : {})
  }
  return { settings, expected, javaScript }
})

const goOffline = Effect.fnUntraced(function*(context: UserContext.UserContext, expected: Partial<Reading>) {
  if (!(yield* supports("emulation.network.offline"))) return expected
  yield* context.emulate({ network: "offline" })
  return { ...expected, online: false }
})

/** The settings of a reading that were declared. */
const declared = (reading: Reading, expected: Partial<Reading>) =>
  Object.fromEntries(Object.keys(expected).map((key) => [key, reading[key as keyof Reading]]))

const pageReading = (page: Page.Page) => page.locator("body").evaluate(emulationReading)

const frameReading = (page: Page.Page, frame: string) =>
  page.frame(page.locator(frame)).locator("body").evaluate(emulationReading)

/** Removes one of the page's iframes, and waits until the page no longer holds its frame. */
const removeFrame = Effect.fnUntraced(function*(page: Page.Page, frame: string) {
  const held = (yield* page.frames).children.length
  yield* page.locator(frame).evaluate((element) => element.remove())
  yield* page.frames.waitFor((tree) => tree.children.length === held - 1)
})

/** Reads until the reading is the one expected, for up to five seconds: what a renderer reset is sent after. */
const settles = <A, E, R>(read: Effect.Effect<A, E, R>, expected: A) =>
  read.pipe(
    Effect.repeat({
      until: (value) => Equal.equals(value, expected),
      schedule: Schedule.spaced("50 millis"),
      times: 100
    }),
    Effect.tap((value) => Effect.sync(() => assert.deepStrictEqual(value, expected)))
  )

const framedAt = (id: string, url: string) => `<iframe id="${id}" src="${url}"></iframe>`

const json = (value: unknown) => HttpServerResponse.jsonUnsafe(value)

/**
 * A page that says whether its inline script ran and whether a script its policy allows could `eval`: under the
 * site's `/csp`, `blocked` and `refused` unless the policy is bypassed.
 */
const cspProbe =
  `<pre id="inline">blocked</pre><pre id="eval">pending</pre><script>document.getElementById('inline').textContent = 'ran'</script><script src="/eval.js"></script>`

const cspOutcome = (page: Page.Page) =>
  Effect.all([page.locator("#inline").readText, page.locator("#eval").readText]).pipe(
    Effect.map((texts) => texts.join(","))
  )

/**
 * Runs an effect with a logger that also keeps the messages of its warnings and errors, so a case can check that
 * a release logged none.
 */
const withWarnings = Effect.fnUntraced(function*<A, E, R>(effect: Effect.Effect<A, E, R>) {
  const warnings: Array<string> = []
  const loggers = yield* Logger.CurrentLoggers
  const logger = Logger.make((entry) => {
    if (entry.logLevel === "Warn" || entry.logLevel === "Error") {
      warnings.push(
        (Array.isArray(entry.message) ? entry.message : [entry.message]).map((part) =>
          typeof part === "string" ? part : String(part)
        ).join(" ")
      )
    }
    for (const existing of loggers) existing.log(entry)
  })
  const value = yield* effect.pipe(Effect.provideService(Logger.CurrentLoggers, new Set([logger])))
  return { value, warnings }
})

/** Opens a popup from a `target=_blank` link on the page, and returns it once it opens. */
const openPopup = Effect.fnUntraced(function*(page: Page.Page, origin: string) {
  yield* page.goto(
    fixtureUrl(origin, `<a target="_blank" href="${fixtureUrl(origin, "<h1>Popup</h1>")}">Open popup</a>`)
  )
  const opened = yield* Popup.next(page)
  yield* page.getByRole("link", { name: "Open popup" }).click()
  const popup = yield* opened
  yield* popup.getByRole("heading").pipe(Expect.toHaveText("Popup"))
  return popup
})

const size = (page: Page.Page) => page.evaluateInMainWorld(() => [innerWidth, innerHeight] as const)

/**
 * The size a popup measures that its opener gave `window.open` a size for, in a context with a viewport: that size
 * on Chromium, which reports the call's window features; Firefox's WebDriver BiDi reports none, so the popup keeps
 * its context's viewport there. No capability names this.
 */
const popupSize = (
  name: "Chromium" | "Firefox" | "WebKit",
  asked: [number, number],
  context: [number, number]
): [number, number] => name === "Chromium" ? asked : context

const goneDeclarations = (target: Page.Page | UserContext.UserContext) => {
  // Subscribes and, where that succeeds, reports what reading the stream gives
  const read = <A, E, E2, R>(subscribe: Effect.Effect<Stream.Stream<A, E>, E2, R>) =>
    subscribe.pipe(
      Effect.flatMap((stream) =>
        stream.pipe(Stream.take(1), Stream.runCollect, Effect.timeout("2 seconds"), Effect.exit)
      ),
      Effect.map((exit) =>
        Exit.isSuccess(exit)
          ? `subscribed; read ${exit.value.length} values and ended`
          : `subscribed; reading failed: ${String(Cause.squash(exit.cause))}`
      )
    )
  return [
    ["route", target.route("**/*", () => Route.continue)],
    ["emulate", target.emulate({ media: { colorScheme: "dark" } })],
    ["addInitScript", target.addInitScript({ source: "1" })],
    [
      "exposeBinding",
      target.exposeBinding("gone", { arguments: Schema.Tuple([]), result: Schema.Number }, () => Effect.succeed(1))
    ],
    [
      "routeWebSocket",
      target.routeWebSocket("**/*", () => Effect.never, { implementation: "script", timing: "bestEffort" })
    ],
    ["observeWebSockets", target.observeWebSockets({ implementation: "script", timing: "bestEffort" })],
    ["clock.install", target.clock.install({ mode: "fixed", at: "2027-01-01T08:00:00Z" })],
    ["ConsoleMessage.streamCalls", ConsoleMessage.streamCalls(target)],
    ["Har.record embed", Har.record(target, { content: "embed" })],
    ["Trace.record network", Trace.record(target, { network: true })],
    ["NetworkRequest.stream decoder", read(NetworkRequest.stream(target, { body: (message) => message.text }))],
    [
      "NetworkResponse.stream decoder",
      read(NetworkResponse.stream(target, { url: "**/*", body: (message) => message.text }))
    ]
  ] as ReadonlyArray<readonly [string, Effect.Effect<unknown, unknown, Scope.Scope>]>
}

export const declarations = (
  name: "Chromium" | "Firefox" | "WebKit",
  backend: Layer.Layer<Browser.Browser, unknown>
) =>
  describe(`${name} declarations`, () => {
    layer(SharedContext.layer(backend), { excludeTestServices: true, timeout })((suite) => {
      const it = SharedContext.guard(suite)
      it.effect(
        "accepts untrusted HTTPS only in the opted-in context, or refuses without changing siblings",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* tlsSite
            const sibling = yield* Browser.newPage()
            const rejected = yield* sibling.goto(origin, { waitUntil: "load" }).pipe(Effect.flip)
            assert(Page.isPageError(rejected) && rejected.reason._tag === "NavigationFailed")
            const options = { acceptInsecureCerts: true, eventLog: 0 }
            if (!(yield* supports("acceptInsecureCerts"))) {
              const error = yield* Browser.newContext(options).pipe(Effect.flip)
              assert(UserContext.isUserContextError(error) && error.reason._tag === "Unsupported")
              assert.strictEqual(error.reason.capability, "acceptInsecureCerts")
            } else {
              const context = yield* Browser.newContext(options)
              const page = yield* context.newPage
              yield* page.goto(origin, { waitUntil: "load" })
              assert.strictEqual(yield* page.title, "secure")
              // Browser.newPage must forward the same creation options.
              const shortcut = yield* Browser.newPage(options)
              yield* shortcut.goto(origin, { waitUntil: "load" })
              assert.strictEqual(yield* shortcut.title, "secure")
            }
            const stillRejected = yield* sibling.goto(`${origin}/after`).pipe(Effect.flip)
            assert(Page.isPageError(stillRejected) && stillRejected.reason._tag === "NavigationFailed")
            const explicit = yield* Browser.newPage({ ...options, acceptInsecureCerts: false })
            const explicitRejected = yield* explicit.goto(origin).pipe(Effect.flip)
            assert(Page.isPageError(explicitRejected) && explicitRejected.reason._tag === "NavigationFailed")
          }),
        timeout
      )

      it.effect(
        "reads configured viewport precedence and releases without measuring the page",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const browser = yield* Browser.Browser
            const context = yield* Browser.newContext()
            const page = yield* context.newPage
            const read: Page.ReadonlyPage = page
            assert.deepStrictEqual(yield* read.viewportSize, Option.none())
            // A real window has dimensions even when no viewport was declared.
            const measured = yield* page.evaluateInMainWorld(() => [innerWidth, innerHeight] as const)
            assert.isAbove(measured[0]!, 0)
            assert.isAbove(measured[1]!, 0)
            if (!(yield* supports("emulation.viewport"))) {
              const error = yield* page.emulate({ viewport: { width: 640, height: 480 } }).pipe(Effect.flip)
              assert.strictEqual(error._tag, "DeclarationError")
              assert.deepStrictEqual(yield* read.viewportSize, Option.none())
            } else {
              const defaultContext = yield* browser.defaultContext.control
              const inherited = yield* defaultContext.emulate({ viewport: { width: 900, height: 700 } })
              // The default context declaration does not reach this page.
              assert.deepStrictEqual(yield* read.viewportSize, Option.none())
              yield* inherited.remove
              const base = yield* context.emulate({ viewport: { width: 640, height: 480 } })
              assert.deepStrictEqual(yield* read.viewportSize, Option.some({ width: 640, height: 480 }))
              const later = yield* context.newPage
              assert.deepStrictEqual(yield* later.viewportSize, Option.some({ width: 640, height: 480 }))
              yield* later.close()
              const first = yield* page.emulate({ viewport: { width: 400, height: 300 } })
              const latest = yield* page.emulate({ viewport: { width: 500, height: 400 } })
              if (yield* supports("emulation.extraHTTPHeaders")) {
                const headers = yield* page.emulate({ extraHTTPHeaders: { "x-viewport-check": "independent" } })
                assert.deepStrictEqual(yield* read.viewportSize, Option.some({ width: 500, height: 400 }))
                yield* headers.remove
                assert.deepStrictEqual(yield* read.viewportSize, Option.some({ width: 500, height: 400 }))
              }
              const contextLatest = yield* context.emulate({ viewport: { width: 800, height: 600 } })
              assert.deepStrictEqual(yield* read.viewportSize, Option.some({ width: 500, height: 400 }))
              yield* first.remove
              assert.deepStrictEqual(yield* read.viewportSize, Option.some({ width: 500, height: 400 }))
              yield* latest.remove
              assert.deepStrictEqual(yield* read.viewportSize, Option.some({ width: 800, height: 600 }))
              yield* contextLatest.remove
              assert.deepStrictEqual(yield* read.viewportSize, Option.some({ width: 640, height: 480 }))
              yield* base.remove
              assert.deepStrictEqual(yield* read.viewportSize, Option.none())
            }
            yield* page.close()
            const gone = yield* read.viewportSize.pipe(Effect.flip)
            assert.strictEqual(gone._tag, "TargetGone")
          })),
        timeout
      )

      it.effect(
        "refuses every declaration on a closed page and on a removed context",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const context = yield* Browser.newContext()
            const page = yield* context.newPage
            yield* page.close()
            const scope = yield* Scope.make()
            const removed = yield* Scope.provide(Browser.newContext(), scope)
            yield* Scope.close(scope, Exit.void)
            yield* removed.closed

            const wrong: Array<string> = []
            // A step on a clock installed before its page closed declares the new time, which has nowhere to go
            const timed = yield* context.newPage
            yield* timed.clock.install({ mode: "fixed", at: "2027-01-01T08:00:00Z" })
            yield* timed.close()
            const stepped = yield* timed.clock.setTime("2027-01-02T08:00:00Z").pipe(Effect.flip)
            if (stepped._tag !== "TargetGone" || stepped.reason._tag !== "PageClosed") {
              wrong.push(`closed page | clock.setTime | ${stepped._tag}: ${stepped.message}`)
            }
            for (
              const [label, target, reason] of [
                ["closed page", page, "PageClosed"],
                ["removed context", removed, "UserContextRemoved"]
              ] as const
            ) {
              for (const [member, declare] of goneDeclarations(target)) {
                const outcome = yield* declare.pipe(Effect.scoped, Effect.timeout("10 seconds"), Effect.exit)
                let found = "succeeded"
                if (Exit.isSuccess(outcome)) {
                  if (typeof outcome.value === "string") {
                    found = outcome.value
                  }
                } else {
                  const error: any = Cause.squash(outcome.cause)
                  if (error._tag === "TargetGone" && error.reason._tag === reason) {
                    continue
                  }
                  // A setting the backend can't apply at all is refused before the target is looked at
                  const capability = error.reason?._tag === "Unsupported" ? error.reason.capability : undefined
                  if (capability !== undefined && !(yield* supports(capability))) {
                    continue
                  }
                  found = `${error._tag} ${error.reason?._tag}: ${error.message}`
                }
                wrong.push(`${label} | ${member} | ${found}`)
              }
            }
            assert.deepStrictEqual(wrong, [])
          })),
        timeout
      )

      it.effect("gives the screen a declared viewport's size", () =>
        Effect.scoped(Effect.gen(function*() {
          if (!(yield* supports("emulation.viewport"))) {
            return
          }
          const page = yield* SharedContext.newPage
          yield* page.emulate({ viewport: { width: 500, height: 300 } })
          const screen = page.evaluateInMainWorld(() =>
            [window.screen.width, window.screen.height, window.screen.availWidth, window.screen.availHeight] as const
          )
          if (!screenFollowsViewport[name]) {
            assert.notDeepEqual(yield* screen, [500, 300, 500, 300])
            return
          }
          assert.deepStrictEqual(yield* screen, [500, 300, 500, 300])
        })), timeout)

      it.effect(
        "turns a mobile viewport's screen by its shape: portrait when taller, landscape when wider",
        () =>
          Effect.scoped(Effect.gen(function*() {
            if (!(yield* supports("emulation.viewport.mobile"))) {
              return
            }
            const { origin } = yield* site
            const orientation = Effect.fnUntraced(function*(width: number, height: number) {
              const page = yield* SharedContext.newPage
              yield* page.emulate({ viewport: { width, height, mobile: true } })
              yield* page.goto(fixtureUrl(origin, "<p>Turned</p>"), { waitUntil: "load" })
              return yield* page.evaluateInMainWorld(
                () => [window.screen.orientation.type, Reflect.get(window, "orientation")]
              )
            })
            assert.deepStrictEqual(yield* orientation(300, 400), ["portrait-primary", 0])
            assert.deepStrictEqual(yield* orientation(400, 300), ["landscape-primary", 90])
          })),
        timeout
      )

      it.effect(
        "fires orientationchange when a mobile page's viewport turns",
        () =>
          Effect.scoped(Effect.gen(function*() {
            if (!(yield* supports("emulation.viewport.mobile"))) {
              return
            }
            const { origin } = yield* site
            const page = yield* SharedContext.newPage
            yield* page.emulate({ viewport: { width: 300, height: 400, mobile: true } })
            yield* page.goto(
              fixtureUrl(
                origin,
                `<pre id="out">none</pre><script>addEventListener('orientationchange', () => { document.getElementById('out').textContent = String(window.orientation) })</script>`
              ),
              { waitUntil: "load" }
            )
            yield* page.emulate({ viewport: { width: 400, height: 300, mobile: true } })
            yield* page.locator("#out").pipe(Expect.toHaveText("90"))
          })),
        timeout
      )

      // ── A context's viewport and a popup's window features ──

      it.effect(
        "gives a popup opened with a width and height the size its opener asked for, where the backend can",
        () =>
          Effect.gen(function*() {
            if (!(yield* supports("emulation.viewport")) || !(yield* supports("popups.opener"))) {
              return
            }
            const { origin } = yield* site
            const context = yield* Browser.newContext({ emulation: { viewport: { width: 700, height: 700 } } })
            const page = yield* context.newPage
            const target = fixtureUrl(origin, "<h1>Popup</h1>")
            yield* page.goto(fixtureUrl(
              origin,
              `<button onclick="window.open('${target}', '_blank', 'width=600,height=300')">Open popup</button>`
            ))
            const expected = popupSize(name, [600, 300], [700, 700])
            const opened = yield* Popup.next(page)
            yield* page.getByRole("button", { name: "Open popup" }).click()
            const popup = yield* opened
            yield* popup.getByRole("heading").pipe(Expect.toHaveText("Popup"))
            // The popup's window may lay it out after its document loads: wait up to a second for its size
            const measured = yield* popup.evaluateInMainWorld(
              (width, height) =>
                new Promise<[number, number]>((resolve) => {
                  const done = () => resolve([innerWidth, innerHeight])
                  if (innerWidth === width && innerHeight === height) {
                    return done()
                  }
                  addEventListener("resize", () => {
                    if (innerWidth === width && innerHeight === height) {
                      done()
                    }
                  })
                  setTimeout(done, 1_000)
                }),
              expected[0],
              expected[1]
            )
            assert.deepStrictEqual(measured, expected)
            // A viewport declared on the popup itself sizes it, and gives the popup its size back when released
            const declared = yield* popup.emulate({ viewport: { width: 500, height: 400 } })
            assert.deepStrictEqual(yield* size(popup), [500, 400])
            yield* declared.remove
            assert.deepStrictEqual(yield* size(popup), expected)
          }),
        timeout
      )

      it.effect("gives a popup opened by a cross-site iframe its requested size", () =>
        Effect.gen(function*() {
          if (name !== "Chromium") {
            return
          }
          const { crossSite, origin } = yield* site
          const context = yield* Browser.newContext({ emulation: { viewport: { width: 700, height: 700 } } })
          const page = yield* context.newPage
          const target = fixtureUrl(crossSite, "<h1>Popup</h1>")
          const child = fixtureUrl(
            crossSite,
            `<button onclick="window.open('${target}', '_blank', 'width=600,height=300')">Open popup</button>`
          )
          yield* page.goto(fixtureUrl(origin, `<iframe src="${child}"></iframe>`), { waitUntil: "load" })
          const opened = yield* Popup.next(page)
          yield* page.anyFrame.getByRole("button", { name: "Open popup" }).click()
          const popup = yield* opened
          yield* popup.getByRole("heading").pipe(Expect.toHaveText("Popup"))
          assert.deepStrictEqual(yield* size(popup), [600, 300])
        }), timeout)

      it.effect("gives a popup opened without window features its context's viewport", () =>
        Effect.gen(function*() {
          if (!(yield* supports("emulation.viewport")) || !(yield* supports("popups.opener"))) {
            return
          }
          const { origin } = yield* site
          const context = yield* Browser.newContext({ emulation: { viewport: { width: 700, height: 700 } } })
          const page = yield* context.newPage
          const target = fixtureUrl(origin, "<h1>Popup</h1>")
          yield* page.goto(fixtureUrl(
            origin,
            `<button onclick="window.open('${target}')">Open popup</button>`
          ))
          const opened = yield* Popup.next(page)
          yield* page.getByRole("button", { name: "Open popup" }).click()
          const popup = yield* opened
          yield* popup.getByRole("heading").pipe(Expect.toHaveText("Popup"))
          assert.deepStrictEqual(yield* size(popup), [700, 700])
        }), timeout)

      for (const kind of ["blocked call", "named reuse", "noopener", "late viewport"] as const) {
        it.effect(`matches popup size after ${kind}`, () =>
          Effect.gen(function*() {
            if (name !== "Chromium") {
              return
            }
            const { origin } = yield* site
            const context = yield* Browser.newContext(
              kind === "late viewport" ? {} : { emulation: { viewport: { width: 700, height: 700 } } }
            )
            const page = yield* context.newPage
            const url = fixtureUrl(origin, "<h1>Popup</h1>")
            const features = kind === "noopener" ? "noopener,width=600,height=300" : "width=600,height=300"
            yield* page.goto(
              fixtureUrl(
                origin,
                `<button onclick="window.open('${url}', 'existing', 'width=450,height=350')">First</button>
              <button onclick="window.open('${url}', 'existing', 'width=550,height=450')">Reuse</button>
              <button onclick="window.open('${url}', '_blank', '${features}')">Next</button>`
              ),
              { waitUntil: "load" }
            )
            if (kind === "blocked call") {
              const blocked = yield* page.evaluateInMainWorld(
                (url) => window.open(url, "_blank", "width=450,height=350") === null,
                url
              )
              assert.isTrue(blocked)
            }
            if (kind === "named reuse") {
              const first = yield* Popup.next(page)
              yield* page.getByRole("button", { name: "First", exact: true }).click()
              yield* first
              yield* page.activate
              yield* page.getByRole("button", { name: "Reuse", exact: true }).click()
              yield* page.activate
            }
            const opened = yield* Popup.next(page)
            yield* page.getByRole("button", { name: "Next", exact: true }).click()
            const popup = yield* opened
            yield* popup.getByRole("heading").pipe(Expect.toHaveText("Popup"))
            if (kind === "late viewport") {
              yield* context.emulate({ viewport: { width: 700, height: 700 } })
            }
            const actual = yield* size(popup)
            assert.deepStrictEqual(actual, [600, 300])
          }), timeout)
      }

      it.effect(
        "gives a popup opened with a width alone its context's viewport and scale",
        () =>
          Effect.gen(function*() {
            if (name !== "Chromium") {
              return
            }
            const { origin } = yield* site
            const context = yield* Browser.newContext({
              emulation: { viewport: { width: 700, height: 700, deviceScaleFactor: 2 } }
            })
            const page = yield* context.newPage
            const url = fixtureUrl(origin, "<h1>Popup</h1>")
            yield* page.goto(fixtureUrl(
              origin,
              `<button onclick="window.open('${url}', '_blank', 'width=600')">Open popup</button>`
            ))
            const opened = yield* Popup.next(page)
            yield* page.getByRole("button", { name: "Open popup" }).click()
            const popup = yield* opened
            yield* popup.getByRole("heading").pipe(Expect.toHaveText("Popup"))
            assert.deepStrictEqual(
              yield* popup.evaluateInMainWorld(() => [innerWidth, innerHeight, devicePixelRatio] as const),
              [700, 700, 2]
            )
          }),
        timeout
      )

      // ── Viewport releases with a popup open ──

      it.effect(
        "releases a page's own context's viewport promptly after it opened a popup",
        () =>
          Effect.gen(function*() {
            if (!(yield* supports("emulation.viewport")) || !(yield* supports("popups.opener"))) {
              return
            }
            const { origin } = yield* site
            const { warnings } = yield* withWarnings(Effect.gen(function*() {
              const released = yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* Browser.newPage({ emulation: { viewport: { width: 1280, height: 720 } } })
                const popup = yield* openPopup(page, origin)
                assert.deepStrictEqual(yield* size(popup), [1280, 720])
                return Date.now()
              }))
              const elapsed = Date.now() - released
              assert.isBelow(elapsed, 5_000, `the scope's release took ${elapsed} ms`)
            }))
            assert.deepStrictEqual(
              warnings.filter((warning) => warning.includes("Failed to release")),
              []
            )
          }),
        timeout
      )

      it.effect(
        "releases a context's viewport while a popup is open, giving the popup its own size back",
        () =>
          Effect.gen(function*() {
            if (!(yield* supports("emulation.viewport")) || !(yield* supports("popups.opener"))) {
              return
            }
            const { origin } = yield* site
            const { warnings } = yield* withWarnings(Effect.scoped(Effect.gen(function*() {
              const context = yield* Browser.newContext()
              const page = yield* context.newPage
              const natural = yield* size(page)
              const declared = yield* context.emulate({ viewport: { width: 640, height: 480 } })
              const popup = yield* openPopup(page, origin)
              assert.deepStrictEqual(yield* size(popup), [640, 480])
              const started = Date.now()
              yield* declared.remove
              const elapsed = Date.now() - started
              assert.isBelow(elapsed, 5_000, `the viewport's release took ${elapsed} ms`)
              assert.deepStrictEqual(yield* popup.viewportSize, Option.none())
              assert.deepStrictEqual(yield* size(popup), natural)
              assert.deepStrictEqual(yield* size(page), natural)
            })))
            assert.deepStrictEqual(
              warnings.filter((warning) => warning.includes("Failed to release")),
              []
            )
          }),
        timeout
      )

      it.effect(
        "releases a context's viewport while a popup in a window of its own is open",
        () =>
          Effect.gen(function*() {
            if (!(yield* supports("emulation.viewport")) || !(yield* supports("popups.opener"))) {
              return
            }
            const { origin } = yield* site
            const { warnings } = yield* withWarnings(Effect.scoped(Effect.gen(function*() {
              const context = yield* Browser.newContext()
              const page = yield* context.newPage
              const declared = yield* context.emulate({ viewport: { width: 640, height: 480 } })
              const target = fixtureUrl(origin, "<h1>Popup</h1>")
              yield* page.goto(fixtureUrl(
                origin,
                `<button onclick="window.open('${target}', '_blank', 'width=400,height=300')">Open popup</button>`
              ))
              const opened = yield* Popup.next(page)
              yield* page.getByRole("button", { name: "Open popup" }).click()
              const popup = yield* opened
              yield* popup.getByRole("heading").pipe(Expect.toHaveText("Popup"))
              assert.deepStrictEqual(yield* size(popup), popupSize(name, [400, 300], [640, 480]))
              const started = Date.now()
              yield* declared.remove
              const elapsed = Date.now() - started
              assert.isBelow(elapsed, 5_000, `the viewport's release took ${elapsed} ms`)
              assert.deepStrictEqual(yield* popup.viewportSize, Option.none())
            })))
            assert.deepStrictEqual(
              warnings.filter((warning) => warning.includes("Failed to release")),
              []
            )
            if (name === "Chromium") {
              // Nothing in the popup's window records its size, so its restore isn't confirmed
              assert.isTrue(warnings.some((warning) => warning.includes("could not be verified")))
            }
          }),
        timeout
      )

      it.effect(
        "releases a context's viewport after a popup in its own window opens a tab",
        () =>
          Effect.gen(function*() {
            if (!(yield* supports("emulation.viewport")) || !(yield* supports("popups.opener"))) {
              return
            }
            const { origin } = yield* site
            const { warnings } = yield* withWarnings(Effect.scoped(Effect.gen(function*() {
              const context = yield* Browser.newContext()
              const page = yield* context.newPage
              const declared = yield* context.emulate({ viewport: { width: 640, height: 480 } })
              const target = fixtureUrl(origin, "<h1>Popup</h1>")
              yield* page.goto(fixtureUrl(
                origin,
                `<button onclick="window.open('${target}', '_blank', 'width=400,height=300')">Open popup</button>`
              ))
              const opened = yield* Popup.next(page)
              yield* page.getByRole("button", { name: "Open popup" }).click()
              const popup = yield* opened
              yield* popup.getByRole("heading").pipe(Expect.toHaveText("Popup"))
              assert.deepStrictEqual(yield* size(popup), popupSize(name, [400, 300], [640, 480]))
              const nested = yield* openPopup(popup, origin)
              assert.deepStrictEqual(yield* size(nested), [640, 480])
              const started = Date.now()
              yield* declared.remove
              const elapsed = Date.now() - started
              assert.isBelow(elapsed, 5_000, `the viewport's release took ${elapsed} ms`)
              assert.deepStrictEqual(yield* popup.viewportSize, Option.none())
              assert.deepStrictEqual(yield* nested.viewportSize, Option.none())
              assert.notDeepEqual(yield* size(nested), [640, 480])
            })))
            assert.deepStrictEqual(
              warnings.filter((warning) => warning.includes("Failed to release")),
              []
            )
            // The popup window's restore isn't confirmed; the tab takes the original page's size and confirms it
            assert.strictEqual(
              warnings.filter((warning) => warning.includes("could not be verified")).length,
              name === "Chromium" ? 1 : 0
            )
          }),
        timeout
      )

      it.effect(
        "releases a context's viewport after a popup window opens a tab once the original page closed",
        () =>
          Effect.gen(function*() {
            if (!(yield* supports("emulation.viewport")) || !(yield* supports("popups.opener"))) {
              return
            }
            const { origin } = yield* site
            const { warnings } = yield* withWarnings(Effect.scoped(Effect.gen(function*() {
              const context = yield* Browser.newContext()
              const page = yield* context.newPage
              const declared = yield* context.emulate({ viewport: { width: 640, height: 480 } })
              const target = fixtureUrl(origin, "<h1>Popup</h1>")
              yield* page.goto(fixtureUrl(
                origin,
                `<button onclick="window.open('${target}', '_blank', 'width=400,height=300')">Open popup</button>`
              ))
              const opened = yield* Popup.next(page)
              yield* page.getByRole("button", { name: "Open popup" }).click()
              const popup = yield* opened
              yield* popup.getByRole("heading").pipe(Expect.toHaveText("Popup"))
              yield* page.close()
              yield* popup.activate
              // The tab can't join the popup's window, so it opens alone in a new one
              const tab = yield* openPopup(popup, origin)
              assert.deepStrictEqual(yield* size(tab), [640, 480])
              const started = Date.now()
              yield* declared.remove
              const elapsed = Date.now() - started
              assert.isBelow(elapsed, 5_000, `the viewport's release took ${elapsed} ms`)
              assert.deepStrictEqual(yield* tab.viewportSize, Option.none())
            })))
            assert.deepStrictEqual(
              warnings.filter((warning) => warning.includes("Failed to release")),
              []
            )
            if (name === "Chromium") {
              // The tab measured the size it inherited before its window laid it out, so its own size is unknown
              assert.isTrue(warnings.some((warning) => warning.includes("could not be verified")))
            }
          }),
        timeout
      )

      it.effect(
        "releases a context's viewport after a popup window opens a tab with mobile emulation once the original page closed",
        () =>
          Effect.gen(function*() {
            if (!(yield* supports("emulation.viewport.mobile")) || !(yield* supports("popups.opener"))) {
              return
            }
            const { origin } = yield* site
            const { warnings } = yield* withWarnings(Effect.scoped(Effect.gen(function*() {
              const context = yield* Browser.newContext()
              const page = yield* context.newPage
              const declared = yield* context.emulate({ viewport: { width: 640, height: 480, mobile: true } })
              const target = fixtureUrl(origin, "<h1>Popup</h1>")
              yield* page.goto(fixtureUrl(
                origin,
                `<button onclick="window.open('${target}', '_blank', 'width=400,height=300')">Open popup</button>`
              ))
              const opened = yield* Popup.next(page)
              yield* page.getByRole("button", { name: "Open popup" }).click()
              const popup = yield* opened
              yield* popup.getByRole("heading").pipe(Expect.toHaveText("Popup"))
              yield* page.close()
              yield* popup.activate
              // The tab can't join the popup's window, so it opens alone in a new one
              const tab = yield* openPopup(popup, origin)
              const started = Date.now()
              yield* declared.remove
              const elapsed = Date.now() - started
              assert.isBelow(elapsed, 5_000, `the viewport's release took ${elapsed} ms`)
              assert.deepStrictEqual(yield* tab.viewportSize, Option.none())
            })))
            assert.deepStrictEqual(
              warnings.filter((warning) => warning.includes("Failed to release")),
              []
            )
            if (name === "Chromium") {
              // The tab measured the size it inherited before its window laid it out, so its own size is unknown
              assert.isTrue(warnings.some((warning) => warning.includes("could not be verified")))
            }
          }),
        timeout
      )

      // ── Routes ──

      it.effect(
        "fetches a paused POST on the host and fulfills the browser request from its response",
        () =>
          Effect.gen(function*() {
            const { origin, served } = yield* site
            const page = yield* SharedContext.newPage
            const path = "/echo?source=route-fetch&encoding=gzip"
            const route = yield* page.route(
              `${origin}${path}`,
              (paused) =>
                Route.fetch(paused, { change: HttpClientRequest.setHeader("x-route-fetch", "host") }).pipe(
                  Effect.flatMap((response) => {
                    assert.isUndefined(response.headers["content-encoding"])
                    assert.isUndefined(response.headers["content-length"])
                    return Route.fulfill(HttpServerResponse.fromClientResponse(response))
                  })
                )
            ).pipe(Effect.provide(FetchHttpClient.layer))
            const received = yield* run(
              page,
              origin,
              `return fetch('${path}', { method: 'POST', body: 'from the page' }).then(r => r.json())`
            )
            assert.include(received as object, { method: "POST", url: path, body: "from the page" })
            const requests = served.filter((request) => request.path === path)
            assert.lengthOf(requests, 1)
            assert.strictEqual(requests[0]?.headers["x-route-fetch"], "host")
            assert.strictEqual(yield* route.hits, 1)
          }),
        timeout
      )

      it.effect(
        "fulfills an encoded body, from a host client or given, decoded to the page",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* SharedContext.newPage
            const path = "/echo?encoding=gzip"
            yield* page.route(
              `${origin}${path}`,
              (paused) =>
                Route.fetch(paused, { responseBodyEncoding: "encoded" }).pipe(
                  Effect.flatMap((response) => Route.fulfill(HttpServerResponse.fromClientResponse(response)))
                )
            ).pipe(Effect.provide(NodeHttpClient.layerNodeHttp))
            const received = yield* run(
              page,
              origin,
              `return fetch('${path}').then(r => r.json()).then(body => body.url)`
            )
            assert.strictEqual(received, path)
            // A body fulfilled with a content coding is the encoded content, and the page reads it decoded with the
            // headers as given, all of it though it is longer than the encoded Content-Length; one that doesn't
            // decode fails the page's load
            const long = "gzip ".repeat(1000)
            const encoded = (body: Uint8Array) =>
              HttpServerResponse.uint8Array(body, {
                contentType: "application/json",
                headers: { "content-encoding": "gzip" }
              })
            yield* page.route(
              `${origin}/gzipped`,
              () => Route.fulfill(encoded(zlib.gzipSync(JSON.stringify({ from: long }))))
            )
            yield* page.route(
              `${origin}/undecodable`,
              () => Route.fulfill(encoded(new TextEncoder().encode("not gzip")))
            )
            assert.deepStrictEqual(
              yield* run(
                page,
                origin,
                `return Promise.all([
                fetch('/gzipped').then(async (r) => [r.headers.get('content-encoding'), (await r.json()).from.length]),
                fetch('/undecodable').then((r) => r.text()).then(() => 'read', () => 'failed')
              ])`
              ),
              [["gzip", long.length], "failed"]
            )
          }),
        timeout
      )

      it.effect(
        "applies and releases a route immediately before navigation on a live page",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* SharedContext.newPage
            yield* page.goto(`${origin}/hello`, { waitUntil: "load" })
            for (let n = 0; n < 10; n++) {
              yield* Effect.scoped(Effect.gen(function*() {
                const route = yield* page.route(
                  `${origin}/hello*`,
                  () => Route.fulfill(HttpServerResponse.html("<title>routed</title>"))
                )
                yield* page.goto(`${origin}/hello?route=${n}`, { waitUntil: "load" })
                assert.strictEqual(yield* page.title, "routed")
                assert.strictEqual(yield* route.hits, 1)
              }))
              yield* page.goto(`${origin}/hello?released=${n}`, { waitUntil: "load" })
              assert.notStrictEqual(yield* page.title, "routed")
            }
          }),
        timeout
      )

      it.effect("continues a paused request when its last route's scope closes", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          const page = yield* SharedContext.newPage
          const entered = yield* Deferred.make<void>()
          const interrupted = yield* Deferred.make<void>()
          const routeScope = yield* Scope.make()
          const route = yield* page.route(`${origin}/json*`, () =>
            Deferred.succeed(entered, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.ensuring(Deferred.succeed(interrupted, undefined))
            )).pipe(Scope.provide(routeScope))
          const decided = yield* AutoResolution.next(page)
          const fetching = yield* run(page, origin, `return fetch('/json').then(r => r.json())`).pipe(Effect.forkChild)
          yield* Deferred.await(entered).pipe(Effect.timeout("10 seconds"))
          yield* Scope.close(routeScope, Exit.void)
          yield* Deferred.await(interrupted).pipe(Effect.timeout("10 seconds"))
          assert.deepStrictEqual(yield* Fiber.join(fetching), { hello: "world" })
          assert.strictEqual((yield* decided).decision, "continue")
          yield* route.remove
          assert.deepStrictEqual(yield* run(page, origin, `return fetch('/json').then(r => r.json())`), {
            hello: "world"
          })
          assert.strictEqual(yield* route.hits, 1)
        }), timeout)

      it.effect(
        "continues by default when a route handler interrupts itself in an open scope",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* SharedContext.newPage
            const below = yield* page.route(`${origin}/json*`, () => Route.fulfill(json({ from: "below" })))
            const upper = yield* page.route(`${origin}/json*`, () => Effect.interrupt)
            const result = yield* run(page, origin, `return fetch('/json').then((r) => r.json())`)
            assert.deepStrictEqual(result, { hello: "world" })
            assert.strictEqual(yield* upper.hits, 1)
            assert.strictEqual(yield* below.hits, 0)
          }),
        timeout
      )

      it.effect(
        "removes a times route during a decision without interrupting it or claiming another request",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* SharedContext.newPage
            const release = yield* Deferred.make<void>()
            const entered = yield* Deferred.make<void>()
            const below = yield* page.route(`${origin}/json*`, () => Route.fulfill(json({ from: "below" })))
            const upper = yield* page.route(`${origin}/json*`, () =>
              Deferred.succeed(entered, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.andThen(Route.fulfill(json({ from: "upper" })))
              ), { times: 2 })
            const fetching = yield* run(page, origin, `return fetch('/json').then((r) => r.json())`).pipe(
              Effect.forkChild
            )
            yield* Deferred.await(entered)
            yield* upper.remove
            yield* upper.remove
            assert.deepStrictEqual(
              yield* page.evaluateInMainWorld(() => fetch("/json?next").then((r) => r.json())),
              {
                from: "below"
              }
            )
            yield* Deferred.succeed(release, undefined)
            assert.deepStrictEqual(yield* Fiber.join(fetching), { from: "upper" })
            yield* upper.remove
            assert.strictEqual(yield* upper.hits, 1)
            assert.strictEqual(yield* below.hits, 1)
          }),
        timeout
      )

      it.effect(
        "continues a removed route's request when its running handler exhausts its budget",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* SharedContext.newPage
            const entered = yield* Deferred.make<void>()
            const route = yield* page.route(
              `${origin}/json*`,
              () => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
            ).pipe(
              Deadline.withDefaultBudget("1 second")
            )
            const fetching = yield* run(page, origin, `return fetch('/json').then((r) => r.json())`).pipe(
              Effect.forkChild
            )
            yield* Deferred.await(entered)
            yield* route.remove
            assert.deepStrictEqual(yield* Fiber.join(fetching).pipe(Effect.timeout("5 seconds")), { hello: "world" })
            assert.deepStrictEqual(yield* run(page, origin, `return fetch('/json?next').then((r) => r.json())`), {
              hello: "world"
            })
            assert.strictEqual(yield* route.hits, 1)
          }),
        timeout
      )

      // A handler still running when its route goes finishes, and its fallthrough reaches the routes below
      for (const ends of ["remove", "close its scope"] as const) {
        it.effect(
          `falls through to the route below when a running handler's route is removed: ${ends}`,
          () =>
            Effect.gen(function*() {
              const { origin } = yield* site
              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* SharedContext.newPage
                const below = yield* page.route(`${origin}/api/**`, () => Route.fulfill(json({ from: "below" })))
                const release = yield* Deferred.make<void>()
                const upperScope = yield* Scope.make()
                const upper = yield* page.route(
                  `${origin}/api/**`,
                  () => Effect.andThen(Deferred.await(release), Route.fallthrough)
                ).pipe(Scope.provide(upperScope))
                const { value: result, warnings } = yield* withWarnings(Effect.gen(function*() {
                  const fetching = yield* run(page, origin, `return fetch('/api/user').then((r) => r.json())`).pipe(
                    Effect.forkChild
                  )
                  yield* upper.hits.waitFor((hits) => hits >= 1)
                  yield* ends === "remove" ? upper.remove : Scope.close(upperScope, Exit.void)
                  yield* Deferred.succeed(release, undefined)
                  return yield* Fiber.join(fetching)
                }))
                assert.deepStrictEqual(result, { from: "below" })
                assert.strictEqual(yield* below.hits, 1)
                assert.deepStrictEqual(warnings, [])
              }))
            }),
          timeout
        )
      }
      for (const transition of ["install", "replace"] as const) {
        it.effect(
          `respects response interception capability after ${transition} while the server holds a response`,
          () =>
            Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              let arrived!: () => void
              const arrival = new Promise<void>((resolve) => {
                arrived = resolve
              })
              let release!: () => void
              let hold = true
              const server = yield* Effect.acquireRelease(
                Effect.promise(() =>
                  new Promise<http.Server>((resolve, reject) => {
                    const server = http.createServer((request, response) => {
                      const send = () => {
                        response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" })
                        response.end("<title>network</title>")
                      }
                      if (request.url === "/held" && hold) {
                        hold = false
                        release = send
                        arrived()
                      } else send()
                    })
                    server.once("error", reject)
                    server.listen(0, "127.0.0.1", () => resolve(server))
                  })
                ),
                (server) =>
                  Effect.promise(() =>
                    new Promise<void>((resolve) => {
                      server.close(() => resolve())
                      server.closeAllConnections()
                    })
                  )
              )
              const origin = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`
              const seen: Array<string> = []
              const previous = transition === "replace"
                ? yield* page.route(`${origin}/held`, () =>
                  Effect.sync(() => {
                    seen.push("previous")
                  }).pipe(Effect.andThen(Route.continue)), { phase: "response" })
                : undefined
              const navigation = yield* page.goto(`${origin}/held`).pipe(Effect.forkChild)
              yield* Effect.promise(() => arrival).pipe(Effect.timeout("10 seconds"))
              const current = yield* page.route(`${origin}/held`, () =>
                Effect.sync(() => {
                  seen.push("current")
                }).pipe(Effect.andThen(Route.continue)), { phase: "response" })
              if (previous) {
                yield* previous.remove
              }
              release()
              yield* Fiber.join(navigation)
              assert.strictEqual(yield* page.title, "network")
              const intercepted = transition === "replace" || responseRouteInFlight[name]
              assert.deepStrictEqual(seen, intercepted ? ["current"] : [])
              assert.strictEqual(yield* current.hits, intercepted ? 1 : 0)
              if (previous) {
                assert.strictEqual(yield* previous.hits, 0)
              }
              // Requests started after declaration returns must be routed on every backend.
              seen.length = 0
              yield* page.goto(`${origin}/held`)
              assert.deepStrictEqual(seen, ["current"])
              assert.strictEqual(yield* current.hits, intercepted ? 2 : 1)
              yield* current.remove
              yield* page.goto(`${origin}/after`, { waitUntil: "load" })
              assert.strictEqual(yield* page.title, "network")
              assert.deepStrictEqual(seen, ["current"])
            }),
          timeout
        )
      }

      it.effect("runs call site 7's route on a page of ours: blocked calls, counted", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            const blocked = yield* page.route(`${origin}/analytics/**`, () => Route.abort())
            const result = yield* run(
              page,
              origin,
              `return Promise.all([1, 2, 3].map((n) => fetch('/analytics/hit/' + n).then(() => 'sent', () => 'blocked')))`
            )
            assert.deepStrictEqual(result, ["blocked", "blocked", "blocked"])
            assert.strictEqual(yield* blocked.hits, 3)
          }))
        }), timeout)

      it.effect(
        "fulfills, continues with changes, and falls through from a page's route to its context's",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.context.route(`${origin}/api/**`, () => Route.fulfill(json({ from: "context" })))
              yield* page.route(
                `${origin}/api/user`,
                (intercepted) =>
                  intercepted.request.method === "POST" ? Route.fulfill(json({ from: "page" })) : Route.fallthrough
              )
              yield* page.route(
                `${origin}/echo*`,
                () =>
                  Route.continueWith((request) =>
                    request.pipe(HttpClientRequest.setHeader("x-test", "1"), HttpClientRequest.bodyText("changed"))
                  )
              )
              const result = yield* run(
                page,
                origin,
                `const read = (url, init) => fetch(url, init).then((r) => r.json());
               const echo = await read('/echo', { method: 'POST', body: 'hello' });
               return [await read('/api/user'), await read('/api/user', { method: 'POST' }), await read('/api/other'), echo.headers['x-test'], echo.body]`
              )
              assert.deepStrictEqual(result, [
                { from: "context" },
                { from: "page" },
                { from: "context" },
                "1",
                "changed"
              ])
            }))
          }),
        timeout
      )

      it.effect("gives a fulfilled raw body with no length the length of its bytes", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            // 20 bytes, typed, and with no content-length of the caller's
            const body = "<p>twenty bytes!</p>"
            yield* page.route(
              `${origin}/sized`,
              () => Route.fulfill(HttpServerResponse.raw(new TextEncoder().encode(body), { contentType: "text/html" }))
            )
            const navigation = yield* page.goto(`${origin}/sized`)
            assert(navigation._tag === "Committed" && Option.isSome(navigation.response), navigation._tag)
            assert.strictEqual(navigation.response.value.headers["content-length"], "20")
            assert.deepStrictEqual(
              yield* run(
                page,
                origin,
                `return fetch('/sized').then(async (r) => [r.headers.get('content-length'), (await r.text()).length])`
              ),
              ["20", 20]
            )
          }))
        }), timeout)

      it.effect("fulfills HEAD with the representation length and no body", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.route(
              `${origin}/head`,
              () =>
                Route.fulfill(HttpServerResponse.raw(new TextEncoder().encode("abc"), { contentType: "text/plain" }))
            )
            assert.deepStrictEqual(
              yield* run(
                page,
                origin,
                `return fetch('/head', { method: 'HEAD' }).then(async (r) => [r.headers.get('content-length'), await r.text()])`
              ),
              ["3", ""]
            )
          }))
        }), timeout)

      it.effect(
        "preserves encoding metadata when a fulfilled response has no message body",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* SharedContext.newPage
            const body = zlib.gzipSync("representation")
            const headers = { "content-encoding": "gzip", "content-length": String(body.length) }
            yield* page.route(`${origin}/head`, () => Route.fulfill(HttpServerResponse.uint8Array(body, { headers })))
            yield* page.route(
              `${origin}/unmodified`,
              () => Route.fulfill(HttpServerResponse.empty({ status: 304, headers }))
            )
            assert.deepStrictEqual(
              yield* run(
                page,
                origin,
                `return Promise.all([fetch('/head', { method: 'HEAD' }), fetch('/unmodified')].map(async (pending) => {
                try {
                  const response = await pending
                  return [response.status, response.headers.get('content-encoding'), response.headers.get('content-length'), await response.text()]
                } catch (error) {
                  return String(error)
                }
              }))`
              ),
              [[200, "gzip", String(body.length), ""], [304, "gzip", String(body.length), ""]]
            )
          }),
        timeout
      )

      it.effect(
        "fulfills HEAD at the response phase with the caller's length and no body",
        () =>
          Effect.gen(function*() {
            if (!(yield* supports("interception.responseFulfill"))) {
              return
            }
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const methods: Array<string> = []
              yield* page.route(`${origin}/json`, (intercepted) => {
                methods.push(intercepted.request.method)
                return Route.fulfill(HttpServerResponse.raw(new TextEncoder().encode("abc"), {
                  contentType: "text/plain",
                  headers: { "content-length": "42" }
                }))
              }, { phase: "response" })
              assert.deepStrictEqual(
                yield* run(
                  page,
                  origin,
                  `return fetch('/json', { method: 'HEAD' }).then(async (r) => [r.headers.get('content-length'), await r.text()])`
                ),
                ["42", ""]
              )
              assert.deepStrictEqual(methods, ["HEAD"])
            }))
          }),
        timeout
      )

      it.effect(
        "passes a changed request to the routes below, which continue it as changed",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const seen: Array<unknown> = []
              yield* page.route(`${origin}/echo*`, (intercepted) =>
                Effect.gen(function*() {
                  const body = yield* intercepted.requestBody
                  const { headers, method } = intercepted.request
                  seen.push([
                    method,
                    headers["x-added"],
                    headers["x-removed"],
                    Option.map(body, (bytes) => new TextDecoder().decode(bytes))
                  ])
                  return yield* Route.continue
                }))
              yield* page.route(`${origin}/echo*`, () =>
                Route.fallthroughWith((request) =>
                  request.pipe(
                    HttpClientRequest.setHeader("x-added", "1"),
                    HttpClientRequest.removeHeader("x-removed"),
                    HttpClientRequest.setMethod("PUT"),
                    HttpClientRequest.bodyText("changed")
                  )
                ))
              const result = yield* run(
                page,
                origin,
                `const echo = await fetch('/echo', { method: 'POST', headers: { 'x-removed': '1' }, body: 'hello' }).then((r) => r.json());
               return [echo.method, echo.headers['x-added'], echo.headers['x-removed'] ?? null, echo.body]`
              )
              assert.deepStrictEqual(seen, [["PUT", "1", undefined, Option.some("changed")]])
              assert.deepStrictEqual(result, ["PUT", "1", null, "changed"])
            }))
          }),
        timeout
      )

      it.effect(
        "gives the headers a continue changes as the ones the request was sent with",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.route(`${origin}/echo*`, () =>
                Route.continueWith((request) =>
                  request.pipe(
                    HttpClientRequest.removeHeader("x-removed"),
                    HttpClientRequest.setHeader("x-added", "1")
                  )
                ))
              const request = yield* NetworkRequest.next(page, { url: `${origin}/echo` })
              // The cookie is the echo's alone, and gone before the next case
              const result = yield* run(
                page,
                origin,
                `document.cookie = 'flavor=oat; path=/echo';
               const echo = await fetch('/echo', { headers: { 'x-removed': '1', 'x-kept': '1' } }).then((r) => r.json());
               document.cookie = 'flavor=; path=/echo; max-age=0';
               return ['x-removed', 'x-kept', 'x-added'].map((name) => echo.headers[name] ?? null)`
              )
              const sent = yield* NetworkRequest.headersSent(page, yield* request).pipe(Deadline.within("1 second"))
              assert.deepStrictEqual(
                [
                  result,
                  ["x-removed", "x-kept", "x-added"].map((name) => sent[name] ?? null)
                ],
                [[null, "1", "1"], [null, "1", "1"]]
              )
              // WebKit's completion metrics include the cookie for a routed request that finishes.
              assert.include(sent.cookie, "flavor=oat")
            }))
          }),
        timeout
      )

      it.effect("settles changed sent headers when a response body is aborted", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.route(`${origin}/events`, () =>
              Route.continueWith((request) =>
                request.pipe(
                  HttpClientRequest.removeHeader("x-removed"),
                  HttpClientRequest.setHeader("x-added", "1")
                )
              ))
            const request = yield* NetworkRequest.next(page, { url: `${origin}/events` })
            const result = yield* run(
              page,
              origin,
              `const controller = new AbortController();
               const response = await fetch('/events', { signal: controller.signal, headers: { 'x-removed': '1' } });
               const body = response.text();
               controller.abort();
               return body.then(() => 'finished', () => 'aborted')`
            )
            assert.strictEqual(result, "aborted")
            const sent = yield* NetworkRequest.headersSent(page, yield* request).pipe(Deadline.within("1 second"))
            assert.isUndefined(sent["x-removed"])
            assert.strictEqual(sent["x-added"], "1")
          }))
        }), timeout)

      it.effect("reports the body length after a header-only continue", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.route(`${origin}/echo*`, () => Route.continueWith(HttpClientRequest.setHeader("x-added", "1")))
            const request = yield* NetworkRequest.next(page, { url: `${origin}/echo` })
            const received = yield* run(
              page,
              origin,
              `const echo = await fetch('/echo', { method: 'POST', body: 'hello' }).then((r) => r.json());
               return [echo.headers['x-added'], echo.headers['content-length']]`
            )
            const sent = yield* NetworkRequest.headersSent(page, yield* request).pipe(Deadline.within("1 second"))
            assert.deepStrictEqual(received, ["1", "5"])
            assert.strictEqual(sent["content-length"], "5")
          }))
        }), timeout)

      it.effect(
        "preserves content type for later routes and the server after a header-only change",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const seen: Array<string | undefined> = []
              yield* page.route(`${origin}/echo*`, ({ request }) => {
                seen.push(request.headers["content-type"])
                return Route.continue
              })
              yield* page.route(
                `${origin}/echo*`,
                () => Route.fallthroughWith(HttpClientRequest.setHeader("x-added", "yes"))
              )
              const result = yield* run(
                page,
                origin,
                `const echo = await fetch('/echo', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).then((r) => r.json());
               return [echo.headers['content-type'] ?? null, echo.body, echo.headers['x-added']]`
              )
              assert.deepStrictEqual([seen, result], [["application/json"], ["application/json", "{}", "yes"]])
            }))
          }),
        timeout
      )

      it.effect("sends the browser's cookie when a continue sets Cookie", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const context = yield* Browser.newContext()
            yield* context.cookies.set({ name: "original", value: "value", scope: { url: origin } })
            const page = yield* context.newPage
            yield* page.route(
              `${origin}/echo*`,
              () => Route.continueWith(HttpClientRequest.setHeader("cookie", "overridden=value"))
            )
            const result = yield* run(
              page,
              origin,
              `return fetch('/echo').then((r) => r.json()).then((r) => r.headers.cookie ?? null)`
            )
            assert.strictEqual(result, "original=value")
          }))
        }), timeout)

      it.effect(
        "sends a cookie set while the route ran when a continue changes another header",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const context = yield* Browser.newContext()
              yield* context.cookies.set({ name: "foo", value: "v1", scope: { url: origin } })
              const page = yield* context.newPage
              yield* page.route(`${origin}/echo*`, () =>
                Effect.gen(function*() {
                  yield* page.context.cookies.set({ name: "foo", value: "v2", scope: { url: origin } })
                  return yield* Route.continueWith(HttpClientRequest.setHeader("x-other", "1"))
                }))
              const result = yield* run(
                page,
                origin,
                `return fetch('/echo').then((r) => r.json()).then((r) => [r.headers.cookie ?? null, r.headers['x-other'] ?? null])`
              )
              // Without it, the request sends the cookie it had when it paused
              assert.deepStrictEqual(result, [continueSendsCurrentCookies[name] ? "foo=v2" : "foo=v1", "1"])
              const { entries } = yield* NetworkRequest.history(page, { url: `${origin}/echo` })
              const continued = Option.getOrThrow(yield* NetworkRequest.continued(page, entries[0]!))
              const expectedCookie = continueSendsCurrentCookies[name] ? "foo=v2" : "foo=v1"
              const sent = (yield* fullySupports("network.headersSent"))
                ? (yield* NetworkRequest.headersSent(page, entries[0]!)).cookie
                : expectedCookie
              // A cookie the record includes must be the one the server received.
              assert.deepStrictEqual(
                { continued: continued.headers.cookie ?? expectedCookie, sent },
                { continued: expectedCookie, sent: expectedCookie }
              )
            }))
          }),
        timeout
      )

      it.effect("keeps fetch credentials omitted when a continue changes another header", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const context = yield* Browser.newContext()
            yield* context.cookies.set({ name: "secret", value: "1", scope: { url: origin } })
            const page = yield* context.newPage
            yield* page.route(`${origin}/echo*`, () => Route.continueWith(HttpClientRequest.setHeader("x-other", "1")))
            const result = yield* run(
              page,
              origin,
              `return fetch('/echo', { credentials: 'omit' }).then(r => r.json()).then(r => r.headers.cookie ?? null)`
            )
            assert.strictEqual(result, null)
          }))
        }), timeout)

      it.effect(
        "keeps Lax but excludes Strict cookies on a cross-site navigation with changed headers",
        () =>
          Effect.gen(function*() {
            const { crossSite, origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const context = yield* Browser.newContext()
              yield* context.cookies.set({ name: "lax", value: "1", scope: { url: crossSite }, sameSite: "lax" })
              yield* context.cookies.set({ name: "strict", value: "1", scope: { url: crossSite }, sameSite: "strict" })
              const page = yield* context.newPage
              yield* page.route(
                `${crossSite}/echo*`,
                () => Route.continueWith(HttpClientRequest.setHeader("x-other", "1"))
              )
              yield* page.goto(fixtureUrl(origin, `<a href="${crossSite}/echo">go</a>`))
              yield* page.locator("a").click()
              yield* Expect.that(
                page.url,
                Condition.make("at echo", (url) => url === `${crossSite}/echo`)
              )
              const result = yield* page.evaluateInMainWorld(() =>
                JSON.parse(document.body.textContent!).headers.cookie
              )
              assert.strictEqual(result, "lax=1")
            }))
          }),
        timeout
      )

      // A continued request on Firefox carries the Cookie header Firefox chose when the request paused, so a strict
      // cookie of another public-suffix site stays out, though the URL alone would match it.
      if (name === "Firefox") {
        it.effect(
          "keeps distinct public-suffix sites separate when a continue changes another header",
          () =>
            Effect.gen(function*() {
              yield* Effect.scoped(Effect.gen(function*() {
                const sockets = new Set<net.Socket>()
                const track = (socket: net.Socket) => {
                  sockets.add(socket)
                  socket.on("close", () => sockets.delete(socket))
                  socket.on("error", () => socket.destroy())
                }
                const directory = yield* Effect.acquireRelease(
                  Effect.sync(() => fs.mkdtempSync(path.join(os.tmpdir(), "strider-psl-"))),
                  (directory) => Effect.sync(() => fs.rmSync(directory, { recursive: true, force: true }))
                )
                const key = path.join(directory, "key.pem")
                const cert = path.join(directory, "cert.pem")
                execFileSync(openssl, [
                  "req",
                  "-x509",
                  "-newkey",
                  "ec",
                  "-pkeyopt",
                  "ec_paramgen_curve:prime256v1",
                  "-nodes",
                  "-keyout",
                  key,
                  "-out",
                  cert,
                  "-days",
                  "1",
                  "-subj",
                  "/CN=a.co.uk",
                  "-addext",
                  "subjectAltName=DNS:a.co.uk,DNS:b.co.uk"
                ], { stdio: "ignore" })
                // The TLS server answers both sites; the proxy tunnels each CONNECT to it, without DNS
                const tls = yield* Effect.acquireRelease(
                  Effect.callback<https.Server>((resume) => {
                    const server = https.createServer(
                      { key: fs.readFileSync(key), cert: fs.readFileSync(cert) },
                      (request, response) => {
                        const url = new URL(request.url!, `https://${request.headers.host}`)
                        if (url.pathname === "/echo") {
                          response.writeHead(200, {
                            "content-type": "application/json",
                            "access-control-allow-origin": "https://a.co.uk",
                            "access-control-allow-credentials": "true"
                          })
                          response.end(JSON.stringify(request.headers.cookie ?? null))
                        } else {
                          response.writeHead(200, { "content-type": "text/html" })
                          response.end(url.searchParams.get("html") ?? "")
                        }
                      }
                    )
                    server.on("connection", track)
                    server.listen(0, "127.0.0.1", () => resume(Effect.succeed(server)))
                  }),
                  (server) =>
                    Effect.callback<void>((resume) => {
                      server.closeAllConnections()
                      server.close(() => resume(Effect.void))
                    })
                )
                const tlsPort = (tls.address() as net.AddressInfo).port
                const proxy = yield* Effect.acquireRelease(
                  Effect.callback<http.Server>((resume) => {
                    const server = http.createServer((_request, response) => {
                      response.writeHead(502)
                      response.end()
                    })
                    server.on("connect", (request, socket, head) => {
                      const target = new URL(`http://${request.url}`)
                      if (target.hostname !== "a.co.uk" && target.hostname !== "b.co.uk") {
                        socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n")
                        return
                      }
                      const upstream = net.connect(tlsPort, "127.0.0.1", () => {
                        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n")
                        upstream.write(head)
                        socket.pipe(upstream).pipe(socket)
                      })
                      track(upstream)
                      upstream.on("error", () => socket.destroy())
                      socket.on("error", () => upstream.destroy())
                      socket.on("close", () => upstream.destroy())
                    })
                    server.on("connection", track)
                    server.listen(0, "127.0.0.1", () => resume(Effect.succeed(server)))
                  }),
                  (server) =>
                    Effect.callback<void>((resume) => {
                      for (const socket of sockets) {
                        socket.destroy()
                      }
                      server.closeAllConnections()
                      server.close(() => resume(Effect.void))
                    })
                )
                const context = yield* Browser.newContext({
                  acceptInsecureCerts: true,
                  proxy: { server: `http://127.0.0.1:${(proxy.address() as net.AddressInfo).port}`, bypass: [] }
                })
                // Both are b.co.uk's, in a.co.uk's partition, which a fetch from a.co.uk is in: only SameSite tells them
                // apart, and only strict is withheld from a cross-site request
                for (const sameSite of ["strict", "none"] as const) {
                  yield* context.cookies.set({
                    name: sameSite,
                    value: "1",
                    scope: { url: "https://b.co.uk" },
                    sameSite,
                    partitionKey: {
                      _tag: "Partitioned",
                      topLevelSite: Url.Site.make("https://a.co.uk"),
                      crossSiteAncestor: Option.none()
                    }
                  })
                }
                const page = yield* context.newPage
                yield* page.route(
                  "https://b.co.uk/echo",
                  () => Route.continueWith(HttpClientRequest.setHeader("x-other", "1"))
                )
                const result = yield* run(
                  page,
                  "https://a.co.uk",
                  `return fetch('https://b.co.uk/echo', { credentials: 'include' }).then(r => r.json())`
                )
                assert.strictEqual(result, "none=1")
              }))
            }),
          timeout
        )
      }

      it.effect("sends a cross-origin fetch's Origin when a continue removes it", () =>
        Effect.gen(function*() {
          const { crossSite, origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.route(`${crossSite}/echo*`, () => Route.continueWith(HttpClientRequest.removeHeader("origin")))
            const result = yield* run(
              page,
              origin,
              `return fetch('${crossSite}/echo').then((r) => r.json()).then((r) => r.headers.origin ?? null)`
            )
            assert.strictEqual(result, origin)
          }))
        }), timeout)

      it.effect("doesn't send a Trailer header a continue sets", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.route(
              `${origin}/echo*`,
              () => Route.continueWith(HttpClientRequest.setHeader("trailer", "baz"))
            )
            const result = yield* run(
              page,
              origin,
              `return fetch('/echo').then((r) => r.json()).then((r) => r.headers.trailer ?? null)`
            )
            assert.strictEqual(result, null)
          }))
        }), timeout)

      it.effect("removes a body supplied by an earlier route before continuing", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            const bodies: Array<string> = []
            yield* page.route(`${origin}/echo*`, (intercepted) =>
              Effect.gen(function*() {
                const body = yield* intercepted.requestBody
                bodies.push(Option.match(body, {
                  onNone: () => "",
                  onSome: (bytes) => new TextDecoder().decode(bytes)
                }))
                return yield* Route.continue
              }))
            yield* page.route(`${origin}/echo*`, () => Route.fallthroughWith(HttpClientRequest.setBody(HttpBody.empty)))
            yield* page.route(`${origin}/echo*`, () => Route.fallthroughWith(HttpClientRequest.bodyText("replacement")))
            const result = yield* run(
              page,
              origin,
              `return fetch('/echo', { method: 'POST', body: 'original' }).then((r) => r.json()).then((r) => r.body)`
            )
            assert.deepStrictEqual([bodies, result], [[""], ""])
            const { entries } = yield* NetworkRequest.history(page, { url: `${origin}/echo` })
            const continued = Option.getOrThrow(yield* NetworkRequest.continued(page, entries[0]!))
            assert.deepStrictEqual(continued.body, Option.some(new Uint8Array(0)))
            assert.strictEqual(continued.headers["content-length"], "0")
          }))
        }), timeout)

      it.effect("matches the routes below a changed request against its new URL", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            const seen: Array<string> = []
            const below = yield* page.route(`${origin}/echo*`, (intercepted) => {
              seen.push(intercepted.request.url)
              return Route.continueWith(HttpClientRequest.setHeader("x-last", "1"))
            })
            yield* page.route(`${origin}/json*`, () =>
              Route.fallthroughWith((request) =>
                request.pipe(
                  HttpClientRequest.setUrl(`${origin}/echo?moved`),
                  HttpClientRequest.setHeader("x-first", "1")
                )
              ))
            const result = (yield* run(page, origin, `return fetch('/json').then((r) => r.json())`)) as {
              readonly url?: string
              readonly headers?: Record<string, string>
            }
            assert.deepStrictEqual(seen, [`${origin}/echo?moved`])
            assert.strictEqual(yield* below.hits, 1)
            const { entries } = yield* NetworkRequest.history(page, { url: `${origin}/json` })
            const continued = yield* NetworkRequest.continued(page, entries[0]!)
            if (yield* fullySupports("interception.continueUrl")) {
              const changed = Option.getOrThrow(continued)
              assert.deepStrictEqual(
                [changed.url, changed.headers["x-first"], changed.headers["x-last"]],
                [`${origin}/echo?moved`, "1", "1"]
              )
            } else assert.deepStrictEqual(continued, Option.none())
            // A backend that can't send a request to a new URL refuses the change, and the request continues as it was
            if (yield* fullySupports("interception.continueUrl")) {
              assert.deepStrictEqual(
                [result.url, result.headers?.["x-first"], result.headers?.["x-last"]],
                ["/echo?moved", "1", "1"]
              )
            } else {
              assert.deepStrictEqual(result as unknown, { hello: "world" })
            }
          }))
        }), timeout)

      // Every backend sends a navigation on to a new URL on its site, which Firefox can't do for a subresource
      it.effect(
        "sends a navigation a route continues with a new URL on the same site to it",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.route(
                `${origin}/moved*`,
                () => Route.continueWith(HttpClientRequest.setUrl(`${origin}/echo-page?to`))
              )
              yield* page.goto(`${origin}/moved`)
              yield* Expect.toHaveText(page.locator("#echo"), `GET /echo-page?to ${new URL(origin).host} body=`)
            }))
          }),
        timeout
      )

      // A navigation, since Firefox sends a fetch to no new URL
      it.effect(
        "reads the request a route's continue sent, beside the one the page made",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.route(`${origin}/moved*`, () =>
                Route.continueWith((request) =>
                  request.pipe(
                    HttpClientRequest.setUrl(`${origin}/echo-page?to`),
                    HttpClientRequest.setMethod("POST"),
                    HttpClientRequest.setHeader("x-changed", "yes"),
                    HttpClientRequest.bodyText("changed=1", "application/x-www-form-urlencoded")
                  )
                ))
              yield* page.goto(`${origin}/moved`)
              yield* Expect.toHaveText(
                page.locator("#echo"),
                `POST /echo-page?to ${new URL(origin).host} body=changed=1`
              )
              const { entries } = yield* NetworkRequest.history(page, { resourceType: "document" })
              assert.deepStrictEqual(entries.map(({ method, url }) => [method, url]), [["GET", `${origin}/moved`]])
              assert.isUndefined(entries[0]!.headers["x-changed"])
              const continued = Option.getOrThrow(yield* NetworkRequest.continued(page, entries[0]!))
              assert.deepStrictEqual([continued.method, continued.url], ["POST", `${origin}/echo-page?to`])
              assert.deepStrictEqual(
                ["x-changed", "content-type", "content-length"].map((name) => continued.headers[name]),
                ["yes", "application/x-www-form-urlencoded", "9"]
              )
              assert.strictEqual(new TextDecoder().decode(Option.getOrThrow(continued.body)), "changed=1")
            }))
          }),
        timeout
      )

      it.effect(
        "reads a body a route cleared as empty, and nothing for a request no route changed",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.route(
                `${origin}/echo?cleared`,
                () => Route.continueWith(HttpClientRequest.setBody(HttpBody.empty))
              )
              yield* page.route(
                `${origin}/echo?header`,
                () => Route.fallthroughWith(HttpClientRequest.setHeader("x-changed", "yes"))
              )
              yield* page.route(`${origin}/echo?same`, () => Route.continue)
              // Refused on every backend, so the request goes on as the page made it
              yield* page.route(
                `${origin}/echo?refused`,
                () => Route.continueWith(HttpClientRequest.setUrl("file:///tmp/foo"))
              )
              const cleared = yield* NetworkRequest.next(page, {
                url: `${origin}/echo?cleared`,
                body: (message) => message.text
              })
              const names = ["cleared", "header", "same", "refused", "unrouted"]
              const bodies = yield* run(
                page,
                origin,
                `const bodies = []
              for (const name of ${JSON.stringify(names)}) {
                const response = await fetch('/echo?' + name, { method: 'POST', body: 'original' })
                bodies.push((await response.json()).body)
              }
              return bodies`
              )
              assert.deepStrictEqual(bodies, ["", "original", "original", "original", "original"])
              // The subscription's body is the page's
              assert.deepStrictEqual((yield* cleared).body, Option.some("original"))
              const continued = yield* Effect.forEach(names, (name) =>
                Effect.gen(function*() {
                  const { entries } = yield* NetworkRequest.history(page, { url: `${origin}/echo?${name}` })
                  assert.strictEqual(entries.length, 1)
                  return yield* NetworkRequest.continued(page, entries[0]!)
                }))
              const [clearedBody, header, ...unchanged] = continued
              assert.deepStrictEqual(Option.getOrThrow(clearedBody!).body, Option.some(new Uint8Array(0)))
              const { body, headers, method, url } = Option.getOrThrow(header!)
              assert.deepStrictEqual([url, method, headers["x-changed"]], [`${origin}/echo?header`, "POST", "yes"])
              // The route left the body alone
              assert.deepStrictEqual(body, Option.none())
              assert.deepStrictEqual(unchanged, [Option.none(), Option.none(), Option.none()])
            }))
          }),
        timeout
      )

      it.effect(
        "sends a navigation a route continues with a URL on another site to it, where the backend can",
        () =>
          Effect.gen(function*() {
            const { crossSite, origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.route(
                `${origin}/echo-page*`,
                () => Route.continueWith(HttpClientRequest.setUrl(`${crossSite}/echo-page?to`))
              )
              yield* page.goto(`${origin}/echo-page?from`)
              // Firefox refuses it, as the new document would crash the page, and the request continues as it was
              yield* Expect.toHaveText(
                page.locator("#echo"),
                (yield* fullySupports("interception.continueUrl"))
                  ? `GET /echo-page?to ${new URL(crossSite).host} body=`
                  : `GET /echo-page?from ${new URL(origin).host} body=`
              )
            }))
          }),
        timeout
      )

      it.effect(
        "refuses a route's continue with a URL of another scheme, and the request goes to its own URL",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.route(
                `${origin}/echo-page*`,
                () => Route.continueWith(HttpClientRequest.setUrl("file:///tmp/foo"))
              )
              yield* page.goto(`${origin}/echo-page?from`)
              yield* Expect.toHaveText(page.locator("#echo"), `GET /echo-page?from ${new URL(origin).host} body=`)
            }))
          }),
        timeout
      )

      it.effect(
        "sends a form's POST a route continues with a new URL to it, with its body",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.route(
                `${origin}/moved*`,
                () => Route.continueWith(HttpClientRequest.setUrl(`${origin}/echo-page?to`))
              )
              yield* page.goto(fixtureUrl(
                origin,
                `<form method="post" action="/moved"><input name="x" value="sent"><button>go</button></form>`
              ))
              yield* page.locator("button").click()
              yield* Expect.toHaveText(page.locator("#echo"), `POST /echo-page?to ${new URL(origin).host} body=x=sent`)
            }))
          }),
        timeout
      )

      it.effect("sends a frame's navigation a route continues with a new URL to it", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.route(
              `${origin}/moved*`,
              () => Route.continueWith(HttpClientRequest.setUrl(`${origin}/echo-page?to`))
            )
            yield* page.goto(fixtureUrl(origin, `<iframe src="/moved"></iframe>`))
            yield* Expect.toHaveText(
              page.frame(page.locator("iframe")).locator("#echo"),
              `GET /echo-page?to ${new URL(origin).host} body=`
            )
          }))
        }), timeout)

      /**
       * Runs `code` in a page whose route on `/redirect-to` continues with `change`, and reads what the redirect's
       * target, the site's echo, saw. Where only a redirect's first hop pauses, the change can't reach a later hop,
       * so the case checks only that the request arrived.
       */
      const redirected = Effect.fnUntraced(function*(
        change: (request: HttpClientRequest.HttpClientRequest) => HttpClientRequest.HttpClientRequest,
        code: string,
        expected: ReadonlyArray<unknown>,
        from?: string
      ) {
        const origin = from ?? (yield* site).origin
        yield* Effect.scoped(Effect.gen(function*() {
          const page = yield* SharedContext.newPage
          const routed = yield* page.route(`${origin}/redirect-to**`, () => Route.continueWith(change))
          const result = (yield* run(page, origin, code)) as ReadonlyArray<unknown>
          assert.strictEqual(yield* routed.hits, 1)
          const { entries } = yield* NetworkRequest.history(page, { url: `${origin}/redirect-to**` })
          assert.isTrue(Option.isSome(yield* NetworkRequest.continued(page, entries[0]!)))
          const final = yield* NetworkRequest.history(page, { url: "**/echo" })
          const last = final.entries.find((request) => new URL(request.url).pathname === "/echo")!
          assert.deepStrictEqual(yield* NetworkRequest.continued(page, last), Option.none())
          if (yield* fullySupports("interception.redirects")) {
            assert.deepStrictEqual(result, expected)
          } else {
            assert.strictEqual(result[0], expected[0])
          }
        }))
      })

      it.effect("carries a header a continue sets to the redirect's target", () =>
        redirected(
          HttpClientRequest.setHeader("x-set", "1"),
          `const echo = await fetch('/redirect-to?to=/echo').then((r) => r.json());
           return [echo.url, echo.headers['x-set'] ?? null]`,
          ["/echo", "1"]
        ), timeout)

      it.effect(
        "carries a later route restoring the original header through the next redirect",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const seen: Array<string | undefined> = []
              yield* page.route(`${origin}/redirect-to**`, (intercepted) => {
                const later = new URL(intercepted.request.url).searchParams.has("later")
                seen.push(intercepted.request.headers["x-chain"])
                return Route.continueWith(HttpClientRequest.setHeader("x-chain", later ? "original" : "changed"))
              })
              const next = `/redirect-to?later=1&to=/echo`
              const firstUrl = `${origin}/redirect-to?to=${encodeURIComponent(next)}`
              const first = yield* NetworkRequest.next(page, { url: firstUrl })
              const second = yield* NetworkRequest.next(page, { url: `${origin}${next}` })
              const last = yield* NetworkRequest.next(page, { url: `${origin}/echo` })
              const result = yield* run(
                page,
                origin,
                `return fetch('/redirect-to?to=${encodeURIComponent(next)}', {
              headers: { 'x-chain': 'original' }
            }).then((r) => r.json()).then((r) => r.headers['x-chain'])`
              )
              assert.strictEqual((yield* NetworkRequest.headersSent(page, yield* first))["x-chain"], "changed")
              assert.strictEqual((yield* NetworkRequest.headersSent(page, yield* last))["x-chain"], result)
              if (yield* fullySupports("interception.redirects")) {
                assert.deepStrictEqual(seen, ["original", "changed"])
                assert.strictEqual(result, "original")
                assert.strictEqual((yield* NetworkRequest.headersSent(page, yield* second))["x-chain"], "original")
              }
            }))
          }),
        timeout
      )

      it.effect("keeps a header a continue removes off the redirect's target", () =>
        redirected(
          HttpClientRequest.removeHeader("x-removed"),
          `const echo = await fetch('/redirect-to?to=/echo', { headers: { 'x-removed': '1' } }).then((r) => r.json());
           return [echo.url, echo.headers['x-removed'] ?? null]`,
          ["/echo", null]
        ), timeout)

      it.effect(
        "carries a set header, but not the body's headers, when a redirect turns a POST into a GET",
        () =>
          redirected(
            HttpClientRequest.setHeader("x-set", "1"),
            `const echo = await fetch('/redirect-to?status=303&to=/echo', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'hello' }).then((r) => r.json());
           return [echo.url, echo.method, echo.headers['x-set'] ?? null, echo.headers['content-type'] ?? null, echo.body]`,
            ["/echo", "GET", "1", null, ""]
          ),
        timeout
      )

      it.effect("carries a header a continue sets to a cross-origin redirect's target", () =>
        Effect.gen(function*() {
          const { crossSite, origin } = yield* site
          const code = `const echo = await fetch('/redirect-to?to=${
            encodeURIComponent(`${crossSite}/echo`)
          }').then((r) => r.json());
             return [echo.url, echo.headers.host, echo.headers['x-set'] ?? null, echo.headers.origin ?? null]`
          yield* redirected(
            HttpClientRequest.setHeader("x-set", "1"),
            code,
            ["/echo", new URL(crossSite).host, "1", origin],
            origin
          )
        }), timeout)

      it.effect(
        "sends the page's Origin on a cross-origin redirect's hop when a route covers another URL",
        () =>
          Effect.gen(function*() {
            const { crossSite, origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.route(`${origin}/nothing*`, () => Route.continue)
              const result = yield* run(
                page,
                origin,
                `return fetch('/redirect-to?to=${
                  encodeURIComponent(`${crossSite}/echo`)
                }').then((r) => r.json()).then((r) => r.headers.origin ?? null)`
              )
              assert.strictEqual(result, origin)
            }))
          }),
        timeout
      )

      it.effect(
        "ends a changed request's chain with a fulfill, an abort, a failure, or the default",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.route(`${origin}/echo*`, (intercepted) => {
                const { headers, url } = intercepted.request
                return url.endsWith("fulfill")
                  ? Route.fulfill(json({ seen: headers["x-chain"] }))
                  : url.endsWith("abort")
                  ? Route.abort()
                  : url.endsWith("fail")
                  ? Effect.fail("no answer")
                  : Route.fallthrough
              })
              yield* page.route(
                `${origin}/echo*`,
                () => Route.fallthroughWith(HttpClientRequest.setHeader("x-chain", "1"))
              )
              const fulfilled = yield* NetworkRequest.next(page, { url: `${origin}/echo?fulfill` })
              const aborted = yield* NetworkRequest.next(page, { url: `${origin}/echo?abort` })
              const result = yield* run(
                page,
                origin,
                `const read = (url) => fetch(url).then((r) => r.json(), () => 'blocked');
               return [await read('/echo?fulfill'), await read('/echo?abort'), (await read('/echo?fail')).headers['x-chain'], (await read('/echo?default')).headers['x-chain']]`
              )
              for (const observed of [yield* fulfilled, yield* aborted]) {
                const sent = yield* NetworkRequest.headersSent(page, observed).pipe(Deadline.within("1 second"))
                assert.strictEqual(sent["x-chain"], observed.headers["x-chain"])
              }
              assert.deepStrictEqual(result, [{ seen: "1" }, "blocked", "1", "1"])
            }))
          }),
        timeout
      )

      it.effect(
        "hands requests to the route under one with times once it has run that often, fallthrough included",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.route(`${origin}/api/**`, () => Route.fulfill(json({ from: "under" })))
              let runs = 0
              const limited = yield* page.route(
                `${origin}/api/**`,
                () => ++runs === 1 ? Route.fallthrough : Route.fulfill(json({ from: "limited" })),
                { times: 2 }
              )
              const result = yield* run(
                page,
                origin,
                `const read = () => fetch('/api/user').then((r) => r.json()).then((body) => body.from);
               return [await read(), await read(), await read()]`
              )
              assert.deepStrictEqual(result, ["under", "limited", "under"])
              assert.strictEqual(runs, 2)
              assert.strictEqual(yield* limited.hits, 2)
              // Already gone, so removing it again changes nothing
              yield* limited.remove
              assert.deepStrictEqual(yield* run(page, origin, `return fetch('/api/user').then((r) => r.json())`), {
                from: "under"
              })
            }))
          }),
        timeout
      )

      it.effect("runs a route with times: 1 for only one of two requests paused at once", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.route(`${origin}/api/**`, () => Route.fulfill(json({ from: "under" })))
            let runs = 0
            const once = yield* page.route(
              `${origin}/api/**`,
              () => {
                runs++
                return Effect.andThen(Effect.sleep("300 millis"), Route.fulfill(json({ from: "once" })))
              },
              { times: 1 }
            )
            const result = yield* run(
              page,
              origin,
              `const read = (n) => fetch('/api/' + n).then((r) => r.json()).then((body) => body.from);
               return (await Promise.all([read(1), read(2)])).sort()`
            )
            assert.deepStrictEqual(result, ["once", "under"])
            assert.strictEqual(runs, 1)
            assert.strictEqual(yield* once.hits, 1)
          }))
        }), timeout)

      it.effect("reads a request's body, and none when it has none", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            const bodies: Array<string> = []
            yield* page.route(`${origin}/echo*`, (intercepted) =>
              Effect.flatMap(intercepted.requestBody, (body) => {
                bodies.push(Option.match(body, {
                  onNone: () => "none",
                  onSome: (bytes) => new TextDecoder().decode(bytes)
                }))
                return Route.continue
              }))
            yield* run(
              page,
              origin,
              `await fetch('/echo', { method: 'POST', body: 'hello' }); await fetch('/echo'); return 'done'`
            )
            assert.deepStrictEqual(bodies, ["hello", "none"])
          }))
        }), timeout)

      it.effect("continues when a handler fails, and says so", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(`${origin}/hello`)
            yield* page.route(`${origin}/json*`, () => Effect.fail("no answer"))
            const decided = yield* AutoResolution.next(page)
            const result = yield* run(page, origin, `return fetch('/json').then((r) => r.json())`)
            assert.deepStrictEqual(result, { hello: "world" })
            const resolution = yield* decided
            assert.strictEqual(resolution.subject._tag, "PausedRequest")
            assert.strictEqual(resolution.decision, "continue")
          }))
        }), timeout)

      it.effect(
        "sees a response at the response phase, and patches it where the backend can",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const seen: Array<string> = []
              const bodyErrorPatterns: Array<string> = []
              yield* page.route(`${origin}/json?count=42`, (intercepted) =>
                Effect.gen(function*() {
                  seen.push(`${intercepted.response.status} ${intercepted.response.headers["x-test"]}`)
                  const body = yield* intercepted.responseBody.pipe(
                    Diagnostics.withPreset("strict"),
                    Effect.tapError((error) =>
                      Effect.sync(() => {
                        if (Route.isRouteError(error)) {
                          bodyErrorPatterns.push(error.pattern)
                        }
                      })
                    )
                  )
                  const original = JSON.parse(new TextDecoder().decode(body)) as Record<string, unknown>
                  return yield* Route.fulfill(json({ ...original, patched: true }))
                }), { phase: "response" }).pipe(Diagnostics.withPreset("local"))
              const result = yield* run(page, origin, `return fetch('/json?count=42').then((r) => r.json())`)
              assert.deepStrictEqual(seen, ["200 yes"])
              // The body is CDP's alone: elsewhere the handler fails, and the response continues as it was
              assert.deepStrictEqual(bodyErrorPatterns, name === "Chromium" ? [] : [`${origin}/json?count=REDACTED`])
              assert.deepStrictEqual(
                result,
                name === "Chromium" ? { hello: "world", patched: true } : { hello: "world" }
              )
            }))
          }),
        timeout
      )

      it.effect(
        "continues a response with a new status and headers where the backend can",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.route(
                `${origin}/json*`,
                ({ response }) =>
                  Route.continueWith({ status: 203, headers: Headers.set(response.headers, "x-route", "1") }),
                { phase: "response" }
              )
              const result = yield* run(
                page,
                origin,
                `return fetch('/json').then(async (r) => [r.status, r.headers.get('x-route'), r.headers.get('x-test'), await r.text()])`
              )
              // WebKit can't send a paused response on changed (interception.responseHeaders): the default continues it
              assert.deepStrictEqual(
                result,
                name === "WebKit" ? [200, null, "yes", `{"hello":"world"}`] : [203, "1", "yes", `{"hello":"world"}`]
              )
            }))
          }),
        timeout
      )

      for (const change of ["status", "redirect status", "redirect headers"] as const) {
        it.effect(`preserves the unchanged part of a response with changed ${change}`, () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* SharedContext.newPage
            const path = change === "status" ? "/json" : "/redirect"
            yield* page.route(`${origin}${path}`, ({ response }) =>
              Route.continueWith(
                change === "redirect headers"
                  ? { headers: Headers.set(response.headers, "location", "/json") }
                  : { status: change === "status" ? 203 : 307 }
              ), { phase: "response" })
            const response = yield* NetworkResponse.next(page, { url: `${origin}${path}` })
            const delivered = yield* run(page, origin, `return fetch('${path}').then(r => [r.status, r.url])`)
            // Stock WebKit can't send a paused response on changed (interception.responseHeaders): the default
            // continues it, and the redirect lands where the server sent it
            const followsRoute = change === "status" || change === "redirect headers" && name !== "WebKit"
            assert.deepStrictEqual(delivered, [
              change === "status" && name !== "WebKit" ? 203 : 200,
              `${origin}${followsRoute ? "/json" : "/landed"}`
            ])
            const received = yield* response
            assert.strictEqual(
              received.status,
              name === "WebKit"
                ? change === "status" ? 200 : 302
                : change === "status"
                ? 203
                : change === "redirect status"
                ? 307
                : 302
            )
            assert.strictEqual(
              received.headers[change === "status" ? "x-test" : "location"],
              change === "status" ? "yes" : change === "redirect headers" && name !== "WebKit" ? "/json" : "/landed"
            )
          }), timeout)
      }

      // A route's new Location on a redirect is where the page goes; stock WebKit can't send a paused response on
      // changed (interception.responseHeaders), so there the redirect lands where the server sent it
      const redirectChanges = [
        { change: "a relative Location", location: "echo?moved=relative", lands: "/echo?moved=relative" },
        { change: "an absolute Location", location: "absolute", lands: "/echo?moved=absolute" },
        {
          change: "a Location and status together",
          location: "/echo?moved=307",
          status: 307,
          lands: "/echo?moved=307"
        },
        { change: "other headers but not the Location", location: undefined, lands: "/echo?from=server" }
      ] as const
      for (const { change, location, lands, ...rest } of redirectChanges) {
        it.effect(`follows a redirect a response route continues with ${change}`, () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* SharedContext.newPage
            const status = "status" in rest ? rest.status : undefined
            yield* page.route(`${origin}/redirect-to**`, ({ response }) => {
              const headers = Headers.set(response.headers, "x-route", "1")
              return Route.continueWith({
                headers: location === undefined
                  ? headers
                  : Headers.set(
                    headers,
                    "location",
                    location === "absolute" ? `${origin}/echo?moved=absolute` : location
                  ),
                ...(status === undefined ? {} : { status })
              })
            }, { phase: "response" })
            const response = yield* NetworkResponse.next(page, { url: `${origin}/redirect-to**` })
            // A 302 turns a POST into a GET; the route's 307 keeps its method and body
            const seen = yield* run(
              page,
              origin,
              `const r = await fetch('/redirect-to?to=${
                encodeURIComponent("/echo?from=server")
              }', { method: 'POST', body: 'hello' })
              const echo = await r.json()
              return [echo.url, echo.method, echo.body]`
            )
            const followsRoute = location !== undefined && name !== "WebKit"
            const kept = status !== undefined && name !== "WebKit"
            assert.deepStrictEqual(seen, [
              followsRoute ? lands : "/echo?from=server",
              kept ? "POST" : "GET",
              kept ? "hello" : ""
            ])
            const received = yield* response
            assert.strictEqual(received.status, kept ? 307 : 302)
            assert.strictEqual(received.headers["x-route"], name === "WebKit" ? undefined : "1")
          }), timeout)
      }

      it.effect(
        "stores a redirect's cookie and the cookie a route adds beside it once each",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              // A context of its own: the browser stores the cookies
              const page = yield* Browser.newPage()
              yield* page.route(`${origin}/redirect-to**`, ({ response }) =>
                Route.continueWith({
                  headers: Headers.append(
                    Headers.set(response.headers, "location", "/echo?moved=1"),
                    "set-cookie",
                    "routed=1; Path=/"
                  )
                }), { phase: "response" })
              const seen = yield* run(
                page,
                origin,
                `const echo = await fetch('/redirect-to?cookie=server%3D1&to=/echo').then((r) => r.json())
              const again = await fetch('/echo').then((r) => r.json())
              return [echo.url, echo.headers.cookie ?? null, again.headers.cookie ?? null]`
              )
              const cookies = name === "WebKit" ? "server=1" : "server=1; routed=1"
              assert.deepStrictEqual(seen, [name === "WebKit" ? "/echo" : "/echo?moved=1", cookies, cookies])
            }))
          }),
        timeout
      )

      for (const ending of ["route's scope closed", "page closed", "context closed", "aborted"] as const) {
        it.effect(`settles a held response when ${ending}`, () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const scope = yield* Scope.make()
            yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
            const page = ending === "context closed"
              ? yield* Browser.newPage().pipe(Scope.provide(scope))
              : yield* SharedContext.newPage.pipe(Scope.provide(scope))
            yield* page.goto(`${origin}/hello`)
            const entered = yield* Deferred.make<void>()
            const routeScope = yield* Scope.make()
            yield* Effect.addFinalizer(() => Scope.close(routeScope, Exit.void))
            yield* page.route(`${origin}/json`, () =>
              Deferred.succeed(entered, undefined).pipe(
                Effect.andThen(ending === "aborted" ? Route.abort() : Effect.never)
              ), { phase: "response" }).pipe(Scope.provide(routeScope))
            const response = yield* NetworkResponse.next(page, { url: `${origin}/json` })
            const received = yield* response.pipe(Effect.exit, Effect.forkChild)
            const ended = yield* NetworkRequestEnd.next(page, { url: `${origin}/json` })
            yield* page.evaluateInMainWorld(() => {
              void fetch("/json").catch(() => undefined)
              return true
            })
            yield* Deferred.await(entered)
            if (ending === "route's scope closed") {
              // Interrupts the handler, which removing the route would let finish
              yield* Scope.close(routeScope, Exit.void)
              assert.strictEqual((yield* ended)._tag, "Finished")
              const result = yield* Fiber.join(received)
              assert(Exit.isSuccess(result))
              assert.strictEqual(result.value.headers["x-test"], "yes")
            } else if (ending === "aborted") {
              // Stock WebKit refuses response-phase abort and continues the response unchanged.
              assert.strictEqual((yield* ended)._tag, name === "WebKit" ? "Finished" : "Failed")
              if (name === "WebKit") {
                assert(Exit.isSuccess(yield* Fiber.join(received)))
              }
              yield* page.close()
              if (name !== "WebKit") {
                assert(Exit.isFailure(yield* Fiber.join(received)))
              }
            } else {
              if (ending === "page closed") {
                yield* page.close()
              } else yield* Scope.close(scope, Exit.void)
              assert(Exit.isFailure(yield* Fiber.join(received)))
            }
          }), timeout)
      }

      it.effect(
        "decides nothing by default when a page aborts fetches as they start under a route",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* SharedContext.newPage
            yield* page.goto(`${origin}/hello`)
            let hits = 0
            yield* page.route(`${origin}/dropped*`, ({ requestBody }) => {
              const answer = Route.fulfill(HttpServerResponse.text("dropped"))
              // A handler can ask for the body after the browser has already reported the failure.
              return hits++ % 2 === 0 ? Effect.andThen(requestBody, answer) : answer
            })
            yield* page.route(`${origin}/after`, () => Route.fulfill(HttpServerResponse.text("after")))
            yield* page.evaluateInMainWorld(() => {
              for (let i = 0; i < 20; i++) {
                const controller = new AbortController()
                void fetch(`/dropped?${i}`, { signal: controller.signal }).catch(() => {})
                controller.abort()
              }
            })
            // A later request's answer comes after the replies to the answers sent before it
            assert.strictEqual(
              yield* page.evaluateInMainWorld(() => fetch("/after").then((r) => r.text())),
              "after"
            )
            // Chromium can cancel the fetches before it pauses them.
            if (name === "Firefox") {
              assert.isAtLeast(hits, 2)
            }
            assert.deepStrictEqual((yield* AutoResolution.history(page)).entries, [])
          }),
        timeout
      )

      // Stock WebKit accepts the continue and sends nothing: a held request doesn't outlive its frame there
      if (name !== "WebKit") {
        it.effect(
          "sends a held keepalive request on once the frame that started it is removed",
          () =>
            Effect.gen(function*() {
              const { origin, requested } = yield* site
              const page = yield* SharedContext.newPage
              yield* page.goto(`${origin}/hello`)
              const held = yield* Deferred.make<void>()
              const removed = yield* Deferred.make<void>()
              yield* page.route(`${origin}/json?from=keepalive`, () =>
                Deferred.succeed(held, undefined).pipe(
                  Effect.andThen(Deferred.await(removed)),
                  Effect.andThen(Route.continue)
                ))
              const child = `${origin}/fixture?html=${
                encodeURIComponent(`<script>fetch("/json?from=keepalive", { keepalive: true })</script>`)
              }`
              yield* page.evaluateInMainWorld((src) => {
                const frame = document.createElement("iframe")
                frame.src = src
                document.body.append(frame)
              }, child)
              yield* Deferred.await(held)
              yield* page.evaluateInMainWorld(() => document.querySelector("iframe")?.remove())
              yield* Deferred.succeed(removed, undefined)
              yield* requested("/json?from=keepalive")
            }),
          timeout
        )
      }

      it.effect(
        "reports only the original response when a response header change is refused",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* SharedContext.newPage
            yield* page.route(
              `${origin}/json*`,
              ({ response }) => Route.continueWith({ headers: Headers.set(response.headers, "bad header", "value") }),
              {
                phase: "response"
              }
            )
            const response = yield* NetworkResponse.next(page, { url: `${origin}/json` })
            const result = yield* run(page, origin, `return fetch('/json').then(r => r.json())`)
            assert.deepStrictEqual(result, { hello: "world" })
            assert.strictEqual((yield* response).headers["bad header"], undefined)
          }),
        timeout
      )

      it.effect(
        "reports Set-Cookie from a fulfilled navigation and fetch and stores it where supported",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const storesCookies = yield* fullySupports("interception.fulfillSetCookie")
            const expectedCookies = storesCookies ? ["doc=one", "fetched=two"] : []
            yield* Effect.scoped(Effect.gen(function*() {
              // Use a fresh context because the browser may store the cookies.
              const page = yield* Browser.newPage()
              yield* page.route(`${origin}/fulfilled-doc`, () =>
                Route.fulfill(
                  HttpServerResponse.text("<!doctype html><title>fulfilled</title>", {
                    contentType: "text/html",
                    headers: Headers.fromInput({ "set-cookie": "doc=one; Path=/" })
                  })
                ))
              yield* page.route(`${origin}/fulfilled-fetch`, () =>
                Route.fulfill(
                  HttpServerResponse.text("ok", {
                    headers: Headers.fromInput({ "set-cookie": "fetched=two; Path=/" })
                  })
                ))
              const navigationResponse = yield* NetworkResponse.next(page, { url: `${origin}/fulfilled-doc` })
              yield* page.goto(`${origin}/fulfilled-doc`)
              assert.strictEqual((yield* navigationResponse).headers["set-cookie"], "doc=one; Path=/")
              const docCookieAfterNav = yield* page.evaluateInMainWorld(() => document.cookie)
              assert.strictEqual(docCookieAfterNav, storesCookies ? "doc=one" : "")

              const fetchResponse = yield* NetworkResponse.next(page, { url: `${origin}/fulfilled-fetch` })
              const fetchText = yield* page.evaluateInMainWorld(() => fetch("/fulfilled-fetch").then((r) => r.text()))
              assert.strictEqual(fetchText, "ok")
              assert.strictEqual((yield* fetchResponse).headers["set-cookie"], "fetched=two; Path=/")
              const docCookieAfterFetch = yield* page.evaluateInMainWorld(() => document.cookie)
              assert.deepStrictEqual(
                docCookieAfterFetch.split("; ").filter(Boolean).sort(),
                expectedCookies
              )
              const listed = (yield* page.context.cookies.list)
                .map((cookie) => [String(cookie.name), Redacted.value(cookie.value)] as const)
                .sort((a, b) => a[0].localeCompare(b[0]))
              assert.deepStrictEqual(listed, storesCookies ? [["doc", "one"], ["fetched", "two"]] : [])
              const headers = yield* page.evaluateInMainWorld(() =>
                fetch("/headers").then((r) => r.json() as Promise<Record<string, string | undefined>>)
              )
              assert.deepStrictEqual(
                (headers.cookie ?? "").split("; ").filter(Boolean).sort(),
                expectedCookies
              )
            }))
          }),
        timeout
      )

      it.effect(
        "reports the Set-Cookie a route continues a response with in its response event, where the backend can",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              // A context of its own: the browser stores the cookie
              const page = yield* Browser.newPage()
              yield* page.route(
                `${origin}/json*`,
                ({ response }) => Route.continueWith({ headers: Headers.set(response.headers, "set-cookie", "a=b") }),
                { phase: "response" }
              )
              const response = yield* NetworkResponse.next(page, { url: `${origin}/json` })
              yield* run(page, origin, `return fetch('/json').then((r) => r.text())`)
              // WebKit can't send a paused response on changed (interception.responseHeaders): the default continues it
              assert.strictEqual((yield* response).headers["set-cookie"], name === "WebKit" ? undefined : "a=b")
            }))
          }),
        timeout
      )

      it.effect(
        "stores the cookie a route adds to a response it continues, where the backend can",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const changes = yield* supports("interception.responseHeaders")
            yield* Effect.scoped(Effect.gen(function*() {
              // A context of its own: the browser stores the cookie
              const page = yield* Browser.newPage()
              // Each response's cookie is named for its request: a compressed GET's, whose body reaches the page
              // whole, and a HEAD's, which has no body
              yield* page.route(
                `${origin}/echo?cookie=*`,
                ({ request, response }) =>
                  Route.continueWith({
                    headers: Headers.set(
                      response.headers,
                      "set-cookie",
                      `${new URL(request.url).searchParams.get("cookie")}=1; Path=/`
                    )
                  }),
                { phase: "response" }
              )
              const result = yield* run(
                page,
                origin,
                `const got = await fetch('/echo?cookie=get&encoding=gzip').then((r) => r.json())
              const head = await fetch('/echo?cookie=head', { method: 'HEAD' }).then((r) => r.status)
              const echo = await fetch('/echo').then((r) => r.json())
              return [got.url, head, echo.headers.cookie ?? null]`
              )
              // A backend that can't send a paused response on changed continues it as the server sent it
              assert.deepStrictEqual(result, ["/echo?cookie=get&encoding=gzip", 200, changes ? "get=1; head=1" : null])
            }))
          }),
        timeout
      )

      it.effect(
        "keeps the body of a 302 without Location when a response route adds a cookie",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const changes = yield* supports("interception.responseHeaders")
            const page = yield* Browser.newPage()
            yield* page.route(`${origin}/redirect-unfollowed`, ({ response }) =>
              Route.continueWith({
                headers: Headers.set(response.headers, "set-cookie", "routed=1; Path=/")
              }), { phase: "response" })
            const result = yield* run(
              page,
              origin,
              `const r = await fetch('/redirect-unfollowed')
            return [r.status, await r.text(), document.cookie]`
            )
            assert.deepStrictEqual(result, [302, "<title>unfollowed</title>", changes ? "routed=1" : ""])
          }),
        timeout
      )

      it.effect(
        "preserves the POST body when a route changes a 302 to a 307 at the same Location",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const changes = yield* supports("interception.responseHeaders")
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.route(`${origin}/redirect-to`, () => Route.continueWith({ status: 307 }), {
                phase: "response"
              })
              const result = yield* run(
                page,
                origin,
                `const response = await fetch('/redirect-to', { method: 'POST', body: 'sent' })
              const echo = await response.json()
              return [echo.method, echo.body]`
              )
              assert.deepStrictEqual(result, changes ? ["POST", "sent"] : ["GET", ""])
            }))
          }),
        timeout
      )

      it.effect(
        "stores a cookie when a route turns a redirect into a 200, where the backend can",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const changes = yield* supports("interception.responseHeaders")
            const page = yield* Browser.newPage()
            yield* page.route(`${origin}/redirect`, ({ response }) =>
              Route.continueWith({
                status: 200,
                headers: Headers.set(response.headers, "set-cookie", "routed=1; Path=/")
              }), { phase: "response" })
            const result = yield* run(
              page,
              origin,
              `const response = await fetch('/redirect')
            const echo = await fetch('/echo').then((r) => r.json())
            return [response.status, new URL(response.url).pathname, echo.headers.cookie ?? null]`
            )
            assert.deepStrictEqual(result, changes ? [200, "/redirect", "routed=1"] : [200, "/landed", null])
          }),
        timeout
      )

      it.effect("stays on a redirect a route turns into a 200, where the backend can", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          const changes = yield* supports("interception.responseHeaders")
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.route(`${origin}/redirect`, () => Route.continueWith({ status: 200 }), { phase: "response" })
            const result = yield* run(
              page,
              origin,
              `return fetch('/redirect').then(async (r) => [r.status, new URL(r.url).pathname, (await r.text()) === ''])`
            )
            // A backend that can't send a paused response on changed continues it as the server sent it
            assert.deepStrictEqual(result, changes ? [200, "/redirect", true] : [200, "/landed", false])
          }))
        }), timeout)

      it.effect(
        "follows a response a route turns into a redirect, where the backend can",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const changes = yield* supports("interception.responseHeaders")
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.route(
                `${origin}/json*`,
                ({ response }) =>
                  Route.continueWith({ status: 302, headers: Headers.set(response.headers, "location", "/echo?x=1") }),
                { phase: "response" }
              )
              const result = yield* run(
                page,
                origin,
                `return fetch('/json').then((r) => [r.status, r.url.slice(location.origin.length)])`
              )
              // A backend that can't send a paused response on changed continues it as the server sent it
              assert.deepStrictEqual(result, changes ? [200, "/echo?x=1"] : [200, "/json"])
            }))
          }),
        timeout
      )

      // A changed status is sent with its own phrase and the response's headers, which Chromium needs both of
      it.effect(
        "continues a response with only an unassigned status where the backend can",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const changes = yield* supports("interception.responseHeaders")
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.route(`${origin}/json*`, () => Route.continueWith({ status: 430 }), { phase: "response" })
              const result = yield* run(
                page,
                origin,
                `return fetch('/json').then(async (r) => [r.status, r.statusText, r.headers.get('x-test'), await r.text()])`
              )
              assert.deepStrictEqual(
                result,
                changes ? [430, "Unknown", "yes", `{"hello":"world"}`] : [200, "OK", "yes", `{"hello":"world"}`]
              )
            }))
          }),
        timeout
      )

      it.effect(
        "pauses a cross-origin CORS preflight according to each backend's routing order",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const preflight = preflightRouted[name]
            const allowOrigin = { "access-control-allow-origin": "*" }
            const allowPreflightHeaders = {
              ...allowOrigin,
              "access-control-allow-methods": "PUT",
              "access-control-allow-headers": "x-custom"
            }
            yield* Effect.scoped(Effect.gen(function*() {
              const serverSeen = new Map<string, Array<string>>()
              const recordServer = (pathname: string, method: string) => {
                let list = serverSeen.get(pathname)
                if (list === undefined) {
                  list = []
                  serverSeen.set(pathname, list)
                }
                list.push(method)
              }
              const corsOrigin = yield* Effect.acquireRelease(
                Effect.callback<{ server: http.Server; origin: string }>((resume) => {
                  const server = http.createServer((request, response) => {
                    const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname
                    recordServer(pathname, request.method ?? "GET")
                    if (request.method === "OPTIONS") {
                      if (pathname === "/fulfill-options") {
                        response.writeHead(403)
                        return response.end("forbidden")
                      }
                      response.writeHead(204, allowPreflightHeaders)
                      return response.end()
                    }
                    response.writeHead(200, { ...allowOrigin, "content-type": "text/plain" })
                    response.end("server-ok")
                  })
                  server.listen(0, "127.0.0.1", () => {
                    const { port } = server.address() as net.AddressInfo
                    resume(Effect.succeed({ server, origin: `http://127.0.0.1:${port}` }))
                  })
                }),
                ({ server }) =>
                  Effect.callback<void>((resume) => {
                    server.closeAllConnections()
                    server.close(() => resume(Effect.void))
                  })
              ).pipe(Effect.map(({ origin }) => origin))

              const page = yield* SharedContext.newPage
              yield* page.goto(fixtureUrl(origin, "<p>cors preflight routing</p>"), { waitUntil: "load" })

              const fetchPut = (pathname: string) =>
                page.evaluateInMainWorld(
                  (target: string) =>
                    fetch(target, { method: "PUT", headers: { "x-custom": "1" } }).then(
                      (response) =>
                        response.text().then((body) => ({ ok: true as const, status: response.status, body })),
                      () => ({ ok: false as const })
                    ),
                  `${corsOrigin}${pathname}`
                )

              // 1. Continuing all requests: observe request-phase pause order
              const continuePaused: Array<string> = []
              yield* page.route(`${corsOrigin}/continue`, ({ request }) => {
                continuePaused.push(request.method)
                return Route.continue
              })
              assert.deepStrictEqual(yield* fetchPut("/continue"), { ok: true, status: 200, body: "server-ok" })
              assert.deepStrictEqual(serverSeen.get("/continue"), ["OPTIONS", "PUT"])
              assert.deepStrictEqual(
                continuePaused,
                preflight === "before" ? ["OPTIONS", "PUT"] : preflight === "after" ? ["PUT", "OPTIONS"] : ["PUT"]
              )

              // 2. Fulfilling PUT: skips preflight completely on Firefox and WebKit
              const fulfillPutPaused: Array<string> = []
              const fulfilledPut = HttpServerResponse.text("fulfilled", { headers: allowOrigin })
              yield* page.route(`${corsOrigin}/fulfill-put`, ({ request }) => {
                fulfillPutPaused.push(request.method)
                return request.method === "OPTIONS" ? Route.continue : Route.fulfill(fulfilledPut)
              })
              assert.deepStrictEqual(yield* fetchPut("/fulfill-put"), { ok: true, status: 200, body: "fulfilled" })
              assert.deepStrictEqual(fulfillPutPaused, preflight === "before" ? ["OPTIONS", "PUT"] : ["PUT"])
              assert.deepStrictEqual(serverSeen.get("/fulfill-put") ?? [], preflight === "before" ? ["OPTIONS"] : [])

              // 3. Fulfilling OPTIONS against a server that rejects OPTIONS
              const fulfillOptionsPaused: Array<string> = []
              const allowPreflight = HttpServerResponse.empty({ status: 204, headers: allowPreflightHeaders })
              yield* page.route(`${corsOrigin}/fulfill-options`, ({ request }) => {
                fulfillOptionsPaused.push(request.method)
                return request.method === "OPTIONS" ? Route.fulfill(allowPreflight) : Route.continue
              })
              const optionsResult = yield* fetchPut("/fulfill-options")
              if (preflight === "never") {
                assert.deepStrictEqual(optionsResult, { ok: false })
                assert.deepStrictEqual(fulfillOptionsPaused, ["PUT"])
                assert.deepStrictEqual(serverSeen.get("/fulfill-options"), ["OPTIONS"])
              } else {
                assert.deepStrictEqual(optionsResult, { ok: true, status: 200, body: "server-ok" })
                assert.deepStrictEqual(
                  fulfillOptionsPaused,
                  preflight === "before" ? ["OPTIONS", "PUT"] : ["PUT", "OPTIONS"]
                )
                assert.deepStrictEqual(serverSeen.get("/fulfill-options"), ["PUT"])
              }

              // 4. Response-phase pause order
              const responsePaused: Array<string> = []
              yield* page.route(
                `${corsOrigin}/response`,
                ({ request }) => {
                  responsePaused.push(request.method)
                  return Route.continue
                },
                { phase: "response" }
              )
              assert.deepStrictEqual(yield* fetchPut("/response"), { ok: true, status: 200, body: "server-ok" })
              assert.deepStrictEqual(serverSeen.get("/response"), ["OPTIONS", "PUT"])
              assert.deepStrictEqual(responsePaused, preflight === "never" ? ["PUT"] : ["OPTIONS", "PUT"])
            }))
          }),
        timeout
      )

      // A fulfilled document's type and charset come from its Content-Type, as a served one's do
      const fulfilledDocument = Effect.fnUntraced(function*(body: string, headers: Record<string, string>) {
        const { origin } = yield* site
        const page = yield* SharedContext.newPage
        yield* page.route(
          `${origin}/fulfilled`,
          () => Route.fulfill(HttpServerResponse.raw(new Response(new TextEncoder().encode(body), { headers })))
        )
        yield* page.goto(`${origin}/fulfilled`, { waitUntil: "load" })
        return yield* page.evaluateInMainWorld(() => ({
          contentType: document.contentType,
          characterSet: document.characterSet,
          title: document.title,
          text: document.body.innerText
        }))
      })

      it.effect("shows a fulfilled document that has no Content-Type", () =>
        Effect.gen(function*() {
          const seen = yield* Effect.scoped(fulfilledDocument("<p>untyped</p>", {}))
          assert.include(seen.text, "untyped")
        }), timeout)

      it.effect(
        "reads a fulfilled document's type from a Content-Type with a space before its parameters",
        () =>
          Effect.gen(function*() {
            const seen = yield* Effect.scoped(
              fulfilledDocument("<title>spaced</title><p>typed</p>", { "content-type": "text/html ; charset=utf-8" })
            )
            assert.deepStrictEqual([seen.contentType, seen.title], ["text/html", "spaced"])
          }),
        timeout
      )

      it.effect("decodes a fulfilled document in the charset its Content-Type names", () =>
        Effect.gen(function*() {
          const seen = yield* Effect.scoped(
            fulfilledDocument("<p>Correct length \u{1F4CF}?</p>", { "content-type": "text/html; charset=utf-8" })
          )
          // Stock WebKit ignores the charset, so the UTF-8 bytes decode in its default encoding
          assert.deepStrictEqual(
            [seen.characterSet, seen.text],
            (yield* fullySupports("interception.fulfillCharset"))
              ? ["UTF-8", "Correct length \u{1F4CF}?"]
              : ["windows-1252", "Correct length \u00F0\u0178\u201C\u008F?"]
          )
        }), timeout)

      it.effect("routes an exact origin written without its trailing slash", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            const route = yield* page.route(
              origin,
              () => Route.fulfill(HttpServerResponse.html("<title>routed</title>"))
            )
            yield* page.goto(`${origin}/`, { waitUntil: "load" })
            assert.strictEqual(yield* page.title, "routed")
            assert.strictEqual(yield* route.hits, 1)
          }))
        }), timeout)

      // What a fulfilled fetch's page reads: its status, its status text and its body
      const fulfilled = Effect.fnUntraced(function*(response: HttpServerResponse.HttpServerResponse) {
        const { origin } = yield* site
        return yield* Effect.scoped(Effect.gen(function*() {
          const page = yield* SharedContext.newPage
          yield* page.route(`${origin}/json`, () => Route.fulfill(response))
          return yield* run(
            page,
            origin,
            `return fetch('/json').then(async (r) => [r.status, r.statusText, await r.text()])`
          )
        }))
      })

      it.effect("fulfills with the response's status text", () =>
        Effect.gen(function*() {
          const result = yield* fulfilled(HttpServerResponse.text("custom", { status: 422, statusText: "Custom Text" }))
          assert.deepStrictEqual(result, [422, "Custom Text", "custom"])
        }), timeout)

      it.effect("fulfills a raw web response with its own status", () =>
        Effect.gen(function*() {
          const result = yield* fulfilled(HttpServerResponse.raw(
            new Response("raw", {
              status: 422,
              statusText: "Raw Text"
            })
          ))
          assert.deepStrictEqual(result, [422, "Raw Text", "raw"])
        }), timeout)

      it.effect("fulfills a status without a status text with its standard phrase", () =>
        Effect.gen(function*() {
          const result = yield* fulfilled(HttpServerResponse.text("standard", { status: 422 }))
          assert.deepStrictEqual(result, [422, "Unprocessable Content", "standard"])
        }), timeout)

      it.effect("fulfills an unassigned status, with the status text Unknown", () =>
        Effect.gen(function*() {
          const result = yield* fulfilled(HttpServerResponse.text("unassigned", { status: 430 }))
          assert.deepStrictEqual(result, [430, "Unknown", "unassigned"])
        }), timeout)

      it.effect("fulfills an informational status", () =>
        Effect.gen(function*() {
          const result = yield* fulfilled(HttpServerResponse.text("informational", { status: 100 }))
          assert.deepStrictEqual((result as ReadonlyArray<unknown>)[2], "informational")
        }), timeout)

      it.effect(
        "matches a URLPattern route, pausing only the URLs under its fixed prefix",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.route(`${origin}/:name(json)`, () => Route.fulfill(json({ routed: true })))
              const result = yield* run(page, origin, `return fetch('/json').then((r) => r.json())`)
              assert.deepStrictEqual(result, { routed: true })
            }))
          }),
        timeout
      )

      // A request a route continues goes to the server, a cacheable one too: the browser looks in its cache only
      // after the pause, so a cache hit would answer it there, and the server would never see it
      it.effect(
        "sends each fetch of a cacheable URL a page's route continues to the server",
        () =>
          Effect.gen(function*() {
            const { origin, served } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const route = yield* page.route(`${origin}/cached.js*`, () => Route.continue)
              const result = yield* run(
                page,
                origin,
                `const read = () => fetch('/cached.js?page').then((r) => r.status); return [await read(), await read()]`
              )
              assert.deepStrictEqual(result, [200, 200])
              const requested = served.filter((request) => request.path === "/cached.js?page")
              assert.deepStrictEqual({ routed: yield* route.hits, served: requested.length }, { routed: 2, served: 2 })
            }))
          }),
        timeout
      )

      it.effect(
        "sends each fetch of a cacheable URL a context's route continues to the server, on a page opened after it",
        () =>
          Effect.gen(function*() {
            const { origin, served } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const context = yield* SharedContext.current
              const route = yield* context.route(`${origin}/cached.js*`, () => Route.continue)
              const page = yield* SharedContext.newPage
              const result = yield* run(
                page,
                origin,
                `const read = () => fetch('/cached.js?context').then((r) => r.status); return [await read(), await read()]`
              )
              assert.deepStrictEqual(result, [200, 200])
              const requested = served.filter((request) => request.path === "/cached.js?context")
              assert.deepStrictEqual({ routed: yield* route.hits, served: requested.length }, { routed: 2, served: 2 })
            }))
          }),
        timeout
      )

      it.effect(
        "sends each fetch of a cacheable URL from a new cross-site frame to the server",
        () =>
          Effect.gen(function*() {
            const { crossSite, origin, served } = yield* site
            const page = yield* SharedContext.newPage
            const route = yield* page.route(`${crossSite}/cached.js*`, () => Route.continue)
            const child = fixtureUrl(
              crossSite,
              `<script>(async () => { const read = () => fetch('/cached.js?frame').then((r) => r.status); parent.postMessage([await read(), await read()], '*') })()</script>`
            )
            const result = yield* run(
              page,
              origin,
              `return new Promise((resolve) => { addEventListener('message', (event) => resolve(event.data), { once: true }); const frame = document.createElement('iframe'); frame.src = ${
                JSON.stringify(child)
              }; document.body.append(frame) })`
            )
            assert.deepStrictEqual(result, [200, 200])
            assert.deepStrictEqual(
              {
                routed: yield* route.hits,
                served: served.filter((request) => request.path === "/cached.js?frame").length
              },
              { routed: 2, served: 2 }
            )
          }),
        timeout
      )

      for (const scope of ["page", "context"] as const) {
        it.effect(
          `sends each fetch of a cacheable URL from a dedicated worker to the server while a ${scope} route is active`,
          () =>
            Effect.gen(function*() {
              const { origin, served } = yield* site
              const page = yield* SharedContext.newPage
              yield* (scope === "page" ? page : page.context).route(`${origin}/cached.js*`, () => Route.continue)
              const script =
                `onmessage = async ({ data }) => { const read = () => fetch(data).then((r) => r.status); postMessage([await read(), await read()]) }`
              const result = yield* run(
                page,
                origin,
                `return new Promise((resolve, reject) => { const worker = new Worker(URL.createObjectURL(new Blob([${
                  JSON.stringify(script)
                }], { type: 'text/javascript' }))); worker.onmessage = ({ data }) => { worker.terminate(); resolve(data) }; worker.onerror = reject; worker.postMessage(location.origin + '/cached.js?worker-${scope}') })`
              )
              assert.deepStrictEqual(result, [200, 200])
              assert.strictEqual(
                served.filter((request) => request.path === `/cached.js?worker-${scope}`).length,
                workerFetchesBypassCache[name] ? 2 : 1
              )
            }),
          timeout
        )
      }

      it.effect(
        "answers a cacheable URL from the cache again once its page's last route is removed",
        () =>
          Effect.gen(function*() {
            const { origin, served } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const fetched = () => served.filter((request) => request.path === "/cached.js?released").length
              const read = `return fetch('/cached.js?released').then((r) => r.status)`
              yield* Effect.scoped(Effect.gen(function*() {
                yield* page.route(`${origin}/cached.js*`, () => Route.continue)
                assert.strictEqual(yield* run(page, origin, read), 200)
              }))
              assert.strictEqual(yield* run(page, origin, read), 200)
              const before = fetched()
              assert.strictEqual(yield* run(page, origin, read), 200)
              assert.strictEqual(fetched(), cachesFetches[name] ? before : before + 1)
            }))
          }),
        timeout
      )

      // A route declared while the document's response is held sees every request of that document, and declaring it
      // doesn't wait for the document. Chromium applies the cache setting only after the new document's first script
      // may have issued its requests, so whether those reach the server isn't asserted: a URL an earlier document of
      // the page cached can be answered from the cache
      it.effect(
        "routes each fetch of a cached URL from a document whose navigation was held as its route was declared",
        () =>
          Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            let arrived!: () => void
            const arrival = new Promise<void>((resolve) => {
              arrived = resolve
            })
            let release!: () => void
            const server = yield* Effect.acquireRelease(
              Effect.promise(() =>
                new Promise<http.Server>((resolve, reject) => {
                  const server = http.createServer((request, response) => {
                    if (request.url === "/cached.js") {
                      response.writeHead(200, { "content-type": "text/javascript", "cache-control": "max-age=3600" })
                      response.end("// cached")
                      return
                    }
                    const html =
                      `<script>window.probe = (async () => { const read = () => fetch('/cached.js').then((r) => r.status); return [await read(), await read()] })()</script><pre id="out">pending</pre><script>probe.then((value) => { document.getElementById('out').textContent = JSON.stringify(value) })</script>`
                    if (request.url === "/warm") {
                      response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" })
                      response.end(html)
                      return
                    }
                    if (request.url !== "/held") {
                      response.writeHead(404)
                      response.end()
                      return
                    }
                    release = () => {
                      response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" })
                      response.end(html)
                    }
                    arrived()
                  })
                  server.once("error", reject)
                  server.listen(0, "127.0.0.1", () => resolve(server))
                })
              ),
              (server) =>
                Effect.promise(() =>
                  new Promise<void>((resolve) => {
                    server.close(() => resolve())
                    server.closeAllConnections()
                  })
                )
            )
            const origin = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`
            const out = page.locator("#out")
            const finished = Condition.make("finished", (text: string) => text !== "pending")
            yield* page.goto(`${origin}/warm`)
            yield* Expect.that(out.readText, finished)
            const navigation = yield* page.goto(`${origin}/held`).pipe(Effect.forkChild)
            yield* Effect.promise(() => arrival).pipe(Effect.timeout("10 seconds"))
            // The server holds the document until the route is declared, so this returns while the navigation waits
            const route = yield* page.route(`${origin}/cached.js`, () => Route.continue)
            release()
            yield* Fiber.join(navigation)
            yield* Expect.that(out.readText, finished)
            assert.deepStrictEqual(JSON.parse(yield* out.readText), [200, 200])
            assert.strictEqual(yield* route.hits, 2)
          }),
        timeout
      )

      it.effect(
        "answers a cacheable URL from the cache in a context without routes while another context's route is in force",
        () =>
          Effect.gen(function*() {
            const { origin, served } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const routed = yield* Browser.newContext()
              yield* routed.route(`${origin}/cached.js*`, () => Route.continue)
              const other = yield* Browser.newContext()
              const page = yield* other.newPage
              const result = yield* run(
                page,
                origin,
                `const read = () => fetch('/cached.js?other').then((r) => r.status); return [await read(), await read()]`
              )
              assert.deepStrictEqual(result, [200, 200])
              const requested = served.filter((request) => request.path === "/cached.js?other")
              assert.strictEqual(requested.length, cachesFetches[name] ? 1 : 2)
            }))
          }),
        timeout
      )

      it.effect("rejects an invalid HTTP credential origin without exposing credentials", () =>
        Effect.gen(function*() {
          const error = yield* Browser.newContext({
            httpCredentials: {
              origin: "https://user:do-not-print@example.com/path",
              username: "strider",
              password: Redacted.make("do-not-print")
            }
          }).pipe(Effect.flip)
          assert(UserContext.isUserContextError(error) && error.reason._tag === "InvalidInput", String(error))
          assert.notInclude(JSON.stringify(error), "do-not-print")
        }), timeout)

      it.effect(
        "uses context HTTP credentials for navigation and subresources with route precedence and isolation",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const configured = Browser.newContext({
              httpCredentials: {
                origin,
                username: "strider",
                password: Redacted.make("secret")
              }
            })
            if (name === "WebKit") {
              const error = yield* Effect.flip(configured)
              assert(UserContext.isUserContextError(error) && error.reason._tag === "Unsupported", String(error))
              return
            }
            const context = yield* configured
            const page = yield* context.newPage
            assert.include(String(yield* run(page, origin, `return fetch('/auth').then(r => r.text())`)), "signed in")
            yield* page.goto(`${origin}/auth`)
            yield* page.getByText("signed in").pipe(Expect.toBeVisible)
            const canceled = yield* Browser.newPage({
              httpCredentials: {
                origin: origin.toUpperCase() + "/",
                username: "strider",
                password: Redacted.make("secret")
              }
            })
            yield* canceled.context.route("**", () => Route.fallthrough, { phase: "auth" })
            const cancel = yield* canceled.route("**", () => Route.continue, { phase: "auth" })
            yield* canceled.goto(`${origin}/auth`)
            yield* canceled.getByText("who are you?").pipe(Expect.toBeVisible)
            yield* cancel.remove
            yield* canceled.goto(`${origin}/auth`)
            yield* canceled.getByText("signed in").pipe(Expect.toBeVisible)
            // Another context has none of the credentials: it gets the server's 401 page where it cancels the
            // challenge no route answers, which Chromium does only when asked
            const isolated = yield* Browser.newPage({ cancelChallenges: true })
            yield* isolated.goto(`${origin}/auth`)
            yield* isolated.getByText("who are you?").pipe(Expect.toBeVisible)
            const refused = yield* Browser.newContext({
              httpCredentials: {
                origin,
                username: "strider",
                password: Redacted.make("wrong")
              }
            })
            const denied = yield* refused.newPage
            yield* denied.goto(`${origin}/auth`).pipe(Deadline.within("5 seconds"))
            yield* denied.getByText("who are you?").pipe(Expect.toBeVisible)
            const mismatch = yield* Browser.newContext({
              httpCredentials: {
                origin: "https://example.com",
                username: "strider",
                password: Redacted.make("secret")
              }
            })
            const unmatched = yield* mismatch.newPage
            yield* unmatched.goto(`${origin}/auth`)
            yield* unmatched.getByText("who are you?").pipe(Expect.toBeVisible)
            const overridden = yield* Browser.newContext({
              httpCredentials: {
                origin,
                username: "strider",
                password: Redacted.make("wrong")
              }
            })
            yield* overridden.route("**", () =>
              Route.provideCredentials({
                username: "strider",
                password: Redacted.make("secret")
              }), { phase: "auth" })
            const routed = yield* overridden.newPage
            yield* routed.goto(`${origin}/auth`)
            yield* routed.getByText("signed in").pipe(Expect.toBeVisible)
          }),
        timeout
      )

      it.effect(
        "reports the authenticated response when the challenge clears site storage",
        () =>
          Effect.gen(function*() {
            if (name === "WebKit") {
              return
            }
            const { origin } = yield* site
            const page = yield* Browser.newPage({
              httpCredentials: { origin, username: "strider", password: Redacted.make("secret") }
            })
            yield* page.goto(origin, { waitUntil: "load" })
            yield* page.evaluate(async () => {
              for (let i = 0; i < 10; i++) {
                const cache = await caches.open("content-" + i)
                await cache.put("/data", new Response("sample".repeat(1024)))
              }
            })
            const url = `${origin}/auth-clear-storage`
            const next = yield* NetworkResponse.next(page, { url })
            yield* page.goto(url)
            yield* page.getByText("signed in").pipe(Expect.toBeVisible)
            assert.strictEqual((yield* next).status, 200)
          }),
        timeout
      )

      it.effect(
        "delivers the authenticated response's decoded body to a subscription across a credentials retry",
        () =>
          Effect.gen(function*() {
            if (name === "WebKit") {
              return
            }
            const { origin } = yield* site
            const page = yield* Browser.newPage({
              httpCredentials: { origin, username: "strider", password: Redacted.make("secret") }
            })
            const next = yield* NetworkResponse.next(page, {
              url: `${origin}/auth`,
              body: (message) => message.text
            })
            yield* page.goto(`${origin}/auth`)
            const response = yield* next.pipe(Deadline.within("5 seconds"))
            assert.deepStrictEqual(
              { status: response.status, signedIn: response.body.includes("signed in") },
              { status: 200, signedIn: true }
            )
          }),
        timeout
      )

      for (
        const mode of [
          "plain 401",
          "canceled challenge",
          "unanswered challenge",
          "routed 401",
          "credentials-omitted fetch challenge",
          "closed fetch challenge"
        ] as const
      ) {
        const label = mode === "closed fetch challenge"
          ? "settles a retained challenge response when its page closes"
          : `reports the ${mode} before its body finishes`
        it.effect(label, () =>
          Effect.gen(function*() {
            // Stock WebKit waits for a 401's body before reporting its response headers.
            // On Firefox, a challenged 401 declined without prompting (such as fetch with credentials: "omit")
            // stays held until its body ends; see "reports a credentials-omitted fetch challenge once its body ends" below.
            if (
              name === "WebKit" ||
              (mode === "unanswered challenge" && name !== "Firefox") ||
              (mode === "credentials-omitted fetch challenge" && name === "Firefox")
            ) {
              return
            }
            const fetchWithoutCredentials = mode === "credentials-omitted fetch challenge" ||
              mode === "closed fetch challenge"
            const challenge = mode === "canceled challenge" || mode === "unanswered challenge" ||
              fetchWithoutCredentials
            let pending: http.ServerResponse | undefined
            const server = yield* Effect.acquireRelease(
              Effect.promise(() =>
                new Promise<http.Server>((resolve, reject) => {
                  const server = http.createServer((request, response) => {
                    if (fetchWithoutCredentials && request.url === "/") {
                      response.writeHead(200, { "content-type": "text/html" })
                      response.end(`<link rel="icon" href="data:,"><script>
                      fetch('/unauthorized', { credentials: 'omit' }).then(r => { document.title = 'headers'; return r.text() })
                    </script>`)
                      return
                    }
                    pending = response
                    response.writeHead(401, {
                      "content-type": "text/html",
                      ...(challenge ? { "www-authenticate": "Basic realm=\"streaming\"" } : {})
                    })
                    response.write("<title>unauthorized</title>" + " ".repeat(4096))
                  })
                  server.once("error", reject)
                  server.listen(0, "127.0.0.1", () => resolve(server))
                })
              ),
              (server) =>
                Effect.promise(() =>
                  new Promise<void>((resolve) => {
                    server.close(() => resolve())
                    server.closeAllConnections()
                  })
                )
            )
            const url = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/unauthorized`
            const page = yield* Browser.newPage({ cancelChallenges: mode !== "unanswered challenge" })
            const routed = yield* Deferred.make<number>()
            if (mode === "routed 401") {
              yield* page.route(url, ({ response }) => {
                return Deferred.succeed(routed, response.status).pipe(Effect.andThen(Route.continue))
              }, { phase: "response" })
            }
            const next = yield* (mode === "routed 401"
              ? NetworkResponse.next(page, { url, body: "stream" })
              : NetworkResponse.next(page, { url })).pipe(Deadline.within("5 seconds"))
            const sent = mode === "closed fetch challenge" ? yield* NetworkRequest.next(page, { url }) : undefined
            const navigation = yield* page.goto(fetchWithoutCredentials ? new URL("/", url).href : url)
              .pipe(Effect.forkScoped)
            if (sent !== undefined) {
              let delivered = false
              const watched = yield* next.pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    delivered = true
                  })
                ),
                Effect.forkScoped
              )
              const retained = yield* NetworkRequest.response(page.context, yield* sent)
              yield* Expect.that(
                page.title,
                Condition.make("received the fetch headers", (title: string) => title === "headers")
              )
              if (name === "Firefox") {
                yield* Effect.yieldNow
                assert.isFalse(delivered)
              }
              yield* page.close()
              yield* Fiber.await(watched)
              if (name === "Firefox") {
                const settled = yield* retained.pipe(Deadline.within("5 seconds"))
                assert.isTrue(Option.isSome(settled))
                if (Option.isSome(settled)) {
                  assert.strictEqual(settled.value.status, 401)
                }
                return
              }
              const settled = yield* retained.pipe(
                Effect.catch((error) =>
                  error instanceof NetworkRequest.RequestError &&
                    error.reason._tag === "ResponseUnavailable" && error.reason.why === "targetClosed"
                    ? Effect.succeed(Option.none())
                    : Effect.fail(error)
                ),
                Deadline.within("5 seconds")
              )
              if (Option.isSome(settled)) {
                assert.strictEqual(settled.value.status, 401)
              }
              return
            }
            const response = yield* next
            assert.strictEqual(response.status, 401)
            if (mode === "routed 401") {
              assert.strictEqual(yield* Deferred.await(routed).pipe(Effect.timeout("5 seconds")), 401)
            }
            yield* Effect.sync(() => pending!.end())
            if (mode !== "unanswered challenge") {
              const committed = yield* Fiber.join(navigation)
              assert.strictEqual(committed._tag, "Committed")
              if (committed._tag === "Committed") {
                assert.strictEqual(
                  Option.map(committed.response, (response) => response.status).pipe(Option.getOrNull),
                  fetchWithoutCredentials ? 200 : 401
                )
              }
            }
          }), timeout)
      }

      it.effect("reports a credentials-omitted fetch challenge once its body ends", () =>
        Effect.gen(function*() {
          if (name !== "Firefox") {
            return
          }
          let pending: http.ServerResponse | undefined
          const headersSent = yield* Deferred.make<void>()
          const server = yield* Effect.acquireRelease(
            Effect.promise(() =>
              new Promise<http.Server>((resolve, reject) => {
                const server = http.createServer((request, response) => {
                  if (request.url === "/") {
                    response.writeHead(200, { "content-type": "text/html" })
                    response.end(`<link rel="icon" href="data:,"><title>ready</title>`)
                    return
                  }
                  if (request.url === "/omit") {
                    pending = response
                    response.writeHead(401, {
                      "content-type": "text/html",
                      "www-authenticate": `Basic realm="streaming"`
                    })
                    response.write("<title>unauthorized</title>" + " ".repeat(4096))
                    Deferred.doneUnsafe(headersSent, Effect.void)
                    return
                  }
                  response.writeHead(404)
                  response.end()
                })
                server.once("error", reject)
                server.listen(0, "127.0.0.1", () => resolve(server))
              })
            ),
            (server) =>
              Effect.promise(() =>
                new Promise<void>((resolve) => {
                  server.close(() => resolve())
                  server.closeAllConnections()
                })
              )
          )
          const origin = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`
          const page = yield* Browser.newPage()
          yield* page.goto(`${origin}/`, { waitUntil: "load" })
          let delivered = false
          const next = yield* NetworkResponse.next(page, { url: `${origin}/omit` }).pipe(Deadline.within("5 seconds"))
          const watched = yield* next.pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                delivered = true
              })
            ),
            Effect.forkScoped
          )
          yield* page.evaluate(() => {
            void fetch("/omit", { credentials: "omit" })
              .then((response) => {
                document.title = "headers"
                return response.text()
              })
              .then(() => {
                document.title = "done"
              })
          })
          yield* Deferred.await(headersSent).pipe(Effect.timeout("5 seconds"))
          yield* Expect.that(
            page.title,
            Condition.make("received the fetch headers", (title: string) => title === "headers")
          )
          yield* Effect.yieldNow
          assert.isFalse(delivered)
          yield* Effect.sync(() => pending!.end())
          const response = yield* Fiber.join(watched)
          assert.strictEqual(response.status, 401)
          yield* Expect.that(
            page.title,
            Condition.make("finished the fetch body", (title: string) => title === "done")
          )
        }), timeout)

      it.effect("authenticates a dedicated worker request with context HTTP credentials", () =>
        Effect.gen(function*() {
          if (name === "WebKit") {
            return
          }
          const { origin } = yield* site
          const page = yield* Browser.newPage({
            httpCredentials: {
              origin,
              username: "strider",
              password: Redacted.make("secret")
            }
          })
          const result = yield* run(
            page,
            origin,
            `
            const source = URL.createObjectURL(new Blob([\`fetch('${origin}/auth', { signal: AbortSignal.timeout(5000) }).then(r => r.text()).then(postMessage, e => postMessage(e.message))\`], { type: 'text/javascript' }));
            return await new Promise((resolve) => {
              const worker = new Worker(source);
              worker.onmessage = (event) => { worker.terminate(); URL.revokeObjectURL(source); resolve(event.data) };
            });
          `
          ).pipe(Deadline.within("10 seconds"))
          assert.include(String(result), "signed in")
        }), timeout)

      it.effect("bounds automatic credentials across an authenticated redirect chain", () =>
        Effect.gen(function*() {
          if (name === "WebKit") {
            return
          }
          let origin = ""
          let first = 0
          let second = 0
          const server = http.createServer((request, response) => {
            const authorized =
              request.headers.authorization === `Basic ${Buffer.from("strider:secret").toString("base64")}`
            if (!authorized) {
              response.writeHead(401, {
                "www-authenticate": `Basic realm="${request.url}"`,
                "content-type": "text/html"
              })
              response.end("<title>denied</title>")
            } else if (request.url === "/first") {
              first++
              response.writeHead(302, { location: origin.replace("127.0.0.1", "localhost") + "/second" })
              response.end()
            } else {
              second++
              response.end("<title>signed in</title>")
            }
          })
          origin = `http://127.0.0.1:${yield* listenOnLoopback(server)}`
          const page = yield* Browser.newPage({
            httpCredentials: { username: "strider", password: Redacted.make("secret") }
          })
          yield* page.goto(`${origin}/first`, { waitUntil: "load" }).pipe(Deadline.within("5 seconds"))
          assert.strictEqual(yield* page.title, "denied")
          assert.strictEqual(first, 1)
          assert.strictEqual(second, 0)
        }), timeout)

      it.effect(
        "submits an auth route's credentials once across a request and its redirect chain",
        () =>
          Effect.gen(function*() {
            let origin = ""
            const attempts: Record<string, number> = {}
            const server = http.createServer((request, response) => {
              const url = request.url ?? ""
              if (url === "/favicon.ico") {
                response.writeHead(204)
                response.end()
                return
              }
              if (request.headers.authorization !== undefined) {
                attempts[url] = (attempts[url] ?? 0) + 1
              }
              const authorized =
                request.headers.authorization === `Basic ${Buffer.from("strider:secret").toString("base64")}`
              if (!authorized) {
                response.writeHead(401, {
                  "www-authenticate": `Basic realm="${url}"`,
                  "content-type": "text/html"
                })
                response.end("<title>denied</title>")
              } else if (url === "/first/start") {
                response.writeHead(302, { location: origin.replace("127.0.0.1", "localhost") + "/second" })
                response.end()
              } else if (url === "/narrow") {
                response.writeHead(302, { location: origin.replace("127.0.0.1", "localhost") + "/narrow-next" })
                response.end()
              } else {
                response.end("<title>signed in</title>")
              }
            })
            origin = `http://127.0.0.1:${yield* listenOnLoopback(server)}`
            const page = yield* Browser.newPage()
            const registered = page.route(
              "**/*",
              (paused) =>
                Route.provideCredentials({
                  username: "strider",
                  password: Redacted.make(paused.request.url.endsWith("/wrong") ? "wrong" : "secret")
                }),
              { phase: "auth" }
            )
            if (!(yield* supports("network.challenges"))) {
              const error = yield* Effect.flip(registered)
              assert(Route.isRouteError(error) && error.reason._tag === "Unsupported", String(error))
              return
            }
            const route = yield* registered
            // A pair the server rejects is submitted once, and the page gets the server's 401
            const rejected = yield* page.goto(`${origin}/wrong`, { waitUntil: "load" }).pipe(
              Deadline.within("5 seconds")
            )
            assert(rejected._tag === "Committed" && Option.isSome(rejected.response), rejected._tag)
            assert.strictEqual(rejected.response.value.status, 401)
            assert.strictEqual(yield* page.title, "denied")
            assert.strictEqual(attempts["/wrong"], 1)
            // The redirect's challenge from another origin, on the chain the route already answered, gets the 401 too
            yield* page.goto(`${origin}/first/start`, { waitUntil: "load" }).pipe(Deadline.within("5 seconds"))
            assert.strictEqual(yield* page.title, "denied")
            assert.strictEqual(attempts["/first/start"], 1)
            assert.strictEqual(attempts["/second"], undefined)
            // A narrow-pattern auth route also widens interception so its cross-origin redirect's 401 is delivered
            yield* route.remove
            yield* page.route(
              `${origin}/narrow`,
              () => Route.provideCredentials({ username: "strider", password: Redacted.make("secret") }),
              { phase: "auth" }
            )
            const narrow = yield* page.goto(`${origin}/narrow`, { waitUntil: "load" }).pipe(
              Deadline.within("5 seconds")
            )
            assert(narrow._tag === "Committed" && Option.isSome(narrow.response), narrow._tag)
            assert.strictEqual(narrow.response.value.status, 401)
            assert.strictEqual(yield* page.title, "denied")
            assert.strictEqual(attempts["/narrow"], 1)
            assert.strictEqual(attempts["/narrow-next"], undefined)
          }),
        timeout
      )

      it.effect(
        "keeps a rejected auth route's credentials bounded after its last allowed hit",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* Browser.newPage()
            const registered = page.route(
              `${origin}/auth`,
              () => Route.provideCredentials({ username: "strider", password: Redacted.make("wrong") }),
              { phase: "auth", times: 1 }
            )
            if (!(yield* supports("network.challenges"))) {
              const error = yield* Effect.flip(registered)
              assert(Route.isRouteError(error) && error.reason._tag === "Unsupported", String(error))
              return
            }
            yield* registered
            const rejected = yield* page.goto(`${origin}/auth`, { waitUntil: "load" }).pipe(
              Deadline.within("5 seconds")
            )
            assert(rejected._tag === "Committed" && Option.isSome(rejected.response), rejected._tag)
            assert.strictEqual(rejected.response.value.status, 401)
            yield* page.getByText("who are you?").pipe(Expect.toBeVisible)
          }),
        timeout
      )

      it.effect("answers an authentication challenge where the backend can", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            const registered = page.route(
              `${origin}/auth`,
              () => Route.provideCredentials({ username: "strider", password: Redacted.make("secret") }),
              {
                phase: "auth"
              }
            )
            if (name === "WebKit") {
              const error = yield* Effect.flip(registered)
              assert(Route.isRouteError(error) && error.reason._tag === "Unsupported", String(error))
              return
            }
            yield* registered
            yield* page.goto(`${origin}/auth`)
            yield* page.getByText("signed in").pipe(Expect.toBeVisible)
          }))
        }), timeout)

      it.effect("lets the page see the challenge when no route answers it", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          if (name === "WebKit") {
            return
          }
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.route(`${origin}/auth`, () => Route.continue, { phase: "auth" })
            yield* page.goto(`${origin}/auth`)
            yield* page.getByText("who are you?").pipe(Expect.toBeVisible)
          }))
        }), timeout)

      it.effect(
        "gives the page the server's response to a challenge with no auth route, where the backend can",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const challenges = yield* status("network.challenges")
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              if (challenges === "unsupported") {
                // WebKitGTK cancels a pending challenge when the view's load starts, so a challenge that reaches the
                // browser before its own navigation's start fails as cancelled; otherwise the browser waits on its own
                // answer until the deadline. Either way, the 401 never reaches the page.
                const outcome = yield* Effect.flip(page.goto(`${origin}/auth`).pipe(Deadline.within("2 seconds")))
                if (Deadline.isTimeout(outcome)) {
                  assert.include(outcome.message, `navigating to "${origin}/auth"`)
                  // The browser holds the challenged request and reports no response for it
                  assert.match(
                    Option.getOrElse(outcome.hint, () => ""),
                    /^The navigation's request to "[^"]*\/auth" was sent \d+ ms before the deadline, and no response came$/
                  )
                } else {
                  assert(Page.isPageError(outcome) && outcome.reason._tag === "NavigationFailed", String(outcome))
                  assert.include(outcome.reason.netError, "Load request cancelled")
                }
                assert.notStrictEqual(yield* page.url, `${origin}/auth`)
                // On timeout the challenged navigation stays pending in PageState.navigating, so a locator read would
                // wait on it until its own deadline (`page.url` reads the committed URL without waiting). On cancellation
                // NavigationEnded has cleared the pending navigation.
                if (!Deadline.isTimeout(outcome)) {
                  assert.strictEqual(yield* page.getByText("who are you?").count, 0)
                }
                return
              }
              let target = page
              if (challenges === "partial") {
                // Chromium cancels challenges only when asked, since pausing every document slows every request: by
                // default the navigation fails, as the browser's own handling does headless
                const failed = yield* Effect.flip(page.goto(`${origin}/auth`))
                assert(Page.isPageError(failed) && failed.reason._tag === "NavigationFailed", String(failed))
                assert.include(JSON.stringify(failed.reason), "ERR_INVALID_AUTH_CREDENTIALS")
                target = yield* Browser.newPage({ cancelChallenges: true })
              }
              // No route, no prompt: the 401 the server sent, as its page
              const navigation = yield* target.goto(`${origin}/auth`)
              assert(navigation._tag === "Committed" && Option.isSome(navigation.response), navigation._tag)
              assert.strictEqual(navigation.response.value.status, 401)
              yield* target.getByText("who are you?").pipe(Expect.toBeVisible)
              // A fetch's challenge too, where the backend pauses every challenge, not a document's alone
              if (challenges === "supported") {
                assert.deepStrictEqual(
                  yield* run(page, origin, `return fetch('/auth').then(async (r) => [r.status, await r.text()])`),
                  [401, `<title>auth</title><p>who are you?</p>`]
                )
              }
            }))
          }),
        timeout
      )

      it.effect("fails a navigation a route aborts, with a reason on CDP", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.route(`${origin}/blocked*`, () => Route.abort())
            const failed = yield* Effect.flip(page.goto(`${origin}/blocked`))
            assert(Page.isPageError(failed) && failed.reason._tag === "NavigationFailed", String(failed))
            yield* page.route(`${origin}/timed-out*`, () => Route.abort("timedOut"))
            if (name === "Chromium") {
              const timedOut = yield* Effect.flip(page.goto(`${origin}/timed-out`))
              assert(Page.isPageError(timedOut) && timedOut.reason._tag === "NavigationFailed", String(timedOut))
              assert.include(timedOut.reason.message, "ERR_TIMED_OUT")
            } else {
              // A reason the backend can't convey is a decision it can't apply: the default continues
              const decided = yield* AutoResolution.next(page)
              yield* page.goto(`${origin}/timed-out`)
              assert.strictEqual((yield* decided).decision, "continue")
            }
          }))
        }), timeout)

      it.effect(
        "rejects a pattern that doesn't compile, and times that isn't a positive integer",
        () =>
          Effect.gen(function*() {
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const error = yield* Effect.flip(
                page.route("https://example.com/:id(", () => Route.continue)
              )
              assert(Route.isRouteError(error) && error.reason._tag === "InvalidInput", String(error))
              for (const times of [0, -1, 1.5, Number.POSITIVE_INFINITY]) {
                const refused = yield* Effect.flip(
                  page.route("https://example.com/**", () => Route.continue, { times })
                )
                assert(
                  Route.isRouteError(refused) && refused.reason._tag === "InvalidInput" &&
                    refused.reason.input === "times",
                  String(refused)
                )
              }
            }))
          }),
        timeout
      )

      // ── Emulation in frames that share a renderer ──
      // These read documents with `locator.evaluate`, which needs isolated worlds

      it.effect(
        "keeps emulation in an iframe after another iframe of its site is removed",
        () =>
          Effect.gen(function*() {
            if (!(yield* supports("isolatedWorlds"))) {
              return
            }
            const { crossSite, origin } = yield* site
            const { expected: before, settings } = yield* emulationSettings
            const context = yield* Browser.newContext()
            yield* context.emulate(settings)
            const page = yield* context.newPage
            const child = fixtureUrl(crossSite, "<p>child</p>")
            yield* page.goto(fixtureUrl(origin, framedAt("first", child) + framedAt("second", child)))
            const expected = yield* goOffline(context, before)
            assert.deepStrictEqual(declared(yield* frameReading(page, "#second"), expected), expected)
            yield* removeFrame(page, "#first")
            yield* settles(
              Effect.map(frameReading(page, "#second"), (reading) => declared(reading, expected)),
              expected
            )
          }),
        timeout
      )

      it.effect(
        "keeps scripts off in a busy iframe after another iframe of its site is removed",
        () =>
          Effect.gen(function*() {
            if (!(yield* supports("isolatedWorlds"))) {
              return
            }
            if (!(yield* supports("emulation.javaScript.disabled"))) {
              return
            }
            const { crossSite, origin } = yield* site
            const context = yield* Browser.newContext()
            yield* context.emulate({ javaScript: "disabled" })
            const page = yield* context.newPage
            const child = fixtureUrl(crossSite, "<p>child</p>")
            yield* page.goto(fixtureUrl(origin, framedAt("first", child) + framedAt("second", child)))
            assert.isFalse((yield* frameReading(page, "#second")).scripts)
            // The request signals that the surviving frame is already running the evaluation.
            const entered = yield* Deferred.make<void>()
            yield* page.route(
              `${crossSite}/json*`,
              () => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Route.continue))
            )
            const busy = yield* page.frame(page.locator("#second")).locator("body").evaluate(() => {
              void fetch("/json")
              const end = performance.now() + 1000
              while (performance.now() < end) {
                // Keep the renderer's main thread occupied through the other frame's removal.
              }
            }).pipe(Effect.forkScoped)
            yield* Deferred.await(entered).pipe(Effect.timeout("5 seconds"))
            yield* removeFrame(page, "#first")
            yield* Fiber.join(busy)
            yield* settles(
              Effect.map(frameReading(page, "#second"), (reading) => reading.scripts),
              false
            )
          }),
        timeout
      )

      // The page's site nested in another: the inner frame shares the page's renderer
      it.effect(
        "keeps emulation in the page after an iframe holding one of its own site is removed",
        () =>
          Effect.gen(function*() {
            if (!(yield* supports("isolatedWorlds"))) {
              return
            }
            const { crossSite, origin } = yield* site
            const { expected: before, javaScript, settings } = yield* emulationSettings
            // Without a locale, which the inner frame is refused, ending its setup before the other settings
            const { locale: _, ...rest } = settings
            const { locale: __, ...others } = before
            const context = yield* Browser.newContext()
            yield* context.emulate({ ...rest, ...(javaScript ? { javaScript: "disabled" as const } : {}) })
            const page = yield* context.newPage
            const inner = framedAt("inner", fixtureUrl(origin, "<p>inner</p>"))
            yield* page.goto(fixtureUrl(origin, framedAt("outer", fixtureUrl(crossSite, inner))))
            const outer = page.frame(page.locator("#outer"))
            yield* outer.frame(outer.locator("#inner")).locator("p").pipe(Expect.toHaveText("inner"))
            const expected = yield* goOffline(context, { ...others, ...(javaScript ? { scripts: false } : {}) })
            assert.deepStrictEqual(declared(yield* pageReading(page), expected), expected)
            yield* removeFrame(page, "#outer")
            yield* settles(
              Effect.map(pageReading(page), (reading) => declared(reading, expected)),
              expected
            )
          }),
        timeout
      )

      it.effect(
        "keeps the emulated position in the page after a cross-site iframe is removed",
        () =>
          Effect.gen(function*() {
            if (!(yield* supports("isolatedWorlds"))) {
              return
            }
            if (!(yield* supports("emulation.geolocation")) || !(yield* supports("permissions"))) {
              return
            }
            const { crossSite, origin } = yield* site
            const context = yield* Browser.newContext()
            yield* context.grant(["geolocation"], { origin })
            yield* context.emulate({ geolocation: { latitude: 51.5, longitude: -0.1 } })
            const page = yield* context.newPage
            yield* page.goto(fixtureUrl(origin, framedAt("only", fixtureUrl(crossSite, "<p>child</p>"))))
            const position = page.locator("body").evaluate(() =>
              new Promise<string>((resolve) =>
                navigator.geolocation.getCurrentPosition(
                  ({ coords }) => resolve(`${coords.latitude},${coords.longitude}`),
                  (error) => resolve(`error ${error.code}`),
                  { timeout: 3000 }
                )
              )
            )
            assert.strictEqual(yield* position, "51.5,-0.1")
            yield* removeFrame(page, "#only")
            assert.strictEqual(yield* position, "51.5,-0.1")
          }),
        timeout
      )

      it.effect(
        "gives a second page's iframe of a first's site every setting, and keeps them as the first closes",
        () =>
          Effect.gen(function*() {
            if (!(yield* supports("isolatedWorlds"))) {
              return
            }
            const { crossSite, origin } = yield* site
            const { expected: before, javaScript, settings } = yield* emulationSettings
            const context = yield* Browser.newContext()
            yield* context.emulate({ ...settings, ...(javaScript ? { javaScript: "disabled" as const } : {}) })
            const all = { ...before, ...(javaScript ? { scripts: false } : {}) }
            const html = fixtureUrl(origin, framedAt("child", fixtureUrl(crossSite, "<p>child</p>")))
            const first = yield* context.newPage
            yield* first.goto(html)
            assert.deepStrictEqual(declared(yield* frameReading(first, "#child"), all), all)
            const second = yield* context.newPage
            yield* second.goto(html)
            assert.deepStrictEqual(declared(yield* frameReading(second, "#child"), all), all)
            // What a renderer process holds, which the second page's frame has from the first's
            const held: Partial<Reading> = {
              ...(before.offset === undefined ? {} : { offset: before.offset }),
              ...(before.locale === undefined ? {} : { locale: before.locale })
            }
            const expected = yield* goOffline(context, held)
            assert.deepStrictEqual(declared(yield* frameReading(second, "#child"), expected), expected)
            yield* first.close()
            yield* settles(
              Effect.map(frameReading(second, "#child"), (reading) => declared(reading, expected)),
              expected
            )
          }),
        timeout
      )

      it.effect(
        "keeps the second page's iframe locale and time zone when the first page releases them",
        () =>
          Effect.gen(function*() {
            if (!(yield* supports("isolatedWorlds")) || !(yield* supports("emulation.locale"))) {
              return
            }
            const { crossSite, origin } = yield* site
            const timezone = yield* supports("emulation.timezone")
            const settings = { locale: "fr-FR", ...(timezone ? { timezone: "Asia/Tokyo" } : {}) }
            const expected = { locale: "fr-FR", ...(timezone ? { offset: -540 } : {}) }
            const context = yield* Browser.newContext()
            const html = fixtureUrl(origin, framedAt("child", fixtureUrl(crossSite, "<p>child</p>")))
            const first = yield* context.newPage
            const second = yield* context.newPage
            yield* first.goto(html)
            yield* frameReading(first, "#child")
            yield* second.goto(html)
            yield* frameReading(second, "#child")
            const scope = yield* Effect.scope
            const read = Effect.map(frameReading(second, "#child"), (reading) => declared(reading, expected))
            yield* Effect.scoped(Effect.gen(function*() {
              yield* first.emulate(settings)
              yield* second.emulate(settings).pipe(Scope.provide(scope))
              assert.deepStrictEqual(yield* read, expected)
            }))
            yield* settles(read, expected)
          }),
        timeout
      )

      it.effect(
        "keeps a locale and time zone in an iframe that was refused them after it goes to a third site",
        () =>
          Effect.gen(function*() {
            if (!(yield* supports("isolatedWorlds")) || !(yield* supports("emulation.locale"))) {
              return
            }
            const { crossSite, origin } = yield* site
            const { expected, settings } = yield* emulationSettings
            const held: Partial<Reading> = {
              ...(expected.offset === undefined ? {} : { offset: expected.offset }),
              locale: "fr-FR"
            }
            const context = yield* Browser.newContext()
            yield* context.emulate(settings)
            const html = fixtureUrl(origin, framedAt("child", fixtureUrl(crossSite, "<p>child</p>")))
            const first = yield* context.newPage
            yield* first.goto(html)
            assert.deepStrictEqual(declared(yield* frameReading(first, "#child"), held), held)
            const second = yield* context.newPage
            yield* second.goto(html)
            // Let the document commit so the frame keeps its session as it moves.
            assert.deepStrictEqual(declared(yield* frameReading(second, "#child"), held), held)
            const third = fixtureUrl(crossSite.replace("localhost", "third.localhost"), "<p>third</p>")
            yield* second.locator("#child").evaluate((element, url) => element.setAttribute("src", url), third)
            yield* second.frame(second.locator("#child")).locator("p").pipe(Expect.toHaveText("third"))
            yield* settles(
              Effect.map(frameReading(second, "#child"), (reading) => declared(reading, held)),
              held
            )
          }),
        timeout
      )

      it.effect(
        "declares, changes, and releases a locale on a page with two iframes of one site",
        () =>
          Effect.gen(function*() {
            if (!(yield* supports("isolatedWorlds"))) {
              return
            }
            if (!(yield* supports("emulation.locale"))) {
              return
            }
            const { crossSite, origin } = yield* site
            const context = yield* Browser.newContext()
            const page = yield* context.newPage
            const child = fixtureUrl(crossSite, "<p>child</p>")
            yield* page.goto(fixtureUrl(origin, framedAt("first", child) + framedAt("second", child)))
            const locales = Effect.all([pageReading(page), frameReading(page, "#first"), frameReading(page, "#second")])
              .pipe(Effect.map((readings) => readings.map((reading) => reading.locale)))
            yield* Effect.scoped(Effect.gen(function*() {
              yield* page.emulate({ locale: "fr-FR" })
              assert.deepStrictEqual(yield* locales, ["fr-FR", "fr-FR", "fr-FR"])
              yield* Effect.scoped(Effect.gen(function*() {
                yield* page.emulate({ locale: "de-DE" })
                assert.deepStrictEqual(yield* locales, ["de-DE", "de-DE", "de-DE"])
              }))
              assert.deepStrictEqual(yield* locales, ["fr-FR", "fr-FR", "fr-FR"])
            }))
            // Only that neither declared locale is left: Firefox reports another than before the first until a new load
            for (const left of yield* locales) {
              assert.notInclude(["fr-FR", "de-DE"], left)
            }
          }),
        timeout
      )

      it.effect(
        "keeps media and offline emulation after a subscription that read response bodies ends",
        () =>
          Effect.gen(function*() {
            if (!(yield* supports("isolatedWorlds"))) {
              return
            }
            const type = yield* supports("emulation.media.type")
            const offline = yield* supports("emulation.network.offline")
            if (!type && !offline) {
              return
            }
            const { origin } = yield* site
            const context = yield* Browser.newContext()
            const page = yield* context.newPage
            yield* page.goto(fixtureUrl(origin, "<p>page</p>"), { waitUntil: "load" })
            // Chromium reads a context's bodies on a second session once a service worker is in it
            yield* page.evaluateInMainWorld(async () => {
              await navigator.serviceWorker.register("/sw.js")
              await navigator.serviceWorker.ready
            })
            yield* page.emulate({
              ...(type ? { media: { type: "print" as const } } : {}),
              ...(offline ? { network: "offline" as const } : {})
            })
            const expected = { ...(type ? { print: true } : {}), ...(offline ? { online: false } : {}) }
            assert.deepStrictEqual(declared(yield* pageReading(page), expected), expected)
            yield* Effect.scoped(Effect.asVoid(
              NetworkResponse.next(page, {
                url: `${origin}/never`,
                body: (message) => message.text
              })
            ))
            yield* settles(
              Effect.map(pageReading(page), (reading) => declared(reading, expected)),
              expected
            )
          }),
        timeout
      )

      for (const leaves of ["closes", "goes to another site"] as const) {
        it.effect(`keeps a popup's locale and time zone after its opener ${leaves}`, () =>
          Effect.gen(function*() {
            if (!(yield* supports("isolatedWorlds")) || !(yield* supports("popups.opener"))) {
              return
            }
            const { crossSite, origin } = yield* site
            const { expected, settings } = yield* emulationSettings
            const context = yield* Browser.newContext()
            yield* context.emulate(settings)
            const opener = yield* context.newPage
            const target = fixtureUrl(origin, "<h1>Popup</h1>")
            yield* opener.goto(
              fixtureUrl(origin, `<button onclick="window.open('${target}')">Open popup</button>`)
            )
            const opened = yield* Popup.next(opener)
            yield* opener.getByRole("button", { name: "Open popup" }).click()
            const popup = yield* opened
            yield* popup.getByRole("heading").pipe(Expect.toHaveText("Popup"))
            assert.deepStrictEqual(declared(yield* pageReading(popup), expected), expected)
            // What a renderer process holds, which the popup has from its opener's session
            const held: Partial<Reading> = {
              ...(expected.offset === undefined ? {} : { offset: expected.offset }),
              ...(expected.locale === undefined ? {} : { locale: expected.locale })
            }
            yield* leaves === "closes" ? opener.close() : opener.goto(fixtureUrl(crossSite, "<p>away</p>"))
            yield* settles(
              Effect.map(pageReading(popup), (reading) => declared(reading, held)),
              held
            )
          }), timeout)
      }

      // ── Declarations on a page with a cross-site iframe ──

      it.effect(
        "applies a viewport to a page with a cross-site iframe, which follows its frame, and releases it",
        () =>
          Effect.gen(function*() {
            if (!(yield* supports("emulation.viewport"))) {
              return
            }
            yield* crossSiteFrame(
              (target) => target.emulate({ viewport: { width: 640, height: 480 } }),
              framed
            )
          }),
        timeout
      )

      it.effect("applies and releases a viewport after a cross-site iframe has loaded", () =>
        Effect.gen(function*() {
          if (!(yield* supports("emulation.viewport"))) {
            return
          }
          const { crossSite, origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const context = yield* Browser.newContext()
            const page = yield* context.newPage
            yield* page.goto(
              fixtureUrl(
                origin,
                `<pre id="size"></pre><script>addEventListener('resize', () => { document.getElementById('size').textContent = innerWidth + 'x' + innerHeight })</script><pre id="out">pending</pre><script>addEventListener('message', e => { document.getElementById('out').textContent = e.data })</script><iframe style="width:300px;height:200px;border:0" src="${
                  fixtureUrl(crossSite, frameBody)
                }"></iframe>`
              ),
              { waitUntil: "load" }
            )
            yield* Expect.that(page.locator("#out").readText, framed)
            yield* Effect.scoped(Effect.gen(function*() {
              yield* page.emulate({ viewport: { width: 640, height: 480 } })
              yield* page.locator("#size").pipe(Expect.toHaveText("640x480"))
            }))
          }))
        }), timeout)

      it.effect(
        "applies the other emulation overrides to a page with a cross-site iframe and releases them",
        () =>
          Effect.gen(function*() {
            const settings: Parameters<Page.Page["emulate"]>[0] = {
              ...((yield* supports("emulation.userAgent")) ? { userAgent: "strider-oopif/1" } : {}),
              ...((yield* supports("emulation.locale")) ? { locale: "de-DE" } : {}),
              ...((yield* supports("emulation.timezone")) ? { timezone: "Europe/Berlin" } : {}),
              ...((yield* supports("emulation.media.colorScheme")) ? { media: { colorScheme: "dark" as const } } : {}),
              ...((yield* supports("emulation.geolocation")) ? { geolocation: { latitude: 52, longitude: 13 } } : {}),
              ...((yield* supports("emulation.cpuSlowdown")) ? { cpuSlowdown: 2 } : {}),
              ...((yield* supports("emulation.network.throttling"))
                ? { network: { download: 1e6, upload: 1e6, latency: "10 millis" as const } }
                : {}),
              ...((yield* supports("emulation.touch")) ? { touch: true } : {}),
              ...((yield* supports("emulation.javaScript")) ? { javaScript: "enabled" as const } : {})
            }
            yield* crossSiteFrame(
              (target) => target.emulate(settings),
              framed
            )
          }),
        timeout
      )

      it.effect(
        "applies extra headers to a page with a cross-site iframe and releases them",
        () =>
          Effect.gen(function*() {
            if (!(yield* supports("emulation.extraHTTPHeaders"))) {
              return
            }
            yield* crossSiteFrame(
              (target) => target.emulate({ extraHTTPHeaders: { "x-oopif": "1" } }),
              framed
            )
          }),
        timeout
      )

      // Each step loads the parent afresh and needs the frame's document and the frame's own fetch from the same
      // scope's route: on Chromium the document pauses on its parent's session, before the frame's target attaches, and
      // the fetch on the frame's own session. The context's route comes first alone, so it alone must reach the frame
      // of a new page; then the page's takes precedence, and each closed scope must stop answering.
      it.effect(
        "routes a page with a cross-site iframe and releases the routes",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { crossSite, origin } = yield* site
            const fetched = "/fixture?html=server"
            // The frame's document, which names its scope and then the scope its fetch's answer came from
            const frameDocument = (scope: string) =>
              `${frameBody}<script>fetch('${fetched}', { cache: 'no-store' }).then((response) => response.text()).then((tag) => { window.__tag = '${scope}/' + tag; report() })</script>`
            const noStore = { "cache-control": "no-store" }
            const route = (target: Page.Page | UserContext.UserContext, scope: string) =>
              target.route(`${crossSite}/fixture*`, ({ request }) =>
                Route.fulfill(
                  request.url === `${crossSite}${fetched}`
                    ? HttpServerResponse.text(scope, { headers: noStore })
                    : HttpServerResponse.text(frameDocument(scope), { contentType: "text/html", headers: noStore })
                ))
            // The server's own frame, at a URL the routes match
            const parent = fixtureUrl(
              origin,
              `<title>parent</title><pre id="out">pending</pre><script>addEventListener('message', (e) => { document.getElementById('out').textContent = e.data })</script><iframe style="width:300px;height:200px;border:0" src="${
                fixtureUrl(crossSite, frameDocument("server"))
              }"></iframe>`
            )
            const loads = Effect.fnUntraced(function*(page: Page.Page, tag: string) {
              yield* page.goto(parent)
              yield* Expect.that(page.locator("#out").readText, tagged(tag))
            })
            const context = yield* Browser.newContext()
            const contextRoute = yield* Effect.acquireRelease(Scope.make(), (scope, exit) => Scope.close(scope, exit))
            yield* route(context, "context").pipe(Scope.provide(contextRoute))
            const page = yield* context.newPage
            yield* loads(page, "context/context")
            yield* Effect.scoped(Effect.gen(function*() {
              yield* route(page, "page")
              yield* loads(page, "page/page")
            }))
            yield* loads(page, "context/context")
            yield* Scope.close(contextRoute, Exit.void)
            yield* loads(page, "server/server")
          })),
        timeout
      )

      it.effect("runs init scripts in a page with a cross-site iframe and releases them", () =>
        crossSiteFrame(
          (target) => target.addInitScript({ source: "window.__tag = 'init'" }),
          tagged("init")
        ), timeout)

      // ── Init scripts ──

      for (const timing of [undefined, "beforeAuthorScript"] as const) {
        it.effect(
          `runs launched context init scripts before author scripts with ${timing ?? "default"} timing`,
          () =>
            Effect.gen(function*() {
              const { origin } = yield* site
              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* SharedContext.newPage
                yield* page.context.addInitScript({ source: "window.__launchedTiming = 'before'" }, { timing })
                yield* page.goto(
                  fixtureUrl(origin, "<h1><script>document.write(window.__launchedTiming ?? 'missing')</script></h1>")
                )
                yield* page.getByRole("heading").pipe(Expect.toHaveText("before"))
              }))
            }),
          timeout
        )
      }

      it.effect(
        "runs call site 11: scripts in order, after their dependencies, in every frame",
        () =>
          Effect.gen(function*() {
            const { crossSite, origin } = yield* site
            const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "strider-init-")), "script.js")
            fs.writeFileSync(file, "(window.order = window.order || []).push('path')")
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const helper = yield* page.context.addInitScript(() => {
                ;(window as unknown as { order: Array<string> }).order = ["helper"]
              })
              yield* page.addInitScript({ source: "window.order.push('uses helper')" }, { after: [helper] })
              const broken = yield* page.addInitScript({ source: "throw new Error('init threw')" })
              yield* page.addInitScript({ source: "window.order.push('after broken')" }, { after: [broken] })
              yield* page.addInitScript({ path: file })
              const thrown = yield* UncaughtException.next(page)
              const child =
                `<script>parent.postMessage(location.origin + ' ' + JSON.stringify(window.order), '*')</script>`
              const result = yield* run(
                page,
                origin,
                `await new Promise((resolve) => { if (messages.length >= 2) return resolve(); addEventListener('message', () => messages.length >= 2 && resolve()) }); return [window.order, window.frames.length, ...window.messages]`,
                `<script>window.messages = []; addEventListener('message', (e) => messages.push(e.data))</script><iframe src="${
                  fixtureUrl(origin, child)
                }"></iframe><iframe src="${fixtureUrl(crossSite, child)}"></iframe>`
              )
              const [order, , ...frames] = result as [Array<string>, number, ...Array<string>]
              assert.deepStrictEqual(order, ["helper", "uses helper", "path"])
              assert.sameMembers(frames, [
                `${origin} ["helper","uses helper","path"]`,
                `${crossSite} ["helper","uses helper","path"]`
              ])
              assert.strictEqual((yield* thrown).message, "init threw")
            }))
          }),
        timeout
      )

      it.effect(
        "runs an init script in a same-origin iframe's loaded document, which reads its own URL",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const ownRun = iframesWithOwnRun[name] ?? ["plain", "early"]
              assert.strictEqual(
                yield* status("initScripts.reusedWindow"),
                iframesWithOwnRun[name] === undefined ? "supported" : "partial"
              )
              // Each run records the URL it read on the window, which a same-origin first document keeps from the
              // frame's initial blank one, and marks the document it ran in, which is the loaded document's own
              yield* page.addInitScript({
                source: "(window.initRuns ??= []).push(document.URL); document.initRan = true"
              })
              const child = (frame: string) =>
                fixtureUrl(
                  origin,
                  `<script>parent.postMessage(JSON.stringify({ frame: '${frame}', url: location.href, runs: window.initRuns ?? [], ran: document.initRan === true }), '*')</script>`
                )
              // The early frame's window is read in the script that appends it, so it can't have loaded yet
              const reports = (yield* run(
                page,
                origin,
                `await new Promise((resolve) => { const done = () => { if (messages.length >= 2) resolve() }; done(); addEventListener('message', done) }); return window.messages`,
                `<script>window.messages = []; addEventListener('message', (e) => messages.push(e.data))</script><iframe src="${
                  child("plain")
                }"></iframe><script>const early = document.createElement('iframe'); early.src = ${
                  JSON.stringify(child("early"))
                }; document.body.append(early); early.contentWindow</script>`
              )) as Array<string>
              const frames = reports.map((report) =>
                JSON.parse(report) as { frame: "plain" | "early"; url: string; runs: Array<string>; ran: boolean }
              )
              assert.sameMembers(
                frames.map(({ frame }) => frame),
                ["plain", "early"]
              )
              for (const { frame, ran, runs, url } of frames) {
                assert.isNotEmpty(runs, `the script ran in the ${frame} frame's window`)
                // Where the loaded document keeps its initial blank window and the backend runs the script only in
                // a new one, the run it has is the blank document's
                if (ownRun.includes(frame)) {
                  assert.deepStrictEqual(
                    { lastRun: runs.at(-1), ran },
                    { lastRun: url, ran: true },
                    `${frame}: ${JSON.stringify(runs)}`
                  )
                }
              }
            }))
          }),
        timeout
      )

      it.effect(
        "stops a dependent once its dependency is removed, and refuses one already gone",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const helper = yield* page.addInitScript({ source: "window.order = ['helper']" })
              yield* page.addInitScript({ source: "window.order.push('dependent')" }, { after: [helper] })
              assert.deepStrictEqual(yield* run(page, origin, "return window.order"), ["helper", "dependent"])
              yield* helper.remove
              assert.strictEqual(yield* run(page, origin, "return window.order ?? null"), null)
              const error = yield* Effect.flip(page.addInitScript({ source: "1" }, { after: [helper] }))
              assert(Declaration.isDeclarationError(error) && error.reason._tag === "DependencyReleased", String(error))
              // A context's script can't follow a page's, which it may outlive
              const pageScript = yield* page.addInitScript({ source: "1" })
              const narrower = yield* Effect.flip(page.context.addInitScript({ source: "1" }, { after: [pageScript] }))
              assert(
                Declaration.isDeclarationError(narrower) && narrower.reason._tag === "InvalidInput",
                String(narrower)
              )
            }))
          }),
        timeout
      )

      it.effect("leaves no script running after concurrent removals", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            const first = yield* page.addInitScript({ source: "(window.ran ??= []).push('first')" })
            const second = yield* page.addInitScript({ source: "(window.ran ??= []).push('second')" })
            assert.deepStrictEqual(yield* run(page, origin, "return window.ran"), ["first", "second"])
            yield* Effect.all([first.remove, second.remove], { concurrency: "unbounded", discard: true })
            assert.strictEqual(yield* run(page, origin, "return window.ran ?? null"), null)
          }))
        }), timeout)

      it.effect(
        "runs each of the init scripts declared at once exactly once in a new document",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const expected: Array<string> = []
              for (let i = 0; i < 10; i++) {
                expected.push(`a${i}`, `b${i}`)
                yield* Effect.all([
                  page.addInitScript({ source: `(window.ran ??= []).push('a${i}')` }),
                  page.addInitScript({ source: `(window.ran ??= []).push('b${i}')` })
                ], { concurrency: "unbounded", discard: true })
              }
              const ran = (yield* run(page, origin, "return window.ran")) as Array<string>
              assert.sameMembers(ran, expected)
              assert.strictEqual(ran.length, expected.length)
            }))
          }),
        timeout
      )

      it.effect(
        "runs each kept init script once in iframes added while other scripts are added and removed",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const isolatedWorld = yield* supports("isolatedWorlds")
              const timing = name === "WebKit" ? "bestEffort" : "beforeAuthorScript"
              const kept = yield* page.addInitScript({ source: "window.first = (window.first ?? 0) + 1" }, { timing })
              yield* page.addInitScript({ source: "window.after = (window.after ?? 0) + 1" }, { after: [kept], timing })
              yield* page.addInitScript(
                { source: "window.throwing = (window.throwing ?? 0) + 1; throw new Error('init threw')" },
                { timing }
              )
              if (isolatedWorld) {
                // The page's world sees the frame element's attributes, not the isolated world's globals
                yield* page.addInitScript(
                  {
                    source: "frameElement?.setAttribute('data-ran', Number(frameElement.getAttribute('data-ran')) + 1)"
                  },
                  { world: "isolated" }
                )
              }
              yield* page.exposeBinding(
                "kept",
                { arguments: Schema.Tuple([]), result: Schema.String },
                () => Effect.succeed("answered")
              )
              yield* page.routeWebSocket(
                "**/kept-socket",
                (connection) =>
                  connection.open({
                    fromPage: (_, endpoint) => endpoint.send({ _tag: "Text", data: "routed" })
                  }),
                { implementation: "script", timing }
              )
              yield* page.goto(`${origin}/fixture`, { waitUntil: "load" })
              // Adds an iframe every few milliseconds, at most 30. Resolves once five are in.
              yield* page.evaluateInMainWorld(() =>
                new Promise<void>((resolve) => {
                  const state = window as any
                  state.added = 0
                  const add = () => {
                    if (state.stop === true || state.added >= 30) {
                      return
                    }
                    document.body.append(document.createElement("iframe"))
                    if (++state.added === 5) {
                      resolve()
                    }
                    setTimeout(add, 10)
                  }
                  add()
                })
              )
              const added = page.evaluateInMainWorld(() => (window as any).added as number)
              const before = yield* added
              // Each change costs Firefox time for every iframe there is, so few changes and iframes
              for (let i = 0; i < 5; i++) {
                // One change in each world that has a kept script
                yield* Effect.scoped(Effect.gen(function*() {
                  yield* page.addInitScript({ source: "window.other = 1" }, { timing })
                  if (isolatedWorld) {
                    yield* page.addInitScript({ source: "window.other = 1" }, { world: "isolated" })
                  }
                }))
              }
              const during = (yield* added) - before
              const { total, wrong } = yield* page.evaluateInMainWorld(
                (hasIsolated: boolean) =>
                  new Promise<void>((resolve) => setTimeout(resolve, 100)).then(async () => {
                    ;(window as any).stop = true
                    const url = location.origin.replace("http:", "ws:") + "/kept-socket"
                    const frames = Array.from(document.querySelectorAll("iframe"))
                    // For each part, how many iframes read each value other than the one expected
                    const wrong: Record<string, Record<string, number>> = {}
                    const check = (part: string, value: unknown, expected: unknown) => {
                      if (value === expected) {
                        return
                      }
                      const values = wrong[part] ??= {}
                      values[String(value)] = (values[String(value)] ?? 0) + 1
                    }
                    const read = async (frame: HTMLIFrameElement) => {
                      const child = frame.contentWindow as any
                      check("first", child.first ?? 0, 1)
                      check("after", child.after ?? 0, 1)
                      check("throwing", child.throwing ?? 0, 1)
                      if (hasIsolated) {
                        check("isolated", Number(frame.getAttribute("data-ran")), 1)
                      }
                      const late = new Promise<string>((done) => setTimeout(() => done("no answer"), 5_000))
                      check(
                        "binding",
                        child.kept === undefined ? "missing" : await Promise.race([child.kept(), late]),
                        "answered"
                      )
                      const reply = new Promise<string>((done) => {
                        const socket = new child.WebSocket(url) as WebSocket
                        socket.onopen = () => socket.send("native")
                        socket.onmessage = (event) => {
                          done(String(event.data))
                          socket.close()
                        }
                        socket.onerror = () => done("error")
                      })
                      check("socket", await Promise.race([reply, late]), "routed")
                    }
                    // A few at a time: a route refuses sockets past its ceiling of connections
                    for (let i = 0; i < frames.length; i += 4) {
                      await Promise.all(frames.slice(i, i + 4).map(read))
                    }
                    return { total: frames.length, wrong }
                  }),
                isolatedWorld
              )
              assert.isAbove(during, 0, "no iframe was added during the changes")
              assert.deepStrictEqual(wrong, {}, `${total} iframes, ${during} added during the changes`)
            }))
          }),
        timeout
      )

      it.effect(
        "runs a script in the isolated world, apart from the page's, where the backend can",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const added = page.addInitScript({ source: "window.isolatedRan = true" }, { world: "isolated" })
              if (name === "WebKit") {
                const error = yield* Effect.flip(added)
                assert(Declaration.isDeclarationError(error) && error.reason._tag === "Unsupported", String(error))
                return
              }
              yield* added
              // The page's world doesn't see what the isolated one set
              assert.strictEqual(yield* run(page, origin, "return window.isolatedRan ?? null"), null)
            }))
          }),
        timeout
      )

      // ── Emulation ──

      it.effect("applies extra request headers and restores scoped replacements", () =>
        Effect.gen(function*() {
          const { origin, served } = yield* site
          const page = yield* Browser.newPage({
            emulation: { extraHTTPHeaders: { "X-Strider": "context", "x-context": "yes" } }
          })
          const sibling = yield* page.context.newPage
          const isolated = yield* SharedContext.newPage
          const read = (target: Page.Page) =>
            target.evaluateInMainWorld(() => fetch("/headers").then((r) => r.json()) as Promise<Record<string, string>>)
          yield* sibling.goto(`${origin}/hello`)
          assert.strictEqual((yield* read(sibling))["x-strider"], "context")
          yield* isolated.goto(`${origin}/hello`)
          assert.strictEqual((yield* read(isolated))["x-strider"], undefined)
          const temporary = yield* isolated.context.emulate({ extraHTTPHeaders: { "x-temporary": "yes" } })
          assert.strictEqual((yield* read(isolated))["x-temporary"], "yes")
          yield* temporary.remove
          assert.strictEqual((yield* read(isolated))["x-temporary"], undefined)
          const registration = yield* page.emulate({ extraHTTPHeaders: { "X-Strider": "outer" } })
          yield* page.goto(fixtureUrl(origin, "<img src=\"/hello?extra-header-resource\">"))
          assert.strictEqual(
            served.find((r) => r.path.includes("extra-header-resource"))?.headers["x-strider"],
            "outer"
          )
          assert.strictEqual(
            served.find((r) => r.path.startsWith("/fixture") && r.path.includes("extra-header-resource"))
              ?.headers["x-strider"],
            "outer"
          )
          assert.strictEqual((yield* read(page))["x-context"], "yes")
          yield* Effect.scoped(Effect.gen(function*() {
            yield* page.emulate({ extraHTTPHeaders: { "x-strider": "inner" } })
            assert.strictEqual((yield* read(page))["x-strider"], "inner")
          }))
          assert.strictEqual((yield* read(page))["x-strider"], "outer")
          yield* Effect.scoped(Effect.gen(function*() {
            yield* page.emulate({ extraHTTPHeaders: {} })
            assert.strictEqual((yield* read(page))["x-strider"], "context")
          }))
          yield* Effect.scoped(Effect.gen(function*() {
            yield* page.route(
              `${origin}/headers`,
              () => Route.continueWith((request) => HttpClientRequest.setHeader(request, "x-strider", "route"))
            )
            assert.strictEqual((yield* read(page))["x-strider"], "route")
          }))
          assert.strictEqual((yield* read(sibling))["x-strider"], "context")
          yield* registration.remove
          assert.strictEqual((yield* read(page))["x-strider"], "context")
          const older = yield* page.emulate({ extraHTTPHeaders: { "x-strider": "older" } })
          const newer = yield* page.emulate({ extraHTTPHeaders: { "x-strider": "newer" } })
          yield* older.remove
          assert.strictEqual((yield* read(page))["x-strider"], "newer")
          yield* newer.remove
          assert.strictEqual((yield* read(page))["x-strider"], "context")
          const contextRegistration = yield* page.context.emulate({ extraHTTPHeaders: { "x-strider": "new-context" } })
          const later = yield* page.context.newPage
          yield* later.goto(`${origin}/hello`)
          assert.strictEqual((yield* read(later))["x-strider"], "new-context")
          yield* contextRegistration.remove
          assert.strictEqual((yield* read(later))["x-strider"], "context")
        }), timeout)

      it.effect("rejects invalid extra headers before applying any field", () =>
        Effect.gen(function*() {
          const page = yield* SharedContext.newPage
          const width = yield* page.evaluateInMainWorld(() => innerWidth)
          const error = yield* Effect.flip(
            page.emulate({ viewport: { width: 640, height: 480 }, extraHTTPHeaders: { "bad name": "value" } })
          )
          assert(Declaration.isDeclarationError(error) && error.reason._tag === "InvalidInput")
          assert.strictEqual(
            yield* page.evaluateInMainWorld(() => innerWidth),
            width
          )
        }), timeout)

      it.effect("runs call site 6: a context created with a locale", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const created = Browser.newPage({ emulation: { locale: "de-DE", timezone: "Asia/Tokyo" } })
            if (!(yield* supports("emulation.locale")) || !(yield* supports("emulation.timezone"))) {
              const error = yield* Effect.flip(created)
              assert(Page.isPageError(error) && error.reason._tag === "Unsupported", String(error))
              return
            }
            const page = yield* created
            assert.deepStrictEqual(
              yield* run(page, origin, "return [navigator.language, Intl.DateTimeFormat().resolvedOptions().timeZone]"),
              ["de-DE", "Asia/Tokyo"]
            )
          }))
        }), timeout)

      it.effect("emulates a time zone written as a UTC offset or as an IANA alias", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* Browser.newPage()
            // Each zone, and the offset a date shows under it: ICU's GMT offset, ECMAScript's offset, and a link
            // name that Intl.supportedValuesOf leaves out
            const zones = [["GMT+10:00", "GMT+1000"], ["-12:34", "GMT-1234"], ["Asia/Calcutta", "GMT+0530"]] as const
            const supported = yield* supports("emulation.timezone")
            const outcome = Effect.fnUntraced(function*(timezone: string) {
              const exit = yield* Effect.exit(Effect.scoped(Effect.gen(function*() {
                yield* page.emulate({ timezone })
                return yield* run(page, origin, "return String(new Date(1479579154987))")
              })))
              if (Exit.isSuccess(exit)) {
                return String(exit.value).match(/GMT[+-]\d{4}/)?.[0] ?? String(exit.value)
              }
              const error = Cause.findErrorOption(exit.cause)
              return Option.isSome(error) && Declaration.isDeclarationError(error.value)
                ? error.value.reason._tag
                : String(exit.cause)
            })
            const results: Record<string, string> = {}
            const expected: Record<string, string> = {}
            for (const [timezone, offset] of zones) {
              results[timezone] = yield* outcome(timezone)
              expected[timezone] = supported ? offset : "Unsupported"
            }
            assert.deepStrictEqual(results, expected)
          }))
        }), timeout)

      it.effect(
        "gives a page a device's width, scale, user agent, and touch, or fails naming what it can't",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const device = Device.descriptors["Pixel 7"]
              const page = yield* SharedContext.newPage
              const emulated = page.emulate(device)
              // A device's fields are declared in this order, and the first the backend can't apply is named
              for (
                const capability of [
                  "emulation.viewport.mobile",
                  "emulation.userAgent",
                  "emulation.touch",
                  "emulation.clientHints"
                ]
              ) {
                if (yield* supports(capability)) {
                  continue
                }
                const error = yield* Effect.flip(emulated)
                assert(Declaration.isDeclarationError(error) && error.reason._tag === "Unsupported", String(error))
                assert.strictEqual((error.reason as { capability: string }).capability, capability)
                return
              }
              yield* emulated
              assert.deepStrictEqual(
                yield* run(
                  page,
                  origin,
                  "return [innerWidth, devicePixelRatio, navigator.userAgent, navigator.maxTouchPoints]",
                  "<meta name='viewport' content='width=device-width,initial-scale=1'>"
                ),
                [device.viewport.width, device.viewport.deviceScaleFactor, device.userAgent, 5]
              )
            }))
          }),
        timeout
      )

      it.effect(
        "reports a user agent's client hints in navigator.userAgentData, or refuses them",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const emulated = page.emulate({
                userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Strider/1.0",
                clientHints: { platform: "Windows", platformVersion: "15.0.0", model: "", mobile: false }
              })
              for (const capability of ["emulation.userAgent", "emulation.clientHints"]) {
                if (yield* supports(capability)) {
                  continue
                }
                const error = yield* Effect.flip(emulated)
                assert(Declaration.isDeclarationError(error) && error.reason._tag === "Unsupported", String(error))
                assert.strictEqual((error.reason as { capability: string }).capability, capability)
                return
              }
              yield* emulated
              assert.deepStrictEqual(
                yield* run(
                  page,
                  origin,
                  "const data = navigator.userAgentData; return [data.platform, data.mobile, " +
                    "(await data.getHighEntropyValues(['platformVersion'])).platformVersion]"
                ),
                ["Windows", false, "15.0.0"]
              )
            }))
          }),
        timeout
      )

      it.effect(
        "creates a context at a device scale factor, and refuses a scale it can't apply",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const capability = "emulation.viewport.deviceScaleFactor"
              const viewport = { width: 375, height: 300, deviceScaleFactor: 2 }
              if (!(yield* supports(capability))) {
                const error = yield* Browser.newContext({ emulation: { viewport } }).pipe(Effect.flip)
                assert(UserContext.isUserContextError(error) && error.reason._tag === "Unsupported", String(error))
                assert.strictEqual(error.reason.capability, capability)
                return
              }
              const page = yield* Browser.newPage({ emulation: { viewport } })
              assert.deepStrictEqual(yield* run(page, origin, "return [innerWidth, devicePixelRatio]"), [375, 2])
              // The image is in device pixels: two for each CSS pixel
              const png = new DataView(
                (yield* page.screenshot({
                  area: {
                    clip: {
                      x: Pixels.Css.make(0),
                      y: Pixels.Css.make(0),
                      width: Pixels.Css.make(100),
                      height: Pixels.Css.make(100)
                    }
                  }
                })).buffer
              )
              assert.deepStrictEqual([png.getUint32(16), png.getUint32(20)], [200, 200])
              // A later declaration keeps the context's scale, or changes it where the backend can
              const rescaled = Effect.scoped(Effect.gen(function*() {
                yield* page.emulate({ viewport: { width: 360, height: 200, deviceScaleFactor: 3 } })
                return yield* run(page, origin, "return [innerWidth, devicePixelRatio]")
              }))
              if (yield* fullySupports(capability)) {
                assert.deepStrictEqual(yield* rescaled, [360, 3])
              } else {
                const error = yield* Effect.flip(rescaled)
                assert(Declaration.isDeclarationError(error) && error.reason._tag === "Unsupported", String(error))
                assert.strictEqual((error.reason as { capability: string }).capability, capability)
                yield* Effect.scoped(Effect.gen(function*() {
                  yield* page.emulate({ viewport: { width: 360, height: 200, deviceScaleFactor: 2 } })
                  assert.deepStrictEqual(yield* run(page, origin, "return [innerWidth, devicePixelRatio]"), [360, 2])
                }))
              }
            }))
          }),
        timeout
      )

      it.effect("applies a fractional device scale factor, or refuses it", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const capability = "emulation.viewport.deviceScaleFactor"
            const created = Browser.newPage({
              emulation: { viewport: { width: 320, height: 240, deviceScaleFactor: 1.5 } }
            })
            if (yield* fullySupports(capability)) {
              assert.deepStrictEqual(yield* run(yield* created, origin, "return devicePixelRatio"), 1.5)
              return
            }
            const error = yield* Effect.flip(created)
            assert(Page.isPageError(error) && error.reason._tag === "Unsupported", String(error))
            assert.strictEqual(error.reason.capability, capability)
          }))
        }), timeout)

      it.effect("emulates each field, or fails naming what the backend can't", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* Browser.newPage()
            yield* page.goto(`${origin}/hello`)
            const attempt = Effect.fnUntraced(function*(settings: Parameters<Page.Page["emulate"]>[0], read: string) {
              const exit = yield* Effect.exit(Effect.scoped(Effect.gen(function*() {
                yield* page.emulate(settings)
                return yield* run(page, origin, read)
              })))
              if (exit._tag === "Success") {
                return exit.value
              }
              const error = exit.cause.reasons.find((reason) => reason._tag === "Fail")
              assert(error !== undefined && Declaration.isDeclarationError(error.error), String(exit.cause))
              assert.strictEqual(error.error.reason._tag, "Unsupported")
              return `unsupported ${(error.error.reason as { capability: string }).capability}`
            })
            const results = {
              viewport: yield* attempt({ viewport: { width: 640, height: 480 } }, "return innerWidth"),
              userAgent: yield* attempt({ userAgent: "Strider/1.0" }, "return navigator.userAgent"),
              timezone: yield* attempt(
                { timezone: "Asia/Tokyo" },
                "return Intl.DateTimeFormat().resolvedOptions().timeZone"
              ),
              media: yield* attempt(
                { media: { colorScheme: "dark" } },
                "return matchMedia('(prefers-color-scheme: dark)').matches"
              ),
              throttling: yield* attempt(
                { network: { download: 1e6, upload: 1e6, latency: "10 millis" } },
                "return 'applied'"
              ),
              cpu: yield* attempt({ cpuSlowdown: 2 }, "return 'applied'"),
              touch: yield* attempt({ touch: true }, "return navigator.maxTouchPoints"),
              mobile: yield* attempt({ viewport: { width: 400, height: 700, mobile: true } }, "return 'applied'")
            }
            // What each field's capability says: applied, or refused under its name
            const or = (capability: string, applied: unknown) =>
              Effect.map(status(capability), (found) => found === "unsupported" ? `unsupported ${capability}` : applied)
            const expected = {
              viewport: yield* or("emulation.viewport", 640),
              userAgent: yield* or("emulation.userAgent", "Strider/1.0"),
              timezone: yield* or("emulation.timezone", "Asia/Tokyo"),
              media: (yield* status("emulation.media")) === "unsupported"
                ? "unsupported emulation.media"
                : yield* or("emulation.media.colorScheme", true),
              throttling: yield* or("emulation.network.throttling", "applied"),
              cpu: yield* or("emulation.cpuSlowdown", "applied"),
              touch: yield* or("emulation.touch", 5),
              mobile: yield* or("emulation.viewport.mobile", "applied")
            }
            assert.deepStrictEqual(results, expected)
            // Each call's scope closed, so the page is as it was
            assert.notStrictEqual(yield* run(page, origin, "return innerWidth"), 640)
            // Offline, a page can't be navigated to read it: it says what it sees when asked
            if (!(yield* supports("emulation.network.offline"))) {
              return
            }
            yield* page.goto(fixtureUrl(
              origin,
              `<button onclick="document.getElementById('online').textContent = String(navigator.onLine)">Check</button><p id="online"></p>`
            ))
            yield* Effect.scoped(Effect.gen(function*() {
              yield* page.emulate({ network: "offline" })
              yield* page.getByRole("button", { name: "Check" }).click()
              yield* page.locator("#online").pipe(Expect.toHaveText("false"))
            }))
          }))
        }), timeout)

      it.effect("emulates a position, with the permission granted to its origin", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            if (!(yield* supports("permissions"))) {
              const error = yield* Effect.flip(page.context.grant(["geolocation"], { origin }))
              assert(Declaration.isDeclarationError(error) && error.reason._tag === "Unsupported", String(error))
              return
            }
            yield* page.context.grant(["geolocation"], { origin })
            yield* page.context.emulate({ geolocation: { latitude: 51.5, longitude: -0.1, accuracy: 10 } })
            assert.deepStrictEqual(
              yield* run(
                page,
                origin,
                "return new Promise((resolve) => navigator.geolocation.getCurrentPosition((p) => resolve([p.coords.latitude, p.coords.longitude]), (e) => resolve('error ' + e.code)))"
              ),
              [51.5, -0.1]
            )
          }))
        }), timeout)

      it.effect("rejects invalid geolocation coordinates before applying any field", () =>
        Effect.gen(function*() {
          const page = yield* SharedContext.newPage
          const width = yield* page.evaluateInMainWorld(() => innerWidth)
          const targetWidth = width === 640 ? 641 : 640
          for (
            const [geolocation, input] of [
              [{ latitude: 10, longitude: 200 }, "geolocation.longitude"],
              [{ latitude: 95, longitude: 10 }, "geolocation.latitude"],
              [{ latitude: 10, longitude: 10, accuracy: -1 }, "geolocation.accuracy"]
            ] as const
          ) {
            const error = yield* Effect.flip(
              page.emulate({ viewport: { width: targetWidth, height: 480 }, geolocation })
            )
            assert(Declaration.isDeclarationError(error) && error.reason._tag === "InvalidInput", String(error))
            assert.strictEqual(error.reason.input, input)
            assert.strictEqual(
              yield* page.evaluateInMainWorld(() => innerWidth),
              width
            )
          }
        }), timeout)

      // ── Permissions ──

      it.effect(
        "grants a permission and takes it back, and to every origin where the backend can",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const query = "return navigator.permissions.query({ name: 'notifications' }).then((p) => p.state)"
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              if (!(yield* supports("permissions"))) {
                const error = yield* Effect.flip(page.context.grant(["notifications"], { origin }))
                assert(Declaration.isDeclarationError(error) && error.reason._tag === "Unsupported", String(error))
                return
              }
              const granted = yield* page.context.grant(["notifications"], { origin })
              assert.strictEqual(yield* run(page, origin, query), "granted")
              yield* granted.remove
              assert.strictEqual(yield* run(page, origin, query), "prompt")
              const everywhere = page.context.grant(["notifications"])
              if (!(yield* supports("permissions.anyOrigin"))) {
                const error = yield* Effect.flip(everywhere)
                assert(Declaration.isDeclarationError(error) && error.reason._tag === "Unsupported", String(error))
              } else {
                yield* everywhere
                assert.strictEqual(yield* run(page, origin, query), "granted")
              }
            }))
          }),
        timeout
      )

      it.effect(
        "denies a permission, which its change reports, and restores what was in force once removed",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const query = "return navigator.permissions.query({ name: 'notifications' }).then((p) => p.state)"
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              if (!(yield* supports("permissions"))) {
                const error = yield* Effect.flip(page.context.deny(["notifications"], { origin }))
                assert(Declaration.isDeclarationError(error) && error.reason._tag === "Unsupported", String(error))
                return
              }
              const browser = yield* Browser.Browser
              const tabs = yield* browser.pages
              const observed = (yield* tabs[0]!.control).context
              const refused = yield* Effect.flip(observed.deny(["notifications"], { origin }))
              assert(Declaration.isDeclarationError(refused) && refused.reason._tag === "NotPermitted", String(refused))
              // The page that's open hears the change
              yield* page.goto(fixtureUrl(
                origin,
                `<p id="state">pending</p><script>navigator.permissions.query({ name: 'notifications' }).then((status) => { document.getElementById('state').textContent = status.state; status.onchange = () => { document.getElementById('state').textContent = 'changed ' + status.state } })</script>`
              ))
              yield* page.locator("#state").pipe(Expect.toHaveText("prompt"))
              const denied = yield* page.context.deny(["notifications"], { origin })
              yield* page.locator("#state").pipe(Expect.toHaveText("changed denied"))
              assert.strictEqual(yield* run(page, origin, query), "denied")
              yield* denied.remove
              assert.strictEqual(yield* run(page, origin, query), "prompt")
              // A denial over a grant holds while it lives; once it goes, the grant is in force again
              yield* page.context.grant(["notifications"], { origin })
              const over = yield* page.context.deny(["notifications"], { origin })
              assert.strictEqual(yield* run(page, origin, query), "denied")
              yield* over.remove
              assert.strictEqual(yield* run(page, origin, query), "granted")
              const remaining = yield* page.context.deny(["notifications"], { origin })
              const newest = yield* page.context.grant(["notifications"], { origin })
              yield* newest.remove
              assert.strictEqual(yield* run(page, origin, query), "denied")
              const rejected = yield* Effect.flip(
                page.context.grant(["notifications", "not-a-permission"], { origin })
              )
              assert(
                Declaration.isDeclarationError(rejected) && rejected.reason._tag === "InvalidInput",
                String(rejected)
              )
              assert.strictEqual(yield* run(page, origin, query), "denied")
              yield* remaining.remove
              assert.strictEqual(yield* run(page, origin, query), "granted")
            }))
          }),
        timeout
      )

      it.effect(
        "refuses an unknown permission whose name is inherited from Object.prototype",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const error = yield* Effect.flip(page.context.grant(["toString"], { origin }))
              const refusal = (yield* supports("permissions")) ? "InvalidInput" : "Unsupported"
              assert(Declaration.isDeclarationError(error) && error.reason._tag === refusal, String(error))
              if (Declaration.isDeclarationError(error) && error.reason._tag === "InvalidInput") {
                assert.include(error.reason.hint, "toString")
              }
            }))
          }),
        timeout
      )

      it.effect(
        "uses the latest permission declaration across explicit and every-origin settings",
        () =>
          Effect.gen(function*() {
            if (!(yield* supports("permissions.anyOrigin"))) {
              return
            }
            const { origin } = yield* site
            const query = "return navigator.permissions.query({ name: 'notifications' }).then((p) => p.state)"
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.context.grant(["notifications"], { origin })
              const denied = yield* page.context.deny(["notifications"])
              assert.strictEqual(yield* run(page, origin, query), "denied")
              yield* denied.remove
              assert.strictEqual(yield* run(page, origin, query), "granted")
            }))
          }),
        timeout
      )

      it.effect(
        "lets a public page fetch a loopback address once local network access is granted",
        () =>
          Effect.gen(function*() {
            const publicOrigin = "https://public.example"
            yield* Effect.scoped(Effect.gen(function*() {
              if (!(yield* supports("permissions.localNetwork"))) {
                const page = yield* SharedContext.newPage
                const error = yield* Effect.flip(page.context.grant(["local-network-access"], { origin: publicOrigin }))
                const refusal = (yield* supports("permissions")) ? "InvalidInput" : "Unsupported"
                assert(Declaration.isDeclarationError(error) && error.reason._tag === refusal, String(error))
                return
              }
              const server = yield* Effect.acquireRelease(
                Effect.promise(() =>
                  new Promise<http.Server>((resolve, reject) => {
                    const server = http.createServer((_request, response) => {
                      response.writeHead(200, { "content-type": "text/plain", "access-control-allow-origin": "*" })
                      response.end("local")
                    })
                    server.once("error", reject)
                    server.listen(0, "127.0.0.1", () => resolve(server))
                  })
                ),
                (server) =>
                  Effect.promise(() =>
                    new Promise<void>((resolve) => {
                      server.close(() => resolve())
                      server.closeAllConnections()
                    })
                  )
              )
              const loopback = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/local`
              const page = yield* SharedContext.newPage
              yield* page.route(
                `${publicOrigin}/**`,
                () => Route.fulfill(HttpServerResponse.html("<title>public</title>"))
              )
              yield* page.goto(`${publicOrigin}/`)
              yield* page.context.grant(["local-network-access"], { origin: publicOrigin })
              const fetched = yield* page.evaluateInMainWorld(
                (url) => fetch(url).then((response) => response.text(), (error: Error) => `error: ${error.message}`),
                loopback
              )
              assert.strictEqual(fetched, "local")
            }))
          }),
        timeout
      )

      it.effect(
        "lets an every-origin loopback denial override a local network grant for one origin",
        () =>
          Effect.gen(function*() {
            if (!(yield* supports("permissions.localNetwork")) || !(yield* supports("permissions.anyOrigin"))) {
              return
            }
            const { origin } = yield* site
            const query = "return navigator.permissions.query({ name: 'loopback-network' }).then((p) => p.state)"
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.context.grant(["local-network-access"], { origin })
              assert.strictEqual(yield* run(page, origin, query), "granted")
              const denied = yield* page.context.deny(["loopback-network"])
              assert.strictEqual(yield* run(page, origin, query), "denied")
              yield* denied.remove
              assert.strictEqual(yield* run(page, origin, query), "granted")
            }))
          }),
        timeout
      )

      it.effect(
        "preserves the latest every-origin local network grant when permissions are replayed",
        () =>
          Effect.gen(function*() {
            if (!(yield* supports("permissions.localNetwork")) || !(yield* supports("permissions.anyOrigin"))) {
              return
            }
            const { origin } = yield* site
            const query = "return navigator.permissions.query({ name: 'loopback-network' }).then((p) => p.state)"
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.context.grant(["local-network-access"], { origin })
              yield* page.context.deny(["loopback-network"], { origin })
              yield* page.context.grant(["local-network-access"])
              assert.strictEqual(yield* run(page, origin, query), "granted")
              // Removing an empty declaration must leave every permission as it was.
              const empty = yield* page.context.grant([])
              yield* empty.remove
              assert.strictEqual(yield* run(page, origin, query), "granted")
            }))
          }),
        timeout
      )

      // ── Content Security Policy ──

      it.effect(
        "runs inline scripts and eval under a forbidding policy in a context that bypasses it, where the backend can",
        () =>
          Effect.gen(function*() {
            const { crossSite, origin } = yield* site
            if (!(yield* supports("bypassCSP"))) {
              const error = yield* Browser.newContext({ bypassCSP: true }).pipe(
                Deadline.within("1 second"),
                Effect.flip,
                Effect.scoped
              )
              assert(UserContext.isUserContextError(error) && error.reason._tag === "Unsupported", String(error))
              return
            }
            yield* Effect.scoped(Effect.gen(function*() {
              const bypassing = yield* Browser.newContext({ bypassCSP: true })
              const page = yield* bypassing.newPage
              yield* page.goto(`${origin}/csp?html=${encodeURIComponent(cspProbe)}`, { waitUntil: "load" })
              assert.strictEqual(yield* cspOutcome(page), "ran,ran")
              // A cross-site navigation, and a cross-site iframe, each in a renderer of its own on Chromium
              yield* page.goto(`${crossSite}/csp?html=${encodeURIComponent(cspProbe)}`, { waitUntil: "load" })
              assert.strictEqual(yield* cspOutcome(page), "ran,ran")
              yield* page.goto(fixtureUrl(
                origin,
                `<pre id="out">pending</pre><script>addEventListener('message', (e) => { document.getElementById('out').textContent = e.data })</script><iframe src="${crossSite}/csp?html=${
                  encodeURIComponent(cspProbe)
                }"></iframe>`
              ))
              yield* Expect.that(
                page.locator("#out").readText,
                Condition.make("reported", (text: string) => text !== "pending")
              )
              assert.strictEqual(yield* page.locator("#out").readText, "ran,ran")
              // A context in the same browser that doesn't ask keeps the policy
              const other = yield* Browser.newPage()
              yield* other.goto(`${origin}/csp?html=${encodeURIComponent(cspProbe)}`, { waitUntil: "load" })
              assert.strictEqual(yield* cspOutcome(other), "blocked,refused")
            }))
          }),
        timeout
      )

      it.effect(
        "creates a context with permissions and emulated focus, where the backend can",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const created = Effect.exit(Browser.newPage({ permissions: ["notifications"], focus: "emulated" }))
              const exit = yield* created
              if (!(yield* supports("permissions.anyOrigin")) || !(yield* supports("emulation.focus"))) {
                // Every origin is what WebDriver BiDi and stock WebKit can't do, and focus emulation what BiDi can't
                assert(exit._tag === "Failure")
                const error = exit.cause.reasons.find((reason) => reason._tag === "Fail")
                assert(error !== undefined && Page.isPageError(error.error), String(exit.cause))
                assert.strictEqual(error.error.reason._tag, "Unsupported")
                return
              }
              assert(exit._tag === "Success", String(exit))
              assert.deepStrictEqual(
                yield* run(
                  exit.value,
                  origin,
                  "return [await navigator.permissions.query({ name: 'notifications' }).then((p) => p.state), document.hasFocus()]"
                ),
                ["granted", true]
              )
            }))
          }),
        timeout
      )

      it.effect(
        "gives every page of an emulated-focus context focus, popups included, where the backend can",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            if (!(yield* supports("emulation.focus"))) {
              const error = yield* Browser.newContext({ focus: "emulated" }).pipe(
                Deadline.within("1 second"),
                Effect.flip,
                Effect.scoped
              )
              assert(UserContext.isUserContextError(error), String(error))
              assert.deepInclude(error.reason, { _tag: "Unsupported", capability: "emulation.focus" })
              // An omitted focus is the backend's own default, system focus here, which it never refuses
              yield* Effect.scoped(Browser.newContext().pipe(Deadline.within("1 second")))
              return
            }
            yield* Effect.scoped(Effect.gen(function*() {
              const context = yield* Browser.newContext({ focus: "emulated" })
              const field = `<input id="field"><script>
              window.focusEvents = [];
              document.querySelector('#field').addEventListener('focus', () => focusEvents.push('focus'));
            </script>`
              const first = yield* context.newPage
              yield* first.goto(
                fixtureUrl(
                  origin,
                  `${field}<a target="_blank" href="${fixtureUrl(origin, field)}">Open popup</a>`
                ),
                { waitUntil: "load" }
              )
              const second = yield* context.newPage
              yield* second.goto(fixtureUrl(origin, field), { waitUntil: "load" })
              // Found among the context's pages, since not every backend can say which page opened it
              yield* first.getByRole("link", { name: "Open popup" }).click()
              const pages = yield* context.pages.waitFor((pages) => pages.length === 3)
              const popup = pages.find((page) => page !== first && page !== second)!
              yield* popup.pipe(Expect.toHaveURL(/\/fixture\?html=/, { waitUntil: "load" }))
              // Each page is focused whichever came last: its handler runs, and it matches :focus
              for (const page of [first, second, popup]) {
                assert.deepStrictEqual(
                  yield* page.evaluateInMainWorld(() => {
                    const input = document.querySelector<HTMLInputElement>("#field")!
                    input.focus()
                    return [document.hasFocus(), Reflect.get(window, "focusEvents").join(), input.matches(":focus")]
                  }),
                  [true, "focus", true]
                )
              }
            }))
          }),
        timeout
      )

      it.effect(
        "creates a page that starts with focus, so an element's focus() fires focus, with no activate",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const context = yield* Browser.newContext()
              // The page is made while the context has another, and is the newest: a browser may focus only one window
              yield* context.newPage
              const page = yield* context.newPage
              yield* page.goto(fixtureUrl(origin, `<input id="field">`), { waitUntil: "load" })
              assert.deepStrictEqual(
                yield* page.evaluateInMainWorld(() => {
                  const input = document.querySelector<HTMLInputElement>("#field")!
                  const events: Array<string> = []
                  for (const type of ["focus", "focusin"]) {
                    input.addEventListener(type, () => events.push(type))
                  }
                  const hasFocus = document.hasFocus()
                  input.focus()
                  return { hasFocus, events, matches: input.matches(":focus") }
                }),
                { hasFocus: true, events: ["focus", "focusin"], matches: true }
              )
            }))
          }),
        timeout
      )

      // ── The clock ──

      it.effect(
        "runs init scripts and the clock in a page's dedicated workers where the backend can",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const script = page.addInitScript({ source: "self.__marked = 'yes'" }, { workers: true })
              const clock = page.clock.install({ mode: "controlled", at: "2030-01-02T03:04:05Z" }, { workers: true })
              if (name === "Firefox") {
                // WebDriver BiDi's preload scripts run in documents only
                for (const declared of [script, clock]) {
                  const error = yield* Effect.flip(declared)
                  assert(Declaration.isDeclarationError(error), String(error))
                  assert.deepInclude(error.reason, { _tag: "Unsupported", capability: "initScripts.workers" })
                }
                return
              }
              yield* script
              yield* clock
              const start = Date.UTC(2030, 0, 2, 3, 4, 5)
              const first = yield* run(
                page,
                origin,
                `const worker = new Worker(URL.createObjectURL(new Blob(["const signal = AbortSignal.timeout(1000); onmessage = () => postMessage([self.__marked ?? 'none', Date.now(), self.Temporal?.Now.instant().epochMilliseconds ?? null, signal.aborted, signal.reason?.message ?? null])"], { type: "text/javascript" })))
              window.ask = () => new Promise((resolve) => { worker.onmessage = (event) => resolve(event.data); worker.postMessage(0) })
              return await window.ask()`
              )
              // `Temporal.Now` and `AbortSignal.timeout` follow the clock there too
              assert.deepStrictEqual(first, ["yes", start, start, false, null])
              // An operation reaches the worker as it reaches the page's documents
              yield* page.clock.adjust("1 hour")
              const later = yield* page.evaluateInMainWorld(() =>
                (window as unknown as { ask: () => Promise<[string, number, number, boolean, string]> }).ask()
              )
              // With the browser's own message, which the main-world case reads natively
              assert.deepStrictEqual(later, [
                "yes",
                start + 3_600_000,
                start + 3_600_000,
                true,
                name === "Chromium" ? "signal timed out" : "The operation timed out."
              ])
              // A script in workers comes after only scripts that run there too
              const documentsOnly = yield* page.addInitScript({ source: "self.__other = 1" })
              const refused = yield* Effect.flip(
                page.addInitScript({ source: "self.__after = 1" }, { workers: true, after: [documentsOnly] })
              )
              assert(Declaration.isDeclarationError(refused), String(refused))
              assert.strictEqual(refused.reason._tag, "InvalidInput")
            }))
          }),
        timeout
      )

      it.effect("runs call site 10 on a controlled clock", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.clock.install({ mode: "controlled", at: "2026-01-01T09:00:00Z" })
            yield* page.goto(fixtureUrl(
              origin,
              `<p id="now"></p><button onclick="setTimeout(() => document.getElementById('state').textContent = 'Session expired', 5 * 60 * 1000); document.getElementById('state').textContent = 'Started'">Start</button><p id="state"></p><script>document.getElementById('now').textContent = new Date().toISOString()</script>`
            ))
            yield* page.locator("#now").pipe(Expect.toHaveText("2026-01-01T09:00:00.000Z"))
            yield* page.getByRole("button", { name: "Start" }).click()
            yield* page.locator("#state").pipe(Expect.toHaveText("Started"))
            yield* page.clock.adjust("4 minutes")
            yield* page.locator("#state").pipe(Expect.toHaveText("Started"))
            yield* page.clock.adjust("1 minute")
            yield* page.getByText("Session expired").pipe(Expect.toBeVisible)
            // The timeline carries over to the next document
            assert.strictEqual(yield* run(page, origin, "return new Date().toISOString()"), "2026-01-01T09:05:00.000Z")
          }))
        }), timeout)

      it.effect(
        "applies overlapping adjustments and settings of a controlled clock, each one",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.clock.install({ mode: "controlled", at: "2026-01-01T00:00:00Z" })
              yield* page.setContent("<p>clock</p>")
              for (let i = 0; i < 20; i++) {
                yield* Effect.all([
                  page.clock.adjust("16 millis"),
                  page.clock.setTime(Date.UTC(2026, 0, 1, 0, 0, i + 1))
                ], { concurrency: "unbounded", discard: true })
              }
              // A new document starts at the timeline's last setting, which no earlier one overrides
              yield* page.clock.setTime(Date.UTC(2026, 0, 2))
              assert.strictEqual(
                yield* run(page, origin, "return new Date().toISOString()"),
                "2026-01-02T00:00:00.000Z"
              )
            }))
          }),
        timeout
      )

      it.effect(
        "starts a document that a timer opens during a clock operation at the operation's time",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const hour = 3_600_000
            const controlled = { mode: "controlled", at: "2026-01-01T00:00:00Z" } as const
            const offset = { mode: "offset", by: 0 } as const
            const all = [
              { row: "adjust, controlled", mode: controlled, by: 1000, redirects: true },
              { row: "setTime, controlled", mode: controlled, by: 1000, operation: "setTime" },
              { row: "adjust, offset", mode: offset, by: hour, redirects: true },
              { row: "pauseAt, offset", mode: offset, by: hour, operation: "pauseAt" },
              { row: "a context's popup", mode: controlled, by: 1000, popup: true }
            ] as const
            // Stock WebKit blocks a popup opened by one of the clock's timers, whatever the user did just before
            const rows = all.filter((row) => !(name === "WebKit" && "popup" in row))
            // `early` counts the seconds by which a new document's first script read less than the operation's time, and
            // `behind` those by which the document is behind its opener once the operation has returned, or ahead of it
            // where negative
            const seconds = (millis: number) => Math.max(0, Math.round(millis / 1000))
            const results: Array<unknown> = []
            const first = "<script>window.first = Date.now(); window.opener?.postMessage(window.first, '*')</script>"
            for (const row of rows) {
              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* SharedContext.newPage
                const popup = "popup" in row
                const clock = popup ? page.context.clock : page.clock
                const operate = (before: number) =>
                  "operation" in row ? clock[row.operation](before + row.by) : clock.adjust(row.by)
                const registration = yield* clock.install(row.mode)
                yield* page.goto(fixtureUrl(origin, "<button>go</button>"), { waitUntil: "load" })
                const before = yield* page.evaluateInMainWorld(({ popup, src }) => {
                  const self = window as unknown as { opened: Promise<unknown>; popup: Window | null }
                  setTimeout(() => {
                    if (popup) {
                      self.opened = new Promise((resolve) => addEventListener("message", resolve, { once: true }))
                      self.popup = window.open(src)
                      return
                    }
                    const blank = document.createElement("iframe")
                    blank.id = "blank"
                    const loaded = document.createElement("iframe")
                    loaded.id = "loaded"
                    self.opened = new Promise((resolve) => loaded.addEventListener("load", resolve))
                    loaded.src = src
                    document.body.append(blank, loaded)
                  }, 500)
                  return Date.now()
                }, { popup, src: fixtureUrl(origin, first) })
                // Chromium opens a popup only within a while of the user's doing something
                if (popup) {
                  yield* page.getByRole("button").click()
                }
                yield* operate(before)
                const { now, others, read } = yield* page.evaluateInMainWorld(async (popup) => {
                  type Opened = Window & typeof globalThis & { first: number }
                  const self = window as unknown as { opened: Promise<unknown>; popup: Opened | null }
                  await self.opened
                  const frame = (id: string) =>
                    (document.getElementById(id) as HTMLIFrameElement).contentWindow as Opened
                  const opened = popup ? self.popup! : frame("loaded")
                  const read = { read: opened.first, now: Date.now(), others: [opened.Date.now()] }
                  if (popup) {
                    opened.close()
                  } else read.others.push(frame("blank").Date.now())
                  return read
                }, popup)
                results.push({
                  row: row.row,
                  early: seconds(before + row.by - read),
                  behind: others.map((time) => Math.round((now - time) / 1000) || 0)
                })
                yield* registration.remove
              }))
              if (!("redirects" in row)) {
                continue
              }
              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* SharedContext.newPage
                const registration = yield* page.clock.install(row.mode)
                yield* page.goto(fixtureUrl(origin, "<p>clock</p>"), { waitUntil: "load" })
                const before = yield* page.evaluateInMainWorld(
                  (src) => {
                    setTimeout(() => location.assign(src), 500)
                    return Date.now()
                  },
                  fixtureUrl(
                    origin,
                    `<pre id="first"></pre>${first}<script>document.getElementById('first').textContent = window.first</script>`
                  )
                )
                yield* page.clock.adjust(row.by)
                const out = page.locator("#first")
                yield* Expect.that(
                  out.readText,
                  Condition.make("finished", (text: string) => text !== "")
                )
                results.push({
                  row: `${row.row}, redirect`,
                  early: seconds(before + row.by - Number(yield* out.readText))
                })
                yield* registration.remove
              }))
            }
            assert.deepStrictEqual(
              results,
              rows.flatMap((row) => [
                { row: row.row, early: 0, behind: "popup" in row ? [0] : [0, 0] },
                ..."redirects" in row ? [{ row: `${row.row}, redirect`, early: 0 }] : []
              ])
            )
          }),
        timeout
      )

      it.effect("freezes, shifts and resumes time, and says what's wrong", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            const notInstalled = yield* Effect.flip(page.clock.adjust("1 second"))
            assert(PageClock.isPageClockError(notInstalled) && notInstalled.reason._tag === "NotInstalled")
            const fixed = yield* page.clock.install({ mode: "fixed", at: "2030-05-05T05:05:05Z" })
            assert.strictEqual(
              yield* run(
                page,
                origin,
                "await new Promise((resolve) => setTimeout(resolve, 100)); return new Date().toISOString()"
              ),
              "2030-05-05T05:05:05.000Z"
            )
            const conflict = yield* Effect.flip(
              page.context.clock.install({ mode: "fixed", at: "2030-01-01T00:00:00Z" })
            )
            assert(Declaration.isDeclarationError(conflict) && conflict.reason._tag === "Conflict")
            yield* page.clock.resume
            const resumed = yield* run(
              page,
              origin,
              "const before = Date.now(); await new Promise((resolve) => setTimeout(resolve, 200)); return [new Date(before).getUTCFullYear(), Date.now() - before >= 150]"
            )
            assert.deepStrictEqual(resumed, [2030, true])
            yield* fixed.remove
            const offset = yield* page.clock.install({ mode: "offset", by: "365 days" })
            const year = yield* run(page, origin, "return new Date().getUTCFullYear()")
            assert.strictEqual(year, new Date(Date.now() + 365 * 86_400_000).getUTCFullYear())
            yield* offset.remove
          }))
        }), timeout)

      it.effect("keeps one timeline for every page of a context", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const first = yield* SharedContext.newPage
            yield* first.context.clock.install({ mode: "controlled", at: "2026-03-03T03:03:03Z" })
            const second = yield* first.context.newPage
            yield* first.context.clock.adjust("1 hour")
            const read = "return new Date().toISOString()"
            assert.strictEqual(yield* run(first, origin, read), "2026-03-03T04:03:03.000Z")
            assert.strictEqual(yield* run(second, origin, read), "2026-03-03T04:03:03.000Z")
          }))
        }), timeout)

      // Playwright's controlled clock is the reference for the timeline's rules in these cases
    })

    // Cases that keep nothing in their context share one
    layer(SharedContext.layer(backend), { excludeTestServices: true, timeout })((suite) => {
      const it = SharedContext.guard(suite)

      it.effect("reports a fine pointer with hover to a page of a default context", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            // Strider drives the page with a mouse, so a desktop page sees one, headless or not
            assert.deepStrictEqual(
              yield* run(
                page,
                origin,
                "return ['(hover: hover)', '(any-hover: hover)', '(pointer: fine)', '(any-pointer: fine)'].map((query) => [query, matchMedia(query).matches])"
              ),
              [
                ["(hover: hover)", true],
                ["(any-hover: hover)", true],
                ["(pointer: fine)", true],
                ["(any-pointer: fine)", true]
              ]
            )
          }))
        }), timeout)

      it.effect(
        "waits for every document when a timer throws a value without a string conversion",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const first = yield* SharedContext.newPage
            yield* first.context.clock.install({ mode: "controlled", at: 1000 })
            const second = yield* SharedContext.newPage
            const { origin } = yield* site
            yield* second.goto(fixtureUrl(origin, "<p>second</p>"), { waitUntil: "load" })
            yield* first.evaluateInMainWorld(() => {
              setTimeout(() => {
                throw Object.create(null)
              }, 1)
            })
            yield* second.evaluateInMainWorld(() => {
              let count = 0
              setInterval(() => Reflect.set(window, "__count", ++count), 1)
            })
            const error = yield* failure(first.context.clock.adjust(1000), "adjust over a throwing value")
            assert.deepStrictEqual(
              yield* second.evaluateInMainWorld(() => [Date.now(), Reflect.get(window, "__count")]),
              [2000, 1000]
            )
            assert(PageClock.isPageClockError(error) && error.reason._tag === "EvaluationThrown", String(error))
          })),
        timeout
      )

      it.effect(
        "runs a timer scheduled at the end of a long chain of messages",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.clock.install({ mode: "controlled", at: 1000 })
            yield* page.evaluateInMainWorld(() => {
              // Window messages and port messages, handed on one after another
              const channel = new MessageChannel()
              let messages = 0
              const next = () => {
                if (++messages === 200) {
                  setTimeout(() => Reflect.set(window, "__done", true), 100)
                } else if (messages % 2 === 0) {
                  channel.port2.postMessage(null)
                } else window.postMessage("clock-chain", "*")
              }
              channel.port1.onmessage = next
              addEventListener("message", (event) => {
                if (event.data === "clock-chain") {
                  next()
                }
              })
              setTimeout(next, 100)
            })
            yield* page.clock.adjust(1000)
            assert.strictEqual(
              yield* page.evaluateInMainWorld(() => Reflect.get(window, "__done") === true),
              true
            )
          })),
        timeout
      )

      it.effect(
        "times out over a page that posts messages without end, after running its timers, and keeps its clock usable",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            const { origin } = yield* site
            yield* page.clock.install({ mode: "controlled", at: 1000 })
            yield* page.goto(fixtureUrl(origin, `<p id="later">pending</p>`), { waitUntil: "load" })
            yield* page.evaluateInMainWorld(() => {
              const channel = new MessageChannel()
              channel.port1.onmessage = () => {
                if (Reflect.get(window, "__stop") !== true) {
                  channel.port2.postMessage(null)
                }
              }
              setTimeout(() => channel.port2.postMessage(null), 100)
              setTimeout(() => {
                document.getElementById("later")!.textContent = "fired"
              }, 500)
            })
            const error = yield* failure(
              page.clock.adjust(1000).pipe(Deadline.within("1 second")),
              "adjust over endless messages"
            )
            assert(Deadline.isTimeout(error), String(error))
            // Past the deadline, the page stops waiting for its messages and runs the remaining timers
            yield* Expect.that(
              page.locator("#later").readText,
              Condition.make("fired", (text: string) => text === "fired")
            )
            assert.strictEqual(
              yield* page.evaluateInMainWorld(() => {
                Reflect.set(window, "__stop", true)
                return Date.now()
              }),
              2000
            )
            // The clock is usable again: the next adjustment runs once the page stops posting
            yield* page.clock.adjust(1)
            assert.strictEqual(
              yield* page.evaluateInMainWorld(() => Date.now()),
              2001
            )
          })),
        timeout
      )

      it.effect(
        "starts controlled performance time when replacing a fixed clock",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            const fixed = yield* page.clock.install({ mode: "fixed", at: 500 })
            yield* fixed.remove
            yield* page.clock.install({ mode: "controlled", at: 1000 })
            yield* page.clock.adjust(100)
            assert.deepStrictEqual(
              yield* page.evaluateInMainWorld(() => [Date.now(), performance.now(), performance.timeOrigin]),
              [1100, 100, 1000]
            )
          })),
        timeout
      )

      it.effect(
        "keeps resumed animation frame timestamps on the performance timeline",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            const { origin } = yield* site
            yield* page.goto(fixtureUrl(origin, "<p>frame</p>"))
            yield* page.clock.install({ mode: "controlled", at: 1000 })
            yield* page.clock.adjust(1_000_000)
            yield* page.evaluateInMainWorld(() => {
              Reflect.set(
                window,
                "__frame",
                new Promise((resolve) => {
                  requestAnimationFrame((at) => resolve([at, performance.now()]))
                })
              )
            })
            yield* page.clock.resume
            const pending = yield* page.evaluateInMainWorld(() =>
              Reflect.get(window, "__frame") as Promise<[number, number]>
            )
            const next = yield* page.evaluateInMainWorld(() =>
              new Promise<[number, number]>((resolve) => {
                requestAnimationFrame((at) => resolve([at, performance.now()]))
              })
            )
            for (const [at, now] of [pending, next]) {
              assert(
                at !== undefined && now !== undefined && at >= 1_000_000 && at <= now,
                `frame ${at}, performance.now ${now}`
              )
            }
          })),
        timeout
      )

      it.effect("runs the page's tasks between the timers an adjustment fires", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.clock.install({ mode: "controlled", at: "2026-01-01T00:00:00Z" })
            yield* page.goto(fixtureUrl(origin, "<p>clock</p>"), { waitUntil: "load" })
            // A timer hands off through a real task, which sets a timer due within the same adjustment
            yield* page.evaluateInMainWorld(() => {
              const channel = new MessageChannel()
              channel.port1.onmessage = () => setTimeout(() => Reflect.set(window, "__done", true), 100)
              setTimeout(() => channel.port2.postMessage(null), 100)
            })
            yield* page.clock.adjust("1 second")
            assert.strictEqual(
              yield* page.evaluateInMainWorld(() => Reflect.get(window, "__done") === true),
              true
            )
          }))
        }), timeout)

      it.effect("gives a 0 ms timer set inside a timer at least 1 ms", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.clock.install({ mode: "controlled", at: "2026-01-01T00:00:00Z" })
            yield* page.goto(fixtureUrl(origin, "<p>clock</p>"), { waitUntil: "load" })
            yield* page.evaluateInMainWorld(() => {
              const log: Array<string> = []
              Reflect.set(window, "__log", log)
              setTimeout(() => {
                log.push("outer")
                setTimeout(() => log.push("inner"), 0)
              }, 1000)
            })
            const log = page.evaluateInMainWorld(() => [...(Reflect.get(window, "__log") as Array<string>)])
            yield* page.clock.adjust(1000)
            assert.deepStrictEqual(yield* log, ["outer"])
            yield* page.clock.adjust(1)
            assert.deepStrictEqual(yield* log, ["outer", "inner"])
          }))
        }), timeout)

      it.effect(
        "fails an adjustment with a timer's error, after running the rest and reporting it",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.clock.install({ mode: "controlled", at: "2026-01-01T00:00:00Z" })
              // The page's own script: Chromium hides from the page the errors of functions an evaluation made
              yield* page.goto(
                fixtureUrl(
                  origin,
                  `<script>
                window.__reported = []
                addEventListener("error", (event) => window.__reported.push(String(event.error?.message)))
                setTimeout(() => { throw new Error("first") }, 100)
                setTimeout(() => { throw new Error("second") }, 200)
                setTimeout(() => { window.__after = true }, 300)
              </script>`
                ),
                { waitUntil: "load" }
              )
              const error = yield* failure(page.clock.adjust("1 second"), "adjust over a throwing timer")
              assert(PageClock.isPageClockError(error), String(error))
              assert(error.reason._tag === "EvaluationThrown", String(error))
              assert.strictEqual(error.reason.exception.message, "first")
              assert.deepStrictEqual(
                yield* page.evaluateInMainWorld(() => [
                  Reflect.get(window, "__reported"),
                  Reflect.get(window, "__after") === true,
                  new Date().toISOString()
                ]),
                [["first", "second"], true, "2026-01-01T00:00:01.000Z"]
              )
            }))
          }),
        timeout
      )

      it.effect("rejects durations that aren't finite, and negative adjustments", () =>
        Effect.gen(function*() {
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            for (const by of [Number.NaN, Number.POSITIVE_INFINITY]) {
              const error = yield* failure(
                page.clock.install({ mode: "offset", by }),
                `install({ mode: "offset", by: ${by} })`
              )
              assert(Declaration.isDeclarationError(error), `offset ${by}: ${String(error)}`)
              assert.strictEqual(error.reason._tag, "InvalidInput", `offset ${by}`)
            }
            yield* page.clock.install({ mode: "controlled", at: "2026-01-01T00:00:00Z" })
            for (const by of [Number.NaN, Number.POSITIVE_INFINITY, -5]) {
              const error = yield* failure(page.clock.adjust(by), `adjust(${by})`)
              assert(PageClock.isPageClockError(error), `adjust ${by}: ${String(error)}`)
              assert.strictEqual(error.reason._tag, "InvalidInput", `adjust ${by}`)
            }
          }))
        }), timeout)

      it.effect(
        "keeps Date.now() a whole millisecond after a fractional adjustment or offset",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const controlled = yield* page.clock.install({ mode: "controlled", at: 1000 })
              yield* page.goto(fixtureUrl(origin, "<p>clock</p>"))
              yield* page.clock.adjust(0.5)
              // The adjustment rounds up to a whole millisecond
              assert.strictEqual(
                yield* page.evaluateInMainWorld(() => Date.now()),
                1001
              )
              yield* controlled.remove
              const offset = yield* page.clock.install({ mode: "offset", by: 0.5 })
              assert.deepStrictEqual(
                yield* run(
                  page,
                  origin,
                  "return [Number.isInteger(Date.now()), Number.isInteger(new Date().getTime())]"
                ),
                [true, true]
              )
              yield* offset.remove
            }))
          }),
        timeout
      )

      it.effect(
        "counts performance.now() from 0 where the clock reaches a document, from its timeOrigin",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.clock.install({ mode: "controlled", at: 1000 })
              yield* page.goto(fixtureUrl(origin, "<p>clock</p>"))
              const read = page.evaluateInMainWorld(() => [performance.now(), performance.timeOrigin])
              assert.deepStrictEqual(yield* read, [0, 1000])
              yield* page.clock.adjust(1000)
              assert.deepStrictEqual(yield* read, [1000, 1000])
              // Setting the time back moves neither; forward, it passes time, as an adjustment does
              yield* page.clock.setTime(500)
              assert.deepStrictEqual(yield* read, [1000, 1000])
              yield* page.clock.setTime(3000)
              assert.deepStrictEqual(yield* read, [3500, 1000])
              // After resuming, it carries on in real time from there
              yield* page.clock.resume
              const [now, timeOrigin] = yield* read
              assert(now! >= 3500 && now! < 3500 + 60_000, String(now))
              assert.strictEqual(timeOrigin, 1000)
            }))
          }),
        timeout
      )

      // WebKit refuses `page.back()`.
      if (name !== "WebKit") {
        /**
         * A page of `origin` holding a same-site iframe and a cross-site one. `inEach` runs a function in the main world
         * of each of the three; `leaveWhile` runs `change` while the page is in the back/forward cache and restores it,
         * leaving by a link, since a controlled clock stops a timer that would navigate.
         */
        const cached = Effect.fnUntraced(function*(page: Page.Page, origin: string, crossSite: string) {
          const same = fixtureUrl(origin, "<p>same</p>")
          const cross = fixtureUrl(crossSite, "<p>cross</p>")
          yield* page.goto(
            fixtureUrl(
              origin,
              `<a href="${fixtureUrl(origin, "other")}">leave</a>` +
                `<iframe id="same" src="${same}"></iframe><iframe id="cross" src="${cross}"></iframe>`
            ),
            { waitUntil: "load" }
          )
          const inEach = Effect.fnUntraced(function*<A extends Schema.Json>(read: () => A) {
            const inPage = yield* page.evaluateInMainWorld(read)
            const inSame = yield* (yield* page.frame(page.locator("#same")).resolve).evaluateInMainWorld(read)
            const inCross = yield* (yield* page.frame(page.locator("#cross")).resolve).evaluateInMainWorld(read)
            return [inPage, inSame, inCross]
          })
          const leaveWhile = Effect.fnUntraced(function*<E, R>(
            change: Effect.Effect<unknown, E, R>,
            back: "command" | "page" = "command"
          ) {
            const loaded = yield* PageNavigation.next(page, { url: "**", waitUntil: "load" })
            yield* page.getByRole("link", { name: "leave" }).click()
            yield* loaded
            yield* change
            if (back === "page") {
              return yield* backFromPage(page)
            }
            assert.strictEqual(Option.getOrThrow(yield* page.back())._tag, "Restored")
          })
          return { inEach, leaveWhile }
        })
        /** Sets a timeout and an interval, counted, and notes where the clock stands. */
        const setTimers = () => {
          const global = window as any
          global.fired = [0, 0]
          global.from = [Date.now(), performance.now()]
          setTimeout(() => global.fired[0]++, 60_000)
          setInterval(() => global.fired[1]++, 30_000)
          return true
        }
        /** The wall time and `performance.now()` passed since `setTimers`, and how often each timer fired. */
        const passed = () => {
          const global = window as any
          return [Date.now() - global.from[0], Math.round(performance.now() - global.from[1]), ...global.fired]
        }

        it.effect(
          "gives a restored page and its iframes a clock installed while the page was cached",
          () =>
            Effect.scoped(Effect.gen(function*() {
              const { crossSite, origin } = yield* site
              const page = yield* SharedContext.newPage
              const { inEach, leaveWhile } = yield* cached(page, origin, crossSite)
              yield* page.evaluateInMainWorld(() => {
                addEventListener("pageshow", () => Reflect.set(window, "shown", new Date().getUTCFullYear()))
              })
              const real = new Date().getUTCFullYear()
              yield* leaveWhile(page.clock.install({ mode: "controlled", at: "2000-01-01T00:00:00Z" }), "page")
              assert.deepStrictEqual(
                yield* inEach(() => new Date().getUTCFullYear()),
                [2000, 2000, 2000]
              )
              // The page's own `pageshow` runs before the clock arrives
              assert.strictEqual(
                yield* page.evaluateInMainWorld(() => Reflect.get(window, "shown") as number),
                real
              )
            })),
          timeout
        )

        it.effect(
          "moves a restored page and its iframes by what the clock moved while the page was cached",
          () =>
            Effect.scoped(Effect.gen(function*() {
              const { crossSite, origin } = yield* site
              const page = yield* SharedContext.newPage
              // Firefox runs no clock in workers
              const workers = name !== "Firefox"
              yield* page.clock.install({ mode: "controlled", at: "2000-01-01T00:00:00Z" }, { workers })
              const { inEach, leaveWhile } = yield* cached(page, origin, crossSite)
              yield* inEach(setTimers)
              /** What passed in the page's dedicated worker since it started, and whether its timeout fired. */
              const inWorker = page.evaluateInMainWorld(() =>
                (Reflect.get(window, "ask") as () => Promise<[number, boolean]>)()
              )
              if (workers) {
                yield* page.evaluateInMainWorld(() => {
                  const source = "const from = Date.now(); let fired = false; " +
                    "setTimeout(() => { fired = true }, 60000); " +
                    "onmessage = () => postMessage([Date.now() - from, fired])"
                  const worker = new Worker(URL.createObjectURL(new Blob([source], { type: "text/javascript" })))
                  const ask = () =>
                    new Promise((resolve) => {
                      worker.onmessage = (event) => resolve(event.data)
                      worker.postMessage(0)
                    })
                  Reflect.set(window, "ask", ask)
                  return ask()
                })
              }
              yield* page.evaluateInMainWorld(() => {
                setTimeout(() => Reflect.set(window, "found", typeof Reflect.get(window, "added")), 1000)
              })
              yield* leaveWhile(Effect.andThen(
                page.exposeBinding(
                  "added",
                  { arguments: Schema.Tuple([]), result: Schema.Null },
                  () => Effect.succeed(null)
                ),
                page.clock.adjust("2 minutes")
              ))
              // A timer that fires on the restore finds what else was added while the page was cached
              assert.strictEqual(
                yield* page.evaluateInMainWorld(() => Reflect.get(window, "found") as string),
                "function"
              )
              // Each timer that came due fired once, the interval included
              const moved = [120_000, 120_000, 1, 1]
              assert.deepStrictEqual(yield* inEach(passed), [moved, moved, moved])
              if (workers) {
                assert.deepStrictEqual(yield* inWorker, [120_000, true])
              }
            })),
          timeout
        )

        it.effect(
          "takes a restored page's running clock back to where it was paused while cached",
          () =>
            Effect.scoped(Effect.gen(function*() {
              const { crossSite, origin } = yield* site
              const page = yield* SharedContext.newPage
              yield* page.clock.install({ mode: "offset", by: 0 })
              const { inEach, leaveWhile } = yield* cached(page, origin, crossSite)
              yield* inEach(setTimers)
              yield* leaveWhile(Effect.gen(function*() {
                yield* page.clock.pauseAt(Date.now() + 50)
                // Real time the cached documents count and the clock doesn't
                yield* Effect.sleep("1 second")
              }))
              // `performance.now()` moved as far as `Date.now()`, so no timer is ahead of the date
              for (const [wall, performed, ...fired] of yield* inEach(passed)) {
                assert(Math.abs(performed! - wall!) < 500, String([wall, performed]))
                assert.deepStrictEqual(fired, [0, 0])
              }
            })),
          timeout
        )

        it.effect(
          "resumes a restored page's context clock that resumed and moved while the page was cached",
          () =>
            Effect.scoped(Effect.gen(function*() {
              const { crossSite, origin } = yield* site
              const context = yield* Browser.newContext()
              const page = yield* context.newPage
              const start = Date.UTC(2000, 0, 1)
              yield* context.clock.install({ mode: "fixed", at: start })
              const { inEach, leaveWhile } = yield* cached(page, origin, crossSite)
              yield* inEach(setTimers)
              yield* inEach(() => {
                setTimeout(() => Reflect.set(window, "seen", Date.now()), 60_000)
                return true
              })
              yield* leaveWhile(Effect.andThen(context.clock.resume, context.clock.adjust("2 minutes")))
              for (const [wall, performed, ...fired] of yield* inEach(passed)) {
                assert(wall! >= 120_000 && wall! < 180_000, String(wall))
                assert(performed! >= 120_000 && performed! < 180_000, String(performed))
                assert.deepStrictEqual(fired, [1, 1])
              }
              // A timer due on the restore reads the time the clock has now, not the one the page was left at
              for (
                const seen of yield* inEach(() => Reflect.get(window, "seen") as number)
              ) {
                assert(seen >= start + 120_000, String(seen - start))
              }
              const read = page.evaluateInMainWorld(async () => {
                const before = Date.now()
                await new Promise((resolve) => setTimeout(resolve, 20))
                return Date.now() > before
              })
              assert.strictEqual(yield* read, true)
            })),
          timeout
        )
      }

      it.effect(
        "fires a fixed clock's timers on adjust while its wall time stays put",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.clock.install({ mode: "fixed", at: 5000 })
            yield* page.evaluateInMainWorld(() => {
              const fired: Array<number> = []
              Reflect.set(window, "__fired", fired)
              setTimeout(() => fired.push(Date.now()), 60_000)
            })
            yield* page.clock.adjust("1 minute")
            assert.deepStrictEqual(
              yield* page.evaluateInMainWorld(() => [Reflect.get(window, "__fired"), Date.now()]),
              [[5000], 5000]
            )
          })),
        timeout
      )

      it.effect(
        "reports a fixed clock's time from Temporal.Now, in the zone given or the page's own",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.clock.install({ mode: "fixed", at: "2030-05-05T05:05:05.123Z" })
              const read = yield* run(
                page,
                origin,
                `const Now = globalThis.Temporal?.Now
              if (Now === undefined) return "Temporal" in globalThis ? "present" : null
              return [
                Now.instant().epochMilliseconds,
                Now.zonedDateTimeISO("Asia/Tokyo").toString(),
                Now.zonedDateTimeISO().epochMilliseconds,
                Now.zonedDateTimeISO().timeZoneId === Now.timeZoneId(),
                Now.plainDateTimeISO("UTC").toString(),
                Now.plainDateISO("Asia/Tokyo").toString(),
                Now.plainTimeISO("UTC").toString()
              ]`
              )
              // A browser without Temporal keeps it absent
              if (read === null) {
                return
              }
              assert.deepStrictEqual(read, [
                1904187905123,
                "2030-05-05T14:05:05.123+09:00[Asia/Tokyo]",
                1904187905123,
                true,
                "2030-05-05T05:05:05.123",
                "2030-05-05",
                "05:05:05.123"
              ])
            }))
          }),
        timeout
      )

      it.effect(
        "aborts AbortSignal.timeout's signal on the clock's timeline, with the browser's TimeoutError",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(fixtureUrl(origin, "<p>clock</p>"), { waitUntil: "load" })
              // The browser's own message, before the clock replaces it
              const native = yield* page.evaluateInMainWorld(() =>
                new Promise<string>((resolve) => {
                  const signal = AbortSignal.timeout(0)
                  signal.onabort = () => resolve((signal.reason as DOMException).message)
                })
              )
              yield* page.clock.install({ mode: "controlled", at: 1000 })
              yield* page.evaluateInMainWorld(() => {
                Reflect.set(window, "__signal", AbortSignal.timeout(1000))
              })
              const read = page.evaluateInMainWorld(() => {
                const signal = Reflect.get(window, "__signal") as AbortSignal
                const reason = signal.reason as DOMException | undefined
                return [
                  signal.aborted,
                  reason instanceof DOMException ? [reason.name, reason.message, reason.code] : null
                ] as const
              })
              yield* page.clock.adjust(999)
              assert.deepStrictEqual(yield* read, [false, null])
              yield* page.clock.adjust(1)
              assert.deepStrictEqual(yield* read, [true, ["TimeoutError", native, 23]])
            }))
          }),
        timeout
      )

      it.effect(
        "keeps AbortSignal.timeout argument conversion native under the clock",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            const read = page.evaluateInMainWorld(() => {
              const inputs = [
                -0.5,
                1n,
                {
                  valueOf: () => 1n
                },
                NaN,
                Infinity,
                -1,
                0,
                "2",
                Number.MAX_SAFE_INTEGER,
                2 ** 53
              ]
              return inputs.map((value) => {
                try {
                  AbortSignal.timeout(value as number)
                  return "accepted"
                } catch (error) {
                  return (error as Error).name
                }
              })
            })
            const native = yield* read
            yield* page.clock.install({ mode: "controlled", at: 1000 })
            assert.deepStrictEqual(yield* read, native)
          })),
        timeout
      )

      it.effect(
        "keeps AbortSignal.timeout's native message when the page limits error stacks",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            const native = yield* page.evaluateInMainWorld(() =>
              new Promise<string>((resolve) => {
                const signal = AbortSignal.timeout(0)
                signal.onabort = () => resolve((signal.reason as DOMException).message)
                Reflect.set(Error, "stackTraceLimit", 0)
              })
            )
            yield* page.clock.install({ mode: "controlled", at: 1000 })
            yield* page.evaluateInMainWorld(() => {
              Reflect.set(window, "__signal", AbortSignal.timeout(1))
            })
            yield* page.clock.adjust(1)
            assert.strictEqual(
              yield* page.evaluateInMainWorld(() =>
                ((Reflect.get(window, "__signal") as AbortSignal).reason as DOMException).message
              ),
              native
            )
          })),
        timeout
      )

      it.effect(
        "moves AbortSignal.timeout through clock resume, pauseAt and setTime",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.clock.install({ mode: "controlled", at: 1000 })
            yield* page.evaluateInMainWorld(() => {
              Reflect.set(window, "__signals", [AbortSignal.timeout(60_000), AbortSignal.timeout(180_000)])
            })
            const read = page.evaluateInMainWorld(() =>
              (Reflect.get(window, "__signals") as Array<AbortSignal>).map((signal) => signal.aborted)
            )
            yield* page.clock.resume
            yield* page.clock.pauseAt(121_000)
            assert.deepStrictEqual(yield* read, [true, false])
            // A timeout created while paused has an exact deadline on the controlled timeline.
            yield* page.evaluateInMainWorld(() => {
              ;(Reflect.get(window, "__signals") as Array<AbortSignal>).push(AbortSignal.timeout(1000))
            })
            yield* page.clock.setTime(121_999)
            assert.deepStrictEqual(yield* read, [true, false, false])
            yield* page.clock.setTime(122_000)
            assert.deepStrictEqual(yield* read, [true, false, true])
          })),
        timeout
      )

      it.effect(
        "fires a timer at its exact deadline after resume and pauseAt",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.clock.install({ mode: "controlled", at: 1000 })
            yield* page.evaluateInMainWorld(() => {
              Reflect.set(window, "__fired", [])
            })
            // A round misses only when the page's readings of the wall time and of performance.now() round apart,
            // so the cycle repeats. Each round's timer marks its own round, so a timer an earlier round left
            // pending doesn't count against a later one.
            const misses: Array<string> = []
            for (let round = 0; round < 20; round++) {
              const deadline = yield* page.evaluateInMainWorld((round: number) => {
                const fired = Reflect.get(window, "__fired") as Array<boolean>
                fired[round] = false
                setTimeout(() => {
                  fired[round] = true
                }, 180_000)
                return Date.now() + 180_000
              }, round)
              const fired = page.evaluateInMainWorld(
                (round: number) => (Reflect.get(window, "__fired") as Array<boolean>)[round]!,
                round
              )
              yield* page.clock.resume
              yield* page.clock.pauseAt(deadline - 120_000)
              yield* page.clock.setTime(deadline - 1)
              const early = yield* fired
              yield* page.clock.setTime(deadline)
              const due = yield* fired
              if (early) {
                misses.push(`round ${round}: fired at ${deadline - 1}, 1 ms before its deadline`)
              } else if (!due) {
                misses.push(`round ${round}: still pending at its deadline ${deadline}`)
              }
            }
            assert.deepStrictEqual(misses, [])
          })),
        timeout
      )

      it.effect(
        "fires a running clock's timer at the first whole millisecond of its delay after pauseAt",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.clock.install({ mode: "controlled", at: 1000 })
            yield* page.clock.resume
            yield* page.evaluateInMainWorld(() => {
              Reflect.set(window, "__fired", [])
            })
            const expected: Array<number> = []
            for (let i = 0; i < 10; i++) {
              const kept = yield* page.evaluateInMainWorld(() => {
                const fired = Reflect.get(window, "__fired") as Array<number>
                const before = performance.now()
                const start = Date.now()
                const timer = setTimeout(() => fired.push(Date.now() - (start + 180_000)), 180_000)
                const after = performance.now()
                // The timer is due 180000 ms past a reading between these two; keep it only when both readings fall
                // in the same whole millisecond, or both on it, so its rounding is known.
                if (Math.floor(before) === Math.floor(after) && Math.ceil(before) === Math.ceil(after)) {
                  return Math.ceil(before) - Math.floor(before)
                }
                clearTimeout(timer)
                return undefined
              })
              if (kept !== undefined) {
                expected.push(kept)
              }
            }
            yield* page.clock.pauseAt(121_000)
            yield* page.clock.adjust(120_000)
            const fired = yield* page.evaluateInMainWorld(() => Reflect.get(window, "__fired") as Array<number>)
            assert(expected.length > 0)
            assert.deepStrictEqual(fired, expected)
          })),
        timeout
      )

      it.effect(
        "moves a running clock by an adjustment, firing its timers, and keeps it running",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.clock.install({ mode: "offset", by: 0 })
            const read = page.evaluateInMainWorld(() => [Date.now(), performance.now()])
            const [wallBefore, perfBefore] = yield* read
            yield* page.evaluateInMainWorld(() => {
              Reflect.set(window, "__fired", false)
              setTimeout(() => Reflect.set(window, "__fired", true), 60_000)
            })
            yield* page.clock.adjust("1 hour")
            const [wall, perf] = yield* read
            assert(
              wall! - wallBefore! >= 3_600_000 && wall! - wallBefore! < 3_660_000,
              `Date.now() moved ${wall! - wallBefore!}`
            )
            assert(
              perf! - perfBefore! >= 3_600_000 && perf! - perfBefore! < 3_660_000,
              `performance.now() moved ${perf! - perfBefore!}`
            )
            assert.strictEqual(
              yield* page.evaluateInMainWorld(() => Reflect.get(window, "__fired")),
              true
            )
            // Still running: a real timer of the page's fires, and the wall time passes with it
            const passed = yield* page.evaluateInMainWorld(async () => {
              const before = Date.now()
              await new Promise((resolve) => setTimeout(resolve, 100))
              return Date.now() - before
            })
            assert(passed >= 50 && passed < 60_000, `passed ${passed}`)
          })),
        timeout
      )

      it.effect(
        "fires a running clock's due timers once when its time is set forward",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.clock.install({ mode: "offset", by: 0 })
            yield* page.evaluateInMainWorld(() => {
              Reflect.set(window, "__count", 0)
              setInterval(() => Reflect.set(window, "__count", Reflect.get(window, "__count") + 1), 600_000)
            })
            const target = Date.now() + 3_600_000
            yield* page.clock.setTime(target)
            const [count, wall] = yield* page.evaluateInMainWorld(() => [Reflect.get(window, "__count"), Date.now()])
            assert.strictEqual(count, 1)
            assert(wall >= target && wall < target + 60_000, `Date.now() ${wall - target} ms past the time set`)
          })),
        timeout
      )

      it.effect(
        "keeps timer ids, intervals and nested timers through resume and pause",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.clock.install({ mode: "controlled", at: 1000 })
            yield* page.evaluateInMainWorld(() => {
              const fired: Array<string> = []
              Reflect.set(window, "__fired", fired)
              Reflect.set(
                window,
                "__interval",
                setInterval(() => {
                  fired.push("interval")
                  setTimeout(() => fired.push("nested"), 0)
                }, 60_000)
              )
              Reflect.set(
                window,
                "__timeout",
                setTimeout(() => fired.push("canceled"), 120_000)
              )
            })
            yield* page.clock.resume
            yield* page.evaluateInMainWorld(() => clearInterval(Reflect.get(window, "__timeout")))
            yield* page.clock.pauseAt(121_000)
            yield* page.evaluateInMainWorld(() => clearTimeout(Reflect.get(window, "__interval")))
            const read = page.evaluateInMainWorld(() => Reflect.get(window, "__fired"))
            assert.deepStrictEqual(yield* read, ["interval"])
            yield* page.clock.adjust(1)
            assert.deepStrictEqual(yield* read, ["interval", "nested"])
            yield* page.clock.adjust(120_000)
            assert.deepStrictEqual(yield* read, ["interval", "nested"])
          })),
        timeout
      )

      for (const mode of ["fixed", "offset"] as const) {
        it.effect(
          `finishes an adjustment in ${mode} mode with a short interval created by a timer`,
          () =>
            Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const { origin } = yield* site
              yield* page.goto(fixtureUrl(origin, "<p>clock</p>"), { waitUntil: "load" })
              yield* page.evaluateInMainWorld(() => {
                Reflect.set(window, "__realNow", performance.now.bind(performance))
              })
              yield* page.clock.install(mode === "fixed" ? { mode, at: 5000 } : { mode, by: 0 })
              yield* page.evaluateInMainWorld(() => {
                setTimeout(() => {
                  let count = 0
                  const id = setInterval(() => {
                    const realNow = Reflect.get(window, "__realNow") as () => number
                    const end = realNow() + 2
                    while (realNow() < end) {
                      /* synchronous page work */
                    }
                    // Bound the faulty implementation's catch-up work so the page can still close.
                    if (++count === 600) {
                      clearInterval(id)
                    }
                  }, 1)
                }, 60_000)
              })
              yield* page.clock.adjust(60_010).pipe(Deadline.within("1 second"))
            })),
          timeout
        )
      }

      it.effect(
        "keeps wall and performance time aligned after running clock setTime callbacks",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            const { origin } = yield* site
            yield* page.goto(fixtureUrl(origin, "<p>clock</p>"), { waitUntil: "load" })
            yield* page.evaluateInMainWorld(() => {
              Reflect.set(window, "__realNow", performance.now.bind(performance))
              Reflect.set(window, "__realWall", Date.now.bind(Date))
            })
            yield* page.clock.install({ mode: "offset", by: 0 })
            const before = yield* page.evaluateInMainWorld(() => {
              Reflect.set(window, "__count", 0)
              setTimeout(() => {
                const realNow = Reflect.get(window, "__realNow") as () => number
                const end = realNow() + 50
                while (realNow() < end) {
                  /* synchronous page work */
                }
                Reflect.set(window, "__count", 1)
              }, 60_000)
              return Date.now() - performance.now()
            })
            yield* page.clock.setTime(Date.now() + 120_000)
            const after = yield* page.evaluateInMainWorld(() => Date.now() - performance.now())
            assert.strictEqual(
              yield* page.evaluateInMainWorld(() => Reflect.get(window, "__count")),
              1
            )
            assert(Math.abs(after - before) < 5, `wall/performance alignment changed by ${after - before} ms`)
            const offsets = page.evaluateInMainWorld(async () => {
              const child = document.createElement("iframe")
              const loaded = new Promise<void>((resolve) => {
                child.onload = () => resolve()
              })
              child.src = location.href
              document.body.appendChild(child)
              await loaded
              const realWall = Reflect.get(window, "__realWall") as () => number
              const childDate = (child.contentWindow as unknown as { Date: DateConstructor }).Date
              const result = [Date.now() - realWall(), childDate.now() - realWall()]
              child.remove()
              return result
            })
            const forward = yield* offsets
            assert(Math.abs(forward[0]! - forward[1]!) < 5, `forward offsets: ${forward}`)
            const [wallBeforeBack, perfBeforeBack] = yield* page.evaluateInMainWorld(() => {
              Reflect.set(window, "__pending", false)
              setTimeout(() => Reflect.set(window, "__pending", true), 60_000)
              return [Date.now(), performance.now()]
            })
            yield* page.clock.setTime(wallBeforeBack! - 60_000)
            const [wallAfterBack, perfAfterBack, pending] = yield* page.evaluateInMainWorld(() =>
              [Date.now(), performance.now(), Reflect.get(window, "__pending")] as const
            )
            assert(wallAfterBack < wallBeforeBack! - 50_000, `wall time did not move back: ${wallAfterBack}`)
            assert(
              perfAfterBack >= perfBeforeBack! && perfAfterBack - perfBeforeBack! < 10_000,
              `performance time moved on a backward jump: ${perfAfterBack - perfBeforeBack!}`
            )
            assert.strictEqual(pending, false)
            const backward = yield* offsets
            assert(Math.abs(backward[0]! - backward[1]!) < 5, `backward offsets: ${backward}`)
          })),
        timeout
      )

      it.effect(
        "keeps the performance prototype's receiver and constructor checks under the clock",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            const read = page.evaluateInMainWorld(() => {
              const getter = Object.getOwnPropertyDescriptor(Performance.prototype, "timeOrigin")!.get!
              return [Performance.prototype.now, getter].map((member) =>
                [() => Reflect.apply(member, {}, []), () => Reflect.construct(member, [])].map((call) => {
                  try {
                    call()
                    return "accepted"
                  } catch (error) {
                    return (error as Error).name
                  }
                })
              )
            })
            const native = yield* read
            yield* page.clock.install({ mode: "controlled", at: 1000 })
            assert.deepStrictEqual(yield* read, native)
          })),
        timeout
      )

      it.effect(
        "installs the controlled clock over a page's own performance readings",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.evaluateInMainWorld(() => {
              performance.now = () => 42
              Object.defineProperty(performance, "timeOrigin", { configurable: true, value: 17 })
            })
            yield* page.clock.install({ mode: "controlled", at: 1000 })
            yield* page.clock.adjust(10)
            assert.deepStrictEqual(
              yield* page.evaluateInMainWorld(() => [performance.now(), performance.timeOrigin]),
              [10, 1000]
            )
          })),
        timeout
      )

      it.effect(
        "keeps the running clock when the page replaces window.performance",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.clock.install({ mode: "offset", by: 0 })
            const elapsed = yield* page.evaluateInMainWorld(() => {
              const descriptor = Object.getOwnPropertyDescriptor(window, "performance")!
              const start = Date.now()
              Object.defineProperty(window, "performance", {
                configurable: true,
                value: {
                  now: () => 0
                }
              })
              try {
                return Date.now() - start
              } finally {
                Object.defineProperty(window, "performance", descriptor)
              }
            })
            assert(elapsed >= 0)
          })),
        timeout
      )

      it.effect(
        "installs the clock in a page that has removed the Performance constructor",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.evaluateInMainWorld(() => {
              Reflect.deleteProperty(window, "Performance")
            })
            yield* page.clock.install({ mode: "controlled", at: 1000 })
            assert.deepStrictEqual(
              yield* page.evaluateInMainWorld(() => [Date.now(), performance.now(), performance.timeOrigin]),
              [1000, 0, 1000]
            )
          })),
        timeout
      )

      it.effect(
        "keeps a running clock in a frame whose blank first document is replaced",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            const { origin } = yield* site
            yield* page.goto(fixtureUrl(origin, "<p>clock</p>"), { waitUntil: "load" })
            yield* page.evaluateInMainWorld(() => {
              Reflect.set(window, "__realWall", Date.now.bind(Date))
              Reflect.set(window, "__realFrame", requestAnimationFrame)
              Reflect.set(window, "__realPerformanceNow", Performance.prototype.now)
            })
            yield* page.clock.install({ mode: "offset", by: 0 })
            // A frame's first, blank document, whose address Firefox reads as "", lives 20 ms after the clock starts in
            // it, before the frame's own document, which keeps its window, replaces it
            yield* page.addInitScript({
              source:
                "if (window !== top && !location.href.startsWith('http')) { const end = performance.now() + 20; while (performance.now() < end) {} }"
            })
            const [parentWall, frameWall, framePerf] = yield* page.evaluateInMainWorld(async () => {
              const realWall = Reflect.get(window, "__realWall") as () => number
              const child = document.createElement("iframe")
              const loaded = new Promise<void>((resolve) => {
                child.onload = () => resolve()
              })
              child.src = location.href
              document.body.appendChild(child)
              // Chromium and WebKit start the clock in the blank document only once something reads it
              const blank = child.contentWindow as unknown as { Date: DateConstructor }
              blank.Date.now()
              await loaded
              Reflect.set(window, "__child", child)
              const frame = child.contentWindow as unknown as { Date: DateConstructor; performance: Performance }
              return [Date.now() - realWall(), frame.Date.now() - realWall(), frame.performance.now()]
            })
            assert(Math.abs(parentWall! - frameWall!) < 5, `parent and frame offsets: ${parentWall}, ${frameWall}`)
            const [stamp, earliest] = yield* page.evaluateInMainWorld(async () => {
              const child = Reflect.get(window, "__child") as HTMLIFrameElement
              const frame = child.contentWindow!
              const realFrame = Reflect.get(window, "__realFrame") as typeof requestAnimationFrame
              const realNow = Reflect.get(window, "__realPerformanceNow") as () => number
              // Sampling the native clock second gives a lower bound for the difference between timelines.
              const shift = frame.performance.now() - realNow.call(frame.performance)
              // The two callbacks share a render. The clock can clamp the timestamp to now at delivery.
              const native = new Promise<number>((resolve) => {
                realFrame.call(frame, (at) => resolve(Math.min(at + shift, frame.performance.now())))
              })
              const controlled = new Promise<number>((resolve) => {
                frame.requestAnimationFrame(resolve)
              })
              return Promise.all([controlled, native])
            })
            assert(
              stamp !== undefined && earliest !== undefined && stamp + 0.000001 >= earliest,
              `frame timestamp ${stamp} precedes its time on the performance timeline ${earliest}`
            )
            yield* page.clock.adjust(1000)
            const moved = yield* page.evaluateInMainWorld(() => {
              const child = Reflect.get(window, "__child") as HTMLIFrameElement
              return (child.contentWindow as unknown as { performance: Performance }).performance.now()
            })
            assert(
              moved - framePerf! >= 1000 && moved - framePerf! < 1500,
              `the frame's performance.now() moved by ${moved - framePerf!} ms over a 1000 ms adjust`
            )
          })),
        timeout
      )

      it.effect(
        "pauses a running clock at a time, keeping a timer set before the pause controlled",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.clock.install({ mode: "offset", by: 0 })
            yield* page.evaluateInMainWorld(() => {
              Reflect.set(window, "__fired", false)
              setTimeout(() => Reflect.set(window, "__fired", true), 90_000)
            })
            const at = Date.now() + 60_000
            yield* page.clock.pauseAt(at)
            const read = page.evaluateInMainWorld(() => [Date.now(), Reflect.get(window, "__fired")])
            assert.deepStrictEqual(yield* read, [at, false])
            yield* Effect.sleep("200 millis")
            assert.deepStrictEqual(yield* read, [at, false])
            yield* page.clock.adjust("1 minute")
            assert.deepStrictEqual(yield* read, [at + 60_000, true])
          })),
        timeout
      )

      it.effect("runs a paused clock again on resume", () =>
        Effect.scoped(Effect.gen(function*() {
          const page = yield* SharedContext.newPage
          yield* page.clock.install({ mode: "offset", by: 0 })
          const at = Date.now() + 60_000
          yield* page.clock.pauseAt(at)
          yield* page.clock.resume
          const [before, passed] = yield* page.evaluateInMainWorld(async () => {
            const before = Date.now()
            await new Promise((resolve) => setTimeout(resolve, 100))
            return [before, Date.now() - before]
          })
          assert(before! >= at && before! < at + 60_000, `resumed at ${before! - at} ms past the pause`)
          assert(passed! >= 50 && passed! < 60_000, `passed ${passed}`)
        })), timeout)

      it.effect(
        "pauses a fixed clock at a later time, and refuses a time before the clock's",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.clock.install({ mode: "fixed", at: 5000 })
            const error = yield* failure(page.clock.pauseAt(1000), "pauseAt(1000) on a clock at 5000")
            assert(PageClock.isPageClockError(error), String(error))
            assert.strictEqual(error.reason._tag, "InvalidInput")
            yield* page.clock.pauseAt(10_000)
            yield* page.clock.adjust(500)
            assert.strictEqual(
              yield* page.evaluateInMainWorld(() => Date.now()),
              10_500
            )
          })),
        timeout
      )
    })
  })
