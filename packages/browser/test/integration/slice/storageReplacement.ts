/**
 * Existing-context storage replacement, including closed origins and pre-mutation refusals, and a cookie with an empty
 * name, each in a context of its own.
 */
import { assert, describe, layer } from "@effect/vitest"
import { Browser, Capability, CookieJar, Expect, Route, StorageState, Url, type UserContext } from "@usestrider/browser"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import type * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import { vi } from "vitest"
import * as Handles from "../../../src/internal/handles.ts"
import { clearOrigin } from "../../../src/internal/storageState.ts"
import { site } from "../adapter/harness.ts"
import { supports } from "./capabilities.ts"

const empty = new StorageState.StorageState({ cookies: [], origins: [] })
const replace = (context: UserContext.UserContext, state: StorageState.StorageState) => context.setStorageState(state)
const tracked = () => Browser.newContext({ storageStateTracking: true })

export const storageReplacement = (name: string, backend: Layer.Layer<Browser.Browser, unknown>) =>
  describe(`${name} storage replacement`, () => {
    layer(backend, { excludeTestServices: true, timeout: 60000 })((it) => {
      it.effect(
        "replaces closed origins, partitions and database schemas while preserving live pages",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { origin, crossSite } = yield* site
            const context = yield* tracked()
            const page = yield* context.newPage
            const widget = `${crossSite}/fixture?html=${
              encodeURIComponent("<pre>seeded</pre><script>localStorage.setItem(\"old-frame\", \"1\")</script>")
            }`
            yield* page.goto(`${origin}/fixture?html=${encodeURIComponent(`<iframe src="${widget}"></iframe>`)}`, {
              waitUntil: "load"
            })
            yield* page.evaluateInMainWorld(async () => {
              document.cookie = "old=1; path=/"
              localStorage.setItem("old", "1")
              const request = indexedDB.open("app", 4)
              request.onupgradeneeded = () => request.result.createObjectStore("old-store")
              await new Promise<void>((resolve, reject) => {
                request.onsuccess = () => {
                  request.result.close()
                  resolve()
                }
                request.onerror = () => reject(request.error)
              })
            })
            yield* page.frame(page.locator("iframe")).getByText("seeded").pipe(Expect.toBeVisible)
            const saved = yield* context.exportStorageState
            assert.isTrue(saved.origins.some((entry) => entry.partition._tag === "Partitioned"))
            const target = new StorageState.StorageState({
              cookies: [],
              origins: saved.origins.filter((entry) => entry.origin === origin).map((entry) => ({
                ...entry,
                localStorage: [["new", Redacted.make("2")]],
                indexedDb: [{
                  name: "app",
                  version: 1,
                  stores: [{
                    name: "new-store",
                    keyPath: Option.none(),
                    autoIncrement: false,
                    indexes: [],
                    records: []
                  }]
                }]
              }))
            })
            yield* page.close()
            const live = yield* context.newPage
            yield* live.goto(origin, { waitUntil: "load" })
            yield* live.evaluateInMainWorld(() => {
              sessionStorage.setItem("session", "kept")
              ;(globalThis as any).sentinel = 42
            })
            const before = yield* live.url
            yield* replace(context, target)
            assert.equal(yield* live.url, before)
            assert.deepEqual(
              yield* live.evaluateInMainWorld(
                () => [
                  localStorage.getItem("old"),
                  localStorage.getItem("new"),
                  sessionStorage.getItem("session"),
                  (globalThis as any).sentinel
                ]
              ),
              [null, "2", "kept", 42]
            )
            assert.lengthOf(yield* context.cookies.list, 0)
            const after = yield* context.exportStorageState
            assert.deepEqual(
              after.origins[0]!.indexedDb.map((db) => [db.name, db.version, db.stores.map((s) => s.name)]),
              [["app", 1, ["new-store"]]]
            )
            const frameRead = `${crossSite}/fixture?html=${
              encodeURIComponent(
                "<pre id=\"out\"></pre><script>document.querySelector(\"#out\").textContent = localStorage.getItem(\"old-frame\") ?? \"empty\"</script>"
              )
            }`
            yield* live.goto(`${origin}/fixture?html=${encodeURIComponent(`<iframe src="${frameRead}"></iframe>`)}`)
            yield* live.frame(live.locator("iframe")).locator("#out").pipe(Expect.toHaveText("empty"))
            yield* replace(context, empty)
            assert.lengthOf(yield* context.pages, 1)
          })),
        60000
      )
      it.effect(
        "clears nested cross-site ancestor history before restoring first-party aliases",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { origin, crossSite } = yield* site
            const fixture = (origin: string, html: string) => `${origin}/fixture?html=${encodeURIComponent(html)}`
            const context = yield* tracked()
            const page = yield* context.newPage
            const nested = (write: boolean) =>
              fixture(
                origin,
                `<pre id="value"></pre><script>${
                  write ? "localStorage.setItem(\"nested-only\", \"old\");" : ""
                }document.querySelector("#value").textContent = localStorage.getItem("nested-only") ?? "empty"</script>`
              )
            const top = (write: boolean) =>
              fixture(
                origin,
                `<iframe id="outer" src="${
                  fixture(crossSite, `<iframe id="inner" src="${nested(write)}"></iframe>`)
                }"></iframe>`
              )
            yield* page.goto(top(true))
            const outer = page.frame(page.locator("#outer"))
            yield* outer.frame(outer.locator("#inner")).locator("#value").pipe(Expect.toHaveText("old"))
            yield* page.goto(origin, { waitUntil: "load" })
            yield* context.setStorageState(
              new StorageState.StorageState({
                cookies: [],
                origins: [{
                  origin: Url.Origin.make(origin),
                  partition: { _tag: "Unpartitioned" },
                  localStorage: [["restored", Redacted.make("yes")]],
                  indexedDb: []
                }]
              })
            )
            assert.equal(yield* page.evaluateInMainWorld(() => localStorage.getItem("restored")), "yes")
            yield* page.goto(top(false))
            yield* outer.frame(outer.locator("#inner")).locator("#value").pipe(Expect.toHaveText("empty"))
          })),
        60000
      )
      it.effect(
        "refuses unreproducible incoming partitions without clearing cookies",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const context = yield* tracked()
            const { runtime } = Handles.target(context).behind
            const clear = vi.spyOn(runtime.model.adapter, "clearCookies")
            yield* Effect.addFinalizer(() => Effect.sync(() => clear.mockRestore()))
            const error = yield* context.setStorageState(
              new StorageState.StorageState({
                cookies: [],
                origins: [{
                  origin: Url.Origin.make("http://example.com"),
                  partition: {
                    _tag: "Partitioned",
                    topLevelSite: Url.Site.make("http://localhost"),
                    crossSiteAncestor: Option.some(false)
                  },
                  localStorage: [],
                  indexedDb: []
                }]
              })
            ).pipe(Effect.flip)
            if (error._tag !== "UserContextError") return yield* Effect.die(error)
            assert.equal(error.reason._tag, "Unsupported")
            assert.equal(clear.mock.calls.length, 0)
            const nonHttp = yield* context.setStorageState(
              new StorageState.StorageState({
                cookies: [],
                origins: [{
                  origin: Url.Origin.make("ftp://example.com"),
                  partition: { _tag: "Unpartitioned" },
                  localStorage: [],
                  indexedDb: []
                }]
              })
            ).pipe(Effect.flip)
            if (nonHttp._tag !== "UserContextError") return yield* Effect.die(nonHttp)
            assert.equal(nonHttp.reason._tag, "Unsupported")
            const ambiguous = yield* context.setStorageState(
              new StorageState.StorageState({
                cookies: [],
                origins: [{
                  // On a loopback host, which Chromium doesn't upgrade to HTTPS as it loads the restoring page
                  origin: Url.Origin.make("http://127.0.0.1"),
                  partition: {
                    _tag: "Partitioned",
                    topLevelSite: Url.Site.make("http://127.0.0.1"),
                    crossSiteAncestor: Option.some(true)
                  },
                  localStorage: [],
                  indexedDb: []
                }]
              })
            ).pipe(Effect.exit)
            // Where the browser keys a same-site frame's storage by a cross-site ancestor, any one reaches it
            assert.equal(
              Exit.isFailure(ambiguous),
              !(yield* supports("storageState.partitioned.crossSiteAncestor")),
              "An incoming same-site partition is restored only where the browser keys one"
            )
            const cleared = clear.mock.calls.length
            const mismatched = yield* context.setStorageState(
              new StorageState.StorageState({
                cookies: [],
                origins: [{
                  origin: Url.Origin.make("http://other.invalid"),
                  topLevelOrigin: Url.Origin.make("http://example.com"),
                  partition: {
                    _tag: "Partitioned",
                    topLevelSite: Url.Site.make("http://localhost"),
                    crossSiteAncestor: Option.some(true)
                  },
                  localStorage: [],
                  indexedDb: []
                }]
              })
            ).pipe(Effect.exit)
            assert.isTrue(Exit.isFailure(mismatched))
            assert.equal(clear.mock.calls.length, cleared)
            assert.lengthOf(yield* context.pages, 0)
          })),
        60000
      )
      it.effect(
        "refuses history whose storage partition has an opaque ancestor",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const context = yield* tracked()
            const page = yield* context.newPage
            yield* page.route(
              "http://example.com/opaque-child",
              () => Route.fulfill(HttpServerResponse.text("<p>loaded</p>", { contentType: "text/html" }))
            )
            yield* page.goto(
              `data:text/html,${encodeURIComponent("<iframe src=\"http://example.com/opaque-child\"></iframe>")}`
            )
            yield* page.frame(page.locator("iframe")).getByText("loaded").pipe(Expect.toBeVisible)
            const { runtime } = Handles.page(page)
            const clear = vi.spyOn(runtime.model.adapter, "clearCookies")
            yield* Effect.addFinalizer(() => Effect.sync(() => clear.mockRestore()))
            const error = yield* context.setStorageState(empty).pipe(Effect.flip)
            if (error._tag !== "UserContextError") return yield* Effect.die(error)
            assert.equal(error.reason._tag, "Unsupported")
            assert.equal(clear.mock.calls.length, 0)
            yield* page.close()
            if (yield* supports("storageState.closedOpaqueHistory")) {
              yield* context.setStorageState(empty)
            } else {
              const closedError = yield* context.setStorageState(empty).pipe(Effect.flip)
              assert(closedError._tag === "UserContextError" && closedError.reason._tag === "Unsupported")
              assert.equal(clear.mock.calls.length, 0)
            }
          })),
        60000
      )
      it.effect(
        "sets a cookie with an empty name, sends it as its value alone, and removes it by its empty name",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { origin, served } = yield* site
            const context = yield* tracked()
            yield* context.cookies.set({ name: "named", value: "1", scope: { url: origin } })
            const set = context.cookies.set({ name: "", value: "unnamed", scope: { url: origin } })
            if (!(yield* supports("cookies.nameless"))) {
              const error = yield* Effect.flip(set)
              assert(error._tag === "CookieJarError")
              const unsupported = { _tag: "Unsupported", capability: "cookies.nameless" } as const
              assert.include(error.reason, unsupported)
              const page = yield* context.newPage
              yield* page.goto(origin, { waitUntil: "load" })
              const [named] = yield* context.cookies.list
              assert.equal(named?.name, "named")
              assert.isDefined(named)
              const state = new StorageState.StorageState({
                cookies: [
                  new CookieJar.Cookie({ ...named, value: Redacted.make("replacement") }),
                  new CookieJar.Cookie({ ...named, name: CookieJar.Name.make(""), value: Redacted.make("unnamed") })
                ],
                origins: []
              })
              const replacement = yield* Effect.flip(replace(context, state))
              assert(replacement._tag === "UserContextError")
              assert.include(replacement.reason, unsupported)
              const creation = yield* Effect.flip(Effect.scoped(Browser.newContext({ storageState: state })))
              assert(creation._tag === "UserContextError")
              assert.include(creation.reason, unsupported)
              assert.deepStrictEqual(yield* context.cookies.list, [named])
              assert.strictEqual(yield* page.evaluateInMainWorld(() => document.cookie), "named=1")
              return
            }
            yield* set
            const page = yield* context.newPage
            const path = "/fixture?html=nameless"
            yield* page.goto(`${origin}${path}`, { waitUntil: "load" })
            const sent = served.find((request) => request.path === path)?.headers.cookie
            assert.deepStrictEqual(sent?.split("; ").sort(), ["named=1", "unnamed"])
            const read = yield* page.evaluateInMainWorld(() => document.cookie)
            assert.deepStrictEqual(read.split("; ").sort(), ["named=1", "unnamed"])
            assert.deepStrictEqual(
              (yield* context.cookies.list).map((cookie) => [cookie.name, Redacted.value(cookie.value)]).sort(),
              [["", "unnamed"], ["named", "1"]]
            )
            yield* context.cookies.remove({ name: "" })
            assert.deepStrictEqual((yield* context.cookies.list).map((cookie) => cookie.name), ["named"])
            assert.strictEqual(yield* page.evaluateInMainWorld(() => document.cookie), "named=1")
          })),
        60000
      )
      it.effect(
        "refuses a cookie that is SameSite=None or partitioned without Secure, or breaks the __Secure- or __Host- name rules, and lists nothing",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const context = yield* Browser.newContext()
            const page = yield* context.newPage
            const url = "https://probe.test"
            const refused: ReadonlyArray<CookieJar.Input> = [
              { name: "cross", value: "1", scope: { url }, sameSite: "none", secure: false },
              { name: "__Secure-plain", value: "1", scope: { url }, secure: false },
              { name: "__secure-lower", value: "1", scope: { url }, secure: false },
              { name: "__Host-plain", value: "1", scope: { url }, secure: false },
              { name: "__host-lower", value: "1", scope: { url }, secure: false },
              { name: "__Host-wide", value: "1", scope: { domain: ".probe.test", path: "/" }, secure: true },
              { name: "__Host-deep", value: "1", scope: { domain: "probe.test", path: "/sub" }, secure: true },
              // A URL scope's default path is the URL's directory, here /sub
              { name: "__Host-dir", value: "1", scope: { url: `${url}/sub/page` }, secure: true },
              {
                name: "chip",
                value: "1",
                scope: { url },
                secure: false,
                sameSite: "lax",
                partitionKey: {
                  _tag: "Partitioned",
                  topLevelSite: Url.Site.make(url),
                  crossSiteAncestor: Option.some(false)
                }
              }
            ]
            for (const input of refused) {
              const set = yield* Effect.exit(context.cookies.set(input))
              assert(Exit.isFailure(set), `set ${input.name} succeeded`)
              const error = Exit.findErrorOption(set)
              assert(
                Option.isSome(error) && error.value._tag === "CookieJarError" &&
                  error.value.reason._tag === "InvalidInput",
                `${input.name}: ${String(set)}`
              )
            }
            // A secure __Host- cookie with a domain scope without a leading dot is host-only, so it's kept
            yield* context.cookies.set({
              name: "__Host-kept",
              value: "1",
              scope: { domain: "probe.test", path: "/" },
              secure: true
            })
            // WebKit lists only the cookies its open pages were sent
            yield* page.route(
              `${url}/**`,
              () => Route.fulfill(HttpServerResponse.text("<p>probe</p>", { contentType: "text/html" }))
            )
            yield* page.goto(`${url}/sub/x`, { waitUntil: "load" })
            assert.deepStrictEqual((yield* context.cookies.list).map((cookie) => cookie.name), ["__Host-kept"])
            assert.strictEqual(yield* page.evaluateInMainWorld(() => document.cookie), "__Host-kept=1")
          })),
        60000
      )
      it.effect(
        "refuses a state with a cookie that breaks SameSite=None, prefix, or partition rules before changing the context",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { origin } = yield* site
            const context = yield* tracked()
            yield* context.cookies.set({ name: "kept", value: "1", scope: { url: origin } })
            const host = new URL(origin).hostname
            const cookie = (fields: Partial<ConstructorParameters<typeof CookieJar.Cookie>[0]>) =>
              new CookieJar.Cookie({
                name: CookieJar.Name.make("cross"),
                value: Redacted.make("1"),
                domain: CookieJar.Domain.make(host),
                path: "/",
                expires: Option.none(),
                httpOnly: false,
                secure: false,
                sameSite: Option.none(),
                partitionKey: { _tag: "Unpartitioned" },
                priority: Option.none(),
                ...fields
              })
            const refused = [
              cookie({ sameSite: Option.some("none") }),
              cookie({ name: CookieJar.Name.make("__Secure-plain") }),
              cookie({ name: CookieJar.Name.make("__secure-lower") }),
              cookie({ name: CookieJar.Name.make("__Host-plain") }),
              cookie({
                name: CookieJar.Name.make("__Host-wide"),
                domain: CookieJar.Domain.make(`.${host}`),
                secure: true
              }),
              cookie({ name: CookieJar.Name.make("__Host-deep"), path: "/sub", secure: true }),
              cookie({
                name: CookieJar.Name.make("chip"),
                partitionKey: {
                  _tag: "Partitioned",
                  topLevelSite: Url.Site.make(`${new URL(origin).protocol}//${host}`),
                  crossSiteAncestor: Option.some(false)
                }
              })
            ]
            for (const refusedCookie of refused) {
              const state = new StorageState.StorageState({ cookies: [refusedCookie], origins: [] })
              const error = yield* Effect.flip(replace(context, state))
              assert(
                error._tag === "UserContextError" && error.reason._tag === "InvalidInput",
                `${refusedCookie.name}: ${String(error)}`
              )
              const creation = yield* Effect.flip(Effect.scoped(Browser.newContext({ storageState: state })))
              assert(
                creation._tag === "UserContextError" && creation.reason._tag === "InvalidInput",
                `${refusedCookie.name}: ${String(creation)}`
              )
            }
            // WebKit lists only the cookies its open pages were sent
            const page = yield* context.newPage
            yield* page.goto(origin, { waitUntil: "load" })
            assert.deepStrictEqual((yield* context.cookies.list).map((cookie) => cookie.name), ["kept"])
          })),
        60000
      )
      it.effect(
        "clears initial imported state without changing an untracked sibling context",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { origin } = yield* site
            const sibling = yield* Browser.newContext()
            const page = yield* sibling.newPage
            yield* page.goto(origin, { waitUntil: "load" })
            yield* page.evaluateInMainWorld(() => {
              localStorage.setItem("initial", "kept")
              document.cookie = "initial=kept; path=/"
            })
            const state = yield* sibling.exportStorageState
            const imported = yield* Browser.newContext({ storageStateTracking: true, storageState: state })
            yield* imported.cookies.set({
              name: "hidden",
              value: "secret",
              scope: { domain: "unvisited.example", path: "/private" },
              httpOnly: true
            })
            yield* imported.setStorageState(empty)
            const live = yield* imported.newPage
            yield* live.goto(origin, { waitUntil: "load" })
            assert.isNull(yield* live.evaluateInMainWorld(() => localStorage.getItem("initial")))
            assert.lengthOf(yield* imported.cookies.list, 0)
            yield* live.route("http://unvisited.example/private/**", () =>
              Route.fulfill(HttpServerResponse.text("<!DOCTYPE html>", { contentType: "text/html" })))
            yield* live.goto("http://unvisited.example/private/check", { waitUntil: "load" })
            assert.lengthOf(yield* imported.cookies.list, 0)
            assert.equal(
              yield* page.evaluateInMainWorld(() =>
                localStorage.getItem("initial")
              ),
              "kept"
            )
            assert.lengthOf(yield* sibling.cookies.list, 1)
          })),
        60000
      )
      it.effect(
        "refuses untracked contexts and held authenticators before mutation",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { origin } = yield* site
            const browser = yield* Browser.Browser
            const defaults = yield* browser.defaultContext.pages
            const borrowed = yield* defaults[0]!.control
            const denied = yield* borrowed.context.setStorageState(empty).pipe(Effect.flip)
            if (denied._tag !== "UserContextError") return yield* Effect.die(denied)
            assert.equal(denied.reason._tag, "NotPermitted")
            const untracked = yield* Browser.newContext()
            const page = yield* untracked.newPage
            yield* page.goto(origin, { waitUntil: "load" })
            yield* page.evaluateInMainWorld(() => localStorage.setItem("kept", "1"))
            const failure = yield* replace(untracked, empty).pipe(Effect.flip)
            assert.equal(failure._tag, "UserContextError")
            if (failure._tag !== "UserContextError") return yield* Effect.die(failure)
            assert.equal(failure.reason._tag, "NotPermitted")
            assert.equal(yield* page.evaluateInMainWorld(() => localStorage.getItem("kept")), "1")
            if (!(yield* supports("capability.virtualAuthenticator"))) return
            const context = yield* tracked()
            const live = yield* context.newPage
            yield* live.goto(origin, { waitUntil: "load" })
            yield* live.evaluateInMainWorld(() => localStorage.setItem("held", "1"))
            yield* Effect.scoped(Effect.gen(function*() {
              yield* live.capability(Capability.VirtualAuthenticator)
              const error = yield* replace(context, empty).pipe(Effect.flip)
              if (error._tag !== "UserContextError") return yield* Effect.die(error)
              assert.equal(error.reason._tag, "NotPermitted")
              assert.equal(yield* live.evaluateInMainWorld(() => localStorage.getItem("held")), "1")
            }))
            yield* replace(context, empty)
            assert.isNull(yield* live.evaluateInMainWorld(() => localStorage.getItem("held")))
          })),
        60000
      )
      it.effect(
        "cleans temporary pages and routes after interruption and releases the replacement reservation",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { origin } = yield* site
            const context = yield* tracked()
            const page = yield* context.newPage
            yield* page.goto(origin)
            const { runtime, entry } = Handles.page(page)
            const adapter = runtime.model.adapter
            const original = adapter.evaluate
            const entered = yield* Deferred.make<void>()
            const hook = vi.spyOn(adapter, "evaluate").mockImplementation((realm, options) =>
              options.functionDeclaration === clearOrigin.toString()
                ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
                : original(realm, options)
            )
            yield* Effect.addFinalizer(() => Effect.sync(() => hook.mockRestore()))
            const pending = yield* context.setStorageState(empty).pipe(Effect.forkChild)
            yield* Deferred.await(entered)
            const busy = yield* context.setStorageState(empty).pipe(Effect.flip)
            if (busy._tag !== "UserContextError") return yield* Effect.die(busy)
            assert.equal(busy.reason._tag, "NotPermitted")
            if (yield* supports("capability.virtualAuthenticator")) {
              const acquired = yield* Effect.scoped(page.capability(Capability.VirtualAuthenticator)).pipe(Effect.flip)
              if (acquired._tag !== "CapabilityError") return yield* Effect.die(acquired)
              assert.equal(acquired.reason._tag, "NotPermitted")
            }
            yield* Fiber.interrupt(pending)
            assert.lengthOf(yield* context.pages, 1)
            assert.lengthOf((yield* entry.contextEntry.state.get).routes, 0)
            hook.mockRestore()
            yield* context.setStorageState(empty)
            assert.lengthOf(yield* context.pages, 1)
          })),
        60000
      )
      it.effect(
        "reports blocked database deletion as partial failure and cleans up temporary resources",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { origin } = yield* site
            const context = yield* tracked()
            const page = yield* context.newPage
            yield* page.goto(origin, { waitUntil: "load" })
            yield* page.evaluateInMainWorld(() => {
              document.cookie = "blocker=kept; path=/"
              localStorage.setItem("blocker", "kept")
            })
            yield* page.evaluateInMainWorld(async () => {
              const open = indexedDB.open("held", 1)
              await new Promise<void>((resolve, reject) => {
                open.onsuccess = () => {
                  ;(globalThis as any).held = open.result
                  resolve()
                }
                open.onerror = () => reject(open.error)
              })
            })
            const error = yield* replace(context, empty).pipe(Effect.flip)
            assert.equal(error._tag, "UserContextError")
            if (error._tag !== "UserContextError") return yield* Effect.die(error)
            assert.equal(error.reason._tag, "PartiallyApplied")
            if (error.reason._tag !== "PartiallyApplied") return yield* Effect.die(error)
            assert.include(error.reason.message, "partial")
            assert.lengthOf(yield* context.pages, 1)
            const surviving = yield* page.evaluateInMainWorld(() => ({
              cookie: document.cookie,
              localStorage: localStorage.getItem("blocker")
            }))
            // Close the blocker before asserting so a failing regression still releases the live handle.
            yield* page.evaluateInMainWorld(() => (globalThis as any).held.close())
            assert.deepEqual(surviving, { cookie: "blocker=kept", localStorage: "kept" })
            // A subsequent request is ordered after the possibly still-pending deletion.
            const version = yield* page.evaluateInMainWorld(() =>
              new Promise<number>((resolve, reject) => {
                const open = indexedDB.open("held")
                let old = -1
                open.onupgradeneeded = (event) => {
                  old = event.oldVersion
                }
                open.onsuccess = () => {
                  open.result.close()
                  resolve(old)
                }
                open.onerror = () => reject(open.error)
              })
            )
            assert.include([-1, 0], version)
            yield* replace(context, empty)
            assert.lengthOf(yield* context.pages, 1)
          })),
        60000
      )
      it.effect(
        "restores localStorage for a public host's plain HTTP origin",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const context = yield* tracked()
            const html = () => Route.fulfill(HttpServerResponse.text("<!DOCTYPE html>", { contentType: "text/html" }))
            yield* context.route("http://example.com/**", html)
            // Answered before the state is written too, so a navigation upgraded to HTTPS, the restoring page's or
            // the read's, lands there without the network, and fails on its origin
            yield* context.route("https://example.com/**", html)
            yield* replace(
              context,
              new StorageState.StorageState({
                cookies: [],
                origins: [{
                  origin: Url.Origin.make("http://example.com"),
                  partition: { _tag: "Unpartitioned" },
                  localStorage: [["restored", Redacted.make("yes")]],
                  indexedDb: []
                }]
              })
            )
            const page = yield* context.newPage
            yield* page.goto("http://example.com/", { waitUntil: "load" })
            assert.equal(
              yield* page.evaluateInMainWorld(() => location.origin),
              "http://example.com"
            )
            assert.equal(yield* page.evaluateInMainWorld(() => localStorage.getItem("restored")), "yes")
          })),
        60000
      )
    })
  })
