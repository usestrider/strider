/**
 * Storage export of origins no document has open: a state imported into a new context, an origin a page navigated
 * away from, a closed page's origin, a removed cross-site frame's partition, and storage below a cross-site
 * ancestor. An origin that holds nothing is left out.
 */
import { assert, describe, layer } from "@effect/vitest"
import { Browser, Expect, StorageState, Url } from "@usestrider/browser"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import type * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import * as Scope from "effect/Scope"
import * as Handles from "../../../src/internal/handles.ts"
import { site } from "../adapter/harness.ts"
import { supports } from "./capabilities.ts"

const fixture = (origin: string, html: string) => `${origin}/fixture?html=${encodeURIComponent(html)}`

// Each origin the export lists, with its partition's kind and its localStorage in the clear
const listed = (state: StorageState.StorageState) =>
  state.origins.map((entry) => ({
    origin: entry.origin,
    partition: entry.partition._tag,
    localStorage: entry.localStorage.map(([key, value]) => [key, Redacted.value(value)])
  }))

export const storageExport = (name: string, backend: Layer.Layer<Browser.Browser, unknown>) =>
  describe(`${name} storage export`, () => {
    layer(backend, { excludeTestServices: true, timeout: 60000 })((it) => {
      it.effect("exports an imported state back before any page opens", () =>
        Effect.scoped(Effect.gen(function*() {
          const { origin } = yield* site
          const imported = new StorageState.StorageState({
            cookies: [],
            origins: [{
              origin: Url.Origin.make(origin),
              partition: { _tag: "Unpartitioned" },
              localStorage: [["token", Redacted.make("t1")]],
              indexedDb: [{
                name: "app",
                version: 2,
                stores: [{ name: "items", keyPath: Option.some("id"), autoIncrement: false, indexes: [], records: [] }]
              }]
            }]
          })
          const context = yield* Browser.newContext({ storageState: imported })
          const exported = yield* context.exportStorageState
          const encode = Schema.encodeEffect(StorageState.Json)
          assert.strictEqual(yield* encode(exported), yield* encode(imported))
        })))

      it.effect("exports an origin a page navigated away from", () =>
        Effect.scoped(Effect.gen(function*() {
          const { origin, crossSite } = yield* site
          const context = yield* Browser.newContext()
          const page = yield* context.newPage
          yield* page.goto(origin, { waitUntil: "load" })
          yield* page.evaluateInMainWorld(() => localStorage.setItem("left", "1"))
          yield* page.goto(crossSite, { waitUntil: "load" })
          const exported = listed(yield* context.exportStorageState)
          assert.deepInclude(exported, { origin, partition: "Unpartitioned", localStorage: [["left", "1"]] })
        })))

      it.effect("exports a closed page's origin", () =>
        Effect.scoped(Effect.gen(function*() {
          const { origin } = yield* site
          const context = yield* Browser.newContext()
          const page = yield* context.newPage
          yield* page.goto(origin, { waitUntil: "load" })
          yield* page.evaluateInMainWorld(() => localStorage.setItem("closed", "1"))
          yield* page.close()
          const exported = listed(yield* context.exportStorageState)
          assert.deepInclude(exported, { origin, partition: "Unpartitioned", localStorage: [["closed", "1"]] })
        })))

      it.effect("exports a removed cross-site frame's partitioned origin", () =>
        Effect.scoped(Effect.gen(function*() {
          const { origin, crossSite } = yield* site
          const context = yield* Browser.newContext()
          const page = yield* context.newPage
          const widget = fixture(
            crossSite,
            "<pre id=\"out\"></pre><script>localStorage.setItem(\"widget\", \"w1\"); document.querySelector(\"#out\").textContent = \"stored\"</script>"
          )
          yield* page.goto(fixture(origin, `<iframe src="${widget}"></iframe>`), { waitUntil: "load" })
          yield* page.frame(page.locator("iframe")).locator("#out").pipe(Expect.toHaveText("stored"))
          yield* page.evaluateInMainWorld(() => document.querySelector("iframe")!.remove())
          yield* page.locator("iframe").pipe(Expect.toHaveCount(0))
          const exported = listed(yield* context.exportStorageState)
          assert.deepInclude(exported, {
            origin: crossSite,
            partition: "Partitioned",
            localStorage: [["widget", "w1"]]
          })
        })))

      it.effect("keeps history while a second control scope remains open", () =>
        Effect.scoped(Effect.gen(function*() {
          const { origin } = yield* site
          const browser = yield* Browser.Browser
          const first = yield* Scope.make()
          yield* Effect.addFinalizer(() => Scope.close(first, Exit.void))
          yield* browser.defaultContext.control.pipe(Scope.provide(first))
          const context = yield* browser.defaultContext.control
          yield* Scope.close(first, Exit.void)
          const page = yield* context.newPage
          yield* page.goto(origin, { waitUntil: "load" })
          yield* page.evaluateInMainWorld(() => localStorage.setItem("second-scope", "retained"))
          yield* Effect.addFinalizer(() =>
            Effect.scoped(
              Effect.gen(function*() {
                const cleanup = yield* context.newPage
                yield* cleanup.goto(origin, { waitUntil: "load" })
                yield* cleanup.evaluateInMainWorld(() => localStorage.clear())
              }).pipe(Effect.orDie)
            )
          )
          yield* page.close()
          assert.deepInclude(listed(yield* context.exportStorageState), {
            origin,
            partition: "Unpartitioned",
            localStorage: [["second-scope", "retained"]]
          })
        })))

      it.effect("releases the history observer when the last overlapping control ends", () =>
        Effect.scoped(Effect.gen(function*() {
          const browser = yield* Browser.Browser
          const first = yield* Scope.make()
          const second = yield* Scope.make()
          yield* Effect.addFinalizer(() => Scope.close(first, Exit.void))
          yield* Effect.addFinalizer(() => Scope.close(second, Exit.void))
          const context = yield* browser.defaultContext.control.pipe(Scope.provide(first))
          yield* browser.defaultContext.control.pipe(Scope.provide(second))
          const { entry } = Handles.context(context)
          yield* Scope.close(first, Exit.void)
          assert.isDefined(entry.storageSources)
          yield* Scope.close(second, Exit.void)
          assert.isUndefined(entry.storageSources)
        })))

      it.effect("restores a public HTTPS same-site ancestor partition or refuses it before mutation", () =>
        Effect.scoped(Effect.gen(function*() {
          const state = new StorageState.StorageState({
            cookies: [],
            origins: [{
              origin: Url.Origin.make("https://login.example.com"),
              topLevelOrigin: Url.Origin.make("https://login.example.com"),
              partition: {
                _tag: "Partitioned",
                topLevelSite: Url.Site.make("https://example.com"),
                crossSiteAncestor: Option.some(true)
              },
              localStorage: [["token", Redacted.make("saved")]],
              indexedDb: []
            }]
          })
          const supported = yield* supports("storageState.partitioned.crossSiteAncestor")
          const imported = yield* Browser.newContext({ storageState: state }).pipe(Effect.exit)
          const target = yield* Browser.newContext({ storageStateTracking: true })
          const { origin } = yield* site
          const existing = yield* target.newPage
          yield* existing.goto(origin, { waitUntil: "load" })
          yield* target.cookies.set({ name: "kept", value: "yes", scope: { url: origin } })
          assert.deepStrictEqual((yield* target.cookies.list).map((cookie) => cookie.name), ["kept"])
          const replaced = yield* target.setStorageState(state).pipe(Effect.exit)
          if (supported) {
            assert.isTrue(Exit.isSuccess(imported))
            assert.isTrue(Exit.isSuccess(replaced))
            if (Exit.isSuccess(imported)) {
              const encode = Schema.encodeEffect(StorageState.Json)
              assert.strictEqual(yield* encode(yield* imported.value.exportStorageState), yield* encode(state))
              assert.strictEqual(yield* encode(yield* target.exportStorageState), yield* encode(state))
            }
          } else {
            for (const result of [Exit.map(imported, () => undefined), replaced]) {
              assert.isTrue(Exit.isFailure(result))
              const error = Option.getOrThrow(Exit.findErrorOption(result))
              assert.strictEqual(error._tag, "UserContextError")
              if (error._tag === "UserContextError") assert.strictEqual(error.reason._tag, "Incompatible")
            }
            assert.deepStrictEqual((yield* target.cookies.list).map((cookie) => cookie.name), ["kept"])
            assert.deepStrictEqual((yield* target.pages).map((page) => page.id), [existing.id])
          }
        })))

      it.effect("remembers documents already open when context control begins", () =>
        Effect.scoped(Effect.gen(function*() {
          const { origin } = yield* site
          const browser = yield* Browser.Browser
          const observed = (yield* browser.defaultContext.pages)[0]!
          const page = yield* observed.control
          yield* page.goto(origin, { waitUntil: "load" })
          yield* page.evaluateInMainWorld(() => localStorage.setItem("already-open", "retained"))
          const context = yield* browser.defaultContext.control
          yield* Effect.addFinalizer(() =>
            Effect.scoped(
              Effect.gen(function*() {
                const cleanup = yield* context.newPage
                yield* cleanup.goto(origin, { waitUntil: "load" })
                yield* cleanup.evaluateInMainWorld(() => localStorage.clear())
              }).pipe(Effect.orDie)
            )
          )
          yield* page.goto("about:blank", { waitUntil: "load" })
          assert.deepInclude(listed(yield* context.exportStorageState), {
            origin,
            partition: "Unpartitioned",
            localStorage: [["already-open", "retained"]]
          })
        })))

      it.effect("exports storage below a cross-site ancestor back on the top-level site", () =>
        Effect.scoped(Effect.gen(function*() {
          const { origin, crossSite } = yield* site
          const context = yield* (yield* Browser.Browser).defaultContext.control
          const nestedFixture = (script: string) => {
            const leaf = fixture(origin, `<pre id="out"></pre><script>${script}</script>`)
            const middle = fixture(crossSite, `<iframe src="${leaf}"></iframe>`)
            return fixture(origin, `<iframe src="${middle}"></iframe>`)
          }
          // Reopen the same partition for cleanup after the source page has closed.
          yield* Effect.addFinalizer(() =>
            Effect.scoped(
              Effect.gen(function*() {
                const cleanup = yield* context.newPage
                yield* cleanup.goto(
                  nestedFixture(
                    "localStorage.removeItem(\"nested\"); document.querySelector(\"#out\").textContent = String(localStorage.getItem(\"nested\"))"
                  ),
                  { waitUntil: "load" }
                )
                const frame = cleanup.frame(cleanup.locator("iframe"))
                yield* frame.frame(frame.locator("iframe")).locator("#out").pipe(Expect.toHaveText("null"))
              }).pipe(Effect.orDie)
            )
          )
          const page = yield* context.newPage
          yield* page.goto(
            nestedFixture(
              "localStorage.setItem(\"nested\", \"retained\"); document.querySelector(\"#out\").textContent = \"stored\""
            ),
            { waitUntil: "load" }
          )
          const frame = page.frame(page.locator("iframe"))
          yield* frame.frame(frame.locator("iframe")).locator("#out").pipe(Expect.toHaveText("stored"))
          yield* page.close()
          const state = yield* context.exportStorageState
          const exported = listed(state)
          assert.isTrue(exported.some((entry) =>
            entry.origin === origin &&
            entry.localStorage.some(([key, value]) => key === "nested" && value === "retained")
          ))
          // Restored, it is read where it was written
          const restored = yield* Browser.newContext({ storageState: state })
          const again = yield* restored.newPage
          yield* again.goto(
            nestedFixture("document.querySelector(\"#out\").textContent = String(localStorage.getItem(\"nested\"))"),
            { waitUntil: "load" }
          )
          const outer = again.frame(again.locator("iframe"))
          yield* outer.frame(outer.locator("iframe")).locator("#out").pipe(Expect.toHaveText("retained"))
        })))

      it.effect("leaves out an origin visited with nothing stored", () =>
        Effect.scoped(Effect.gen(function*() {
          const { origin, crossSite } = yield* site
          const context = yield* Browser.newContext()
          const page = yield* context.newPage
          yield* page.goto(origin, { waitUntil: "load" })
          yield* page.goto(crossSite, { waitUntil: "load" })
          yield* page.evaluateInMainWorld(() => localStorage.setItem("kept", "1"))
          const exported = listed(yield* context.exportStorageState)
          assert.deepStrictEqual(exported, [{
            origin: crossSite,
            partition: "Unpartitioned",
            localStorage: [["kept", "1"]]
          }])
        })))
    })
  })
