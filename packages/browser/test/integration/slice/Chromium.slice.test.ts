import { bindings } from "./bindings.ts"
import { locatorHandlers } from "./locatorHandlers.ts"
/**
 * The slices against Chromium, through the public layer: the pinned Chromium (`browsers.ts`), in the Nix
 * environment `pnpm test:integration` enters.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, layer } from "@effect/vitest"
import {
  Browser,
  Deadline,
  Dialog,
  DialogClose,
  Expect,
  LaunchProfile,
  Page,
  Route,
  StorageState,
  Url,
  type UserContext
} from "@usestrider/browser"
import { Chromium } from "@usestrider/browser/chromium"
import { Protocol } from "@usestrider/browser/protocol"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as FileSystem from "effect/FileSystem"
import * as Headers from "effect/http/Headers"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import { site } from "../adapter/harness.ts"
import { assertPinned, chromium } from "../browsers.ts"
import { anyFrame } from "./anyFrame.ts"
import { attaching, chromiumAttachable } from "./attaching.ts"
import { baseUrl } from "./baseUrl.ts"
import { childFrames } from "./childFrames.ts"
import { clientCertificates } from "./clientCertificates.ts"
import { contents } from "./contents.ts"
import { deadlines } from "./deadlines.ts"
import { declarations } from "./declarations.ts"
import { events } from "./events.ts"
import { fulfilledBodies } from "./fulfilledBodies.ts"
import { interaction } from "./interaction.ts"
import { interruptedNewPage } from "./interruptedNewPage.ts"
import { modules } from "./modules.ts"
import { navigationFailure } from "./navigationFailure.ts"
import { pendingNavigation } from "./pendingNavigation.ts"
import { recordings } from "./recordings.ts"
import { repeatedHeaders } from "./repeatedHeaders.ts"
import { requestBodies } from "./requestBodies.ts"
import { requestSizes } from "./requestSizes.ts"
import { requestTiming } from "./requestTiming.ts"
import { responseSecurityCases } from "./responseSecurity.ts"
import { responseStreams } from "./responseStreams.ts"
import { routeRestore } from "./routeRestore.ts"
import { screenshotBaselines } from "./screenshotBaselines.ts"
import { serviceWorkerBlocking } from "./serviceWorkerBlocking.ts"
import { serviceWorkers } from "./serviceWorkers.ts"
import { sharedContextChecks } from "./sharedContextChecks.ts"
import { slice } from "./slice.ts"
import { stalledNavigation } from "./stalledNavigation.ts"
import { stalledReadProbes } from "./stalledReadProbes.ts"
import { storageExport } from "./storageExport.ts"
import { storageReplacement } from "./storageReplacement.ts"
import { styleTags } from "./styleTags.ts"
import { tooling } from "./tooling.ts"
import { toolkit } from "./toolkit.ts"
import { webauthn } from "./webauthn.ts"
import { webSocketRestore } from "./webSocketRestore.ts"

const backend = Chromium.layer({ executablePath: chromium.executable }).pipe(Layer.provide(NodeServices.layer))
// For the suites with cases about the launched browser's own first tab, which Chromium opens only when asked
const windowed = Chromium.layer({ executablePath: chromium.executable, startupWindow: true }).pipe(
  Layer.provide(NodeServices.layer)
)

slice("Chromium", backend, (info) => assertPinned("Chromium", info.version, chromium.version))
events("Chromium", backend)
modules("Chromium", backend)
interaction("Chromium", backend)
anyFrame("Chromium", backend)
declarations("Chromium", windowed)
contents("Chromium", backend)
tooling("Chromium", backend)
recordings("Chromium", backend)
toolkit("Chromium", windowed)
deadlines("Chromium", backend)
interruptedNewPage("Chromium", backend)
attaching(
  "Chromium",
  windowed,
  Option.some(chromiumAttachable((endpoint) => Chromium.layerConnect(endpoint))),
  Option.some((userDataDir) =>
    Chromium.layer({ executablePath: chromium.executable, userDataDir, startupWindow: true }).pipe(
      Layer.provide(NodeServices.layer)
    )
  )
)

webauthn("Chromium", backend)

locatorHandlers("Chromium", backend)
requestBodies("Chromium", backend)
requestTiming("Chromium", backend)

storageExport("Chromium", windowed)
storageReplacement("Chromium", windowed)
requestSizes("Chromium", backend)
repeatedHeaders("Chromium", backend)
responseStreams("Chromium", backend)
fulfilledBodies("Chromium", backend)
sharedContextChecks("Chromium", backend)

stalledReadProbes("Chromium", backend)
styleTags("Chromium", backend)

routeRestore("Chromium", backend)
webSocketRestore("Chromium", backend)
bindings("Chromium", windowed)
clientCertificates("Chromium", backend)
screenshotBaselines("Chromium", backend)
responseSecurityCases("Chromium", backend)
serviceWorkers("Chromium", backend)
serviceWorkerBlocking("Chromium", backend)
baseUrl("Chromium", backend)
stalledNavigation("Chromium", backend)
childFrames("Chromium", backend)
pendingNavigation("Chromium", backend)

describe("Chromium reload with beforeunload", () => {
  layer(backend, { excludeTestServices: true, timeout: 60_000 })((it) => {
    it.effect("evaluates in the original document after dismissing beforeunload during reload", () =>
      Effect.scoped(Effect.gen(function*() {
        const { origin } = yield* site
        const page = yield* Browser.newPage()
        const html = `<button onclick="document.body.dataset.marker = 'edited'">Edit</button>
          <script>window.addEventListener("beforeunload", (event) => event.preventDefault())</script>`
        yield* page.goto(`${origin}/fixture?html=${encodeURIComponent(html)}`, { waitUntil: "load" })
        yield* page.getByRole("button", { name: "Edit" }).click()

        const prompts: Array<string> = []
        const staying = yield* Dialog.handle(page, (dialog) =>
          Effect.suspend(() => {
            prompts.push(dialog._tag)
            return Dialog.dismissAll(dialog)
          }))
        const reloaded = yield* page.reload().pipe(Deadline.within("2 seconds"), Effect.flip)
        assert(Page.isPageError(reloaded) && reloaded.reason._tag === "NavigationCanceled", String(reloaded))
        assert.strictEqual(reloaded.reason.why, "beforeunload")

        const marker = yield* page.evaluateInMainWorld(() => document.body.dataset.marker).pipe(
          Deadline.within("2 seconds")
        )
        assert.strictEqual(marker, "edited")
        yield* staying.handled.waitFor((count) => count === 1).pipe(Deadline.within("2 seconds"))
        assert.deepStrictEqual(prompts, ["BeforeUnload"])
      })))
  })
})

describe("Chromium history traversal with beforeunload", () => {
  layer(backend, { excludeTestServices: true, timeout: 60_000 })((it) => {
    it.effect("cancels back and forward when beforeunload is dismissed", () =>
      Effect.scoped(Effect.gen(function*() {
        const { origin } = yield* site
        const page = yield* Browser.newPage()
        const middle = `${origin}/fixture?html=${
          encodeURIComponent(
            `<button onclick="document.body.dataset.marker = 'edited';
            window.addEventListener('beforeunload', (event) => event.preventDefault())">Edit</button>`
          )
        }`
        yield* page.goto(`${origin}/fixture?html=first`)
        yield* page.goto(middle)
        yield* page.goto(`${origin}/fixture?html=last`)
        yield* page.back({ waitUntil: "load" })
        yield* page.getByRole("button", { name: "Edit" }).click()

        const staying = yield* Dialog.handle(page, Dialog.dismissAll)
        for (const traversal of [page.back(), page.forward()]) {
          const canceled = yield* traversal.pipe(Deadline.within("2 seconds"), Effect.flip)
          assert(Page.isPageError(canceled) && canceled.reason._tag === "NavigationCanceled", String(canceled))
          assert.strictEqual(canceled.reason.why, "beforeunload")
          const marker = yield* page.evaluateInMainWorld(() => document.body.dataset.marker).pipe(
            Deadline.within("2 seconds")
          )
          assert.strictEqual(marker, "edited")
        }
        yield* staying.handled.waitFor((count) => count === 2).pipe(Deadline.within("2 seconds"))
      })))
  })
})

describe("Chromium beforeunload shared by a reload and a later request", () => {
  /** A page whose reload is held by an open `beforeunload` prompt, which `dismiss` answers. */
  const heldReload = Effect.fnUntraced(function*(nextDecision?: "accept" | "hold") {
    const { origin } = yield* site
    const page = yield* Browser.newPage()
    const html = `<button onclick="document.body.dataset.marker = 'edited'">Edit</button>
      <script>window.addEventListener("beforeunload", (event) => event.preventDefault())</script>`
    yield* page.goto(`${origin}/fixture?html=${encodeURIComponent(html)}`, { waitUntil: "load" })
    yield* page.getByRole("button", { name: "Edit" }).click()
    const opened = yield* Deferred.make<void>()
    const dismiss = yield* Deferred.make<void>()
    const nextOpened = yield* Deferred.make<void>()
    const dismissNext = yield* Deferred.make<void>()
    const prompts: Array<string> = []
    yield* Dialog.handle(page, (dialog) =>
      Effect.gen(function*() {
        prompts.push(dialog._tag)
        if (prompts.length > 1 && nextDecision === "accept") return yield* Dialog.acceptAll(dialog)
        if (prompts.length > 1 && nextDecision === "hold") {
          yield* Deferred.succeed(nextOpened, undefined)
          yield* Deferred.await(dismissNext)
        } else {
          yield* Deferred.succeed(opened, undefined)
          yield* Deferred.await(dismiss)
        }
        return yield* Dialog.dismissAll(dialog)
      }))
    const reload = yield* page.reload().pipe(Deadline.within("2 seconds"), Effect.flip, Effect.forkChild)
    yield* Deferred.await(opened).pipe(Effect.timeout("2 seconds"))
    return { page, dismiss, nextOpened, dismissNext, prompts, reload, next: `${origin}/fixture?html=next` }
  })

  layer(backend, { excludeTestServices: true, timeout: 60_000 })((it) => {
    it.effect("cancels a navigation started while the reload's prompt was open", () =>
      Effect.scoped(Effect.gen(function*() {
        const { page, dismiss, next, prompts, reload } = yield* heldReload()
        const goto = yield* page.goto(next).pipe(Deadline.within("2 seconds"), Effect.flip, Effect.forkChild)
        // The later navigation has started once it replaces the reload
        const replaced = yield* Fiber.join(reload)
        assert(Page.isPageError(replaced) && replaced.reason._tag === "NavigationSuperseded", String(replaced))
        // Chromium holds the later navigation on the prompt already open, and drops it with the refusal
        yield* Deferred.succeed(dismiss, undefined)
        const refused = yield* Fiber.join(goto)
        assert(Page.isPageError(refused) && refused.reason._tag === "NavigationCanceled", String(refused))
        assert.strictEqual(refused.reason.why, "beforeunload")
        const marker = yield* page.evaluateInMainWorld(() => document.body.dataset.marker).pipe(
          Deadline.within("1 second")
        )
        assert.strictEqual(marker, "edited")
        assert.deepStrictEqual(prompts, ["BeforeUnload"])
      })))

    it.effect("refuses a page close sent as the reload's prompt is dismissed", () =>
      Effect.scoped(Effect.gen(function*() {
        const { page, dismiss, prompts } = yield* heldReload()
        const close = yield* page.close({ runBeforeUnload: true }).pipe(
          Deadline.within("2 seconds"),
          Effect.flip,
          Effect.forkChild
        )
        // Chromium can take the close after it closes the prompt and before the renderer's refusal arrives. It then
        // opens no prompt of the close's own.
        yield* Deferred.succeed(dismiss, undefined)
        const refused = yield* Fiber.join(close)
        assert(Page.isPageError(refused) && refused.reason._tag === "CloseCanceled", String(refused))
        assert.deepStrictEqual(prompts, ["BeforeUnload"])
      })))

    it.effect("closes by command when a second beforeunload is accepted after DialogClose", () =>
      Effect.scoped(Effect.gen(function*() {
        const { page, dismiss, prompts, reload } = yield* heldReload("accept")
        const closedPrompt = yield* DialogClose.next(page).pipe(Deadline.within("2 seconds"))
        yield* Deferred.succeed(dismiss, undefined)
        const refused = yield* closedPrompt
        assert.strictEqual(refused.outcome._tag, "Dismissed")
        // Chromium keeps the reload's attempt open until the renderer's refusal arrives, after the prompt closes, and
        // a close sent before then joins the refused attempt. The reload ends once the refusal is in.
        const canceled = yield* Fiber.join(reload)
        assert(Page.isPageError(canceled) && canceled.reason._tag === "NavigationCanceled", String(canceled))
        assert.strictEqual(canceled.reason.why, "beforeunload")

        yield* page.close({ runBeforeUnload: true, reason: "close after refused reload" }).pipe(
          Deadline.within("2 seconds")
        )
        const ended = yield* page.closed
        assert(ended._tag === "PageClosed")
        assert.strictEqual(ended.by, "command")
        assert.strictEqual(ended.reason, "close after refused reload")
        assert.deepStrictEqual(prompts, ["BeforeUnload", "BeforeUnload"])
      })))

    it.effect("refuses a replacement navigation at a second prompt and leaves the document usable", () =>
      Effect.scoped(Effect.gen(function*() {
        const { page, dismiss, next, nextOpened, dismissNext, prompts, reload } = yield* heldReload("hold")
        const closedPrompt = yield* DialogClose.next(page).pipe(Deadline.within("2 seconds"))
        yield* Deferred.succeed(dismiss, undefined)
        yield* closedPrompt
        // A navigation sent before the renderer's refusal arrives joins the refused reload and opens no prompt of its
        // own, so the next one waits for the reload to end.
        const canceled = yield* Fiber.join(reload)
        assert(Page.isPageError(canceled) && canceled.reason._tag === "NavigationCanceled", String(canceled))
        assert.strictEqual(canceled.reason.why, "beforeunload")

        const goto = yield* page.goto(next).pipe(Deadline.within("2 seconds"), Effect.flip, Effect.forkChild)
        yield* Deferred.await(nextOpened).pipe(Effect.timeout("2 seconds"))
        const replacement = yield* page.goto(`${next}-replacement`).pipe(
          Deadline.within("2 seconds"),
          Effect.flip,
          Effect.forkChild
        )
        const superseded = yield* Fiber.join(goto)
        assert(Page.isPageError(superseded) && superseded.reason._tag === "NavigationSuperseded", String(superseded))

        yield* Deferred.succeed(dismissNext, undefined)
        const refused = yield* Fiber.join(replacement)
        assert(Page.isPageError(refused) && refused.reason._tag === "NavigationCanceled", String(refused))
        assert.strictEqual(refused.reason.why, "beforeunload")
        const marker = yield* page.evaluateInMainWorld(() => document.body.dataset.marker).pipe(
          Deadline.within("1 second")
        )
        assert.strictEqual(marker, "edited")
        assert.deepStrictEqual(prompts, ["BeforeUnload", "BeforeUnload"])
      })))
  })
})

