/**
 * The first slice through all three layers: the README's program, launched, navigated,
 * clicked and checked through the public API only, written once and run against every backend's layer, with
 * the cases around it that the design says how to handle.
 */
import { assert, describe, layer } from "@effect/vitest"
import {
  Browser,
  Deadline,
  Expect,
  Locator,
  NetworkRequest,
  NetworkResponse,
  PageNavigation,
  Route
} from "@usestrider/browser"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import type * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Schedule from "effect/Schedule"
import * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import { site, tlsSite } from "../adapter/harness.ts"
import {
  cachesFetches,
  endsBlockedDataNavigation,
  fetchesSiteIcon,
  keepsDocumentOnUnloadableNavigation,
  opensDataPageInTab,
  reloadAsksFramesForFresh
} from "./capabilities.ts"
import * as SharedContext from "./sharedContext.ts"

const timeout = 60_000

/** A page on the local site, showing `html`. */
const fixture = Effect.fnUntraced(function*(html: string) {
  const served = yield* site
  return `${served.origin}/fixture?html=${encodeURIComponent(html)}`
})

// A shop whose button renders late, and whose cart updates a little after the click
const shop = `<title>Shop</title>
<p id="cart">0 items</p>
<div id="slot"></div>
<script>
  setTimeout(() => {
    const button = document.createElement("button")
    button.textContent = "Add to cart"
    button.onclick = () => setTimeout(() => { document.getElementById("cart").textContent = "1 item" }, 100)
    document.getElementById("slot").append(button)
  }, 300)
</script>`

// A transparent 1×1 GIF
const gif = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"

const counter = (
  attributes: string,
  script = ""
) => `<button id="b" ${attributes} onclick="this.dataset.clicks = (Number(this.dataset.clicks ?? 0) + 1); document.getElementById('out').textContent = 'clicked ' + this.dataset.clicks">Press</button>
<p id="out">not clicked</p><script>${script}</script>`

/**
 * The slice against one backend's layer. `pinned` checks the browser the layer launched, from what it reports:
 * a browser that isn't the pinned one fails the first test.
 */
