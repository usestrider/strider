/**
 * Stock WebKit, through the public layer: WebKitGTK's MiniBrowser (`browsers.ts`), on an X
 * server of its own (`stockWebKit.ts`), attached through its remote inspector by `WebKit.layerAttach`. Its
 * inspector is for looking, not driving: what it can't do is refused, saying so, and the rest is checked here.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { assert, describe, layer } from "@effect/vitest"
import { Browser, ConsoleMessage, Dialog, Expect, type Page, Route, Target } from "@usestrider/browser"
import { WebKit } from "@usestrider/browser/webkit"
import * as Cause from "effect/Cause"
import * as Context from "effect/Context"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Stream from "effect/Stream"
import * as net from "node:net"
import { site } from "./adapter/harness.ts"
import { startMiniBrowser } from "./stockWebKit.ts"

const timeout = 60_000

/** A page whose Content-Security-Policy forbids eval and its inline script. */
const cspPage = "<title>Policy</title><h1>Policy</h1><script>document.title = 'Ran'</script>"

const fixtureUrl = (origin: string, html: string) => `${origin}/fixture?html=${encodeURIComponent(html)}`

/** A tab with a heading and a button that reports whether its analytics call went through. */
const tabUrl = (origin: string, heading: string) =>
  fixtureUrl(
    origin,
    `<title>${heading}</title><h1>${heading}</h1><button onclick="fetch('/analytics/hit').then(() => { document.getElementById('out').textContent = 'sent' }, () => { document.getElementById('out').textContent = 'blocked' })">Refresh</button><p id="out">waiting</p>`
  )

/**
 * A function whose declaration is over 128 KiB once JSON-encoded twice, as the attached inspector sends it: a string
 * of quotes, backslashes, newlines and non-ASCII text, whose length it returns.
 */
const large = (() => {
  const text = "\"\\\né漢😀".repeat(20_000)
  return { fn: new Function(`return ${JSON.stringify(text)}.length`) as () => number, length: text.length }
})()

/** A page under a policy that allows nothing, which a JPEG capture re-encodes in all the same. */
const strictPage = "<title>Strict</title><h1 style='color: teal'>Strict</h1>" +
  "<p style='background: linear-gradient(90deg, red, blue); height: 200px'>Gradient</p>"

/**
 * A tall page of noise, whose PNG is large: each pixel of its canvas random, so neither PNG nor JPEG compresses it
 * much.
 */
const noisePage =
  "<title>Noise</title><body style='margin: 0'><canvas id='noise' width='1000' height='3000'></canvas>" +
  "<script>const c = document.getElementById('noise').getContext('2d'); const d = c.createImageData(1000, 3000); " +
  "for (let i = 0; i < d.data.length; i++) d.data[i] = i % 4 === 3 ? 255 : Math.random() * 256; " +
  "c.putImageData(d, 0, 0)</script></body>"

/** A JPEG's size, from its first start-of-frame marker. */
const jpegSize = (jpeg: Uint8Array) => {
  const view = new DataView(jpeg.buffer, jpeg.byteOffset, jpeg.byteLength)
  for (let at = 2; at + 9 < jpeg.length; at += 2 + view.getUint16(at + 2)) {
    const marker = jpeg[at + 1]!
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { width: view.getUint16(at + 7), height: view.getUint16(at + 5) }
    }
  }
  return { width: 0, height: 0 }
}

/** A PNG's size, from its header. */
const pngSize = (png: Uint8Array) => {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength)
  return { width: view.getUint32(16), height: view.getUint32(20) }
}

/** The reason a failed effect gave, and the operation's dispatch. */
const reasonOf = <A, E>(exit: Exit.Exit<A, E>) => {
  assert.isTrue(Exit.isFailure(exit), "expected a failure")
  return (Exit.isFailure(exit) ? Option.getOrUndefined(Exit.findErrorOption(exit)) : undefined) as
    | {
      readonly _tag: string
      readonly reason?: {
        readonly _tag: string
        readonly capability?: string
        readonly netError?: string
        readonly hint?: string
        readonly exception?: { readonly message: string }
      }
      readonly diagnostics?: { readonly dispatch: { readonly _tag: string } }
    }
    | undefined
}