describe("Chromium response route buffering", () => {
  const heldCookie = (budget: number, held: number) =>
    Effect.scoped(Effect.gen(function*() {
      const { origin } = yield* site
      const page = yield* Browser.newPage()
      yield* page.goto(`${origin}/hello`)
      const entered = yield* Deferred.make<void>()
      yield* page.route(
        `${origin}/unended?route-cookie`,
        ({ response }) =>
          Deferred.succeed(entered, undefined).pipe(Effect.andThen(Route.continueWith({
            headers: Headers.set(response.headers, "set-cookie", "routed=1; Path=/")
          }))),
        { phase: "response" }
      ).pipe(Deadline.withDefaultBudget(budget))

      const firstChunk = yield* page.evaluateInMainWorld(async () => {
        const response = await fetch("/unended?route-cookie")
        const { value } = await response.body!.getReader().read()
        return value?.byteLength ?? 0
      }).pipe(Effect.forkChild)
      yield* Deferred.await(entered)
      // The server can finish the body only after the registered route's budget has expired.
      yield* Effect.sleep(held)
      // Chromium has begun reading the body for the route, so the page's request waits for the server to finish it
      assert.isUndefined(firstChunk.pollUnsafe())
      yield* page.evaluateInMainWorld(() => fetch("/end?route-cookie").then((r) => r.status))
      assert.isAbove(yield* Fiber.join(firstChunk), 0)
      assert.strictEqual(yield* page.evaluateInMainWorld(() => document.cookie), "")
    }))

  layer(backend, { excludeTestServices: true, timeout: 60_000 })((it) => {
    it.effect("does not apply a route's cookie after its body read exceeds the decision budget", () =>
      heldCookie(200, 400))
    it.effect("keeps a timed-out protocol body read inside the route budget", () =>
      // The protocol read expires first, while the same response remains paused with its body unfinished.
      heldCookie(850, 1000).pipe(Effect.provide(Layer.fresh(backend)), Protocol.withCommandTimeout("650 millis")))
  })
})

