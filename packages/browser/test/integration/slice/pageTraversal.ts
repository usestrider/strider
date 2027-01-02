/** `history.back()` and `history.forward()` a page calls itself, restoring documents from the back/forward cache. */
import { assert } from "@effect/vitest"
import type { Page } from "@usestrider/browser"
import { Deadline, Dialog, PageNavigation } from "@usestrider/browser"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import { site } from "../adapter/harness.ts"
import { leaveFromPage } from "./leaveFromPage.ts"
import type * as SharedContext from "./sharedContext.ts"
import { newPage } from "./sharedContext.ts"

const timeout = 60_000

const fixtureUrl = (origin: string, html: string) => `${origin}/fixture?html=${encodeURIComponent(html)}`

export const pageTraversal = <R>(
  backend: string,
  it: ReturnType<typeof SharedContext.guard<R>>
) => {
  // Stock WebKit reports a traversal the page starts under the URL of the document it leaves
  if (backend === "WebKit") return

  const traverse = Effect.fnUntraced(function*(page: Page.Page, delta: -1 | 1) {
    const ended = yield* PageNavigation.next(page, { url: "**" })
    yield* page.evaluateInMainWorld((by) => {
      setTimeout(() => history.go(by))
    }, delta)
    return yield* ended
  })

  it.effect(
    "restores the document the page goes back and forward to itself, with its iframe and running worker",
    () =>
      Effect.scoped(Effect.gen(function*() {
        const { origin } = yield* site
        const page = yield* newPage
        const first = new URL(fixtureUrl(
          origin,
          "<iframe></iframe><script>window.kept = 1; new Worker(URL.createObjectURL(new Blob(['setInterval(Date, 1000)'])))</script>"
        )).href
        const second = new URL(fixtureUrl(origin, "<p>second</p>")).href
        yield* page.goto(first, { waitUntil: "load" })
        // A worker still starting as its page leaves may not be announced again with the restore
        yield* page.workers.waitFor((workers) => workers.length === 1)
        yield* leaveFromPage(page, second)

        assert.strictEqual((yield* traverse(page, -1))._tag, "Restored")
        assert.strictEqual(yield* page.url, first)
        assert.strictEqual(yield* page.evaluateInMainWorld(() => (window as any).kept), 1)
        assert.lengthOf((yield* page.frames).children, 1)
        assert.lengthOf(yield* page.workers, 1)

        assert.strictEqual((yield* traverse(page, 1))._tag, "Restored")
        assert.strictEqual(yield* page.url, second)
        assert.strictEqual(yield* page.evaluateInMainWorld(() => document.body.textContent), "second")
        assert.lengthOf((yield* page.frames).children, 0)
      })),
    timeout
  )

  for (const clock of [false, true]) {
    const withClock = clock ? ", under a page clock" : ""
    const install = (page: Page.Page) =>
      clock ? page.clock.install({ mode: "controlled", at: "2000-01-01T00:00:00Z" }) : Effect.void

    it.effect(
      `goes to about:blank from a loaded page${withClock}`,
      () =>
        Effect.scoped(Effect.gen(function*() {
          const { origin } = yield* site
          const page = yield* newPage
          yield* page.goto(fixtureUrl(origin, "<p>first</p>"), { waitUntil: "load" })
          yield* install(page)
          yield* page.goto("about:blank")
          assert.strictEqual(yield* page.url, "about:blank")
          assert.strictEqual(yield* page.evaluateInMainWorld(() => document.body.textContent), "")
        })),
      timeout
    )
  }

  // Chromium leaves a goto in flight, the page's history.back() doing nothing meanwhile. An evaluation that calls
  // history.back() itself there fails going back to an about:blank, which loads before the calling page can answer
  if (backend !== "Firefox") return

  for (const clock of [false, true]) {
    it.effect(
      `follows the page's own history.back() to an about:blank${clock ? ", under a page clock" : ""}`,
      () =>
        Effect.scoped(Effect.gen(function*() {
          const { origin } = yield* site
          const page = yield* newPage
          // A new tab's first about:blank is replaced, not kept in history
          yield* page.goto(fixtureUrl(origin, "<p>first</p>"), { waitUntil: "load" })
          yield* page.goto("about:blank")
          yield* leaveFromPage(page, fixtureUrl(origin, "<p>second</p>"))
          if (clock) yield* page.clock.install({ mode: "controlled", at: "2000-01-01T00:00:00Z" })
          const ended = yield* PageNavigation.next(page, { url: "**" })
          // No timer: one of an installed page clock's waits for the clock
          yield* page.evaluateInMainWorld(() => history.back())
          const navigation = yield* ended
          assert.strictEqual(navigation._tag, "Restored")
          assert.strictEqual(yield* page.url, "about:blank")
          assert.strictEqual(yield* page.evaluateInMainWorld(() => document.body.textContent), "")
        })),
      timeout
    )
  }

  it.effect(
    "follows history.back() to an about:blank from a page restored while the page left was still loading",
    () =>
      Effect.scoped(Effect.gen(function*() {
        const { origin } = yield* site
        const page = yield* newPage
        const middle = fixtureUrl(origin, "<p>middle</p>")
        const pending = `${origin}/pending-page`
        yield* page.goto(fixtureUrl(origin, "<p>first</p>"), { waitUntil: "load" })
        yield* page.goto("about:blank")
        yield* leaveFromPage(page, middle)
        // The page leaves itself, as a page a command leaves may be loaded again (`leaveFromPage.ts`)
        yield* page.evaluateInMainWorld((to) => {
          setTimeout(() => {
            location.href = to
          })
        }, pending)
        yield* page.url.waitFor((url) => url === pending)
        // Firefox announces no start of this restore
        yield* page.back()
        assert.strictEqual(yield* page.url, middle)

        const ended = yield* PageNavigation.next(page, { url: "**" })
        yield* page.evaluateInMainWorld(() => history.back())
        assert.strictEqual((yield* ended)._tag, "Restored")
        assert.strictEqual(yield* page.url, "about:blank")
      })),
    timeout
  )

  it.effect(
    "commits a new about:blank a page's inline script sets location.href to",
    () =>
      Effect.scoped(Effect.gen(function*() {
        const { origin } = yield* site
        const page = yield* newPage
        yield* page.goto(fixtureUrl(origin, "<p>first</p>"), { waitUntil: "load" })
        const ended = yield* PageNavigation.next(page, { url: "about:blank" })
        // Not waiting for that page's load, which it may leave first
        yield* page.evaluateInMainWorld((to) => {
          setTimeout(() => {
            location.href = to
          })
        }, fixtureUrl(origin, "<script>location.href = 'about:blank'</script>"))
        assert.strictEqual((yield* ended)._tag, "Committed")
        assert.strictEqual(yield* page.url, "about:blank")
      })),
    timeout
  )

  it.effect(
    "follows history.back() when the page sets location.href in the same turn",
    () =>
      Effect.scoped(Effect.gen(function*() {
        const { origin, requested } = yield* site
        const page = yield* newPage
        const first = `${origin}/hello`
        yield* page.goto(first, { waitUntil: "load" })
        yield* page.evaluateInMainWorld(() => {
          addEventListener("pageshow", (event) => {
            if (event.persisted) void fetch("/shown")
          })
        })
        yield* leaveFromPage(page, `${origin}/child`)
        yield* page.evaluateInMainWorld(() => {
          setTimeout(() => {
            history.back()
            location.href = "/landed"
          })
        })
        // The server sees the cached document running again even if Firefox reports no commit.
        yield* requested("/shown").pipe(Effect.timeout("5 seconds"))
        yield* page.url.waitFor((url) => url === first).pipe(Deadline.within("5 seconds"))
        assert.strictEqual(yield* page.evaluate(() => location.href), first)
      })),
    timeout
  )

  it.effect(
    "supersedes a goto the page's own history.back() overtakes",
    () =>
      Effect.scoped(Effect.gen(function*() {
        const { origin } = yield* site
        const page = yield* newPage
        const first = new URL(fixtureUrl(origin, "<p>first</p>")).href
        const second = new URL(fixtureUrl(origin, "<p>second</p>")).href
        yield* page.goto(first, { waitUntil: "load" })
        yield* leaveFromPage(page, second)
        // The server never answers, so the page goes back with the goto still in flight
        const restored = yield* PageNavigation.next(page, { url: first })
        yield* page.evaluateInMainWorld(() => {
          setTimeout(() => history.back(), 500)
        })
        const failed = yield* Effect.flip(page.goto(`${origin}/stalled?overtaken`))
        assert(failed._tag === "PageError", String(failed))
        assert.strictEqual(failed.reason._tag, "NavigationSuperseded", String(failed))
        assert.strictEqual((yield* restored)._tag, "Restored")
        assert.strictEqual(yield* page.url, first)
        assert.strictEqual(yield* page.evaluateInMainWorld(() => document.body.textContent), "first")
      })),
    timeout
  )

  it.effect(
    "follows the page's own history.back() that overtook a goto which reached its deadline at an alert",
    () =>
      Effect.scoped(Effect.gen(function*() {
        const { origin } = yield* site
        const page = yield* newPage
        const first = new URL(fixtureUrl(
          origin,
          "<p>first</p><script>addEventListener('pageshow', (event) => { if (event.persisted) alert('back') })</script>"
        )).href
        yield* page.goto(first, { waitUntil: "load" })
        yield* leaveFromPage(page, fixtureUrl(origin, "<p>second</p>"))
        const asked = yield* Deferred.make<void>()
        const accept = yield* Deferred.make<void>()
        yield* Dialog.handle(page, (dialog) =>
          Deferred.succeed(asked, undefined).pipe(
            Effect.andThen(Deferred.await(accept)),
            Effect.andThen(Dialog.acceptAll(dialog))
          ))
        yield* page.evaluateInMainWorld(() => {
          setTimeout(() => history.back(), 500)
        })
        const failed = yield* Effect.flip(page.goto(`${origin}/stalled?alerted`).pipe(Deadline.within("3 seconds")))
        assert(failed._tag === "Timeout", String(failed))
        yield* Deferred.await(asked)
        yield* Deferred.succeed(accept, undefined)
        yield* page.url.waitFor((url) => url === first).pipe(Deadline.within("5 seconds"))
        assert.strictEqual(yield* page.evaluate(() => location.href), first)
        assert.strictEqual(yield* page.evaluateInMainWorld(() => location.href), first)
      })),
    timeout
  )
}
