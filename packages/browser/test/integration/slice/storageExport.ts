/**
 * Storage export of origins no document has open: a state imported into a new context, an origin a page navigated
 * away from, a closed page's origin, and a removed cross-site frame's partition, each in a context of its own; and an
 * origin that holds nothing, which is left out.
 */
import { assert, describe, layer } from "@effect/vitest"
import { Browser, Expect, StorageState, Url } from "@usestrider/browser"
import * as Effect from "effect/Effect"
import type * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import { site } from "../adapter/harness.ts"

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