describe("Chromium error document reload", () => {
  layer(backend, { excludeTestServices: true, timeout: 60_000 })((it) => {
    it.effect("commits the response when reloading an empty HTTP 404", () =>
      Effect.scoped(Effect.gen(function*() {
        const { origin } = yield* site
        const page = yield* Browser.newPage()
        yield* page.goto(`${origin}/empty-status?status=404`)
        yield* page.pipe(Expect.toHaveURL("chrome-error://chromewebdata/"), Deadline.within("5 seconds"))

        const reloaded = yield* page.reload().pipe(Deadline.within("2 seconds"))
        assert(reloaded._tag === "Committed" && Option.isSome(reloaded.response), String(reloaded))
        assert.strictEqual(reloaded.response.value.status, 404)

        const nextUrl = `${origin}/fixture`
        yield* page.goto(nextUrl)
        const next = yield* page.reload({ bypassCache: true }).pipe(Deadline.within("2 seconds"))
        assert.strictEqual(next._tag, "Committed")
        yield* page.pipe(Expect.toHaveURL(nextUrl))
      })))

    it.effect("reports a navigation failure when reloading a failed load", () =>
      Effect.scoped(Effect.gen(function*() {
        const { origin } = yield* navigationFailure
        const page = yield* Browser.newPage()
        const failed = yield* page.goto(`${origin}/failed-load`).pipe(Effect.flip)
        assert(Page.isPageError(failed) && failed.reason._tag === "NavigationFailed", String(failed))
        // The failed request can settle before Chromium commits its error document.
        yield* page.pipe(Expect.toHaveURL("chrome-error://chromewebdata/"), Deadline.within("5 seconds"))

        const reloaded = yield* page.reload().pipe(Deadline.within("2 seconds"), Effect.flip)
        assert(Page.isPageError(reloaded) && reloaded.reason._tag === "NavigationFailed", String(reloaded))
        assert.strictEqual(reloaded.reason.netError, failed.reason.netError)
      })))
  })
})