export const slice = (
  name: string,
  backend: Layer.Layer<Browser.Browser, unknown>,
  pinned: (info: Browser.Info) => void
) =>
  describe(`${name} slice`, () => {
    layer(SharedContext.layer(backend), { excludeTestServices: true, timeout })((suite) => {
      const it = SharedContext.guard(suite)
      it.effect("launches the pinned browser", () =>
        Effect.gen(function*() {
          const browser = yield* Browser.Browser
          pinned(browser.info)
        }), timeout)

      it.effect("runs the README's program: a late button clicked, the cart checked", () =>
        Effect.gen(function*() {
          const url = yield* fixture(shop)
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            const navigation = yield* page.goto(url)
            assert.strictEqual(navigation._tag, "Committed")
            assert(navigation._tag === "Committed" && Option.isSome(navigation.response))
            assert.strictEqual(navigation.response.value.status, 200)
            yield* page.getByRole("button", { name: "Add to cart" }).click()
            yield* page.getByText("1 item").pipe(Expect.toBeVisible)
            assert.strictEqual(yield* page.title, "Shop")
          }))
        }), timeout)

      it.effect("waits for a disabled button to be enabled, and clicks once", () =>
        Effect.gen(function*() {
          const url = yield* fixture(
            counter("disabled", "setTimeout(() => document.getElementById('b').disabled = false, 400)")
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(url, { waitUntil: "load" })
            yield* page.getByRole("button", { name: "Press" }).click()
            yield* page.getByText("clicked 1", { exact: true }).pipe(Expect.toBeVisible)
          }))
        }), timeout)

      it.effect(
        "scrolls a button below the fold into view; a trial runs the checks and clicks nothing",
        () =>
          Effect.gen(function*() {
            const url = yield* fixture(`<div style="height: 4000px"></div>${counter("")}`)
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(url)
              yield* page.locator("#b").click({ trial: true })
              yield* page.getByText("not clicked", { exact: true }).pipe(Expect.toBeVisible)
              yield* page.locator("#b").click()
              yield* page.getByText("clicked 1").pipe(Expect.toBeVisible)
            }))
          }),
        timeout
      )

      it.effect("times out on a covered button, naming what covers it", () =>
        Effect.gen(function*() {
          const url = yield* fixture(
            `<div style="position: relative">${
              counter("")
            }<div class="toast" style="position: absolute; inset: 0; background: white">Saved</div></div>`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(url)
            const error = yield* page.locator("#b").click().pipe(Deadline.within("1500 millis"), Effect.flip)
            assert(Deadline.isTimeout(error), String(error))
            assert.strictEqual(error.phase, "waitingForCondition")
            assert.include(
              Option.getOrElse(error.hint, () => ""),
              `div.toast "Saved"`
            )
            assert.deepInclude(
              error.history.map((each) => each.value),
              { _tag: "Covered", by: `div.toast "Saved"` }
            )
            yield* page.getByText("not clicked").pipe(Expect.toBeVisible)
          }))
        }), timeout)

      it.effect("fails at once on two matches, with the candidates", () =>
        Effect.gen(function*() {
          const url = yield* fixture(`<button>Buy</button><button style="display: none">Buy</button>`)
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(url)
            const error = yield* page.getByRole("button", { name: "Buy", includeHidden: true }).click().pipe(
              Deadline.within("20 seconds"),
              Effect.flip
            )
            assert(Locator.isLocatorError(error), String(error))
            assert(error.reason._tag === "StrictViolation")
            assert.deepStrictEqual(error.reason.candidates.map((each) => each.visible), [true, false])
            assert.include(error.reason.hint, "filter({ visible: true })")
            assert.strictEqual(error.locator, `page.getByRole("button", { name: "Buy", includeHidden: true })`)
          }))
        }), timeout)

      it.effect("reports a navigation that fails, and one that commits an error status", () =>
        Effect.gen(function*() {
          const served = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            const failed = yield* page.goto("http://127.0.0.1:1/").pipe(Effect.flip)
            assert(failed._tag === "PageError", String(failed))
            assert.strictEqual(failed.reason._tag, "NavigationFailed")
            assert(failed.reason instanceof PageNavigation.NavigationFailed)
            // A 404 is a successful commit (CONCEPTS.md §4)
            const missing = yield* page.goto(`${served.origin}/missing`)
            assert(missing._tag === "Committed" && Option.isSome(missing.response), String(missing))
            assert.strictEqual(missing.response.value.status, 404)
          }))
        }), timeout)

      it.effect("commits an error status whose response has an empty body", () =>
        Effect.gen(function*() {
          const served = yield* site
          for (const status of [404, 500]) {
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const navigation = yield* page.goto(`${served.origin}/empty-status?status=${status}`)
              assert(navigation._tag === "Committed" && Option.isSome(navigation.response), String(navigation))
              assert.strictEqual(navigation.response.value.status, status)
            }))
          }
        }), timeout)

      it.effect(
        "fails a goto that a later goto replaces before its response arrives as superseded",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const stalled = "/fixture?html=stalled&superseded-goto"
            // Its answer is held until the scope closes
            yield* served.hold(stalled).pipe(Effect.asVoid)
            const next = yield* fixture("<title>next</title>")
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const first = yield* page.goto(`${served.origin}${stalled}`).pipe(Effect.forkScoped)
              yield* served.requested(stalled)
              const second = yield* page.goto(next)
              assert(second._tag === "Committed", String(second))
              const failed = yield* Fiber.join(first).pipe(Effect.timeout("1 second"), Effect.flip)
              assert(failed._tag === "PageError", String(failed))
              assert.strictEqual(failed.reason._tag, "NavigationSuperseded", failed.message)
              assert.strictEqual(yield* page.title, "next")
            }))
          }),
        timeout
      )

      it.effect("fails at once on a URL whose scheme the browser can't navigate to", () =>
        Effect.gen(function*() {
          const served = yield* site
          // `localhost:<port>/…` is a URL whose scheme is `localhost:`: no browser loads it, nor `nosuchscheme:`
          const urls = [`${new URL(served.crossSite).host}/fixture?html=x`, "nosuchscheme:x"]
          for (const url of urls) {
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const failed = yield* page.goto(url).pipe(Deadline.within("1 second"), Effect.flip)
              assert(failed._tag === "PageError", `${url}: ${String(failed)}`)
              assert.strictEqual(failed.reason._tag, "NavigationFailed", url)
            }))
          }
        }), timeout)

      it.effect(
        "fails at once a navigation the page starts to a URL whose scheme the browser can't load",
        () =>
          Effect.gen(function*() {
            const url = yield* fixture("<p>site</p>")
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(url, { waitUntil: "load" })
              const failed = yield* Effect.gen(function*() {
                const next = yield* PageNavigation.next(page, { url: "nosuchscheme:x" })
                yield* page.evaluateInMainWorld(() => {
                  location.href = "nosuchscheme:x"
                })
                return yield* next
              }).pipe(Deadline.within("1 second"), Effect.flip)
              assert(failed._tag === "PageError", String(failed))
              assert.strictEqual(failed.reason._tag, "NavigationFailed")
            }))
          }),
        timeout
      )

      it.effect(
        "acts on the page after a link to a URL whose scheme the browser can't load",
        () =>
          Effect.gen(function*() {
            const url = yield* fixture(`<a href="nosuchscheme:x">app</a>${counter("")}`)
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(url, { waitUntil: "load" })
              yield* page.getByRole("link", { name: "app" }).click()
              assert.strictEqual(
                yield* page.evaluateInMainWorld(() => 1).pipe(Deadline.within("1 second")),
                1
              )
              if (keepsDocumentOnUnloadableNavigation[name as keyof typeof keepsDocumentOnUnloadableNavigation]) {
                yield* page.locator("#b").click().pipe(Deadline.within("2 seconds"))
                yield* page.getByText("clicked 1").pipe(Expect.toBeVisible)
              }
            }))
          }),
        timeout
      )

      it.effect(
        "acts on the page after a link to a data: URL the browser won't open in the tab",
        () =>
          Effect.gen(function*() {
            const url = yield* fixture(`<a href="data:text/html,x">data</a>${counter("")}`)
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(url, { waitUntil: "load" })
              const shown = yield* page.evaluateInMainWorld(() => location.href)
              yield* page.getByRole("link", { name: "data" }).click()
              const answered = page.evaluateInMainWorld(() => location.href).pipe(Deadline.within("1 second"))
              if (!endsBlockedDataNavigation[name as keyof typeof endsBlockedDataNavigation]) {
                const failed = yield* Effect.flip(answered)
                assert(Deadline.isTimeout(failed), String(failed))
                return
              }
              assert.strictEqual(yield* answered, shown)
              yield* page.locator("#b").click().pipe(Deadline.within("2 seconds"))
              yield* page.getByText("clicked 1").pipe(Expect.toBeVisible)
            }))
          }),
        timeout
      )

      it.effect("commits an allowed data: URL, and one in an iframe", () =>
        Effect.gen(function*() {
          const data = "data:application/json,1"
          const url = yield* fixture(`<iframe name="frame"></iframe><a href="${data}">data</a>`)
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(url, { waitUntil: "load" })
            yield* page.evaluateInMainWorld(() => {
              document.querySelector("iframe")!.src = "data:text/html,<p>framed</p>"
            })
            yield* page.frame(page.locator("iframe")).getByText("framed").pipe(Expect.toBeVisible)
            if (!opensDataPageInTab[name as keyof typeof opensDataPageInTab]) {
              return
            }
            yield* page.getByRole("link", { name: "data" }).click()
            yield* page.pipe(Expect.toHaveURL(data))
          }))
        }), timeout)

      it.effect("commits about:blank as the command's navigation", () =>
        Effect.gen(function*() {
          const url = yield* fixture("<p>site</p>")
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(url, { waitUntil: "load" })
            const navigation = yield* page.goto("about:blank")
            assert(navigation._tag === "Committed", String(navigation))
            assert(Option.isNone(navigation.response), "about:blank has no network response")
            assert.strictEqual(yield* page.url, "about:blank")
          }))
        }), timeout)

      it.effect("commits a document served with Cross-Origin-Opener-Policy: same-origin", () =>
        Effect.gen(function*() {
          const served = yield* site
          const coopBody = "<title>coop</title><p>isolated</p>"
          const coopUrl = `${served.origin}/coop?html=${encodeURIComponent(coopBody)}`
          const plainUrl = `${served.origin}/fixture?html=${encodeURIComponent("<title>plain</title>")}`
          const coopAgainUrl = `${served.origin}/coop?html=${encodeURIComponent("<title>coop-again</title>")}`
          const redirectTarget = `/coop?html=${encodeURIComponent("<title>coop-redirected</title>")}`
          const redirectUrl = `${served.origin}/redirect-to?to=${encodeURIComponent(redirectTarget)}`
          const landedUrl = `${served.origin}${redirectTarget}`
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage

            // Entering COOP from about:blank with a NetworkResponse.next body read
            const nextBody = yield* NetworkResponse.next(page, {
              url: coopUrl,
              body: (message) => message.text
            })
            const fromBlank = yield* page.goto(coopUrl, { waitUntil: "load" })
            assert(fromBlank._tag === "Committed" && Option.isSome(fromBlank.response), String(fromBlank))
            assert.strictEqual(fromBlank.response.value.status, 200)
            assert.strictEqual(yield* page.title, "coop")
            const captured = yield* nextBody
            assert.strictEqual(captured.status, 200)
            assert.strictEqual(captured.body, coopBody)

            // Leaving COOP back to same-origin non-COOP
            const leftCoop = yield* page.goto(plainUrl, { waitUntil: "load" })
            assert(leftCoop._tag === "Committed" && Option.isSome(leftCoop.response), String(leftCoop))
            assert.strictEqual(leftCoop.response.value.status, 200)
            assert.strictEqual(yield* page.title, "plain")

            // Entering COOP from same-origin non-COOP
            const fromSameOrigin = yield* page.goto(coopAgainUrl, { waitUntil: "load" })
            assert(
              fromSameOrigin._tag === "Committed" && Option.isSome(fromSameOrigin.response),
              String(fromSameOrigin)
            )
            assert.strictEqual(fromSameOrigin.response.value.status, 200)
            assert.strictEqual(yield* page.title, "coop-again")

            // Leaving COOP again, then 302 redirecting back into COOP with ordered events and an intact chain
            yield* page.goto(plainUrl, { waitUntil: "load" })
            const reqStream = yield* NetworkRequest.stream(page)
            const resStream = yield* NetworkResponse.stream(page)
            const reqFiber = yield* reqStream.pipe(
              Stream.filter((request) => request.url === redirectUrl || request.url === landedUrl),
              Stream.take(2),
              Stream.runCollect,
              Effect.forkChild
            )
            const resFiber = yield* resStream.pipe(
              Stream.filter((response) => response.url === redirectUrl || response.url === landedUrl),
              Stream.take(2),
              Stream.runCollect,
              Effect.forkChild
            )
            const redirected = yield* page.goto(redirectUrl, { waitUntil: "load" })
            assert(redirected._tag === "Committed" && Option.isSome(redirected.response), String(redirected))
            assert.strictEqual(redirected.response.value.status, 200)
            assert.strictEqual(yield* page.title, "coop-redirected")

            const [firstReq, secondReq] = Array.from(yield* Fiber.join(reqFiber))
            const [firstRes, secondRes] = Array.from(yield* Fiber.join(resFiber))
            assert.strictEqual(firstReq!.url, redirectUrl)
            assert.strictEqual(secondReq!.url, landedUrl)
            assert.strictEqual(firstRes!.url, redirectUrl)
            assert.strictEqual(firstRes!.status, 302)
            assert.strictEqual(secondRes!.url, landedUrl)
            assert.strictEqual(secondRes!.status, 200)
            assert.strictEqual(firstReq!.hop, firstRes!.hop)
            assert.strictEqual(secondReq!.hop, secondRes!.hop)
            assert.strictEqual(redirected.response.value.hop, secondRes!.hop)
            assert.isAtMost(firstReq!.at, firstRes!.at)
            assert.isAtMost(firstRes!.at, secondReq!.at)
            assert.isAtMost(secondReq!.at, secondRes!.at)

            const links = yield* NetworkRequest.redirects(page)
            assert.deepStrictEqual(yield* links.from(firstReq!), Option.none())
            assert.strictEqual(Option.getOrThrow(yield* links.to(firstReq!)).hop, secondReq!.hop)
            assert.strictEqual(Option.getOrThrow(yield* links.from(secondReq!)).hop, firstReq!.hop)
            assert.deepStrictEqual(yield* links.to(secondReq!), Option.none())
          }))
        }), timeout)

      it.effect(
        "commits an HTTPS Cross-Origin-Opener-Policy and Cross-Origin-Embedder-Policy document with acceptInsecureCerts",
        () =>
          Effect.gen(function*() {
            const secure = yield* tlsSite
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* Browser.newPage({ acceptInsecureCerts: true })
              const navigation = yield* page.goto(`${secure.origin}/coop-coep`, { waitUntil: "load" })
              assert(navigation._tag === "Committed" && Option.isSome(navigation.response), String(navigation))
              assert.strictEqual(navigation.response.value.status, 200)
              assert.strictEqual(yield* page.title, "coop-coep")
              assert.strictEqual(
                yield* page.evaluateInMainWorld(() => self.crossOriginIsolated),
                true
              )
            }))
          }),
        timeout
      )

      it.effect(
        "reloads past the cache when asked, for the document and what it loads, and only that once",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const script = "/cached.js?reload-bypass"
            const childScript = "/cached.js?reload-bypass-child"
            const child = `/fixture?html=${encodeURIComponent(`<script src="${childScript}"></script>`)}`
            const url = `${served.origin}/fixture?html=${
              encodeURIComponent(
                `<script src="${script}"></script><iframe src="${child.replaceAll("&", "&amp;")}"></iframe>`
              )
            }`
            const sent = (path: string) => served.served.filter((request) => request.path === path)
            const doc = new URL(url).pathname + new URL(url).search
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(url, { waitUntil: "load" })
              const reloaded = yield* page.reload({ bypassCache: true, waitUntil: "load" })
              assert(reloaded._tag === "Committed", String(reloaded))
              // Each request asks every cache on its way for a fresh copy, so neither comes from the HTTP cache
              assert.strictEqual(sent(doc).length, 2)
              assert.strictEqual(sent(doc)[1]!.headers["cache-control"], "no-cache")
              assert.strictEqual(sent(script).length, 2, "the cached script is fetched again")
              assert.strictEqual(sent(script)[1]!.headers["cache-control"], "no-cache")
              assert.strictEqual(sent(childScript).length, 2, "the cached child script is fetched again")
              if (reloadAsksFramesForFresh[name as keyof typeof reloadAsksFramesForFresh] ?? true) {
                assert.strictEqual(sent(childScript)[1]!.headers["cache-control"], "no-cache")
              }
              // The bypass is the one reload's: the next one asks for the document as an ordinary reload does, where
              // the browser has an HTTP cache to ask
              yield* page.reload({ waitUntil: "load" })
              assert.strictEqual(sent(doc).length, 3)
              if (cachesFetches[name as keyof typeof cachesFetches] ?? true) {
                assert.notStrictEqual(sent(doc)[2]!.headers["cache-control"], "no-cache")
              }
            }))
          }),
        timeout
      )

      it.effect(
        "reloads past the cache for a frame the reloaded page creates after the reload has committed",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const blocker = "/cached.js?reload-bypass-blocker"
            const childScript = "/cached.js?reload-bypass-late"
            const child = `/fixture?html=${encodeURIComponent(`<script src="${childScript}"></script>`)}`
            const url = `${served.origin}/fixture?html=${
              encodeURIComponent(
                `<script src="${blocker}"></script><iframe src="${child.replaceAll("&", "&amp;")}"></iframe>`
              )
            }`
            const sent = (path: string) => served.served.filter((request) => request.path === path)
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(url, { waitUntil: "load" })
              // The site holds the script before the frame, so the parser creates the frame only once the reload,
              // waiting for no more than its commit, has returned; the page goes on loading the frame and its script
              yield* Effect.scoped(Effect.gen(function*() {
                const release = yield* served.hold(blocker)
                const reloaded = yield* page.reload({ bypassCache: true, waitUntil: "commit" })
                assert(reloaded._tag === "Committed", String(reloaded))
                yield* release
              }))
              // The page's load waits for the frame's, which waits for its script
              yield* Effect.suspend(() => page.evaluateInMainWorld(() => document.readyState)).pipe(
                Effect.repeat({
                  until: (state) => state === "complete",
                  schedule: Schedule.spaced("10 millis")
                })
              )
              assert.strictEqual(sent(childScript).length, 2, "the cached child script is fetched again")
              if (reloadAsksFramesForFresh[name as keyof typeof reloadAsksFramesForFresh] ?? true) {
                assert.strictEqual(sent(childScript)[1]!.headers["cache-control"], "no-cache")
              }
            }))
          }),
        timeout
      )

      it.effect("returns to the cache once a reload past it is interrupted", () =>
        Effect.gen(function*() {
          const served = yield* site
          const url = `${served.origin}/fixture?html=${encodeURIComponent("<p>interrupted reload</p>")}`
          const doc = new URL(url).pathname + new URL(url).search
          const sent = () => served.served.filter((request) => request.path === doc)
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(url, { waitUntil: "load" })
            // The reload is interrupted while the site holds its document's answer, so it is in flight
            yield* Effect.scoped(Effect.gen(function*() {
              const release = yield* served.hold(doc)
              const reload = yield* Effect.forkChild(page.reload({ bypassCache: true, waitUntil: "load" }))
              yield* Effect.suspend(() => sent().length < 2 ? Effect.fail("not yet") : Effect.void).pipe(
                Effect.retry(Schedule.spaced("10 millis"))
              )
              yield* Fiber.interrupt(reload)
              yield* release
            }))
            yield* page.reload({ waitUntil: "load" })
            const last = sent().at(-1)!
            assert.strictEqual(sent()[1]!.headers["cache-control"], "no-cache")
            if (cachesFetches[name as keyof typeof cachesFetches] ?? true) {
              assert.notStrictEqual(last.headers["cache-control"], "no-cache")
            }
          }))
        }), timeout)

      it.effect("commits a data: or blob: URL, and a reload of it, with no response", () =>
        Effect.gen(function*() {
          const url = yield* fixture("<p>site</p>")
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            const navigation = yield* page.goto("data:text/html,<p>inline</p>")
            assert(navigation._tag === "Committed", String(navigation))
            assert(Option.isNone(navigation.response), "a data: URL makes no network request")
            const reloaded = yield* page.reload()
            assert(reloaded._tag === "Committed", String(reloaded))
            assert(Option.isNone(reloaded.response), "a reload of a data: URL makes no network request")
            yield* page.goto(url, { waitUntil: "load" })
            const blob = yield* page.evaluateInMainWorld(() =>
              URL.createObjectURL(new Blob(["<p>blob</p>"], { type: "text/html" }))
            )
            const fromBlob = yield* page.goto(blob)
            assert(fromBlob._tag === "Committed", String(fromBlob))
            assert(Option.isNone(fromBlob.response), "a blob: URL makes no network request")
            const blobReloaded = yield* page.reload()
            assert(blobReloaded._tag === "Committed", String(blobReloaded))
            assert(Option.isNone(blobReloaded.response), "a reload of a blob: URL makes no network request")
          }))
        }), timeout)

      it.effect(
        "reports no request for data: loads, which catch-all routes don't hold up",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const sentinel = `${served.origin}/json?after=data`
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              // Catch-all routes at both phases: a local load they held, or were wrongly told to, must still load
              const routed: Array<string> = []
              yield* page.route(
                "**/*",
                ({ request }) => Effect.sync(() => routed.push(request.url)).pipe(Effect.andThen(Route.fallthrough))
              )
              yield* page.route(
                "**/*",
                ({ request }) => Effect.sync(() => routed.push(request.url)).pipe(Effect.andThen(Route.fallthrough)),
                { phase: "response" }
              )
              const requests = yield* NetworkRequest.stream(page)
              const collected = yield* requests.pipe(
                Stream.map((request) => request.url),
                Stream.takeUntil((url) => url === sentinel),
                Stream.runCollect,
                Effect.forkChild
              )
              const navigation = yield* page.goto(
                `data:text/html,${encodeURIComponent(`<img src="data:image/gif;base64,${gif}">`)}`,
                { waitUntil: "load" }
              )
              assert(navigation._tag === "Committed", String(navigation))
              // A request to the site after the load marks the end of what the page reported
              yield* page.evaluateInMainWorld((url) => void fetch(url, { mode: "no-cors" }).catch(() => {}), sentinel)
              assert.deepStrictEqual(Array.from(yield* Fiber.join(collected)), [sentinel])
              const framed = `data:text/html,${
                encodeURIComponent("<script>parent.postMessage('framed', '*')</script>")
              }`
              const html = `<link rel="icon" href="data:image/gif;base64,${gif}">` +
                `<script>window.framed = new Promise((resolve) => onmessage = (event) => resolve(event.data))</script>` +
                `<iframe src="${framed}"></iframe>`
              const host = `${served.origin}/fixture?html=${encodeURIComponent(html)}`
              yield* page.goto(host, { waitUntil: "load" })
              assert.strictEqual(
                yield* page.evaluateInMainWorld(() => (globalThis as unknown as { framed: Promise<string> }).framed),
                "framed"
              )
              // The browser writes the host's URL its own way, so match it by its path
              assert.isTrue(routed.some((url) => url.startsWith(`${served.origin}/fixture?`)), String(routed))
              assert.deepStrictEqual(routed.filter((url) => url.startsWith("data:")), [])
            }))
          }),
        timeout
      )

      it.effect("routes a page embed requesting /favicon.ico", () =>
        Effect.gen(function*() {
          const served = yield* site
          const icon = `${served.origin}/favicon.ico`
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            const routed: Array<string> = []
            yield* page.route(
              "**/favicon.ico",
              ({ request }) => Effect.sync(() => routed.push(request.url)).pipe(Effect.andThen(Route.fallthrough))
            )
            yield* page.goto(
              `${served.origin}/fixture?html=${
                encodeURIComponent("<link rel=\"icon\" href=\"data:,\"><embed src=\"/favicon.ico\" type=\"image/png\">")
              }`,
              { waitUntil: "load" }
            )
            yield* served.requested("/favicon.ico").pipe(Deadline.within("5 seconds"))
            // CDP calls this Image/parser in Network, but Other in Fetch.requestPaused.
            assert.deepStrictEqual(routed, [icon])
          }))
        }), timeout)

      it.effect(
        "reports no request for the browser's own /favicon.ico, and does for the page's",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const url = `${served.origin}/fixture?html=${encodeURIComponent("<p>no icon declared</p>")}`
            const icon = `${served.origin}/favicon.ico`
            const sentinel = `${served.origin}/json?after=icon`
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const routed: Array<string> = []
              yield* page.route(
                "**/favicon.ico",
                ({ request }) => Effect.sync(() => routed.push(request.url)).pipe(Effect.andThen(Route.fallthrough))
              )
              const requests = yield* NetworkRequest.stream(page)
              const collected = yield* requests.pipe(
                Stream.map((request) => request.url),
                Stream.takeUntil((url) => url === sentinel),
                Stream.runCollect,
                Effect.forkChild
              )
              yield* page.goto(url, { waitUntil: "load" })
              // The site answers the icon, so a browser that asks for one has asked before the page's own fetch
              if (fetchesSiteIcon[name as keyof typeof fetchesSiteIcon] ?? true) {
                yield* served.requested("/favicon.ico").pipe(Deadline.within("5 seconds"))
              }
              yield* page.evaluateInMainWorld(async ([icon, sentinel]) => {
                await fetch(icon)
                void fetch(sentinel).catch(() => {})
              }, [icon, sentinel] as const)
              assert.deepStrictEqual(Array.from(yield* Fiber.join(collected)), [url, icon, sentinel])
              assert.deepStrictEqual(routed, [icon])
            }))
          }),
        timeout
      )

      it.effect("retries attachment transitions and refuses a closed page", () =>
        Effect.gen(function*() {
          const url = yield* fixture(
            `<button onclick="setTimeout(() => document.querySelector('#slot').innerHTML='<i></i>', 100)">Attach</button>
<button onclick="setTimeout(() => document.querySelector('#slot').innerHTML='', 100)">Detach</button><button onclick="document.querySelector('#slot').innerHTML='<i></i><i></i>'">Multiple</button><div id="slot"></div>`
          )
          const scope = yield* Scope.make()
          const page = yield* SharedContext.newPage.pipe(Scope.provide(scope))
          yield* Effect.gen(function*() {
            yield* page.goto(url)
            yield* page.getByRole("button", { name: "Attach", exact: true }).click()
            yield* page.locator("i").pipe(Expect.toBeAttached)
            yield* page.getByRole("button", { name: "Multiple", exact: true }).click()
            yield* page.getByRole("button", { name: "Attach", exact: true }).click()
            yield* page.locator("i").pipe(Expect.toBeAttached)
            yield* page.getByRole("button", { name: "Detach", exact: true }).click()
            yield* page.locator("i").pipe(Expect.toBeDetached)
          }).pipe(Effect.ensuring(Scope.close(scope, Exit.void)))
          const error = yield* page.locator("i").pipe(Expect.toBeDetached, Effect.flip)
          assert.strictEqual(error._tag, "TargetGone")
        }), timeout)

      it.effect(
        "checks attachment independently of visibility and reports missing or multiple matches",
        () =>
          Effect.gen(function*() {
            const url = yield* fixture(`<div id="hidden" style="display:none"></div><i></i><i></i><div id="host"></div>
<script>document.querySelector("#host").attachShadow({mode:"open"}).innerHTML="<b id=shadow></b>"</script>`)
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(url)
              yield* page.locator("#hidden").pipe(Expect.toBeAttached)
              yield* page.locator("#shadow").pipe(Expect.toBeAttached)
              yield* page.locator("#absent").pipe(Expect.toBeDetached)
              for (
                const [selector, matcher, matches] of [
                  ["#absent", Expect.toBeAttached, 0],
                  ["i", Expect.toBeAttached, 2],
                  ["i", Expect.toBeDetached, 2],
                  ["#hidden", Expect.toBeDetached, 1]
                ] as const
              ) {
                const error = yield* page.locator(selector).pipe(matcher, Deadline.within("300 millis"), Effect.flip)
                assert(Expect.isExpectationFailed(error), String(error))
                assert.strictEqual(error.subject, `page.locator("${selector}")`)
                for (const entry of error.history) {
                  assert.deepStrictEqual(entry.value, { matches })
                }
                assert.deepStrictEqual(error.last, Option.fromUndefinedOr(error.history.at(-1)))
              }
            }))
          }),
        timeout
      )

      it.effect(
        "searches a host's own open shadow root, and one nested in it, from a scoped locator",
        () =>
          Effect.gen(function*() {
            const url = yield* fixture(`<my-widget id="widget"></my-widget>
<script>
const root = document.querySelector("#widget").attachShadow({mode:"open"})
root.innerHTML = "<button>Own</button><div id=inner></div>"
root.querySelector("#inner").attachShadow({mode:"open"}).innerHTML = "<button>Nested</button>"
</script>`)
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(url)
              const widget = page.locator("my-widget")
              yield* widget.getByRole("button", { name: "Own" }).pipe(Expect.toBeAttached)
              yield* widget.getByRole("button", { name: "Nested" }).pipe(Expect.toBeAttached)
              yield* widget.locator("button").first.pipe(Expect.toBeAttached)
              yield* widget.locator("button").pipe(Expect.toHaveCount(2))
            }))
          }),
        timeout
      )

      it.effect("fails an expectation that never holds, with what it saw", () =>
        Effect.gen(function*() {
          const url = yield* fixture(`<p>1 item</p><p>2 items</p>`)
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(url)
            const error = yield* page.getByText("item").pipe(
              Expect.toBeVisible,
              Deadline.within("500 millis"),
              Effect.flip
            )
            assert(Expect.isExpectationFailed(error), String(error))
            assert.strictEqual(error.subject, `page.getByText("item")`)
            for (const entry of error.history) {
              assert.deepStrictEqual(entry.value, { matches: 2, visible: 2 })
            }
            assert.deepStrictEqual(error.last, Option.fromUndefinedOr(error.history.at(-1)))
            assert.isAtLeast(error.checks.count, 1)
            yield* page.getByText("3 items").pipe(Expect.toBeHidden)
          }))
        }), timeout)

      it.effect(
        "checks viewport ratios, clipping and negation without requiring visibility",
        () =>
          Effect.gen(function*() {
            const url = yield* fixture(`<style>body{margin:0}.box{width:100px;height:100px}</style>
<div style="width:50px;overflow:hidden"><div id="half" class="box" style="opacity:0"></div></div>
<div id="outside" class="box" style="position:absolute;top:100000px"></div>
<div id="hidden" class="box" style="display:none"></div>
<div id="edge" class="box" style="position:fixed;top:0;left:-100px"></div>`)
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(url)
              yield* page.locator("#half").pipe(Expect.toBeInViewport())
              yield* Expect.toBeInViewport(page.locator("#half"), { ratio: 0.5 })
              yield* page.locator("#half").pipe(Expect.toBeInViewport({ ratio: 0.5000000005 }))
              yield* page.locator("#half").pipe(Expect.toBeInViewport({ ratio: 0.6, inViewport: false }))
              yield* page.locator("#outside").pipe(Expect.toBeInViewport({ inViewport: false }))
              yield* page.locator("#hidden").pipe(Expect.toBeInViewport({ inViewport: false }))
              yield* page.locator("#edge").pipe(Expect.toBeInViewport({ inViewport: false }))
              yield* page.locator("#missing").pipe(Expect.toBeInViewport({ inViewport: false }))
            }))
          }),
        timeout
      )

      it.effect(
        "clicks display: contents text below the fold and an explicit position via scrollToPoint",
        () =>
          Effect.gen(function*() {
            const url = yield* fixture(`<style>body{margin:0}</style>
<div style="margin:200px 0 0 40px">
  <div id="tall" style="display:contents">
    <div style="width:100px;height:2300px"></div>
    <button style="display:block;width:100px;height:60px" onclick="document.getElementById('pos').textContent = 'hit'">bottom</button>
  </div>
</div>
<div style="height:1000px"></div>
<span id="go" style="display:contents" onclick="document.getElementById('out').textContent = 'clicked'">far text</span>
<p id="out">not clicked</p><p id="pos"></p>`)
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(url, { waitUntil: "load" })
              yield* page.locator("#tall").click({ position: { x: 20, y: 2330 } }).pipe(Deadline.within("1 second"))
              assert.strictEqual(yield* page.locator("#pos").readText, "hit")
              assert.isAbove(
                yield* page.evaluateInMainWorld(() => scrollY),
                1500
              )
              yield* page.evaluateInMainWorld(() => scrollTo(0, 0))
              yield* page.locator("#go").click().pipe(Deadline.within("1 second"))
              assert.strictEqual(yield* page.locator("#out").readText, "clicked")
            }))
          }),
        timeout
      )

      it.effect(
        "scrolls display: contents text and zero-height children below the fold into view",
        () =>
          Effect.gen(function*() {
            const url = yield* fixture(
              `<div style="height:3000px"></div><span id="go" style="display:contents">far text</span>
<div id="zero" style="display:contents"><div style="height:0"></div></div>
<div style="height:3000px"></div>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(url, { waitUntil: "load" })
              yield* page.locator("#go").scrollIntoView().pipe(Deadline.within("1 second"))
              assert.isAbove(
                yield* page.evaluateInMainWorld(() => scrollY),
                2000
              )
              yield* page.evaluateInMainWorld(() => scrollTo(0, 0))
              assert.strictEqual(
                yield* page.evaluateInMainWorld(() => scrollY),
                0
              )
              yield* page.locator("#zero").scrollIntoView().pipe(Deadline.within("1 second"))
              assert.isAbove(
                yield* page.evaluateInMainWorld(() => scrollY),
                2000
              )
            }))
          }),
        timeout
      )

      it.effect("measures display: contents text for toBeInViewport and boundingBox", () =>
        Effect.gen(function*() {
          const url = yield* fixture(`<style>body{margin:0}</style>
<span id="near" style="display:contents">near text</span>
<div style="margin:60px 0 0 120px"><span id="text-drop" style="display:contents">drop text</span></div>
<div id="drag-source" draggable="true" style="display:contents"><div id="drag-child" style="position:absolute;left:150px;top:140px;width:80px;height:40px">drag me</div></div>
<div id="drop-zone" style="display:contents"><div id="drop-child" style="position:absolute;left:300px;top:160px;width:100px;height:60px">drop here</div></div>
<div id="shadow-zone" style="display:contents"><span id="slotted-child" style="position:absolute;left:250px;top:240px;width:80px;height:40px">slotted</span></div>
<div style="height:3000px"></div><span id="far" style="display:contents">far text</span>
<script>
  const log = window.__events = []
  const record = (kind, on) => (event) => {
    if (kind === "drop") event.preventDefault()
    const leaf = event.composedPath()[0]
    log.push({ kind, on, target: leaf && leaf.id ? leaf.id : "", x: event.clientX, y: event.clientY })
  }
  const accept = (event) => event.preventDefault()
  const textDrop = document.getElementById("text-drop")
  textDrop.addEventListener("dragover", accept)
  textDrop.addEventListener("drop", record("drop", "text-drop"))
  const dragSource = document.getElementById("drag-source")
  dragSource.addEventListener("dragstart", record("dragstart", "drag-source"))
  const dropZone = document.getElementById("drop-zone")
  dropZone.addEventListener("dragover", accept)
  dropZone.addEventListener("drop", record("drop", "drop-zone"))
  const shadowZone = document.getElementById("shadow-zone")
  const shadow = shadowZone.attachShadow({ mode: "open" })
  shadow.innerHTML = '<div id="shadow-child" style="position:absolute;left:150px;top:240px;width:80px;height:40px">shadow</div><slot style="display:contents"></slot>'
  shadowZone.addEventListener("dragover", accept)
  shadowZone.addEventListener("drop", record("drop", "shadow-zone"))
</script>`)
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(url, { waitUntil: "load" })
            const box = yield* page.locator("#near").boundingBox
            const inViewport = yield* page.locator("#near").pipe(
              Expect.toBeInViewport(),
              Deadline.within("1 second"),
              Effect.exit
            )
            assert(Option.isSome(box), "no bounding box")
            assert.isAbove(box.value.width, 0, JSON.stringify(box.value))
            assert.isAbove(box.value.height, 0, JSON.stringify(box.value))
            assert.isAtMost(box.value.y, 50, JSON.stringify(box.value))
            assert(Exit.isSuccess(inViewport), String(inViewport))
            yield* page.locator("#far").pipe(Expect.toBeInViewport({ inViewport: false }), Deadline.within("1 second"))

            const textBoxOption = yield* page.locator("#text-drop").boundingBox
            assert(Option.isSome(textBoxOption), "no text-drop bounding box")
            const textBox = textBoxOption.value
            assert.isAtLeast(textBox.x, 100, JSON.stringify(textBox))
            assert.isAtLeast(textBox.y, 50, JSON.stringify(textBox))

            yield* page.locator("#text-drop").drop({ data: { "text/plain": "a" } }).pipe(Deadline.within("1 second"))
            yield* page.locator("#text-drop").drop(
              { data: { "text/plain": "b" } },
              { position: { x: 8, y: 4 } }
            ).pipe(Deadline.within("1 second"))
            yield* page.locator("#drop-zone").drop({ data: { "text/plain": "c" } }).pipe(Deadline.within("1 second"))
            yield* page.locator("#drop-zone").drop(
              { data: { "text/plain": "d" } },
              { position: { x: 15, y: 20 } }
            ).pipe(Deadline.within("1 second"))
            yield* page.locator("#shadow-zone").drop(
              { data: { "text/plain": "e" } },
              { position: { x: 20, y: 20 } }
            ).pipe(Deadline.within("1 second"))
            yield* page.locator("#shadow-zone").drop(
              { data: { "text/plain": "f" } },
              { position: { x: 120, y: 20 } }
            ).pipe(Deadline.within("1 second"))
            yield* page.locator("#drag-source").dragTo(page.locator("#drop-zone"), { html: "synthetic" }).pipe(
              Deadline.within("1 second")
            )
            yield* page.locator("#drag-source").dragTo(page.locator("#drop-zone"), {
              html: "synthetic",
              position: { x: 12, y: 9 },
              targetPosition: { x: 25, y: 15 }
            }).pipe(Deadline.within("1 second"))
            yield* page.locator("#drag-source").dragTo(page.locator("#text-drop"), { html: "synthetic" }).pipe(
              Deadline.within("1 second")
            )

            const events = yield* page.evaluateInMainWorld(() =>
              (window as unknown as {
                __events: Array<{ kind: string; on: string; target: string; x: number; y: number }>
              }).__events
            )
            assert.strictEqual(events.length, 12, JSON.stringify(events))
            const near = (actual: number, expected: number, label: string) =>
              assert.isAtMost(Math.abs(actual - expected), 1, `${label}: got ${actual}, expected ${expected}`)

            // Default and explicit drop on text-only display: contents fall back to the element with rendered bounds
            assert.strictEqual(events[0]!.target, "text-drop", JSON.stringify(events[0]))
            near(events[0]!.x, textBox.x + textBox.width / 2, "text-drop centre x")
            near(events[0]!.y, textBox.y + textBox.height / 2, "text-drop centre y")
            assert.strictEqual(events[1]!.target, "text-drop", JSON.stringify(events[1]))
            near(events[1]!.x, textBox.x + 8, "text-drop position x")
            near(events[1]!.y, textBox.y + 4, "text-drop position y")

            // Light-DOM child under display: contents receives drop at rendered centre and explicit offset
            assert.strictEqual(events[2]!.target, "drop-child", JSON.stringify(events[2]))
            near(events[2]!.x, 350, "drop-zone centre x")
            near(events[2]!.y, 190, "drop-zone centre y")
            assert.strictEqual(events[3]!.target, "drop-child", JSON.stringify(events[3]))
            near(events[3]!.x, 315, "drop-zone position x")
            near(events[3]!.y, 180, "drop-zone position y")

            // Shadow and slotted children under display: contents receive drop at rendered offsets
            assert.strictEqual(events[4]!.target, "shadow-child", JSON.stringify(events[4]))
            near(events[4]!.x, 170, "shadow-child position x")
            near(events[4]!.y, 260, "shadow-child position y")
            assert.strictEqual(events[5]!.target, "slotted-child", JSON.stringify(events[5]))
            near(events[5]!.x, 270, "slotted-child position x")
            near(events[5]!.y, 260, "slotted-child position y")

            // Synthetic drag from and to display: contents with default centres
            assert.strictEqual(events[6]!.kind, "dragstart", JSON.stringify(events[6]))
            near(events[6]!.x, 190, "synthetic dragstart centre x")
            near(events[6]!.y, 160, "synthetic dragstart centre y")
            assert.strictEqual(events[7]!.kind, "drop", JSON.stringify(events[7]))
            assert.strictEqual(events[7]!.target, "drop-child", JSON.stringify(events[7]))
            near(events[7]!.x, 350, "synthetic drop centre x")
            near(events[7]!.y, 190, "synthetic drop centre y")

            // Synthetic drag with explicit position and targetPosition
            assert.strictEqual(events[8]!.kind, "dragstart", JSON.stringify(events[8]))
            near(events[8]!.x, 162, "synthetic dragstart position x")
            near(events[8]!.y, 149, "synthetic dragstart position y")
            assert.strictEqual(events[9]!.kind, "drop", JSON.stringify(events[9]))
            assert.strictEqual(events[9]!.target, "drop-child", JSON.stringify(events[9]))
            near(events[9]!.x, 325, "synthetic drop targetPosition x")
            near(events[9]!.y, 175, "synthetic drop targetPosition y")

            // Synthetic drag onto text-only display: contents target falls back to target with rendered centre
            assert.strictEqual(events[10]!.kind, "dragstart", JSON.stringify(events[10]))
            near(events[10]!.x, 190, "synthetic dragstart to text x")
            near(events[10]!.y, 160, "synthetic dragstart to text y")
            assert.strictEqual(events[11]!.kind, "drop", JSON.stringify(events[11]))
            assert.strictEqual(events[11]!.target, "text-drop", JSON.stringify(events[11]))
            near(events[11]!.x, textBox.x + textBox.width / 2, "synthetic drop text-drop x")
            near(events[11]!.y, textBox.y + textBox.height / 2, "synthetic drop text-drop y")
          }))
        }), timeout)

      it.effect("clips display: contents viewport ratios through a child iframe", () =>
        Effect.gen(function*() {
          const url = yield* fixture(
            `<iframe style="position:absolute;top:3000px" srcdoc='<span id="go" style="display:contents">hello</span><span id="boxed">hello</span>'></iframe>`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(url, { waitUntil: "load" })
            const frame = page.frame(page.locator("iframe"))
            yield* frame.locator("#boxed").pipe(
              Expect.toBeInViewport({ inViewport: false }),
              Deadline.within("1 second")
            )
            yield* frame.locator("#go").pipe(Expect.toBeInViewport({ inViewport: false }), Deadline.within("1 second"))
          }))
        }), timeout)

      it.effect(
        "reports viewport ratio and match cardinality as typed expectation evidence",
        () =>
          Effect.gen(function*() {
            const url = yield* fixture(
              `<div class="box" style="width:100px;height:100px"></div><div class="box"></div>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(url, { waitUntil: "load" })
              // Keeps the engine's install out of the timed expectations
              yield* page.locator(".box:first-child").pipe(Expect.toBeInViewport())
              for (
                const [selector, options, observed] of [
                  ["#missing", {}, { matches: 0 }],
                  [".box", {}, { matches: 2 }],
                  [".box", { inViewport: false }, { matches: 2 }],
                  [".box:first-child", { inViewport: false }, { matches: 1, ratio: 1 }]
                ] as const
              ) {
                const error = yield* page.locator(selector).pipe(
                  Expect.toBeInViewport(options),
                  Deadline.within("300 millis"),
                  Effect.flip
                )
                assert(Expect.isExpectationFailed(error), String(error))
                assert.isTrue(error.history.some((entry) => JSON.stringify(entry.value) === JSON.stringify(observed)))
              }
            }))
          }),
        timeout
      )

      it.effect("retries viewport observation after replacing a match", () =>
        Effect.gen(function*() {
          const url = yield* fixture(
            `<div id="target" style="position:absolute;top:100000px;width:100px;height:100px"></div>
<button style="position:fixed" onclick="document.querySelector('#target').outerHTML='<div id=target style=width:100px;height:100px></div>'">Replace</button>`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(url)
            yield* Effect.all([
              page.locator("#target").pipe(Expect.toBeInViewport({ ratio: 1 })),
              page.getByRole("button").click()
            ], { concurrency: "unbounded" })
          }))
        }), timeout)

      it.effect("retries viewport observation after scrolling without a DOM mutation", () =>
        Effect.gen(function*() {
          const url = yield* fixture(
            `<div id="target" style="position:absolute;top:2000px;width:100px;height:100px"></div>
<button style="position:fixed" onclick="window.scrollTo(0,2000)">Scroll</button>`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(url)
            yield* Effect.all([
              page.locator("#target").pipe(Expect.toBeInViewport({ ratio: 1 })),
              page.getByRole("button").click()
            ], { concurrency: "unbounded" })
          }))
        }), timeout)

      it.effect("closes the page and its context with the scope", () =>
        Effect.gen(function*() {
          const scope = yield* Scope.make()
          const page = yield* Browser.newPage().pipe(Scope.provide(scope))
          const context = page.context
          assert.strictEqual((yield* page.status)._tag, "Open")
          yield* Scope.close(scope, Exit.void)
          const reason = yield* page.closed
          assert.strictEqual(reason._tag, "PageClosed")
          assert.strictEqual((yield* context.closed)._tag, "UserContextRemoved")
          assert.strictEqual((yield* page.status)._tag, "Closed")
        }), timeout)

      it.effect(
        "lists the default context first and a created context until it is removed",
        () =>
          Effect.gen(function*() {
            const browser = yield* Browser.Browser
            const scope = yield* Scope.make()
            const context = yield* Browser.newContext().pipe(Scope.provide(scope))
            const listed = yield* browser.contexts
            assert.strictEqual(listed[0], browser.defaultContext)
            assert.isTrue(listed.includes(context))
            yield* Scope.close(scope, Exit.void)
            yield* context.closed
            assert.isFalse((yield* browser.contexts).some((each) => each.id === context.id))
          }),
        timeout
      )

      it.effect("opens pages in a context one after another, each closed before the next", () =>
        Effect.scoped(
          Effect.gen(function*() {
            const url = yield* fixture(`<p id="out">ready</p>`)
            const context = yield* Browser.newContext()
            for (let index = 0; index < 3; index++) {
              const page = yield* context.newPage
              yield* page.goto(url, { waitUntil: "load" })
              assert.strictEqual(yield* page.locator("#out").readText, "ready")
              yield* page.close()
            }
          }).pipe(Deadline.within("20 seconds"))
        ), timeout)
    })
  })
