/**
 * The sixth slice: a page's contents, through the public API on every backend's layer. Evaluation and
 * handles, frames, snapshots and `toMatchAria` (call site 16), captures, and storage with call site 1 to the end,
 * and `Unsupported` wherever a backend can't do something.
 */
import { assert, describe, layer } from "@effect/vitest"
import {
  AriaPattern,
  Browser,
  Condition,
  ConsoleMessage,
  CookieJar,
  Deadline,
  Diagnostics,
  Dialog,
  Expect,
  FileInput,
  JSHandle,
  Locator,
  Page,
  PageNavigation,
  Pixels,
  Popup,
  Route,
  Snapshot,
  StorageState,
  Target,
  UncaughtException,
  Url,
  UserContext
} from "@usestrider/browser"
import * as DateTime from "effect/DateTime"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import type * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import * as Result from "effect/Result"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import * as Tracer from "effect/Tracer"
import * as zlib from "node:zlib"
import { vi } from "vitest"
import * as Engine from "../../../src/internal/engine.ts"
import { LocatorImpl } from "../../../src/internal/locator.ts"
import * as Runtime from "../../../src/internal/runtime.ts"
import * as Protocol from "../../../src/protocol/Protocol.ts"
import { pngRegion } from "../../pngRegion.ts"
import { site, tlsSite } from "../adapter/harness.ts"
import { animations } from "./animations.ts"
import {
  consoleMethodReads,
  crossSiteFrameNamedById,
  evaluationFrameUrl,
  evaluationStackPositions,
  frameNameSource,
  fullySupports,
  status,
  supports,
  thenableRejectionStack
} from "./capabilities.ts"
import { consoleCalls } from "./consoleCalls.ts"
import { frameVisibility } from "./frameVisibility.ts"
import { garbage } from "./garbage.ts"
import { leaveFromPage } from "./leaveFromPage.ts"
import { overlays } from "./overlays.ts"
import { pageConstructors } from "./pageConstructors.ts"
import { pageTraversal } from "./pageTraversal.ts"
import { scriptTags } from "./scriptTags.ts"
import * as SharedContext from "./sharedContext.ts"
import { subframeHistory } from "./subframeHistory.ts"

const timeout = 60_000

const fixtureUrl = (origin: string, html: string) => `${origin}/fixture?html=${encodeURIComponent(html)}`

/** A page's failure reason, or a defect: what an expected failure gave. */
const reasonOf = <A, E>(exit: Exit.Exit<A, E>) => {
  assert.isTrue(Exit.isFailure(exit), "expected a failure")
  const error = Exit.isFailure(exit) ? Option.getOrUndefined(Exit.findErrorOption(exit)) : undefined
  return error as { readonly _tag: string; readonly reason?: { readonly _tag: string } } | undefined
}

/** A documented frame-mapping refusal is distinct from an element without a rect. */
const frameRectRefused = Effect.fnUntraced(function*(read: Effect.Effect<unknown, unknown, Scope.Scope>) {
  if (yield* fullySupports("boundingBox.frameTransforms")) return false
  const error = yield* Effect.scoped(Effect.flip(read))
  assert.deepInclude((error as { readonly reason: unknown }).reason, {
    _tag: "Unsupported",
    capability: "Locator.boundingBox"
  })
  assert.include((error as { readonly reason: { readonly hint: string } }).reason.hint, "frame")
  return true
})

/** A frame's document: a counter button, a text input and what was typed. */
const counter = (label: string) =>
  `<body style="margin:0"><h1>${label}</h1><button style="margin:20px" onclick="document.getElementById('count').textContent = String(Number(document.getElementById('count').textContent) + 1)">Add</button><span id="count">0</span><input aria-label="Name"></body>`

/** A clip in CSS pixels. */
const cssRect = (rect: { x: number; y: number; width: number; height: number }) => ({
  x: Pixels.Css.make(rect.x),
  y: Pixels.Css.make(rect.y),
  width: Pixels.Css.make(rect.width),
  height: Pixels.Css.make(rect.height)
})

/**
 * A tall page scrolled 100 pixels down, with a green band along the viewport's bottom edge, red below it and out of
 * view, and an element above the viewport.
 */
const viewportEdge = `<body style="margin:0;height:3000px;background:white">` +
  `<div id="above" style="position:absolute;top:0;left:0;width:50px;height:50px;background:blue"></div>` +
  `<div id="band" style="position:absolute;left:0;width:100px;height:30px;background:rgb(30,170,90)"></div>` +
  `<div id="below" style="position:absolute;left:0;width:100px;height:100px;background:rgb(200,30,30)"></div>` +
  `<script>const edge = 100 + document.documentElement.clientHeight; band.style.top = (edge - 30) + "px"; ` +
  `below.style.top = edge + "px"; scrollTo(0, 100)</script></body>`

/** A PNG's size, from its header. */
const pngSize = (png: Uint8Array) => {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength)
  return { width: view.getUint32(16), height: view.getUint32(20) }
}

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

/** The alpha of a PNG's first pixel: 255 without an alpha channel. Row 0's first pixel is its raw bytes, whatever the filter. */
const firstAlpha = (png: Uint8Array): number => {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength)
  const colorType = png[25]
  if (colorType !== 6) return 255
  const chunks: Array<Uint8Array> = []
  for (let at = 8; at < png.length;) {
    const length = view.getUint32(at)
    const type = new TextDecoder().decode(png.subarray(at + 4, at + 8))
    if (type === "IDAT") chunks.push(png.subarray(at + 8, at + 8 + length))
    at += 12 + length
  }
  const raw = zlib.inflateSync(Buffer.concat(chunks))
  return raw[4]!
}

/** A heading and a textbox inside a banner inside the body, for patterns that match at any depth. */
const todos =
  `<title>Todos</title><header><h1>todos</h1><input placeholder="What needs to be done?"></header><main><p>List</p></main>`

/** A heading with a level, a heading element whose role takes none, and a checkbox and a toggle button that can be mixed. */
const controls = `<h2>Plans</h2><h3 role="tab">Billing</h3><input type="checkbox" id="all" aria-label="All">` +
  `<button aria-pressed="mixed">Bold</button><button>Plain</button>`

/** A small page for snapshots: landmarks, controls, an inferred control, hidden content, a list and text. */
const shop =
  `<title>Shop</title><h1>Shop</h1><nav aria-label="Main"><a href="#orders">Orders</a></nav><a id="gone" href="#gone">Gone</a>
<button onclick="log('save')">Save</button>
<div id="add" style="cursor:pointer;display:inline-block" onclick="log('add')">Add</div>
<input aria-label="Email" placeholder="you@example.com">
<input type="checkbox" checked aria-label="Agree">
<ul><li>One</li><li>Two</li></ul>
<div aria-hidden="true"><button>Hidden</button></div>
<p>Hello <b>world</b></p>
<pre id="log"></pre><script>function log(word) { const out = document.getElementById('log'); out.textContent = (out.textContent + ' ' + word).trim() }</script>`

/**
 * Where the backend makes no world of its own, a caller's function never moves to the page's: `evaluate`, its
 * handles and a locator's are refused, naming the capability. Whether it was.
 */
const isolatedRefused = Effect.fnUntraced(function*(refused: Effect.Effect<unknown, unknown, Scope.Scope>) {
  if (yield* supports("isolatedWorlds")) return false
  const error = yield* Effect.scoped(Effect.flip(refused))
  assert.deepInclude((error as { readonly reason: unknown }).reason, {
    _tag: "Unsupported",
    capability: "isolatedWorlds"
  })
  return true
})

/** The isolated world's `evaluate`, or the page's world's where the backend makes none. */
const evaluator = Effect.fnUntraced(function*(page: Page.Page) {
  const isolated = yield* supports("isolatedWorlds")
  return <Args extends ReadonlyArray<unknown>, A>(fn: (...args: Args) => A | Promise<A>, ...args: Args) =>
    isolated ? page.evaluate(fn, ...args) : page.evaluateInMainWorld(fn, ...args)
})

/** Firefox's refusal to turn scripts off names the launch option that would let it. */
const assertNamesTheOption = <A, E>(exit: Exit.Exit<A, E>) =>
  assert.include(String((reasonOf(exit)?.reason as { readonly hint?: string } | undefined)?.hint), "allowSystemAccess")

/** Shared with the Firefox file that launches with `allowSystemAccess`. */
export const javaScriptDisabledLoad = Effect.fnUntraced(function*(name: "Chromium" | "Firefox" | "WebKit") {
  const { origin } = yield* site
  yield* Effect.scoped(Effect.gen(function*() {
    const created = yield* Browser.newContext({ emulation: { javaScript: "disabled" } }).pipe(Effect.exit)
    if (!(yield* supports("emulation.javaScript.disabled"))) {
      assert.deepInclude(reasonOf(created)?.reason as unknown, {
        _tag: "Unsupported",
        capability: "emulation.javaScript.disabled"
      })
      if (name === "Firefox") assertNamesTheOption(created)
      return
    }
    assert(Exit.isSuccess(created), "a context with JavaScript disabled opens")
    const page = yield* created.value.newPage
    yield* page.goto(fixtureUrl(origin, "<title>Base</title>"), { waitUntil: "load" })
    const loaded = yield* page.setContent(
      `<title>Loaded</title><script>document.title = "Script ran"</script>`,
      { waitUntil: "load" }
    ).pipe(
      Deadline.within("5 seconds"),
      Effect.exit
    )
    assert.strictEqual(yield* page.title, "Loaded")
    const parsed = yield* page.setContent(
      `<title>Parsed</title><script>document.title = "Script ran"</script>`,
      { waitUntil: "domContentLoaded" }
    ).pipe(
      Deadline.within("5 seconds"),
      Effect.exit
    )
    assert.strictEqual(yield* page.title, "Parsed")
    assert.isTrue(Exit.isSuccess(loaded), `setContent with load settles: ${loaded}`)
    assert.isTrue(Exit.isSuccess(parsed), `setContent with domContentLoaded settles: ${parsed}`)
  }))
})

/** Shared with the Firefox file that launches with `allowSystemAccess`. */
export const javaScriptDisabledNavigation = Effect.fnUntraced(function*(name: "Chromium" | "Firefox" | "WebKit") {
  const { origin } = yield* site
  yield* Effect.scoped(Effect.gen(function*() {
    const created = yield* Browser.newContext({ emulation: { javaScript: "disabled" } }).pipe(Effect.exit)
    if (!(yield* supports("emulation.javaScript.disabled"))) {
      assert.deepInclude(reasonOf(created)?.reason as unknown, {
        _tag: "Unsupported",
        capability: "emulation.javaScript.disabled"
      })
      if (name === "Firefox") assertNamesTheOption(created)
      return
    }
    assert(Exit.isSuccess(created), "a context with JavaScript disabled opens")
    const page = yield* created.value.newPage
    yield* page.goto(
      fixtureUrl(origin, `<title>Static</title><script>document.title = "Script ran"</script>`),
      { waitUntil: "load" }
    )
    assert.strictEqual(yield* page.title, "Static")
  }))
})

export const contents = (
  name: "Chromium" | "Firefox" | "WebKit",
  backend: Layer.Layer<Browser.Browser, unknown>
) =>
  describe(`${name} contents`, () => {
    layer(SharedContext.layer(backend), { excludeTestServices: true, timeout })((suite) => {
      const it = SharedContext.guard(suite)
      scriptTags(name, it)
      consoleCalls(name, it)
      overlays(it)
      pageConstructors(name, it)
      animations(it)
      frameVisibility(name, it)
      garbage(name, it)
      subframeHistory(name, it)
      pageTraversal(name, it)

      it.effect("preserves viewport assertions while a locator handler is registered", () =>
        Effect.gen(function*() {
          const served = yield* site
          const page = yield* SharedContext.newPage
          yield* page.goto(fixtureUrl(served.origin, "<div id=\"target\">Visible target</div>"))
          const target = page.locator("#target")
          yield* Expect.toBeInViewport(target).pipe(Deadline.within("1 second"))
          const registration = yield* page.addLocatorHandler(page.locator("#absent-overlay"), () => Effect.void)
          yield* Expect.toBeInViewport(target).pipe(Deadline.within("1 second"))
          yield* registration.remove
        }).pipe(Effect.scoped))
      it.effect(
        "reads fresh titles before a locator and isolates page-world title overrides",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(fixtureUrl(origin, "<title>First</title><h1>Ready</h1>"), { waitUntil: "load" })
              assert.strictEqual(yield* page.title, "First")
              yield* page.evaluateInMainWorld(() => {
                document.querySelector("title")!.textContent = "Changed"
              })
              assert.strictEqual(yield* page.title, "Changed")
              if (yield* supports("isolatedWorlds")) {
                yield* page.evaluateInMainWorld(() => {
                  Object.defineProperty(document, "title", {
                    get: () => "Forged"
                  })
                })
                assert.strictEqual(yield* page.title, "Changed")
              }
              assert.strictEqual(yield* page.getByRole("heading").readText, "Ready")
              yield* page.goto(fixtureUrl(origin, "<title>Replacement</title><h1>New</h1>"), { waitUntil: "load" })
              assert.strictEqual(yield* page.title, "Replacement")
              assert.strictEqual(yield* page.getByRole("heading").readText, "New")
            }))
          }),
        timeout
      )

      it.effect("releases the requesting viewport round when its fiber is interrupted", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(
              fixtureUrl(
                origin,
                `<div id="target" style="position:absolute;top:100000px;width:100px;height:100px"></div>`
              )
            )
            const target = page.locator("#target")
            assert(target instanceof LocatorImpl)
            const adapter = target.owner.runtime.model.adapter
            const original = adapter.evaluate
            const entered = yield* Deferred.make<void>()
            const released = yield* Deferred.make<void>()
            let token: string | undefined
            const hook = vi.spyOn(adapter, "evaluate").mockImplementation((realm, options) => {
              const argument = options.arguments[0]
              const request = argument?._tag === "Value" && argument.value.type === "string"
                ? JSON.parse(argument.value.value) as { op?: string; token?: string }
                : undefined
              const result = original(realm, options)
              if (request?.op === "expect" && request.token !== undefined) {
                token = request.token
                return Deferred.succeed(entered, undefined).pipe(Effect.andThen(result))
              }
              if (request?.op === "expectStop") {
                assert.strictEqual(request.token, token)
                return result.pipe(Effect.tap(() => Deferred.succeed(released, undefined)))
              }
              return result
            })
            yield* Effect.addFinalizer(() => Effect.sync(() => hook.mockRestore()))
            const pending = yield* page.locator("#target").pipe(Expect.toBeInViewport(), Effect.forkChild)
            yield* Deferred.await(entered)
            yield* Fiber.interrupt(pending)
            yield* Deferred.await(released)
          }))
        }), timeout)

      it.effect(
        "measures viewport intersection of a cross-site frame's match against the top-level viewport",
        () =>
          Effect.gen(function*() {
            const { origin, crossSite } = yield* site
            const child = fixtureUrl(
              crossSite,
              `<style>body{margin:0}</style><div id="target" style="position:absolute;top:50px;width:100px;height:100px"></div>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(fixtureUrl(
                origin,
                `<style>body{margin:0}iframe{border:0;display:block;width:200px;height:100px}</style>
<iframe id="clipped" src="${child}"></iframe><div style="height:3000px"></div><iframe id="below" src="${child}"></iframe>`
              ))
              // The iframe clips the match to its top half
              const clipped = page.frame(page.locator("#clipped")).locator("#target")
              yield* clipped.pipe(Expect.toBeInViewport({ ratio: 0.5 }))
              yield* clipped.pipe(Expect.toBeInViewport({ ratio: 0.6, inViewport: false }))
              // Inside its own frame's viewport, but the frame is below the page's fold
              yield* page.frame(page.locator("#below")).locator("#target").pipe(
                Expect.toBeInViewport({ inViewport: false })
              )
            }))
          }),
        timeout
      )

      it.effect("checks viewport intersection while the page clock is controlled", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.clock.install({ mode: "controlled", at: "2026-01-01T09:00:00Z" })
            yield* page.goto(fixtureUrl(
              origin,
              `<div id="target" style="position:absolute;top:2000px;width:100px;height:100px"></div>
<button style="position:fixed;top:0" onclick="window.scrollTo(0,2000)">Scroll</button>`
            ))
            yield* page.locator("#target").pipe(Expect.toBeInViewport({ inViewport: false }))
            yield* Effect.all([
              page.locator("#target").pipe(Expect.toBeInViewport({ ratio: 1 })),
              page.getByRole("button").click()
            ], { concurrency: "unbounded" })
          }))
        }), timeout)

      it.effect(
        "setContent waits for guarded native insertion before replacing the document",
        () =>
          Effect.gen(function*() {
            const { origin, crossSite } = yield* site
            const child = fixtureUrl(crossSite, `<p id="target">old</p><script>document.designMode="on";</script>`)
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(origin, `<input id="other" value="other"><iframe src="${child}"></iframe>`), {
              waitUntil: "load"
            })
            yield* page.activate
            const target = page.frame(page.locator("iframe")).locator("#target")
            assert(target instanceof LocatorImpl)
            const adapter = target.owner.runtime.model.adapter
            const ready = yield* Deferred.make<void>()
            const release = yield* Deferred.make<void>()
            let held = false
            const hold = Effect.suspend(() => {
              if (held) {
                return Effect.void
              }
              held = true
              return Deferred.succeed(ready, undefined).pipe(Effect.andThen(Deferred.await(release)))
            })
            // The insertion is held where it reaches the page: the protocol's command where the backend has one,
            // otherwise the engine's insert request
            const native = adapter.textInsertion === "native"
            const original = { dispatchInput: adapter.dispatchInput, evaluate: adapter.evaluate }
            const dispatchInput: typeof original.dispatchInput = (...args) =>
              hold.pipe(Effect.andThen(original.dispatchInput(...args)))
            const evaluate: typeof original.evaluate = (realm, call) => {
              const argument = call.arguments[0]
              const request = call.functionDeclaration === Engine.run && argument?._tag === "Value" &&
                  argument.value.type === "string"
                ? JSON.parse(argument.value.value) as Engine.Request :
                undefined
              return request?.op === "insert"
                ? hold.pipe(Effect.andThen(original.evaluate(realm, call)))
                : original.evaluate(realm, call)
            }
            const replacement = `<input id="other" value="replacement"><script>
            const other = document.getElementById("other"); other.focus(); other.setSelectionRange(11, 11);
          </script>`
            yield* Effect.acquireUseRelease(
              Effect.sync(() => Object.assign(adapter, native ? { dispatchInput } : { evaluate })),
              () =>
                Effect.gen(function*() {
                  const fill = yield* target.fill("new").pipe(Deadline.within("2 seconds"), Effect.forkScoped)
                  // Deadline.within bounds operations only: a hold that never comes must fail the case in seconds
                  yield* Deferred.await(ready).pipe(Effect.timeout("2 seconds"))
                  const replaced = yield* page.setContent(replacement).pipe(Deadline.within("250 millis"), Effect.exit)
                  yield* Deferred.succeed(release, undefined)
                  const filled = yield* Fiber.await(fill).pipe(Effect.timeout("2 seconds"))
                  const value = yield* page.locator("#other").readValue
                  assert(
                    Exit.isFailure(replaced),
                    `replacement must wait for native insertion; parent value was ${value}`
                  )
                  assert(Exit.isSuccess(filled), "the prepared native fill must complete before replacement")
                  assert.strictEqual(value, "other")
                  assert.strictEqual(yield* target.readText, "new")
                  yield* page.setContent(replacement)
                  assert.strictEqual(yield* page.locator("#other").readValue, "replacement")
                  const pending = yield* page.setContent("<input id=\"while-loading\"><img src=\"/pending-image\">")
                    .pipe(
                      Effect.forkScoped
                    )
                  yield* page.locator("#while-loading").fill("still usable").pipe(Deadline.within("2 seconds"))
                  assert.strictEqual(pending.pollUnsafe(), undefined, "resource readiness must still be pending")
                  yield* Fiber.interrupt(pending).pipe(Effect.timeout("2 seconds"))
                  assert.strictEqual(yield* page.locator("#while-loading").readValue, "still usable")
                }),
              () =>
                Deferred.succeed(release, undefined).pipe(
                  Effect.andThen(Effect.sync(() => Object.assign(adapter, original)))
                )
            )
          }),
        timeout
      )

      it.effect(
        "setContent replaces markup repeatedly without navigating and executes parser scripts",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* SharedContext.newPage
            yield* page.setContent("<title>Fresh</title>")
            assert.strictEqual(yield* page.title, "Fresh")
            yield* page.goto(fixtureUrl(origin, "<title>Before</title><p>Old</p>"), { waitUntil: "load" })
            const before = yield* page.evaluateInMainWorld(() => {
              Reflect.set(window, "originalDocument", document)
              return { url: location.href, history: history.length }
            })
            const status = yield* page.status
            yield* page.setContent(
              "<!doctype html><title>After</title><p>New</p><script>document.querySelector(\"p\").textContent += \" script\"</script>"
            )
            assert.strictEqual(yield* page.title, "After")
            assert.strictEqual(yield* page.getByText("New script").readText, "New script")
            assert.deepStrictEqual(
              yield* page.evaluateInMainWorld(() => ({
                url: location.href,
                history: history.length
              })),
              before
            )
            assert.isTrue(
              yield* page.evaluateInMainWorld(() => Reflect.get(window, "originalDocument") === document)
            )
            const after = yield* page.status
            assert.strictEqual(after._tag, status._tag)
            if (after._tag === "Open" && status._tag === "Open") {
              assert.strictEqual(after.document.id, status.document.id)
            }
            yield* page.setContent("<title>Again</title><button>Again</button>")
            assert.strictEqual(yield* page.getByRole("button").readText, "Again")
            assert.strictEqual(yield* page.getByText("New script").count, 0)
            yield* page.setContent("")
            assert.strictEqual(yield* page.title, "")
          }),
        timeout
      )

      it.effect(
        "setContent waits for resources by default and supports domcontentloaded",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(origin, "<title>Base</title>"), { waitUntil: "load" })
            const child = fixtureUrl(origin, "<img src=\"/slow-image\">")
            yield* page.setContent(`<img src="/slow-image"><iframe src="${child}"></iframe>`)
            assert.isTrue(
              yield* page.evaluateInMainWorld(() => {
                const child = document.querySelector("iframe")!.contentDocument!
                return child.readyState === "complete" && child.querySelector("img")!.complete
              })
            )
            assert.isTrue(
              yield* page.evaluateInMainWorld(() => document.images[0]!.complete)
            )
            yield* page.setContent(
              "<img src=\"/pending-image\"><script defer src=\"/set-content-deferred.js\"></script>",
              {
                waitUntil: "domContentLoaded"
              }
            )
            assert.strictEqual(yield* page.title, "Deferred")
            assert.isFalse(
              yield* page.evaluateInMainWorld(() => document.images[0]!.complete)
            )
          }),
        timeout
      )

      it.effect("setContent deadline stops waiting and permits a subsequent replacement", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          const page = yield* SharedContext.newPage
          yield* page.goto(fixtureUrl(origin, "<title>Base</title>"), { waitUntil: "load" })
          const error = yield* page.setContent("<img src=\"/pending-image\">").pipe(
            Deadline.within("500 millis"),
            Effect.flip
          )
          assert.isTrue(Deadline.isTimeout(error))
          if (Deadline.isTimeout(error)) {
            assert.strictEqual(error.operation, "Page.setContent")
            assert.strictEqual(error.phase, "postcondition")
            // A listener in the page is removed after the wait; the model's readiness leaves nothing to clean up
            const body = page.locator("body")
            assert(body instanceof LocatorImpl)
            assert.strictEqual(
              error.diagnostics.cleanup._tag,
              body.owner.runtime.model.adapter.reportsDocumentOpen ? "NotNeeded" : "Completed"
            )
          }
          yield* page.setContent("<title>Recovered</title>", { waitUntil: "domContentLoaded" })
          assert.strictEqual(yield* page.title, "Recovered")
          assert.deepStrictEqual(
            yield* page.evaluateInMainWorld(() =>
              Object.keys(globalThis).filter((key) => key.startsWith("__strider_setContent_"))
            ),
            []
          )
        }), timeout)

      it.effect(
        "setContent commit skips readiness and interruption leaves the page reusable",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(origin, "<title>Base</title>"), { waitUntil: "load" })
            yield* page.setContent("<img src=\"/pending-image\">", { waitUntil: "commit" })
            assert.isFalse(
              yield* page.evaluateInMainWorld(() => document.images[0]!.complete)
            )
            const replacing = yield* page.setContent("<h1>Waiting</h1><img src=\"/pending-image\">").pipe(
              Effect.forkScoped
            )
            yield* page.getByRole("heading", { name: "Waiting" }).pipe(Expect.toBeVisible)
            assert.isUndefined(replacing.pollUnsafe())
            yield* Fiber.interrupt(replacing)
            yield* page.setContent("<title>After interruption</title>", { waitUntil: "domContentLoaded" })
            assert.strictEqual(yield* page.title, "After interruption")
            assert.deepStrictEqual(
              yield* page.evaluateInMainWorld(() =>
                Object.keys(globalThis).filter((key) => key.startsWith("__strider_setContent_"))
              ),
              []
            )
          }),
        timeout
      )

      it.effect("setContent adds no console messages of its own", () =>
        Effect.gen(function*() {
          const page = yield* SharedContext.newPage
          const logged = yield* ConsoleMessage.next(page, { text: "fixture log" })
          yield* page.setContent("<script>console.debug(\"fixture log\")</script>")
          yield* logged
          assert.deepStrictEqual(
            (yield* ConsoleMessage.history(page)).entries.map((entry) => entry.text),
            ["fixture log"]
          )
        }), timeout)

      it.effect("an evaluation's console messages are in the history once it returns", () =>
        Effect.gen(function*() {
          const page = yield* SharedContext.newPage
          yield* page.evaluateInMainWorld(() => console.log("first"))
          yield* page.evaluateInMainWorld(() => console.log("second"))
          yield* page.evaluateInMainWorld(() => console.log("third"))
          assert.deepStrictEqual((yield* ConsoleMessage.history(page)).entries.map((entry) => entry.text), [
            "first",
            "second",
            "third"
          ])
          yield* page.evaluateInMainWorld(() => {
            for (let i = 0; i <= 300; i++) console.log(`message${i}`)
          })
          const history = yield* ConsoleMessage.history(page)
          assert.deepStrictEqual(
            history.entries.map((entry) => entry.text),
            Array.from({ length: 301 }, (_, i) => `message${i}`).slice(-100)
          )
          const { origin } = yield* site
          yield* page.goto(fixtureUrl(origin, "<title>Console</title>"))
          yield* page.reload({ waitUntil: "load" })
          yield* page.evaluateInMainWorld(() => console.log("after reload"))
          assert.strictEqual((yield* ConsoleMessage.history(page)).entries.at(-1)?.text, "after reload")
        }), timeout)

      it.effect("reports the console method a page or a dedicated worker called", () =>
        Effect.gen(function*() {
          const page = yield* SharedContext.newPage
          const { origin } = yield* site
          // Each call writes one message on the Console Standard, but `time`, which writes none
          const calls = [
            "console.log('log')",
            "console.debug('debug')",
            "console.info('info')",
            "console.warn('warn')",
            "console.error('error')",
            "console.dir({a: 1})",
            "console.dirxml('dirxml')",
            "console.table([1])",
            "console.trace('trace')",
            "console.group('group')",
            "console.groupEnd()",
            "console.groupCollapsed('groupCollapsed')",
            "console.groupEnd()",
            "console.assert(false, 'assert')",
            "console.count('count')",
            "console.time('time')",
            "console.timeLog('time')",
            "console.timeEnd('time')"
          ].join(";")
          const standard: ReadonlyArray<ConsoleMessage.Method> = [
            "log",
            "debug",
            "info",
            "warn",
            "error",
            "dir",
            "dirxml",
            "table",
            "trace",
            "group",
            "groupEnd",
            "groupCollapsed",
            "groupEnd",
            "assert",
            "count",
            "timeLog",
            "timeEnd",
            "log"
          ]
          // The backend's table says `partial` exactly where it reads some method as another
          const reads = consoleMethodReads[name] ?? {}
          assert.strictEqual(
            yield* status("console.method"),
            Object.keys(reads).length > 0 ? "partial" : "supported",
            "console.method"
          )
          const expected = standard.flatMap((method) => {
            const read = Object.hasOwn(reads, method) ? reads[method] : method
            return read === null || read === undefined ? [] : [read]
          })
          const methods = (entries: ReadonlyArray<ConsoleMessage.ConsoleMessage>) =>
            entries.map((entry) => entry.source._tag === "Page" ? entry.source.method : entry.source.category)
          const done = yield* ConsoleMessage.next(page, { text: "page done" }).pipe(Deadline.within("5 seconds"))
          yield* page.goto(fixtureUrl(origin, `<script>${calls};console.log('page done')</script>`))
          yield* done
          const fromPage = (yield* ConsoleMessage.history(page)).entries
          assert.deepStrictEqual(methods(fromPage), expected, "from the page")
          const workerDone = yield* ConsoleMessage.next(page, { text: "worker done" }).pipe(
            Deadline.within("5 seconds")
          )
          yield* page.evaluateInMainWorld(
            (source) => void new Worker(URL.createObjectURL(new Blob([source]))),
            `${calls};console.log('worker done');self.close()`
          )
          yield* workerDone
          const fromWorker = (yield* ConsoleMessage.history(page)).entries.slice(fromPage.length)
          assert.deepStrictEqual(methods(fromWorker), expected, "from a dedicated worker")
        }), timeout)

      it.effect("setContent settles when the page silences console.debug", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          const page = yield* SharedContext.newPage
          yield* page.goto(fixtureUrl(origin, "<script defer src=\"/pending-script\"></script>"), {
            waitUntil: "commit"
          })
          yield* page.evaluateInMainWorld(() => {
            console.debug = () => {}
          })
          yield* page.setContent("<title>Replacement</title>", { waitUntil: "domContentLoaded" }).pipe(
            Deadline.within("2 seconds")
          )
          assert.strictEqual(yield* page.title, "Replacement")
        }), timeout)

      it.effect("an application's console messages survive setContent", () =>
        Effect.gen(function*() {
          const page = yield* SharedContext.newPage
          const logged = yield* ConsoleMessage.next(page, { text: "after marker text" })
          yield* page.evaluateInMainWorld(() => {
            console.log("__striderDocumentOpened")
            console.log("after marker text")
          })
          yield* logged
          const messages = (yield* ConsoleMessage.history(page)).entries
          assert.deepStrictEqual(messages.map((entry) => entry.text), [
            "__striderDocumentOpened",
            "after marker text"
          ])
          assert.deepStrictEqual(messages.map((entry) => entry.source), [
            { _tag: "Page", method: "log" },
            { _tag: "Page", method: "log" }
          ])
        }), timeout)

      it.effect("reports repeated browser console entries on stock WebKit", () =>
        Effect.gen(function*() {
          if (name !== "WebKit") return
          const page = yield* SharedContext.newPage
          yield* page.setContent(`<meta http-equiv="Content-Security-Policy" content="style-src 'none'">`)
          const done = yield* ConsoleMessage.next(page, { text: "blocked styles finished" })
          yield* page.evaluateInMainWorld(() => {
            for (let i = 0; i < 2; i++) {
              const style = document.createElement("style")
              style.textContent = "body { color: red }"
              document.head.append(style)
            }
            console.log("blocked styles finished")
          })
          yield* done
          const entries = (yield* ConsoleMessage.history(page, { level: "error" })).entries
          assert.lengthOf(entries, 2)
          assert.match(entries[0]!.text, /Content Security Policy/i)
          assert.strictEqual(entries[0]!.text, entries[1]!.text)
        }), timeout)

      it.effect(
        "records synchronous browser and script console entries before evaluation returns",
        () =>
          Effect.gen(function*() {
            // Firefox 158 sends the CSP error, a `log.entryAdded` of type `javascript`, only after the evaluation's
            // reply, so nothing orders it before the evaluation returns there. Its two console calls do precede it.
            if (name === "Firefox") {
              return
            }
            const page = yield* SharedContext.newPage
            yield* page.setContent(`<meta http-equiv="Content-Security-Policy" content="style-src 'none'">`)
            yield* page.evaluateInMainWorld(() => {
              console.log("before blocked style")
              const style = document.createElement("style")
              style.textContent = "body { color: red }"
              document.head.append(style)
              console.log("after blocked style")
            })
            const messages = (yield* ConsoleMessage.history(page)).entries
            const entries = messages.map((entry) => entry.text)
            assert.lengthOf(entries, 3, JSON.stringify(entries))
            assert.strictEqual(entries[0], "before blocked style")
            assert.match(entries[1]!, /Content Security Policy/i)
            assert.strictEqual(entries[2], "after blocked style")
            assert.deepStrictEqual(messages.map((entry) => entry.source), [
              { _tag: "Page", method: "log" },
              { _tag: "Browser", category: "security" },
              { _tag: "Page", method: "log" }
            ])
          }),
        timeout
      )

      it.effect(
        "reports the browser's own CSP and CORS errors at level error, as each browser sends them",
        () =>
          Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.route(
              "https://csp.test/**",
              () =>
                Route.fulfill(HttpServerResponse.text("<title>CSP</title><div style=\"color: red\">styled</div>", {
                  contentType: "text/html",
                  headers: { "content-security-policy": "style-src 'none'" }
                }))
            )
            yield* page.route(
              "https://cors.test/**",
              () => Route.fulfill(HttpServerResponse.text("{}", { contentType: "application/json" }))
            )
            // Each browser words these itself; what they share is the policy each names.
            const csp = /Content.Security.Policy/i
            const cors = /CORS|Access-Control|access control/i
            // Firefox 158 sends both as `log.entryAdded` of type `javascript`, the type BiDi keeps for uncaught
            // exceptions, so they arrive as exceptions. WebKitGTK 2.54.1 sends one of its CORS messages, "Fetch API
            // cannot load …", on the `javascript` channel at level `error`, which Strider reads as an uncaught
            // exception, so that one does too.
            const asExceptions = name === "Firefox"
            const corsLogged: Effect.Effect<unknown, unknown> = asExceptions
              ? yield* UncaughtException.next(page, { message: cors }).pipe(Deadline.within("5 seconds"))
              : yield* ConsoleMessage.next(page, { level: "error", text: cors }).pipe(Deadline.within("5 seconds"))
            const fetchRejected: Effect.Effect<unknown, unknown> = name === "WebKit"
              ? yield* UncaughtException.next(page, { message: /Fetch API cannot load/ }).pipe(
                Deadline.within("5 seconds")
              )
              : Effect.void
            yield* page.goto("https://csp.test/", { waitUntil: "load" })
            yield* page.evaluateInMainWorld(() => fetch("https://cors.test/data").then(() => "loaded", () => "blocked"))
            yield* Effect.exit(corsLogged)
            yield* Effect.exit(fetchRejected)
            const messages = (yield* ConsoleMessage.history(page, { level: "error" })).entries
            const errors = messages.map((entry) => entry.text)
            if (yield* supports("console.source")) {
              // Each is the browser's own: the CSP and CORS errors about security, and the failed load the blocked
              // fetch causes about the network. WebKit's failed load names Access-Control too, so it is told apart
              // first, and can't stand in for the CORS error
              const failedLoad = /^Failed to load resource/
              const expectedSource = (text: string): ConsoleMessage.Source | undefined =>
                failedLoad.test(text)
                  ? { _tag: "Browser", category: "network" }
                  : csp.test(text) || cors.test(text)
                  ? { _tag: "Browser", category: "security" }
                  : undefined
              for (const entry of messages) {
                assert.deepStrictEqual(entry.source, expectedSource(entry.text), entry.text)
              }
              const required: ReadonlyArray<readonly [string, (text: string) => boolean]> = [
                ["the CSP error", (text) => !failedLoad.test(text) && csp.test(text)],
                ["the CORS error", (text) => !failedLoad.test(text) && cors.test(text)],
                ["the failed load", (text) => failedLoad.test(text)]
              ]
              for (const [what, matches] of required) {
                assert.isTrue(errors.some(matches), `${what} among ${JSON.stringify(errors)}`)
              }
            } else {
              // Where a browser can't tell, it reports none of them as a console message
              assert.deepStrictEqual(errors, [])
            }
            const exceptions = (yield* UncaughtException.history(page)).entries.map((entry) =>
              `${entry.name}: ${entry.message}`
            )
            const reported = asExceptions ? exceptions : errors
            assert.isTrue(
              reported.some((text) => csp.test(text)),
              `a CSP error among ${JSON.stringify(reported)}`
            )
            assert.isTrue(reported.some((text) => cors.test(text)), `a CORS error among ${JSON.stringify(reported)}`)
            if (name === "Firefox") {
              assert.deepStrictEqual(errors, [])
            } else {
              assert.deepStrictEqual(
                exceptions.filter((text) => !/Fetch API cannot load/.test(text)),
                [],
                "no other exception"
              )
              assert.strictEqual(exceptions.length, name === "WebKit" ? 1 : 0, JSON.stringify(exceptions))
            }
          }),
        timeout
      )

      it.effect("reports a failed load as the browser's own network message", () =>
        Effect.gen(function*() {
          const page = yield* SharedContext.newPage
          yield* page.route(
            "https://load.test/",
            () =>
              Route.fulfill(HttpServerResponse.text("<title>Load</title><img src=\"/missing.png\">", {
                contentType: "text/html"
              }))
          )
          yield* page.route(
            "https://load.test/*.png",
            () => Route.fulfill(HttpServerResponse.text("missing", { status: 404, contentType: "text/plain" }))
          )
          const tellsSource = yield* supports("console.source")
          const failed: Effect.Effect<unknown, unknown> = tellsSource
            ? yield* ConsoleMessage.next(page, { level: "error", text: /404/ })
            : Effect.void
          yield* page.goto("https://load.test/")
          yield* failed.pipe(Deadline.within("5 seconds"))
          const messages = (yield* ConsoleMessage.history(page)).entries
          const sources = messages.map((entry) => entry.source)
          if (tellsSource) {
            assert.deepStrictEqual(
              messages.filter((entry) => /404/.test(entry.text)).map((entry) => entry.source),
              [{ _tag: "Browser", category: "network" }],
              JSON.stringify(messages.map((entry) => entry.text))
            )
          } else {
            // Firefox writes nothing to the console for a failed image; its browser messages arrive as exceptions
            assert.isFalse(sources.some((source) => source._tag === "Browser"), JSON.stringify(sources))
          }
        }), timeout)

      it.effect(
        "setContent replaces a parsed document still waiting for deferred scripts",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* SharedContext.newPage
            yield* page.goto(
              fixtureUrl(origin, "<title>Old</title><script defer src=\"/pending-script\"></script>"),
              { waitUntil: "commit" }
            )
            // Commit comes before parsing: wait for the parser to finish, while the deferred script still holds load
            yield* Expect.that(
              page.evaluateInMainWorld(() => document.readyState),
              Condition.make("parsed", (state: DocumentReadyState) => state !== "loading")
            )
            assert.strictEqual(
              yield* page.evaluateInMainWorld(() => document.readyState),
              "interactive"
            )
            yield* page.setContent("<title>Replacement</title>", { waitUntil: "domContentLoaded" }).pipe(
              Deadline.within("2 seconds")
            )
            assert.strictEqual(yield* page.title, "Replacement")
          }),
        timeout
      )

      it.effect("setContent does not use readiness from before queued input releases", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          const page = yield* SharedContext.newPage
          yield* page.goto(
            fixtureUrl(origin, "<title>Old</title><script defer src=\"/set-content-deferred.js\"></script>"),
            {
              waitUntil: "commit"
            }
          )
          const locator = page.locator("body")
          assert(locator instanceof LocatorImpl)
          const input = locator.owner.page.input
          const original = input.withPermit
          // Hold the write until the old document finishes, as an in-flight native input can do.
          const withPermit: typeof original = (effect) =>
            input.withPermits(1)(Effect.andThen(
              page.status.waitFor((status) => status._tag === "Open" && status.document.readiness === "complete").pipe(
                Effect.orDie
              ),
              effect
            ))
          yield* Effect.acquireUseRelease(
            Effect.sync(() => Object.assign(input, { withPermit })),
            () =>
              Effect.gen(function*() {
                const before = yield* page.status
                assert(before._tag === "Open" && before.document.readiness === "loading")
                yield* page.setContent(
                  "<title>New</title><script defer src=\"/set-content-deferred.js?replacement\"></script>",
                  {
                    waitUntil: "domContentLoaded"
                  }
                )
                assert.strictEqual(yield* page.title, "Deferred", "the replacement's deferred script must finish")
              }),
            () => Effect.sync(() => Object.assign(input, { withPermit: original }))
          )
        }), timeout)

      it.effect(
        "setContent reaches load and domContentLoaded with JavaScript disabled",
        () => javaScriptDisabledLoad(name),
        timeout
      )

      it.effect(
        "a context with JavaScript disabled runs no script on a page it navigates",
        () => javaScriptDisabledNavigation(name),
        timeout
      )

      it.effect("a context with JavaScript enabled runs a navigated page's script", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const created = yield* Browser.newContext({ emulation: { javaScript: "enabled" } }).pipe(Effect.exit)
            if (!(yield* supports("emulation.javaScript"))) {
              assert.deepInclude(reasonOf(created)?.reason as unknown, {
                _tag: "Unsupported",
                capability: "emulation.javaScript"
              })
              return
            }
            assert(Exit.isSuccess(created), "a context with JavaScript enabled opens")
            const page = yield* created.value.newPage
            yield* page.goto(
              fixtureUrl(origin, `<title>Static</title><script>document.title = "Script ran"</script>`),
              { waitUntil: "load" }
            )
            assert.strictEqual(yield* page.title, "Script ran")
          }))
        }), timeout)

      it.effect(
        "selects only nonnegative nth positions and keeps first and last distinct in diagnostics",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(origin, "<ul><li>One</li><li>Two</li><li>Three</li></ul>"), {
              waitUntil: "load"
            })
            const items = page.getByRole("listitem")
            assert.strictEqual(yield* items.nth(0).readText, "One")
            assert.strictEqual(yield* items.nth(1).readText, "Two")
            assert.strictEqual(yield* items.nth(2).readText, "Three")
            assert.strictEqual(yield* items.first.readText, "One")
            assert.strictEqual(yield* items.last.readText, "Three")
            for (const index of [-1, -2, -4, 3, 4]) {
              assert.strictEqual(yield* items.nth(index).count, 0, `nth(${index}) is out of range`)
              const error = reasonOf(yield* Effect.exit(items.nth(index).readText)) as Locator.LocatorError
              assert.strictEqual(error.reason._tag, "NoMatch")
              assert.strictEqual(error.locator, `page.getByRole("listitem").nth(${index})`)
            }
            const empty = page.getByRole("button")
            for (
              const [locator, suffix] of [
                [empty.nth(0), "nth(0)"],
                [empty.nth(-1), "nth(-1)"],
                [empty.first, "first"],
                [empty.last, "last"]
              ] as const
            ) {
              assert.strictEqual(yield* locator.count, 0)
              const error = reasonOf(yield* Effect.exit(locator.readText)) as Locator.LocatorError
              assert.strictEqual(error.reason._tag, "NoMatch")
              assert.strictEqual(error.locator, `page.getByRole("button").${suffix}`)
            }
          }),
        timeout
      )

      it.effect(
        "readInnerText reads an HTML element's rendered text and refuses an SVG element",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* SharedContext.newPage
            const html = `<p id="p">One<br>Two<span style="display: none"> hidden</span></p>
            <svg><text id="label" x="0" y="20">Chart</text></svg>`
            yield* page.goto(fixtureUrl(origin, html), { waitUntil: "load" })
            const paragraph = page.locator("#p")
            assert.strictEqual(yield* paragraph.readText, "OneTwo hidden")
            assert.strictEqual(yield* paragraph.readInnerText, "One\nTwo")
            const label = page.locator("#label")
            assert.strictEqual(yield* label.readText, "Chart")
            const error = yield* label.readInnerText.pipe(Effect.flip)
            assert(Locator.isLocatorError(error) && error.reason._tag === "WrongElement", String(error))
            assert.strictEqual(error.reason.expected, "an HTML element")
          }),
        timeout
      )

      it.effect("readInnerText keeps working after the page replaces HTMLElement", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          const page = yield* SharedContext.newPage
          yield* page.goto(fixtureUrl(origin, "<p id=\"p\">One<br>Two</p>"), { waitUntil: "load" })
          const paragraph = page.locator("#p")
          assert.strictEqual(yield* paragraph.readInnerText, "One\nTwo")
          yield* page.evaluateInMainWorld(() => {
            // oxlint-disable-next-line typescript/no-extraneous-class -- replaces window.HTMLElement with a dummy class
            Object.defineProperty(window, "HTMLElement", { value: class {}, configurable: true })
          })
          assert.strictEqual(yield* paragraph.readInnerText, "One\nTwo")
        }), timeout)

      it.effect("readInnerText reads an HTML element adopted from another document", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          const page = yield* SharedContext.newPage
          yield* page.goto(fixtureUrl(origin, "<iframe src=\"about:blank\"></iframe>"), { waitUntil: "load" })
          yield* page.evaluateInMainWorld(() => {
            const frame = document.querySelector("iframe")!
            const paragraph = frame.contentDocument!.createElement("p")
            paragraph.id = "adopted"
            paragraph.innerHTML = "One<br>Two"
            document.body.append(document.adoptNode(paragraph))
          })
          assert.strictEqual(yield* page.locator("#adopted").readText, "OneTwo")
          assert.strictEqual(yield* page.locator("#adopted").readInnerText, "One\nTwo")
        }), timeout)

      it.effect("fill types into an input adopted from another document", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          const page = yield* SharedContext.newPage
          yield* page.goto(fixtureUrl(origin, "<iframe src=\"about:blank\"></iframe>"), { waitUntil: "load" })
          yield* page.evaluateInMainWorld(() => {
            const frame = document.querySelector("iframe")!
            const input = frame.contentDocument!.createElement("input")
            input.id = "adopted"
            input.value = "old"
            document.body.append(document.adoptNode(input))
          })
          const input = page.locator("#adopted")
          assert.strictEqual(yield* input.readValue, "old")
          yield* input.fill("new").pipe(Deadline.within("5 seconds"))
          assert.strictEqual(yield* input.readValue, "new")
        }), timeout)

      it.effect(
        "setInputFiles sets bytes and local files on a file input adopted from another document",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(origin, "<iframe src=\"about:blank\"></iframe>"), { waitUntil: "load" })
            yield* page.evaluateInMainWorld(() => {
              const frame = document.querySelector("iframe")!
              const input = frame.contentDocument!.createElement("input")
              input.id = "adopted"
              input.type = "file"
              document.body.append(document.adoptNode(input))
            })
            yield* page.locator("#adopted").setInputFiles(
              FileInput.bytes("note.txt", "text/plain", new TextEncoder().encode("hello"))
            ).pipe(Deadline.within("5 seconds"))
            const names = yield* page.evaluateInMainWorld(() =>
              Array.from(document.querySelector<HTMLInputElement>("#adopted")!.files ?? [], (file) => file.name)
            )
            assert.deepStrictEqual(names, ["note.txt"])
            const byPath = page.locator("#adopted").setInputFiles(FileInput.local(import.meta.filename)).pipe(
              Deadline.within("5 seconds")
            )
            if (!(yield* supports("upload.otherWindowInput"))) {
              const error = yield* Effect.flip(byPath)
              assert.deepInclude((error as { readonly reason: unknown }).reason, {
                _tag: "Unsupported",
                capability: "upload.otherWindowInput"
              })
              return
            }
            yield* byPath
            const local = yield* page.evaluateInMainWorld(() =>
              Array.from(document.querySelector<HTMLInputElement>("#adopted")!.files ?? [], (file) => file.name)
            )
            assert.deepStrictEqual(local, ["contents.ts"])
          }),
        timeout
      )

      it.effect(
        "boundingBox measures a display: contents element adopted from another document",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(origin, "<iframe src=\"about:blank\"></iframe>"), { waitUntil: "load" })
            yield* page.evaluateInMainWorld(() => {
              const frame = document.querySelector("iframe")!
              const wrapper = frame.contentDocument!.createElement("div")
              wrapper.id = "adopted"
              wrapper.style.display = "contents"
              const child = frame.contentDocument!.createElement("span")
              child.textContent = "child"
              wrapper.append(child)
              document.body.append(document.adoptNode(wrapper))
            })
            const box = yield* page.locator("#adopted").boundingBox
            assert(Option.isSome(box), "no bounding box for an adopted display: contents element")
            assert.deepStrictEqual(box, yield* page.locator("#adopted span").boundingBox)
          }),
        timeout
      )

      it.effect(
        "an XPath locator from the page matches the elements of a union in document order",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(origin, "<ul><li id=\"three\">Three</li><li> One </li><li>  Two  </li></ul>"), {
              waitUntil: "load"
            })
            const items = page.locator(Locator.xpath("//li[normalize-space()='Two'] | //li[@id='three']"))
            assert.strictEqual(yield* items.count, 2)
            assert.strictEqual(yield* items.first.readText, "Three")
            assert.strictEqual(yield* items.last.readText, "Two")
          }),
        timeout
      )

      it.effect(
        "a chained XPath locator searches inside its scope, and other axes reach outside it",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* SharedContext.newPage
            yield* page.goto(
              fixtureUrl(
                origin,
                "<ul id=\"a\"><li>A1</li></ul><ul id=\"b\"><li>B1</li><li>B2</li></ul>"
              ),
              { waitUntil: "load" }
            )
            assert.strictEqual(yield* page.locator(Locator.xpath("//li")).count, 3)
            assert.strictEqual(yield* page.locator("#b").locator(Locator.xpath("//li")).count, 2)
            assert.strictEqual(yield* page.locator("#b").locator(Locator.xpath("/li")).count, 2)
            const parent = page.getByText("A1").locator(Locator.xpath(".."))
            assert.deepStrictEqual(yield* parent.readAttribute("id"), Option.some("a"))
            const next = page.locator("#a").locator(Locator.xpath("following-sibling::ul"))
            assert.deepStrictEqual(yield* next.readAttribute("id"), Option.some("b"))
          }),
        timeout
      )

      it.effect(
        "filter's has takes a relative XPath locator, evaluated from each candidate",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* SharedContext.newPage
            yield* page.goto(
              fixtureUrl(
                origin,
                "<table><tr><td>Ann</td><td>Paid</td></tr><tr><td>Bob</td><td>Due</td></tr><tr><td>Paid</td><td>Cy</td></tr></table>"
              ),
              { waitUntil: "load" }
            )
            const paid = page.locator("tr").filter({
              has: Locator.relative.locator(Locator.xpath("./td[2][.='Paid']"))
            })
            assert.strictEqual(yield* paid.count, 1)
            assert.strictEqual(yield* paid.locator("td").first.readText, "Ann")
          }),
        timeout
      )

      it.effect(
        "an XPath locator after a frame boundary starts from the iframe's document",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* SharedContext.newPage
            const child = fixtureUrl(origin, "<p>inside</p>")
            yield* page.goto(fixtureUrl(origin, `<p>outside</p><iframe src="${child}"></iframe>`), {
              waitUntil: "load"
            })
            const inside = page.frame(page.locator("iframe")).locator(Locator.xpath("//p"))
            assert.strictEqual(yield* inside.readText, "inside")
            assert.strictEqual(yield* inside.count, 1)
          }),
        timeout
      )

      it.effect("a locator chained under another counts its nth within each match", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          const page = yield* SharedContext.newPage
          yield* page.goto(
            fixtureUrl(
              origin,
              "<table><tr><td>a1</td><td>a2</td></tr><tr><td>b1</td><td>b2</td></tr><tr><td>c1</td></tr></table>"
            ),
            { waitUntil: "load" }
          )
          const second = page.getByRole("cell").nth(1).within(page.getByRole("row"))
          assert.strictEqual(yield* second.count, 2)
          assert.deepStrictEqual(
            yield* Effect.forEach(yield* second.all, (cell) => cell.readText),
            ["a2", "b2"]
          )
          // Each element once, in document order, though nested rows' scopes overlap
          const firsts = page.locator("table").locator(page.locator("tr").locator(page.locator("td").first))
          assert.deepStrictEqual(
            yield* Effect.forEach(yield* firsts.all, (cell) => cell.readText),
            ["a1", "b1", "c1"]
          )
        }), timeout)

      it.effect(
        "a locator chained in a frame reads the other locator's query in the frame's document",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* SharedContext.newPage
            const child = fixtureUrl(origin, "<div><input value=\"inner\"></div>")
            yield* page.goto(
              fixtureUrl(origin, `<div><input value="outer"></div><iframe src="${child}"></iframe>`),
              { waitUntil: "load" }
            )
            const input = page.locator("input")
            const frame = page.frame(page.locator("iframe"))
            assert.strictEqual(yield* page.locator("div").locator(input).readValue, "outer")
            assert.strictEqual(yield* frame.locator(input).readValue, "inner")
            assert.strictEqual(yield* frame.locator("div").locator(input).readValue, "inner")
            assert.strictEqual(yield* frame.locator(page.locator("div")).locator("input").readValue, "inner")
            // Built from the same frame: the frame it shares is left out
            assert.strictEqual(yield* frame.locator("div").locator(frame.locator("input")).readValue, "inner")
          }),
        timeout
      )

      it.effect("boolean locator operands start in the entered frame document", () =>
        Effect.gen(function*() {
          const { origin, crossSite } = yield* site
          const page = yield* SharedContext.newPage
          const child = fixtureUrl(crossSite, "<a>A</a><b>B</b><b>C</b>")
          yield* page.goto(fixtureUrl(origin, `<a>Parent A</a><b>Parent B</b><iframe src="${child}"></iframe>`), {
            waitUntil: "load"
          })
          const frame = page.frame(page.locator("iframe"))
          const union = frame.locator("a").or(frame.locator("b"))
          assert.deepStrictEqual(
            yield* Effect.forEach(yield* union.all, (item) => item.readText),
            ["A", "B", "C"]
          )
          assert.strictEqual(yield* frame.locator("b").and(frame.locator("b").first).readText, "B")
        }), timeout)

      it.effect(
        "waits for a sliding frame to stop before capturing an element in it",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* SharedContext.newPage
            const child = fixtureUrl(origin, `<p id="target" style="width:100px;height:40px;background:teal">still</p>`)
            yield* page.goto(
              fixtureUrl(
                origin,
                `<!doctype html><style>body{margin:0}@keyframes slide{from{left:40px}to{left:290px}}</style>
              <iframe style="position:absolute;left:40px;top:40px;width:300px;height:200px;animation:slide 1s linear infinite alternate" src="${child}"></iframe>`
              ),
              { waitUntil: "load" }
            )
            const target = page.frame(page.locator("iframe")).locator("#target")
            yield* target.pipe(Expect.toBeVisible)
            const error = yield* page.screenshot({ area: { element: target }, animations: "allow" }).pipe(
              Deadline.within("1 second"),
              Effect.flip
            )
            assert(Deadline.isTimeout(error), String(error))
            assert.include(error.message, "kept moving")
          })),
        timeout
      )

      it.effect(
        "a locator names the page it was built from, at the access it was built with",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(origin, "<button>Save</button>"), { waitUntil: "load" })
            assert.strictEqual(page.getByRole("button").page, page)
            const snapshot = yield* page.snapshot()
            const [ref] = [...snapshot.refs.keys()]
            assert.strictEqual(snapshot.ref(ref!).page, page)
            yield* Effect.scoped(Effect.gen(function*() {
              const reader = yield* page.inspect
              const button = reader.getByRole("button")
              assert.strictEqual(button.page, reader)
              const readSnapshot = yield* reader.snapshot()
              const [readRef] = [...readSnapshot.refs.keys()]
              assert.strictEqual(readSnapshot.ref(readRef!).page, reader)
              assert.strictEqual((yield* readSnapshot.ref(readRef!).normalize).page, reader)
              assert.strictEqual(yield* button.page.locator("button").readText, "Save")
            }))
          }),
        timeout
      )

      it.effect(
        "normalize names an element by the first query that finds it alone in its document",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* SharedContext.newPage
            yield* page.goto(
              fixtureUrl(
                origin,
                "<span data-testid=\"box\">Box</span><button>Save</button><div aria-label=\"Notes\"></div>" +
                  "<input placeholder=\"Search\" aria-label=\"Find\"><input aria-label=\"Find\">" +
                  "<img alt=\"Logo\" aria-label=\"Brand\"><img alt=\"Mark\" aria-label=\"Brand\">" +
                  "<span title=\"Tip\">i</span><span>Hello there</span><span id=\"slot\"></span>" +
                  "<input type=\"hidden\" name=\"token\"><b></b><b></b>"
              ),
              { waitUntil: "load" }
            )
            const named = (locator: Locator.ReadonlyLocator) => Effect.map(locator.normalize, String)
            assert.deepStrictEqual(
              yield* Effect.forEach([
                page.locator("[data-testid]"),
                page.locator("button"),
                page.locator("div[aria-label]"),
                page.locator("input[placeholder]"),
                page.locator("img").first,
                page.locator("[title]"),
                page.locator("span").nth(2),
                page.locator("span").nth(3),
                page.locator("input[type=hidden]"),
                page.locator("b").last
              ], named),
              [
                `Locator(page.getByTestId("box"))`,
                `Locator(page.getByRole("button", { name: "Save", exact: true }))`,
                `Locator(page.getByLabel("Notes", { exact: true }))`,
                `Locator(page.getByPlaceholder("Search", { exact: true }))`,
                `Locator(page.getByAltText("Logo", { exact: true }))`,
                `Locator(page.getByTitle("Tip", { exact: true }))`,
                `Locator(page.getByText("Hello there", { exact: true }))`,
                `Locator(page.locator("#slot"))`,
                `Locator(page.locator("input[name=\\"token\\"]"))`,
                `Locator(page.locator("b").nth(1))`
              ]
            )
            const reason = (locator: Locator.ReadonlyLocator) =>
              Effect.map(Effect.flip(locator.normalize), (e) => Locator.isLocatorError(e) ? e.reason._tag : e._tag)
            assert.strictEqual(yield* reason(page.locator("table")), "NoMatch")
            assert.strictEqual(yield* reason(page.locator("b")), "StrictViolation")
          }),
        timeout
      )

      it.effect(
        "normalize names a snapshot's ref in nested frames by each iframe in the document that holds it",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* SharedContext.newPage
            const inner = fixtureUrl(origin, "<button>Go</button>")
            const outer = fixtureUrl(origin, `<iframe title="Inner" src="${inner}"></iframe>`)
            yield* page.goto(fixtureUrl(origin, `<iframe name="outer" src="${outer}"></iframe>`), { waitUntil: "load" })
            yield* page.frame(page.locator("iframe")).frame(page.frame(page.locator("iframe")).locator("iframe"))
              .getByRole("button").pipe(Expect.toBeVisible)
            const snapshot = yield* page.snapshot()
            const [ref] = [...snapshot.refs].find(([, node]) => node.role.role === "button")!
            const go = yield* snapshot.ref(ref).normalize
            assert.strictEqual(
              String(go),
              `Locator(page.frame(page.frame(page.locator("iframe[name=\\"outer\\"]")).getByTitle("Inner", { exact: true })).getByRole("button", { name: "Go", exact: true }))`
            )
            assert.strictEqual(yield* go.readText, "Go")
          }),
        timeout
      )

      it.effect("normalize checks candidates in each document across a cross-site frame", () =>
        Effect.gen(function*() {
          const { origin, crossSite } = yield* site
          const page = yield* SharedContext.newPage
          const child = fixtureUrl(
            crossSite,
            "<div><button data-testid=\"duplicate\">Save</button></div><button data-testid=\"duplicate\">Other</button>"
          )
          yield* page.goto(fixtureUrl(origin, `<button>Save</button><iframe title="Editor" src="${child}"></iframe>`), {
            waitUntil: "load"
          })
          const inside = page.frame(page.getByTitle("Editor"))
          yield* inside.getByRole("button", { name: "Save" }).pipe(Expect.toBeVisible)
          const normalized = yield* inside.locator("div").locator("button").normalize
          assert.strictEqual(
            String(normalized),
            "Locator(page.frame(page.getByTitle(\"Editor\", { exact: true })).getByRole(\"button\", { name: \"Save\", exact: true }))"
          )
          assert.strictEqual(yield* normalized.readText, "Save")
          const snapshot = yield* page.snapshot()
          const [ref] = [...snapshot.refs].find(([, node]) =>
            node.name._tag === "Accessible" && node.name.value === "Other"
          )!
          const other = yield* snapshot.ref(ref).normalize
          assert.strictEqual(yield* other.readText, "Other")
          assert.strictEqual(other.page, page)
        }), timeout)

      it.effect(
        "chained locators deduplicate overlapping scopes and restore document order",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(origin, "<section><div><b>A</b></div><b>B</b></section>"), {
              waitUntil: "load"
            })
            const scopes = page.locator("section, div")
            const all = scopes.locator(page.locator("b"))
            assert.deepStrictEqual(
              yield* Effect.forEach(yield* all.all, (item) => item.readText),
              ["A", "B"]
            )
            const lasts = scopes.locator(page.locator("b").last)
            assert.deepStrictEqual(
              yield* Effect.forEach(yield* lasts.all, (item) => item.readText),
              ["A", "B"]
            )
          }),
        timeout
      )

      it.effect("a chained union keeps both operands inside the outer scope", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          const page = yield* SharedContext.newPage
          yield* page.goto(fixtureUrl(origin, "<div><button>Inside</button><a>Link</a></div><a>Outside</a>"), {
            waitUntil: "load"
          })
          const matches = page.locator("div").locator(page.locator("button").or(page.locator("a")))
          assert.deepStrictEqual(
            yield* Effect.forEach(yield* matches.all, (item) => item.readText),
            ["Inside", "Link"]
          )
        }), timeout)

      it.effect("normalize names an element in a frameset's frame", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          const page = yield* SharedContext.newPage
          const child = fixtureUrl(origin, "<button>Go</button>")
          yield* page.goto(fixtureUrl(origin, `<frameset><frame name="left" src="${child}"></frameset>`), {
            waitUntil: "load"
          })
          const button = page.frame(page.locator("frame")).getByRole("button")
          yield* button.pipe(Expect.toBeVisible)
          const go = yield* button.normalize
          assert.strictEqual(
            String(go),
            `Locator(page.frame(page.locator("frame[name=\\"left\\"]")).getByRole("button", { name: "Go", exact: true }))`
          )
          assert.strictEqual(yield* go.readText, "Go")
        }), timeout)

      it.effect(
        "a ref's normalized locator finds the element again after the page renders it anew",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(origin, "<div id=\"app\"><button>Save</button></div>"), { waitUntil: "load" })
            const snapshot = yield* page.snapshot()
            const [ref] = [...snapshot.refs].find(([, node]) => node.role.role === "button")!
            const save = yield* snapshot.ref(ref).normalize
            yield* page.evaluateInMainWorld(() => {
              document.getElementById("app")!.innerHTML = "<button>Save</button>"
            })
            assert.strictEqual(yield* save.readText, "Save")
            const stale = yield* Effect.flip(snapshot.ref(ref).normalize)
            assert.strictEqual(Locator.isLocatorError(stale) ? stale.reason._tag : stale._tag, "StaleRef")
          }),
        timeout
      )

      it.effect("an XPath locator keeps only the elements its expression selects", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          const page = yield* SharedContext.newPage
          yield* page.goto(fixtureUrl(origin, "<ul><li id=\"one\">One</li><li>Two</li></ul>"), { waitUntil: "load" })
          assert.strictEqual(yield* page.locator(Locator.xpath("//li/text() | //li[@id='one']")).count, 1)
          assert.strictEqual(yield* page.locator(Locator.xpath("//li/@id")).count, 0)
        }), timeout)

      it.effect(
        "an XPath expression that is malformed or selects no nodes fails at once with InvalidInput",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(origin, "<ul><li>One</li></ul>"), { waitUntil: "load" })
            for (const expression of ["//li[", "count(//li)", "//svg:rect"]) {
              for (
                const locator of [
                  page.locator(Locator.xpath(expression)),
                  page.locator("#missing").locator(Locator.xpath(expression))
                ]
              ) {
                const error = yield* locator.readText.pipe(Deadline.within("1 second"), Effect.flip)
                assert(Locator.isLocatorError(error), String(error))
                assert.strictEqual(error.reason._tag, "InvalidInput", expression)
                if (error.reason._tag === "InvalidInput") {
                  assert.strictEqual(error.reason.input, "selector")
                  assert.strictEqual(error.reason.expected, "an XPath expression")
                }
              }
            }
            const error = yield* page.locator(Locator.xpath("count(//li)")).count.pipe(Effect.flip)
            assert(Locator.isLocatorError(error), String(error))
            assert.strictEqual(error.locator, "page.locator(Locator.xpath(\"count(//li)\"))")
          }),
        timeout
      )

      it.effect("reads bounding boxes without visibility checks, scrolling or input", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          const page = yield* SharedContext.newPage
          yield* page.goto(
            fixtureUrl(
              origin,
              `<body style="margin:0;height:3000px">
            <input id="focus"><div id="box" style="position:absolute;left:30px;top:40px;width:20px;height:10px;transform:translate(5px,7px) scale(2);transform-origin:0 0"></div>
            <div id="hidden" style="display:none"></div>
            <div id="contents" style="display:contents"><span>child</span></div>
            <div id="invisible" style="visibility:hidden;width:20px;height:10px"></div>
            <div id="transparent" style="opacity:0;width:20px;height:10px"></div>
            <div id="zero" style="width:0;height:0"></div></body>`
            ),
            { waitUntil: "load" }
          )
          yield* page.evaluateInMainWorld(() => document.querySelector("input")!.focus())
          assert.deepStrictEqual(
            yield* page.locator("#box").boundingBox,
            Option.some({ x: 35, y: 47, width: 40, height: 20 })
          )
          assert.deepStrictEqual(yield* page.locator("#hidden").boundingBox, Option.none())
          // An element with display: contents has no box of its own: it measures what it renders
          const contents = yield* page.locator("#contents").boundingBox
          assert(Option.isSome(contents), "no bounding box for display: contents")
          assert.deepStrictEqual(contents, yield* page.locator("#contents span").boundingBox)
          for (const id of ["invisible", "transparent", "zero"]) {
            assert.isTrue(Option.isSome(yield* page.locator(`#${id}`).boundingBox))
          }
          assert.strictEqual(
            reasonOf(yield* Effect.exit(page.locator("#missing").boundingBox))?.reason?._tag,
            "NoMatch"
          )
          assert.strictEqual(
            reasonOf(yield* Effect.exit(page.locator("div").boundingBox))?.reason?._tag,
            "StrictViolation"
          )
          yield* page.evaluateInMainWorld(() => window.scrollTo(0, 200))
          assert.deepStrictEqual(
            yield* page.locator("#box").boundingBox,
            Option.some({ x: 35, y: -153, width: 40, height: 20 })
          )
          assert.deepStrictEqual(
            yield* page.evaluateInMainWorld(() => ({ scroll: scrollY, focus: document.activeElement?.id })),
            { scroll: 200, focus: "focus" }
          )
          const expired = reasonOf(yield* Effect.exit(page.locator("#box").boundingBox.pipe(Deadline.within(0))))
          assert.strictEqual(expired?._tag, "Timeout")
        }), timeout)

      it.effect(
        "adds nested cross-site frame content origins including borders and padding",
        () =>
          Effect.gen(function*() {
            const { origin, crossSite } = yield* site
            const page = yield* SharedContext.newPage
            const child = fixtureUrl(
              crossSite,
              `<body style="margin:0"><div id="target" style="position:absolute;left:11px;top:13px;width:20px;height:30px"></div></body>`
            )
            const middle = fixtureUrl(
              origin,
              `<body style="margin:0"><iframe id="inner" style="position:absolute;left:17px;top:19px;border:3px solid;padding:4px" src="${child}"></iframe></body>`
            )
            yield* page.goto(
              fixtureUrl(
                origin,
                `<body style="margin:0"><iframe id="outer" style="position:absolute;left:23px;top:29px;border:5px solid;padding:6px" src="${
                  middle.replaceAll("&", "&amp;").replaceAll("\"", "&quot;")
                }"></iframe></body>`
              ),
              { waitUntil: "load" }
            )
            const outer = page.frame(page.locator("#outer"))
            const target = outer.frame(outer.locator("#inner")).locator("#target")
            assert.deepStrictEqual(yield* target.boundingBox, Option.some({ x: 69, y: 79, width: 20, height: 30 }))
            assert.strictEqual(
              yield* page.evaluateInMainWorld(() => scrollY),
              0
            )
            yield* page.evaluateInMainWorld(() => {
              document.body.style.height = "3000px"
              window.scrollTo(0, 100)
            })
            assert.deepStrictEqual(yield* target.boundingBox, Option.some({ x: 69, y: -21, width: 20, height: 30 }))
            const expected = yield* page.evaluateInMainWorld(() => {
              const reference = document.createElement("div")
              reference.style.cssText = "position:absolute;left:69px;top:79px;width:20px;height:30px"
              document.body.append(reference)
              document.body.style.transform = "scale(2)"
              const r = reference.getBoundingClientRect()
              return { x: r.x, y: r.y, width: r.width, height: r.height }
            })
            const transformed = Option.getOrThrow(yield* target.boundingBox)
            for (const key of ["x", "y", "width", "height"] as const) {
              assert.closeTo(transformed[key], expected[key], .05, key)
            }
            yield* page.evaluateInMainWorld(() => {
              document.body.style.transform = "none"
              document.querySelector<HTMLElement>("#outer")!.style.display = "none"
            })
            assert.deepStrictEqual(yield* target.boundingBox, Option.none())
          }),
        timeout
      )

      it.effect("maps frame geometry scaled by a shadow wrapper around a slotted frame", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          const page = yield* SharedContext.newPage
          const child = fixtureUrl(
            origin,
            `<body style="margin:0"><div id="target" style="position:absolute;left:10px;top:10px;width:20px;height:20px"></div></body>`
          )
          yield* page.goto(
            fixtureUrl(
              origin,
              `<body style="margin:0"><div id="host"><iframe id="slotted" style="border:0" src="${child}"></iframe></div></body>`
            ),
            { waitUntil: "load" }
          )
          yield* page.evaluateInMainWorld(() => {
            document.querySelector("#host")!.attachShadow({ mode: "open" }).innerHTML =
              `<div style="position:absolute;left:0;top:0;transform:scale(2);transform-origin:0 0"><slot></slot></div>`
          })
          const target = page.frame(page.locator("#slotted")).locator("#target")
          // The frame's content is drawn at (20, 20) and 40px wide; adding the iframe's origin alone gives (10, 10).
          assert.deepStrictEqual(yield* target.boundingBox, Option.some({ x: 20, y: 20, width: 40, height: 40 }))
        }), timeout)

      it.effect(
        "maps slotted frame geometry scaled and zoomed inside a closed shadow root",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* SharedContext.newPage
            const child = fixtureUrl(
              origin,
              `<body style="margin:0"><div id="target" style="position:absolute;left:10px;top:10px;width:20px;height:20px;background:rgb(255,0,0)"></div></body>`
            )
            yield* page.goto(
              fixtureUrl(
                origin,
                `<body style="margin:0"><div id="host"><iframe id="slotted" style="border:0" src="${child}"></iframe></div></body>`
              ),
              { waitUntil: "load" }
            )
            yield* page.evaluateInMainWorld(() => {
              document.querySelector("#host")!.attachShadow({ mode: "closed" }).innerHTML =
                `<div style="position:absolute;left:0;top:0;zoom:1.25;transform:scale(2);transform-origin:0 0"><slot></slot></div>`
            })
            const target = page.frame(page.locator("#slotted")).locator("#target")
            const box = Option.getOrThrow(yield* target.boundingBox)
            const region = pngRegion(yield* page.screenshot(), { x: 0, y: 0, width: 100, height: 100 })
            const red = region.flatMap((pixel, index) =>
              pixel[0]! > 240 && pixel[1]! < 10 && pixel[2]! < 10
                ? [{ x: index % 100, y: Math.floor(index / 100) }]
                : []
            )
            const painted = {
              x: Math.min(...red.map((p) => p.x)),
              y: Math.min(...red.map((p) => p.y)),
              width: Math.max(...red.map((p) => p.x)) - Math.min(...red.map((p) => p.x)) +
                1,
              height: Math.max(...red.map((p) => p.y)) - Math.min(...red.map((p) => p.y)) +
                1
            }
            // Stock WebKit paints iframe contents differently from coincident slotted light-DOM boxes.
            // Native paint is the reference here; rasterized edges may differ by one pixel.
            assert.isAbove(red.length, 0)
            for (const key of ["x", "y", "width", "height"] as const) {
              assert.closeTo(box[key], painted[key], key === "x" || key === "y" ? 1 : .0001, key)
            }
          }),
        timeout
      )

      it.effect("maps browser rects through a rotated closed-slot frame", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          const page = yield* SharedContext.newPage
          const child = fixtureUrl(
            origin,
            `<body style="margin:0"><div id="target" style="position:absolute;left:10px;top:20px;width:30px;height:40px"></div></body>`
          )
          yield* page.goto(
            fixtureUrl(
              origin,
              `<body style="margin:0"><div id="host"><iframe id="frame" style="border:0" src="${child}"></iframe></div></body>`
            ),
            { waitUntil: "load" }
          )
          yield* page.evaluateInMainWorld(() => {
            document.querySelector("#host")!.attachShadow({ mode: "closed" }).innerHTML =
              `<div style="position:absolute;left:100px;top:100px;transform:rotate(90deg);transform-origin:0 0"><slot></slot></div>`
          })
          const target = page.frame(page.locator("#frame")).locator("#target")
          const box = Option.getOrThrow(yield* target.boundingBox)
          for (const [key, expected] of Object.entries({ x: 40, y: 110, width: 40, height: 30 })) {
            assert.closeTo(box[key as keyof typeof box], expected, .05, key)
          }
        }), timeout)

      for (
        const rule of [
          { name: "scaling", css: "transform:scale(2,3)", world: "" },
          { name: "rotation and skew", css: "transform:rotate(31deg) skew(17deg,-8deg)", world: "" },
          { name: "nested CSS zoom", css: "zoom:1.5;transform:scale(.8,1.2)", world: "zoom:1.25" },
          { name: "reflection", css: "transform:scale(-1,1)", world: "" },
          {
            name: "auto-rotating motion path",
            css: "offset-path:path('M 0 0 L 100 100');offset-distance:50%;offset-rotate:auto;offset-anchor:0 0",
            world: ""
          },
          {
            name: "motion path at a corner",
            css:
              "offset-path:path('M 0 0 H 100 V 100');offset-distance:50%;offset-rotate:auto -45deg;offset-anchor:0 0",
            world: ""
          },
          {
            name: "motion path at a calculated distance",
            css:
              "offset-path:path('M 0 0 H 100 V 100');offset-distance:calc(75% + 5px);offset-rotate:auto;offset-anchor:0 0",
            world: ""
          },
          {
            name: "auto-rotating circle motion path",
            css: "offset-path:circle(50px at 50px 50px);offset-distance:25%;offset-rotate:auto;offset-anchor:0 0",
            world: ""
          },
          {
            name: "3D and perspective",
            css: "transform:rotateY(35deg) rotateX(20deg) translateZ(25px)",
            world: "perspective:600px;perspective-origin:0 0"
          },
          {
            name: "zoomed preserved 3D",
            css: "zoom:1.5;transform:rotateY(35deg) rotateX(20deg) translateZ(25px)",
            world:
              "zoom:1.25;transform:rotateY(20deg);transform-style:preserve-3d;perspective:600px;perspective-origin:0 0"
          },
          {
            name: "zoomed preserved 3D across camera plane",
            css: "zoom:1.25;transform:translateZ(120px) rotateY(75deg)",
            world: "transform-style:preserve-3d;perspective:100px;perspective-origin:0 0"
          },
          {
            name: "grouped 3D flattening",
            css: "transform:rotateY(35deg) rotateX(20deg) translateZ(25px)",
            world:
              "transform:rotateY(20deg);transform-style:preserve-3d;opacity:.8;perspective:600px;perspective-origin:0 0"
          }
        ]
      ) {
        it.effect(`composes browser rects through frame ${rule.name}`, () =>
          Effect.gen(function*() {
            const { origin, crossSite } = yield* site
            const page = yield* SharedContext.newPage
            const targetStyle = "position:absolute;left:10px;top:20px;width:30px;height:40px"
            const child = fixtureUrl(
              crossSite,
              `<body style="margin:0"><div id="target" style="${targetStyle}"></div></body>`
            )
            const boxStyle =
              `position:absolute;left:40px;top:60px;width:200px;height:150px;border:3px solid;padding:4px;box-sizing:content-box;transform-origin:0 0;${rule.css}`
            yield* page.goto(
              fixtureUrl(
                origin,
                `<body style="margin:0;width:3000px;height:3000px"><div style="position:absolute;left:20px;top:30px;width:800px;height:800px;${rule.world}"><iframe id="frame" style="${boxStyle}" src="${child}"></iframe><div style="${boxStyle};pointer-events:none"><div style="position:relative;width:200px;height:150px"><div id="expected" style="${targetStyle}"></div></div></div></div></body>`
              ),
              { waitUntil: "load" }
            )
            const target = page.frame(page.locator("#frame")).locator("#target")
            for (const scrolled of [false, true]) {
              if (scrolled) {
                yield* page.evaluateInMainWorld(() => scrollTo(80, 70))
              }
              // The reference is rendered by the browser in the same parent transform, without a frame boundary.
              // The rect contract reads the browser rect, including its camera clipping convention.
              const expected = yield* page.evaluateInMainWorld(() => {
                const r = document.querySelector("#expected")!.getBoundingClientRect()
                return { x: r.x, y: r.y, width: r.width, height: r.height }
              })
              const direct = Option.getOrThrow(yield* page.locator("#expected").boundingBox)
              for (const key of ["x", "y", "width", "height"] as const) {
                assert.closeTo(direct[key], expected[key], .05, `direct ${rule.name} ${key}, scrolled=${scrolled}`)
              }
              if (
                ![
                  "scaling",
                  "rotation and skew",
                  "nested CSS zoom",
                  "reflection",
                  "auto-rotating motion path",
                  "motion path at a calculated distance"
                ].includes(rule.name) &&
                (yield* frameRectRefused(target.boundingBox))
              ) {
                continue
              }
              const box = Option.getOrThrow(yield* target.boundingBox)
              for (const key of ["x", "y", "width", "height"] as const) {
                assert.closeTo(box[key], expected[key], .05, `${rule.name} ${key}, scrolled=${scrolled}`)
              }
            }
          }), timeout)
      }

      it.effect(
        "composes a child browser rect through nested cross-origin counter-rotations",
        () =>
          Effect.gen(function*() {
            const { origin, crossSite } = yield* site
            const page = yield* SharedContext.newPage
            const targetStyle =
              "position:absolute;left:10px;top:20px;width:30px;height:40px;transform:rotate(12deg);transform-origin:0 0"
            const child = fixtureUrl(
              origin,
              `<body style="margin:0"><div id="target" style="${targetStyle}"></div></body>`
            )
            const innerStyle =
              "position:absolute;left:30px;top:40px;width:100px;height:80px;border:2px solid;padding:3px;transform:rotate(-25deg) scale(1.2,.8);transform-origin:0 0;box-sizing:content-box"
            const middle = fixtureUrl(
              crossSite,
              `<body style="margin:0"><iframe id="inner" style="${innerStyle}" src="${child}"></iframe></body>`
            )
            const outerStyle =
              "position:absolute;left:300px;top:200px;width:300px;height:250px;border:3px solid;padding:4px;transform:rotate(25deg) scale(.7,1.3);transform-origin:0 0;box-sizing:content-box"
            yield* page.goto(
              fixtureUrl(
                origin,
                `<body style="margin:0"><iframe id="outer" style="${outerStyle}" src="${
                  middle.replaceAll("&", "&amp;").replaceAll("\"", "&quot;")
                }"></iframe><div style="${outerStyle};pointer-events:none"><div style="position:relative;width:300px;height:250px"><div style="${innerStyle}"><div style="position:relative;width:100px;height:80px"><div id="expected" style="${targetStyle}"></div></div></div></div></div></body>`
              ),
              { waitUntil: "load" }
            )
            const outer = page.frame(page.locator("#outer"))
            const target = outer.frame(outer.locator("#inner")).locator("#target")
            // Replace the reference element by its child-document rect before the frame transforms.
            const childRect = yield* page.evaluateInMainWorld((css) => {
              const el = document.createElement("div")
              el.style.cssText = css
              document.body.append(el)
              const r = el.getBoundingClientRect()
              el.remove()
              return { x: r.x, y: r.y, width: r.width, height: r.height }
            }, targetStyle)
            yield* page.evaluateInMainWorld((r) => {
              const el = document.querySelector<HTMLElement>("#expected")!
              Object.assign(el.style, {
                left: `${r.x}px`,
                top: `${r.y}px`,
                width: `${r.width}px`,
                height: `${r.height}px`,
                transform: "none"
              })
            }, childRect)
            const expected = yield* page.evaluateInMainWorld(() => {
              const r = document.querySelector("#expected")!.getBoundingClientRect()
              return { x: r.x, y: r.y, width: r.width, height: r.height }
            })
            const box = Option.getOrThrow(yield* target.boundingBox)
            for (const key of ["x", "y", "width", "height"] as const) {
              assert.closeTo(box[key], expected[key], .05, key)
            }
          }),
        timeout
      )

      it.effect(
        "maps fractional inline bounding geometry through a rotated cross-origin frame",
        () =>
          Effect.gen(function*() {
            const { origin, crossSite } = yield* site
            const page = yield* SharedContext.newPage
            const text = "<span id=\"target\" style=\"font:13.3px serif\">fractional glyphs</span>"
            const child = fixtureUrl(crossSite, `<body style="margin:0">${text}</body>`)
            const style =
              "position:absolute;left:70px;top:90px;width:200px;height:150px;border:3px solid;padding:4px;box-sizing:content-box;transform:rotate(33deg) skew(9deg);transform-origin:0 0"
            yield* page.goto(
              fixtureUrl(
                origin,
                `<body style="margin:0"><iframe id="frame" style="${style}" src="${child}"></iframe><div style="${style}"><div style="position:relative;width:200px;height:150px">${
                  text.replace("id=\"target\"", "id=\"expected\"")
                }</div></div></body>`
              ),
              { waitUntil: "load" }
            )
            const target = page.frame(page.locator("#frame")).locator("#target")
            const expected = yield* page.evaluateInMainWorld(() => {
              const r = document.querySelector("#expected")!.getBoundingClientRect()
              return { x: r.x, y: r.y, width: r.width, height: r.height }
            })
            const box = Option.getOrThrow(yield* target.boundingBox)
            for (const key of ["x", "y", "width", "height"] as const) {
              assert.closeTo(box[key], expected[key], .05, key)
            }
          }),
        timeout
      )

      it.effect("composes the SVG browser rect through a transformed frame", () =>
        Effect.gen(function*() {
          const { origin, crossSite } = yield* site
          const page = yield* SharedContext.newPage
          const svg =
            "<svg width=\"200\" height=\"150\"><rect id=\"target\" x=\"13\" y=\"17\" width=\"30\" height=\"20\" transform=\"rotate(23 13 17)\" fill=\"red\"/></svg>"
          const child = fixtureUrl(crossSite, `<body style="margin:0">${svg}</body>`)
          const style =
            "position:absolute;left:80px;top:90px;width:200px;height:150px;border:3px solid;padding:4px;box-sizing:content-box;transform:rotate(-17deg) scale(.8,1.2);transform-origin:0 0"
          yield* page.goto(
            fixtureUrl(
              origin,
              `<body style="margin:0"><iframe id="frame" style="${style}" src="${child}"></iframe><div style="${style}"><div style="position:relative;width:200px;height:150px">${
                svg.replace("id=\"target\"", "id=\"expected\"")
              }</div></div></body>`
            ),
            { waitUntil: "load" }
          )
          const target = page.frame(page.locator("#frame")).locator("#target")
          const childRect = yield* page.evaluateInMainWorld((url: string) => {
            // A same-document SVG copy supplies the browser's own rect, before frame composition.
            const container = document.createElement("div")
            container.style.cssText = "position:absolute;left:0;top:0"
            container.innerHTML = url
            document.body.append(container)
            const r = container.querySelector("#target")!.getBoundingClientRect()
            container.remove()
            return { x: r.x, y: r.y, width: r.width, height: r.height }
          }, svg)
          yield* page.evaluateInMainWorld((r) => {
            const el = document.querySelector("#expected")!
            const box = document.createElement("div")
            box.style.cssText = `position:absolute;left:${r.x}px;top:${r.y}px;width:${r.width}px;height:${r.height}px`
            el.closest("svg")!.replaceWith(box)
            box.id = "expected"
          }, childRect)
          const expected = yield* page.evaluateInMainWorld(() => {
            const r = document.querySelector("#expected")!.getBoundingClientRect()
            return { x: r.x, y: r.y, width: r.width, height: r.height }
          })
          const box = Option.getOrThrow(yield* target.boundingBox)
          for (const key of ["x", "y", "width", "height"] as const) {
            assert.closeTo(box[key], expected[key], .05, key)
          }
        }), timeout)

      it.effect("reads the browser rect of an auto-rotating motion-path target", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          const page = yield* SharedContext.newPage
          yield* page.goto(
            fixtureUrl(
              origin,
              `<body style="margin:0"><div id="target" style="position:absolute;left:200px;top:100px;width:30px;height:20px;offset-path:path('M 0 0 L 100 100');offset-distance:50%;offset-rotate:auto;offset-anchor:0 0"></div></body>`
            ),
            { waitUntil: "load" }
          )
          const expected = yield* page.evaluateInMainWorld(() => {
            const r = document.querySelector("#target")!.getBoundingClientRect()
            return { x: r.x, y: r.y, width: r.width, height: r.height }
          })
          assert.deepStrictEqual(yield* page.locator("#target").boundingBox, Option.some(expected))
        }), timeout)

      // ── Evaluation and handles ──

      it.effect(
        "evaluates by value in the isolated world, and in the main world when asked",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(fixtureUrl(origin, `<script>window.secret = 42</script><p id="x">hello</p>`), {
                waitUntil: "load"
              })
              // An own `__proto__` key arrives as data, and the object inherits nothing of it
              const parsed = yield* page.evaluateInMainWorld(
                () => JSON.parse(`{"__proto__": {"isAdmin": true}}`) as Record<string, unknown>
              )
              assert.deepStrictEqual(Object.keys(parsed), ["__proto__"])
              assert.strictEqual(Object.getPrototypeOf(parsed), Object.prototype)
              assert.isUndefined(parsed["isAdmin"])
              if (
                yield* isolatedRefused(page.evaluate(() => 1))
              ) {
                assert.strictEqual(
                  yield* page.evaluateInMainWorld(() => (window as unknown as { secret: number }).secret),
                  42
                )
                return
              }
              const value = yield* page.evaluate(() => ({
                n: 1,
                when: new Date(0),
                set: new Set([1, 2]),
                map: new Map([["a", 1]]),
                big: 10n,
                nan: NaN,
                nested: { list: [1, "two", null] }
              }))
              assert.strictEqual(value.n, 1)
              assert.instanceOf(value.when, Date)
              assert.strictEqual(value.when.getTime(), 0)
              assert.deepStrictEqual([...value.set], [1, 2])
              assert.strictEqual(value.map.get("a"), 1)
              assert.strictEqual(value.big, 10n)
              assert.isNaN(value.nan)
              assert.deepStrictEqual(value.nested, { list: [1, "two", null] })
              assert.strictEqual(
                yield* page.evaluate(
                  (a: number, b: number) => a + b,
                  1,
                  2
                ),
                3
              )
              // The isolated world doesn't see the page's globals; the main world does
              assert.strictEqual(
                yield* page.evaluate(() => typeof (window as unknown as { secret?: number }).secret),
                "undefined"
              )
              assert.strictEqual(
                yield* page.evaluateInMainWorld(() => (window as unknown as { secret: number }).secret),
                42
              )
              // Both worlds share the document
              assert.strictEqual(
                yield* page.evaluate(() => document.getElementById("x")!.textContent),
                "hello"
              )
            }))
          }),
        timeout
      )

      it.effect("preserves Map arguments in the evaluated callback", () =>
        Effect.gen(function*() {
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            const evaluate = yield* evaluator(page)
            assert.strictEqual(
              yield* evaluate((value) => value instanceof Map && value.get("suffix"), new Map([["suffix", "!"]])),
              "!"
            )
          }))
        }), timeout)

      it.effect("passes the keys that Object.prototype has, at any depth of an argument", () =>
        Effect.gen(function*() {
          const page = yield* SharedContext.newPage
          const evaluate = yield* evaluator(page)
          // The page's own names, and `toSource`, which Firefox refuses though not every browser has it
          const names = yield* page.evaluateInMainWorld(() => Object.getOwnPropertyNames(Object.prototype))
          const keys = [...new Set([...names, "toSource"])]
          const object = Object.fromEntries(keys.map((key, index) => [key, index]))
          const entries = (value: object) => Object.keys(value).map((key) => `${key}=${(value as any)[key]}`)
          const expected = keys.map((key, index) => `${key}=${index}`)
          assert.deepStrictEqual(yield* evaluate(entries, object), expected)
          assert.deepStrictEqual(yield* page.evaluateInMainWorld(entries, object), expected)
          const handle = yield* page.evaluateHandleInMainWorld(() => ({ held: true }))
          assert.deepStrictEqual(
            yield* page.evaluateInMainWorld(
              (value: any, target: any) => [
                Object.keys(value.list[0]).join(),
                Object.keys(value.map.get("constructor")).join(),
                Object.keys([...value.set][0]).join(),
                value.holder.valueOf === target,
                Object.is(value.zero, -0),
                Number.isNaN(value.nan),
                value.date instanceof Date && value.date.getTime() === 0,
                "absent" in value && value.absent === undefined
              ],
              {
                list: [JSON.parse(`{"__proto__":1}`)],
                map: new Map([["constructor", { toString: 2 }]]),
                set: new Set([{ hasOwnProperty: 3 }]),
                holder: { valueOf: handle },
                zero: -0,
                nan: NaN,
                date: new Date(0),
                absent: undefined
              },
              handle
            ),
            ["__proto__", "toString", "hasOwnProperty", true, true, true, true, true]
          )
        }).pipe(Effect.scoped), timeout)

      it.effect("preserves tagged arguments recursively in the evaluated callback", () =>
        Effect.gen(function*() {
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            const evaluate = yield* evaluator(page)
            assert.strictEqual(
              yield* evaluate(
                (set, date, regexp, nested) => {
                  const map = nested.items[0]!
                  const key = Array.from(map.keys())[0]!
                  const values = map.get(key)!
                  return set instanceof Set && set.has(3) &&
                    date instanceof Date && date.toISOString() === "2020-01-02T00:00:00.000Z" &&
                    regexp instanceof RegExp && regexp.source === "a+" && regexp.flags === "gi" &&
                    map instanceof Map && key.id === 1 && values instanceof Set &&
                    values.has(undefined) && values.has(42n) && values.has(NaN) && values.has(Infinity) &&
                    Object.is(nested.zero, -0) && nested.absent === undefined && nested.nil === null
                },
                new Set([3]),
                new Date("2020-01-02"),
                /a+/gi,
                {
                  items: [new Map([[{ id: 1 }, new Set([undefined, 42n, NaN, Infinity])]])],
                  zero: -0,
                  absent: undefined,
                  nil: null
                }
              ),
              true
            )
          }))
        }), timeout)

      it.effect("leaves the callback's free identifiers to its realm", () =>
        Effect.gen(function*() {
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            const evaluate = yield* evaluator(page)
            // Names the argument wrapper might bind must resolve as they would in the callback's own realm
            assert.deepStrictEqual(
              yield* evaluate((value: number) => [
                // @ts-expect-error: undeclared on purpose
                typeof kinds,
                // @ts-expect-error: undeclared on purpose
                typeof args,
                // @ts-expect-error: undeclared on purpose
                typeof decode,
                value
              ], 1),
              ["undefined", "undefined", "undefined", 1]
            )
          }))
        }), timeout)

      it.effect("resolves callback globals and arrow arguments in the page realm", () =>
        Effect.gen(function*() {
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            assert.strictEqual(
              yield* page.evaluateInMainWorld(() => {
                // The arrow must not inherit adapter arguments
                return typeof arguments
              }),
              "undefined"
            )
            yield* page.evaluateInMainWorld(() => {
              for (const name of ["kinds", "args", "decode", "helper", "fn", "arguments"]) {
                Object.defineProperty(globalThis, name, { value: `page:${name}`, configurable: true })
              }
            })
            assert.deepStrictEqual(
              yield* page.evaluateInMainWorld(async (value) => [
                // @ts-expect-error: these free names refer to page globals
                kinds,
                // @ts-expect-error: these free names refer to page globals
                args,
                // @ts-expect-error: these free names refer to page globals
                decode,
                // @ts-expect-error: these free names refer to page globals
                helper,
                // @ts-expect-error: these free names refer to page globals
                fn,
                // The arrow reads the page global
                arguments,
                value
              ], 7),
              ["page:kinds", "page:args", "page:decode", "page:helper", "page:fn", "page:arguments", 7]
            )
            assert.deepStrictEqual(
              yield* page.evaluateInMainWorld(function(value) {
                return [arguments.length, arguments[0], value]
              }, 7),
              [1, 7, 7]
            )
          }))
        }), timeout)

      it.effect(
        "fails with what was thrown when a promise rejects, with or without a stack for it",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const url = fixtureUrl(
                origin,
                // The slow script leaves the page loading while Strider would have the chance to evaluate in it
                `<script src="/slow.js"></script><script>window.early = Promise.reject(new Error("early")); window.bare = Promise.reject(new TypeError())</script>`
              )
              const isolated = yield* supports("isolatedWorlds")
              const thrown = Effect.fnUntraced(function*(
                read: Effect.Effect<unknown, Page.PageError | Target.TargetGone | Deadline.Timeout, Scope.Scope>
              ) {
                const error = yield* Effect.scoped(Effect.flip(read))
                // Any other failure reads as itself, so that it shows where it differs
                return error._tag === "PageError" && error.reason._tag === "EvaluationThrown"
                  ? error.reason.exception
                  : { name: error._tag, message: error.message, stack: Option.none<string>() }
              })
              const named = (thrown: { readonly name: string; readonly message: string }) => ({
                name: thrown.name,
                message: thrown.message
              })

              // Firefox has no stack for these: two the page made, and a browser API's, before anything was evaluated
              yield* page.goto(url, { waitUntil: "load" })
              const decode = isolated
                ? yield* thrown(page.evaluate(() => document.createElement("img").decode()))
                : undefined
              const early = yield* thrown(page.evaluateInMainWorld(() => (window as any).early))
              const bare = yield* thrown(page.evaluateInMainWorld(() => (window as any).bare))
              // All are read before any is checked, so a failure shows each that differs
              assert.deepStrictEqual({
                // Each browser words its message its own way. A stack on Firefox means it reports these itself
                decode: decode === undefined
                  ? undefined
                  : { name: decode.name, stack: name === "Firefox" && Option.isSome(decode.stack) },
                early: { ...named(early), stack: name === "Firefox" && Option.isSome(early.stack) },
                bare: { ...named(bare), stack: name === "Firefox" && Option.isSome(bare.stack) }
              }, {
                decode: isolated ? { name: "EncodingError", stack: false } : undefined,
                early: { name: "Error", message: "early", stack: false },
                // With no stack there is only Firefox's text, which is the name alone
                bare: name === "Firefox"
                  ? { name: "Error", message: "TypeError", stack: false }
                  : { name: "TypeError", message: "", stack: false }
              })

              // Whether Firefox has a stack for these depends on when it ends the replaced document's realm
              yield* page.addInitScript({ source: "window.initialized = true" })
              yield* page.goto(url, { waitUntil: "load" })
              const typeError = async () => {
                throw new TypeError("async")
              }
              const results = {
                value: named(yield* thrown(page.evaluateInMainWorld(typeError))),
                handle: named(yield* thrown(page.evaluateHandleInMainWorld(typeError))),
                string: named(
                  yield* thrown(page.evaluateInMainWorld(() => Promise.reject("text")))
                ),
                thenable: named(
                  yield* thrown(page.evaluateInMainWorld(() => ({
                    // oxlint-disable-next-line unicorn/no-thenable -- a thenable is the case
                    then: (_: unknown, reject: (error: Error) => void) => reject(new RangeError("thenable"))
                  })))
                )
              }
              const asyncError = { name: "TypeError", message: "async" }
              assert.deepStrictEqual(results, {
                value: asyncError,
                handle: asyncError,
                string: { name: "Error", message: "text" },
                thenable: { name: "RangeError", message: "thenable" }
              })
            }))
          }),
        timeout
      )

      it.effect("fails with what was thrown, and with the path to what can't cross", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(origin, `<p>hi</p>`), { waitUntil: "load" })
            const evaluate = yield* evaluator(page)
            const thrown = reasonOf(
              yield* Effect.exit(evaluate(() => {
                throw new TypeError("boom")
              }))
            )
            assert.strictEqual(thrown?._tag, "PageError")
            const reason = (thrown as unknown as Page.PageError).reason
            assert.strictEqual(reason._tag, "EvaluationThrown")
            if (reason._tag === "EvaluationThrown") {
              assert.strictEqual(reason.exception.name, "TypeError")
              assert.strictEqual(reason.exception.message, "boom")
            }
            const rejected = reasonOf(
              yield* Effect.exit(evaluate(() => Promise.reject(new Error("later"))))
            )
            assert.strictEqual((rejected as unknown as Page.PageError).reason._tag, "EvaluationThrown")
            // A function inside an object argument is refused, not left out
            const argument = reasonOf(
              yield* Effect.exit(evaluate((value: { readonly cb: () => number }) => value.cb(), {
                cb: () => 1
              }))
            )
            assert.deepInclude((argument as unknown as Page.PageError).reason, {
              _tag: "NotSerializable",
              path: "args[0].cb"
            })
            const node = reasonOf(
              yield* Effect.exit(evaluate(() => document.body as unknown))
            )
            const nodeReason = (node as unknown as Page.PageError).reason
            assert.strictEqual(nodeReason._tag, "NotSerializable")
            const error = reasonOf(
              yield* Effect.exit(evaluate(() => new Error("x") as unknown))
            )
            assert.deepInclude((error as unknown as Page.PageError).reason, {
              _tag: "NotSerializable",
              path: "result",
              hint: "Errors don't cross by value; return { name, message, stack } yourself, or use evaluateHandle"
            })
          }))
        }), timeout)

      it.effect(
        "refuses a built-in browser object by name, and a value too deep as too deep",
        () =>
          Effect.gen(function*() {
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const evaluate = yield* evaluator(page)
              const refusal = Effect.fnUntraced(function*(fn: () => unknown) {
                const failure = reasonOf(yield* Effect.exit(evaluate(fn))) as unknown as Page.PageError
                assert.strictEqual(failure.reason._tag, "NotSerializable")
                return failure.reason as { readonly path: string; readonly hint: string }
              })
              const url = yield* refusal(() => ({ url: new URL("https://example.com/") as unknown }))
              assert.strictEqual(url.path, "result.url")
              assert.include(url.hint, "Built-in browser objects")
              const params = yield* refusal(() => new URLSearchParams("x=1") as unknown)
              assert.strictEqual(params.path, "result")
              assert.include(params.hint, "Built-in browser objects")
              const measure = yield* refusal(() => {
                performance.mark("start")
                performance.measure("measure", "start")
                return performance.getEntriesByType("measure") as unknown
              })
              assert.strictEqual(measure.path, "result[0]")
              assert.include(measure.hint, "Built-in browser objects")
              const deep = yield* refusal(() => {
                let value: unknown = { leaf: 1 }
                for (let i = 0; i < 80; i++) {
                  value = { value }
                }
                return value
              })
              assert.include(deep.hint, "nested deeper")
              // What a thenable settles to is refused as any other result is
              const settled = yield* refusal(() => ({
                // oxlint-disable-next-line unicorn/no-thenable -- tests awaiting a thenable
                then(resolve: (value: unknown) => void) {
                  resolve({ url: new URL("https://example.com/") })
                }
              }))
              assert.strictEqual(settled.path, "result.url")
              assert.include(settled.hint, "Built-in browser objects")
              const settledDeep = yield* refusal(() => ({
                // oxlint-disable-next-line unicorn/no-thenable -- tests awaiting a thenable
                then(resolve: (value: unknown) => void) {
                  let value: unknown = { leaf: 1 }
                  for (let i = 0; i < 80; i++) {
                    value = { value }
                  }
                  resolve(value)
                }
              }))
              assert.include(settledDeep.hint, "nested deeper")
            }))
          }),
        timeout
      )

      it.effect(
        "gives what a result holds twice as one object, and refuses a cycle as one",
        () =>
          Effect.gen(function*() {
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const evaluate = yield* evaluator(page)
              const held = (yield* evaluate(() => {
                const object = { a: 1 }
                const array = [1]
                const map = new Map([["k", object]])
                const set = new Set([1])
                const date = new Date(0)
                const pattern = /a/g
                return [object, object, array, array, map, map, set, set, date, date, pattern, pattern] as unknown
              })) as Array<unknown>
              assert.deepStrictEqual(held, [
                { a: 1 },
                { a: 1 },
                [1],
                [1],
                new Map([["k", { a: 1 }]]),
                new Map([["k", { a: 1 }]]),
                new Set([1]),
                new Set([1]),
                new Date(0),
                new Date(0),
                /a/g,
                /a/g
              ])
              for (const at of [0, 2, 4, 6]) {
                assert.strictEqual(held[at], held[at + 1])
              }
              // The only contents are in the key of a map entry that is left out
              const dropped = yield* evaluate(() => {
                const object = { a: 1 }
                return {
                  m: new Map([[object, () => 1]]),
                  y: object
                } as unknown
              })
              assert.deepStrictEqual(dropped, { m: new Map(), y: { a: 1 } })
              for (
                const [fn, path] of [
                  [() => {
                    const object: Record<string, unknown> = { a: 1 }
                    object.self = object
                    return object as unknown
                  }, "result.self"],
                  [() => {
                    const array: Array<unknown> = []
                    array.push({ array })
                    return array as unknown
                  }, "result[0].array"]
                ] as const
              ) {
                const failure = reasonOf(yield* Effect.exit(evaluate(fn))) as unknown as Page.PageError
                assert.deepInclude(failure.reason, {
                  _tag: "NotSerializable",
                  path,
                  hint: "The value refers to itself, which can't cross by value"
                })
              }
            }))
          }),
        timeout
      )

      it.effect("serializes a user event class as its data", () =>
        Effect.gen(function*() {
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            const plain = yield* page.evaluateInMainWorld(() => {
              class UserEvents {
                readonly count = 1
                addEventListener() {}
                removeEventListener() {}
                dispatchEvent() {
                  return true
                }
              }
              return new UserEvents() as unknown
            })
            assert.deepStrictEqual(plain, { count: 1 })
            const records = yield* page.evaluateInMainWorld(() => {
              class Surface {
                width = 640
                height = 480
                close() {}
              }
              return {
                surface: new Surface(),
                timing: {
                  name: "render",
                  entryType: "custom",
                  startTime: 1,
                  duration: 2,
                  toJSON() {
                    return {
                      name: this.name,
                      entryType: this.entryType,
                      startTime: this.startTime,
                      duration: this.duration
                    }
                  }
                },
                rect: {
                  x: 0,
                  y: 0,
                  width: 10,
                  height: 20,
                  top: 0,
                  right: 10,
                  bottom: 20,
                  left: 0,
                  toJSON() {
                    return {
                      x: this.x,
                      y: this.y,
                      width: this.width,
                      height: this.height,
                      top: this.top,
                      right: this.right,
                      bottom: this.bottom,
                      left: this.left
                    }
                  }
                }
              } as unknown
            })
            assert.deepStrictEqual(records, {
              surface: { width: 640, height: 480 },
              timing: { name: "render", entryType: "custom", startTime: 1, duration: 2 },
              rect: { x: 0, y: 0, width: 10, height: 20, top: 0, right: 10, bottom: 20, left: 0 }
            })
          }))
        }), timeout)

      it.effect("a handle inside an object argument crosses as itself", () =>
        Effect.gen(function*() {
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            const handle = yield* page.evaluateHandleInMainWorld(() => {
              const x = { y: 1 }
              Reflect.set(window, "x", x)
              return x
            })
            assert.isTrue(
              yield* page.evaluateInMainWorld(
                (arg: { readonly foo: unknown }) => arg.foo === Reflect.get(window, "x"),
                { foo: handle }
              )
            )
          }))
        }), timeout)

      it.effect("a handle inside an array argument crosses as itself", () =>
        Effect.gen(function*() {
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            const handle = yield* page.evaluateHandleInMainWorld(() => {
              const x = { y: 1 }
              Reflect.set(window, "x", x)
              return x
            })
            assert.isTrue(
              yield* page.evaluateInMainWorld(
                (arg: ReadonlyArray<unknown>) => arg[0] === Reflect.get(window, "x"),
                [handle]
              )
            )
          }))
        }), timeout)

      it.effect("a handle two levels inside an argument crosses as itself", () =>
        Effect.gen(function*() {
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            const handle = yield* page.evaluateHandleInMainWorld(() => {
              const x = { y: 1 }
              Reflect.set(window, "x", x)
              return x
            })
            assert.isTrue(
              yield* page.evaluateInMainWorld(
                (arg: { readonly a1: { readonly foo: unknown } }) => arg.a1.foo === Reflect.get(window, "x"),
                { a1: { foo: handle } }
              )
            )
          }))
        }), timeout)

      it.effect("a handle from another realm inside an argument fails at its own path", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            const inner = fixtureUrl(origin, "<p>inner</p>")
            yield* page.goto(fixtureUrl(origin, `<iframe src="${inner}"></iframe>`), { waitUntil: "load" })
            const tree = yield* page.frames.waitFor((tree) =>
              tree.children.length === 1 && tree.children[0]!.url === inner
            )
            const frame = yield* page.frameById(tree.children[0]!.id)
            const handle = yield* page.evaluateHandleInMainWorld(() => ({ y: 1 }))
            const failure = reasonOf(
              yield* Effect.exit(frame.evaluateInMainWorld((arg: { readonly foo: unknown }) => arg.foo !== undefined, {
                foo: handle
              }))
            ) as unknown as Page.PageError
            assert.deepInclude(failure.reason, {
              _tag: "NotSerializable",
              path: "args[0].foo",
              hint: "A handle crosses only into its own realm; read its value, or evaluate in the handle's realm"
            })
          }))
        }), timeout)

      it.effect(
        "fails with a thrown value that isn't an Error as an Error whose message is the value",
        () =>
          Effect.gen(function*() {
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const evaluate = yield* evaluator(page)
              const thrownBy = Effect.fnUntraced(function*(fn: () => unknown) {
                const failure = reasonOf(yield* Effect.exit(evaluate(fn))) as unknown as Page.PageError
                assert.strictEqual(failure.reason._tag, "EvaluationThrown")
                return failure.reason._tag === "EvaluationThrown" ? failure.reason.exception : undefined
              })
              const thrown = yield* Effect.forEach([
                () => {
                  throw "qwerty"
                },
                () => {
                  throw null
                },
                () => {
                  throw 7
                },
                () => Promise.reject(7),
                // A thrown string that looks like an error's text is still only a message
                () => {
                  throw "Foo: bar"
                }
              ], (fn) => Effect.map(thrownBy(fn), (exception) => `${exception?.name}: ${exception?.message}`))
              assert.deepStrictEqual(thrown, [
                "Error: qwerty",
                "Error: null",
                "Error: 7",
                "Error: 7",
                "Error: Foo: bar"
              ])
            }))
          }),
        timeout
      )

      it.effect("fails with a thrown Error's own name and message, an empty one too", () =>
        Effect.gen(function*() {
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            const evaluate = yield* evaluator(page)
            const thrown = {
              noMessage: () => {
                throw new TypeError()
              },
              rejectedNoMessage: () => Promise.reject(new RangeError()),
              nameNotIdentifier: () => {
                throw Object.assign(new Error("boom"), { name: "My Error" })
              },
              nameNotIdentifierNoMessage: () => {
                throw Object.assign(new Error(), { name: "My Error" })
              },
              emptyName: () => {
                throw Object.assign(new TypeError("boom"), { name: "" })
              },
              repeatedStack: () => {
                throw Object.assign(new TypeError("boom"), { stack: "TypeError: boom\n    at foo\n    at foo" })
              },
              prototypeName: () => {
                class Failed extends Error {}
                Failed.prototype.name = "FailedError"
                throw new Failed("boom")
              },
              aggregate: () => Promise.any([]),
              domException: () => {
                throw new DOMException("", "AbortError")
              },
              multilineMessage: () => {
                throw new Error("a\n    at b")
              },
              throwingName: () => {
                throw Object.defineProperty(new Error("boom"), "name", {
                  get: () => {
                    throw new Error("no name")
                  }
                })
              },
              string: () => {
                throw "TypeError"
              },
              heldStack: () => {
                function fail() {
                  throw new Error("inner")
                }
                try {
                  fail()
                } catch (inner) {
                  const message = `failed: ${(inner as Error).stack}`
                  Object.assign(globalThis, { heldStack: message })
                  throw new Error(message, { cause: inner })
                }
              },
              heldStackAsync: async () => {
                async function fail() {
                  await Promise.resolve()
                  throw new Error("inner")
                }
                try {
                  await fail()
                } catch (inner) {
                  const message = `failed: ${(inner as Error).stack}`
                  Object.assign(globalThis, { heldStackAsync: message })
                  throw new Error(message, { cause: inner })
                }
              },
              // Chromium's description omits non-string values and splits names at the first `: `
              ...(name === "Chromium" ? {} : {
                numericMessage: () => {
                  throw Object.assign(new Error(), { message: 404 })
                },
                numericName: () => {
                  throw Object.assign(new Error("boom"), { name: 404 })
                },
                nameWithColon: () => {
                  throw Object.assign(new Error("boom"), { name: "A: B" })
                }
              })
            }
            const read: Record<string, readonly [string, string]> = {}
            const stacks: Record<string, Option.Option<string>> = {}
            for (const [key, fn] of Object.entries(thrown)) {
              const failure = reasonOf(yield* Effect.exit(evaluate(fn as () => unknown))) as unknown as Page.PageError
              assert(failure.reason._tag === "EvaluationThrown", key)
              read[key] = [failure.reason.exception.name, failure.reason.exception.message]
              stacks[key] = failure.reason.exception.stack
            }
            // The messages that hold another error's stack, as the page made them
            const held = yield* evaluate(() => {
              const { heldStack, heldStackAsync } = globalThis as unknown as Record<string, string>
              return { direct: String(heldStack), async: String(heldStackAsync) }
            })
            // Each browser words it in its own way
            const aggregateMessage = yield* evaluate(() => Promise.any([]).catch((error: Error) => error.message))
            assert.deepStrictEqual(read, {
              noMessage: ["TypeError", ""],
              rejectedNoMessage: ["RangeError", ""],
              nameNotIdentifier: ["My Error", "boom"],
              nameNotIdentifierNoMessage: ["My Error", ""],
              emptyName: [name === "Chromium" ? "TypeError" : "Error", "boom"],
              repeatedStack: ["TypeError", "boom"],
              prototypeName: ["FailedError", "boom"],
              aggregate: ["AggregateError", aggregateMessage],
              domException: ["AbortError", ""],
              multilineMessage: ["Error", "a\n    at b"],
              // Stock WebKit answers with the getter's error as a string, and the thrown Error is gone
              throwingName: ["Error", name === "WebKit" ? "Error: no name" : "boom"],
              string: ["Error", "TypeError"],
              heldStack: ["Error", held.direct],
              heldStackAsync: ["Error", held.async],
              ...(name === "Chromium" ? {} : {
                numericMessage: ["Error", "404"],
                numericName: ["404", "boom"],
                nameWithColon: ["A: B", "boom"]
              })
            })
            assert.isTrue(Option.isSome(stacks["prototypeName"]!))
            assert.isTrue(Option.isSome(stacks["aggregate"]!))
          }))
        }), timeout)

      it.effect(
        "fails with a thrown Error's stack, written as V8 writes it, and with no stack for a thrown string",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const url = fixtureUrl(origin, `<p>hi</p>`)
              yield* page.goto(url, { waitUntil: "load" })
              const code = evaluationFrameUrl[name](url)
              const evaluate = yield* evaluator(page)
              const exceptionOf = (exit: Exit.Exit<unknown, unknown>) => {
                const reason = (reasonOf(exit) as unknown as Page.PageError).reason
                assert.strictEqual(reason._tag, "EvaluationThrown")
                return reason._tag === "EvaluationThrown" ? reason.exception : undefined
              }
              // Built from fixed text, so its lines and columns are the same whatever compiles this file
              const chain = new Function(
                "return function outer() {\n" +
                  "  return middle()\n" +
                  "  function middle() { return inner() }\n" +
                  "  function inner() { throw new Error(\"boom\") }\n" +
                  "}"
              )() as () => never
              // Stock WebKit names the evaluated code's functions, with no lines or columns
              const stack = (evaluationStackPositions[name]
                ? [
                  "Error: boom",
                  `    at inner (${code}:4:28)`,
                  `    at middle (${code}:3:30)`,
                  `    at outer (${code}:2:10)`
                ]
                : ["Error: boom", "    at inner", "    at middle", "    at outer"]).join("\n")
              const text = exceptionOf(
                yield* Effect.exit(evaluate(() => {
                  throw "boom"
                }))
              )
              assert.strictEqual(text?.message, "boom")
              assert.deepStrictEqual(text?.stack, Option.none())
              const thrown = exceptionOf(yield* Effect.exit(evaluate(chain)))
              const handle = yield* page.evaluateHandleInMainWorld(() => ({}))
              const throughHandle = exceptionOf(yield* Effect.exit(handle.evaluate(chain)))
              assert.deepStrictEqual(
                { evaluate: thrown?.stack, handle: throughHandle?.stack },
                { evaluate: Option.some(stack), handle: Option.some(stack) }
              )
            }))
          }),
        timeout
      )

      it.effect(
        "writes a thrown Error's stack as V8 does for an unnamed function and a call into the page's script",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const url = fixtureUrl(
                origin,
                `<script>\nfunction pageThrows() {\n  throw new Error("page")\n}\n</script>`
              )
              yield* page.goto(url, { waitUntil: "load" })
              const stackOf = (exit: Exit.Exit<unknown, unknown>) => {
                const reason = (reasonOf(exit) as unknown as Page.PageError).reason
                return reason._tag === "EvaluationThrown" ? reason.exception.stack : undefined
              }
              // Built from fixed text, so its lines and columns are the same whatever compiles this file
              const code = evaluationFrameUrl[name](url)
              const arrow = new Function("return () => { throw new Error(\"top\") }")() as () => never
              const callsPage = new Function("return () => pageThrows()")() as () => never
              const evaluate = yield* evaluator(page)
              // Firefox refuses such a key as it builds an argument, so one is sent another way, which no stack shows
              const argument = { constructor: 1 }
              const later = new Function(
                "return async () => { await null; throw new Error(\"later\") }"
              )() as () => never
              assert.deepStrictEqual(
                {
                  arrow: stackOf(yield* Effect.exit(evaluate(arrow as (_: unknown) => never, argument))),
                  page: stackOf(
                    yield* Effect.exit(page.evaluateInMainWorld(callsPage as (_: unknown) => never, argument))
                  ),
                  later: stackOf(yield* Effect.exit(evaluate(later as (_: unknown) => never, argument)))
                },
                {
                  arrow: stackOf(yield* Effect.exit(evaluate(arrow))),
                  page: stackOf(yield* Effect.exit(page.evaluateInMainWorld(callsPage))),
                  later: stackOf(yield* Effect.exit(evaluate(later)))
                }
              )
              assert.deepStrictEqual(
                {
                  arrow: stackOf(yield* Effect.exit(evaluate(arrow))),
                  page: stackOf(yield* Effect.exit(page.evaluateInMainWorld(callsPage)))
                },
                // Stock WebKit gives the page's script its own column and its URL without the query, and the
                // evaluated code no position
                evaluationStackPositions[name]
                  ? {
                    arrow: Option.some(`Error: top\n    at ${code}:1:16`),
                    page: Option.some(`Error: page\n    at pageThrows (${url}:3:9)\n    at ${code}:1:8`)
                  }
                  : {
                    arrow: Option.some("Error: top\n    at <anonymous>"),
                    page: Option.some(`Error: page\n    at pageThrows (${origin}/fixture:3:18)\n    at <anonymous>`)
                  }
              )
            }))
          }),
        timeout
      )

      it.effect(
        "gives a thrown Error and a console call the same stack whatever argument the function is passed",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const url = fixtureUrl(
                origin,
                `<script>\nfunction pageThrows() {\n  throw new Error("page")\n}\n</script>`
              )
              yield* page.goto(url, { waitUntil: "load" })
              // Built from fixed text, so its lines and columns are the same whatever compiles this file
              const built = (source: string) => new Function(`return ${source}`)() as (argument?: unknown) => unknown
              const functions = {
                thrown: built("(_) => { throw new Error(\"top\") }"),
                awaited: built("async (_) => { await 0; throw new Error(\"later\") }"),
                page: built("(_) => pageThrows()")
              }
              const log = built("(_) => console.log(\"logged\")")
              const stacks = Effect.fnUntraced(function*(passed: ReadonlyArray<unknown>) {
                const evaluate = (fn: (argument?: unknown) => unknown) =>
                  page.evaluateInMainWorld(fn, ...(passed as [unknown?]))
                const stackOf = Effect.fnUntraced(function*(fn: (argument?: unknown) => unknown) {
                  const reason = (reasonOf(yield* Effect.exit(evaluate(fn))) as unknown as Page.PageError).reason
                  return reason._tag === "EvaluationThrown" ? reason.exception.stack : Option.none()
                })
                const logged = yield* ConsoleMessage.next(page, { text: "logged" })
                yield* evaluate(log)
                return {
                  thrown: yield* stackOf(functions.thrown),
                  awaited: yield* stackOf(functions.awaited),
                  page: yield* stackOf(functions.page),
                  // A script's id is its own in each call
                  logged: (yield* logged).stackTrace.map(({ scriptId: _, ...frame }) => frame)
                }
              })
              const handle = yield* page.evaluateHandleInMainWorld(() => ({}))
              const without = yield* stacks([])
              assert.isTrue(Option.isSome(without.thrown) && without.logged.length > 0)
              assert.deepStrictEqual(
                {
                  map: yield* stacks([new Map()]),
                  undefinedField: yield* stacks([{ a: undefined }]),
                  nestedHandle: yield* stacks([{ nested: handle }])
                },
                { map: without, undefinedField: without, nestedHandle: without }
              )
            }))
          }),
        timeout
      )

      it.effect(
        "keeps the URL an evaluated function's own sourceURL comment names, in a stack and a console frame",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(fixtureUrl(origin, "<p>hi</p>"), { waitUntil: "load" })
              const evaluate = yield* evaluator(page)
              // Built from fixed text, so its lines and columns are the same whatever compiles this file
              const own = (statement: string) =>
                new Function(
                  `return function own() {\n  ${statement}\n  //# sourceURL=https://example.com/mine.js\n}`
                )() as () => void
              const reason =
                (reasonOf(yield* Effect.exit(evaluate(own("throw new Error(\"boom\")")))) as unknown as Page.PageError)
                  .reason
              const logged = yield* ConsoleMessage.next(page, { text: "boom" })
              yield* evaluate(own("console.log(\"boom\")"))
              const top = (yield* logged).stackTrace[0]
              assert.deepStrictEqual(
                {
                  thrown: reason._tag === "EvaluationThrown" ? reason.exception.stack : undefined,
                  logged: [top?.functionName, top?.url]
                },
                // Stock WebKit names no URL for the evaluated code's frames, in either
                evaluationStackPositions[name]
                  ? {
                    thrown: Option.some("Error: boom\n    at own (https://example.com/mine.js:2:9)"),
                    logged: ["own", Option.some("https://example.com/mine.js")]
                  }
                  : { thrown: Option.some("Error: boom\n    at own"), logged: ["own", Option.none()] }
              )
            }))
          }),
        timeout
      )

      it.effect("keeps a source URL that is a name, not an absolute URL", () =>
        Effect.gen(function*() {
          const page = yield* SharedContext.newPage
          const evaluate = yield* evaluator(page)
          const fn = new Function(
            "return function own() {\n  throw new Error(\"boom\")\n  //# sourceURL=app.js\n}"
          )() as () => never
          const reason = (reasonOf(yield* Effect.exit(evaluate(fn))) as unknown as Page.PageError).reason
          assert.deepStrictEqual(
            reason._tag === "EvaluationThrown" ? reason.exception.stack : undefined,
            Option.some(
              evaluationStackPositions[name]
                ? "Error: boom\n    at own (app.js:2:9)"
                : "Error: boom\n    at own"
            )
          )
        }).pipe(Effect.scoped), timeout)

      it.effect(
        "gives no frame of the library's in the stack of an Error a returned thenable rejects with",
        () =>
          Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            const evaluate = yield* evaluator(page)
            const fn = new Function(
              "return function own() {\n  return { then(_, reject) { reject(late()) } }\n  function late() { return new Error(\"boom\") }\n}"
            )() as () => never
            const reason = (reasonOf(yield* Effect.exit(evaluate(fn))) as unknown as Page.PageError).reason
            assert.deepStrictEqual(
              reason._tag === "EvaluationThrown" ? reason.exception.stack : undefined,
              thenableRejectionStack[name]
            )
          }).pipe(Effect.scoped),
        timeout
      )

      it.effect(
        "keeps the user's frames when reading a returned object's then getter throws",
        () =>
          Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            const evaluate = yield* evaluator(page)
            const fn = new Function(
              "return () => { return { get then() { return settle() } }; function settle() { throw new Error('boom') } }"
            )() as () => never
            const reason = (reasonOf(yield* Effect.exit(evaluate(fn))) as unknown as Page.PageError).reason
            assert.strictEqual(reason._tag, "EvaluationThrown")
            if (reason._tag === "EvaluationThrown") {
              const lines = Option.getOrThrow(reason.exception.stack).split("\n")
              assert.include(lines[1], "at settle")
              assert.include(lines[2], "then")
              // Stock WebKit also reports the native promise resolver that read the getter.
              assert.deepStrictEqual(
                lines.slice(3).filter((line) => line !== "    at resolve"),
                []
              )
            }
          }).pipe(Effect.scoped),
        timeout
      )

      it.effect("keeps punctuation in a throwing method's stack frame name", () =>
        Effect.gen(function*() {
          const page = yield* SharedContext.newPage
          const evaluate = yield* evaluator(page)
          const names = ["load*file", "load@file", "async*file"]
          const frames = yield* Effect.forEach(names, (name) =>
            Effect.gen(function*() {
              const fn = new Function(
                `return () => ({ "${name}"() { throw new Error("boom") } })["${name}"]()`
              )() as () => never
              const reason = (reasonOf(yield* Effect.exit(evaluate(fn))) as unknown as Page.PageError).reason
              assert.strictEqual(reason._tag, "EvaluationThrown")
              return reason._tag === "EvaluationThrown"
                ? Option.getOrThrow(reason.exception.stack).split("\n")[1]
                : undefined
            }))
          assert.deepStrictEqual(
            frames.map((frame) => frame?.trim().replace(/^at (?:Object\.)?/, "").split(" (")[0]),
            names
          )
        }).pipe(Effect.scoped), timeout)

      it.effect("gives the frames of an Error a function the evaluation awaits throws", () =>
        Effect.gen(function*() {
          const page = yield* SharedContext.newPage
          const evaluate = yield* evaluator(page)
          const fn = new Function(
            "return async function outer() {\n  await inner()\n  async function inner() { await null; throw new Error(\"boom\") }\n}"
          )() as () => never
          const reason = (reasonOf(yield* Effect.exit(evaluate(fn))) as unknown as Page.PageError).reason
          const stack = reason._tag === "EvaluationThrown" ? Option.getOrThrow(reason.exception.stack) : ""
          assert.match(stack.split("\n")[1] ?? "", /^    at inner\b/)
        }).pipe(Effect.scoped), timeout)

      it.effect(
        "keeps the last page frame in a truncated stack when it is where the browser's call would be",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* SharedContext.newPage
            // The browser's call falls outside the captured stack. The last frame is the page's unnamed recursive call,
            // at 3:17 of the document, where Firefox also puts its call of a function whose third line has 14 characters.
            const html = `<script>function register(f) { window.start = () => f(f, 256) }
register(function (self, n) {
  if (n) return self(self, n - 1)
  throw new Error("boom")
})
</script>`
            yield* page.goto(fixtureUrl(origin, html), { waitUntil: "load" })
            const lines = Effect.fnUntraced(function*(length: number) {
              const fn = new Function(`return () => {\n  start()\n${"}".padStart(length)}`)() as () => never
              const reason =
                (reasonOf(yield* Effect.exit(page.evaluateInMainWorld(fn))) as unknown as Page.PageError).reason
              if (reason._tag !== "EvaluationThrown") {
                assert.fail("expected an error thrown by the page")
              }
              return Option.getOrThrow(reason.exception.stack).split("\n")
            })
            const apart = yield* lines(1)
            assert.isAbove(apart.length, 2)
            assert.deepStrictEqual(yield* lines(14), apart)
          }).pipe(Effect.scoped),
        timeout
      )

      it.effect("preserves a user run frame, an async frame, and a last-line frame", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            const url = fixtureUrl(origin, "<p>hi</p>")
            yield* page.goto(url, { waitUntil: "load" })
            const evaluate = yield* evaluator(page)
            const code = evaluationFrameUrl[name](url)
            const actual: Array<Option.Option<string> | undefined> = []
            for (
              const source of [
                "function run() { throw new Error(\"boom\") }",
                "async function later() { await Promise.resolve(); throw new Error(\"boom\") }",
                "() => {\nthrow new Error(\"boom\") }"
              ]
            ) {
              const fn = new Function("return " + source)() as () => never
              const reason = (reasonOf(yield* Effect.exit(evaluate(fn))) as unknown as Page.PageError).reason
              actual.push(reason._tag === "EvaluationThrown" ? reason.exception.stack : undefined)
            }
            assert.deepStrictEqual(
              actual,
              evaluationStackPositions[name]
                ? [
                  Option.some(`Error: boom\n    at run (${code}:1:25)`),
                  Option.some(`Error: boom\n    at later (${code}:1:58)`),
                  Option.some(`Error: boom\n    at ${code}:2:7`)
                ]
                : [
                  Option.some("Error: boom\n    at run"),
                  Option.some("Error: boom\n    at later"),
                  Option.some("Error: boom\n    at <anonymous>")
                ]
            )
          }))
        }), timeout)

      it.effect(
        "omits the browser call frame after a declaration with a carriage-return newline",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const url = fixtureUrl(origin, "<p>hi</p>")
              yield* page.goto(url, { waitUntil: "load" })
              const evaluate = yield* evaluator(page)
              // A bare CR is a JavaScript line terminator, just as LF is.
              const fn = new Function("return () => {\rthrow new Error(\"boom\") }")() as () => never
              const reason = (reasonOf(yield* Effect.exit(evaluate(fn))) as unknown as Page.PageError).reason
              assert.strictEqual(reason._tag, "EvaluationThrown")
              if (reason._tag !== "EvaluationThrown") {
                return
              }
              assert.deepStrictEqual(
                reason.exception.stack,
                Option.some(
                  evaluationStackPositions[name]
                    ? `Error: boom\n    at ${evaluationFrameUrl[name](url)}:2:7`
                    : "Error: boom\n    at <anonymous>"
                )
              )
            }))
          }),
        timeout
      )

      it.effect("keeps no evaluation stack when reading the Error stack throws a string", () =>
        Effect.gen(function*() {
          if (evaluationStackPositions[name]) {
            return
          }
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(origin, "<p>hi</p>"), { waitUntil: "load" })
            const evaluate = yield* evaluator(page)
            const reason = (reasonOf(
              yield* Effect.exit(evaluate(() => {
                const error = new Error("original")
                Object.defineProperty(error, "stack", {
                  get() {
                    throw "stack getter failed"
                  }
                })
                throw error
              }))
            ) as unknown as Page.PageError).reason
            assert.strictEqual(reason._tag, "EvaluationThrown")
            if (reason._tag !== "EvaluationThrown") {
              return
            }
            assert.strictEqual(reason.exception.message, "original")
            assert.deepStrictEqual(reason.exception.stack, Option.none())
          }))
        }), timeout)

      it.effect("evaluates a method shorthand and an async method", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(origin, `<p id="x">hello</p>`), { waitUntil: "load" })
            const methods = {
              sum(a: number, b: number) {
                return a + b
              },
              async later(a: number) {
                await Promise.resolve()
                return a * 2
              },
              text(element: Element) {
                return element.textContent
              }
            }
            const evaluate = yield* evaluator(page)
            assert.strictEqual(yield* evaluate(methods.sum, 1, 2), 3)
            assert.strictEqual(yield* page.evaluateInMainWorld(methods.later, 4), 8)
            const dividedKey = new Function(
              "return ({ [({return: 4}).return / 2]() { return `/ ]() { return 99 /* `; /* filler */ } })[2]"
            )() as () => string
            const divided = yield* Effect.exit(page.evaluateInMainWorld(dividedKey))
            if (Exit.isSuccess(divided)) {
              assert.strictEqual(divided.value, dividedKey())
            } else {
              const failure = reasonOf(divided) as unknown as Page.PageError
              assert.strictEqual(failure.reason._tag, "EvaluationThrown")
              if (failure.reason._tag === "EvaluationThrown") {
                assert.strictEqual(failure.reason.exception.name, "SyntaxError")
              }
            }
            const quoted = new Function(
              `return { "a() { return 99 } //"() { return 42 } }["a() { return 99 } //"]`
            )() as () => number
            assert.strictEqual(yield* page.evaluateInMainWorld(quoted), 42)
            const strict = {
              receiver(this: unknown) {
                "use strict"
                return typeof this
              }
            }
            const receiver = yield* page.evaluateInMainWorld(function(this: unknown) {
              "use strict"
              return typeof this
            })
            assert.strictEqual(yield* page.evaluateInMainWorld(strict.receiver), receiver)
            const largeMethod = new Function(
              `return { large() { /*${"x".repeat(100_000)}*/ return 42 } }.large`
            )() as () => number
            assert.strictEqual(yield* page.evaluateInMainWorld(largeMethod), 42)
            if (yield* isolatedRefused(page.locator("#x").evaluate(methods.text))) {
              return
            }
            assert.strictEqual(yield* page.locator("#x").evaluate(methods.text), "hello")
          }))
        }), timeout)

      it.effect("waits for a returned thenable that isn't a native promise", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(origin, `<p>a</p>`), { waitUntil: "load" })
            const evaluate = yield* evaluator(page)
            assert.strictEqual(
              yield* evaluate(() =>
                ({
                  // oxlint-disable-next-line unicorn/no-thenable -- tests awaiting a thenable
                  then(resolve: (value: number) => void) {
                    resolve(42)
                  }
                }) as unknown as Promise<number>
              ),
              42
            )
            // A page that replaces `Promise` with a thenable class of its own
            yield* page.evaluateInMainWorld(() => {
              const Native = window.Promise
              class Thenable<T> {
                _promise: Promise<T>
                constructor(executor: (resolve: (value: T) => void, reject: (reason: unknown) => void) => void) {
                  this._promise = new Native(executor)
                }
                // oxlint-disable-next-line unicorn/no-thenable -- tests awaiting a thenable
                then<R>(onFulfilled: (value: T) => R, onRejected?: (reason: unknown) => R) {
                  return this._promise.then(onFulfilled, onRejected)
                }
                static resolve<T>(value: T) {
                  return new Thenable<T>((resolve) => resolve(value))
                }
              }
              Reflect.set(window, "Promise", Thenable)
            })
            assert.strictEqual(
              yield* page.evaluateInMainWorld(() => Promise.resolve(42)),
              42
            )
          }))
        }), timeout)

      it.effect("hands out handles the scope releases, which end with their realm", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(origin, `<p id="x">hello</p>`), { waitUntil: "load" })
            if (
              yield* isolatedRefused(page.evaluateHandle(() => document.body))
            ) {
              return
            }
            const body = yield* page.evaluateHandle(() => document.body)
            assert.isTrue(JSHandle.isJSHandle(body))
            assert.strictEqual(
              yield* body.evaluate((element) => element.tagName),
              "BODY"
            )
            assert.strictEqual(
              yield* body.evaluate((element, id: string) => element.querySelector(`#${id}`)!.textContent, "x"),
              "hello"
            )
            const paragraph = yield* body.evaluateHandle((element) => element.querySelector("p")!)
            assert.strictEqual(
              yield* paragraph.evaluate((element) => element.id),
              "x"
            )
            const data = yield* page.evaluateHandle(() => ({ a: 1, list: [1, 2] }))
            assert.deepStrictEqual(yield* data.read, { a: 1, list: [1, 2] })
            // A handle passed as an argument crosses as itself
            assert.strictEqual(
              yield* page.evaluate((value: { a: number }) => value.a + 1, data as unknown as { a: number }),
              2
            )
            const primitive = yield* page.evaluateHandle(() => 7)
            assert.strictEqual(yield* primitive.read, 7)
            yield* data.release
            yield* data.release
            // A new document ends the realm, and the handle with it
            yield* page.goto(fixtureUrl(origin, `<p>next</p>`), { waitUntil: "load" })
            const gone = reasonOf(
              yield* Effect.exit(body.evaluate((element) => element.tagName))
            )
            assert.strictEqual(gone?._tag, "TargetGone")
          }))
        }), timeout)

      it.effect(
        "releases a scope's handles in a realm in one command, and one released alone by itself",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const spans: Array<Tracer.NativeSpan> = []
            const tracer = Tracer.make({
              span(options) {
                const span = new Tracer.NativeSpan(options)
                spans.push(span)
                return span
              }
            })
            const worlds = yield* supports("isolatedWorlds")
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(fixtureUrl(origin, `<p>a</p><p>b</p><p>c</p>`), { waitUntil: "load" })
              if (
                yield* isolatedRefused(page.evaluateHandle(() => document.body))
              ) {
                return
              }
              yield* Effect.scoped(Effect.gen(function*() {
                const paragraphs = yield* Effect.forEach(
                  [0, 1, 2],
                  (index) => page.evaluateHandle((at: number) => document.querySelectorAll("p")[at]!, index)
                )
                assert.strictEqual(
                  yield* paragraphs[1]!.evaluate((element) => element.textContent),
                  "b"
                )
                yield* paragraphs[2]!.release
              })).pipe(Effect.provideService(Browser.TraceProtocolCommands, true))
            })).pipe(Effect.withTracer(tracer))
            const released = spans.flatMap((span) => {
              const method = span.attributes.get("browser.protocol.method")
              return typeof method === "string" && /^Runtime\.release|^script\.disown/.test(method) ? [method] : []
            })
            // The one released alone, then the other two together as the scope closed
            if (!worlds) {
              return
            }
            assert.deepStrictEqual(
              released,
              name === "Firefox"
                ? ["script.disown", "script.disown"]
                : ["Runtime.releaseObject", "Runtime.releaseObjectGroup"]
            )
          }),
        timeout
      )

      it.effect(
        "lists a handle's own enumerable properties as handles, each read once and held as it is",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(fixtureUrl(origin, `<p>a</p>`), { waitUntil: "load" })
              const data = yield* page.evaluateHandleInMainWorld(() => {
                let reads = 0
                let thens = 0
                const value = {
                  a: 1,
                  b: "two",
                  nested: { c: 3 },
                  resolved: Promise.resolve(42),
                  pending: new Promise(() => {}),
                  thenable: {
                    // oxlint-disable-next-line unicorn/no-thenable -- tests serialization of a thenable object
                    then: () => void thens++
                  }
                }
                Object.defineProperty(value, "counted", {
                  enumerable: true,
                  get: () => ++reads
                })
                Object.defineProperty(value, "hidden", { enumerable: false, value: 4 })
                Reflect.set(window, "__counts", () => [reads, thens])
                return value
              })
              const properties = yield* data.properties
              assert.deepStrictEqual(
                [...properties.keys()],
                ["a", "b", "nested", "resolved", "pending", "thenable", "counted"]
              )
              assert.strictEqual(yield* properties.get("a")!.read, 1)
              assert.strictEqual(yield* properties.get("b")!.read, "two")
              assert.strictEqual(properties.get("nested")!.realm, data.realm)
              assert.strictEqual(
                yield* properties.get("nested")!.evaluate((nested) => (nested as { c: number }).c),
                3
              )
              assert.strictEqual(yield* properties.get("counted")!.read, 1)
              // A promise is held as itself, never waited for, and a thenable's `then` never runs
              for (const key of ["resolved", "pending"]) {
                assert.strictEqual(
                  yield* properties.get(key)!.evaluate((value) => value instanceof Promise),
                  true
                )
              }
              assert.strictEqual(
                yield* properties.get("thenable")!.evaluate((value) => typeof (value as { then: unknown }).then),
                "function"
              )
              assert.deepStrictEqual(
                yield* page.evaluateInMainWorld(() => (Reflect.get(window, "__counts") as () => [number, number])()),
                [1, 0]
              )
              const primitive = yield* page.evaluateHandleInMainWorld(() => 7)
              assert.strictEqual((yield* primitive.properties).size, 0)
              yield* data.release
              const released = yield* Effect.exit(Effect.scoped(data.properties))
              assert.isTrue(Exit.isFailure(released) && Option.isNone(Exit.findErrorOption(released)))
            }))
          }),
        timeout
      )

      it.effect(
        "hands out handles in the page's own world and a locator's match, each previewing its value",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(
                fixtureUrl(origin, `<script>window.secret = { answer: 42 }</script><p id="x">hello</p><p>a</p>`),
                { waitUntil: "load" }
              )
              const secret = yield* page.evaluateHandleInMainWorld(() =>
                Reflect.get(window, "secret") as { answer: number }
              )
              assert.strictEqual(
                yield* secret.evaluate((value) => value.answer),
                42
              )
              assert.strictEqual(
                yield* page.evaluateInMainWorld(
                  (value: { answer: number }) => value.answer,
                  secret as unknown as { answer: number }
                ),
                42
              )
              const worlds = yield* supports("isolatedWorlds")
              const crossed = reasonOf(
                yield* Effect.exit(page.evaluate(
                  (value: { answer: number }) => value.answer,
                  secret as unknown as {
                    answer: number
                  }
                ))
              )
              // Without isolated worlds the call itself is refused before its arguments are
              assert.strictEqual(crossed?.reason?._tag, worlds ? "NotSerializable" : "Unsupported")
              // The preview comes from the call that made the handle
              const number = yield* page.evaluateHandleInMainWorld(() => 42)
              assert.strictEqual(String(number), `JSHandle(${number.realm} 42)`)
              const text = yield* page.evaluateHandleInMainWorld(() => "hi")
              assert.strictEqual(String(text), `JSHandle(${text.realm} "hi")`)
              const array = yield* page.evaluateHandleInMainWorld(() => [1, 2, 3])
              assert.strictEqual(String(array), `JSHandle(${array.realm} array)`)
              const node = yield* page.evaluateHandleInMainWorld(() => document.querySelector("p"))
              assert.strictEqual(String(node), `JSHandle(${node.realm} node <p>)`)
              assert.strictEqual(String(secret), `JSHandle(${secret.realm} object)`)
              if (
                yield* isolatedRefused(
                  page.locator("#x").evaluateHandle((element) => element)
                )
              ) {
                return
              }
              const handle = yield* page.locator("#x").evaluateHandle(
                (element, suffix: string) => ({ id: element.id + suffix, element }),
                "!"
              )
              assert.strictEqual(
                yield* handle.evaluate((value) => value.id),
                "x!"
              )
              assert.strictEqual(
                yield* handle.evaluate((value) => value.element.textContent),
                "hello"
              )
              const several = reasonOf(
                yield* Effect.exit(
                  page.locator("p").evaluateHandle((element) => element)
                )
              ) as unknown as Locator.LocatorError
              assert.strictEqual(several.reason._tag, "StrictViolation")
            }))
          }),
        timeout
      )

      it.effect("finds test ids by pattern and formats strict and local errors", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(
              fixtureUrl(
                origin,
                `<p data-testid="row-1">a</p><p data-testid="row-2">b</p><p data-testid="total">c</p>`
              ),
              { waitUntil: "load" }
            )
            assert.strictEqual(yield* page.getByTestId(/^row-/).count, 2)
            assert.strictEqual(yield* page.getByTestId(/^ROW-1$/i).readText, "a")
            const readText = page.getByTestId(/^row-/i).readText
            const strict = yield* Effect.flip(readText)
            assert(Locator.isLocatorError(strict), String(strict))
            assert.strictEqual(strict.reason._tag, "StrictViolation")
            assert.strictEqual(strict.locator, "page.getByTestId(REDACTED)")

            const local = yield* readText.pipe(Diagnostics.withPreset("local"), Effect.flip)
            assert(Locator.isLocatorError(local), String(local))
            assert.strictEqual(local.reason._tag, "StrictViolation")
            assert.strictEqual(local.locator, "page.getByTestId(/^row-/i)")
          }))
        }), timeout)

      it.effect("evaluates with the locator's one match first, in the isolated world", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(origin, `<p id="x" data-n="3">hello</p><p>a</p><p>b</p>`), {
              waitUntil: "load"
            })
            if (
              yield* isolatedRefused(
                page.locator("#x").evaluate((element) => element.id)
              )
            ) {
              return
            }
            assert.strictEqual(
              yield* page.locator("#x").evaluate((element, suffix: string) => element.textContent + suffix, "!"),
              "hello!"
            )
            assert.strictEqual(
              yield* page.locator("#x").evaluate((element) => Number((element as HTMLElement).dataset["n"]) * 2),
              6
            )
            const missing = reasonOf(
              yield* Effect.exit(
                page.locator("#nothing").evaluate((element) => element.id)
              )
            )
            assert.strictEqual((missing as unknown as Locator.LocatorError).reason._tag, "NoMatch")
            const several = reasonOf(yield* Effect.exit(page.locator("p").evaluate((element) => element.id)))
            assert.strictEqual((several as unknown as Locator.LocatorError).reason._tag, "StrictViolation")
          }))
        }), timeout)

      it.effect("evaluates all current locator matches once, including none", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(origin, `<section><p>a</p><p>b</p></section>`), { waitUntil: "load" })
            if (yield* isolatedRefused(page.locator("p").evaluateAll((elements) => elements.length))) return
            assert.deepStrictEqual(
              yield* page.locator("section").locator("p").evaluateAll(
                async (elements, suffixes: { suffix: string }) => {
                  elements[0]!.remove()
                  await Promise.resolve()
                  return {
                    texts: elements.map((element) => element.textContent + suffixes.suffix),
                    date: new Date(0)
                  }
                },
                { suffix: "!" }
              ),
              { texts: ["a!", "b!"], date: new Date(0) }
            )
            assert.strictEqual(yield* page.locator("#absent").evaluateAll((elements) => elements.length), 0)
            const thrown = reasonOf(
              yield* Effect.exit(
                page.locator("p").evaluateAll(async () => {
                  throw new Error("all failed")
                })
              )
            ) as Locator.LocatorError
            assert.strictEqual(thrown.reason._tag, "EvaluationThrown")
            const synchronous = reasonOf(
              yield* Effect.exit(
                page.locator("p").evaluateAll(() => {
                  throw new Error("sync failed")
                })
              )
            ) as Locator.LocatorError
            assert.strictEqual(synchronous.reason._tag, "EvaluationThrown")
            const invalid = reasonOf(
              yield* Effect.exit(page.locator("[").evaluateAll((elements) => elements.length))
            ) as Locator.LocatorError
            assert.strictEqual(invalid.reason._tag, "InvalidInput")
            const bad = reasonOf(
              yield* Effect.exit(
                page.locator("p").evaluateAll(
                  (_elements, value: unknown) => value,
                  Symbol("bad")
                )
              )
            ) as Locator.LocatorError
            assert.strictEqual(bad.reason._tag, "NotSerializable")
            const node = reasonOf(
              yield* Effect.exit(page.locator("p").evaluateAll((elements) => elements))
            ) as Locator.LocatorError
            assert.strictEqual(node.reason._tag, "NotSerializable")
          }))
        }), timeout)

      it.effect(
        "Checks.animationFrame checks a page function again on each frame, with no DOM change",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(fixtureUrl(origin, "<p>still</p>"), { waitUntil: "load" })
              let checks = 0
              // The first check sets the global 300 ms later; nothing changes the DOM
              const flag = Effect.suspend(() =>
                ++checks === 1
                  ? page.evaluateInMainWorld(() => {
                    setTimeout(() => (window as { flag?: boolean }).flag = true, 300)
                    return false
                  })
                  : page.evaluateInMainWorld(() => (window as { flag?: boolean }).flag === true)
              )
              yield* Expect.that(flag, Condition.make("set", (set: boolean) => set)).pipe(
                Expect.withChecks(Expect.Checks.animationFrame(page)),
                Deadline.within("5 seconds")
              )
              // A wait that only ended at its one-second cap would have checked twice
              assert.isAbove(checks, 3)
            }))
          }),
        timeout
      )

      it.effect(
        "Checks.mutation checks a page function again on a DOM mutation, and not on a global's change",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(fixtureUrl(origin, "<p>still</p>"), { waitUntil: "load" })
              let checks = 0
              const flag = (appendAfter: number | undefined) =>
                Effect.suspend(() =>
                  ++checks === 1
                    ? page.evaluateInMainWorld((append: number | null) => {
                      const global = window as { flag?: boolean }
                      global.flag = false
                      setTimeout(() => global.flag = true, 50)
                      if (append !== null) {
                        setTimeout(() => document.body.append(document.createElement("p")), append)
                      }
                      return false
                    }, appendAfter ?? null)
                    : page.evaluateInMainWorld(() => (window as { flag?: boolean }).flag === true)
                )
              const set = Condition.make("set", (value: boolean) => value)
              // Long enough for the global's change and many frames; a wait's cap is the unit tests' (Expect.test.ts)
              const unseen = yield* Expect.that(flag(undefined), set).pipe(
                Expect.withChecks(Expect.Checks.mutation(page)),
                Deadline.within("300 millis"),
                Effect.flip
              )
              assert(Expect.isExpectationFailed(unseen), String(unseen))
              assert.strictEqual(unseen.checks.count, 1)
              assert.strictEqual(checks, 1)
              checks = 0
              yield* Expect.that(flag(300), set).pipe(
                Expect.withChecks(Expect.Checks.mutation(page)),
                Deadline.within("5 seconds")
              )
              assert.strictEqual(checks, 2)
            }))
          }),
        timeout
      )

      it.effect(
        "Checks.mutation ends within its deadline when a dialog blocks the page it watches",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            // Closing the page at the scope's end closes the dialog left open
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* Browser.newPage({ dialogs: "leaveOpen" })
              yield* page.goto(fixtureUrl(origin, "<p>still</p>"), { waitUntil: "load" })
              yield* page.evaluateInMainWorld(() => {
                setTimeout(() => confirm("Stop?"), 200)
              })
              const ready = page.evaluateInMainWorld(() => (window as { ready?: boolean }).ready === true)
              const started = Date.now()
              // The watches it armed can't be released behind the dialog, and the expectation doesn't wait for them
              yield* Expect.that(
                ready,
                Condition.make("ready", (value: boolean) => value)
              ).pipe(
                Expect.withChecks(Expect.Checks.mutation(page)),
                Deadline.within("1 second"),
                Effect.flip
              )
              assert.isBelow(Date.now() - started, 2000)
            }))
          }),
        timeout
      )

      it.effect(
        "toSatisfy waits for its match, then for the page function to return true after a change",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(
                fixtureUrl(
                  origin,
                  `<script>setTimeout(() => { const p = document.createElement("p"); p.id = "x"; document.body.append(p);` +
                    ` setTimeout(() => p.dataset.ready = "yes", 150) }, 150)</script>`
                ),
                { waitUntil: "load" }
              )
              const ready = (element: Element) => (element as HTMLElement).dataset["ready"] === "yes"
              if (yield* isolatedRefused(page.locator("#x").pipe(Expect.toSatisfy(ready)))) {
                return
              }
              yield* page.locator("#x").pipe(Expect.toSatisfy(ready), Deadline.within("5 seconds"))
              assert.strictEqual(
                yield* page.locator("#x").evaluate((element) => element.getAttribute("data-ready")),
                "yes"
              )
            }))
          }),
        timeout
      )

      it.effect("toSatisfy passes its arguments, a handle among them, after the match", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(origin, `<p id="x" data-n="3">hello</p>`), { waitUntil: "load" })
            if (
              yield* isolatedRefused(Expect.toSatisfy(page.locator("#x"), () => true))
            ) {
              return
            }
            const expected = yield* page.evaluateHandle(() => ({ text: "hello" }))
            yield* Expect.toSatisfy(
              page.locator("#x"),
              // The handle arrives as the object it holds
              (element, wanted: unknown, n: number) =>
                element.textContent === (wanted as { readonly text: string }).text &&
                (element as HTMLElement).dataset["n"] === String(n),
              expected,
              3
            ).pipe(Deadline.within("1 second"))
          }))
        }), timeout)

      it.effect("toSatisfy awaits a promise the page function returns", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(origin, `<p id="x">hello</p>`), { waitUntil: "load" })
            const later = async (element: Element) => {
              await new Promise((resume) => setTimeout(resume, 20))
              return element.textContent === "hello"
            }
            if (yield* isolatedRefused(page.locator("#x").pipe(Expect.toSatisfy(later)))) return
            yield* page.locator("#x").pipe(Expect.toSatisfy(later), Deadline.within("1 second"))
            // A promise of something other than true doesn't pass
            const failed = reasonOf(
              yield* Effect.exit(
                page.locator("#x").pipe(
                  Expect.toSatisfy(async () => "true" as unknown as boolean),
                  Deadline.within("300 millis")
                )
              )
            )
            assert.strictEqual(failed?._tag, "ExpectationFailed")
          }))
        }), timeout)

      it.effect(
        "toSatisfy fails at once with the locator's error when the page function throws",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(fixtureUrl(origin, `<p id="x">hello</p>`), { waitUntil: "load" })
              const throws = (): boolean => {
                throw new Error("not yet")
              }
              if (yield* isolatedRefused(page.locator("#x").pipe(Expect.toSatisfy(throws)))) {
                return
              }
              const started = Date.now()
              const failed = reasonOf(
                yield* Effect.exit(page.locator("#x").pipe(Expect.toSatisfy(throws), Deadline.within("5 seconds")))
              ) as Locator.LocatorError
              assert.strictEqual(failed._tag, "LocatorError")
              assert.strictEqual(failed.reason._tag, "EvaluationThrown")
              assert.isBelow(Date.now() - started, 4000)
              const rejected = reasonOf(
                yield* Effect.exit(
                  page.locator("#x").pipe(
                    Expect.toSatisfy(() => Promise.reject(new Error("rejected"))),
                    Deadline.within("5 seconds")
                  )
                )
              ) as Locator.LocatorError
              assert.strictEqual(rejected.reason._tag, "EvaluationThrown")
            }))
          }),
        timeout
      )

      it.effect("toSatisfy runs locator handlers while waiting for its predicate", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(origin, `<div id="overlay" hidden>Overlay</div><p id="x">waiting</p>`), {
              waitUntil: "load"
            })
            if (
              yield* isolatedRefused(Expect.toSatisfy(page.locator("#x"), () => true))
            ) {
              return
            }
            let calls = 0
            yield* page.addLocatorHandler(page.locator("#overlay"), () =>
              Effect.gen(function*() {
                calls++
                yield* page.evaluateInMainWorld(() => {
                  document.querySelector<HTMLElement>("#overlay")!.hidden = true
                  document.querySelector("#x")!.textContent = "done"
                })
              }))
            yield* page.locator("#x").pipe(
              Expect.toSatisfy((element) => {
                if (element.textContent === "done") {
                  return true
                }
                element.ownerDocument.querySelector<HTMLElement>("#overlay")!.hidden = false
                return false
              }),
              Deadline.within("1 second")
            )
            assert.strictEqual(calls, 1)
          }))
        }), timeout)

      it.effect(
        "toSatisfy services an overlay while the page function awaits its dismissal",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(fixtureUrl(origin, `<div id="overlay" hidden>Overlay</div><p id="x">waiting</p>`))
              if (
                yield* isolatedRefused(Expect.toSatisfy(page.locator("#x"), () => true))
              ) {
                return
              }
              yield* page.addLocatorHandler(page.locator("#overlay"), () =>
                page.evaluateInMainWorld(() => {
                  document.querySelector<HTMLElement>("#overlay")!.hidden = true
                  document.querySelector("#x")!.textContent = "done"
                }))
              yield* page.locator("#x").pipe(
                Expect.toSatisfy((element) =>
                  new Promise<boolean>((resolve) => {
                    const observer = new MutationObserver(() => {
                      if (element.textContent === "done") {
                        observer.disconnect()
                        resolve(true)
                      }
                    })
                    observer.observe(element, { childList: true })
                    element.ownerDocument.querySelector<HTMLElement>("#overlay")!.hidden = false
                  })
                ),
                Deadline.within("1 second")
              )
            }))
          }),
        timeout
      )

      it.effect(
        "toSatisfy fails when a locator handler outlives the deadline after the predicate answers",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(fixtureUrl(origin, `<div id="overlay" hidden>Overlay</div><p id="x">waiting</p>`))
              if (
                yield* isolatedRefused(Expect.toSatisfy(page.locator("#x"), () => true))
              ) {
                return
              }
              yield* page.addLocatorHandler(page.locator("#overlay"), () =>
                page.evaluateInMainWorld(() => {
                  document.querySelector("#x")!.textContent = "done"
                }).pipe(Effect.andThen(Effect.never)))
              const failed = reasonOf(
                yield* Effect.exit(
                  page.locator("#x").pipe(
                    Expect.toSatisfy((element) =>
                      new Promise<boolean>((resolve) => {
                        const observer = new MutationObserver(() => {
                          if (element.textContent === "done") {
                            observer.disconnect()
                            resolve(true)
                          }
                        })
                        observer.observe(element, { childList: true })
                        element.ownerDocument.querySelector<HTMLElement>("#overlay")!.hidden = false
                      })
                    ),
                    Deadline.within("1 second")
                  )
                )
              )
              assert.strictEqual(failed?._tag, "ExpectationFailed")
            }))
          }),
        timeout
      )

      it.effect(
        "toSatisfy preserves a handler failure while the page function is pending",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(fixtureUrl(origin, `<div id="overlay" hidden>Overlay</div><p id="x">waiting</p>`))
              if (
                yield* isolatedRefused(Expect.toSatisfy(page.locator("#x"), () => true))
              ) {
                return
              }
              const sentinel = { message: "handler failed" }
              yield* page.addLocatorHandler(page.locator("#overlay"), () => Effect.fail(sentinel))
              const failed = reasonOf(
                yield* Effect.exit(
                  page.locator("#x").pipe(
                    Expect.toSatisfy((element) => {
                      element.ownerDocument.querySelector<HTMLElement>("#overlay")!.hidden = false
                      return new Promise<boolean>(() => {})
                    }),
                    Deadline.within("2 seconds")
                  )
                )
              ) as unknown as Expect.ExpectationFailed
              assert.strictEqual(failed._tag, "ExpectationFailed")
              assert.strictEqual(failed.handlerFailure?.error, sentinel)
            }))
          }),
        timeout
      )

      it.effect("toSatisfy interruption finishes a running handler finalizer", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(origin, `<div id="overlay" hidden>Overlay</div><p id="x">waiting</p>`))
            if (
              yield* isolatedRefused(Expect.toSatisfy(page.locator("#x"), () => true))
            ) {
              return
            }
            const entered = yield* Deferred.make<void>()
            let finalized = false
            yield* page.addLocatorHandler(page.locator("#overlay"), () =>
              Deferred.succeed(entered, undefined).pipe(
                Effect.andThen(Effect.never),
                Effect.ensuring(Effect.sync(() => {
                  finalized = true
                }))
              ))
            const pending = yield* page.locator("#x").pipe(
              Expect.toSatisfy((element) => {
                element.ownerDocument.querySelector<HTMLElement>("#overlay")!.hidden = false
                return new Promise<boolean>(() => {})
              }),
              Deadline.within("2 seconds"),
              Effect.forkChild
            )
            yield* Deferred.await(entered).pipe(Effect.timeout("1 second"))
            yield* Fiber.interrupt(pending)
            assert.isTrue(finalized)
          }))
        }), timeout)

      it.effect(
        "toSatisfy stops its handler before releasing watches when interrupted after the predicate answers",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(fixtureUrl(origin, `<div id="overlay" hidden>Overlay</div><p id="x">waiting</p>`))
              if (
                yield* isolatedRefused(Expect.toSatisfy(page.locator("#x"), () => true))
              ) {
                return
              }
              const answered = yield* Deferred.make<void>()
              let finalized = false
              const releases: Array<boolean> = []
              yield* page.addLocatorHandler(page.locator("#overlay"), () =>
                page.evaluateInMainWorld(() => {
                  document.querySelector("#x")!.textContent = "done"
                }).pipe(
                  Effect.andThen(Effect.never),
                  Effect.ensuring(Effect.sync(() => {
                    finalized = true
                  }))
                ))
              const locator = page.locator("#x")
              const impl = locator as LocatorImpl
              const satisfying = impl.satisfying.bind(impl)
              const checked = vi.spyOn(impl, "satisfying").mockImplementation((...args) =>
                satisfying(...args).pipe(
                  Effect.tap(() => Deferred.succeed(answered, undefined))
                )
              )
              const release = Runtime.releaseInDocument
              const releasing = vi.spyOn(Runtime, "releaseInDocument").mockImplementation((...args) =>
                Effect.suspend(() => {
                  if (args[2].op === "unwatch") {
                    releases.push(finalized)
                  }
                  return release(...args)
                })
              )
              yield* Effect.gen(function*() {
                const pending = yield* locator.pipe(
                  Expect.toSatisfy((element) =>
                    new Promise<boolean>((resolve) => {
                      const observer = new MutationObserver(() => {
                        if (element.textContent === "done") {
                          observer.disconnect()
                          resolve(true)
                        }
                      })
                      observer.observe(element, { childList: true })
                      element.ownerDocument.querySelector<HTMLElement>("#overlay")!.hidden = false
                    })
                  ),
                  Deadline.within("2 seconds"),
                  Effect.forkChild
                )
                yield* Deferred.await(answered).pipe(Effect.timeout("1 second"))
                // Let the completed evaluation win its race and enter the join of the running handler.
                yield* Effect.yieldNow
                yield* Effect.yieldNow
                yield* Effect.yieldNow
                yield* Fiber.interrupt(pending)
                assert.isTrue(finalized)
                assert.isAbove(releases.length, 0)
                assert.isTrue(releases.every(Boolean), "watch release preceded the handler finalizer")
              }).pipe(Effect.ensuring(Effect.sync(() => {
                checked.mockRestore()
                releasing.mockRestore()
              })))
            }))
          }),
        timeout
      )

      it.effect("toSatisfy stops servicing handlers after its page function throws", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(origin, `<p id="x">waiting</p>`))
            if (
              yield* isolatedRefused(Expect.toSatisfy(page.locator("#x"), () => true))
            ) {
              return
            }
            const extra = yield* Deferred.make<void>()
            let returned = false
            yield* page.addLocatorHandler(page.locator("p"), () =>
              Effect.gen(function*() {
                if (returned) {
                  yield* Deferred.succeed(extra, undefined)
                }
              }), { noWaitAfter: true })
            const failed = reasonOf(
              yield* Effect.exit(
                page.locator("#x").pipe(
                  Expect.toSatisfy(() => {
                    throw new Error("stop checking")
                  }),
                  Deadline.within("2 seconds")
                )
              )
            )
            assert.strictEqual(failed?.reason?._tag, "EvaluationThrown")
            returned = true
            const after = yield* Deferred.await(extra).pipe(Effect.timeoutOption("300 millis"))
            assert.isTrue(Option.isNone(after), "a handler ran after the expectation had already failed")
          }))
        }), timeout)

      it.effect("toSatisfy reports several containing iframes as match observations", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(origin, `<p>outside</p><iframe></iframe><iframe></iframe>`))
            if (
              yield* isolatedRefused(Expect.toSatisfy(page.locator("p"), () => true))
            ) {
              return
            }
            const failed = reasonOf(
              yield* Effect.exit(
                page.frame(page.locator("iframe")).locator("p").pipe(
                  Expect.toSatisfy(() => true),
                  Deadline.within("300 millis")
                )
              )
            )
            assert.strictEqual(failed?._tag, "ExpectationFailed")
          }))
        }), timeout)

      it.effect("toSatisfy preserves a locator handler callback timeout", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(origin, `<p id="x">waiting</p>`))
            if (
              yield* isolatedRefused(Expect.toSatisfy(page.locator("#x"), () => true))
            ) return
            // Counted inside the effect, so that running it again counts too
            let runs = 0
            // The callback's deadline is the only one set, so the calls before the handler starts can't use it up
            yield* page.addLocatorHandler(
              page.locator("p"),
              () =>
                Effect.suspend(() => {
                  runs++
                  return page.locator("#missing").click()
                }).pipe(Deadline.within("100 millis"))
            )
            const failed = reasonOf(yield* Effect.exit(page.locator("#x").pipe(Expect.toSatisfy(() => true))))
            // The handler's Timeout turned into the expectation's failure would be ExpectationFailed
            assert.strictEqual(failed?._tag, "Timeout")
            assert.strictEqual(runs, 1)
          }))
        }), timeout)

      it.effect(
        "toSatisfy reports ExpectationFailed when its predicate is still pending at the deadline",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(fixtureUrl(origin, `<p id="x">waiting</p>`), { waitUntil: "load" })
              if (
                yield* isolatedRefused(Expect.toSatisfy(page.locator("#x"), () => true))
              ) {
                return
              }
              const failed = reasonOf(
                yield* Effect.exit(
                  page.locator("#x").pipe(
                    Expect.toSatisfy(() => new Promise<boolean>(() => {})),
                    Deadline.within("300 millis")
                  )
                )
              )
              assert.strictEqual(failed?._tag, "ExpectationFailed")
            }))
          }),
        timeout
      )

      it.effect(
        "toSatisfy keeps checking through no match or several, and fails with what it saw",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(fixtureUrl(origin, `<p>a</p><p>b</p><button>Save</button>`), { waitUntil: "load" })
              if (
                yield* isolatedRefused(
                  page.locator("p").pipe(Expect.toSatisfy(() => true))
                )
              ) {
                return
              }
              const several = reasonOf(
                yield* Effect.exit(
                  page.locator("p").pipe(
                    Expect.toSatisfy(() => true),
                    Deadline.within("1 second")
                  )
                )
              ) as unknown as Expect.ExpectationFailed
              assert.strictEqual(several._tag, "ExpectationFailed")
              assert.deepStrictEqual(Option.getOrThrow(several.last).value, { matches: 2 })
              assert.isAbove(several.checks.count, 1)
              const none = reasonOf(
                yield* Effect.exit(
                  page.getByRole("button", { name: "Sav", exact: true }).pipe(
                    Expect.toSatisfy(() => true),
                    Deadline.within("1 second")
                  )
                )
              ) as unknown as Expect.ExpectationFailed
              assert.strictEqual(none._tag, "ExpectationFailed")
              assert.deepStrictEqual(Option.getOrThrow(none.last).value, { matches: 0 })
              assert.deepStrictEqual(none.suggestions, [`page.getByRole("button", { name: "Save", exact: true })`])
            }))
          }),
        timeout
      )

      it.effect("evaluates snapshot matches detached between query and callback", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(origin, `<p>a</p><p>b</p>`), { waitUntil: "load" })
            if (
              yield* isolatedRefused(
                page.locator("p").evaluateAll((elements) => elements.length)
              )
            ) return
            const original = Runtime.elements
            let queries = 0
            const hook = vi.spyOn(Runtime, "elements").mockImplementation((...args) =>
              original(...args).pipe(
                Effect.tap(() =>
                  Effect.gen(function*() {
                    queries++
                    yield* page.evaluateInMainWorld(() => {
                      const matches = Array.from(document.querySelectorAll("p"))
                      // Keep detached nodes reachable, so this probes detachment rather than garbage collection.
                      Object.assign(window, { detachedMatches: matches })
                      for (const match of matches) match.remove()
                    }).pipe(Effect.orDie)
                  })
                )
              )
            )
            yield* Effect.addFinalizer(() => Effect.sync(() => hook.mockRestore()))
            assert.deepStrictEqual(
              yield* page.locator("p").evaluateAll((elements) =>
                elements.map((element) => ({
                  text: element.textContent,
                  connected: element.isConnected
                }))
              ),
              [{ text: "a", connected: false }, { text: "b", connected: false }]
            )
            assert.strictEqual(queries, 1)
            assert.strictEqual(yield* page.locator("p").count, 0)
          }))
        }), timeout)

      it.effect(
        "evaluates all current matches with a pending promise and releases its late result after interruption",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(fixtureUrl(origin, `<p>a</p><p>b</p>`), { waitUntil: "load" })
              if (
                yield* isolatedRefused(
                  page.locator("p").evaluateAll((elements) => elements.length)
                )
              ) {
                return
              }
              const cleaned = yield* Deferred.make<void>()
              const lateMethods: Array<string> = []
              const waiting = yield* page.locator("p").evaluateAll((elements) =>
                new Promise<Array<string | null>>((resolve) => {
                  document.addEventListener(
                    "finish-evaluation",
                    () => resolve(elements.map((element) => element.textContent)),
                    { once: true }
                  )
                  document.body.setAttribute("data-evaluation-started", "yes")
                })
              ).pipe(
                Protocol.withLateReplyHandler((reply) => {
                  lateMethods.push(reply.method)
                  if (name !== "Firefox") {
                    const raw = reply.result as { result?: { objectId?: string } }
                    assert.strictEqual(typeof raw.result?.objectId, "string")
                  }

                  // Await the real protocol release acknowledgments before reporting cleanup complete.
                  return reply.release.pipe(Effect.andThen(Deferred.succeed(cleaned, undefined)))
                }),
                Effect.forkChild
              )
              yield* page.locator("body").pipe(Expect.toHaveAttribute("data-evaluation-started", "yes"))
              yield* Fiber.interrupt(waiting)
              assert.deepStrictEqual(lateMethods, [])
              yield* page.evaluateInMainWorld(() => document.dispatchEvent(new Event("finish-evaluation")))
              yield* Deferred.await(cleaned)
              assert.deepStrictEqual(lateMethods, [
                name === "Firefox" ? "script.callFunction" : "Runtime.callFunctionOn"
              ])
            }))
          }),
        timeout
      )

      it.effect("grants user activation to main-world evaluation inside withUserGesture", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(origin, `<p>hi</p>`), { waitUntil: "load" })
            const active = () => navigator.userActivation.isActive
            assert.isFalse(yield* page.evaluateInMainWorld(active))
            assert.isTrue(yield* Page.withUserGesture(page.evaluateInMainWorld(active)))
          }))
        }), timeout)

      // ── Frames ──

      it.effect("reads, acts and expects inside a same-origin and a cross-site frame", () =>
        Effect.gen(function*() {
          const { crossSite, origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(
              fixtureUrl(
                origin,
                `<body style="margin:0"><iframe id="same" style="position:absolute;left:30px;top:40px;width:300px;height:200px;border:7px solid #ccc;padding:5px" src="${
                  fixtureUrl(origin, counter("Same"))
                }"></iframe><iframe id="cross" style="position:absolute;left:400px;top:60px;width:300px;height:200px;border:3px solid #ccc" src="${
                  fixtureUrl(crossSite, counter("Cross"))
                }"></iframe></body>`
              ),
              { waitUntil: "load" }
            )
            for (const id of ["same", "cross"]) {
              const frame = page.frame(page.locator(`#${id}`))
              const add = frame.getByRole("button", { name: "Add" })
              yield* add.click()
              yield* add.click()
              yield* frame.locator("#count").pipe(Expect.toHaveText("2"))
              assert.isTrue(yield* frame.getByLabel("Name").isEditable)
              yield* frame.getByLabel("Name").fill(`typed in ${id}`)
              assert.strictEqual(yield* frame.getByLabel("Name").readValue, `typed in ${id}`)
              assert.strictEqual(yield* frame.getByRole("heading").readText, id === "same" ? "Same" : "Cross")
              assert.strictEqual(yield* frame.locator("button").count, 1)
              if (yield* supports("isolatedWorlds")) {
                assert.deepStrictEqual(
                  yield* frame.locator("button").evaluateAll((elements) =>
                    elements.map((element) => element.ownerDocument.location.origin)
                  ),
                  [id === "same" ? origin : crossSite]
                )
                assert.strictEqual(
                  yield* frame.getByRole("heading").evaluate((element) => element.ownerDocument.location.origin),
                  id === "same" ? origin : crossSite
                )
              }
            }
            // The page's own document has no button
            assert.strictEqual(yield* page.locator("button").count, 0)
            // A frame locator's owner is the iframe
            assert.deepStrictEqual(
              yield* page.frame(page.locator("#cross")).owner.readAttribute("id"),
              Option.some("cross")
            )
          }))
        }), timeout)

      it.effect(
        "enters nested frames, follows a frame that navigates, and waits for one not there yet",
        () =>
          Effect.gen(function*() {
            const { crossSite, origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const inner = fixtureUrl(origin, counter("Inner"))
              const middle = fixtureUrl(
                crossSite,
                `<body style="margin:0"><p>middle</p><iframe id="inner" style="margin:15px;width:260px;height:150px" src="${inner}"></iframe></body>`
              )
              yield* page.goto(fixtureUrl(
                origin,
                `<body style="margin:0"><div style="height:30px"></div><iframe id="outer" style="width:400px;height:300px" src="${middle}"></iframe></body>`
              ))
              const outer = page.frame(page.locator("#outer"))
              const nested = outer.frame(outer.locator("#inner"))
              yield* nested.getByRole("button", { name: "Add" }).click()
              yield* nested.locator("#count").pipe(Expect.toHaveText("1"))
              // The frame navigates: the locator follows it
              yield* page.evaluateInMainWorld(() => {
                ;(document.getElementById("outer") as HTMLIFrameElement).src = "/fixture?html=" +
                  encodeURIComponent("<h1>Replaced</h1>")
              })
              yield* outer.getByRole("heading").pipe(Expect.toHaveText("Replaced"))
              // An iframe added later is waited for
              yield* page.evaluateInMainWorld((url: string) => {
                setTimeout(() => {
                  const frame = document.createElement("iframe")
                  frame.id = "late"
                  frame.src = url
                  document.body.append(frame)
                }, 300)
              }, fixtureUrl(origin, counter("Late")))
              const late = page.frame(page.locator("#late"))
              yield* late.getByRole("heading").pipe(Expect.toHaveText("Late"))
              yield* late.getByRole("button", { name: "Add" }).click()
              yield* late.locator("#count").pipe(Expect.toHaveText("1"))
              // A frame that isn't there is no match: a read says so at once
              const missing = reasonOf(yield* Effect.exit(page.frame(page.locator("#none")).locator("p").readText))
              assert.strictEqual((missing as unknown as Locator.LocatorError).reason._tag, "NoMatch")
            }))
          }),
        timeout
      )

      it.effect("scrolls an iframe into view, and finds it covered in its parent", () =>
        Effect.gen(function*() {
          const { crossSite, origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(
              origin,
              `<body style="margin:0"><div style="height:2000px"></div><div style="position:relative;width:300px;height:200px"><iframe id="far" style="width:300px;height:200px;border:0" src="${
                fixtureUrl(crossSite, counter("Far"))
              }"></iframe><div id="cover" style="position:absolute;left:0;top:0;width:200px;height:150px;display:none;background:rgba(0,0,0,.2)"></div></div><div style="height:2000px"></div></body>`
            ))
            const far = page.frame(page.locator("#far"))
            yield* far.getByRole("button", { name: "Add" }).click()
            yield* far.locator("#count").pipe(Expect.toHaveText("1"))
            // Covered in the parent: the click waits, and says what covers it
            yield* page.evaluateInMainWorld(() => {
              document.getElementById("cover")!.style.display = "block"
            })
            const covered = reasonOf(
              yield* Effect.exit(
                far.getByRole("button", { name: "Add" }).click().pipe(Deadline.within("1 second"))
              )
            )
            assert.strictEqual(covered?._tag, "Timeout")
            assert.include(
              String((covered as unknown as Deadline.Timeout).hint.pipe(Option.getOrUndefined)),
              "div#cover"
            )
          }))
        }), timeout)

      // ── Snapshots ──

      it.effect(
        "reports invalid state and native validation message after a required select blocks submission",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(
                fixtureUrl(
                  origin,
                  `<form onsubmit="event.preventDefault(); document.querySelector('output').textContent = 'submitted'">
<label>How did you hear about this job? * <select required id="source"><option value="">Choose one</option><option value="friend">Friend</option></select></label>
<button type="submit">Apply</button><output>not submitted</output></form>`
                )
              )
              yield* page.getByRole("button", { name: "Apply" }).click()
              const native = yield* page.evaluateInMainWorld(() => {
                const select = document.querySelector("select")!
                return {
                  submitted: document.querySelector("output")!.textContent,
                  focused: document.activeElement === select,
                  valid: select.validity.valid,
                  message: select.validationMessage
                }
              })
              assert.strictEqual(native.submitted, "not submitted")
              assert.isTrue(native.focused)
              assert.isFalse(native.valid)
              assert.isNotEmpty(native.message)
              const snapshot = yield* page.snapshot()
              assert.include(snapshot.text, "[focused]")
              assert.deepStrictEqual(
                {
                  invalid: snapshot.text.includes("[invalid]"),
                  message: snapshot.text.includes(native.message)
                },
                { invalid: true, message: true },
                JSON.stringify({ native, snapshot: snapshot.text })
              )
            }))
          }),
        timeout
      )

      it.effect(
        "reads constraint invalidity without events or focus changes and diffs messages and clearing",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(
                fixtureUrl(
                  origin,
                  `<button autofocus>Stay</button><label>Entry<input required></label><label>Disabled<input required disabled></label><label>Readonly<input required readonly></label><output>0</output><script>document.addEventListener("invalid", () => { document.querySelector("output").textContent = String(Number(document.querySelector("output").textContent) + 1) }, true)</script>`
                ),
                { waitUntil: "load" }
              )
              yield* page.getByRole("button", { name: "Stay" }).focus()
              yield* page.evaluateInMainWorld(() =>
                document.querySelector("input")!.setCustomValidity("First \"message\"")
              )
              const before = yield* page.snapshot()
              assert.include(before.text, "[invalid]")
              assert.include(before.text, JSON.stringify("First \"message\""))
              yield* page.evaluateInMainWorld(() =>
                document.querySelector("input")!.setCustomValidity("Second message")
              )
              const after = yield* page.snapshot()
              const diff = yield* after.diff(before)
              assert.strictEqual(diff.changed.length, 1)
              assert.include(diff.text, "Second message")
              assert.isFalse(diff.text.includes("First"))
              yield* page.evaluateInMainWorld(() => {
                const input = document.querySelector("input")!
                input.setCustomValidity("")
                input.value = "valid"
              })
              const cleared = yield* page.snapshot()
              assert.isFalse(cleared.text.includes("[invalid]"))
              assert.isFalse(cleared.text.includes("message"))
              const clearing = yield* cleared.diff(after)
              assert.strictEqual(clearing.changed.length, 1)
              assert.isFalse(clearing.text.includes("[invalid]"))
              const observed = yield* page.evaluateInMainWorld(() => ({
                events: document.querySelector("output")!.textContent,
                focus: document.activeElement!.textContent
              }))
              assert.deepStrictEqual(observed, { events: "0", focus: "Stay" })
            }))
          }),
        timeout
      )

      it.effect("takes the accessibility tree, with interactivity inferred and tagged", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(origin, shop), { waitUntil: "load" })
            const snapshot = yield* page.snapshot()
            assert.isTrue(Snapshot.isSnapshot(snapshot))
            assert.deepStrictEqual(snapshot.root.role, { _tag: "Aria", role: "document" })
            const text = snapshot.text
            assert.match(text, /^- document "Shop":/)
            assert.match(text, /- heading "Shop" \[level=1\] \[ref=e\d+\]/)
            assert.match(text, /- navigation "Main" \[ref=e\d+\]:\n {4}- link "Orders" \[ref=e\d+\]/)
            assert.match(text, /- button "Save" \[ref=e\d+\]/)
            assert.match(
              text,
              /- clickable "Add" \[ref=e\d+\] \[inferred: cursorPointer, onclickAttribute\] \[name from: text\]/
            )
            assert.match(text, /- checkbox "Agree" \[checked\] \[ref=e\d+\]/)
            assert.match(text, /- textbox "Email" \[ref=e\d+\]/)
            assert.match(text, /- paragraph \[ref=e\d+\]:\n {4}- text: "Hello world"/)
            assert.notInclude(text, "Hidden")
            // Text that only repeats its node's name isn't a node
            assert.notInclude(text, `text: "Save"`)
            // The accessibility tree alone infers nothing
            const aria = yield* page.snapshot({ sources: "aria" })
            assert.notInclude(aria.text, "clickable")
            // Narrowed explicitly
            const interactive = yield* page.snapshot({ interactiveOnly: true })
            assert.notInclude(interactive.text, "heading")
            assert.include(interactive.text, `button "Save"`)
            const shallow = yield* page.snapshot({ depth: 1 })
            assert.include(shallow.text, "- list")
            assert.notInclude(shallow.text, "listitem")
            // One element's subtree
            const nav = yield* page.getByRole("navigation").snapshot()
            assert.deepStrictEqual(nav.root.role, { _tag: "Aria", role: "navigation" })
            assert.match(nav.text, /^- navigation "Main" \[ref=e\d+\]:\n {2}- link "Orders"/)
            // Refs are data: every node with one, by ref
            const save = [...snapshot.refs.values()].find((node) =>
              node.role._tag === "Aria" && node.role.role === "button" && node.name._tag === "Accessible" &&
              node.name.value === "Save"
            )
            assert.isDefined(save)
          }))
        }), timeout)

      it.effect("acts on refs, which go stale rather than rebind", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(origin, shop), { waitUntil: "load" })
            const snapshot = yield* page.snapshot()
            const refOf = (role: string, name: string) =>
              [...snapshot.refs].find(([, node]) =>
                node.role.role === role && node.name._tag !== "None" && node.name.value === name
              )![0]
            yield* snapshot.ref(refOf("button", "Save")).click()
            yield* snapshot.ref(refOf("clickable", "Add")).click()
            yield* page.locator("#log").pipe(Expect.toHaveText("save add"))
            assert.strictEqual(yield* snapshot.ref(refOf("textbox", "Email")).readValue, "")
            yield* snapshot.ref(refOf("textbox", "Email")).fill("me@example.com")
            // The same node keeps its ref
            const again = yield* page.snapshot()
            assert.isTrue(again.refs.has(refOf("button", "Save")))
            // A removed node's ref is stale
            yield* page.evaluateInMainWorld(() =>
              [...document.querySelectorAll("button")].find((button) => button.textContent === "Save")!.remove()
            )
            const detached = reasonOf(yield* Effect.exit(snapshot.ref(refOf("button", "Save")).click()))
            assert.deepInclude((detached as unknown as Locator.LocatorError).reason, {
              _tag: "StaleRef",
              why: "Detached"
            })
            // A ref no snapshot gave
            const unknown = reasonOf(yield* Effect.exit(snapshot.ref(Snapshot.RefId.make("e99999")).readText))
            assert.deepInclude((unknown as unknown as Locator.LocatorError).reason, {
              _tag: "StaleRef",
              why: "OtherSnapshot"
            })
            // A new document: every ref of the old one is stale
            yield* page.goto(fixtureUrl(origin, shop))
            const replaced = reasonOf(yield* Effect.exit(snapshot.ref(refOf("clickable", "Add")).click()))
            assert.deepInclude((replaced as unknown as Locator.LocatorError).reason, {
              _tag: "StaleRef",
              why: "Replaced"
            })
          }))
        }), timeout)

      it.effect("diffs snapshots of one document by ref, and refuses another's", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(origin, shop), { waitUntil: "load" })
            const before = yield* page.snapshot()
            yield* page.getByRole("checkbox", { name: "Agree" }).uncheck()
            yield* page.evaluateInMainWorld(() => {
              const button = document.createElement("button")
              button.textContent = "Later"
              document.body.append(button)
              document.getElementById("gone")!.remove()
            })
            const after = yield* page.snapshot()
            const diff = yield* after.diff(before)
            assert.isTrue(diff.added.some((node) => node.name._tag === "Accessible" && node.name.value === "Later"))
            assert.isTrue(
              diff.changed.some((node) => node.role.role === "checkbox" && !node.states.has("checked"))
            )
            assert.strictEqual(diff.removed.length, 1)
            assert.match(diff.text, /\+ button "Later" \[ref=e\d+\]/)
            assert.match(diff.text, /~ checkbox "Agree" (\[focused\] )?\[ref=e\d+\]/)
            assert.match(diff.text, /- link "Gone" \[ref=e\d+\]/)
            yield* page.goto(fixtureUrl(origin, shop), { waitUntil: "load" })
            const other = yield* page.snapshot()
            const differs = reasonOf(yield* Effect.exit(other.diff(before)))
            assert.strictEqual(differs?._tag, "SnapshotError")
          }))
        }), timeout)

      it.effect(
        "stitches a frame's tree under its iframe, with refs that act in it, and stops at it with frames off",
        () =>
          Effect.gen(function*() {
            const { crossSite, origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(fixtureUrl(
                origin,
                `<h1>Outer</h1><iframe id="cross" title="Payment" src="${
                  fixtureUrl(crossSite, counter("Inner"))
                }"></iframe>`
              ))
              yield* page.frame(page.locator("#cross")).getByRole("heading").pipe(Expect.toHaveText("Inner"))
              const snapshot = yield* page.snapshot()
              assert.match(
                snapshot.text,
                /- iframe "Payment" \[ref=e\d+\]:\n {4}- heading "Inner" \[level=1\] \[ref=f1e\d+\]\n {4}- button "Add" \[ref=f1e\d+\]/
              )
              const add = [...snapshot.refs].find(([ref, node]) => ref.startsWith("f1") && node.role.role === "button")!
              yield* snapshot.ref(add[0]).click()
              yield* page.frame(page.locator("#cross")).locator("#count").pipe(Expect.toHaveText("1"))
              // With frames off, the snapshot stops at the iframe: it keeps its ref and has no children
              const single = yield* page.snapshot({ frames: false })
              assert.match(single.text, /- iframe "Payment" (\[focused\] )?\[ref=e\d+\]$/m)
              assert.notInclude(single.text, "Inner")
              assert.isFalse([...single.refs.keys()].some((ref) => ref.startsWith("f")))
            }))
          }),
        timeout
      )

      it.effect("keeps a frame's refs when an earlier frame is removed", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(
              origin,
              `<iframe id="one" title="One" src="${
                fixtureUrl(origin, counter("One"))
              }"></iframe><iframe id="two" title="Two" src="${fixtureUrl(origin, counter("Two"))}"></iframe>`
            ))
            yield* page.frame(page.locator("#one")).getByRole("heading").pipe(Expect.toHaveText("One"))
            yield* page.frame(page.locator("#two")).getByRole("heading").pipe(Expect.toHaveText("Two"))
            const addInTwo =
              /- iframe "Two" \[ref=e\d+\]:\n {4}- heading "Two" \[level=1\] \[ref=\w+\]\n {4}- button "Add" \[ref=(\w+)\]/
            const before = yield* page.snapshot()
            const kept = addInTwo.exec(before.text)?.[1]
            assert.isDefined(kept, before.text)
            yield* page.evaluateInMainWorld(() => document.getElementById("one")!.remove())
            yield* page.locator("#one").pipe(Expect.toHaveCount(0))
            const after = yield* page.snapshot()
            assert.strictEqual(addInTwo.exec(after.text)?.[1], kept, after.text)
            yield* after.ref(Snapshot.RefId.make(kept!)).click()
            yield* page.frame(page.locator("#two")).locator("#count").pipe(Expect.toHaveText("1"))
          }))
        }), timeout)

      it.effect("a locator snapshot inside a frame keeps the page snapshot's ref", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(
              origin,
              `<iframe id="one" src="${fixtureUrl(origin, counter("One"))}"></iframe>`
            ))
            const frame = page.frame(page.locator("#one"))
            yield* frame.getByRole("heading").pipe(Expect.toHaveText("One"))
            const whole = yield* page.snapshot()
            const kept = [...whole.refs].find(([, node]) => node.role.role === "button")![0]
            const part = yield* frame.getByRole("button").snapshot()
            assert.strictEqual(Option.getOrThrow(part.root.ref), kept, part.text)
            yield* part.ref(kept).click()
            yield* frame.locator("#count").pipe(Expect.toHaveText("1"))
          }))
        }), timeout)

      it.effect("a frame owner's snapshot keeps page and child refs in their documents", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(
              origin,
              `<iframe id="one" src="${fixtureUrl(origin, counter("One"))}"></iframe>`
            ))
            const frame = page.frame(page.locator("#one"))
            yield* frame.getByRole("heading").pipe(Expect.toHaveText("One"))
            const whole = yield* page.snapshot()
            const part = yield* frame.owner.snapshot()
            const iframe = [...whole.refs].find(([, node]) => node.role.role === "iframe")![0]
            const button = [...whole.refs].find(([, node]) => node.role.role === "button")![0]
            assert.strictEqual(Option.getOrThrow(part.root.ref), iframe, part.text)
            assert.isTrue(part.refs.has(button), part.text)
            assert.strictEqual(yield* part.ref(button).readText, "Add")
          }))
        }), timeout)

      it.effect("a frame's ref from before it navigated fails with StaleRef", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            const second = fixtureUrl(origin, counter("Two"))
            yield* page.goto(
              fixtureUrl(origin, `<iframe id="one" title="One" src="${fixtureUrl(origin, counter("One"))}"></iframe>`)
            )
            const frame = page.frame(page.locator("#one"))
            yield* frame.getByRole("heading").pipe(Expect.toHaveText("One"))
            const addInFrame =
              /- iframe "One" \[ref=e\d+\]:\n {4}- heading "\w+" \[level=1\] \[ref=\w+\]\n {4}- button "Add" \[ref=(\w+)\]/
            const before = yield* page.snapshot()
            const kept = addInFrame.exec(before.text)?.[1]
            assert.isDefined(kept, before.text)
            yield* page.evaluateInMainWorld((url) => {
              ;(document.getElementById("one") as HTMLIFrameElement).src = url
            }, second)
            yield* frame.getByRole("heading").pipe(Expect.toHaveText("Two"))
            const after = yield* page.snapshot()
            const now = addInFrame.exec(after.text)?.[1]
            assert.isDefined(now, after.text)
            assert.notStrictEqual(now, kept, after.text)
            const stale = yield* Effect.flip(after.ref(Snapshot.RefId.make(kept!)).click())
            assert.strictEqual(Locator.isLocatorError(stale) ? stale.reason._tag : stale._tag, "StaleRef")
            yield* frame.locator("#count").pipe(Expect.toHaveText("0"))
          }))
        }), timeout)

      it.effect("matches structure with toMatchAria, waiting in the page (call site 16)", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(origin, shop))
            // 16. Structure, matched explicitly
            yield* page.getByRole("navigation").pipe(Expect.toMatchAria(
              AriaPattern.node(
                "navigation",
                "Main",
                AriaPattern.including(
                  AriaPattern.node("link", "Orders", AriaPattern.unchecked)
                )
              )
            ))
            // A list item's name doesn't come from its content: its text is a child
            yield* page.getByRole("list").pipe(Expect.toMatchAria(
              AriaPattern.node(
                "list",
                "",
                AriaPattern.exactly(
                  AriaPattern.node("listitem", "", AriaPattern.exactly(AriaPattern.text("One"))),
                  AriaPattern.node("listitem", "", AriaPattern.exactly(AriaPattern.text(/^Tw/)))
                )
              )
            ))
            yield* page.locator("p").pipe(Expect.toMatchAria(
              AriaPattern.node("paragraph", "", AriaPattern.exactly(AriaPattern.text("Hello world")))
            ))
            // It waits for the page to change
            yield* page.evaluateInMainWorld(() => {
              setTimeout(() => {
                const item = document.createElement("li")
                item.textContent = "Three"
                document.querySelector("ul")!.append(item)
              }, 300)
            })
            yield* page.getByRole("list").pipe(Expect.toMatchAria(
              AriaPattern.node(
                "list",
                "",
                AriaPattern.including(AriaPattern.node("listitem", "", AriaPattern.exactly(AriaPattern.text("Three"))))
              )
            ))
            // What it saw is the subtree's text
            const failed = reasonOf(
              yield* Effect.exit(
                page.getByRole("navigation").pipe(
                  Expect.toMatchAria(AriaPattern.node("navigation", "Main", AriaPattern.exactly())),
                  Deadline.within("500 millis")
                )
              )
            )
            assert.strictEqual(failed?._tag, "ExpectationFailed")
            const last = (failed as unknown as Expect.ExpectationFailed).last
            assert.match(
              String(Option.getOrThrow(last).value),
              /- navigation "Main" \[ref=e\d+\]:\n {2}- link "Orders"/
            )
          }))
        }), timeout)

      it.effect("matches a page's pattern at its document node", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(origin, todos))
            yield* page.pipe(Expect.toMatchAria(
              AriaPattern.node(
                "document",
                "Todos",
                AriaPattern.including(AriaPattern.node("banner", "", AriaPattern.unchecked))
              )
            ))
          }))
        }), timeout)

      it.effect("matches a pattern anywhere beneath its subject", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(origin, todos))
            yield* page.pipe(Expect.toMatchAria(AriaPattern.anywhere(AriaPattern.including(
              AriaPattern.node("heading", "todos", AriaPattern.unchecked),
              AriaPattern.node("textbox", "What needs to be done?", AriaPattern.unchecked)
            ))))
            yield* page.locator("body").pipe(Expect.toMatchAria(AriaPattern.anywhere(AriaPattern.including(
              AriaPattern.node("heading", "todos", AriaPattern.unchecked)
            ))))
          }))
        }), timeout)

      it.effect("with not, waits until the subject doesn't match", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(origin, todos), { waitUntil: "load" })
            yield* page.evaluateInMainWorld(() => {
              setTimeout(() => document.querySelector("h1")!.remove(), 300)
            })
            yield* page.pipe(Expect.toMatchAria(
              AriaPattern.anywhere(AriaPattern.including(AriaPattern.node("heading", "todos", AriaPattern.unchecked))),
              { not: true }
            ))
          }))
        }), timeout)

      it.effect("with not, fails with the tree it saw when the subject keeps matching", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(origin, todos))
            const failed = reasonOf(
              yield* Effect.exit(
                page.getByRole("banner").pipe(
                  Expect.toMatchAria(AriaPattern.node("banner", "", AriaPattern.unchecked), { not: true }),
                  Deadline.within("1 second")
                )
              )
            )
            assert.strictEqual(failed?._tag, "ExpectationFailed")
            const error = failed as unknown as Expect.ExpectationFailed
            assert.match(error.message, /not to match node\("banner"/)
            assert.match(String(Option.getOrThrow(error.last).value), /^- banner \[ref=e\d+\]:\n {2}- heading "todos"/)
          }))
        }), timeout)

      it.effect("compares the level and states a node pattern states, and only those", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(origin, controls), { waitUntil: "load" })
            yield* page.evaluateInMainWorld(() => {
              document.querySelector<HTMLInputElement>("#all")!.indeterminate = true
            })
            const anywhere = (pattern: AriaPattern.AriaPattern) => AriaPattern.anywhere(AriaPattern.including(pattern))
            yield* page.pipe(Expect.toMatchAria(anywhere(
              AriaPattern.node("heading", "Plans", AriaPattern.unchecked, { level: 2 })
            )))
            yield* page.pipe(Expect.toMatchAria(
              anywhere(AriaPattern.node("heading", "Plans", AriaPattern.unchecked, { level: 3 })),
              { not: true }
            ))
            yield* page.pipe(Expect.toMatchAria(anywhere(
              AriaPattern.node("checkbox", "All", AriaPattern.unchecked, { checked: "mixed" })
            )))
            yield* page.pipe(Expect.toMatchAria(anywhere(
              AriaPattern.node("button", "Bold", AriaPattern.unchecked, { pressed: "mixed", disabled: false })
            )))
            // false requires the state to be absent
            yield* page.pipe(Expect.toMatchAria(
              anywhere(AriaPattern.node("checkbox", "All", AriaPattern.unchecked, { checked: false })),
              { not: true }
            ))
            yield* page.pipe(Expect.toMatchAria(anywhere(
              AriaPattern.node("button", "Plain", AriaPattern.unchecked, { pressed: false })
            )))
          }))
        }), timeout)

      it.effect("keeps native mixed checking separate from a button's pressed state", () =>
        Effect.gen(function*() {
          const page = yield* SharedContext.newPage
          yield* page.setContent(
            "<input type=\"checkbox\" role=\"button\" aria-label=\"Toggle\" aria-pressed=\"true\">"
          )
          yield* page.evaluateInMainWorld(() => {
            document.querySelector("input")!.indeterminate = true
          })
          assert.strictEqual(yield* page.getByRole("button", { pressed: true }).count, 1)
          const snapshot = yield* page.snapshot({ sources: "aria" })
          assert.match(snapshot.text, /- button "Toggle" \[checked=mixed\] \[pressed\]/)
          yield* page.pipe(
            Expect.toMatchAria(AriaPattern.anywhere(AriaPattern.including(
              AriaPattern.node("button", "Toggle", AriaPattern.unchecked, { checked: "mixed", pressed: true })
            ))),
            Deadline.within("1 second")
          )
        }), timeout)

      it.effect("snapshots carry a node's level and mixed state, and render them", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(origin, controls), { waitUntil: "load" })
            yield* page.evaluateInMainWorld(() => {
              document.querySelector<HTMLInputElement>("#all")!.indeterminate = true
            })
            const snapshot = yield* page.snapshot({ sources: "aria" })
            assert.match(snapshot.text, /- heading "Plans" \[level=2\] \[ref=e\d+\]/)
            // A level is the role's: a tab has none, even on an h3
            assert.match(snapshot.text, /- tab "Billing" \[ref=e\d+\]/)
            assert.match(snapshot.text, /- checkbox "All" \[checked=mixed\] \[ref=e\d+\]/)
            assert.match(snapshot.text, /- button "Bold" \[pressed=mixed\] \[ref=e\d+\]/)
            assert.match(snapshot.text, /- button "Plain" \[ref=e\d+\]/)
            const nodes = [...snapshot.refs.values()]
            const heading = nodes.find((node) => node.role.role === "heading")!
            const checkbox = nodes.find((node) => node.role.role === "checkbox")!
            assert.strictEqual(heading.level, 2)
            assert.strictEqual(checkbox.level, undefined)
            assert.deepStrictEqual([...checkbox.states], ["checked=mixed"])
          }))
        }), timeout)

      it.effect("snapshots place an element aria-owns names under its first owner", () =>
        Effect.gen(function*() {
          const page = yield* SharedContext.newPage
          yield* page.setContent(
            "<main><a href=\"about:blank\" aria-owns=\"input p\"><div role=\"region\">Link 1</div></a>" +
              "<a href=\"about:blank\" aria-owns=\"input p\"><div role=\"region\">Link 2</div></a>" +
              "<input id=\"input\" value=\"Value\"><p id=\"p\">Paragraph</p>" +
              // An element can't own an ancestor
              "<a href=\"about:blank\" id=\"parent\"><div role=\"region\" aria-owns=\"parent\">Hello</div></a>" +
              // An owned element an ancestor hides stays hidden
              "<div role=\"group\" aria-label=\"Notes\" aria-owns=\"secret shown\"></div>" +
              "<div aria-hidden=\"true\"><p id=\"secret\">Secret</p></div><p id=\"shown\">Shown</p></main>"
          )
          const snapshot = yield* page.getByRole("main").snapshot({ sources: "aria" })
          assert.strictEqual(
            snapshot.text.replace(/ \[ref=e\d+\]/g, ""),
            [
              "- main:",
              "  - link \"Link 1 Value Paragraph\":",
              "    - region:",
              "      - text: \"Link 1\"",
              "    - textbox",
              "    - paragraph:",
              "      - text: \"Paragraph\"",
              "  - link \"Link 2 Value Paragraph\":",
              "    - region:",
              "      - text: \"Link 2\"",
              "  - link \"Hello\":",
              "    - region:",
              "      - text: \"Hello\"",
              "  - group \"Notes\":",
              "    - paragraph:",
              "      - text: \"Shown\""
            ].join("\n")
          )
          // Matching reads the same tree
          yield* page.pipe(
            Expect.toMatchAria(AriaPattern.anywhere(AriaPattern.including(
              AriaPattern.node(
                "link",
                "Link 1 Value Paragraph",
                AriaPattern.exactly(
                  AriaPattern.node("region", "", AriaPattern.unchecked),
                  AriaPattern.node("textbox", "", AriaPattern.unchecked),
                  AriaPattern.node("paragraph", "", AriaPattern.unchecked)
                )
              )
            ))),
            Deadline.within("1 second")
          )
        }), timeout)

      it.effect(
        "snapshots keep a roleless element with a name or its own text as a generic node",
        () =>
          Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.setContent(
              "<main><div title=\"Element title\">Element content</div>" +
                "<section><div>First block</div><div>Second block</div></section>" +
                "<p>a <span>b</span> c</p>" +
                "<div><div><button>Go</button></div></div></main>"
            )
            const snapshot = yield* page.getByRole("main").snapshot()
            assert.strictEqual(
              snapshot.text.replace(/ \[ref=e\d+\]/g, ""),
              [
                "- main:",
                "  - generic \"Element title\":",
                "    - text: \"Element content\"",
                "  - generic:",
                "    - text: \"First block\"",
                "  - generic:",
                "    - text: \"Second block\"",
                "  - paragraph:",
                "    - text: \"a b c\"",
                "  - button \"Go\""
              ].join("\n")
            )
            assert.match(snapshot.text, /- generic "Element title" \[ref=e\d+\]:/)
            // At the depth limit a kept generic node keeps its sole text child, as any other node does
            const limited = yield* page.getByRole("main").snapshot({ depth: 1 })
            assert.strictEqual(limited.text, snapshot.text)
            // The accessibility tree alone keeps giving a roleless element's children to its parent
            const aria = yield* page.getByRole("main").snapshot({ sources: "aria" })
            assert.notInclude(aria.text, "generic")
            assert.match(aria.text, /^- main \[ref=e\d+\]:\n {2}- text: "Element content/)
          }),
        timeout
      )

      it.effect("snapshots flatten a named inline element whose only child is text", () =>
        Effect.gen(function*() {
          const page = yield* SharedContext.newPage
          yield* page.setContent("<p>a <span title=\"Tip\">b</span> c</p>")
          const snapshot = yield* page.getByRole("paragraph").snapshot()
          assert.strictEqual(
            snapshot.text.replace(/ \[ref=e\d+\]/g, ""),
            "- paragraph:\n  - text: \"a b c\""
          )
        }), timeout)

      it.effect(
        "snapshots reject aria-owns of a DOM ancestor after the owner is reparented",
        () =>
          Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.setContent(
              "<main><div role=\"group\" aria-label=\"First\" aria-owns=\"inner\"></div>" +
                "<div role=\"group\" aria-label=\"Outer\" id=\"outer\">" +
                "<div role=\"group\" aria-label=\"Inner\" id=\"inner\" aria-owns=\"outer\"></div></div></main>"
            )
            const snapshot = yield* page.getByRole("main").snapshot({ sources: "aria" })
            assert.strictEqual(
              snapshot.text.replace(/ \[ref=e\d+\]/g, ""),
              "- main:\n  - group \"First\":\n    - group \"Inner\"\n  - group \"Outer\""
            )
          }),
        timeout
      )

      it.effect(
        "snapshots resolve aria-owns within each shadow root and retain visible owned text",
        () =>
          Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.setContent(
              "<main><div aria-owns=\"text\" style=\"visibility:hidden\"></div><span id=\"text\">Visible</span>" +
                "<div role=\"group\" aria-label=\"Document\" aria-owns=\"local shadowOnly\"></div>" +
                "<p id=\"local\">Document text</p><div id=\"host\"></div></main>"
            )
            yield* page.evaluateInMainWorld(() => {
              document.querySelector("#host")!.attachShadow({ mode: "open" }).innerHTML =
                "<div role=\"group\" aria-label=\"Shadow\" aria-owns=\"local text\"></div>" +
                "<p id=\"local\">Shadow text</p><p id=\"shadowOnly\">Shadow only</p>"
            })
            const snapshot = yield* page.getByRole("main").snapshot({ sources: "aria" })
            assert.strictEqual(
              snapshot.text.replace(/ \[ref=e\d+\]/g, ""),
              [
                "- main:",
                "  - text: \"Visible\"",
                "  - group \"Document\":",
                "    - paragraph:",
                "      - text: \"Document text\"",
                "  - group \"Shadow\":",
                "    - paragraph:",
                "      - text: \"Shadow text\"",
                "  - paragraph:",
                "    - text: \"Shadow only\""
              ].join("\n")
            )
          }),
        timeout
      )

      it.effect("says what is near when nothing matches, and suggests close names", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(origin, shop))
            const failed = reasonOf(
              yield* Effect.exit(
                page.getByRole("navigation").getByRole("link", { name: "Ordres", exact: true }).pipe(
                  Expect.toBeVisible,
                  Deadline.within("500 millis")
                )
              )
            )
            const error = failed as unknown as Expect.ExpectationFailed
            assert.match(Option.getOrThrow(error.nearest), /^- navigation "Main" \[ref=e\d+\]:\n {2}- link "Orders"/)
            assert.deepStrictEqual(error.suggestions, [
              `page.getByRole("navigation").getByRole("link", { name: "Orders", exact: true })`
            ])
            // Something matched: nothing to explain
            const present = reasonOf(
              yield* Effect.exit(
                page.getByRole("button", { name: "Save" }).pipe(Expect.toBeDisabled, Deadline.within("300 millis"))
              )
            )
            assert.isTrue(Option.isNone((present as unknown as Expect.ExpectationFailed).nearest))
          }))
        }), timeout)

      // ── Captures ──

      it.effect(
        "captures fresh pixels after mutation, replacement and opening another window",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const url = (color: string) =>
                fixtureUrl(
                  origin,
                  `<body style="margin:0;background:${color}"><div id="color" style="height:1400px;background:inherit"></div></body>`
                )
              const pixel = (png: Uint8Array) =>
                Effect.sync(() => {
                  const pixels = pngRegion(png, { x: 4, y: 4, width: 8, height: 8 })
                  for (const value of pixels) {
                    assert.deepStrictEqual(value, pixels[0])
                  }
                  return pixels[0]
                })
              yield* page.goto(url("rgb(200,40,60)"), { waitUntil: "load" })
              assert.deepStrictEqual(yield* pixel(yield* page.screenshot()), [200, 40, 60, 255])
              yield* page.evaluateInMainWorld(() => {
                document.body.style.background = "rgb(30,170,90)"
              })
              assert.deepStrictEqual(yield* pixel(yield* page.screenshot()), [30, 170, 90, 255])
              assert.deepStrictEqual(
                yield* pixel(
                  yield* page.screenshot({
                    area: { clip: cssRect({ x: 20, y: 20, width: 20, height: 20 }) }
                  })
                ),
                [30, 170, 90, 255]
              )
              yield* page.goto(url("rgb(50,80,220)"), { waitUntil: "load" })
              assert.deepStrictEqual(yield* pixel(yield* page.screenshot()), [50, 80, 220, 255])
              const other = yield* SharedContext.newPage
              yield* other.goto(url("black"), { waitUntil: "load" })
              assert.deepStrictEqual(yield* pixel(yield* page.screenshot()), [50, 80, 220, 255])
            }))
          }),
        timeout
      )

      it.effect(
        "captures the part of the page named, where the page scrolls to negative coordinates",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const context = yield* Browser.newContext({
                emulation: { viewport: { width: 500, height: 500, deviceScaleFactor: 1, mobile: false } }
              })
              const page = yield* context.newPage
              // The color of one pixel of a capture, against a gradient's there
              const assertPixel = (png: Uint8Array, x: number, y: number, expected: ReadonlyArray<number>) => {
                const [pixel] = pngRegion(png, { x, y, width: 1, height: 1 })
                for (const [index, value] of [...expected, 255].entries()) {
                  assert.approximately(pixel![index]!, value, 3, `pixel ${x},${y} is ${pixel}, expected ${expected}`)
                }
              }
              // Right to left: a box from x = -200 to 500, red at its left end and blue at its right
              yield* page.goto(
                fixtureUrl(
                  origin,
                  `<!DOCTYPE html><html dir=rtl><style>html{scrollbar-width:none} body{margin:0}
#a{position:absolute;right:0;top:600px;width:700px;height:20px;background:linear-gradient(90deg,rgb(250,0,0),rgb(0,0,250))}
</style><div id=a></div><div style="height:2000px"></div>`
                ),
                { waitUntil: "load" }
              )
              // The page ends at x = 500, halfway along this clip
              const clip = yield* page.screenshot({
                area: { clip: cssRect({ x: 450, y: 605, width: 100, height: 10 }) }
              })
              assertPixel(clip, 0, 0, [18, 0, 232])
              assertPixel(clip, 49, 9, [0, 0, 250])
              // Firefox captures nothing left of the page's origin beyond the viewport, where this element starts
              if (name !== "Firefox") {
                const element = yield* page.screenshot({ area: { element: page.locator("#a") } })
                assert.deepStrictEqual(pngSize(element), { width: 700, height: 20 })
                assertPixel(element, 0, 5, [250, 0, 0])
                assertPixel(element, 699, 5, [0, 0, 250])
              }
              yield* page.evaluateInMainWorld(() => scrollTo(-200, 600))
              const left = yield* page.screenshot({
                area: { clip: cssRect({ x: -200, y: 605, width: 100, height: 10 }) }
              })
              assertPixel(left, 0, 0, [250, 0, 0])
              assertPixel(left, 99, 9, [214, 0, 36])
              // Bottom to top: a box from y = -200 to 500, red at its top and blue at its bottom
              yield* page.goto(
                fixtureUrl(
                  origin,
                  `<!DOCTYPE html><html dir=rtl style="writing-mode:vertical-rl;scrollbar-width:none"><body style="margin:0">
<div style="position:absolute;right:100px;bottom:0;width:20px;height:700px;background:linear-gradient(180deg,rgb(250,0,0),rgb(0,0,250))"></div>`
                ),
                { waitUntil: "load" }
              )
              yield* page.evaluateInMainWorld(() => scrollTo(0, -200))
              const top = yield* page.screenshot({
                area: { clip: cssRect({ x: 385, y: -200, width: 10, height: 100 }) }
              })
              assertPixel(top, 0, 0, [250, 0, 0])
              assertPixel(top, 9, 99, [214, 0, 36])
            }))
          }),
        timeout
      )

      it.effect("captures concurrent clips of one page, each its own", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            const colors = [[200, 40, 60], [30, 170, 90], [50, 80, 220]] as const
            // Three boxes in the viewport, and three far below it
            const boxes = (top: number) =>
              colors.map(([r, g, b], index) =>
                `<div style="position:absolute;top:${top}px;left:${
                  index * 60
                }px;width:50px;height:50px;background:rgb(${r},${g},${b})"></div>`
              ).join("")
            yield* page.goto(
              fixtureUrl(origin, `<body style="margin:0;height:4000px">${boxes(0)}${boxes(3000)}</body>`),
              { waitUntil: "load" }
            )
            const pixel = (png: Uint8Array) => {
              const pixels = pngRegion(png, { x: 4, y: 4, width: 8, height: 8 })
              for (const value of pixels) {
                assert.deepStrictEqual(value, pixels[0])
              }
              return pixels[0]
            }
            for (const top of [0, 3000]) {
              const shots = yield* Effect.all(
                colors.map((_, index) =>
                  page.screenshot({ area: { clip: cssRect({ x: index * 60, y: top, width: 50, height: 50 }) } })
                ),
                { concurrency: "unbounded" }
              )
              assert.deepStrictEqual(
                shots.map(pixel),
                colors.map((color) => [...color, 255]),
                `clips at ${top}px`
              )
            }
          }))
        }), timeout)

      it.effect(
        "captures the viewport, a clip, an element and the full page, in device pixels",
        () =>
          Effect.gen(function*() {
            const { crossSite, origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(
                fixtureUrl(
                  origin,
                  `<body style="margin:0"><div style="height:1500px"></div><div id="box" style="width:120px;height:80px;background:red"></div><iframe id="frame" style="border:0;width:300px;height:200px" src="${
                    fixtureUrl(
                      crossSite,
                      `<body style="margin:0"><div id="inner" style="margin:20px;width:50px;height:40px;background:blue"></div></body>`
                    )
                  }"></iframe><div style="height:1000px"></div></body>`
                ),
                { waitUntil: "load" }
              )
              const { height, ratio, width } = yield* page.evaluateInMainWorld(() => ({
                width: innerWidth,
                height: innerHeight,
                ratio: devicePixelRatio
              }))
              const viewport = pngSize(yield* page.screenshot())
              assert.deepStrictEqual(viewport, { width: Math.round(width * ratio), height: Math.round(height * ratio) })
              const clip = pngSize(
                yield* page.screenshot({
                  area: { clip: cssRect({ x: 10, y: 2000, width: 100, height: 50 }) }
                })
              )
              assert.deepStrictEqual(clip, { width: 100 * ratio, height: 50 * ratio })
              const box = pngSize(yield* page.screenshot({ area: { element: page.locator("#box") } }))
              assert.deepStrictEqual(box, { width: 120 * ratio, height: 80 * ratio })
              const frame = page.frame(page.locator("#frame"))
              yield* frame.locator("#inner").pipe(Expect.toBeVisible)
              // The iframe is below the fold, where Chromium and Firefox render no frames for it, and the capture
              // waits for its element to hold still without scrolling it into view
              const inside = yield* frame.resolve
              const scrolls = Effect.all([
                page.evaluateInMainWorld(() => [scrollX, scrollY]),
                inside.evaluateInMainWorld(() => [scrollX, scrollY])
              ])
              const before = yield* scrolls
              const inner = pngSize(
                yield* page.screenshot({ area: { element: frame.locator("#inner") } })
              )
              assert.deepStrictEqual(inner, { width: 50 * ratio, height: 40 * ratio })
              assert.deepStrictEqual(yield* scrolls, before)
              const full = pngSize(yield* page.screenshot({ area: "fullPage" }))
              assert.strictEqual(full.height, (1500 + 80 + 200 + 1000) * ratio + (full.height % ratio))
              // Every backend writes JPEG: stock WebKit re-encodes its PNG with its own encoder, as it does WebP
              const jpeg = yield* page.screenshot({ format: "jpeg", quality: 50 })
              assert.deepStrictEqual([...jpeg.subarray(0, 3)], [0xff, 0xd8, 0xff])
              assert.deepStrictEqual(jpegSize(jpeg), viewport)
              const webp = yield* Effect.exit(page.screenshot({ format: "webp", quality: 50 }))
              if (yield* fullySupports("screenshot.format")) {
                assert(Exit.isSuccess(webp), String(webp))
                // RIFF, a length, then WEBP
                assert.strictEqual(new TextDecoder().decode(webp.value.subarray(0, 4)), "RIFF")
                assert.strictEqual(new TextDecoder().decode(webp.value.subarray(8, 12)), "WEBP")
              } else {
                assert.deepInclude((reasonOf(webp) as unknown as Page.PageError).reason, {
                  _tag: "Unsupported",
                  capability: "screenshot.format"
                })
              }
              // An element that isn't there isn't visible yet, so the capture waits for it until its deadline
              const waited = reasonOf(
                yield* Effect.exit(
                  page.screenshot({ area: { element: page.locator("#none") } }).pipe(Deadline.within("1 second"))
                )
              )
              assert(Deadline.isTimeout(waited), String(waited))
              // With its checks off, it doesn't wait: an element that isn't there is the locator's NoMatch
              const missing = reasonOf(
                yield* Effect.exit(
                  page.screenshot({
                    area: { element: page.locator("#none") },
                    checks: { visible: false, stable: false }
                  })
                )
              )
              assert.strictEqual((missing as unknown as Page.PageError).reason._tag, "NoMatch")
            }))
          }),
        timeout
      )

      it.effect("waits for an element to be shown and to hold still before capturing it", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(
              fixtureUrl(
                origin,
                `<!DOCTYPE html><body style="margin:0"><div id="grow" style="display:none;width:10px;height:20px;background:red"></div></body>`
              ),
              { waitUntil: "load" }
            )
            const ratio = yield* page.evaluateInMainWorld(() => devicePixelRatio)
            // Shown after the capture starts, then widened from 10px to 120px by a transition
            const grow = (delay: number, duration: number) =>
              page.evaluateInMainWorld(([delay, duration]) => {
                const element = document.querySelector<HTMLElement>("#grow")!
                element.style.transition = "none"
                element.style.display = "none"
                element.style.width = "10px"
                setTimeout(() => {
                  element.style.display = "block"
                  element.getBoundingClientRect()
                  element.style.transition = `width ${duration}ms linear`
                  element.style.width = "120px"
                }, delay)
              }, [delay, duration] as const)
            const element = page.locator("#grow")
            yield* grow(200, 400)
            assert.deepStrictEqual(pngSize(yield* page.screenshot({ area: { element } })), {
              width: 120 * ratio,
              height: 20 * ratio
            })
            // With its checks off, the element is captured as it is, mid-transition
            yield* grow(0, 3000)
            yield* element.pipe(Expect.toBeVisible)
            const now = pngSize(
              yield* page.screenshot({ area: { element }, checks: { visible: false, stable: false } })
            )
            assert.isBelow(now.width, 120 * ratio)
            assert.strictEqual(now.height, 20 * ratio)
          }))
        }), timeout)

      it.effect("waits for a capture element's own box when its contents are visible", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(
              fixtureUrl(
                origin,
                `<!DOCTYPE html><div id="contents" style="display:contents"><button>Visible</button></div>`
              ),
              { waitUntil: "load" }
            )
            const error = reasonOf(
              yield* Effect.exit(
                page.screenshot({ area: { element: page.locator("#contents") } }).pipe(Deadline.within("1 second"))
              )
            )
            assert(Deadline.isTimeout(error), String(error))
            assert.match(
              Option.getOrElse(error.hint, () => ""),
              /isn't visible/
            )
            const uncheckedExit = yield* Effect.exit(
              page.screenshot({
                area: { element: page.locator("#contents") },
                checks: { visible: false, stable: false }
              })
            )
            const unchecked = reasonOf(uncheckedExit)
            assert.strictEqual(unchecked?._tag, "PageError", String(uncheckedExit))
            assert.strictEqual(unchecked?.reason?._tag, "InvalidInput", String(uncheckedExit))
          }))
        }), timeout)

      it.effect("captures a clip in the viewport below a short page's content", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            // No doctype: in quirks mode the root element is only as tall as its content (QUIRKS.md, Q114)
            yield* page.goto(fixtureUrl(origin, `<p>hi</p>`), { waitUntil: "load" })
            const ratio = yield* page.evaluateInMainWorld(() => devicePixelRatio)
            const clip = pngSize(
              yield* page.screenshot({ area: { clip: cssRect({ x: 0, y: 200, width: 20, height: 20 }) } })
            )
            assert.deepStrictEqual(clip, { width: 20 * ratio, height: 20 * ratio })
          }))
        }), timeout)

      it.effect(
        "encloses an element after frame translation and before viewport clipping",
        () =>
          Effect.gen(function*() {
            const { origin, crossSite } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(
                fixtureUrl(
                  origin,
                  `<!DOCTYPE html><body style="margin:0;overflow:hidden">
                <iframe id="frame" style="position:absolute;left:10.75px;top:10.75px;border:0;width:200px;height:200px" src="${
                  fixtureUrl(
                    crossSite,
                    "<body style=\"margin:0\"><div id=\"inner\" style=\"position:absolute;left:10.75px;top:10.75px;width:50.25px;height:21.25px;background:red\"></div></body>"
                  )
                }"></iframe>
                <div id="cut" style="position:fixed;right:-10.25px;bottom:-10.25px;width:50.5px;height:21.5px;background:red"></div>
                </body>`
                ),
                { waitUntil: "load" }
              )
              const ratio = yield* page.evaluateInMainWorld(() => devicePixelRatio)
              const inner = page.frame(page.locator("#frame")).locator("#inner")
              yield* inner.pipe(Expect.toBeVisible)
              // Translate first: the box starts at 21.5, not at each document's separately rounded origin.
              assert.deepStrictEqual(pngSize(yield* page.screenshot({ area: { element: inner } })), {
                width: 51 * ratio,
                height: 22 * ratio
              })
              assert.deepStrictEqual(
                pngSize(
                  yield* page.screenshot({
                    area: { element: page.locator("#cut") },
                    beyondViewport: false
                  })
                ),
                { width: 41 * ratio, height: 12 * ratio }
              )
            }))
          }),
        timeout
      )

      // Firefox quantizes this transformed box to zero before the capture reads it.
      if (name !== "Firefox") {
        it.effect(
          "keeps a positive element box nonempty when applying the rounding tolerance",
          () =>
            Effect.gen(function*() {
              const { origin } = yield* site
              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* SharedContext.newPage
                yield* page.goto(
                  fixtureUrl(
                    origin,
                    `<!DOCTYPE html><div id="tiny" style="position:absolute;left:10px;top:10px;width:1px;height:1px;transform-origin:top left;transform:scale(0.0005);background:red"></div>`
                  ),
                  { waitUntil: "load" }
                )
                const { height, ratio, width } = yield* page.evaluateInMainWorld(() => {
                  const box = document.querySelector("#tiny")!.getBoundingClientRect()
                  return { width: box.width, height: box.height, ratio: devicePixelRatio }
                })
                assert.isAbove(width, 0)
                assert.isAbove(height, 0)
                assert.isBelow(width, 0.001)
                assert.isBelow(height, 0.001)
                const image = yield* page.screenshot({ area: { element: page.locator("#tiny") } })
                assert.deepStrictEqual(pngSize(image), { width: ratio, height: ratio })
              }))
            }),
          timeout
        )
      }

      it.effect("refuses to capture an element with no height", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(
              fixtureUrl(
                origin,
                `<!DOCTYPE html><div id="flat" style="width:100px;height:0"></div>` +
                  // At a fractional position, the empty box is refused before it is widened to whole pixels
                  `<div id="fractional" style="position:absolute;left:300.25px;top:30.25px;width:40px;height:0"></div>`
              ),
              { waitUntil: "load" }
            )
            // An element with no height isn't visible, so by default the capture waits for it until its deadline
            const waited = reasonOf(
              yield* Effect.exit(
                page.screenshot({ area: { element: page.locator("#flat") } }).pipe(Deadline.within("1 second"))
              )
            )
            assert(Deadline.isTimeout(waited), String(waited))
            assert.match(waited.message, /isn't visible/)
            for (const selector of ["#flat", "#fractional"]) {
              const exit = yield* Effect.exit(
                page.screenshot({ area: { element: page.locator(selector) }, checks: { visible: false } })
              )
              assert(Exit.isFailure(exit), `a capture of ${selector}, with no height, succeeded`)
              const error = reasonOf(exit)
              assert.strictEqual(error?._tag, "PageError", String(exit))
              assert.strictEqual(error?.reason?._tag, "InvalidInput", String(exit))
            }
          }))
        }), timeout)

      it.effect(
        "refuses a zero-width element before cutting its capture to the viewport",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(
                fixtureUrl(origin, `<!DOCTYPE html><div id="thin" style="width:0;height:100px"></div>`),
                { waitUntil: "load" }
              )
              const element = page.locator("#thin")
              for (const beyondViewport of [false, true]) {
                const exit = yield* Effect.exit(
                  page.screenshot({ area: { element }, beyondViewport, checks: { visible: false } })
                )
                assert(Exit.isFailure(exit), "a capture of a zero-width element succeeded")
                const error = reasonOf(exit)
                if (!Page.isPageError(error) || error.reason._tag !== "InvalidInput") {
                  return assert.fail(String(exit))
                }
                assert.strictEqual(error.reason.input, "area")
                assert.strictEqual(error.reason.expected, "an element with a positive width and height")
                assert.match(error.reason.hint, /is 0×100$/)
              }
            }))
          }),
        timeout
      )

      it.effect(
        "captures the whole-pixel rectangle enclosing an element's fractional box",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(
                fixtureUrl(
                  origin,
                  `<!DOCTYPE html><body style="margin:0">` +
                    // Edges 10.25 to 60.76 and 5.1 to 26.9: enclosed by 10 to 61 and 5 to 27
                    `<div id="fraction" style="position:absolute;left:10.25px;top:5.1px;width:50.51px;height:21.8px;background:red"></div>` +
                    // Edges 20.4 to 72.7 and 40.3 to 62.5: rounding each of left and width drops the right column
                    `<div id="offset" style="position:absolute;left:20.4px;top:40.3px;width:52.3px;height:22.2px;background:green"></div>` +
                    // A 100px square turned 200 degrees: its box is about 128.17px square, from 85.9 to 214.1
                    `<div id="rotated" style="position:absolute;left:100px;top:100px;width:100px;height:100px;background:blue;transform:rotate(200deg)"></div>` +
                    `</body>`
                ),
                { waitUntil: "load" }
              )
              const ratio = yield* page.evaluateInMainWorld(() => devicePixelRatio)
              const size = (selector: string) =>
                Effect.map(page.screenshot({ area: { element: page.locator(selector) } }), pngSize)
              assert.deepStrictEqual(
                {
                  fraction: yield* size("#fraction"),
                  offset: yield* size("#offset"),
                  rotated: yield* size("#rotated")
                },
                {
                  fraction: { width: 51 * ratio, height: 22 * ratio },
                  offset: { width: 53 * ratio, height: 23 * ratio },
                  rotated: { width: 130 * ratio, height: 130 * ratio }
                }
              )
            }))
          }),
        timeout
      )

      it.effect("captures in CSS pixels and without a background where the backend can", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(origin, `<!DOCTYPE html><p>hi</p>`), { waitUntil: "load" })
            const width = yield* page.evaluateInMainWorld(() => innerWidth)
            const clip = cssRect({ x: 0, y: 200, width: 20, height: 20 })
            const firstPixel = (bytes: Uint8Array, type: string) =>
              page.evaluateInMainWorld(
                async ([base64, mime]: readonly [string, string]) => {
                  const binary = atob(base64)
                  const data = new Uint8Array(binary.length)
                  for (let i = 0; i < binary.length; i++) {
                    data[i] = binary.charCodeAt(i)
                  }
                  const bitmap = await createImageBitmap(new Blob([data], { type: mime }))
                  try {
                    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
                    const ctx = canvas.getContext("2d")!
                    ctx.drawImage(bitmap, 0, 0)
                    return Array.from(ctx.getImageData(0, 0, 1, 1).data)
                  } finally {
                    bitmap.close()
                  }
                },
                [Buffer.from(bytes).toString("base64"), type] as const
              )
            const css = yield* Effect.exit(page.screenshot({ scale: "css" }))
            const clear = yield* Effect.exit(
              page.screenshot({
                omitBackground: true,
                area: { clip }
              })
            )
            const jpeg = yield* page.screenshot({
              format: "jpeg",
              quality: 90,
              omitBackground: true,
              area: { clip }
            })
            const webp = yield* Effect.exit(
              page.screenshot({
                format: "webp",
                quality: 90,
                omitBackground: true,
                area: { clip }
              })
            )
            if (yield* supports("screenshot.cssScale")) {
              assert.isTrue(Exit.isSuccess(css) && pngSize(css.value).width === width)
            } else {
              assert.deepInclude((reasonOf(css) as unknown as Page.PageError).reason, {
                _tag: "Unsupported",
                capability: "screenshot.cssScale"
              })
            }
            assert.deepStrictEqual([...jpeg.subarray(0, 3)], [0xff, 0xd8, 0xff])
            assert.deepStrictEqual(yield* firstPixel(jpeg, "image/jpeg"), [255, 255, 255, 255])
            if (yield* supports("screenshot.omitBackground")) {
              assert.isTrue(Exit.isSuccess(clear))
              if (Exit.isSuccess(clear)) {
                assert.strictEqual(firstAlpha(clear.value), 0)
              }
              assert.isTrue(Exit.isSuccess(webp))
              if (Exit.isSuccess(webp)) {
                assert.strictEqual(new TextDecoder().decode(webp.value.subarray(0, 4)), "RIFF")
                assert.strictEqual(new TextDecoder().decode(webp.value.subarray(8, 12)), "WEBP")
                assert.strictEqual((yield* firstPixel(webp.value, "image/webp"))[3], 0)
              }
            } else {
              assert.deepInclude((reasonOf(clear) as unknown as Page.PageError).reason, {
                _tag: "Unsupported",
                capability: "screenshot.omitBackground"
              })
              assert.deepInclude((reasonOf(webp) as unknown as Page.PageError).reason, {
                _tag: "Unsupported",
                capability: "screenshot.omitBackground"
              })
            }
            // The background is back afterwards
            const after = yield* page.screenshot({
              area: { clip }
            })
            assert.strictEqual(firstAlpha(after), 255)
          }))
        }), timeout)

      it.effect(
        "captures the viewport, a clip and a full page in CSS pixels at a device scale of 2",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            // Stock WebKit sizes the window at a device scale of 1, and refuses CSS pixels either way
            const deviceScaleFactor = (yield* fullySupports("emulation.viewport")) ? 2 : 1
            yield* Effect.scoped(Effect.gen(function*() {
              const context = yield* Browser.newContext({
                emulation: { viewport: { width: 400, height: 300, deviceScaleFactor, mobile: false } }
              })
              const page = yield* context.newPage
              // The blue band is visible only after scrolling. The scrollbar track has its own color.
              yield* page.goto(
                fixtureUrl(
                  origin,
                  `<!DOCTYPE html><style>` +
                    `html::-webkit-scrollbar{width:16px}` +
                    `html::-webkit-scrollbar-track{background:rgb(230,180,70)}` +
                    `html::-webkit-scrollbar-thumb{background:rgb(90,40,100)}` +
                    `body{margin:0;height:1200px;background:rgb(30,170,90)}` +
                    `div{position:absolute;inset:400px 0 auto auto;width:8px;height:100px;background:rgb(20,70,180)}` +
                    `</style><div></div>`
                ),
                { waitUntil: "load" }
              )
              const before = yield* page.evaluateInMainWorld(() => {
                scrollTo(0, 300)
                return {
                  scrollY,
                  ratio: devicePixelRatio,
                  width: innerWidth,
                  clientWidth: document.documentElement.clientWidth
                }
              })
              const { ratio } = before
              assert.strictEqual(ratio, deviceScaleFactor)
              assert.strictEqual(before.scrollY, 300)
              const areas = [
                { name: "viewport", area: "viewport" },
                { name: "clip", area: { clip: cssRect({ x: 10, y: 20, width: 50, height: 40 }) } },
                { name: "fullPage", area: "fullPage" }
              ] as const
              for (const { area, name: areaName } of areas) {
                const device = yield* page.screenshot({ area })
                const deviceSize = pngSize(device)
                const css = yield* Effect.exit(page.screenshot({ area, scale: "css" }))
                if (yield* supports("screenshot.cssScale")) {
                  assert(Exit.isSuccess(css), `${areaName}: ${String(css)}`)
                  assert.deepStrictEqual(
                    pngSize(css.value),
                    { width: deviceSize.width / ratio, height: deviceSize.height / ratio },
                    areaName
                  )
                  if (area === "viewport") {
                    const sample = (image: Uint8Array, x: number, y: number) =>
                      pngRegion(image, { x, y, width: 1, height: 1 })[0]
                    const x = before.clientWidth - 2
                    assert.deepStrictEqual(sample(device, x * ratio, 125 * ratio), [20, 70, 180, 255], "device band")
                    assert.deepStrictEqual(sample(css.value, x, 125), [20, 70, 180, 255], "CSS band")
                    if (name === "Chromium") {
                      assert.isBelow(before.clientWidth, before.width, "classic scrollbar gutter")
                      const track = Math.floor((before.clientWidth + before.width) / 2)
                      assert.deepStrictEqual(
                        sample(device, track * ratio, 240 * ratio),
                        [230, 180, 70, 255],
                        "device track"
                      )
                      assert.deepStrictEqual(sample(css.value, track, 240), [230, 180, 70, 255], "CSS track")
                    } else {
                      const edge = deviceSize.width / ratio - 2
                      assert.deepStrictEqual(
                        sample(css.value, edge, 240),
                        sample(device, edge * ratio, 240),
                        "viewport edge"
                      )
                    }
                    const after = yield* page.evaluateInMainWorld(() => ({
                      scrollY,
                      ratio: devicePixelRatio,
                      width: innerWidth,
                      clientWidth: document.documentElement.clientWidth
                    }))
                    assert.deepStrictEqual(after, before, "viewport geometry after capture")
                    continue
                  }
                  // It draws the page: its middle is the page's green
                  const size = pngSize(css.value)
                  const middle = pngRegion(css.value, {
                    x: Math.floor(size.width / 2),
                    y: Math.floor(size.height / 2),
                    width: 1,
                    height: 1
                  })
                  assert.deepStrictEqual(middle[0], [30, 170, 90, 255], areaName)
                } else {
                  assert.deepInclude((reasonOf(css) as unknown as Page.PageError).reason, {
                    _tag: "Unsupported",
                    capability: "screenshot.cssScale"
                  })
                }
              }
              if (yield* supports("screenshot.cssScale")) {
                // The viewport's size is the browser's: a page's own script can replace `innerWidth` and `innerHeight`
                yield* page.evaluateInMainWorld(() => {
                  Object.defineProperties(window, { innerWidth: { value: 2000 }, innerHeight: { value: 2000 } })
                })
                assert.deepStrictEqual(
                  pngSize(yield* page.screenshot({ scale: "css" })),
                  { width: 400, height: 300 },
                  "viewport after the page replaces innerWidth and innerHeight"
                )
              }
            }))
          }),
        timeout
      )

      it.effect("rounds a fractional CSS screenshot clip at CSS scale", () =>
        Effect.gen(function*() {
          if (!(yield* supports("screenshot.cssScale")) || !(yield* fullySupports("emulation.viewport"))) {
            return
          }
          yield* Effect.scoped(Effect.gen(function*() {
            const context = yield* Browser.newContext({
              emulation: { viewport: { width: 400, height: 300, deviceScaleFactor: 2, mobile: false } }
            })
            const page = yield* context.newPage
            const image = yield* page.screenshot({
              area: { clip: cssRect({ x: 10.25, y: 20.25, width: 50.25, height: 50.25 }) },
              scale: "css"
            })
            assert.deepStrictEqual(pngSize(image), { width: 50, height: 50 })
          }))
        }), timeout)

      it.effect("keeps fractional CSS screenshot dimensions across device scales", () =>
        Effect.gen(function*() {
          if (!(yield* supports("screenshot.cssScale")) || !(yield* fullySupports("emulation.viewport"))) {
            return
          }
          const sizes: Array<{ width: number; height: number }> = []
          for (const deviceScaleFactor of [1, 2]) {
            sizes.push(
              yield* Effect.scoped(Effect.gen(function*() {
                const context = yield* Browser.newContext({
                  emulation: { viewport: { width: 400, height: 300, deviceScaleFactor, mobile: false } }
                })
                const page = yield* context.newPage
                return pngSize(
                  yield* page.screenshot({
                    area: { clip: cssRect({ x: 0, y: 0, width: 10.75, height: 10.75 }) },
                    scale: "css"
                  })
                )
              }))
            )
          }
          assert.deepStrictEqual(sizes[1], sizes[0])
        }), timeout)

      it.effect("captures a subpixel CSS clip at the viewport edge at device scale one", () =>
        Effect.gen(function*() {
          if (!(yield* supports("screenshot.cssScale")) || !(yield* fullySupports("emulation.viewport"))) {
            return
          }
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const context = yield* Browser.newContext({
              emulation: { viewport: { width: 400, height: 300, deviceScaleFactor: 1, mobile: false } }
            })
            const page = yield* context.newPage
            yield* page.goto(
              fixtureUrl(
                origin,
                `<!DOCTYPE html><style>
                  html { scrollbar-width: none }
                  body { margin: 0; height: 600px; background: white }
                  div { position: absolute; right: 0; width: 1px; height: 1px }
                  #column { top: 20px; height: 10px; background: rgb(20,70,180) }
                  #viewport { top: 299px; background: rgb(30,170,90) }
                  #document { top: 599px; background: rgb(230,180,70) }
                </style><div id="column"></div><div id="viewport"></div>
                <div id="document"></div>`
              ),
              { waitUntil: "load" }
            )
            const image = yield* page.screenshot({
              area: { clip: cssRect({ x: 399.75, y: 20, width: 0.25, height: 10 }) },
              scale: "css"
            })
            assert.deepStrictEqual(Array.from(image.subarray(0, 8)), [137, 80, 78, 71, 13, 10, 26, 10])
            assert.deepStrictEqual(pngSize(image), { width: 1, height: 10 })
            assert.deepStrictEqual(
              pngRegion(image, { x: 0, y: 0, width: 1, height: 10 }),
              Array.from({ length: 10 }, () => [20, 70, 180, 255])
            )

            const viewportCorner = yield* page.screenshot({
              area: { clip: cssRect({ x: 399.75, y: 299.75, width: 2, height: 2 }) },
              beyondViewport: false,
              scale: "css"
            })
            const documentCorner = yield* page.screenshot({
              area: { clip: cssRect({ x: 399.75, y: 599.75, width: 0.25, height: 0.25 }) },
              scale: "css"
            })
            assert.deepStrictEqual(pngSize(viewportCorner), { width: 1, height: 1 })
            assert.deepStrictEqual(pngRegion(viewportCorner, { x: 0, y: 0, width: 1, height: 1 }), [[30, 170, 90, 255]])
            assert.deepStrictEqual(pngSize(documentCorner), { width: 1, height: 1 })
            assert.deepStrictEqual(pngRegion(documentCorner, { x: 0, y: 0, width: 1, height: 1 }), [[
              230,
              180,
              70,
              255
            ]])

            const invalidClips = [
              { x: 399.75, y: 20, width: 0, height: 10 },
              { x: 399.75, y: 20, width: 0.25, height: -1 },
              { x: 400, y: 20, width: 10, height: 10 }
            ]
            for (const clip of invalidClips) {
              const error = yield* Effect.flip(page.screenshot({
                area: { clip: cssRect(clip) },
                beyondViewport: false,
                scale: "css"
              }))
              assert(error._tag === "PageError")
              assert.deepInclude(error.reason, { _tag: "InvalidInput", input: "area" })
            }
            const outsideDocument = yield* Effect.flip(page.screenshot({
              area: { clip: cssRect({ x: 399.75, y: 600, width: 0.25, height: 0.25 }) },
              scale: "css"
            }))
            assert(outsideDocument._tag === "PageError")
            assert.deepInclude(
              outsideDocument.reason,
              { _tag: "InvalidInput", input: "area" }
            )
          }))
        }), timeout)

      it.effect(
        "gives a clip past the document's edges at the size asked for, with no page past them",
        () =>
          Effect.gen(function*() {
            if (!(yield* supports("emulation.viewport"))) {
              return
            }
            const { origin } = yield* site
            const scales: Array<"device" | "css"> = (yield* supports("screenshot.cssScale"))
              ? ["device", "css"]
              : ["device"]
            const green = [30, 170, 90, 255]
            const blue = [20, 70, 180, 255]
            // Chromium paints the page's background past the document, and the others leave it transparent
            const none = name === "Chromium" ? [255, 255, 255, 255] : [0, 0, 0, 0]
            for (const scale of scales) {
              yield* Effect.scoped(Effect.gen(function*() {
                const context = yield* Browser.newContext({
                  emulation: {
                    viewport: { width: 500, height: 500, deviceScaleFactor: scale === "css" ? 2 : 1, mobile: false }
                  }
                })
                const page = yield* context.newPage
                yield* page.goto(
                  fixtureUrl(
                    origin,
                    `<!DOCTYPE html><style>html { scrollbar-width: none } body { margin: 0; height: 600px; background: white }
                    #fill { position: absolute; inset: 0 0 auto 0; height: 600px; background: rgb(30,170,90) }
                    #hanging { position: absolute; left: -30px; top: 100px; width: 60px; height: 20px;
                      background: rgb(20,70,180) }</style><div id="fill"></div><div id="hanging"></div>`
                  ),
                  { waitUntil: "load" }
                )
                const check = (
                  image: Uint8Array,
                  width: number,
                  height: number,
                  points: ReadonlyArray<readonly [number, number, ReadonlyArray<number>]>
                ) => {
                  assert.deepStrictEqual(pngSize(image), { width, height }, scale)
                  for (const [x, y, color] of points) {
                    assert.deepStrictEqual(
                      pngRegion(image, { x, y, width: 1, height: 1 }),
                      [color],
                      `${scale} ${width}x${height} at ${x},${y}`
                    )
                  }
                }
                const clip = (x: number, y: number, width: number, height: number) =>
                  page.screenshot({ area: { clip: cssRect({ x, y, width, height }) }, scale })
                check(yield* clip(450, 550, 100, 100), 100, 100, [
                  [49, 49, green],
                  [50, 10, none],
                  [10, 50, none],
                  [99, 99, none]
                ])
                check(yield* clip(1000, 1000, 20, 10), 20, 10, [[0, 0, none], [19, 9, none]])
                const left = yield* clip(-50, 10, 100, 10)
                const hanging = yield* page.screenshot({ area: { element: page.locator("#hanging") }, scale })
                check(left, 100, 10, [[49, 5, none], [50, 5, green]])
                // WebKit draws what the page puts left of its origin, which Chromium and Firefox can't capture
                const offPage = name === "WebKit" ? blue : none
                check(hanging, 60, 20, [[29, 10, offPage], [30, 10, blue], [59, 10, blue]])
              }))
            }
          }),
        timeout
      )

      it.effect("keeps an element whose bottom is the document's last row at its size", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            const sizes: Array<{ width: number; height: number }> = []
            // The document is 599.6 and 600.4 pixels tall, both a scroll height of 600
            for (const height of [30, 30.8]) {
              yield* page.goto(
                fixtureUrl(
                  origin,
                  `<!DOCTYPE html><style>body { margin: 0 }</style><div style="height:569.6px"></div>` +
                    `<div id="last" style="width:40px;height:${height}px;background:blue"></div>`
                ),
                { waitUntil: "load" }
              )
              sizes.push(pngSize(yield* page.screenshot({ area: { element: page.locator("#last") } })))
            }
            const ratio = yield* page.evaluateInMainWorld(() => devicePixelRatio)
            assert.deepStrictEqual(sizes, [
              { width: 40 * ratio, height: 31 * ratio },
              { width: 40 * ratio, height: 32 * ratio }
            ])
          }))
        }), timeout)

      // Chromium drops a clip's position where it starts left of the page, so Strider draws such an image itself
      if (name === "Chromium") {
        it.effect(
          "captures what is on the page of a clip or element that starts left of it",
          () =>
            Effect.gen(function*() {
              const { origin } = yield* site
              const yellow = [255, 255, 0, 255]
              const blue = [0, 0, 255, 255]
              const style = `<style>html { scrollbar-width: none; background: rgb(255,255,0) } body { margin: 0 }
                #l { position: absolute; top: 700px; height: 20px; background: rgb(0,0,255) }
                /* Fixed above the page, where no image may show it */
                #f { position: fixed; left: -9999px; top: -9999px; width: 20000px; height: 9999px; background: lime }
                </style><div id="f"></div><div style="height: 2000px"></div>`
              const fixture = fixtureUrl(
                origin,
                `<!DOCTYPE html>${style}<div id="l" style="left: -30px; width: 60px"></div>`
              )
              /** One row of an image: `strip` pixels of the background left of the page, the box after them. */
              const check = (image: Uint8Array, width: number, height: number, strip: number, label: string) => {
                assert.deepStrictEqual(pngSize(image), { width, height }, label)
                assert.deepStrictEqual(
                  pngRegion(image, { x: 0, y: height / 2, width, height: 1 }),
                  Array.from({ length: width }, (_, x) => x < strip ? yellow : blue),
                  label
                )
              }
              const open = (emulation: NonNullable<UserContext.Options["emulation"]>) =>
                Effect.flatMap(Browser.newContext({ emulation }), (context) => context.newPage)
              const viewport = { width: 500, height: 500, deviceScaleFactor: 1, mobile: false }
              const area = cssRect({ x: -30, y: 700, width: 60, height: 20 })

              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* open({ viewport })
                const scrollPage = (x: number, y: number) =>
                  page.evaluateInMainWorld(
                    ([x, y]: readonly [number, number]) => window.scrollTo(x, y),
                    [x, y] as const
                  )
                const clip = (x: number, width: number, scale?: number) =>
                  page.screenshot({
                    area: {
                      clip: { ...cssRect({ x, y: 700, width, height: 20 }), ...(scale === undefined ? {} : { scale }) }
                    }
                  })
                yield* page.goto(fixture, { waitUntil: "load" })
                for (const top of [0, 690]) {
                  yield* scrollPage(0, top)
                  for (const scale of [1, 2]) {
                    check(yield* clip(-30, 60, scale), 60 * scale, 20 * scale, 30 * scale, `clip ${top} ${scale}`)
                  }
                  const element = yield* page.screenshot({ area: { element: page.locator("#l") } })
                  check(element, 60, 20, 30, `element ${top}`)
                }
                check(yield* clip(-0.5, 20), 20, 20, 1, "half a pixel left")
                check(yield* clip(-100, 50), 50, 20, 50, "wholly left")

                const jpeg = yield* page.screenshot({ area: { clip: area }, format: "jpeg", quality: 90 })
                assert.deepStrictEqual(jpegSize(jpeg), { width: 60, height: 20 })
                const colours = yield* page.evaluateInMainWorld(async (data: string) => {
                  const image = await createImageBitmap(await (await fetch("data:image/jpeg;base64," + data)).blob())
                  const context = new OffscreenCanvas(image.width, image.height).getContext("2d")!
                  context.drawImage(image, 0, 0)
                  return [5, 45].map((x) => Array.from(context.getImageData(x, 10, 1, 1).data))
                }, Buffer.from(jpeg).toString("base64"))
                // JPEG's loss moves each channel a little
                for (const [at, colour] of [yellow, blue].entries()) {
                  for (const [channel, value] of colour.entries()) {
                    assert.isBelow(Math.abs(colours[at]![channel]! - value), 8)
                  }
                }

                // Without a background of the page's own, so that the default one is what's omitted
                yield* page.evaluateInMainWorld(() => {
                  document.documentElement.style.background = "transparent"
                })
                const clear = yield* page.screenshot({ area: { clip: area }, omitBackground: true })
                assert.deepStrictEqual(
                  [5, 45].map((x) => pngRegion(clear, { x, y: 10, width: 1, height: 1 })[0]),
                  [[0, 0, 0, 0], blue]
                )

                const huge = yield* Effect.flip(clip(-10, 70_000))
                assert(Page.isPageError(huge))
                assert.strictEqual(huge.reason._tag, "InvalidInput")

                // Right to left, the page scrolls 500 pixels left of its origin, so that is where it starts
                yield* page.goto(
                  fixtureUrl(
                    origin,
                    `<!DOCTYPE html><html dir="rtl">${style}<div style="width: 1000px; height: 1px"></div>` +
                      `<div id="l" style="left: -500px; width: 30px"></div>`
                  ),
                  { waitUntil: "load" }
                )
                for (const [x, y] of [[0, 0], [-500, 690]] as const) {
                  yield* scrollPage(x, y)
                  check(yield* clip(-530, 60), 60, 20, 30, `right to left ${x},${y}`)
                }

                // At device scale 1 the unscrolled left edge is exact even this far from the origin.
                yield* page.goto(
                  fixtureUrl(
                    origin,
                    `<!DOCTYPE html><html dir="rtl">${style}<div style="width: 5000500px; height: 1px"></div>` +
                      `<div id="l" style="left: -5000000px; width: 30px"></div>`
                  ),
                  { waitUntil: "load" }
                )
                check(yield* clip(-5000030, 60), 60, 20, 30, "wide right-to-left page")
              }))

              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* open({ viewport: { ...viewport, deviceScaleFactor: 1.5 } })
                yield* page.goto(fixture, { waitUntil: "load" })
                // 15.375 image pixels are left of the page, so 16 columns are
                check(
                  yield* page.screenshot({ area: { clip: cssRect({ x: -10.25, y: 700, width: 40, height: 20 }) } }),
                  60,
                  30,
                  16,
                  "fractional"
                )
              }))

              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* open({ viewport, javaScript: "disabled" })
                yield* page.goto(fixture, { waitUntil: "load" })
                check(yield* page.screenshot({ area: { clip: area } }), 60, 20, 30, "without JavaScript")
              }))
            }),
          timeout
        )
      }

      // Firefox alone has Strider complete an image past the document's edge, so these are its rules
      if (name === "Firefox") {
        it.effect(
          "completes a JPEG past the document's edge, and rounds and refuses as Firefox does",
          () =>
            Effect.gen(function*() {
              yield* Effect.scoped(Effect.gen(function*() {
                const context = yield* Browser.newContext({
                  emulation: { viewport: { width: 500, height: 500, deviceScaleFactor: 1.5, mobile: false } }
                })
                const page = yield* context.newPage
                yield* page.setContent(
                  `<!DOCTYPE html><style>html { scrollbar-width: none } body { margin: 0 }
                  div { width: 100vw; height: 600px; background: rgb(20,70,180) }</style><div></div>`
                )
                const clip = (x: number, y: number, width: number, height: number) =>
                  page.screenshot({ area: { clip: cssRect({ x, y, width, height }) } })

                const jpeg = yield* page.screenshot({
                  area: { clip: cssRect({ x: 450, y: 10, width: 100, height: 20 }) },
                  format: "jpeg",
                  quality: 90
                })
                assert.deepStrictEqual(Array.from(jpeg.subarray(0, 3)), [255, 216, 255])
                const seen = yield* page.evaluateInMainWorld(async (data: string) => {
                  const image = await createImageBitmap(await (await fetch("data:image/jpeg;base64," + data)).blob())
                  const context = new OffscreenCanvas(image.width, image.height).getContext("2d")!
                  context.drawImage(image, 0, 0)
                  const at = (x: number) => Array.from(context.getImageData(x, 15, 1, 1).data)
                  return { width: image.width, height: image.height, inside: at(30), outside: at(120) }
                }, Buffer.from(jpeg).toString("base64"))
                assert.deepStrictEqual([seen.width, seen.height], [150, 30])
                // JPEG's loss moves each channel a little
                assert.isBelow(Math.abs(seen.inside[2]! - 180), 8)
                assert.isBelow(Math.max(...seen.outside.slice(0, 3)), 8)

                assert.deepStrictEqual(
                  pngSize(yield* clip(495, 10, 10.75, 11.5)),
                  pngSize(yield* clip(10, 10, 10.75, 11.5)),
                  "rounded as a clip Firefox takes whole"
                )

                // Only the left edge is off the page. Rounding its offset and truncating the part independently
                // can leave an extra transparent column on the right.
                yield* page.evaluateInMainWorld(() => scrollTo(0, 100))
                const left = yield* clip(-1.5, 220, 6, 8)
                assert.deepStrictEqual(pngSize(left), { width: 9, height: 12 })
                assert.deepStrictEqual(pngRegion(left, { x: 8, y: 1, width: 1, height: 1 }), [[20, 70, 180, 255]])

                // At CSS scale the same clip shows the same gap, and no column after the part
                const cssLeft = yield* page.screenshot({
                  area: { clip: cssRect({ x: -1.25, y: 220, width: 6, height: 8 }) },
                  scale: "css"
                })
                assert.deepStrictEqual(pngSize(cssLeft), { width: 6, height: 8 })
                assert.deepStrictEqual(pngRegion(cssLeft, { x: 0, y: 1, width: 1, height: 1 }), [[0, 0, 0, 0]])
                assert.deepStrictEqual(pngRegion(cssLeft, { x: 5, y: 1, width: 1, height: 1 }), [[20, 70, 180, 255]])

                // Past the side Firefox takes, and within it but past what a canvas holds
                for (const [width, height] of [[70_000, 10], [40_000, 40_000]] as const) {
                  const error = yield* Effect.flip(clip(-10, 0, width, height))
                  assert(error._tag === "PageError")
                  assert.deepInclude(error.reason, { _tag: "InvalidInput", input: "area" })
                }
              }))
            }),
          timeout
        )
      }

      // Stock WebKit doesn't take these sizes' rules: it captures device pixels alone
      if (name === "Chromium" || name === "Firefox") {
        it.effect("captures a subpixel clip at the viewport edge at device scale", () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            for (const deviceScaleFactor of [1, 2]) {
              yield* Effect.scoped(Effect.gen(function*() {
                const context = yield* Browser.newContext({
                  emulation: { viewport: { width: 400, height: 300, deviceScaleFactor, mobile: false } }
                })
                const page = yield* context.newPage
                yield* page.goto(
                  fixtureUrl(
                    origin,
                    `<!DOCTYPE html><style>html { scrollbar-width: none } body { margin: 0; background: white }
                      div { position: absolute; right: 0; top: 20px; width: 1px; height: 10px; background: rgb(20,70,180) }
                    </style><div></div>`
                  ),
                  { waitUntil: "load" }
                )
                const width = 0.25 / deviceScaleFactor
                const image = yield* page.screenshot({
                  area: { clip: cssRect({ x: 400 - width, y: 20, width, height: 10 }) }
                })
                assert.deepStrictEqual(Array.from(image.subarray(0, 8)), [137, 80, 78, 71, 13, 10, 26, 10])
                const height = 10 * deviceScaleFactor
                assert.deepStrictEqual(pngSize(image), { width: 1, height })
                assert.deepStrictEqual(
                  pngRegion(image, { x: 0, y: 0, width: 1, height }),
                  Array.from({ length: height }, () => [20, 70, 180, 255])
                )

                if (deviceScaleFactor === 2 && name === "Firefox") {
                  // Half a device pixel of this clip's height is on the page, which the image keeps as one row
                  const edge = yield* page.screenshot({
                    area: { clip: cssRect({ x: 10, y: 299.75, width: 10, height: 40 }) }
                  })
                  assert.deepStrictEqual(pngSize(edge), { width: 20, height: 80 })
                  const column = pngRegion(edge, { x: 0, y: 0, width: 1, height: 80 })
                  assert.strictEqual(
                    column.filter((pixel) => pixel[3] === 255).length,
                    1
                  )
                }

                if (deviceScaleFactor === 2) {
                  // This subpixel width already produces one device pixel without enlargement.
                  const visible = yield* page.screenshot({
                    area: { clip: cssRect({ x: 399.375, y: 20, width: 0.625, height: 10 }) }
                  })
                  assert.deepStrictEqual(pngSize(visible), { width: 1, height: 20 })

                  // The other axis keeps its full size where a clip partially overlaps the document.
                  const partial = yield* page.screenshot({
                    area: { clip: cssRect({ x: 399.875, y: 299.875, width: 0.125, height: 5 }) }
                  })
                  assert.deepStrictEqual(pngSize(partial), { width: 1, height: 10 })
                  const ordinary = yield* page.screenshot({
                    area: { clip: cssRect({ x: 395, y: 298, width: 5, height: 5 }) }
                  })
                  assert.deepStrictEqual(pngSize(ordinary), { width: 10, height: 10 })

                  const outside = yield* Effect.flip(page.screenshot({
                    area: { clip: cssRect({ x: 399.875, y: 300, width: 0.125, height: 10 }) }
                  }))
                  assert(outside._tag === "PageError")
                  assert.deepInclude(outside.reason, { _tag: "InvalidInput", input: "area" })
                }
              }))
            }
          }), timeout)
      }

      if (name === "Chromium" || name === "Firefox") {
        it.effect("keeps a whole-pixel clip's size where it extends past the viewport", () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const context = yield* Browser.newContext({
                emulation: { viewport: { width: 400, height: 300, deviceScaleFactor: 1, mobile: false } }
              })
              const page = yield* context.newPage
              yield* page.goto(
                fixtureUrl(
                  origin,
                  `<!DOCTYPE html><style>html { scrollbar-width: none } body { margin: 0; background: white }</style>`
                ),
                { waitUntil: "load" }
              )
              // Only a quarter pixel of this clip is on the page, but the clip itself is 5 pixels wide, which
              // Chromium captures as it is
              const edge = cssRect({ x: 399.75, y: 20, width: 5, height: 10 })
              assert.deepStrictEqual(pngSize(yield* page.screenshot({ area: { clip: edge } })), {
                width: 5,
                height: 10
              }, "device scale")
              assert.deepStrictEqual(pngSize(yield* page.screenshot({ area: { clip: edge }, scale: "css" })), {
                width: 5,
                height: 10
              }, "CSS scale")
              const outside = yield* page.screenshot({
                area: { clip: cssRect({ x: 1000, y: 1000, width: 10, height: 10 }) }
              })
              assert.deepStrictEqual(Array.from(outside.subarray(0, 8)), [137, 80, 78, 71, 13, 10, 26, 10])
              assert.deepStrictEqual(pngSize(outside), { width: 10, height: 10 })
              yield* page.goto(
                fixtureUrl(
                  origin,
                  `<!DOCTYPE html><style>html::-webkit-scrollbar{width:16px}` +
                    `body{margin:0;height:1200px;background:rgb(30,170,90)}</style>`
                ),
                { waitUntil: "load" }
              )
              // Over the scrollbar and past the viewport, outside the document's 384-pixel width
              const gutter = cssRect({ x: 390, y: 20, width: 20, height: 10 })
              assert.deepStrictEqual(pngSize(yield* page.screenshot({ area: { clip: gutter } })), {
                width: 20,
                height: 10
              }, "over the scrollbar")
            }))
          }), timeout)
      }

      it.effect("captures a CSS-scale clip over the viewport's scrollbar", () =>
        Effect.gen(function*() {
          if (!(yield* supports("screenshot.cssScale")) || !(yield* fullySupports("emulation.viewport"))) {
            return
          }
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const context = yield* Browser.newContext({
              emulation: { viewport: { width: 400, height: 300, deviceScaleFactor: 1, mobile: false } }
            })
            const page = yield* context.newPage
            yield* page.goto(
              fixtureUrl(
                origin,
                `<!DOCTYPE html><style>` +
                  `html::-webkit-scrollbar{width:16px}` +
                  `html::-webkit-scrollbar-track{background:rgb(230,180,70)}` +
                  `html::-webkit-scrollbar-thumb{background:rgb(90,40,100)}` +
                  `body{margin:0;height:1200px;background:rgb(30,170,90)}` +
                  `</style>`
              ),
              { waitUntil: "load" }
            )
            const gutter = yield* page.evaluateInMainWorld(() => innerWidth - document.documentElement.clientWidth)
            if (name === "Chromium") {
              assert.strictEqual(gutter, 16, "classic scrollbar gutter")
            }
            // The viewport capture at CSS scale includes the scrollbar, so a clip over it is inside the viewport
            const edge = yield* page.screenshot({
              area: { clip: cssRect({ x: 399.75, y: 240, width: 0.25, height: 10 }) },
              scale: "css"
            })
            assert.deepStrictEqual(pngSize(edge), { width: 1, height: 10 })
            if (name === "Chromium") {
              assert.deepStrictEqual(
                pngRegion(edge, { x: 0, y: 0, width: 1, height: 10 }),
                Array.from({ length: 10 }, () => [230, 180, 70, 255]),
                "scrollbar track"
              )
            }
            // A whole-pixel clip there has the same size at either scale, as it did before subpixel clips were widened
            const clip = cssRect({ x: 390, y: 240, width: 5, height: 10 })
            const device = yield* page.screenshot({ area: { clip } })
            const css = yield* page.screenshot({ area: { clip }, scale: "css" })
            assert.deepStrictEqual(pngSize(device), { width: 5, height: 10 })
            assert.deepStrictEqual(pngSize(css), { width: 5, height: 10 })
            if (name === "Chromium") {
              const sample = { x: 2, y: 5, width: 1, height: 1 }
              assert.deepStrictEqual(pngRegion(device, sample), [[230, 180, 70, 255]], "device track")
              assert.deepStrictEqual(pngRegion(css, sample), [[230, 180, 70, 255]], "CSS track")
              const visible = yield* page.screenshot({
                area: { clip: cssRect({ x: 399.75 - gutter, y: 240, width: 2, height: 10 }) },
                beyondViewport: false,
                scale: "css"
              })
              assert.deepStrictEqual(pngSize(visible), { width: 1, height: 10 })
              assert.deepStrictEqual(
                pngRegion(visible, { x: 0, y: 5, width: 1, height: 1 }),
                [[30, 170, 90, 255]],
                "visible content next to the scrollbar"
              )
            }
          }))
        }), timeout)

      it.effect("keeps CSS screenshot dimensions when the device scale is below one", () =>
        Effect.gen(function*() {
          if (!(yield* supports("screenshot.cssScale")) || !(yield* fullySupports("emulation.viewport"))) {
            return
          }
          yield* Effect.scoped(Effect.gen(function*() {
            const context = yield* Browser.newContext({
              emulation: { viewport: { width: 400, height: 300, deviceScaleFactor: 0.5, mobile: false } }
            })
            const page = yield* context.newPage
            const css = yield* Effect.exit(page.screenshot({ scale: "css" }))
            // Firefox only scales a capture down, so it can't reach CSS pixels below a device pixel ratio of 1
            if (yield* fullySupports("screenshot.cssScale")) {
              assert(Exit.isSuccess(css), String(css))
              assert.deepStrictEqual(pngSize(css.value), { width: 400, height: 300 })
            } else {
              assert.deepInclude((reasonOf(css) as unknown as Page.PageError).reason, {
                _tag: "Unsupported",
                capability: "screenshot.cssScale"
              })
            }
          }))
        }), timeout)

      it.effect("captures a rootless viewport in CSS pixels", () =>
        Effect.gen(function*() {
          if (!(yield* supports("screenshot.cssScale"))) {
            return
          }
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.evaluateInMainWorld(() => document.documentElement.remove())
            const device = pngSize(yield* page.screenshot())
            const ratio = yield* page.evaluateInMainWorld(() => devicePixelRatio)
            assert.deepStrictEqual(pngSize(yield* page.screenshot({ scale: "css" })), {
              width: device.width / ratio,
              height: device.height / ratio
            })
          }))
        }), timeout)

      it.effect(
        "cuts a clip to the part the viewport shows when it isn't to go beyond it",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              // Scrolled 100 down: a green band at the viewport's bottom edge, and red below it, out of view
              yield* page.goto(
                fixtureUrl(origin, `<!DOCTYPE html>${viewportEdge}`),
                { waitUntil: "load" }
              )
              const { height, ratio, scrolled } = yield* page.evaluateInMainWorld(() => ({
                height: document.documentElement.clientHeight,
                ratio: devicePixelRatio,
                scrolled: scrollY
              }))
              assert.strictEqual(scrolled, 100)
              const png = yield* page.screenshot({
                area: { clip: cssRect({ x: 0, y: 70 + height, width: 100, height: 130 }) },
                beyondViewport: false
              })
              assert.deepStrictEqual(pngSize(png), { width: 100 * ratio, height: 30 * ratio })
              const bottom = pngRegion(png, { x: 50 * ratio, y: 28 * ratio, width: 1, height: 1 })
              assert.deepStrictEqual(bottom[0], [30, 170, 90, 255])
              // On the viewport it changes nothing
              const viewport = yield* page.screenshot({ beyondViewport: false })
              assert.deepStrictEqual(pngSize(viewport), pngSize(yield* page.screenshot()))
            }))
          }),
        timeout
      )

      it.effect(
        "refuses an area wholly out of view, and a full page, when a capture isn't to go beyond it",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(fixtureUrl(origin, `<!DOCTYPE html>${viewportEdge}`), { waitUntil: "load" })
              const inputOf = (exit: Exit.Exit<Uint8Array, Page.PageError | unknown>) => {
                const reason = (reasonOf(exit) as unknown as Page.PageError | undefined)?.reason
                return reason?._tag === "InvalidInput" ? reason.input : reason?._tag
              }
              const outOfView = yield* Effect.exit(
                page.screenshot({
                  area: { clip: cssRect({ x: 0, y: 2500, width: 50, height: 50 }) },
                  beyondViewport: false
                })
              )
              assert.strictEqual(inputOf(outOfView), "area")
              const above = yield* Effect.exit(
                page.screenshot({ area: { element: page.locator("#above") }, beyondViewport: false })
              )
              assert.strictEqual(inputOf(above), "area")
              const fullPage = yield* Effect.exit(page.screenshot({ area: "fullPage", beyondViewport: false }))
              assert.strictEqual(inputOf(fullPage), "beyondViewport")
            }))
          }),
        timeout
      )

      it.effect(
        "captures a full page taller than 65535 rows, or refuses it with the browser's reason",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(
                fixtureUrl(origin, `<!DOCTYPE html><body style="margin:0"><div style="height:70000px"></div></body>`),
                { waitUntil: "load" }
              )
              const ratio = yield* page.evaluateInMainWorld(() => devicePixelRatio)
              const full = yield* Effect.exit(page.screenshot({ area: "fullPage" }))
              // A browser that captures it gives every row; one that caps a capture's height (Firefox, at 65535)
              // refuses it with its own reason: the command itself is implemented
              if (Exit.isSuccess(full)) {
                assert.strictEqual(pngSize(full.value).height, 70000 * ratio)
              } else {
                const reason = (reasonOf(full) as unknown as Page.PageError).reason
                assert.notStrictEqual(reason._tag, "Unsupported", JSON.stringify(reason))
                assert.include(JSON.stringify(reason), "exceeds the maximum allowed screenshot height of 65535 pixels")
              }
            }))
          }),
        timeout
      )

      it.effect(
        "scales a clip's image where the backend can, and refuses a scale that isn't positive",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(fixtureUrl(origin, `<!DOCTYPE html><p>hi</p>`), { waitUntil: "load" })
              const ratio = yield* page.evaluateInMainWorld(() => devicePixelRatio)
              const doubled = yield* Effect.exit(
                page.screenshot({ area: { clip: { ...cssRect({ x: 0, y: 0, width: 20, height: 10 }), scale: 2 } } })
              )
              if (yield* supports("screenshot.clipScale")) {
                assert.isTrue(Exit.isSuccess(doubled))
                if (Exit.isSuccess(doubled)) {
                  assert.deepStrictEqual(pngSize(doubled.value), { width: 40 * ratio, height: 20 * ratio })
                }
              } else {
                assert.deepInclude((reasonOf(doubled) as unknown as Page.PageError).reason, {
                  _tag: "Unsupported",
                  capability: "screenshot.clipScale"
                })
              }
              const zero = reasonOf(
                yield* Effect.exit(
                  page.screenshot({ area: { clip: { ...cssRect({ x: 0, y: 0, width: 20, height: 10 }), scale: 0 } } })
                )
              ) as unknown as Page.PageError
              assert.deepInclude(zero.reason, { _tag: "InvalidInput", input: "area" })
            }))
          }),
        timeout
      )

      it.effect(
        "removes screenshot masks when interrupted before the drawing reply arrives",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(fixtureUrl(origin, `<div id="secret">private</div>`), { waitUntil: "load" })
              const html = yield* page.readHtml()
              const target = page.locator("#secret")
              assert(target instanceof LocatorImpl)
              const adapter = target.owner.runtime.model.adapter
              const original = adapter.evaluate
              const drawn = yield* Deferred.make<void>()
              const hook = vi.spyOn(adapter, "evaluate").mockImplementation((realm, options) => {
                const argument = options.arguments[0]
                const request = argument?._tag === "Value" && argument.value.type === "string"
                  ? JSON.parse(argument.value.value) as { op?: string }
                  : undefined
                const result = original(realm, options)
                // Run the real engine, then withhold its reply from capture bookkeeping.
                return request?.op === "mask"
                  ? result.pipe(
                    Effect.tap(() => Deferred.succeed(drawn, undefined)),
                    Effect.andThen(Effect.never)
                  )
                  : result
              })
              yield* Effect.addFinalizer(() => Effect.sync(() => hook.mockRestore()))
              const pending = yield* page.screenshot({ mask: [target] }).pipe(Effect.forkChild)
              yield* Deferred.await(drawn)
              assert.strictEqual(yield* page.readHtml(), html)
              assert.strictEqual(yield* page.locator("strider-mask").count, 0)
              assert.strictEqual(yield* page.locator(Locator.xpath("//strider-mask")).count, 0)
              yield* Fiber.interrupt(pending)
              assert.strictEqual(
                yield* page.evaluateInMainWorld(() => document.querySelectorAll("strider-mask").length),
                0
              )
            }))
          }),
        timeout
      )

      it.effect("bounds screenshot mask cleanup when the document stops answering", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(origin, `<div id="secret">private</div>`))
            const target = page.locator("#secret")
            assert(target instanceof LocatorImpl)
            const adapter = target.owner.runtime.model.adapter
            const original = adapter.evaluate
            const cleaning = yield* Deferred.make<void>()
            const release = yield* Deferred.make<void>()
            const ended = yield* Deferred.make<void>()
            const hook = vi.spyOn(adapter, "evaluate").mockImplementation((realm, options) => {
              const argument = options.arguments[0]
              const request = argument?._tag === "Value" && argument.value.type === "string"
                ? JSON.parse(argument.value.value) as { op?: string }
                : undefined
              const result = original(realm, options)
              return request?.op === "unmask"
                ? Deferred.succeed(cleaning, undefined).pipe(
                  Effect.andThen(Deferred.await(release)),
                  Effect.andThen(result)
                )
                : result
            })
            yield* Effect.addFinalizer(() => Effect.sync(() => hook.mockRestore()))
            const pending = yield* page.screenshot({ mask: [target] }).pipe(
              Deadline.within("1 second"),
              Effect.onExit(() => Deferred.succeed(ended, undefined)),
              Effect.forkChild
            )
            yield* Deferred.await(cleaning)
            // Observe completion independently: timing out an uninterruptible finalizer would itself hang.
            const completed = yield* Deferred.await(ended).pipe(Effect.timeoutOption("6 seconds"))
            yield* Deferred.succeed(release, undefined)
            yield* Fiber.await(pending)
            assert.isTrue(Option.isSome(completed), "capture exit must bound its cleanup after the caller deadline")
          }))
        }), timeout)

      it.effect(
        "rejects an invalid screenshot mask color before returning an unmasked image",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(fixtureUrl(origin, `<div id="secret">private</div>`))
              const error = reasonOf(
                yield* page.screenshot({
                  mask: [page.locator("#secret")],
                  maskColor: "not-a-css-color"
                }).pipe(Effect.exit)
              )
              assert.strictEqual(error?.reason?._tag, "InvalidInput")
            }))
          }),
        timeout
      )

      it.effect(
        "masks every element a locator matches in the color given, and leaves the page as it was",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(
                fixtureUrl(
                  origin,
                  `<!DOCTYPE html><body style="margin:0;background:white"><div class="card" style="margin:10px;width:40px;height:40px;background:rgb(30,170,90)"></div><div class="card" style="margin:10px;width:40px;height:40px;background:rgb(30,170,90)"></div></body>`
                ),
                { waitUntil: "load" }
              )
              const ratio = yield* page.evaluateInMainWorld(() => devicePixelRatio)
              // The color at a CSS point of a capture, from a few device pixels there
              const at = (png: Uint8Array, x: number, y: number) => {
                const pixels = pngRegion(png, { x: x * ratio, y: y * ratio, width: 2, height: 2 })
                for (const value of pixels) {
                  assert.deepStrictEqual(value, pixels[0])
                }
                return pixels[0]
              }
              const html = yield* page.readHtml()
              const masked = yield* page.screenshot({ mask: [page.locator(".card"), page.locator("#none")] })
              assert.deepStrictEqual(at(masked, 20, 20), [255, 0, 255, 255])
              assert.deepStrictEqual(at(masked, 20, 80), [255, 0, 255, 255])
              assert.deepStrictEqual(at(masked, 80, 20), [255, 255, 255, 255])
              const colored = yield* page.screenshot({ mask: [page.locator(".card").first], maskColor: "rgb(0,0,255)" })
              assert.deepStrictEqual(at(colored, 20, 20), [0, 0, 255, 255])
              assert.deepStrictEqual(at(colored, 20, 80), [30, 170, 90, 255])
              // A mask is gone once its capture ends: from the pixels, the HTML and the page's queries
              assert.deepStrictEqual(at(yield* page.screenshot(), 20, 20), [30, 170, 90, 255])
              assert.strictEqual(yield* page.readHtml(), html)
              assert.strictEqual(
                yield* page.evaluateInMainWorld(() => document.documentElement.childElementCount),
                2
              )
            }))
          }),
        timeout
      )

      it.effect(
        "masks an element in an iframe, below the fold of a full page, and inside an element captured",
        () =>
          Effect.gen(function*() {
            const { crossSite, origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(
                fixtureUrl(
                  origin,
                  `<!DOCTYPE html><body style="margin:0;background:white"><iframe id="frame" style="display:block;border:0;width:200px;height:100px" src="${
                    fixtureUrl(
                      crossSite,
                      `<!DOCTYPE html><body style="margin:0;background:white"><div id="inner" style="margin:20px;width:40px;height:40px;background:blue"></div></body>`
                    )
                  }"></iframe><div style="height:2000px"></div><div id="card" style="padding:20px;width:60px;background:rgb(30,170,90)"><div id="price" style="width:40px;height:40px;background:red"></div></div></body>`
                ),
                { waitUntil: "load" }
              )
              const ratio = yield* page.evaluateInMainWorld(() => devicePixelRatio)
              const at = (png: Uint8Array, x: number, y: number) => {
                const pixels = pngRegion(png, { x: x * ratio, y: y * ratio, width: 2, height: 2 })
                for (const value of pixels) {
                  assert.deepStrictEqual(value, pixels[0])
                }
                return pixels[0]
              }
              const inner = page.frame(page.locator("#frame")).locator("#inner")
              yield* inner.pipe(Expect.toBeVisible)
              const framed = yield* page.screenshot({ mask: [inner] })
              // Where a cross-site frame shows as its renderer last drew it, the mask's pixels inside it aren't guaranteed
              if (yield* fullySupports("screenshot.crossSiteFrames")) {
                assert.deepStrictEqual(at(framed, 30, 30), [255, 0, 255, 255])
              }
              assert.deepStrictEqual(at(framed, 100, 30), [255, 255, 255, 255])
              const full = yield* page.screenshot({ area: "fullPage", mask: [page.locator("#price")] })
              assert.deepStrictEqual(at(full, 30, 2130), [255, 0, 255, 255])
              assert.deepStrictEqual(at(full, 90, 2130), [30, 170, 90, 255])
              const card = yield* page.screenshot({
                area: { element: page.locator("#card") },
                mask: [page.locator("#price")]
              })
              assert.deepStrictEqual(at(card, 30, 30), [255, 0, 255, 255])
              assert.deepStrictEqual(at(card, 5, 5), [30, 170, 90, 255])
            }))
          }),
        timeout
      )

      it.effect(
        "masks an element in a cross-site iframe whose document is busy when the mask is drawn and removed",
        () =>
          Effect.gen(function*() {
            const { crossSite, origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              // The iframe's document keeps its main thread busy for a second from the task after anything is added
              // to its root, as the mask's host is: the mask is in its DOM when the engine answers, but the iframe's
              // renderer can't paint a frame with it until that task ends
              const busy = `<script>new MutationObserver(() => { const channel = new MessageChannel(); ` +
                `channel.port1.onmessage = () => { const end = performance.now() + 1000; ` +
                `while (performance.now() < end); }; channel.port2.postMessage(0) })` +
                `.observe(document.documentElement, { childList: true })</script>`
              yield* page.goto(
                fixtureUrl(
                  origin,
                  `<!DOCTYPE html><body style="margin:0;background:white"><iframe id="frame" style="display:block;border:0;width:200px;height:100px" src="${
                    fixtureUrl(
                      crossSite,
                      `<!DOCTYPE html><body style="margin:0;background:white"><div id="inner" style="margin:20px;width:40px;height:40px;background:blue"></div>${busy}</body>`
                    )
                  }"></iframe></body>`
                ),
                { waitUntil: "load" }
              )
              const ratio = yield* page.evaluateInMainWorld(() => devicePixelRatio)
              const inner = page.frame(page.locator("#frame")).locator("#inner")
              yield* inner.pipe(Expect.toBeVisible)
              // Where a cross-site frame shows as its renderer last drew it, the capture returns without waiting for
              // the busy renderer, and its pixels there aren't guaranteed
              const drawn = yield* fullySupports("screenshot.crossSiteFrames")
              const framed = yield* page.screenshot({ mask: [inner] })
              if (!drawn) {
                return assert.isAbove(framed.length, 0)
              }
              assert.deepStrictEqual(pngRegion(framed, { x: 30 * ratio, y: 30 * ratio, width: 1, height: 1 })[0], [
                255,
                0,
                255,
                255
              ])
              // Removing the mask keeps the iframe busy again, and a capture after the masked one, which draws nothing,
              // shows it gone
              const after = yield* page.screenshot({ caret: "initial" })
              assert.deepStrictEqual(pngRegion(after, { x: 30 * ratio, y: 30 * ratio, width: 1, height: 1 })[0], [
                0,
                0,
                255,
                255
              ])
            }))
          }),
        timeout
      )

      it.effect("checks the viewport after the page replaces IntersectionObserver", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            // The button is inside the viewport but scrolled out of its scroller, so the click's viewport check
            // observes it with the scroller's clipping expanded before scrolling it into view
            yield* page.goto(
              fixtureUrl(
                origin,
                `<style>body{margin:0}#s{position:absolute;left:20px;top:100px;width:240px;height:60px;overflow:auto}` +
                  `#go{display:block;width:100px;height:24px;margin-top:120px}#tail{height:160px}</style>` +
                  `<p id="seen">seen</p><div id="s"><button id="go">Go</button><div id="tail"></div></div>` +
                  `<output id="out"></output><script>document.querySelector("#go").addEventListener("click", () => ` +
                  `{ document.querySelector("#out").textContent = "clicked" })</script>`
              ),
              { waitUntil: "load" }
            )
            // The engine is in the page before the page replaces the constructor
            yield* page.locator("#seen").count
            yield* page.evaluateInMainWorld(() => {
              Object.defineProperty(globalThis, "IntersectionObserver", {
                // oxlint-disable-next-line typescript/no-extraneous-class -- replaces IntersectionObserver with a throwing constructor
                value: class {
                  constructor() {
                    throw new Error("page observer replacement")
                  }
                },
                configurable: true
              })
            })
            yield* page.locator("#seen").pipe(Expect.toBeInViewport(), Deadline.within("5 seconds"))
            yield* page.locator("#go").click().pipe(Deadline.within("5 seconds"))
            assert.strictEqual(yield* page.locator("#out").readText, "clicked")
          }))
        }), timeout)

      it.effect("removes only its own masks when masked captures overlap", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(
              fixtureUrl(
                origin,
                `<!DOCTYPE html><body style="margin:0;background:white"><div id="a" style="width:40px;height:40px;background:red"></div><div id="b" style="width:40px;height:40px;background:blue"></div></body>`
              ),
              { waitUntil: "load" }
            )
            const ratio = yield* page.evaluateInMainWorld(() => devicePixelRatio)
            const at = (png: Uint8Array, x: number, y: number) =>
              pngRegion(png, { x: x * ratio, y: y * ratio, width: 1, height: 1 })[0]
            const [first, second] = yield* Effect.all([
              page.screenshot({ mask: [page.locator("#a")] }),
              page.screenshot({ mask: [page.locator("#b")], maskColor: "rgb(0,0,0)" })
            ], { concurrency: "unbounded" })
            assert.deepStrictEqual(at(first, 20, 20), [255, 0, 255, 255])
            assert.deepStrictEqual(at(second, 20, 60), [0, 0, 0, 255])
            const after = yield* page.screenshot()
            assert.deepStrictEqual(at(after, 20, 20), [255, 0, 0, 255])
            assert.deepStrictEqual(at(after, 20, 60), [0, 0, 255, 255])
          }))
        }), timeout)

      it.effect("hides an inline important caret color during capture and restores it", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(origin, `<input id="field" style="caret-color:rgb(255,0,0) !important">`), {
              waitUntil: "load"
            })
            const field = page.locator("#field")
            yield* field.focus()
            assert(field instanceof LocatorImpl)
            const adapter = field.owner.runtime.model.adapter
            const original = adapter.screenshot
            const color = page.evaluateInMainWorld(() => getComputedStyle(document.querySelector("input")!).caretColor)
            let during = ""
            const hook = vi.spyOn(adapter, "screenshot").mockImplementation((...args) =>
              color.pipe(
                Effect.orDie,
                Effect.tap((value) =>
                  Effect.sync(() => {
                    during = value
                  })
                ),
                Effect.andThen(original(...args))
              )
            )
            yield* Effect.addFinalizer(() => Effect.sync(() => hook.mockRestore()))
            yield* page.screenshot()
            assert.strictEqual(yield* color, "rgb(255, 0, 0)")
            assert.strictEqual(during, "rgba(0, 0, 0, 0)")
          }))
        }), timeout)

      it.effect("keeps an important caret hidden until overlapping captures both end", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(origin, `<input id="field" style="caret-color:red !important">`), {
              waitUntil: "load"
            })
            const field = page.locator("#field")
            yield* field.focus()
            assert(field instanceof LocatorImpl)
            const adapter = field.owner.runtime.model.adapter
            const firstReady = yield* Deferred.make<void>()
            const secondReady = yield* Deferred.make<void>()
            let calls = 0
            const hook = vi.spyOn(adapter, "screenshot").mockImplementation(() =>
              Effect.suspend(() => {
                const ready = ++calls === 1 ? firstReady : secondReady
                return Deferred.succeed(ready, undefined).pipe(Effect.andThen(Effect.never))
              })
            )
            yield* Effect.addFinalizer(() => Effect.sync(() => hook.mockRestore()))
            const first = yield* page.screenshot().pipe(Effect.forkChild)
            yield* Deferred.await(firstReady)
            const second = yield* page.screenshot().pipe(Effect.forkChild)
            yield* Deferred.await(secondReady)
            yield* Fiber.interrupt(first)
            const during = yield* page.evaluateInMainWorld(() =>
              getComputedStyle(document.querySelector("input")!).caretColor
            )
            yield* Fiber.interrupt(second)
            assert.strictEqual(
              yield* page.evaluateInMainWorld(() => getComputedStyle(document.querySelector("input")!).caretColor),
              "rgb(255, 0, 0)"
            )
            assert.strictEqual(during, "rgba(0, 0, 0, 0)")
          }))
        }), timeout)

      it.effect("hides an important caret when focus changes during a capture", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(
              fixtureUrl(
                origin,
                `<input id="first" style="caret-color:red !important"><input id="second" style="caret-color:blue !important">`
              ),
              { waitUntil: "load" }
            )
            const first = page.locator("#first")
            yield* first.focus()
            assert(first instanceof LocatorImpl)
            const adapter = first.owner.runtime.model.adapter
            const ready = yield* Deferred.make<void>()
            const hook = vi.spyOn(adapter, "screenshot").mockImplementation(() =>
              Deferred.succeed(ready, undefined).pipe(Effect.andThen(Effect.never))
            )
            yield* Effect.addFinalizer(() => Effect.sync(() => hook.mockRestore()))
            const pending = yield* page.screenshot().pipe(Effect.forkChild)
            yield* Deferred.await(ready)
            yield* page.locator("#second").focus()
            const during = yield* page.evaluateInMainWorld(() => getComputedStyle(document.activeElement!).caretColor)
            yield* Fiber.interrupt(pending)
            assert.deepStrictEqual(
              yield* page.evaluateInMainWorld(() =>
                Array.from(document.querySelectorAll("input"), (input) => getComputedStyle(input).caretColor)
              ),
              ["rgb(255, 0, 0)", "rgb(0, 0, 255)"]
            )
            assert.strictEqual(during, "rgba(0, 0, 0, 0)")
          }))
        }), timeout)

      it.effect("hides an important caret when focus moves within one shadow root", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(
              fixtureUrl(
                origin,
                `<input id="first" style="caret-color:red !important"><input id="second" style="caret-color:blue !important">`
              ),
              { waitUntil: "load" }
            )
            yield* page.evaluateInMainWorld(() => {
              const root = document.body.attachShadow({ mode: "open" })
              for (const input of document.querySelectorAll("input")) root.append(input)
            })
            const first = page.locator("#first")
            yield* first.focus()
            assert(first instanceof LocatorImpl)
            const adapter = first.owner.runtime.model.adapter
            const ready = yield* Deferred.make<void>()
            const hook = vi.spyOn(adapter, "screenshot").mockImplementation(() =>
              Deferred.succeed(ready, undefined).pipe(Effect.andThen(Effect.never))
            )
            yield* Effect.addFinalizer(() => Effect.sync(() => hook.mockRestore()))
            const pending = yield* page.screenshot().pipe(Effect.forkChild)
            yield* Deferred.await(ready)
            yield* page.locator("#second").focus()
            const during = yield* page.evaluateInMainWorld(() =>
              getComputedStyle(document.body.shadowRoot!.activeElement!).caretColor
            )
            yield* Fiber.interrupt(pending)
            assert.deepStrictEqual(
              yield* page.evaluateInMainWorld(() =>
                Array.from(
                  document.body.shadowRoot!.querySelectorAll("input"),
                  (input) => getComputedStyle(input).caretColor
                )
              ),
              ["rgb(255, 0, 0)", "rgb(0, 0, 255)"]
            )
            assert.strictEqual(during, "rgba(0, 0, 0, 0)")
          }))
        }), timeout)

      it.effect(
        "hides an important caret on refocus after the page changes its inline color",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(
                fixtureUrl(
                  origin,
                  `<input id="first" style="caret-color:red !important"><input id="second" style="caret-color:blue !important">`
                ),
                { waitUntil: "load" }
              )
              const first = page.locator("#first")
              yield* first.focus()
              assert(first instanceof LocatorImpl)
              const adapter = first.owner.runtime.model.adapter
              const ready = yield* Deferred.make<void>()
              const hook = vi.spyOn(adapter, "screenshot").mockImplementation(() =>
                Deferred.succeed(ready, undefined).pipe(Effect.andThen(Effect.never))
              )
              yield* Effect.addFinalizer(() => Effect.sync(() => hook.mockRestore()))
              const pending = yield* page.screenshot().pipe(Effect.forkChild)
              yield* Deferred.await(ready)
              yield* page.locator("#second").focus()
              yield* page.evaluateInMainWorld(() => {
                document.querySelector<HTMLInputElement>("#first")!.style.setProperty(
                  "caret-color",
                  "green",
                  "important"
                )
              })
              yield* first.focus()
              const during = yield* page.evaluateInMainWorld(() => getComputedStyle(document.activeElement!).caretColor)
              yield* Fiber.interrupt(pending)
              assert.deepStrictEqual(
                yield* page.evaluateInMainWorld(() =>
                  Array.from(document.querySelectorAll("input"), (input) => getComputedStyle(input).caretColor)
                ),
                ["rgb(255, 0, 0)", "rgb(0, 0, 255)"]
              )
              assert.strictEqual(during, "rgba(0, 0, 0, 0)")
            }))
          }),
        timeout
      )

      it.effect(
        "hides the caret by inheritance in a shadow root attached during the capture",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(fixtureUrl(origin, `<body><div id="host"></div></body>`), { waitUntil: "load" })
              const host = page.locator("#host")
              assert(host instanceof LocatorImpl)
              const adapter = host.owner.runtime.model.adapter
              const original = adapter.screenshot
              let during = ""
              // A component attaches its shadow tree after the capture's stylesheet went in: the stylesheet doesn't
              // reach the new root, but its elements inherit the host's transparent caret
              const hook = vi.spyOn(adapter, "screenshot").mockImplementation((...args) =>
                page.evaluateInMainWorld(() => {
                  const root = document.querySelector("#host")!.attachShadow({ mode: "open" })
                  root.innerHTML = "<input>"
                  return getComputedStyle(root.querySelector("input")!).caretColor
                }).pipe(
                  Effect.orDie,
                  Effect.tap((value) =>
                    Effect.sync(() => {
                      during = value
                    })
                  ),
                  Effect.andThen(original(...args))
                )
              )
              yield* Effect.addFinalizer(() => Effect.sync(() => hook.mockRestore()))
              yield* page.screenshot()
              assert.strictEqual(during, "rgba(0, 0, 0, 0)")
            }))
          }),
        timeout
      )

      it.effect("hides a focused field's caret in every capture by default", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(
              fixtureUrl(
                origin,
                `<!DOCTYPE html><body style="margin:0;background:white"><div id="field" contenteditable style="margin:10px;width:80px;height:40px;font-size:32px;line-height:40px;outline:none;caret-color:rgb(255,0,0)"></div></body>`
              ),
              { waitUntil: "load" }
            )
            yield* page.locator("#field").focus()
            const ratio = yield* page.evaluateInMainWorld(() => devicePixelRatio)
            // Each capture of the field's box, a blink apart, so a caret that shows in any of them is seen
            for (let i = 0; i < 6; i++) {
              const png = yield* page.screenshot()
              const red = pngRegion(png, { x: 10 * ratio, y: 10 * ratio, width: 80 * ratio, height: 40 * ratio })
                .filter(([r, g, b]) => r! > 200 && g! < 80 && b! < 80)
              assert.strictEqual(red.length, 0, `capture ${i} shows the caret`)
              yield* page.evaluateInMainWorld(() => new Promise<void>((resolve) => setTimeout(resolve, 150)))
            }
          }))
        }), timeout)

      it.effect("applies a capture's style in every frame for that capture alone", () =>
        Effect.gen(function*() {
          const { crossSite, origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(
              fixtureUrl(
                origin,
                `<!DOCTYPE html><body style="margin:0;background:white"><iframe id="frame" style="display:block;margin-top:60px;border:0;width:200px;height:100px" src="${
                  fixtureUrl(crossSite, `<!DOCTYPE html><body style="margin:0;background:white"><p>inner</p></body>`)
                }"></iframe></body>`
              ),
              { waitUntil: "load" }
            )
            yield* page.frame(page.locator("#frame")).locator("p").pipe(Expect.toBeVisible)
            const frame = yield* page.frame(page.locator("#frame")).resolve
            const ratio = yield* page.evaluateInMainWorld(() => devicePixelRatio)
            const at = (png: Uint8Array, x: number, y: number) =>
              pngRegion(png, { x: x * ratio, y: y * ratio, width: 1, height: 1 })[0]
            // The frame's document has the style while the capture is taken, on every backend
            const located = page.locator("body")
            assert(located instanceof LocatorImpl)
            const adapter = located.owner.runtime.model.adapter
            const capture = adapter.screenshot.bind(adapter)
            const held = yield* Deferred.make<void>()
            const release = yield* Deferred.make<void>()
            const hook = vi.spyOn(adapter, "screenshot").mockImplementation((...args) =>
              Deferred.succeed(held, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.andThen(capture(...args))
              )
            )
            yield* Effect.addFinalizer(() => Effect.sync(() => hook.mockRestore()))
            const pending = yield* page.screenshot({ style: "body { background: rgb(0,255,0) !important }" }).pipe(
              Effect.forkChild
            )
            yield* Deferred.await(held)
            const during = yield* frame.evaluateInMainWorld(() => getComputedStyle(document.body).backgroundColor)
            yield* Deferred.succeed(release, undefined)
            const styled = yield* Fiber.join(pending)
            hook.mockRestore()
            assert.strictEqual(during, "rgb(0, 255, 0)")
            assert.deepStrictEqual(at(styled, 150, 20), [0, 255, 0, 255])
            // Chromium draws a cross-site frame in a process of its own and captures what that process last drew,
            // which may not have the style yet
            const crossSiteDrawn = yield* fullySupports("screenshot.crossSiteFrames")
            if (crossSiteDrawn) assert.deepStrictEqual(at(styled, 150, 140), [0, 255, 0, 255])
            const after = yield* page.screenshot()
            assert.deepStrictEqual(at(after, 150, 20), [255, 255, 255, 255])
            if (crossSiteDrawn) assert.deepStrictEqual(at(after, 150, 140), [255, 255, 255, 255])
            assert.strictEqual(
              yield* frame.evaluateInMainWorld(() => getComputedStyle(document.body).backgroundColor),
              "rgb(255, 255, 255)"
            )
          }))
        }), timeout)

      for (const ancestorStyle of ["display:none", "margin-top:3000px"] as const) {
        it.effect(`captures a cross-site frame nested under ${ancestorStyle}`, () =>
          Effect.gen(function*() {
            const { crossSite, origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const inner = fixtureUrl(origin, "<p>nested</p>")
              const outer = fixtureUrl(crossSite, `<iframe src="${inner}"></iframe>`)
              yield* page.goto(fixtureUrl(origin, `<iframe style="${ancestorStyle}" src="${outer}"></iframe>`), {
                waitUntil: "load"
              })
              yield* page.evaluateInMainWorld(() =>
                new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
              )
              const png = yield* page.screenshot().pipe(Deadline.within("5 seconds"))
              assert.isAbove(png.length, 0)
            }))
          }), timeout)
      }

      it.effect("captures a cross-site frame whose page replaces requestAnimationFrame", () =>
        Effect.gen(function*() {
          const { crossSite, origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            const inner = fixtureUrl(crossSite, "<p>inner</p><script>window.requestAnimationFrame = () => 0</script>")
            yield* page.goto(fixtureUrl(origin, `<iframe src="${inner}"></iframe>`), { waitUntil: "load" })
            const png = yield* page.screenshot().pipe(Deadline.within("5 seconds"))
            assert.isAbove(png.length, 0)
          }))
        }), timeout)

      it.effect("captures a settled visibility-hidden cross-site frame", () =>
        Effect.gen(function*() {
          const { crossSite, origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(
              fixtureUrl(
                origin,
                `<iframe style="visibility:hidden" src="${fixtureUrl(crossSite, "<p>inner</p>")}"></iframe>`
              ),
              { waitUntil: "load" }
            )
            // Let the parent draw the hidden frame before asking for a capture.
            yield* page.evaluateInMainWorld(() =>
              new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
            )
            const png = yield* page.screenshot().pipe(Deadline.within("5 seconds"))
            assert.isAbove(png.length, 0)
          }))
        }), timeout)

      it.effect(
        "leaves no stylesheet in a document or shadow root once a styled capture ends",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(
                fixtureUrl(
                  origin,
                  `<!DOCTYPE html><body><div id="host"></div><iframe srcdoc="<p>child</p>"></iframe><script>document.getElementById("host").attachShadow({ mode: "open" }).innerHTML = "<input>"</script></body>`
                ),
                { waitUntil: "load" }
              )
              const sheets = page.evaluateInMainWorld(() => {
                const host = document.getElementById("host")!
                const child = document.querySelector("iframe")!.contentDocument!
                return [
                  document.adoptedStyleSheets.length + document.styleSheets.length,
                  host.shadowRoot!.adoptedStyleSheets.length + host.shadowRoot!.styleSheets.length,
                  child.adoptedStyleSheets.length + child.styleSheets.length
                ]
              })
              const before = yield* sheets
              const html = yield* page.readHtml()
              yield* page.screenshot({ style: "p { color: red }" })
              assert.deepStrictEqual(yield* sheets, before)
              assert.strictEqual(yield* page.readHtml(), html)
            }))
          }),
        timeout
      )

      it.effect("prints a PDF where the backend can, and reads the document's HTML", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(origin, `<!DOCTYPE html><title>Doc</title><h1>Printed</h1>`), {
              waitUntil: "load"
            })
            const html = yield* page.readHtml()
            assert.match(
              html,
              /^<!DOCTYPE html><html><head><title>Doc<\/title><\/head><body><h1>Printed<\/h1><\/body><\/html>$/
            )
            const printed = yield* Effect.exit(page.pdf({
              paper: "a4",
              landscape: true,
              margins: { top: { value: 1, unit: "cm" } },
              background: true
            }))
            const headed = yield* Effect.exit(page.pdf({ header: "<span class=title></span>" }))
            if (name === "WebKit") {
              assert.deepInclude((reasonOf(printed) as unknown as Page.PageError).reason, {
                _tag: "Unsupported",
                capability: "pdf"
              })
            } else {
              assert.isTrue(Exit.isSuccess(printed))
              if (Exit.isSuccess(printed)) {
                assert.strictEqual(new TextDecoder().decode(printed.value.subarray(0, 5)), "%PDF-")
              }
              // A browser that prints says so in its table (QUIRKS.md, Q247)
              const capabilities = yield* (yield* Browser.Browser).capabilities
              assert.strictEqual(
                capabilities.entries.find((each) => each.name === "pdf")?.status,
                "supported"
              )
              if (name === "Firefox") {
                assert.deepInclude((reasonOf(headed) as unknown as Page.PageError).reason, {
                  _tag: "Unsupported",
                  capability: "pdf.headerFooter"
                })
              } else {
                assert.isTrue(Exit.isSuccess(headed))
              }
            }
            const scale = reasonOf(yield* Effect.exit(page.pdf({ scale: 5 })))
            assert.strictEqual((scale as unknown as Page.PageError).reason._tag, "InvalidInput")
          }))
        }), timeout)

      it.effect(
        "reads the document's HTML with its open shadow roots as declarative shadow DOM",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(
                fixtureUrl(
                  origin,
                  `<!DOCTYPE html><body><div id="host"><p>light</p></div><div id="closed"></div></body>`
                ),
                { waitUntil: "load" }
              )
              yield* page.evaluateInMainWorld(() => {
                const root = document.getElementById("host")!.attachShadow({ mode: "open" })
                root.innerHTML = `<span>outer</span><slot></slot><div id="inner"></div>`
                root.getElementById("inner")!.attachShadow({ mode: "open" }).innerHTML = `<b>nested</b>`
                document.getElementById("closed")!.attachShadow({ mode: "closed" }).innerHTML = `<i>hidden</i>`
              })
              assert.strictEqual(
                yield* page.readHtml(),
                `<!DOCTYPE html><html><head></head><body><div id="host"><p>light</p></div><div id="closed"></div></body></html>`
              )
              // A closed shadow root is out of the page's scripts' reach, so its host is serialized empty
              assert.strictEqual(
                yield* page.readHtml({ includeShadow: true }),
                `<!DOCTYPE html><html><head></head><body><div id="host"><template shadowrootmode="open">` +
                  `<span>outer</span><slot></slot><div id="inner"><template shadowrootmode="open"><b>nested</b></template>` +
                  `</div></template><p>light</p></div><div id="closed"></div></body></html>`
              )
              assert.strictEqual(
                yield* page.evaluateInMainWorld(() => document.getElementById("host")!.shadowRoot!.innerHTML),
                `<span>outer</span><slot></slot><div id="inner"></div>`
              )
            }))
          }),
        timeout
      )

      it.effect("readHtml keeps the comments outside the document element, in order", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          const page = yield* SharedContext.newPage
          const html = `<!--a--><!DOCTYPE html><!--b--><html><head></head><body><div>hello</div></body></html><!--c-->`
          yield* page.goto(fixtureUrl(origin, html), { waitUntil: "load" })
          assert.strictEqual(yield* page.readHtml(), html)
          assert.strictEqual(yield* page.readHtml({ includeShadow: true }), html)
        }), timeout)

      for (const patch of ["Node", "NodeList iterator"] as const) {
        it.effect(`readHtml ignores page patches to ${patch}`, () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(origin, `<div>hello</div>`), { waitUntil: "load" })
            const expected = yield* page.readHtml()
            const expectedShadow = yield* page.readHtml({ includeShadow: true })
            yield* page.evaluateInMainWorld((patch) => {
              const target = patch === "Node" ? globalThis : NodeList.prototype
              const key = patch === "Node" ? "Node" : Symbol.iterator
              const descriptor = Object.getOwnPropertyDescriptor(target, key)!
              Object.defineProperty(globalThis, "restoreHtmlTraversal", {
                configurable: true,
                value: () => {
                  Object.defineProperty(target, key, descriptor)
                  Reflect.deleteProperty(globalThis, "restoreHtmlTraversal")
                }
              })
              Object.defineProperty(target, key, {
                ...descriptor,
                value: patch === "Node" ? { ELEMENT_NODE: -1 } : function*() {}
              })
            }, patch)
            const [result, resultShadow] = yield* Effect.all([
              page.readHtml(),
              page.readHtml({ includeShadow: true })
            ]).pipe(
              Effect.ensuring(
                page.evaluateInMainWorld(() => {
                  ;(globalThis as unknown as { restoreHtmlTraversal: () => void }).restoreHtmlTraversal()
                }).pipe(Effect.orDie)
              )
            )
            assert.strictEqual(result, expected)
            assert.strictEqual(resultShadow, expectedShadow)
          }), timeout)
      }

      it.effect(
        "readHtml includes open roots in template contents and cloned shadow trees",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* SharedContext.newPage
            yield* page.goto(
              fixtureUrl(origin, `<template id="saved"><div id="inside"></div></template><div id="host"></div>`),
              {
                waitUntil: "load"
              }
            )
            yield* page.evaluateInMainWorld(() => {
              const template = document.querySelector<HTMLTemplateElement>("#saved")!
              template.content.querySelector("div")!.attachShadow({ mode: "open" }).innerHTML = "<b>saved shadow</b>"
              const root = document.querySelector("#host")!.attachShadow({ mode: "open", clonable: true })
              root.innerHTML = "<span>first</span><div></div><span>last</span>"
              root.querySelector("div")!.attachShadow({ mode: "open" }).innerHTML = "<i>nested shadow</i>"
            })
            const native = yield* page.evaluateInMainWorld(() => {
              const template = document.querySelector<HTMLTemplateElement>("#saved")!
              return document.documentElement.getHTML({
                shadowRoots: [template.content.querySelector("div")!.shadowRoot!]
              })
            })
            assert.include(
              native,
              `<div id="inside"><template shadowrootmode="open"><b>saved shadow</b></template></div>`
            )
            const html = yield* page.readHtml({ includeShadow: true })
            assert.include(html, `<div><template shadowrootmode="open"><i>nested shadow</i></template></div>`)
            assert.include(
              html,
              `<div id="inside"><template shadowrootmode="open"><b>saved shadow</b></template></div>`
            )
          }),
        timeout
      )

      it.effect("readHtml ignores page patches to DOM serialization methods", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          const page = yield* SharedContext.newPage
          yield* page.goto(fixtureUrl(origin, `<div id="host"></div>`), { waitUntil: "load" })
          yield* page.evaluateInMainWorld(() => {
            document.querySelector("#host")!.attachShadow({ mode: "open" }).innerHTML = "<b>shadow</b>"
          })
          const expected = yield* page.readHtml({ includeShadow: true })
          const failures: Array<string> = []
          for (const name of ["attachShadow", "getHTML", "appendChild", "importNode"] as const) {
            yield* page.evaluateInMainWorld((name) => {
              const prototype = name === "importNode" ?
                Document.prototype :
                name === "appendChild"
                ? Node.prototype
                : Element.prototype
              const descriptor = Object.getOwnPropertyDescriptor(prototype, name)!
              Object.defineProperty(globalThis, "restoreSerializationMethod", {
                configurable: true,
                value: () => {
                  Object.defineProperty(prototype, name, descriptor)
                  Reflect.deleteProperty(globalThis, "restoreSerializationMethod")
                }
              })
              Object.defineProperty(prototype, name, {
                ...descriptor,
                value: () => {
                  throw new Error(`page patched ${name}`)
                }
              })
            }, name)
            const result = yield* page.readHtml({ includeShadow: true }).pipe(
              Effect.exit,
              Effect.ensuring(
                page.evaluateInMainWorld(() => {
                  ;(globalThis as unknown as { restoreSerializationMethod: () => void }).restoreSerializationMethod()
                }).pipe(Effect.orDie)
              )
            )
            if (Exit.isFailure(result)) {
              failures.push(name)
            } else assert.strictEqual(result.value, expected, name)
          }
          assert.deepStrictEqual(failures, [])
        }), timeout)

      it.effect("prints a tagged or outlined PDF where the backend can, and streams one", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(origin, `<!DOCTYPE html><title>Doc</title><h1>One</h1><p>a</p><h2>Two</h2>`), {
              waitUntil: "load"
            })
            const text = (bytes: Uint8Array) => new TextDecoder("latin1").decode(bytes)
            const tagged = yield* Effect.exit(page.pdf({ tagged: true }))
            const outlined = yield* Effect.exit(page.pdf({ outline: true, tagged: true }))
            for (const [capability, exit] of [["pdf.tagged", tagged], ["pdf.outline", outlined]] as const) {
              if (yield* supports(capability)) {
                assert.isTrue(Exit.isSuccess(exit), capability)
              } else {
                assert.deepInclude((reasonOf(exit) as unknown as Page.PageError).reason, {
                  _tag: "Unsupported",
                  capability: name === "WebKit" ? "pdf" : capability
                })
              }
            }
            // A PDF's bytes are mostly compressed streams, so a failure names the marker rather than print them
            if (Exit.isSuccess(tagged)) {
              assert.isTrue(text(tagged.value).includes("/StructTreeRoot"), "a tagged PDF has a structure tree")
              assert.isFalse(text(tagged.value).includes("/Outlines"), "a tagged PDF has no outline of its own")
              assert.isFalse(text(yield* page.pdf()).includes("/StructTreeRoot"), "a PDF is untagged by default")
            }
            if (Exit.isSuccess(outlined)) {
              assert.isTrue(text(outlined.value).includes("/Outlines"), "an outlined PDF has an outline")
            }
            // An outline is built from the tagged structure, so one without it is refused on every backend
            const untagged = reasonOf(yield* Effect.exit(page.pdf({ outline: true })))
            assert.deepInclude((untagged as unknown as Page.PageError).reason, {
              _tag: "InvalidInput",
              input: "outline"
            })
            const streamed = yield* Effect.exit(Stream.runCollect(page.pdfStream()))
            if (name === "WebKit") {
              assert.deepInclude((reasonOf(streamed) as unknown as Page.PageError).reason, {
                _tag: "Unsupported",
                capability: "pdf"
              })
            } else {
              assert.isTrue(Exit.isSuccess(streamed))
              if (Exit.isSuccess(streamed)) {
                const whole = text(Uint8Array.from(streamed.value.flatMap((chunk) => [...chunk])))
                assert.isTrue(whole.startsWith("%PDF-") && whole.trimEnd().endsWith("%%EOF"))
              }
            }
          }))
        }), timeout)

      it.effect("prints one page twice at once, whole and streamed", () =>
        Effect.gen(function*() {
          if (!(yield* supports("pdf"))) {
            return
          }
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.setContent("<p>hello</p>")
            const [printed, streamed] = yield* Effect.all([page.pdf(), Stream.runCollect(page.pdfStream())], {
              concurrency: 2
            })
            const chunks = Uint8Array.from(streamed.flatMap((chunk) => [...chunk]))
            for (const bytes of [printed, chunks]) {
              const text = new TextDecoder("latin1").decode(bytes)
              assert.isTrue(text.startsWith("%PDF-") && text.trimEnd().endsWith("%%EOF"))
            }
          }))
        }), timeout)

      it.effect(
        "prints once the page's fonts have loaded, or at once without waitForFonts",
        () =>
          Effect.gen(function*() {
            const { hold, origin, requested } = yield* site
            if (!(yield* supports("pdf"))) {
              return
            }
            yield* Effect.scoped(Effect.gen(function*() {
              const font = `/held-font?${name}-${Date.now()}`
              const release = yield* hold(font)
              const page = yield* SharedContext.newPage
              yield* page.goto(
                fixtureUrl(
                  origin,
                  `<style>@font-face { font-family: Held; src: url("${font}") }</style>` +
                    `<p style="font-family: Held">Held</p><script>document.fonts.load("16px Held")</script>`
                ),
                { waitUntil: "domContentLoaded" }
              )
              yield* requested(font)
              // The font is held until released, so a print that finishes didn't wait for it
              const atOnce = yield* Effect.exit(
                name === "Firefox"
                  ? page.pdf({ waitForFonts: false }).pipe(Deadline.within("1 second"))
                  : page.pdf({ waitForFonts: false })
              )
              if (name === "Firefox") {
                // Firefox's own print waits for a font that is still loading
                assert.strictEqual(reasonOf(atOnce)?._tag, "Timeout")
              } else {
                assert.isTrue(Exit.isSuccess(atOnce))
                if (Exit.isSuccess(atOnce)) {
                  assert.strictEqual(new TextDecoder().decode(atOnce.value.subarray(0, 5)), "%PDF-")
                }
              }
              const waiting = yield* Effect.exit(page.pdf().pipe(Deadline.within("1 second")))
              assert.strictEqual(reasonOf(waiting)?._tag, "Timeout")
              yield* release
              const printed = yield* page.pdf()
              assert.strictEqual(new TextDecoder().decode(printed.subarray(0, 5)), "%PDF-")
            }))
          }),
        timeout
      )

      // ── Storage ──

      it.effect(
        "shares HTTP response cookies before immediate navigation and isolates contexts",
        () =>
          Effect.gen(function*() {
            const { origin, served } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* Browser.newPage()
              yield* page.goto(`${origin}/empty`)
              const context = page.context
              const requests: Array<string | undefined> = []
              const base = HttpClient.make((request) => {
                requests.push(request.headers.cookie)
                return Effect.succeed(HttpClientResponse.fromWeb(
                  request,
                  new Response(null, {
                    headers: request.url.endsWith("/api/login")
                      ? { "set-cookie": "api=shared; Path=/; HttpOnly" }
                      : request.url.endsWith("/api/logout")
                      ? { "set-cookie": "api=; Path=/; Max-Age=0" }
                      : {}
                  })
                ))
              })
              const client = base.pipe(UserContext.withCookies(context))
              yield* client.get(`${origin}/api/login`)
              yield* page.goto(`${origin}/echo?shared-cookie`)
              assert.include(
                served.findLast((r) => r.path === "/echo?shared-cookie")!.headers.cookie,
                "api=shared"
              )
              // Partial cookie stores expose only cookies sent to open pages. Navigation makes this one visible.
              if (!(yield* fullySupports("cookies"))) {
                assert.isTrue((yield* context.cookies.list).some((c) => c.name === "api"))
              }
              yield* client.get(`${origin}/api/account`)
              assert.include(requests[1], "api=shared")
              const other = yield* Browser.newContext()
              yield* base.pipe(UserContext.withCookies(other)).get(`${origin}/api/account`)
              yield* base.get(`${origin}/api/account`)
              assert.isUndefined(requests[2])
              assert.isUndefined(requests[3])
              assert.isFalse((yield* other.cookies.list).some((c) => c.name === "api"))
              yield* client.get(`${origin}/api/logout`)
              yield* page.goto(`${origin}/echo?expired-cookie`)
              assert.notInclude(
                served.findLast((r) => r.path === "/echo?expired-cookie")!.headers.cookie ?? "",
                "api="
              )
            }))
          }),
        timeout
      )

      it.effect(
        "returns an HTTP response whose cookies the browser refuses, and stores the others",
        () =>
          Effect.gen(function*() {
            const { origin, served } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const owner = yield* Scope.fork(yield* Effect.scope)
              const page = yield* Browser.newPage().pipe(Scope.provide(owner))
              yield* page.goto(`${origin}/empty`)
              const headers = new Headers()
              // Longer than the 4096 bytes a browser keeps, and a __Secure- name without the Secure attribute
              headers.append("set-cookie", `oversized=${"x".repeat(5000)}; Path=/`)
              headers.append("set-cookie", "__Secure-plain=1; Path=/")
              headers.append("set-cookie", "kept=yes; Path=/")
              const client = HttpClient.make((request) =>
                Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 201, headers })))
              ).pipe(UserContext.withCookies(page.context))
              assert.strictEqual((yield* client.post(`${origin}/api/orders`)).status, 201)
              yield* page.goto(`${origin}/echo?refused-cookies`)
              assert.include(
                served.findLast((r) => r.path === "/echo?refused-cookies")!.headers.cookie,
                "kept=yes"
              )
              // A browser ignores a __Secure- cookie without Secure, so the context neither stores nor sends it
              const refusedSent = served.findLast((r) => r.path === "/echo?refused-cookies")!.headers.cookie ?? ""
              assert.notInclude(refusedSent, "__Secure-plain")
              const refusedListed = (yield* page.context.cookies.list).some((cookie) =>
                cookie.name === "__Secure-plain"
              )
              assert.isFalse(refusedListed)

              const closing = HttpClient.make((request) =>
                Scope.close(owner, Exit.void).pipe(Effect.as(HttpClientResponse.fromWeb(
                  request,
                  new Response(null, { status: 201, headers: { "set-cookie": "last=yes; Path=/" } })
                )))
              ).pipe(UserContext.withCookies(page.context))
              const failure = yield* closing.post(`${origin}/api/orders`).pipe(Effect.flip)
              assert.isTrue(Target.isTargetGone(failure), String(failure))
            }))
          }),
        timeout
      )

      it.effect(
        "reads, sets and removes a context's cookies, and lists what a request would send",
        () =>
          Effect.gen(function*() {
            const { crossSite, origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* Browser.newPage()
              yield* page.goto(fixtureUrl(origin, `<script>document.cookie = "plain=1; path=/"</script><p>hi</p>`), {
                waitUntil: "load"
              })
              const jar = page.context.cookies
              for (
                const { expectedHint, omitted, url } of [
                  { url: "about:blank", expectedHint: `"about:blank" isn't one` },
                  { url: "data:,Hello%2C%20World!", expectedHint: `"data:REDACTED" isn't one`, omitted: "Hello" }
                ]
              ) {
                const rejected = yield* Effect.result(jar.set({ name: "bad", value: "1", scope: { url } }))
                assert.isTrue(Result.isFailure(rejected), `expected ${url} to fail`)
                if (Result.isFailure(rejected)) {
                  assert.isTrue(CookieJar.isCookieJarError(rejected.failure), String(rejected.failure))
                  if (CookieJar.isCookieJarError(rejected.failure)) {
                    assert.strictEqual(rejected.failure.reason._tag, "InvalidInput")
                    if (rejected.failure.reason._tag === "InvalidInput") {
                      assert.strictEqual(rejected.failure.reason.input, "scope")
                      assert.strictEqual(rejected.failure.reason.hint, expectedHint)
                      if (omitted !== undefined) {
                        assert.notInclude(rejected.failure.message, omitted)
                      }
                    }
                  }
                }
              }
              if (!(yield* fullySupports("cookies"))) {
                // Where a context's list is the cookies its pages are sent (QUIRKS.md, Q225), one shows once a page is
                const listed = Effect.map(jar.list, (cookies) => cookies.map((cookie) => cookie.name).sort())
                yield* jar.set({
                  name: "token",
                  value: Redacted.make("secret"),
                  scope: { url: `${origin}/app/page` }
                })
                assert.deepStrictEqual(yield* listed, ["plain"])
                yield* page.goto(`${origin}/app/page`)
                const token = (yield* jar.list).find((cookie) => cookie.name === "token")
                assert.isDefined(token)
                assert.strictEqual(Redacted.value(token.value), "secret")
                assert.strictEqual(token.path, "/app")
                yield* jar.remove({ name: "token" })
                assert.deepStrictEqual(yield* listed, ["plain"])
                yield* jar.clear
                assert.deepStrictEqual(yield* listed, [])
                return
              }
              yield* jar.set({
                name: "token",
                value: Redacted.make("secret"),
                scope: { url: `${origin}/app/page` }
              })
              yield* jar.set({
                name: "other",
                value: "2",
                scope: { domain: new URL(crossSite).hostname, path: "/" },
                sameSite: "strict"
              })
              // The loopback origin is a secure context over http, so a request to it sends a Secure cookie
              yield* jar.set({ name: "safe", value: "3", scope: { url: origin }, secure: true })
              const all = yield* jar.list
              const token = all.find((cookie) => cookie.name === "token")!
              assert.strictEqual(Redacted.value(token.value), "secret")
              assert.strictEqual(token.path, "/app")
              // Set without a SameSite, as the page's own: WebKit reports Lax, the others nothing (QUIRKS.md)
              assert.deepStrictEqual(token.sameSite, name === "WebKit" ? Option.some("lax") : Option.none())
              assert.deepStrictEqual(token.partitionKey, { _tag: "Unpartitioned" })
              const converted = CookieJar.toCookie(token)
              assert(Result.isSuccess(converted))
              assert.strictEqual(converted.success.value, "secret")
              const plain = all.find((cookie) => cookie.name === "plain")!
              // A cookie that didn't say: WebKit reports Lax, the others nothing (QUIRKS.md)
              assert.deepStrictEqual(plain.sameSite, name === "WebKit" ? Option.some("lax") : Option.none())
              assert.strictEqual(Option.isSome(plain.priority), name === "Chromium")
              const names = (cookies: ReadonlyArray<CookieJar.Cookie>) => cookies.map((cookie) => cookie.name).sort()
              assert.deepStrictEqual(names(yield* jar.listFor(`${origin}/app/x`)), ["plain", "safe", "token"])
              assert.deepStrictEqual(names(yield* jar.listFor(`${origin}/other`)), ["plain", "safe"])
              assert.deepStrictEqual(names(yield* jar.listFor(crossSite)), ["other"])
              yield* page.reload()
              assert.include(
                yield* page.evaluateInMainWorld(() => document.cookie),
                "plain=1"
              )
              assert.include(
                yield* page.evaluateInMainWorld(() => document.cookie),
                "safe=3"
              )
              yield* jar.remove({ name: "token" })
              assert.deepStrictEqual(names(yield* jar.list), ["other", "plain", "safe"])
              const partitioned = yield* Effect.exit(jar.set({
                name: "chip",
                value: "1",
                scope: { url: "https://shop.example/" },
                secure: true,
                sameSite: "none",
                partitionKey: {
                  _tag: "Partitioned",
                  topLevelSite: Url.Site.make("https://news.example"),
                  crossSiteAncestor: Option.none()
                }
              }))
              if (yield* supports("cookies.partitioned")) {
                assert.isTrue(Exit.isSuccess(partitioned))
                const chip = (yield* jar.list).find((cookie) => cookie.name === "chip")!
                // Where the list doesn't say which partition a cookie is in, it lists the cookie unpartitioned
                const reported = yield* fullySupports("cookies.partitioned.reported")
                assert.strictEqual(chip.partitionKey._tag, reported ? "Partitioned" : "Unpartitioned")
                if (chip.partitionKey._tag === "Partitioned") {
                  assert.strictEqual(chip.partitionKey.topLevelSite, "https://news.example")
                }
              } else {
                assert.deepInclude((reasonOf(partitioned) as unknown as CookieJar.CookieJarError).reason, {
                  _tag: "Unsupported",
                  capability: "cookies.partitioned"
                })
              }
              yield* jar.clear
              assert.deepStrictEqual(yield* jar.list, [])
              const invalid = reasonOf(
                yield* Effect.exit(jar.set({ name: "a b", value: "1", scope: { url: origin } }))
              )
              assert.strictEqual((invalid as unknown as CookieJar.CookieJarError).reason._tag, "InvalidInput")
            }))
          }),
        timeout
      )

      it.effect(
        "sets back the cookies it lists unchanged, a SameSite the page left unset too",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* Browser.newPage()
              const target = DateTime.makeUnsafe((Math.floor(Date.now() / 1000) + 86_400) * 1000)
              yield* page.goto(
                fixtureUrl(
                  origin,
                  `<script>document.cookie = "plain=1; path=/"; ` +
                    `document.cookie = "strict=2; path=/; SameSite=Strict"; ` +
                    `document.cookie = "persistent=3; path=/; expires=${
                      DateTime.toDateUtc(target).toUTCString()
                    }"</script><p>hi</p>`
                ),
                { waitUntil: "load" }
              )
              const jar = page.context.cookies
              const fields = Effect.map(jar.list, (cookies) =>
                cookies.map((cookie) => ({
                  name: cookie.name,
                  value: Redacted.value(cookie.value),
                  domain: cookie.domain,
                  path: cookie.path,
                  expires: cookie.expires,
                  httpOnly: cookie.httpOnly,
                  secure: cookie.secure,
                  sameSite: cookie.sameSite
                })).sort((a, b) => a.name.localeCompare(b.name)))
              const listed = yield* jar.list
              const before = yield* fields
              assert.deepStrictEqual(
                before.map((cookie) => cookie.name),
                ["persistent", "plain", "strict"]
              )
              assert.deepStrictEqual(
                before.map((cookie) => cookie.expires),
                [Option.some(target), Option.none(), Option.none()]
              )
              yield* jar.clear
              assert.deepStrictEqual(yield* jar.list, [])
              for (const cookie of listed) {
                yield* jar.set({
                  name: cookie.name,
                  value: cookie.value,
                  scope: { domain: cookie.domain, path: cookie.path },
                  expires: Option.getOrUndefined(cookie.expires),
                  httpOnly: cookie.httpOnly,
                  secure: cookie.secure,
                  sameSite: Option.getOrUndefined(cookie.sameSite)
                })
              }
              assert.deepStrictEqual(yield* fields, before)
            }))
          }),
        timeout
      )

      it.effect("removes cookies by name pattern, by path, and by partition", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* Browser.newPage()
            const jar = page.context.cookies
            for (const name of ["pref_a", "pref_b", "keep"]) {
              yield* jar.set({ name, value: "1", scope: { url: origin } })
            }
            yield* jar.set({ name: "scoped", value: "1", scope: { url: `${origin}/app/page` } })
            // Where a context's list is the cookies its pages are sent (QUIRKS.md, Q225), this page is sent all four
            yield* page.goto(`${origin}/app/page`)
            const names = Effect.map(jar.list, (cookies) => cookies.map((cookie) => cookie.name).sort())
            assert.deepStrictEqual(yield* names, ["keep", "pref_a", "pref_b", "scoped"])
            yield* jar.remove({ name: /^pref_/g })
            assert.deepStrictEqual(yield* names, ["keep", "scoped"])
            yield* jar.remove({ path: "/app" })
            assert.deepStrictEqual(yield* names, ["keep"])
            const refusal = Effect.fnUntraced(function*(capability: string, removed: CookieJar.Match) {
              const refused = reasonOf(yield* Effect.exit(jar.remove(removed)))
              assert.deepInclude((refused as unknown as CookieJar.CookieJarError).reason, {
                _tag: "Unsupported",
                capability
              })
            })
            if (!(yield* supports("cookies.partitioned"))) {
              yield* refusal("cookies.partitioned", { partitionKey: { _tag: "Unpartitioned" } })
              assert.deepStrictEqual(yield* names, ["keep"])
              return
            }
            const chip = {
              name: "chip",
              scope: { url: "https://shop.example/" },
              secure: true,
              sameSite: "none"
            } as const
            const news = {
              _tag: "Partitioned",
              topLevelSite: Url.Site.make("https://news.example"),
              crossSiteAncestor: Option.none()
            } as const
            yield* jar.set({ ...chip, value: "partitioned", partitionKey: news })
            yield* jar.set({ ...chip, value: "unpartitioned" })
            if (!(yield* fullySupports("cookies.partitioned.reported"))) {
              // The list can't say which cookie is unpartitioned, so no remove can name that partition
              yield* refusal("cookies.partitioned.reported", { partitionKey: { _tag: "Unpartitioned" } })
              // Nor tell the top-level site's own cookies from those in its partition
              yield* jar.set({ name: "own", value: "1", scope: { url: "https://news.example/" }, secure: true })
              yield* refusal("cookies.partitioned.reported", { partitionKey: news })
              yield* refusal("cookies.partitioned.crossSiteAncestor", {
                name: "chip",
                partitionKey: { ...news, crossSiteAncestor: Option.some(true) }
              })
              yield* jar.remove({ name: "chip", partitionKey: news })
              const values = Effect.map(
                jar.list,
                (cookies) =>
                  cookies.filter((cookie) => cookie.name !== "keep").map((cookie) => Redacted.value(cookie.value))
                    .sort()
              )
              assert.deepStrictEqual(yield* values, ["1", "unpartitioned"])
              // With no partition, a remove reaches every one
              yield* jar.set({ ...chip, value: "partitioned", partitionKey: news })
              yield* jar.remove({ name: "chip" })
              assert.deepStrictEqual(yield* values, ["1"])
              return
            }
            yield* jar.remove({ name: "chip", partitionKey: news })
            const left = (yield* jar.list).filter((cookie) => cookie.name === "chip")
            assert.deepStrictEqual(left.map((cookie) => [cookie.partitionKey._tag, Redacted.value(cookie.value)]), [[
              "Unpartitioned",
              "unpartitioned"
            ]])
            // Setting an unspecified ancestor bit uses false; removing that key must preserve the true partition.
            yield* jar.set({
              ...chip,
              value: "cross-site",
              partitionKey: { ...news, crossSiteAncestor: Option.some(true) }
            })
            assert.strictEqual((yield* jar.list).filter((cookie) => cookie.name === "chip").length, 2)
            yield* jar.remove({ name: "chip", partitionKey: news })
            assert.strictEqual((yield* jar.list).filter((cookie) => cookie.name === "chip").length, 2)
          }))
        }), timeout)

      it.effect(
        "sets a SameSite=None cookie scoped by an https URL Secure when it doesn't say",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const secure = yield* tlsSite
            const page = yield* Browser.newPage({ acceptInsecureCerts: true })
            const jar = page.context.cookies
            // Browsers refuse SameSite=None without Secure, so the cookie is kept only if the https scope makes it Secure
            yield* jar.set({ name: "embed", value: "1", scope: { url: `${secure.origin}/` }, sameSite: "none" })
            // Where a context lists only the cookies its pages are sent (QUIRKS.md, Q225), a page at the origin shows it
            yield* page.goto(secure.origin, { waitUntil: "load" })
            const cookie = (yield* jar.list).find((each) => each.name === "embed")
            assert.isDefined(cookie)
            assert.isTrue(cookie.secure)
            assert.deepStrictEqual(cookie.sameSite, Option.some("none"))
          })),
        timeout
      )

      it.effect(
        "clears a cookie a page set with an empty name along with the named ones",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const context = yield* Browser.newContext()
              const page = yield* context.newPage
              yield* page.goto(origin, { waitUntil: "load" })
              yield* page.evaluateInMainWorld(() => {
                document.cookie = "unnamed; path=/"
                document.cookie = "named=1; path=/"
              })
              yield* context.cookies.clear
              assert.deepStrictEqual(yield* context.cookies.list, [])
              assert.strictEqual(
                yield* page.evaluateInMainWorld(() => document.cookie),
                ""
              )
            }))
          }),
        timeout
      )

      it.effect(
        "keeps host-only localhost cookies off subdomains, removes them, and stores __Host- cookies",
        () =>
          Effect.gen(function*() {
            const { crossSite } = yield* site
            const port = new URL(crossSite).port
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* Browser.newPage()
              const jar = page.context.cookies

              // Host-only cookie scoped by localhost URL stays host-only and is not sent to sub.localhost
              yield* jar.set({ name: "host", value: "1", scope: { url: crossSite } })
              // Where a context lists only the cookies its pages are sent (QUIRKS.md, Q225), a page at localhost shows it
              yield* page.goto(`${crossSite}/`, { waitUntil: "load" })
              assert.strictEqual(
                (yield* jar.list).find((cookie) => cookie.name === "host")?.domain,
                "localhost"
              )

              const subdomain = `http://sub.localhost:${port}/`
              yield* page.route(
                `${subdomain}**`,
                () => Route.fulfill(HttpServerResponse.text("<p>sub</p>", { contentType: "text/html" }))
              )
              yield* page.goto(subdomain, { waitUntil: "load" })
              assert.strictEqual(
                yield* page.evaluateInMainWorld(() => document.cookie),
                ""
              )

              // Removing a host-only cookie set by document.cookie on localhost
              yield* page.goto(
                fixtureUrl(crossSite, `<script>document.cookie = "doc=3; path=/"</script><p>doc</p>`),
                { waitUntil: "load" }
              )
              assert.strictEqual(
                (yield* jar.list).find((cookie) => cookie.name === "doc")?.domain,
                "localhost"
              )
              yield* jar.remove({ name: "doc" })
              assert.isUndefined((yield* jar.list).find((cookie) => cookie.name === "doc"))
              assert.notInclude(yield* page.evaluateInMainWorld(() => document.cookie), "doc=3")

              // Valid __Host- cookie and explicit .probe.test domain cookie on routed https://probe.test/ and subdomain
              yield* jar.set({
                name: "__Host-token",
                value: "ok",
                scope: { url: "https://probe.test/" },
                secure: true
              })
              yield* jar.set({
                name: "wide",
                value: "2",
                scope: { domain: ".probe.test", path: "/" },
                secure: true
              })
              yield* page.route(
                "https://probe.test/**",
                () => Route.fulfill(HttpServerResponse.text("<p>probe</p>", { contentType: "text/html" }))
              )
              yield* page.route(
                "https://sub.probe.test/**",
                () => Route.fulfill(HttpServerResponse.text("<p>sub</p>", { contentType: "text/html" }))
              )
              yield* page.goto("https://probe.test/", { waitUntil: "load" })
              const listed = yield* jar.list
              const hostPrefix = listed.find((cookie) => cookie.name === "__Host-token")
              assert.isDefined(hostPrefix)
              assert.strictEqual(hostPrefix.domain, "probe.test")
              assert.strictEqual(hostPrefix.path, "/")
              assert.isTrue(hostPrefix.secure)
              assert.strictEqual(listed.find((cookie) => cookie.name === "wide")?.domain, ".probe.test")
              const probeCookies = (yield* page.evaluateInMainWorld(() => document.cookie)).split("; ").sort()
              assert.deepStrictEqual(probeCookies, ["__Host-token=ok", "wide=2"])

              yield* page.goto("https://sub.probe.test/", { waitUntil: "load" })
              assert.strictEqual(yield* page.evaluateInMainWorld(() => document.cookie), "wide=2")
            }))
          }),
        timeout
      )

      it.effect("restores a partitioned cookie to its top-level site's frames alone", () =>
        Effect.gen(function*() {
          const { crossSite, origin } = yield* site
          const host = new URL(crossSite).hostname
          // A cross-site frame's own partition has a cross-site ancestor where the browser keeps the bit
          const ancestor = yield* fullySupports("cookies.partitioned.crossSiteAncestor")
          const storageState = new StorageState.StorageState({
            cookies: [
              new CookieJar.Cookie({
                name: CookieJar.Name.make("chip"),
                value: Redacted.make("1"),
                domain: CookieJar.Domain.make(host),
                path: "/",
                expires: Option.none(),
                httpOnly: false,
                secure: true,
                sameSite: Option.some("none"),
                partitionKey: {
                  _tag: "Partitioned",
                  topLevelSite: Url.Site.make(`http://${new URL(origin).hostname}`),
                  crossSiteAncestor: ancestor ? Option.some(true) : Option.none()
                },
                priority: Option.none()
              })
            ],
            origins: []
          })
          yield* Effect.scoped(Effect.gen(function*() {
            const opened = yield* Effect.exit(Browser.newPage({ storageState }))
            if (!(yield* supports("cookies.partitioned"))) {
              assert.isTrue(Exit.isFailure(opened))
              return
            }
            const page = yield* opened
            const frame = fixtureUrl(
              crossSite,
              `<p id="out"></p><script>out.textContent = document.cookie || "none"</script>`
            )
            yield* page.goto(fixtureUrl(origin, `<iframe src="${frame}"></iframe>`), { waitUntil: "load" })
            yield* page.frame(page.locator("iframe")).locator("#out").pipe(Expect.toHaveText("chip=1"))
            yield* page.goto(frame, { waitUntil: "load" })
            yield* page.locator("#out").pipe(Expect.toHaveText("none"))
          }))
        }), timeout)

      it.effect("reads and writes the current origin's storage from the isolated world", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* Browser.newPage()
            yield* page.goto(
              fixtureUrl(origin, `<script>localStorage.setItem("a", "1"); sessionStorage.setItem("s", "x")</script>`),
              { waitUntil: "load" }
            )
            assert.deepStrictEqual(yield* page.localStorage.get("a"), Option.some("1"))
            assert.deepStrictEqual(yield* page.localStorage.get("missing"), Option.none())
            yield* page.localStorage.set("b", Redacted.make("2"))
            assert.strictEqual(
              yield* page.evaluateInMainWorld(() => localStorage.getItem("b")),
              "2"
            )
            assert.deepStrictEqual(
              [...(yield* page.localStorage.entries)].sort(([a], [b]) => a.localeCompare(b)),
              [["a", "1"], ["b", "2"]]
            )
            assert.deepStrictEqual(yield* page.sessionStorage.entries, [["s", "x"]])
            yield* page.localStorage.remove("a")
            assert.deepStrictEqual(yield* page.localStorage.entries, [["b", "2"]])
            yield* page.localStorage.clear
            assert.deepStrictEqual(yield* page.localStorage.entries, [])
            assert.deepStrictEqual(yield* page.sessionStorage.get("s"), Option.some("x"))
          }))
        }), timeout)

      it.effect(
        "logs in once and reuses the session, IndexedDB and a partitioned frame's storage (call site 1)",
        () =>
          Effect.gen(function*() {
            const { crossSite, origin } = yield* site
            const widget = fixtureUrl(
              crossSite,
              `<pre id="out"></pre><script>if (new URLSearchParams(location.search).has("write")) localStorage.setItem("widget", "w1"); document.getElementById("out").textContent = localStorage.getItem("widget") ?? "none"</script>`
            )
            const login =
              `<!DOCTYPE html><form id="form"><label>Email <input id="email"></label><label>Password <input id="password" type="password"></label><button>Sign in</button></form><p id="welcome" hidden>Welcome</p><pre id="db"></pre>
<iframe id="widget" src="${widget}&write"></iframe>
<script>
document.getElementById("form").addEventListener("submit", (event) => {
  event.preventDefault()
  document.cookie = "session=s3cret; path=/"
  localStorage.setItem("user", document.getElementById("email").value)
  const open = indexedDB.open("app", 3)
  open.onupgradeneeded = () => {
    const db = open.result
    const items = db.createObjectStore("items", { keyPath: "id", autoIncrement: true })
    items.createIndex("byName", "name", { unique: false })
    db.createObjectStore("plain")
  }
  open.onsuccess = () => {
    const db = open.result
    const tx = db.transaction(["items", "plain"], "readwrite")
    tx.objectStore("items").put({ name: "first", when: new Date(0), tags: new Set(["a"]), bytes: new Uint8Array([1, 2, 3]), $weird: 1 })
    tx.objectStore("plain").put("value", ["k", 1])
    tx.oncomplete = () => {
      db.close()
      document.getElementById("welcome").hidden = false
    }
  }
})
</script>`
            const json = yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* Browser.newPage()
              yield* page.goto(fixtureUrl(origin, login), { waitUntil: "load" })
              yield* page.frame(page.locator("#widget")).locator("#out").pipe(Expect.toHaveText("w1"))
              yield* page.getByLabel("Email").fill("me@example.com")
              yield* page.getByLabel("Password").fill(Redacted.make("hunter2"))
              yield* page.getByRole("button", { name: "Sign in" }).click()
              yield* page.getByText("Welcome").pipe(Expect.toBeVisible)
              const state = yield* page.context.exportStorageState
              assert.isTrue(state.cookies.some((cookie) => cookie.name === "session"))
              const own = state.origins.find((each) => each.origin === origin)!
              assert.deepStrictEqual(own.partition, { _tag: "Unpartitioned" })
              assert.deepStrictEqual(own.localStorage.map(([key, value]) => [key, Redacted.value(value)]), [[
                "user",
                "me@example.com"
              ]])
              const app = own.indexedDb.find((database) => database.name === "app")!
              assert.strictEqual(app.version, 3)
              const items = app.stores.find((store) => store.name === "items")!
              assert.deepStrictEqual(items.keyPath, Option.some("id"))
              assert.isTrue(items.autoIncrement)
              assert.deepStrictEqual(items.indexes, [{
                name: "byName",
                keyPath: "name",
                unique: false,
                multiEntry: false
              }])
              assert.strictEqual(items.records.length, 1)
              const frame = state.origins.find((each) => each.origin === crossSite)!
              assert.strictEqual(frame.partition._tag, "Partitioned")
              assert.deepStrictEqual(frame.localStorage.map(([key, value]) => [key, Redacted.value(value)]), [[
                "widget",
                "w1"
              ]])
              // 1. Log in once, reuse the session: the persistence boundary writes the secrets out
              return yield* Schema.encodeEffect(StorageState.Json)(state)
            }))
            assert.include(json, "s3cret")
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* Browser.newPage({ storageState: yield* Schema.decodeEffect(StorageState.Json)(json) })
              yield* page.goto(fixtureUrl(
                origin,
                `<p id="welcome" hidden>Welcome</p><iframe id="widget" src="${widget}"></iframe><script>if (document.cookie.includes("session=s3cret")) document.getElementById("welcome").hidden = false</script>`
              ))
              yield* page.getByText("Welcome").pipe(Expect.toBeVisible)
              assert.deepStrictEqual(yield* page.localStorage.get("user"), Option.some("me@example.com"))
              // Restored under the origin it was read under, where the backend keys it by origin (Q232)
              yield* page.frame(page.locator("#widget")).locator("#out").pipe(Expect.toHaveText("w1"))
              const record = yield* page.evaluateInMainWorld(() =>
                new Promise<
                  {
                    when: Date
                    tags: Set<string>
                    bytes: Array<number>
                    weird: number
                    plain: string
                    auto: boolean
                    index: Array<string>
                  }
                >((resolve) => {
                  const open = indexedDB.open("app")
                  open.onsuccess = () => {
                    const db = open.result
                    const tx = db.transaction(["items", "plain"])
                    const items = tx.objectStore("items")
                    const one = items.get(1)
                    const plain = tx.objectStore("plain").get(["k", 1])
                    tx.oncomplete = () => {
                      resolve({
                        when: one.result.when,
                        tags: one.result.tags,
                        bytes: Array.from(one.result.bytes),
                        weird: one.result.$weird,
                        plain: plain.result,
                        auto: items.autoIncrement,
                        index: Array.from(items.indexNames)
                      })
                      db.close()
                    }
                  }
                })
              )
              assert.strictEqual(record.when.getTime(), 0)
              assert.deepStrictEqual([...record.tags], ["a"])
              assert.deepStrictEqual(record.bytes, [1, 2, 3])
              assert.strictEqual(record.weird, 1)
              assert.strictEqual(record.plain, "value")
              assert.isTrue(record.auto)
              assert.deepStrictEqual(record.index, ["byName"])
              // The seeding page and its routes are gone
              assert.strictEqual((yield* page.context.pages).length, 1)
            }))
          }),
        timeout
      )

      const reported = Effect.fnUntraced(function*(page: Page.Page) {
        return {
          console: (yield* ConsoleMessage.history(page)).entries.map((each) => each.text),
          exceptions: (yield* UncaughtException.history(page)).entries.map((each) => each.message)
        }
      })

      // Stock WebKit refuses history traversal
      if (name !== "WebKit") {
        // Leaves a page and restores it, and returns once what the browser sends again of it has come
        const restore = Effect.fnUntraced(function*(page: Page.Page, shownAgain?: string) {
          const shown = shownAgain === undefined ? undefined : yield* ConsoleMessage.next(page, { text: shownAgain })
          assert.strictEqual(Option.getOrThrow(yield* page.back({ waitUntil: "load" }))._tag, "Restored")
          if (shown !== undefined) {
            yield* shown
          }
          // What the browser sends again of a restored page comes before what the page does next
          const after = yield* UncaughtException.next(page)
          yield* page.evaluateInMainWorld(() => {
            setTimeout(() => {
              throw new Error("after")
            })
          })
          yield* after
        })
        const visit = Effect.fnUntraced(function*(page: Page.Page, url: string) {
          const thrown = yield* UncaughtException.next(page)
          yield* page.goto(url, { waitUntil: "load" })
          yield* thrown
        })
        it.effect("reports a restored page's logs once, and what it logs as it is shown", () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            // The object has changed by the time a restore could send it again
            const shown = fixtureUrl(
              origin,
              `<body><script>const box = { a: 1 }; console.log(box); box.b = 2; console.log("load")
                onpagehide = () => console.log("hide")
                onpageshow = (event) => { if (event.persisted) console.log("show") }
                setTimeout(() => { throw new Error("thrown") }, 0)</script>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* visit(page, shown)
              yield* leaveFromPage(page, fixtureUrl(origin, "away"))
              yield* restore(page, "show")
              yield* page.forward({ waitUntil: "load" })
              yield* restore(page, "show")

              const { console, exceptions } = yield* reported(page)
              assert.deepStrictEqual(console, [console[0]!, "load", "hide", "show", "hide", "show"])
              assert.deepStrictEqual(exceptions, ["thrown", "after", "after"])
            }))
          }), timeout)

        it.effect("reports nothing again restoring the older of two entries at one URL", () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            // Asked to, the document takes the URL `as` names, which makes two entries at one URL next to each other.
            // Only one page back is safe to expect restored: Firefox keeps at most eight pages in the whole browser,
            // and may drop one further back than the page just left
            const shown = fixtureUrl(
              origin,
              `<body><script>const as = new URLSearchParams(location.search).get("as"); if (as) history.replaceState(null, "", as)</script>` +
                `<script>console.log("load"); setTimeout(() => { throw new Error("thrown") }, 0)</script>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* visit(page, shown)
              const thrown = yield* UncaughtException.next(page)
              yield* leaveFromPage(page, `${shown}&as=${encodeURIComponent(shown)}`)
              yield* thrown
              assert.strictEqual(yield* page.url, shown)
              yield* restore(page)

              assert.deepStrictEqual(yield* reported(page), {
                console: ["load", "load"],
                exceptions: ["thrown", "thrown", "after"]
              })
            }))
          }), timeout)

        it.effect(
          "reports once what a restored page's iframes log and throw, and lists their worker once",
          () =>
            Effect.gen(function*() {
              const { crossSite, origin } = yield* site
              const reply = `/script?js=${encodeURIComponent("self.onmessage = () => self.postMessage(0)")}`
              // The same-site iframe leaves a worker running as the page is left
              const child = (from: string, name: string) =>
                fixtureUrl(
                  from,
                  `<body><script>console.log("${name} load")
                  if ("${name}" === "same") window.worker = new Worker(${JSON.stringify(reply)})
                  onpagehide = () => { throw new Error("${name} hidden") }
                  onpageshow = (event) => {
                    if (!event.persisted) return
                    console.log("${name} shown")
                    throw new Error("${name} thrown")
                  }</script>`
                )
              // Chromium 155 can lose a worker that an iframe's first document starts inline
              const step = fixtureUrl(
                origin,
                `<script>location.replace(${JSON.stringify(child(origin, "same"))})</script>`
              )
              const framed = fixtureUrl(
                origin,
                `<iframe src="${step}"></iframe><iframe src="${child(crossSite, "cross")}"></iframe>`
              )
              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* SharedContext.newPage
                yield* page.goto(framed, { waitUntil: "load" })
                const names = ["same", "cross"]
                const same = (yield* page.frames).children.find((each) => each.url === child(origin, "same"))!
                // Firefox may not keep a page left while a worker of it is still loading
                yield* (yield* page.frameById(same.id)).evaluateInMainWorld(() => {
                  const worker = Reflect.get(window, "worker") as Worker
                  return new Promise<void>((resolve) => {
                    worker.addEventListener("message", () => resolve(), { once: true })
                    worker.postMessage(0)
                  })
                })
                for (const restores of [1, 2]) {
                  yield* leaveFromPage(page, fixtureUrl(origin, "away"))
                  yield* page.back({ waitUntil: "load" })
                  const shown = Array.from({ length: restores }, () => names).flat()
                  const found = yield* reported(page).pipe(
                    Effect.repeat({
                      until: (all) =>
                        all.console.length >= 2 + shown.length && all.exceptions.length >= 2 * shown.length,
                      schedule: Schedule.spaced("10 millis")
                    })
                  )
                  const workers = yield* page.workers.pipe(
                    Effect.repeat({ until: (each) => each.length > 0, schedule: Schedule.spaced("10 millis") })
                  )
                  assert.deepStrictEqual(workers.map((worker) => worker.url), [`${origin}${reply}`])
                  assert.deepStrictEqual(
                    [...found.console].sort(),
                    [...names.map((name) => `${name} load`), ...shown.map((name) => `${name} shown`)].sort()
                  )
                  assert.deepStrictEqual(
                    [...found.exceptions].sort(),
                    shown.flatMap((name) => [`${name} hidden`, `${name} thrown`]).sort()
                  )
                }
              }))
            }),
          timeout
        )

        // On Chromium the move is to a renderer, and a session, of its own
        for (const nested of name === "Chromium" ? [true, false] : []) {
          const which = nested ? "a nested iframe" : "the page's iframe"
          it.effect(
            `reports in order what ${which} logs as it moves to another site while its page is restored`,
            () =>
              Effect.gen(function*() {
                const { crossSite, origin } = yield* site
                const next = fixtureUrl(
                  crossSite,
                  `<meta http-equiv="Content-Security-Policy" content="img-src 'none'">
                <script>console.log("next up"); reportError(new Error("next thrown"))</script><img src="/x.png">`
                )
                const mover = fixtureUrl(
                  origin,
                  `<script>onpageshow = (event) => {
                  if (!event.persisted) return
                  console.log("shown")
                  location.replace(${JSON.stringify(next)})
                }</script>`
                )
                const child = nested ? fixtureUrl(origin, `<iframe src="${mover}"></iframe>`) : mover
                // Busy as it is restored, the page answers for its frame tree after the iframe's new document has spoken
                const busy = `<script>onpageshow = (event) => {
                if (event.persisted) setTimeout(() => { const end = performance.now() + 400; while (performance.now() < end); })
              }</script>`
                yield* Effect.scoped(Effect.gen(function*() {
                  const page = yield* SharedContext.newPage
                  yield* page.goto(fixtureUrl(origin, `<iframe src="${child}"></iframe>${busy}`), { waitUntil: "load" })
                  yield* page.goto(fixtureUrl(origin, "away"), { waitUntil: "load" })
                  yield* page.back({ waitUntil: "load" })
                  // Bounded, so that what is lost shows in the assertions
                  yield* reported(page).pipe(
                    Effect.repeat({
                      until: (all) => all.console.length >= 3 && all.exceptions.length >= 1,
                      schedule: Schedule.spaced("10 millis")
                    }),
                    Effect.timeoutOption("5 seconds")
                  )
                  const tree = yield* page.frames
                  const moved = nested ? tree.children[0]!.children[0]!.id : tree.children[0]!.id
                  const messages = (yield* ConsoleMessage.history(page)).entries
                  assert.deepStrictEqual(
                    messages.map((each) => [
                      each.text.includes("Content Security Policy") ? "blocked" : each.text,
                      Option.getOrUndefined(each.frame) === moved
                    ]),
                    [["shown", true], ["next up", true], ["blocked", true]]
                  )
                  assert.deepStrictEqual((yield* reported(page)).exceptions, ["next thrown"])
                }))
              }),
            timeout
          )
        }

        it.effect("reaches an iframe that reloads itself as its restored page is shown", () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const child = fixtureUrl(
              origin,
              `<body><script>onpageshow = (event) => {
                if (!event.persisted) return
                console.log("shown")
                location.reload()
              }</script>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(fixtureUrl(origin, `<iframe src="${child}"></iframe>`), { waitUntil: "load" })
              yield* leaveFromPage(page, fixtureUrl(origin, "away"))
              yield* page.back({ waitUntil: "load" })
              yield* reported(page).pipe(
                Effect.repeat({
                  until: (all) => all.console.includes("shown"),
                  schedule: Schedule.spaced("10 millis")
                })
              )
              const tree = yield* page.frames.waitFor((tree) => tree.children.length === 1)
              const frame = yield* page.frameById(tree.children[0]!.id)
              yield* frame.evaluate(() =>
                (performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming).type
              )
                .pipe(
                  Effect.repeat({ until: (type) => type === "reload", schedule: Schedule.spaced("10 millis") })
                )
              assert.deepStrictEqual((yield* reported(page)).console, ["shown"])
            }))
          }), timeout)

        it.effect(
          "lists a restored page's frames, nested ones too, as back() and forward() return",
          () =>
            Effect.gen(function*() {
              const { crossSite, origin } = yield* site
              const inner = fixtureUrl(crossSite, "<p>inner</p>")
              const sameSite = fixtureUrl(origin, `<iframe id="inner" src="${inner}"></iframe>`)
              const deep = fixtureUrl(origin, "<p>deep</p>")
              const direct = fixtureUrl(crossSite, `<p>direct</p><iframe id="deep" src="${deep}"></iframe>`)
              // A restore changes its history entry, counting the restores, and adds a frame of its own, once
              const late = fixtureUrl(origin, "<p>late</p>")
              const framed = fixtureUrl(
                origin,
                `<iframe id="outer" src="${sameSite}"></iframe><iframe id="direct" src="${direct}"></iframe><script>let shown = 0; const url = location.href;` +
                  `addEventListener("pageshow", (event) => {` +
                  `if (!event.persisted) return;` +
                  `history.replaceState(null, "", url + "&shown=" + ++shown);` +
                  // The second restore raises an alert from a frame it has only just appended
                  `if (shown === 2) { const alerting = document.createElement("iframe");` +
                  `document.body.append(alerting); alerting.contentWindow.alert("restored"); alerting.remove() }` +
                  `if (document.getElementById("late")) return;` +
                  // An iframe with no src has its document at once, and its realm is announced only now
                  `const blank = document.createElement("iframe"); blank.id = "blank"; document.body.append(blank);` +
                  `blank.contentDocument.body.innerHTML = "<p>written</p>";` +
                  `const frame = document.createElement("iframe"); frame.id = "late";` +
                  `frame.src = ${JSON.stringify(late)}; frame.onload = () => { frame.dataset.loaded = "" };` +
                  `document.body.append(frame) })</script>`
              )
              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* SharedContext.newPage
                const alerts: Array<string> = []
                yield* Dialog.handle(page, (dialog) =>
                  Effect.suspend(() => {
                    alerts.push(dialog.message)
                    return Dialog.acceptAll(dialog)
                  }))
                const readsInner = Effect.gen(function*() {
                  const tree = yield* page.frames
                  // A frame the restored page creates is known before the kept ones are listed, so they are found by URL
                  const same = tree.children.find((child) => child.url === sameSite)
                  assert.strictEqual(
                    tree.children.find((child) => child.url === direct)?.children[0]?.url,
                    deep
                  )
                  const nested = same?.children[0]
                  assert.strictEqual(nested?.url, inner)
                  const frame = yield* page.frameById(nested!.id)
                  const across = page.frame(page.locator("#direct"))
                  yield* across.locator("p").pipe(Expect.toHaveText("direct"))
                  yield* across.frame(across.locator("#deep")).locator("p").pipe(Expect.toHaveText("deep"))
                  const outer = page.frame(page.locator("#outer"))
                  yield* outer.frame(outer.locator("#inner")).locator("p").pipe(Expect.toHaveText("inner"))
                  assert.strictEqual(
                    yield* frame.evaluate(() => document.querySelector("p")!.textContent),
                    "inner"
                  )
                })
                const readsLate = Effect.gen(function*() {
                  yield* page.frames.waitFor((tree) =>
                    tree.children.length === 4 && tree.children.some((child) => child.url === late)
                  )
                  const blank = (yield* page.frames).children.find((child) => child.url === "about:blank")
                  const written = yield* page.frameById(blank!.id)
                  assert.strictEqual(
                    yield* written.evaluateInMainWorld(() => document.querySelector("p")!.textContent),
                    "written"
                  )
                  yield* page.frame(page.locator("#late")).locator("p").pipe(Expect.toHaveText("late"))
                  // The page is kept when left only once this frame has loaded too
                  yield* page.locator("#late[data-loaded]").pipe(Expect.toHaveCount(1))
                })
                const restores = Effect.fnUntraced(
                  function*(traversal: ReturnType<typeof page.back>) {
                    assert.strictEqual(Option.getOrThrow(yield* traversal)._tag, "Restored")
                    const status = yield* page.status
                    assert.strictEqual(status._tag === "Open" ? status.document.readiness : status._tag, "complete")
                  }
                )
                // A page must have loaded before it's left, or the browser doesn't keep it to restore. On Firefox before
                // 161 that isn't enough after a `goto`, so the pages left here for later restores leave by themselves
                yield* page.goto(fixtureUrl(origin, "first"), { waitUntil: "load" })
                yield* leaveFromPage(page, framed)
                yield* page.frames.waitFor((tree) =>
                  tree.children.length === 2 && tree.children.some((child) => child.children[0]?.url === inner) &&
                  tree.children.some((child) => child.children[0]?.url === deep)
                )
                yield* readsInner
                yield* restores(page.back())
                yield* restores(page.forward())
                assert.strictEqual(yield* page.url, `${framed}&shown=1`)
                yield* readsInner
                yield* readsLate
                yield* leaveFromPage(page, fixtureUrl(origin, "last"))
                yield* restores(page.back())
                assert.strictEqual(yield* page.url, `${framed}&shown=2`)
                assert.deepStrictEqual(alerts, ["restored"])
                assert.strictEqual((yield* page.frames).children.length, 4)
                yield* readsInner
                yield* readsLate
              }))
            }),
          timeout
        )
      }

      if (name === "Chromium") {
        // Firefox throws at a restored iframe's move to another site in pageshow, and the rule checked is the CDP adapter's
        it.effect(
          "reaches an iframe that moves to another site as its busy page is restored",
          () =>
            Effect.gen(function*() {
              const { crossSite, origin } = yield* site
              const next = fixtureUrl(crossSite, "<p>next</p>")
              const back = fixtureUrl(origin, "<p>back</p>")
              const leaves = (script: string) =>
                fixtureUrl(origin, `<script>onpageshow = (event) => { if (event.persisted) { ${script} } }</script>`)
              // One changes its URL before it leaves, and the other comes straight back
              const staying = leaves(
                `history.pushState(null, "", "#pushed"); location.replace(${JSON.stringify(next)})`
              )
              const returning = leaves(
                `location.replace(${
                  JSON.stringify(fixtureUrl(crossSite, `<script>location.replace(${JSON.stringify(back)})</script>`))
                })`
              )
              // Busy, the page answers with its frames only once they have moved
              const busy = `<script>onpageshow = (event) => {
              if (event.persisted) setTimeout(() => { const end = performance.now() + 400; while (performance.now() < end); })
            }</script>`
              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* SharedContext.newPage
                yield* page.goto(
                  fixtureUrl(origin, `<iframe src="${staying}"></iframe><iframe src="${returning}"></iframe>${busy}`),
                  { waitUntil: "load" }
                )
                yield* page.goto(fixtureUrl(origin, "away"), { waitUntil: "load" })
                yield* page.back({ waitUntil: "load" })
                // Their URLs first: an evaluation in a document the iframe is about to leave ends with its process
                const tree = yield* page.frames.waitFor((tree) =>
                  tree.children.map((child) => child.url).sort().join() === [back, next].sort().join()
                )
                const texts = yield* Effect.forEach(
                  tree.children,
                  (child) =>
                    Effect.flatMap(
                      page.frameById(child.id),
                      (frame) => frame.evaluate(() => document.querySelector("p")?.textContent)
                    )
                )
                assert.deepStrictEqual([...texts].sort(), ["back", "next"])
              }))
            }),
          timeout
        )

        it.effect(
          "lists an iframe that moves to another site while its sibling blocks as their page is restored",
          () =>
            Effect.gen(function*() {
              const { crossSite, origin } = yield* site
              const next = fixtureUrl(crossSite, "<p>next</p>")
              const moving = fixtureUrl(
                origin,
                `<script>onpageshow = (event) => { if (event.persisted) location.replace(${
                  JSON.stringify(next)
                }) }</script>`
              )
              // It shares the page's renderer, so the page is reported as restored only after the other has moved
              const blocking = fixtureUrl(
                origin,
                `<script>onpageshow = (event) => {
                if (event.persisted) { const end = performance.now() + 400; while (performance.now() < end); }
              }</script>`
              )
              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* SharedContext.newPage
                yield* page.goto(
                  fixtureUrl(origin, `<iframe src="${moving}"></iframe><iframe src="${blocking}"></iframe>`),
                  { waitUntil: "load" }
                )
                yield* page.goto(fixtureUrl(origin, "away"), { waitUntil: "load" })
                yield* page.back({ waitUntil: "load" })
                const tree = yield* page.frames.waitFor((tree) =>
                  tree.children.map((child) => child.url).sort().join() === [blocking, next].sort().join()
                )
                const frame = yield* page.frameById(
                  tree.children.find((child) => child.url === next)!.id
                )
                assert.strictEqual(yield* frame.evaluate(() => document.querySelector("p")?.textContent), "next")
              }))
            }),
          timeout
        )

        for (
          const [where, move] of [
            ["a nested same-site iframe logs and throws before it reloads", "reload"],
            ["a same-site iframe logs and throws before it moves to another site", "cross-site"]
          ] as const
        ) {
          it.effect(`reports what ${where} as its page is restored`, () =>
            Effect.gen(function*() {
              const { crossSite, origin } = yield* site
              const moved = fixtureUrl(crossSite, "<p>moved</p>")
              const child = fixtureUrl(
                origin,
                `<body><script>onpageshow = (event) => {
                  if (!event.persisted) return
                  console.log("shown")
                  reportError(new Error("thrown"))
                  ${move === "reload" ? "location.reload()" : `location.replace(${JSON.stringify(moved)})`}
                }</script>`
              )
              const framed = move === "reload" ? fixtureUrl(origin, `<iframe src="${child}"></iframe>`) : child
              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* SharedContext.newPage
                yield* page.goto(fixtureUrl(origin, `<iframe src="${framed}"></iframe>`), { waitUntil: "load" })
                yield* leaveFromPage(page, fixtureUrl(origin, "away"))
                yield* page.back({ waitUntil: "load" })
                const tree = yield* page.frames.waitFor((tree) =>
                  move === "reload"
                    ? tree.children[0]?.children.length === 1
                    : tree.children[0]?.url === moved
                )
                const id = move === "reload" ? tree.children[0]!.children[0]!.id : tree.children[0]!.id
                if (move === "reload") {
                  // Its next document answers once all that the restored one said has been heard
                  const frame = yield* page.frameById(id)
                  yield* frame.evaluate(() =>
                    (performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming).type
                  )
                    .pipe(
                      Effect.repeat({
                        until: (type) => type === "reload",
                        schedule: Schedule.spaced("10 millis")
                      })
                    )
                } else {
                  // An evaluation in a frame that has moved to another site can wait for the load that took it there
                  yield* reported(page).pipe(
                    Effect.repeat({
                      until: (all) => all.console.length > 0 && all.exceptions.length > 0,
                      schedule: Schedule.spaced("10 millis")
                    })
                  )
                }
                assert.deepStrictEqual(
                  (yield* ConsoleMessage.history(page)).entries.map((each) => [
                    each.text,
                    Option.getOrUndefined(each.frame)
                  ]),
                  [["shown", id]]
                )
                assert.deepStrictEqual((yield* reported(page)).exceptions, ["thrown"])
              }))
            }), timeout)
        }

        it.effect(
          "reports what a frame added and removed inside a restored frame logs in pageshow",
          () =>
            Effect.gen(function*() {
              const { origin } = yield* site
              const outer = fixtureUrl(origin, "<p>outer</p>")
              const framed = fixtureUrl(
                origin,
                `<iframe src="${outer}"></iframe><script>addEventListener("pageshow", event => {` +
                  `if (!event.persisted) return;` +
                  `const doc = frames[0].document;` +
                  `const child = doc.createElement("iframe");` +
                  `doc.body.append(child);` +
                  `child.contentWindow.console.log("added");` +
                  `child.remove();` +
                  `frames[0].console.log("after removal");` +
                  `})</script>`
              )
              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* SharedContext.newPage
                yield* page.goto(framed, { waitUntil: "load" })
                yield* page.goto(fixtureUrl(origin, "away"), { waitUntil: "load" })
                assert.strictEqual(Option.getOrThrow(yield* page.back({ waitUntil: "load" }))._tag, "Restored")
                const messages = (yield* ConsoleMessage.history(page)).entries
                assert.deepStrictEqual(
                  messages.map((message) => message.text),
                  ["added", "after removal"]
                )
              }))
            }),
          timeout
        )

        for (const parent of ["its page's", "its parent iframe's", "a same-site parent iframe's"] as const) {
          const crossSiteParent = parent === "its parent iframe's"
          it.effect(
            `routes an iframe that moves to ${parent} site while the page is restored`,
            () =>
              Effect.gen(function*() {
                const { crossSite, origin } = yield* site
                // Only a parent on another site has a session of its own while the page is cached.
                const third = crossSite.replace(/\/\/[^:/]+/, "//third.localhost")
                const next = fixtureUrl(
                  crossSiteParent ? crossSite : origin,
                  `<script>onpageshow = () => fetch("/probe-routed").then((r) => r.text()).then((t) => console.log("fetched " + t))</script>`
                )
                const mover = fixtureUrl(
                  crossSiteParent ? third : crossSite,
                  `<script>onpageshow = event => {
                  if (!event.persisted) return
                  console.log("leaving")
                  location.replace(${JSON.stringify(next)})
                }</script>`
                )
                const attribute = (url: string) => url.replaceAll("&", "&amp;").replaceAll("\"", "&quot;")
                const outer = parent === "its page's"
                  ? mover
                  : fixtureUrl(crossSiteParent ? crossSite : origin, `<iframe src="${attribute(mover)}"></iframe>`)
                // Busy as it is shown again, so the iframe moves before the restore lists it
                const framed = fixtureUrl(
                  origin,
                  `<iframe src="${attribute(outer)}"></iframe><script>onpageshow = event => {
                  if (!event.persisted) return
                  const end = performance.now() + 700
                  while (performance.now() < end);
                }</script>`
                )
                yield* Effect.scoped(Effect.gen(function*() {
                  const page = yield* SharedContext.newPage
                  yield* page.route("**/probe-routed", () => Route.fulfill(HttpServerResponse.text("routed")))
                  yield* page.goto(framed, { waitUntil: "load" })
                  yield* page.goto(fixtureUrl(origin, "away"), { waitUntil: "load" })
                  const fetched = yield* ConsoleMessage.next(page, { text: /^fetched/ }).pipe(
                    Deadline.within("3 seconds")
                  )
                  yield* page.back({ waitUntil: "load" })
                  assert.strictEqual((yield* fetched).text, "fetched routed")
                  // What it logged before it moved is reported first, as the iframe's
                  const messages = (yield* ConsoleMessage.history(page)).entries
                  const said = messages.filter((message) =>
                    message.text === "leaving" || message.text.startsWith("fetched")
                  )
                  assert.deepStrictEqual(
                    said.map((message) => message.text),
                    ["leaving", "fetched routed"]
                  )
                  const tree = yield* page.frames
                  const iframe = parent === "its page's" ? tree.children[0] : tree.children[0]?.children[0]
                  assert.deepStrictEqual(said[0]?.frame, Option.fromUndefinedOr(iframe?.id))
                }))
              }),
            timeout
          )
        }

        for (const leaves of ["moves to its page's site", "is removed by the page"] as const) {
          const removed = leaves === "is removed by the page"
          it.effect(
            `reports what a cross-site iframe logged as it was restored and then ${leaves}, with nothing to keep`,
            () =>
              Effect.gen(function*() {
                const { crossSite, origin } = yield* site
                const next = fixtureUrl(origin, `<script>onpageshow = () => console.log("after")</script>`)
                // The iframe's policy blocks its request, which the browser logs itself
                const outer = fixtureUrl(
                  crossSite,
                  `<meta http-equiv="Content-Security-Policy" content="connect-src 'none'">` +
                    `<script>onpageshow = event => {
                    if (!event.persisted) return
                    console.log("leaving")
                    reportError(new Error("boom"))
                    ${
                      removed
                        ? `parent.postMessage("remove", "*")`
                        : `fetch("/blocked").catch(() => {})
                    location.replace(${JSON.stringify(next)})`
                    }
                  }</script>`
                )
                const framed = fixtureUrl(
                  origin,
                  `<iframe src="${outer.replaceAll("&", "&amp;").replaceAll("\"", "&quot;")}"></iframe>` +
                    `<script>onmessage = () => {
                    document.querySelector("iframe").remove()
                    console.log("after")
                  }</script>`
                )
                yield* Effect.scoped(Effect.gen(function*() {
                  const page = yield* SharedContext.newPage
                  yield* page.goto(framed, { waitUntil: "load" })
                  yield* page.goto(fixtureUrl(origin, "away"), { waitUntil: "load" })
                  const after = yield* ConsoleMessage.next(page, { text: "after" }).pipe(Deadline.within("3 seconds"))
                  assert.strictEqual(Option.getOrThrow(yield* page.back({ waitUntil: "load" }))._tag, "Restored")
                  yield* after
                  // A blocked fetch is logged twice: the policy's violation, then the failed load
                  const blocked = removed ? [] : [/violates the following Content Security Policy/, /^Fetch API cannot/]
                  const messages = (yield* ConsoleMessage.history(page)).entries.map((message) => message.text)
                  assert.lengthOf(messages, blocked.length + 2)
                  assert.strictEqual(messages[0], "leaving")
                  blocked.forEach((pattern, index) => assert.match(messages[index + 1]!, pattern))
                  assert.strictEqual(messages.at(-1), "after")
                  const exceptions = (yield* UncaughtException.history(page)).entries
                  assert.deepStrictEqual(exceptions.map((exception) => exception.message), ["boom"])
                }))
              }),
            timeout
          )
        }

        it.effect(
          "keeps only the new document of a restored iframe that moves to its parent's renderer",
          () =>
            Effect.gen(function*() {
              const { crossSite, origin } = yield* site
              const third = crossSite.replace(/\/\/[^:/]+/, "//third.localhost")
              const next = fixtureUrl(origin, "<p>next</p><script>onpageshow = () => console.log(\"moved\")</script>")
              const loaded = fixtureUrl(
                third,
                `<p>loaded</p><script>onload = () => parent.postMessage("loaded", "*")</script>`
              )
              const inner = fixtureUrl(
                third,
                `<p>inner</p><script>onpageshow = event => {
                if (event.persisted) location.replace(${JSON.stringify(loaded)})
              }</script>`
              )
              // What it and the iframe inside it do before it moves is about documents that are gone by the time the
              // restore is read
              const outer = fixtureUrl(
                crossSite,
                `<p>outer</p><iframe src="${inner.replaceAll("&", "&amp;")}"></iframe><script>onmessage = () => {
                history.pushState(null, "", "#pushed")
                document.body.append(document.createElement("iframe"))
                location.replace(${JSON.stringify(next)})
              }</script>`
              )
              // Keeps the page busy, so the iframe moves before Chromium reports the page's restore
              const framed = fixtureUrl(
                origin,
                `<iframe src="${outer}"></iframe><script>onpageshow = event => {
                if (!event.persisted) return
                const end = performance.now() + 1200
                while (performance.now() < end);
              }</script>`
              )
              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* SharedContext.newPage
                yield* page.route("https://unused.test/**", () => Route.fulfill(HttpServerResponse.text("unused")))
                yield* page.goto(framed, { waitUntil: "load" })
                yield* page.goto(fixtureUrl(origin, "away"), { waitUntil: "load" })
                const shown = yield* ConsoleMessage.next(page, { text: "moved" }).pipe(Deadline.within("3 seconds"))
                assert.strictEqual(Option.getOrThrow(yield* page.back({ waitUntil: "load" }))._tag, "Restored")
                yield* shown
                const tree = yield* page.frames
                assert.strictEqual(tree.children[0]?.url, next)
                assert.deepStrictEqual(tree.children[0]?.children, [])
                const frame = yield* page.frameById(tree.children[0]!.id)
                assert.strictEqual(
                  yield* frame.evaluate(() => document.body.innerText).pipe(Deadline.within("2 seconds")),
                  "next"
                )
              }))
            }),
          timeout
        )

        it.effect(
          "evaluates in a restored iframe that loads another document and joins its parent iframe's renderer",
          () =>
            Effect.gen(function*() {
              const { crossSite, origin } = yield* site
              const third = crossSite.replace(/\/\/[^:/]+/, "//third.localhost")
              const next = fixtureUrl(
                crossSite,
                "<p>next</p><script>onpageshow = () => console.log(\"moved\")</script>"
              )
              const loaded = fixtureUrl(
                third,
                `<p>loaded</p><script>onload = () => parent.postMessage("loaded", "*")</script>`
              )
              const inner = fixtureUrl(
                third,
                `<p>inner</p><script>onpageshow = event => {
                if (event.persisted) location.replace(${JSON.stringify(loaded)})
              }</script>`
              )
              const outer = fixtureUrl(
                crossSite,
                `<p>outer</p><iframe src="${inner.replaceAll("&", "&amp;")}"></iframe><script>onmessage = event => {
                event.source.location.replace(${JSON.stringify(next)})
              }</script>`
              )
              // Keeps the page busy, so the iframe moves before Chromium reports the page's restore
              const framed = fixtureUrl(
                origin,
                `<iframe src="${outer}"></iframe><script>onpageshow = event => {
                if (!event.persisted) return
                const end = performance.now() + 1200
                while (performance.now() < end);
              }</script>`
              )
              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* SharedContext.newPage
                yield* page.route("https://unused.test/**", () => Route.fulfill(HttpServerResponse.text("unused")))
                yield* page.goto(framed, { waitUntil: "load" })
                yield* page.goto(fixtureUrl(origin, "away"), { waitUntil: "load" })
                const shown = yield* ConsoleMessage.next(page, { text: "moved" }).pipe(Deadline.within("3 seconds"))
                assert.strictEqual(Option.getOrThrow(yield* page.back({ waitUntil: "load" }))._tag, "Restored")
                yield* shown
                const moved = (yield* page.frames).children[0]?.children[0]
                assert.strictEqual(moved?.url, next)
                const frame = yield* page.frameById(moved!.id)
                assert.strictEqual(
                  yield* frame.evaluate(() => document.body.innerText).pipe(Deadline.within("2 seconds")),
                  "next"
                )
              }))
            }),
          timeout
        )

        it.effect(
          "lists the iframes a restored cross-site iframe added once the page is restored again",
          () =>
            Effect.gen(function*() {
              const { crossSite, origin } = yield* site
              const inner = fixtureUrl(
                crossSite,
                `<script>onpageshow = (e) => {
                console.log("inner " + e.persisted)
                if (e.persisted) fetch("https://inner.test/restored").then((r) => r.text()).then(console.log)
              }</script>`
              )
              // Adds its iframe once: on its own load, or on the first restore of the outer one
              const adds = (who: string, when: string, src: string) => `<script>onpageshow = (e) => {
                console.log("${who} " + e.persisted)
                if (${when} || document.querySelector("iframe")) return
                const frame = document.createElement("iframe")
                frame.src = ${JSON.stringify(src)}
                document.body.append(frame)
              }</script><p>${who}</p>`
              const middle = fixtureUrl(origin, adds("middle", "false", inner))
              const outer = fixtureUrl(crossSite, adds("outer", "!e.persisted", middle))
              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* SharedContext.newPage
                yield* page.route("https://inner.test/**", () =>
                  Route.fulfill(
                    HttpServerResponse.text("answered", { headers: { "access-control-allow-origin": "*" } })
                  ))
                yield* page.goto(fixtureUrl(origin, `<iframe src="${outer}"></iframe>`), { waitUntil: "load" })
                const added = page.frames.waitFor((tree) => tree.children[0]?.children[0]?.children.length === 1).pipe(
                  Deadline.within("1 second")
                )
                const heard = (text: string) =>
                  ConsoleMessage.history(page).pipe(
                    Effect.map((history) => history.entries.filter((message) => message.text === text).length)
                  )
                const once = (text: string) =>
                  heard(text).pipe(
                    Effect.repeat({ until: (count) => count > 0, schedule: Schedule.spaced("10 millis") }),
                    Effect.andThen(heard(text)),
                    Deadline.within("1 second")
                  )
                for (const turn of [1, 2]) {
                  yield* page.goto(fixtureUrl(origin, "away"), { waitUntil: "load" })
                  assert.strictEqual(Option.getOrThrow(yield* page.back({ waitUntil: "load" }))._tag, "Restored")
                  yield* added
                  // Logged as the iframe is added, which the first restore does
                  if (turn === 1) assert.strictEqual(yield* once("inner false"), 1)
                }
                assert.strictEqual(yield* once("answered"), 1)
                assert.strictEqual(yield* heard("middle true"), 1)
                assert.strictEqual(yield* heard("inner true"), 1)
              }))
            }),
          timeout
        )

        it.effect(
          "reports what a frame a restored cross-site frame removed had logged in pageshow",
          () =>
            Effect.gen(function*() {
              const { crossSite, origin } = yield* site
              const child = fixtureUrl(
                crossSite,
                `<iframe id="in" srcdoc="<p>in</p>"></iframe><iframe id="hidden" srcdoc="<p>hidden</p>"></iframe><script>let n = 0;
              // Only as the restored page is left again
              onpagehide = () => {
                if (n !== 1) return
                const hidden = document.getElementById("hidden")
                hidden.contentWindow.console.log("hidden")
                hidden.remove()
              }
              onpageshow = event => {
                if (!event.persisted) return
                n++
                const added = document.createElement("iframe")
                document.body.append(added)
                added.contentWindow.console.log("added " + n)
                added.remove()
                const existing = document.getElementById("in")
                if (existing) {
                  existing.contentWindow.console.log("existing " + n)
                  existing.remove()
                }
                console.log("after " + n)
              }</script>`
              )
              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* SharedContext.newPage
                // A route keeps a session on the cached frame
                yield* page.route("https://unused.test/**", () => Route.fulfill(HttpServerResponse.text("unused")))
                yield* page.goto(fixtureUrl(origin, `<iframe src="${child}"></iframe>`), { waitUntil: "load" })
                const restore = Effect.fnUntraced(function*(nth: number) {
                  yield* page.goto(fixtureUrl(origin, `away ${nth}`), { waitUntil: "load" })
                  const after = yield* ConsoleMessage.next(page, { text: `after ${nth}` }).pipe(
                    Deadline.within("5 seconds")
                  )
                  assert.strictEqual(Option.getOrThrow(yield* page.back({ waitUntil: "load" }))._tag, "Restored")
                  yield* after
                  return (yield* ConsoleMessage.history(page)).entries.map((message) => message.text)
                })
                assert.deepStrictEqual(yield* restore(1), ["added 1", "existing 1", "after 1"])
                assert.deepStrictEqual(yield* restore(2), [
                  "added 1",
                  "existing 1",
                  "after 1",
                  "hidden",
                  "added 2",
                  "after 2"
                ])
              }))
            }),
          timeout
        )

        /** A script that logs `text` in the frame `frameExpression` gives, and removes that frame. */
        const logsAndRemoves = (frameExpression: string, text: string) =>
          `{ const gone = ${frameExpression}; gone.contentWindow.console.log(${text}); gone.remove() }`
        const added = `document.body.appendChild(document.createElement("iframe"))`

        /** Leaves the page and comes back, and reads the history once `last` has arrived. */
        const restoreAndRead = Effect.fnUntraced(function*(
          page: Page.Page,
          origin: string,
          nth: number,
          last: ReadonlyArray<string>
        ) {
          yield* page.goto(fixtureUrl(origin, `away ${nth}`), { waitUntil: "load" })
          const arrived = yield* Effect.forEach(
            last,
            (text) => ConsoleMessage.next(page, { text }).pipe(Deadline.within("5 seconds"))
          )
          assert.strictEqual(Option.getOrThrow(yield* page.back({ waitUntil: "load" }))._tag, "Restored")
          yield* Effect.all(arrived)
          return (yield* ConsoleMessage.history(page)).entries.map((message) => message.text).sort()
        })

        /** Logs, has a frame it adds and removes log, and logs again. */
        const logsAroundARemovedFrame = (who: string) => `console.log("${who} before")
          const frame = document.body.appendChild(document.createElement("iframe"))
          frame.contentWindow.console.log("${who} gone")
          frame.remove()
          console.log("${who} after")`

        const restoredMessages = Effect.fnUntraced(function*(shown: string) {
          const { origin } = yield* site
          const page = yield* SharedContext.newPage
          yield* page.goto(shown, { waitUntil: "load" })
          yield* page.goto(fixtureUrl(origin, "away"), { waitUntil: "load" })
          assert.strictEqual(Option.getOrThrow(yield* page.back({ waitUntil: "load" }))._tag, "Restored")
          return (yield* ConsoleMessage.history(page)).entries.map((message) => message.text)
        })

        it.effect(
          "reports what a restored page and a frame it adds log in pageshow in order",
          () =>
            Effect.gen(function*() {
              const { origin } = yield* site
              const shown = fixtureUrl(
                origin,
                `<body><script>onpageshow = (e) => {
                if (!e.persisted) return
                ${logsAroundARemovedFrame("main")}
              }</script>`
              )
              assert.deepStrictEqual(yield* Effect.scoped(restoredMessages(shown)), [
                "main before",
                "main gone",
                "main after"
              ])
            }),
          timeout
        )

        it.effect(
          "reports what a restored page and its frame logged in pagehide in order",
          () =>
            Effect.gen(function*() {
              const { origin } = yield* site
              const logging = (who: string) => `<body><script>onpagehide = () => {
              ${logsAroundARemovedFrame(who)}
            }</script>`
              const shown = fixtureUrl(
                origin,
                `<iframe src="${fixtureUrl(origin, logging("in"))}"></iframe>${logging("main")}`
              )
              assert.deepStrictEqual(yield* Effect.scoped(restoredMessages(shown)), [
                "main before",
                "main gone",
                "main after",
                "in before",
                "in gone",
                "in after"
              ])
            }),
          timeout
        )

        it.effect(
          "reports once what frames removed before Strider heard them logged around a restore",
          () =>
            Effect.gen(function*() {
              const { crossSite, origin } = yield* site
              const shows = fixtureUrl(
                crossSite,
                `<p>shows</p><script>let n = 0; onpageshow = event => { if (!event.persisted) return; n++;` +
                  logsAndRemoves(added, `"shown " + n`) +
                  `console.log("after " + n) }</script>`
              )
              const hides = fixtureUrl(
                origin,
                `<p>hides</p><script>let n = 0; onpagehide = () => { n++;` +
                  logsAndRemoves(added, `"hidden " + n`) +
                  `console.log("left " + n) }</script>`
              )
              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* SharedContext.newPage
                yield* page.goto(
                  fixtureUrl(origin, `<iframe src="${shows}"></iframe><iframe src="${hides}"></iframe>`),
                  {
                    waitUntil: "load"
                  }
                )
                const first = ["after 1", "hidden 1", "left 1", "shown 1"]
                assert.deepStrictEqual(yield* restoreAndRead(page, origin, 1, ["after 1", "left 1"]), first)
                assert.deepStrictEqual(
                  yield* restoreAndRead(page, origin, 2, ["after 2", "left 2"]),
                  [...first, "after 2", "hidden 2", "left 2", "shown 2"].sort()
                )
              }))
            }),
          timeout
        )

        it.effect("reports once what a restored page's workers logged and threw", () =>
          Effect.gen(function*() {
            const { crossSite, origin } = yield* site
            // Rejections, which stay with their worker, where a throw also reaches whatever started it
            const says = (name: string) =>
              `let n = 0; const say = () => { n++; console.log("${name} " + n); ` +
              `Promise.reject(new Error("${name} thrown " + n)) };`
            const blob = (source: string) => `URL.createObjectURL(new Blob([${JSON.stringify(source)}]))`
            // The page's worker starts one of its own
            const outer = says("outer") +
              `const inner = new Worker(${blob(says("inner") + "onmessage = say")});` +
              `onmessage = () => { say(); inner.postMessage("") }`
            const starts = (source: string) =>
              `<script>const worker = new Worker(${blob(source)});` +
              `onpageshow = () => worker.postMessage("")</script>`
            const child = fixtureUrl(crossSite, starts(says("framed") + "onmessage = say"))
            const names = ["framed", "inner", "outer"]
            const through = (nth: number, suffix: string) =>
              names.flatMap((name) => Array.from({ length: nth }, (_, i) => `${name}${suffix} ${i + 1}`)).sort()
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              for (const nth of [1, 2, 3]) {
                if (nth > 1) {
                  yield* page.goto(fixtureUrl(origin, `away ${nth}`), { waitUntil: "load" })
                }
                const logged = yield* Effect.forEach(
                  names,
                  (name) => ConsoleMessage.next(page, { text: `${name} ${nth}` }).pipe(Deadline.within("5 seconds"))
                )
                const threw = yield* Effect.forEach(
                  names,
                  (name) =>
                    UncaughtException.next(page, { message: `${name} thrown ${nth}` }).pipe(
                      Deadline.within("5 seconds")
                    )
                )
                if (nth === 1) {
                  yield* page.goto(fixtureUrl(origin, `${starts(outer)}<iframe src="${child}"></iframe>`), {
                    waitUntil: "load"
                  })
                } else {
                  assert.strictEqual(Option.getOrThrow(yield* page.back({ waitUntil: "load" }))._tag, "Restored")
                }
                yield* Effect.all(logged)
                yield* Effect.all(threw)
                assert.deepStrictEqual(
                  (yield* ConsoleMessage.history(page)).entries.map((message) => message.text).sort(),
                  through(nth, "")
                )
                assert.deepStrictEqual(
                  (yield* UncaughtException.history(page)).entries.map((entry) => entry.message).sort(),
                  through(nth, " thrown")
                )
              }
            }))
          }), timeout)

        it.effect(
          "reports once what a frame a cross-site frame removed in pagehide logged, with a route",
          () =>
            Effect.gen(function*() {
              const { crossSite, origin } = yield* site
              const child = fixtureUrl(
                crossSite,
                `<iframe id="f1" srcdoc="<p>1</p>"></iframe><iframe id="f2" srcdoc="<p>2</p>"></iframe>` +
                  `<script>let n = 0; onpagehide = () => { n++;` +
                  logsAndRemoves(`document.getElementById("f" + n)`, `"hidden " + n`) +
                  `console.log("left " + n) }</script>`
              )
              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* SharedContext.newPage
                // A route keeps a session on the cached frame
                yield* page.route("https://unused.test/**", () => Route.fulfill(HttpServerResponse.text("unused")))
                yield* page.goto(fixtureUrl(origin, `<iframe src="${child}"></iframe>`), { waitUntil: "load" })
                const first = ["hidden 1", "left 1"]
                assert.deepStrictEqual(yield* restoreAndRead(page, origin, 1, ["left 1"]), first)
                assert.deepStrictEqual(
                  yield* restoreAndRead(page, origin, 2, ["left 2"]),
                  [...first, "hidden 2", "left 2"]
                    .sort()
                )
              }))
            }),
          timeout
        )

        it.effect(
          "reports none of a released WebSocket route's own calls in a restored page's history",
          () =>
            Effect.gen(function*() {
              const { origin } = yield* site
              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* SharedContext.newPage
                const framed = fixtureUrl(
                  origin,
                  `<script>console.log("shown"); onpageshow = e => e.persisted && console.log("restored")</script>`
                )
                yield* Effect.scoped(Effect.andThen(
                  page.routeWebSocket("ws://unused.test/**", () => Effect.never, { implementation: "script" }),
                  page.goto(framed, { waitUntil: "load" })
                ))
                assert.deepStrictEqual(yield* restoreAndRead(page, origin, 1, ["restored"]), ["restored", "shown"])
              }))
            }),
          timeout
        )

        it.effect(
          "reports history changes across restored frames in the order pageshow made them",
          () =>
            Effect.gen(function*() {
              const { origin } = yield* site
              const inner = fixtureUrl(origin, "<p>inner</p>")
              const outer = fixtureUrl(origin, `<iframe src="${inner}"></iframe>`)
              const framed = fixtureUrl(
                origin,
                `<iframe src="${outer}"></iframe><script>addEventListener("pageshow", event => {` +
                  `if (!event.persisted) return;` +
                  `frames[0].frames[0].history.replaceState(null, "", "/first");` +
                  `frames[0].history.replaceState(null, "", "/second");` +
                  `frames[0].frames[0].history.replaceState(null, "", "/third");` +
                  `})</script>`
              )
              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* SharedContext.newPage
                yield* page.goto(framed, { waitUntil: "load" })
                yield* page.goto(fixtureUrl(origin, "away"), { waitUntil: "load" })
                assert.strictEqual(Option.getOrThrow(yield* page.back({ waitUntil: "load" }))._tag, "Restored")
                const history = yield* PageNavigation.history(page, { frames: "all" })
                assert.deepStrictEqual(
                  history.entries.filter((entry) => entry._tag === "SameDocument").map((entry) => entry.url),
                  [`${origin}/first`, `${origin}/second`, `${origin}/third`]
                )
              }))
            }),
          timeout
        )

        it.effect(
          "keeps a cross-site frame loading when its restored document reopens in pageshow",
          () =>
            Effect.gen(function*() {
              const { crossSite, origin } = yield* site
              const child = fixtureUrl(
                crossSite,
                `<p>first</p><script>onpageshow = e => {
                if (e.persisted) { document.open(); document.write("<p>second</p>") }
              }</script>`
              )
              const page = yield* SharedContext.newPage
              yield* page.goto(fixtureUrl(origin, `<iframe src="${child}"></iframe>`), { waitUntil: "load" })
              yield* page.goto(fixtureUrl(origin, "away"), { waitUntil: "load" })
              assert.strictEqual(Option.getOrThrow(yield* page.back())._tag, "Restored")
              const frame = yield* page.frameById((yield* page.frames).children[0]!.id)
              const ready = yield* frame.evaluateInMainWorld(() => document.readyState)
              assert.strictEqual(ready, "loading")
              const status = yield* frame.status
              assert.strictEqual(status._tag, "Attached")
              if (status._tag === "Attached") {
                assert.strictEqual(Option.getOrThrow(status.document).readiness, "loading")
              }
            }),
          timeout
        )
      }

      it.effect("shows the frame tree", () =>
        Effect.gen(function*() {
          const { crossSite, origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            const childUrl = fixtureUrl(crossSite, `<p>child</p>`)
            yield* page.goto(fixtureUrl(origin, `<iframe id="a" src="${childUrl}"></iframe>`))
            yield* page.frame(page.locator("#a")).locator("p").pipe(Expect.toHaveText("child"))
            const tree = yield* page.frames.waitFor((tree) =>
              tree.children.length === 1 && tree.children[0]!.url === childUrl
            )
            assert.strictEqual(tree.id, page.id)
            assert.include(tree.url, origin)
            // A cross-site iframe with an id and no name is named by its id where the backend reports it so
            assert.deepStrictEqual(
              tree.children[0]!.name,
              crossSiteFrameNamedById[name] ? Option.some("a") : Option.none()
            )
            yield* page.evaluateInMainWorld(() => document.getElementById("a")!.remove())
            yield* page.frames.waitFor((tree) => tree.children.length === 0)
          }))
        }), timeout)

      it.effect("shows each frame's name in the frame tree, as the backend reports it", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            // The page's own window.name, which survives a same-origin navigation, is no backend's to report
            yield* page.goto(fixtureUrl(origin, `<p>first</p>`))
            yield* page.locator("p").pipe(Expect.toHaveText("first"))
            yield* page.evaluateInMainWorld(() => {
              window.name = "top"
            })
            const named = fixtureUrl(origin, `<p>uno</p>`)
            const unnamed = fixtureUrl(origin, `<p>dos</p>`)
            const identified = fixtureUrl(origin, `<p>tres</p>`)
            yield* page.goto(
              fixtureUrl(
                origin,
                `<iframe name="uno" src="${named}"></iframe><iframe src="${unnamed}"></iframe>` +
                  `<iframe id="tres" src="${identified}"></iframe>`
              )
            )
            const unnamedFrame = page.frame(page.locator("iframe:not([name]):not([id])"))
            yield* unnamedFrame.locator("p").pipe(Expect.toHaveText("dos"))
            const before = yield* page.frames.waitFor((tree) =>
              tree.children.length === 3 && tree.children.every((frame) => frame.url !== "about:blank")
            )
            // A frame's window.name, set by its own script, before its next navigation
            const frame = yield* unnamedFrame.resolve
            yield* frame.evaluateInMainWorld(() => {
              window.name = "dos"
            })
            const next = fixtureUrl(origin, `<p>next</p>`)
            yield* frame.goto(next)
            const after = yield* page.frames.waitFor((tree) => tree.children[1]?.url === next)
            // An iframe is named by its element's name, or its id where it has none; Chromium follows its
            // window.name at each navigation, stock WebKit doesn't, and Firefox reports no names
            const source = frameNameSource[name]
            const reported = (value: string) => source === "none" ? Option.none() : Option.some(value)
            assert.deepStrictEqual({
              page: after.name,
              before: before.children.map((frame) => frame.name),
              after: after.children.map((frame) => frame.name)
            }, {
              page: Option.none(),
              before: [reported("uno"), Option.none(), reported("tres")],
              after: [reported("uno"), source === "window" ? Option.some("dos") : Option.none(), reported("tres")]
            })
          }))
        }), timeout)

      // ── Frame handles ──

      it.effect(
        "navigates a child frame, cross-site included, to each readiness, and reports it in its status",
        () =>
          Effect.gen(function*() {
            const { crossSite, origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(
                fixtureUrl(origin, `<iframe id="child" src="${fixtureUrl(origin, "<p>first</p>")}"></iframe>`)
              )
              yield* page.frame(page.locator("#child")).locator("p").pipe(Expect.toHaveText("first"))
              const frame = yield* page.frame(page.locator("#child")).resolve
              assert.notStrictEqual(frame.id, page.id)
              // The handle is on a frame of this page
              assert.strictEqual(frame.page.id, page.id)
              // Where a child frame's readiness isn't reported, a goto that waits for it is refused
              const readiness = yield* fullySupports("frames.readiness")
              let last: string = ""
              const targets = [
                ["commit", fixtureUrl(crossSite, "<p>committed</p>")],
                ["domContentLoaded", fixtureUrl(origin, "<p>parsed</p><img src=\"/pending-image\">")],
                ["load", fixtureUrl(crossSite, "<p>loaded</p>")]
              ] as const
              for (const [waitUntil, url] of targets) {
                if (!readiness && waitUntil !== "commit") {
                  const refused = reasonOf(yield* Effect.exit(frame.goto(url, { waitUntil })))
                  assert.deepInclude(refused?.reason as object, { _tag: "Unsupported", capability: "frames.readiness" })
                  continue
                }
                const navigation = yield* frame.goto(url, { waitUntil })
                last = url
                assert.strictEqual(navigation.url, url)
                const status = yield* frame.status
                assert.strictEqual(status._tag, "Attached")
                if (status._tag !== "Attached") {
                  return
                }
                assert.strictEqual(status.url, url)
                if (waitUntil !== "commit") {
                  assert.isTrue(Option.isSome(status.document))
                  assert.include(
                    waitUntil === "load" ? ["complete"] : ["interactive", "complete"],
                    Option.getOrThrow(status.document).readiness
                  )
                }
              }
              // The page's own document stays where it was, and its tree shows the frame's new URL
              assert.include(yield* page.url, origin)
              yield* page.frames.waitFor((tree) => tree.children[0]?.url === last)
              if (!readiness) {
                return
              }
              // Waiting on the status is the frame's load-state wait
              yield* frame.status.waitFor((status) =>
                status._tag === "Attached" && Option.isSome(status.document) &&
                status.document.value.readiness === "complete"
              )
            }))
          }),
        timeout
      )

      it.effect(
        "fails a frame's goto when the frame detaches mid-navigation, and its status says so",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(
                fixtureUrl(origin, `<iframe id="child" src="${fixtureUrl(origin, "<p>first</p>")}"></iframe>`)
              )
              yield* page.frame(page.locator("#child")).locator("p").pipe(Expect.toHaveText("first"))
              const frame = yield* page.frame(page.locator("#child")).resolve
              // The image never finishes, so the frame's document never loads until it goes away; where a child
              // frame's readiness isn't reported, no goto can wait for it, and only the detach is checked
              const readiness = yield* fullySupports("frames.readiness")
              const pending = readiness
                ? Option.some(
                  yield* frame.goto(
                    fixtureUrl(origin, "<p>pending</p><img src=\"/pending-image\">"),
                    { waitUntil: "load" }
                  ).pipe(Effect.forkScoped)
                )
                : Option.none()
              if (readiness) {
                yield* page.frame(page.locator("#child")).locator("p").pipe(Expect.toHaveText("pending"))
              }
              yield* page.evaluateInMainWorld(() => document.getElementById("child")!.remove())
              if (Option.isSome(pending)) {
                const failed = reasonOf(yield* Fiber.await(pending.value))
                assert.strictEqual(failed?._tag, "TargetGone")
                assert.strictEqual(failed?.reason?._tag, "FrameDetached")
              }
              yield* frame.status.waitFor((status) => status._tag === "Detached")
              const after = reasonOf(
                yield* Effect.exit(frame.evaluateInMainWorld(() => 1))
              )
              assert.strictEqual(after?._tag, "TargetGone")
              assert.strictEqual(after?.reason?._tag, "FrameDetached")
            }))
          }),
        timeout
      )

      it.effect(
        "fails a running frame evaluation with its realm's end when the frame navigates, and FrameDetached when it is removed",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(
                fixtureUrl(origin, `<iframe id="child" src="${fixtureUrl(origin, "<p>ready</p>")}"></iframe>`)
              )
              const locator = page.frame(page.locator("#child"))
              yield* locator.locator("p").pipe(Expect.toHaveText("ready"))
              const frame = yield* locator.resolve
              // A navigation replaces the frame's document: the evaluation ends with its realm, the frame lives on
              const replaced = yield* frame.evaluateInMainWorld(() => {
                document.querySelector("p")!.textContent = "waiting"
                return new Promise<void>(() => {})
              }).pipe(Effect.forkScoped)
              yield* locator.locator("p").pipe(Expect.toHaveText("waiting"))
              yield* page.evaluateInMainWorld((url: string) => {
                ;(document.getElementById("child") as HTMLIFrameElement).src = url
              }, fixtureUrl(origin, "<p>ready</p>"))
              const ended = reasonOf(yield* Fiber.await(replaced))
              assert.strictEqual(ended?._tag, "TargetGone")
              assert.notStrictEqual(ended?.reason?._tag, "FrameDetached")
              assert.strictEqual(
                (ended as unknown as { readonly target: { readonly _tag: string } }).target._tag,
                "Realm"
              )
              assert.strictEqual((yield* frame.status)._tag, "Attached")
              yield* locator.locator("p").pipe(Expect.toHaveText("ready"))
              const pending = yield* frame.evaluateInMainWorld(() => {
                document.querySelector("p")!.textContent = "running"
                return new Promise<void>(() => {})
              }).pipe(Effect.forkScoped)
              yield* locator.locator("p").pipe(Expect.toHaveText("running"))
              // Both evaluations share a realm; neither consumes the other's detach evidence.
              const concurrent = yield* frame.evaluateInMainWorld(() => {
                document.querySelector("p")!.setAttribute("data-second", "running")
                return new Promise<void>(() => {})
              }).pipe(Effect.forkScoped)
              yield* locator.locator("p").pipe(Expect.toHaveAttribute("data-second", "running"))
              yield* page.evaluateInMainWorld(() => document.getElementById("child")!.remove())
              for (const evaluation of [pending, concurrent]) {
                const failed = reasonOf(yield* Fiber.await(evaluation))
                assert.strictEqual(failed?._tag, "TargetGone")
                assert.strictEqual(failed?.reason?._tag, "FrameDetached")
                assert.deepInclude(failed as object, { target: { _tag: "Frame", id: frame.id } })
              }
            }))
          }),
        timeout
      )

      it.effect(
        "evaluates in a frame's own realms, holds a handle there, and finds its frames by id",
        () =>
          Effect.gen(function*() {
            const { crossSite, origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const inner = fixtureUrl(crossSite, "<p>inner</p><script>window.innerGlobal = \"inner\"</script>")
              // The iframe sits in a closed shadow root, where no locator reaches it
              yield* page.goto(fixtureUrl(
                origin,
                `<script>window.outerGlobal = 'outer'</script><div id="host"></div><script>document.getElementById("host").attachShadow({ mode: "closed" }).innerHTML = '<iframe src="${inner}"></iframe>'</script>`
              ))
              const tree = yield* page.frames.waitFor((tree) =>
                tree.children.length === 1 && tree.children[0]!.url === inner
              )
              const frame = yield* page.frameById(tree.children[0]!.id)
              assert.strictEqual(frame.id, tree.children[0]!.id)
              assert.strictEqual(frame.page.id, page.id)
              // A frame handle has no locators: its document is read by evaluation, once it has loaded
              yield* frame.evaluateInMainWorld(() =>
                new Promise<void>((resolve) => {
                  if (document.readyState === "complete") {
                    resolve()
                  } else addEventListener("load", () => resolve())
                })
              )
              // The main world sees the frame's own globals, not its parent's
              assert.deepStrictEqual(
                yield* frame.evaluateInMainWorld(() => [
                  Reflect.get(window, "innerGlobal"),
                  Reflect.get(window, "outerGlobal") ?? null,
                  location.href
                ]),
                ["inner", null, inner]
              )
              if (yield* supports("isolatedWorlds")) {
                assert.strictEqual(
                  yield* frame.evaluate(() => Reflect.get(window, "innerGlobal") ?? null),
                  null
                )
                assert.strictEqual(
                  yield* frame.evaluate(() => document.querySelector("p")!.textContent),
                  "inner"
                )
              }
              // A handle is in the isolated world, as the page's are: refused where there is none
              if (yield* supports("isolatedWorlds")) {
                const handle = yield* frame.evaluateHandle(() => ({ where: location.origin }))
                assert.deepStrictEqual(yield* handle.read, { where: crossSite })
              } else {
                const refused = reasonOf(
                  yield* Effect.exit(frame.evaluateHandle(() => location.origin))
                )
                assert.deepInclude(refused?.reason as object, { _tag: "Unsupported", capability: "isolatedWorlds" })
              }
              // The root's id gives the page's own frame
              const root = yield* page.frameById(page.id)
              assert.strictEqual(yield* root.evaluateInMainWorld(() => Reflect.get(window, "outerGlobal")), "outer")
              // An id the page has no frame for fails
              const unknown = reasonOf(yield* Effect.exit(page.frameById("no-such-frame" as typeof page.id)))
              assert.isDefined(unknown)
            }))
          }),
        timeout
      )

      it.effect("gives a popup's top frame before its first document commits", () =>
        Effect.gen(function*() {
          // Stock WebKit reports a popup as the browser's page, not its opener's, so there is no popup to read
          if (!(yield* supports("popups.opener"))) {
            return
          }
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const context = yield* Browser.newContext()
            const page = yield* context.newPage
            yield* page.goto(fixtureUrl(origin, `<a target="_blank" href="${origin}/slow-page">Open popup</a>`))
            // With `url`, the popup is given once its first load has started. Firefox can drop a `goto` sent
            // before then for that load
            const opened = yield* Popup.next(page, { url: `${origin}/slow-page` })
            yield* page.getByRole("link", { name: "Open popup" }).click()
            const popup = yield* opened
            const top = yield* popup.frameById(popup.id)
            // The frame is attached from the start, and without a document until one commits, where the browser
            // commits none before the server answers
            const status = yield* top.status
            assert.strictEqual(status._tag, "Attached")
            if (status._tag === "Attached" && Option.isNone(status.document)) {
              // An evaluation waits for the first document
              assert.strictEqual(
                yield* top.evaluate(() => document.title),
                "Slow"
              )
            }
            yield* top.goto(fixtureUrl(origin, "<title>Arrived</title>"), { waitUntil: "load" })
            assert.strictEqual(yield* top.evaluate(() => document.title), "Arrived")
            const arrived = yield* top.status
            assert.isTrue(arrived._tag === "Attached" && Option.isSome(arrived.document))
          }))
        }), timeout)

      it.effect(
        "resolves a frame locator to the frame its iframe holds now, and an old handle reports it detached",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(
                fixtureUrl(origin, `<iframe id="child" src="${fixtureUrl(origin, "<p>old</p>")}"></iframe>`)
              )
              const locator = page.frame(page.locator("#child"))
              yield* locator.locator("p").pipe(Expect.toHaveText("old"))
              const old = yield* locator.resolve
              assert.strictEqual((yield* old.status)._tag, "Attached")
              yield* page.evaluateInMainWorld((url: string) => {
                const replacement = document.createElement("iframe")
                replacement.id = "child"
                replacement.src = url
                document.getElementById("child")!.replaceWith(replacement)
              }, fixtureUrl(origin, "<p>new</p>"))
              yield* old.status.waitFor((status) => status._tag === "Detached")
              yield* locator.locator("p").pipe(Expect.toHaveText("new"))
              const current = yield* locator.resolve
              assert.notStrictEqual(current.id, old.id)
              assert.strictEqual(
                yield* current.evaluateInMainWorld(() => document.querySelector("p")!.textContent),
                "new"
              )
            }))
          }),
        timeout
      )

      it.effect(
        "setInputFiles finds a file input in a form with controls named for tree members",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* SharedContext.newPage
            yield* page.goto(
              fixtureUrl(
                origin,
                "<form><input name=\"previousElementSibling\"><input name=\"children\"><input name=\"shadowRoot\">" +
                  "<input type=\"file\"></form>"
              ),
              {
                waitUntil: "load"
              }
            )
            yield* page.locator("input[type=\"file\"]").setInputFiles(FileInput.local(import.meta.filename))
            assert.strictEqual(
              yield* page.evaluateInMainWorld(() =>
                document.querySelector<HTMLInputElement>("input[type=\"file\"]")!.files![0]!.name
              ),
              "contents.ts"
            )
          }),
        timeout
      )

      it.effect(
        "setInputFiles does not report a same-document input as adopted when the page replaces Node",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(origin, "<input type=\"file\">"), { waitUntil: "load" })
            yield* page.evaluateInMainWorld(() => {
              Object.defineProperty(window, "Node", { value: function PageNode() {}, configurable: true })
            })
            const upload = page.locator("input").setInputFiles(FileInput.local(import.meta.filename)).pipe(
              Effect.result
            )
            const replaced = yield* upload
            yield* page.evaluateInMainWorld(() => {
              Object.defineProperty(window, "Node", { value: null, configurable: true })
            })
            const unavailable = yield* upload
            const supported = yield* fullySupports("upload.replacedNode")
            for (const result of [replaced, unavailable]) {
              if (supported) {
                assert.strictEqual(result._tag, "Success")
              } else {
                assert.strictEqual(result._tag, "Failure")
                if (result._tag === "Failure") {
                  assert.deepInclude((result.failure as { readonly reason: unknown }).reason, {
                    _tag: "Unsupported",
                    capability: "upload.replacedNode"
                  })
                }
              }
            }
          }),
        timeout
      )

      it.effect(
        "resolves an adopted iframe or reports the documented contentFrame refusal",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(origin, "<iframe></iframe>"), { waitUntil: "load" })
            yield* page.evaluateInMainWorld(() => {
              const child = document.querySelector("iframe")!.contentDocument!.createElement("iframe")
              child.id = "child"
              child.srcdoc = "<p>inside</p>"
              document.body.append(document.adoptNode(child))
            })
            const frame = page.frame(page.locator("#child"))
            if (yield* fullySupports("frames.contentFrame")) {
              yield* frame.locator("p").pipe(Expect.toHaveText("inside"))
            } else {
              const error = yield* Effect.flip(frame.resolve)
              assert.deepInclude((error as { readonly reason: unknown }).reason, {
                _tag: "Unsupported",
                capability: "frames.contentFrame"
              })
            }
          }),
        timeout
      )

      // Stock WebKit refuses history traversal. Firefox answers the command after 1 s whether the page has loaded or not
      if (name !== "WebKit") {
        it.effect(
          "back() waits for an earlier page whose server is slow to answer",
          () =>
            Effect.scoped(Effect.gen(function*() {
              const { hold, origin, served } = yield* site
              const page = yield* SharedContext.newPage
              const path = "/no-store?html=first"
              yield* page.goto(`${origin}${path}`, { waitUntil: "load" })
              // Chromium keeps a `cache-control: no-store` page in the back/forward cache unless the page has also
              // fetched a `no-store` response from script
              yield* page.evaluateInMainWorld(() => fetch("/no-store").then((response) => response.text()))
              yield* page.goto(fixtureUrl(origin, "second"), { waitUntil: "load" })
              const answer = yield* hold(path)
              const back = yield* Effect.forkChild(page.back())
              yield* Effect.sleep("1500 millis")
              assert.strictEqual(
                served.filter((request) => request.path === path).length,
                2,
                "back() must ask the server for the earlier page again, not restore it"
              )
              assert.strictEqual(back.pollUnsafe(), undefined, "back() must still be waiting for the server's answer")
              yield* answer
              const navigation = Option.getOrThrow(yield* Fiber.join(back))
              assert.strictEqual(navigation._tag, "Committed")
              assert.strictEqual(yield* page.url, `${origin}${path}`)
            })),
          timeout
        )
      }

      // Stock WebKit refuses history traversal
      if (name !== "WebKit") {
        it.effect(
          "back() restores an earlier page though beforeunload calls replaceState",
          () =>
            Effect.scoped(Effect.gen(function*() {
              const { origin } = yield* site
              const page = yield* SharedContext.newPage
              yield* page.goto(fixtureUrl(origin, "first"), { waitUntil: "load" })
              yield* leaveFromPage(
                page,
                fixtureUrl(origin, "<script>onbeforeunload = () => { history.replaceState({ y: 1 }, '') }</script>")
              )
              const navigation = Option.getOrThrow(yield* page.back())
              assert.strictEqual(navigation._tag, "Restored")
              assert.strictEqual(yield* page.url, fixtureUrl(origin, "first"))
              yield* page.locator("body").pipe(Expect.toHaveText("first"))
            })),
          timeout
        )
      }

      // Firefox announces the original URL on a restore, before redirects and the page's own history updates.
      if (name === "Firefox") {
        it.effect(
          "recognizes a restore after a redirect when pageshow replaces the URL",
          () =>
            Effect.scoped(Effect.gen(function*() {
              const { origin } = yield* site
              const page = yield* SharedContext.newPage
              const first = fixtureUrl(
                origin,
                "<script>addEventListener(\"pageshow\", e => { if (e.persisted) history.replaceState(null, \"\", \"/after\") })</script>"
              )
              yield* page.goto(`${origin}/redirect-to?to=${encodeURIComponent(first)}`, { waitUntil: "load" })
              yield* leaveFromPage(page, fixtureUrl(origin, "second"))
              const navigation = Option.getOrThrow(yield* page.back())
              assert.strictEqual(yield* page.url, `${origin}/after`)
              assert.strictEqual(navigation._tag, "Restored")
            })),
          timeout
        )

        it.effect(
          "back() ignores a late replaceState on the departing page before its prompt is dismissed",
          () =>
            Effect.scoped(Effect.gen(function*() {
              const { origin } = yield* site
              const page = yield* SharedContext.newPage
              yield* page.goto(`${origin}/no-store?html=first`, { waitUntil: "load" })
              yield* page.goto(
                fixtureUrl(origin, "<button onclick=\"onbeforeunload=e=>e.preventDefault()\">Edit</button>"),
                { waitUntil: "load" }
              )
              yield* page.getByRole("button", { name: "Edit" }).click()
              const staying = yield* Dialog.handle(page, Dialog.dismissAll)
              // Finish the current task after Firefox stops polling the history index, before it can run the traversal.
              yield* page.evaluateInMainWorld(() => {
                setTimeout(() => {
                  const end = performance.now() + 1800
                  while (performance.now() < end) {
                    // Keep the page busy.
                  }
                  history.replaceState(null, "", "/edited")
                }, 0)
              })
              const result = yield* Effect.exit(page.back().pipe(Deadline.within("5 seconds")))
              yield* staying.handled.waitFor((count) => count === 1).pipe(Deadline.within("2 seconds"))
              assert.strictEqual(yield* page.url, `${origin}/edited`)
              assert(Exit.isFailure(result), `expected NavigationCanceled, got ${result}`)
              const canceled = yield* Effect.flip(result)
              assert(Page.isPageError(canceled) && canceled.reason._tag === "NavigationCanceled", String(canceled))
            })),
          timeout
        )

        it.effect(
          "back() waits for its own prompt when a concurrent close is refused",
          () =>
            Effect.scoped(Effect.gen(function*() {
              const { origin } = yield* site
              const page = yield* SharedContext.newPage
              const first = `${origin}/no-store?html=first`
              yield* page.goto(first, { waitUntil: "load" })
              yield* page.goto(
                fixtureUrl(origin, "<button onclick=\"onbeforeunload=e=>e.preventDefault()\">Edit</button>"),
                { waitUntil: "load" }
              )
              yield* page.getByRole("button", { name: "Edit" }).click()
              const opened = yield* Deferred.make<void>()
              let prompts = 0
              yield* Dialog.handle(page, (dialog) =>
                Effect.gen(function*() {
                  if (++prompts > 1) {
                    return yield* Dialog.acceptAll(dialog)
                  }
                  yield* Deferred.succeed(opened, undefined)
                  // Keep the close prompt open while Firefox receives the traversal command.
                  yield* Effect.sleep("500 millis")
                  return yield* Dialog.dismissAll(dialog)
                }))
              const close = yield* Effect.forkChild(page.close({ runBeforeUnload: true }).pipe(Effect.flip))
              yield* Deferred.await(opened).pipe(Deadline.within("3 seconds"))
              const back = yield* Effect.exit(page.back().pipe(Deadline.within("5 seconds")))
              const canceled = yield* Fiber.join(close)
              assert(Page.isPageError(canceled) && canceled.reason._tag === "CloseCanceled", String(canceled))
              assert.strictEqual(prompts, 2)
              const navigation = Option.getOrThrow(yield* back)
              assert.strictEqual(navigation.url, first)
            })),
          timeout
        )

        it.effect(
          "back() fails as canceled when its beforeunload prompt is dismissed",
          () =>
            Effect.scoped(Effect.gen(function*() {
              const { origin } = yield* site
              const page = yield* SharedContext.newPage
              yield* page.goto(fixtureUrl(origin, "first"), { waitUntil: "load" })
              yield* page.goto(
                fixtureUrl(
                  origin,
                  "<button onclick=\"window.addEventListener('beforeunload', e => e.preventDefault())\">Edit</button>"
                ),
                { waitUntil: "load" }
              )
              yield* page.getByRole("button", { name: "Edit" }).click()
              yield* Effect.scoped(Effect.gen(function*() {
                const staying = yield* Dialog.handle(page, Dialog.dismissAll)
                const canceled = yield* page.back().pipe(Deadline.within("5 seconds"), Effect.flip)
                assert(Page.isPageError(canceled) && canceled.reason._tag === "NavigationCanceled", String(canceled))
                assert.strictEqual(canceled.reason.why, "beforeunload")
                yield* staying.handled.waitFor((count) => count === 1).pipe(Deadline.within("2 seconds"))
              }))
              // The refused traversal leaves the next one to go ahead
              yield* Dialog.handle(page, Dialog.acceptAll)
              const back = Option.getOrThrow(yield* page.back())
              assert.strictEqual(back.url, fixtureUrl(origin, "first"))
            })),
          timeout
        )
      }
    })
  })