// The stock profile leaves HttpsUpgrades on, which loads a public host's http: URL over HTTPS; a context route answers
// the https URL, so the restoring page lands on another origin without the network
describe("Chromium storage state on a stock profile's upgraded origin", () => {
  const stock = Chromium.layer({ executablePath: chromium.executable, profile: LaunchProfile.stock }).pipe(
    Layer.provide(NodeServices.layer)
  )
  layer(stock, { excludeTestServices: true, timeout: 60_000 })((it) => {
    it.effect("fails restoring a plain HTTP origin whose page loads at another origin", () =>
      Effect.scoped(Effect.gen(function*() {
        // Each with the https URL answered; the nested restore gets its own, since a failed restore leaves its
        // origin in the context's history, and the next restore would fail clearing it before reaching the partition
        const routed = Effect.gen(function*() {
          const context = yield* Browser.newContext({ storageStateTracking: true })
          yield* context.route(
            "https://example.com/**",
            () => Route.fulfill(HttpServerResponse.text("<!DOCTYPE html>", { contentType: "text/html" }))
          )
          return context
        })
        const restore = (
          context: UserContext.UserContext,
          partition: StorageState.StorageState["origins"][number]["partition"]
        ) =>
          context.setStorageState(
            new StorageState.StorageState({
              cookies: [],
              origins: [{
                origin: Url.Origin.make(partition._tag === "Unpartitioned" ? "http://example.com" : "http://localhost"),
                partition,
                localStorage: [["restored", Redacted.make("yes")]],
                indexedDb: []
              }]
            })
          ).pipe(Deadline.within("5 seconds"), Effect.flip)
        const context = yield* routed
        const flat = yield* restore(context, { _tag: "Unpartitioned" })
        assert(flat._tag === "UserContextError" && flat.reason._tag === "PartiallyApplied", String(flat))
        assert.include(flat.reason.hint, "http://example.com/__strider_storage_state__/")
        assert.include(flat.reason.hint, "loaded https://example.com/__strider_storage_state__/")
        const exported = yield* context.exportStorageState.pipe(Deadline.within("5 seconds"), Effect.flip)
        assert(exported._tag === "UserContextError" && exported.reason._tag === "BackendFailure", String(exported))
        assert.include(exported.reason.hint, "Reading http://example.com's storage failed")
        assert.include(exported.reason.hint, "loaded https://example.com/__strider_storage_state__/export/")
        // A partition's top frame fails as it loads, not at the deadline its never-loaded leaf would reach
        const nested = yield* restore(yield* routed, {
          _tag: "Partitioned",
          topLevelSite: Url.Site.make("http://example.com"),
          crossSiteAncestor: Option.some(true)
        })
        assert(nested._tag === "UserContextError" && nested.reason._tag === "PartiallyApplied", String(nested))
        assert.match(
          nested.reason.hint,
          /loaded https:\/\/example\.com\/__strider_storage_state__\/clear\/\d+\/ancestor\/0,/,
          nested.reason.hint
        )
      })))
  })
})