/** A port nothing listens on, for a navigation the connection refuses. */
const closedPort = Effect.callback<number>((resume) => {
  const server = net.createServer()
  server.listen(0, "127.0.0.1", () => {
    const port = (server.address() as net.AddressInfo).port
    server.close(() => resume(Effect.succeed(port)))
  })
})

/** The layer attached to an inspector server. */
const attach = (endpoint: string) =>
  WebKit.layerAttach(endpoint).pipe(Layer.provide(NodeSocket.layerWebSocketConstructor))

/** A page's handle by its title, once the browser shows it. */
const byTitle = Effect.fnUntraced(function*(browser: Browser.Browser, title: string) {
  for (let attempt = 0; attempt < 100; attempt++) {
    for (const page of yield* browser.pages) {
      const url = yield* page.url
      if (url.includes(encodeURIComponent(`<title>${title}</title>`))) return page
    }
    yield* Effect.sleep("100 millis")
  }
  return yield* Effect.die(new Error(`No page shows ${title}`))
})

describe("Stock WebKit, attached through its remote inspector", () => {
  layer(NodeServices.layer, { excludeTestServices: true, timeout })((it) => {
    class TwoTabFixture extends Context.Service<TwoTabFixture, {
      readonly origin: string
      readonly endpoint: string
    }>()("StockWebKit/TwoTabFixture") {}

    const twoTabFixture = Layer.effect(
      TwoTabFixture,
      Effect.gen(function*() {
        const { origin } = yield* site
        const { endpoint } = yield* startMiniBrowser(tabUrl(origin, "First"), tabUrl(origin, "Second"))
        return { origin, endpoint }
      }).pipe(Effect.timeout("50 seconds"))
    )

    // Only the two attachment cycles and assertions share the five-second body budget.
    it.layer(twoTabFixture, { timeout })("two tabs", (it) => {
      it.effect("inspects one tab, controls another, and leaves both open (call site 7)", () =>
        Effect.gen(function*() {
          const { origin, endpoint } = yield* TwoTabFixture
          yield* Effect.gen(function*() {
            const browser = yield* Browser.Browser
            assert.strictEqual(browser.info.product, "WebKit (stock)")
            // Two pages, each in a web process of its own, whose frames and requests are numbered alike (Q195)
            const first = yield* byTitle(browser, "First")
            const second = yield* byTitle(browser, "Second")
            yield* Effect.scoped(Effect.gen(function*() {
              const reader = yield* first.inspect
              assert.deepStrictEqual(yield* reader.viewportSize, Option.none())
              assert.strictEqual(yield* reader.getByRole("heading").readText, "First")
              const snapshot = yield* reader.locator("body").snapshot()
              assert.include(snapshot.text, `heading "First"`)
              const png = yield* reader.screenshot()
              assert.deepStrictEqual([...png.subarray(1, 4)], [0x50, 0x4e, 0x47])
              const tab = yield* second.control
              const blocked = yield* tab.route(`${origin}/analytics/**`, () => Route.abort())
              // No input: the button is clicked by the page's own script
              yield* tab.evaluateInMainWorld(() => document.querySelector("button")!.click())
              yield* tab.locator("#out").pipe(Expect.toHaveText("blocked"))
              assert.strictEqual(yield* blocked.hits, 1)
            }))
          }).pipe(Effect.provide(attach(endpoint)))
          // Both tabs are there for the next client, and the route went with its grant
          yield* Effect.gen(function*() {
            const browser = yield* Browser.Browser
            yield* byTitle(browser, "First")
            const second = yield* byTitle(browser, "Second")
            yield* Effect.scoped(Effect.gen(function*() {
              const tab = yield* second.control
              yield* tab.evaluateInMainWorld(() => document.querySelector("button")!.click())
              yield* tab.locator("#out").pipe(Expect.toHaveText("sent"))
            }))
          }).pipe(Effect.provide(attach(endpoint)))
        }), 5_000)
    })

    class NavigationFixture extends Context.Service<NavigationFixture, {
      readonly origin: string
      readonly crossSite: string
      readonly tab: Page.Page
    }>()("StockWebKit/NavigationFixture") {}

    const navigationFixture = Layer.effect(
      NavigationFixture,
      Effect.gen(function*() {
        const { origin, crossSite } = yield* site
        const { endpoint } = yield* startMiniBrowser(tabUrl(origin, "Start"))
        const context = yield* Layer.build(attach(endpoint))
        const browser = Context.get(context, Browser.Browser)
        const tab = yield* (yield* byTitle(browser, "Start")).control
        return { origin, crossSite, tab }
      }).pipe(Effect.timeout("50 seconds"))
    )

    // Acquisition and release have hook budgets; only the navigation sequence has the five-second body budget.
    it.layer(navigationFixture, { timeout })("script navigation", (it) => {
      it.effect("navigates by script, and reports how each navigation ended", () =>
        Effect.gen(function*() {
          const { origin, crossSite, tab } = yield* NavigationFixture
          // Another site's page is another web process: a provisional target the page swaps to
          const committed = yield* tab.goto(`${crossSite}/child`, { waitUntil: "load" })
          assert.strictEqual(committed._tag, "Committed")
          assert.include(yield* tab.locator("p").readText, "child of localhost")
          const missing = yield* tab.goto(`${origin}/missing`)
          assert(missing._tag === "Committed" && Option.isSome(missing.response))
          assert.strictEqual(missing.response.value.status, 404)
          const landed = yield* tab.goto(`${origin}/redirect`)
          assert.strictEqual(landed.url, `${origin}/landed`)
          // The ends stock WebKit reports only through the document's request (Q198)
          const refused = reasonOf(yield* Effect.exit(tab.goto(`http://127.0.0.1:${yield* closedPort}/`)))
          assert.strictEqual(refused?.reason?._tag, "NavigationFailed")
          assert.include(refused?.reason?.netError, "Connection refused")
          // The browser shows its error page, the failed navigation's document (Q199), before it's asked to go on
          yield* tab.status.waitFor((status) => status._tag === "Open" && status.url === "about:blank")
          // A port it blocks is refused before any request: the error page is all there is
          const blocked = reasonOf(yield* Effect.exit(tab.goto("http://127.0.0.1:1/")))
          assert.strictEqual(blocked?.reason?._tag, "NavigationFailed")
          assert.include(blocked?.reason?.netError, "error page")
          yield* tab.goto(`${origin}/landed`)
          const noContent = reasonOf(yield* Effect.exit(tab.goto(`${origin}/204`)))
          assert.strictEqual(noContent?.reason?._tag, "NoContent")
          const download = reasonOf(yield* Effect.exit(tab.goto(`${origin}/download`)))
          assert.strictEqual(download?.reason?._tag, "BecameDownload")
          assert.strictEqual(yield* tab.url, `${origin}/landed`)
          // A fragment of the same document would be a navigation it never reports
          const fragment = reasonOf(yield* Effect.exit(tab.goto(`${origin}/landed#later`)))
          assert.strictEqual(fragment?.reason?._tag, "Unsupported")
          assert.strictEqual(fragment?.reason?.capability, "navigation.sameDocument")
          const reloaded = yield* tab.reload()
          assert.strictEqual(reloaded.url, `${origin}/landed`)
        }), 5_000)
    })

    it.effect("reads the console, the network and storage, and runs init scripts in the page's world", () =>
      Effect.gen(function*() {
        const { origin, crossSite } = yield* site
        const { endpoint } = yield* startMiniBrowser(tabUrl(origin, "Reads"))
        yield* Effect.gen(function*() {
          const browser = yield* Browser.Browser
          yield* Effect.scoped(Effect.gen(function*() {
            const tab = yield* (yield* byTitle(browser, "Reads")).control
            const messages = yield* ConsoleMessage.stream(tab)
            const collected = yield* messages.pipe(Stream.take(2), Stream.runCollect, Effect.forkScoped)
            yield* tab.goto(`${origin}/console`)
            const [hello, bad] = yield* Fiber.join(collected)
            assert.deepInclude(hello, { level: "log", text: "hello 42" })
            assert.deepInclude(bad, { level: "error", text: "bad" })
            // A route answers in the inspector's place
            yield* tab.route(
              `${origin}/made-up`,
              () =>
                Route.fulfill(
                  HttpServerResponse.text("<title>made</title><h1>Made</h1>", { status: 201, contentType: "text/html" })
                )
            )
            const made = yield* tab.goto(`${origin}/made-up`, { waitUntil: "load" })
            assert(made._tag === "Committed" && Option.isSome(made.response))
            assert.strictEqual(made.response.value.status, 201)
            assert.strictEqual(made.response.value.servedBy, "route")
            assert.strictEqual(yield* tab.getByRole("heading").readText, "Made")
            // The only world there is: the page's own
            yield* tab.addInitScript(() => {
              ;(window as { fromInit?: number }).fromInit = 1
            })
            yield* tab.goto(`${origin}/init`, { waitUntil: "load" })
            assert.strictEqual(
              yield* tab.evaluateInMainWorld(() => (window as { seenByAuthor?: string }).seenByAuthor),
              "number"
            )
            const context = yield* browser.defaultContext.control
            const expires = DateTime.makeUnsafe((Math.floor(Date.now() / 1000) + 86_400) * 1000)
            yield* context.cookies.set({ name: "who", value: "me", scope: { url: origin } })
            yield* context.cookies.set({ name: "lasting", value: "day", scope: { url: origin }, expires })
            const cookies = yield* context.cookies.list
            assert.deepStrictEqual(cookies.find((cookie) => cookie.name === "who")?.expires, Option.none())
            assert.deepStrictEqual(cookies.find((cookie) => cookie.name === "lasting")?.expires, Option.some(expires))
            yield* context.cookies.remove({ name: "lasting" })
            const unsupported = { _tag: "Unsupported", capability: "cookies.nameless" }
            const set = yield* Effect.exit(context.cookies.set({ name: "", value: "refused", scope: { url: origin } }))
            assert.include(reasonOf(set)?.reason, unsupported)
            assert.strictEqual(yield* tab.evaluateInMainWorld(() => document.cookie), "who=me")
            yield* tab.evaluateInMainWorld(() => {
              document.cookie = "unnamed; path=/"
            })
            const listedNames = Effect.map(
              context.cookies.list,
              (cookies) => cookies.map((cookie) => cookie.name).sort()
            )
            assert.deepStrictEqual(yield* listedNames, ["", "who"])
            for (const name of ["", /^(?:who)?$/]) {
              const remove = yield* Effect.exit(context.cookies.remove({ name }))
              assert.include(reasonOf(remove)?.reason, unsupported)
              assert.deepStrictEqual(yield* listedNames, ["", "who"])
            }
            assert.deepStrictEqual(
              (yield* tab.evaluateInMainWorld(() => document.cookie)).split("; ").sort(),
              ["unnamed", "who=me"].sort()
            )
            yield* tab.evaluateInMainWorld(() => localStorage.setItem("kept", "yes"))
            assert.deepStrictEqual(yield* tab.localStorage.entries, [["kept", "yes"]])
            const full = yield* tab.screenshot({ area: "fullPage" })
            assert.deepStrictEqual([...full.subarray(1, 4)], [0x50, 0x4e, 0x47])

            // Write a cookie for localhost while the only open page is on 127.0.0.1.
            const title = yield* tab.evaluateInMainWorld(() => document.title)
            yield* context.cookies.set({
              name: "remote",
              value: "kept",
              scope: { url: crossSite },
              expires,
              sameSite: "lax"
            })
            assert.strictEqual(yield* tab.evaluateInMainWorld(() => document.title), title)
            yield* context.cookies.clear
            assert.deepStrictEqual(yield* context.cookies.list, [])
            assert.strictEqual(yield* tab.evaluateInMainWorld(() => document.cookie), "")

            // Clearing the listed cookies leaves the unvisited origin's cookie intact.
            yield* tab.goto(crossSite, { waitUntil: "load" })
            const [remote] = yield* context.cookies.list
            assert.isDefined(remote)
            assert.strictEqual(remote.name, "remote")
            assert.strictEqual(remote.domain, "localhost")
            assert.strictEqual(remote.path, "/")
            assert.deepStrictEqual(remote.expires, Option.some(expires))
            assert.deepStrictEqual(remote.sameSite, Option.some("lax"))
            assert.strictEqual(yield* tab.evaluateInMainWorld(() => document.cookie), "remote=kept")
            yield* context.cookies.remove({ name: "remote" })
            assert.deepStrictEqual(yield* context.cookies.list, [])
          }))
        }).pipe(Effect.provide(attach(endpoint)))
      }))

    it.effect("refuses what its inspector can't do, saying so", () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const { endpoint } = yield* startMiniBrowser(tabUrl(origin, "Refusals"))
        yield* Effect.gen(function*() {
          const browser = yield* Browser.Browser
          const capabilities = yield* browser.capabilities
          const status = (name: string) => capabilities.entries.find((entry) => entry.name === name)?.status
          assert.strictEqual(status("userContexts"), "unsupported")
          assert.strictEqual(status("isolatedWorlds"), "unsupported")
          assert.strictEqual(status("input.native"), "unsupported")
          assert.strictEqual(status("prompts"), "unsupported")
          const opened = reasonOf(yield* Effect.exit(Effect.scoped(Browser.newPage())))
          assert.strictEqual(opened?.reason?._tag, "Unsupported")
          yield* Effect.scoped(Effect.gen(function*() {
            const tab = yield* (yield* byTitle(browser, "Refusals")).control
            assert.deepStrictEqual(yield* tab.viewportSize, Option.none())
            const viewport = reasonOf(yield* Effect.exit(tab.emulate({ viewport: { width: 640, height: 480 } })))
            assert.strictEqual(viewport?.reason?.capability, "emulation.viewport")
            assert.deepStrictEqual(yield* tab.viewportSize, Option.none())
            const headers = reasonOf(yield* Effect.exit(tab.emulate({ extraHTTPHeaders: { "x-test": "value" } })))
            assert.strictEqual(headers?.reason?._tag, "Unsupported")
            assert.strictEqual(headers?.reason?.capability, "emulation.extraHTTPHeaders")
            assert.deepStrictEqual(yield* tab.viewportSize, Option.none())
            // Refused before anything was sent
            const clicked = reasonOf(yield* Effect.exit(tab.getByRole("button", { name: "Refresh" }).click()))
            assert.strictEqual(clicked?.reason?.capability, "input.native")
            assert.strictEqual(clicked?.diagnostics?.dispatch._tag, "NotSent")
            // A caller's function never moves to the page's world
            const evaluated = reasonOf(yield* Effect.exit(tab.evaluate(() => document.title)))
            assert.strictEqual(evaluated?.reason?.capability, "isolatedWorlds")
            assert.strictEqual(yield* tab.evaluateInMainWorld(() => document.title), "Refusals")
            // Bringing a page forward is refused as an error, not a defect
            const activated = reasonOf(yield* Effect.exit(tab.activate))
            assert.strictEqual(activated?._tag, "PageError")
            assert.strictEqual(activated?.reason?.capability, "emulation.focus")
            // Its inspector reports no dialogs, so nothing waits for one
            const dialogs = reasonOf(yield* Effect.exit(Dialog.next(tab)))
            assert.strictEqual(dialogs?._tag, "SubscriptionError")
            assert.strictEqual(dialogs?.reason?.capability, "prompts")
            const handler = reasonOf(yield* Effect.exit(Dialog.handle(tab, Dialog.acceptAll)))
            assert.strictEqual(handler?._tag, "DeclarationError")
            assert.strictEqual(handler?.reason?.capability, "prompts")
          }))
        }).pipe(Effect.provide(attach(endpoint)))
      }))

    it.effect("counts a heading on a page that removed WeakMap before attachment", () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const { endpoint } = yield* startMiniBrowser(fixtureUrl(
          origin,
          "<title>Heading</title><script>delete window.WeakMap</script><h1>Heading</h1>"
        ))
        yield* Effect.gen(function*() {
          const browser = yield* Browser.Browser
          const reader = yield* (yield* byTitle(browser, "Heading")).inspect
          assert.strictEqual(yield* reader.locator("h1").count, 1)
        }).pipe(Effect.scoped, Effect.provide(attach(endpoint)))
      }))

    it.effect("names the constructor a query needs on a page that removed the collections before attachment", () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const { endpoint } = yield* startMiniBrowser(fixtureUrl(
          origin,
          `<title>Heading</title><script>for (const name of ["Map", "Promise", "Set", "WeakMap"]) ` +
            `delete window[name]</script><h1>Heading</h1>`
        ))
        yield* Effect.gen(function*() {
          const browser = yield* Browser.Browser
          const reader = yield* (yield* byTitle(browser, "Heading")).inspect
          const exit = yield* Effect.exit(reader.locator("h1").count)
          assert(Exit.isFailure(exit))
          assert.include(Cause.pretty(exit.cause), "The engine threw: TypeError: The page has no Set")
          const title = yield* Effect.exit(reader.pipe(Expect.toHaveTitle("Heading")))
          if (Exit.isFailure(title)) assert.include(Cause.pretty(title.cause), "The page has no Promise")
        }).pipe(Effect.scoped, Effect.provide(attach(endpoint)))
      }))

    it.effect("queries a page whose policy forbids eval, and evaluates a function over the message limit", () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const { endpoint } = yield* startMiniBrowser(`${origin}/csp?html=${encodeURIComponent(cspPage)}`)
        yield* Effect.gen(function*() {
          const browser = yield* Browser.Browser
          yield* Effect.scoped(Effect.gen(function*() {
            const tab = yield* (yield* byTitle(browser, "Policy")).control
            // The policy holds: the page's inline script never ran
            assert.strictEqual(yield* tab.evaluateInMainWorld(() => document.title), "Policy")
            // The engine's install is larger than one message, so it's compiled in the page in parts
            assert.strictEqual(yield* tab.getByRole("heading").readText, "Policy")
            assert.strictEqual(yield* tab.evaluateInMainWorld(large.fn), large.length)
          }))
        }).pipe(Effect.provide(attach(endpoint)))
      }))

    it.effect("writes JPEG and WebP by re-encoding its PNG in the page, under a policy that allows nothing", () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const { endpoint } = yield* startMiniBrowser(`${origin}/strict-csp?html=${encodeURIComponent(strictPage)}`)
        yield* Effect.gen(function*() {
          const browser = yield* Browser.Browser
          yield* Effect.scoped(Effect.gen(function*() {
            const tab = yield* (yield* byTitle(browser, "Strict")).control
            const png = yield* tab.screenshot()
            const fine = yield* tab.screenshot({ format: "jpeg", quality: 95 })
            const coarse = yield* tab.screenshot({ format: "jpeg", quality: 5 })
            for (const jpeg of [fine, coarse]) {
              assert.deepStrictEqual([...jpeg.subarray(0, 3)], [0xff, 0xd8, 0xff])
              assert.deepStrictEqual(jpegSize(jpeg), pngSize(png))
            }
            // The quality reaches the encoder
            assert.isBelow(coarse.length, fine.length)
            // WebP the same way: RIFF, a length, then WEBP
            const webp = yield* tab.screenshot({ format: "webp", quality: 80 })
            assert.strictEqual(new TextDecoder().decode(webp.subarray(0, 4)), "RIFF")
            assert.strictEqual(new TextDecoder().decode(webp.subarray(8, 12)), "WEBP")
          }))
        }).pipe(Effect.provide(attach(endpoint)))
      }))

    it.effect("writes a large full-page JPEG, its PNG moved into the page in parts", () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const { endpoint } = yield* startMiniBrowser(fixtureUrl(origin, noisePage))
        yield* Effect.gen(function*() {
          const browser = yield* Browser.Browser
          yield* Effect.scoped(Effect.gen(function*() {
            const tab = yield* (yield* byTitle(browser, "Noise")).control
            const started = performance.now()
            const png = yield* tab.screenshot({ area: "fullPage" })
            const captured = performance.now()
            const jpeg = yield* tab.screenshot({ area: "fullPage", format: "jpeg", quality: 80 })
            const encoded = performance.now()
            assert.deepStrictEqual([...jpeg.subarray(0, 3)], [0xff, 0xd8, 0xff])
            assert.deepStrictEqual(jpegSize(jpeg), pngSize(png))
            assert.isAtLeast(pngSize(png).height, 3000)
            console.log(
              `full-page capture: PNG ${png.length} bytes in ${Math.round(captured - started)} ms, ` +
                `JPEG ${jpeg.length} bytes in ${Math.round(encoded - captured)} ms`
            )
          }))
        }).pipe(Effect.provide(attach(endpoint)))
      }), timeout)

    it.effect("evaluates a declaration one message carries when the page replaced eval, and refuses a larger one", () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const html = "<title>Custom eval</title><script>globalThis.eval = () => () => -1</script>"
        const { endpoint } = yield* startMiniBrowser(fixtureUrl(origin, html))
        yield* Effect.gen(function*() {
          const browser = yield* Browser.Browser
          yield* Effect.scoped(Effect.gen(function*() {
            const tab = yield* (yield* byTitle(browser, "Custom eval")).control
            assert.strictEqual(yield* tab.evaluateInMainWorld(() => 42), 42)
            // One message still carries this declaration, so the page's eval never compiles it
            const fits = new Function(`/*${"x".repeat(70_000)}*/ return 42`) as () => number
            assert.strictEqual(yield* tab.evaluateInMainWorld(fits), 42)
            // This one is compiled from parts in the page, which the page's eval can't be trusted to do
            const staged = new Function(`/*${"x".repeat(200_000)}*/ return 42`) as () => number
            const refused = reasonOf(yield* Effect.exit(tab.evaluateInMainWorld(staged)))
            assert.strictEqual(refused?.reason?._tag, "EvaluationThrown")
            assert.include(refused?.reason?.exception?.message, "didn't compile the function staged in parts")
          }))
        }).pipe(Effect.provide(attach(endpoint)))
      }))

    it.effect("finds a page the browser opens, and ends with the browser", () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const { endpoint, process } = yield* startMiniBrowser(tabUrl(origin, "Opener"))
        yield* Effect.gen(function*() {
          const browser = yield* Browser.Browser
          const opener = yield* byTitle(browser, "Opener")
          yield* Effect.scoped(Effect.gen(function*() {
            const tab = yield* opener.control
            yield* tab.evaluateInMainWorld((url: string) => {
              window.open(url)
            }, tabUrl(origin, "Opened"))
          }))
          // The list is read again for pages that arrive
          const opened = yield* byTitle(browser, "Opened")
          yield* Effect.scoped(Effect.gen(function*() {
            const reader = yield* opened.inspect
            assert.strictEqual(yield* reader.getByRole("heading").readText, "Opened")
          }))
          // A browser that exits takes the inspector server with it: the connection is lost, not each page closed
          yield* process.kill()
          const ended = yield* opener.closed
          assert.deepStrictEqual(ended, new Target.ConnectionLost({}) satisfies Target.CloseReason)
        }).pipe(Effect.provide(attach(endpoint)))
      }))
  })
})