// A profile that saved balanced-mode HTTPS-First ("Always use secure connections") upgrades http: navigations apart
// from HttpsUpgrades, so the automation profile turns that mode off too
describe("Chromium http navigation on a userDataDir with balanced HTTPS-First mode saved", () => {
  const saved = Layer.unwrap(Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const userDataDir = yield* fs.makeTempDirectoryScoped({ prefix: "strider-https-first-" })
    yield* fs.makeDirectory(`${userDataDir}/Default`)
    yield* fs.writeFileString(`${userDataDir}/Default/Preferences`, `{"https_first_balanced_mode_enabled":true}`)
    return Chromium.layer({ executablePath: chromium.executable, profile: LaunchProfile.automation, userDataDir })
  })).pipe(Layer.provide(NodeServices.layer))
  layer(saved, { excludeTestServices: true, timeout: 60_000 })((it) => {
    it.effect("keeps a public host's http: navigation on HTTP", () =>
      Effect.scoped(Effect.gen(function*() {
        const context = yield* Browser.newContext()
        const routed: Array<string> = []
        for (const scheme of ["http", "https"]) {
          yield* context.route(`${scheme}://example.com/**`, () =>
            Effect.suspend(() => {
              routed.push(scheme)
              return Route.fulfill(HttpServerResponse.text("<!DOCTYPE html>", { contentType: "text/html" }))
            }))
        }
        const page = yield* context.newPage
        yield* page.goto("http://example.com/").pipe(Deadline.within("5 seconds"))
        assert.strictEqual(String(yield* page.url), "http://example.com/")
        assert.deepStrictEqual(routed, ["http"])
      })))
  })
})
