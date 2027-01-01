/**
 * The fourth slice: interacting and asserting, through the public API on every backend's layer.
 * Call site 1 up to its storage state, every action, the guard on the first trusted event, held input released
 * with its scope, every read and matcher, the keyboard and the mouse, and two pages of one context.
 */
import { assert, describe, layer } from "@effect/vitest"
import {
  Browser,
  Capability,
  Condition,
  Deadline,
  Dialog,
  Expect,
  FileChooser,
  FileInput,
  FilePath,
  Keyboard,
  Locator,
  Mouse,
  Operation,
  type Page,
  Popup,
  Route,
  type UserContext
} from "@usestrider/browser"
import { Protocol } from "@usestrider/browser/protocol"
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import type * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import * as Result from "effect/Result"
import * as Schedule from "effect/Schedule"
import * as Scope from "effect/Scope"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import * as Adapter from "../../../src/internal/adapter.ts"
import * as BoundedAdapter from "../../../src/internal/boundedAdapter.ts"
import * as BrowserClock from "../../../src/internal/browserClock.ts"
import { folderWatchScript } from "../../../src/internal/cdpAdapter/input.ts"
import * as Engine from "../../../src/internal/engine.ts"
import { LocatorImpl } from "../../../src/internal/locator.ts"
import * as InternalOperation from "../../../src/internal/operation.ts"
import * as Reason from "../../../src/Reason.ts"
import { pngRegion } from "../../pngRegion.ts"
import { site } from "../adapter/harness.ts"
import { type LinkGeometry, wrappedLinkHtml, wrappedLinks } from "../wrappedLinks.ts"
import { fullySupports, listboxOptionsVisible, pointerQuantization, supports } from "./capabilities.ts"
import * as SharedContext from "./sharedContext.ts"
import { newPage } from "./sharedContext.ts"

const timeout = 60_000

const fixtureUrl = (origin: string, html: string) => `${origin}/fixture?html=${encodeURIComponent(html)}`

const fixture = Effect.fnUntraced(function*(html: (origin: string) => string) {
  const served = yield* site
  return { url: fixtureUrl(served.origin, html(served.origin)), origin: served.origin }
})

/** The failure of an input action whose target didn't keep the focus, before anything was sent. */
const isFocusMiss = (failure: unknown) =>
  Locator.isLocatorError(failure) && failure.reason._tag === "WrongElement" &&
  failure.reason.expected === "the focus on the element"

/** The failure of a fill whose editing command inserted nothing. */
const isUninserted = (failure: unknown) =>
  Locator.isLocatorError(failure) && failure.reason._tag === "BackendFailure" &&
  failure.reason.method === "insertText"

/** The failure of an empty fill whose key deleted nothing. */
const isUndeleted = (failure: unknown) =>
  Locator.isLocatorError(failure) && failure.reason._tag === "BackendFailure" && failure.reason.method === "input"

const replacesOnFocus = `onfocus="queueMicrotask(() => {
  const next = this.cloneNode(true); next.removeAttribute('onfocus'); this.replaceWith(next) })"`

/** An element whose text a script writes, for asserting what happened. */
const out = `<p id="out">nothing yet</p>`
const say = (text: string) => `document.getElementById('out').textContent = ${text}`
/** Writes the target and coordinates of the page's pointerdown into `#out`, keeping the click from navigating. */
const recordsClick =
  `<script>document.addEventListener("pointerdown",e=>document.getElementById("out").textContent=JSON.stringify({target:e.target.id,x:e.clientX,y:e.clientY}));document.addEventListener("click",e=>e.preventDefault())</script>`

/** Observe the real engine boundary, counting rendering callbacks only while a check is in progress. */
const observeChecks = Effect.fnUntraced(function*(locator: LocatorImpl, notifyFocus = false) {
  const adapter = locator.owner.runtime.model.adapter
  const original = adapter.evaluate
  const rounds: Array<{
    request: Extract<Engine.Request, { op: "act" }>
    response: Engine.Response
    frames: number
  }> = []
  const measured = `async function(request) {
    let frames = 0;
    let handle;
    const focus = HTMLElement.prototype.focus;
    // Inject missing focus notifications after native focus; insertion remains native.
    if (${notifyFocus}) HTMLElement.prototype.focus = function(options) {
      focus.call(this, options);
      if (this.hasAttribute("onfocus")) this.dispatchEvent(new FocusEvent("focus"));
    };
    const tick = () => { frames++; handle = requestAnimationFrame(tick); };
    handle = requestAnimationFrame(tick);
    try {
      const result = JSON.parse(await (${Engine.run})(request));
      result.__testFrames = frames;
      return JSON.stringify(result);
    } finally {
      cancelAnimationFrame(handle);
      HTMLElement.prototype.focus = focus;
    }
  }`
  const evaluate: typeof original = (realm, call) =>
    Effect.suspend(() => {
      const argument = call.arguments[0]
      const request = call.functionDeclaration === Engine.run && argument?._tag === "Value" &&
          argument.value.type === "string"
        ? JSON.parse(argument.value.value) as Engine.Request
        : undefined
      if (request?.op !== "act") return original(realm, call)
      return original(realm, { ...call, functionDeclaration: measured }).pipe(Effect.tap((result) =>
        Effect.sync(() => {
          assert(result._tag === "Value" && result.value.type === "string")
          const response = JSON.parse(result.value.value) as Engine.Response & { __testFrames: number }
          rounds.push({ request, response, frames: response.__testFrames })
        })
      ))
    })
  yield* Effect.acquireRelease(
    Effect.sync(() => Object.assign(adapter, { evaluate })),
    () =>
      Effect.sync(() => {
        Object.assign(adapter, { evaluate: original })
      })
  )
  return rounds
})

/** Observe a checked action's real page reply, without making browser latency part of the assertion. */
const checkedReadiness = Effect.fnUntraced(function*(locator: Locator.Locator, applying = false) {
  assert(locator instanceof LocatorImpl)
  const adapter = locator.owner.runtime.model.adapter
  const original = adapter.evaluate
  const observed = yield* Deferred.make<{ response: Engine.Response; record: InternalOperation.Record }>()
  const evaluate: typeof original = (realm, call) =>
    original(realm, call).pipe(Effect.tap((result) =>
      Effect.gen(function*() {
        const argument = call.arguments[0]
        if (
          call.functionDeclaration !== Engine.run || argument?._tag !== "Value" || argument.value.type !== "string"
        ) return
        const request = JSON.parse(argument.value.value) as Engine.Request
        if (request.op !== "act" || (applying && !request.apply)) return
        assert(result._tag === "Value" && result.value.type === "string")
        const response = JSON.parse(result.value.value) as Engine.Response
        // Transient non-readiness remains the running action's concern. Ready/Final are negative controls:
        // an unfixed action must fail this assertion rather than wait forever for Disabled.
        if (response._tag === "NotReady" && !response.history.some((reason) => reason._tag === "Disabled")) return
        yield* Deferred.succeed(observed, { response, record: yield* InternalOperation.record })
      })
    ))
  yield* Effect.acquireRelease(
    Effect.sync(() => Object.assign(adapter, { evaluate })),
    () =>
      Effect.sync(() => {
        Object.assign(adapter, { evaluate: original })
      })
  )
  return Deferred.await(observed)
})

const awaitDisabled = Effect.fnUntraced(function*<E>(
  running: Fiber.Fiber<void, E>,
  observation: Effect.Effect<{ response: Engine.Response; record: InternalOperation.Record }>
) {
  const { response, record } = yield* observation.pipe(Effect.raceFirst(
    Fiber.await(running).pipe(
      Effect.flatMap((exit) =>
        Effect.die(new Error(`Checked action finished before Disabled was observed: ${JSON.stringify(exit)}`))
      )
    )
  ))
  assert(response._tag === "NotReady", JSON.stringify(response))
  assert.strictEqual(response.reason._tag, "Disabled")
  assert(response.history.some((reason) => reason._tag === "Disabled"))
  assert.strictEqual(record.diagnostics().dispatch._tag, "NotSent")
  return record
})

const observesDisabled = Effect.fnUntraced(function*<E, R>(
  locator: Locator.Locator,
  action: Effect.Effect<void, E, R>
) {
  const observation = yield* checkedReadiness(locator)
  const running = yield* action.pipe(Effect.forkScoped)
  const record = yield* awaitDisabled(running, observation)
  yield* Fiber.interrupt(running)
  assert.strictEqual(record.diagnostics().dispatch._tag, "NotSent")
})

/**
 * Checks a delivered pointer coordinate against the one requested, by how the backend places fractional points:
 * rounding lands within half a pixel, and truncation lands up to a pixel above, never below.
 */
const assertQuantized = (
  name: "Chromium" | "Firefox" | "WebKit",
  delivered: number,
  requested: number,
  detail: string
) => {
  const error = delivered - requested
  if (pointerQuantization[name] === "truncate") {
    assert.isAbove(error, -1, detail)
    assert.isAtMost(error, 0, detail)
  } else assert.isAtMost(Math.abs(error), 0.5, detail)
}

export const interaction = (name: "Chromium" | "Firefox" | "WebKit", backend: Layer.Layer<Browser.Browser, unknown>) =>
  describe(`${name} interaction`, () => {
    layer(SharedContext.layer(backend), { excludeTestServices: true, timeout })((suite) => {
      const it = SharedContext.guard(suite)

      it.effect(
        "selectText selects control values and DOM contents without editing",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<input id="input" value="Ada Lovelace"><textarea id="area">two lines</textarea><div id="editable" contenteditable>nested <b>text</b></div><p id="plain" tabindex="0">plain <b>text</b></p><p id="unfocusable">unfocusable text</p>`
            )
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            for (
              const [id, text] of [["input", "Ada Lovelace"], ["area", "two lines"], ["editable", "nested text"], [
                "plain",
                "plain text"
              ]] as const
            ) {
              const target = page.locator(`#${id}`)
              yield* target.selectText()
              const selected = yield* page.evaluateInMainWorld((id: string) => {
                const element = document.getElementById(id)!
                if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
                  return element.value.slice(element.selectionStart ?? 0, element.selectionEnd ?? 0)
                }
                return element.ownerDocument.getSelection()?.toString() ?? ""
              }, id)
              assert.strictEqual(selected, text)
              assert.isTrue(yield* page.evaluateInMainWorld((id: string) => document.activeElement?.id === id, id))
            }
            yield* page.locator("#unfocusable").selectText()
            assert.strictEqual(yield* page.evaluateInMainWorld(() => getSelection()?.toString()), "unfocusable text")
            assert.isFalse(
              yield* page.evaluateInMainWorld(() => document.activeElement?.id === "unfocusable")
            )
            assert.strictEqual(yield* page.locator("#input").readValue, "Ada Lovelace")
          })),
        timeout
      )

      it.effect(
        "selectText selects email values without relying on selection offsets",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() => `<input type="email" value="ada@example.com">`)
            const page = yield* newPage
            yield* page.goto(url)
            const email = page.locator("input")
            yield* email.selectText()
            assert.strictEqual(yield* email.readValue, "ada@example.com")
            yield* email.press("Backspace")
            assert.strictEqual(yield* email.readValue, "")
          })),
        timeout
      )

      it.effect(
        "selectText follows associated labels and preserves interactive targets",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<label id="explicit" for="field"><span id="nested">Name</span><button id="button"><span id="buttonText">button text</span></button></label><input id="field" value="hello"><label id="implicit">Other<input id="other" value="world"></label><label id="unassociated">own text</label>`
            )
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            for (
              const [label, control] of [["explicit", "field"], ["nested", "field"], ["implicit", "other"]] as const
            ) {
              yield* page.locator(`#${label}`).selectText({ trial: true })
              assert.isFalse(
                yield* page.evaluateInMainWorld((id: string) => document.activeElement?.id === id, control)
              )
              yield* page.locator(`#${label}`).selectText()
              assert.deepStrictEqual(
                yield* page.evaluateInMainWorld((id: string) => {
                  const input = document.getElementById(id) as HTMLInputElement
                  const result = [document.activeElement?.id, input.selectionStart, input.selectionEnd]
                  input.blur()
                  input.setSelectionRange(0, 0)
                  return result
                }, control),
                [control, 0, 5]
              )
            }
            yield* page.locator("#buttonText").selectText()
            assert.deepStrictEqual(
              yield* page.evaluateInMainWorld(() => [document.activeElement?.id, getSelection()?.toString()]),
              ["button", "button text"]
            )
            yield* page.locator("#unassociated").selectText()
            assert.strictEqual(yield* page.evaluateInMainWorld(() => getSelection()?.toString()), "own text")
          })),
        timeout
      )

      it.effect(
        "selectText uses native number selection and accepts inputs without selectable text",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<input id="number" type="number" value="42"><input id="checkbox" type="checkbox" checked>`
            )
            const page = yield* newPage
            yield* page.goto(url)
            const number = page.locator("#number")
            yield* number.selectText()
            yield* number.press("Backspace")
            assert.strictEqual(yield* number.readValue, "")
            yield* number.press("7")
            assert.strictEqual(yield* number.readValue, "7")
            yield* page.locator("#checkbox").selectText({ trial: true })
            assert.isTrue(yield* page.evaluateInMainWorld(() => document.activeElement?.id === "number"))
            yield* page.locator("#checkbox").selectText()
            assert.deepStrictEqual(
              yield* page.evaluateInMainWorld(() => {
                const input = document.getElementById("checkbox") as HTMLInputElement
                return [document.activeElement?.id, input.checked, input.selectionStart, input.selectionEnd]
              }),
              ["checkbox", true, null, null]
            )
          })),
        timeout
      )

      it.effect(
        "selectText checks the matched label visibility before retargeting",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<label id="hiddenLabel" for="visible" style="display:none">Hidden</label><input id="visible" value="hello"><label id="visibleLabel" for="hidden">Visible</label><input id="hidden" value="world" style="display:none">`
            )
            const page = yield* newPage
            yield* page.goto(url)
            const hiddenLabel = page.locator("#hiddenLabel")
            const error = yield* hiddenLabel.selectText({ trial: true }).pipe(
              Deadline.within("150 millis"),
              Effect.flip
            )
            assert(Deadline.isTimeout(error))
            yield* hiddenLabel.selectText({ checks: { visible: false } })
            assert.isTrue(yield* page.evaluateInMainWorld(() => document.activeElement?.id === "visible"))
            yield* page.locator("#visibleLabel").selectText()
            assert.deepStrictEqual(
              yield* page.evaluateInMainWorld(() => {
                const input = document.getElementById("hidden") as HTMLInputElement
                return [input.selectionStart, input.selectionEnd]
              }),
              [0, 5]
            )
          })),
        timeout
      )

      it.effect(
        "selectText trial preserves focus and selection; visibility can be overridden",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<input id="field" value="hello"><p id="hidden" style="display:none">hidden text</p>`
            )
            const page = yield* newPage
            yield* page.goto(url)
            const field = page.locator("#field")
            yield* field.selectText({ trial: true })
            assert.isFalse(yield* page.evaluateInMainWorld(() => document.activeElement?.id === "field"))
            assert.strictEqual(
              yield* page.evaluateInMainWorld(() =>
                (document.getElementById("field") as HTMLInputElement).selectionEnd
              ),
              0
            )
            const hidden = page.locator("#hidden")
            const error = yield* hidden.selectText().pipe(Deadline.within("150 millis"), Effect.flip)
            assert(Deadline.isTimeout(error))
            yield* hidden.selectText({ checks: { visible: false } })
          })),
        timeout
      )

      it.effect(
        "selectText rejects ambiguous matches and waits for absent targets",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() => `<input type="number" value="42"><p>one</p><p>two</p>`)
            const page = yield* newPage
            yield* page.goto(url)
            const error = yield* page.locator("p").selectText().pipe(Effect.flip)
            assert(Locator.isLocatorError(error))
            assert.strictEqual(error.reason._tag, "StrictViolation")
            const missing = yield* page.locator("#missing").selectText().pipe(
              Deadline.within("150 millis"),
              Effect.flip
            )
            assert(Deadline.isTimeout(missing))
          })),
        timeout
      )

      it.effect(
        "selectText permits readonly, disabled, inert and covered targets without input events",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<div inert><input id="field" readonly disabled value="unchanged"></div><div style="position:fixed;inset:0">cover</div><label id="label" for="field">label text</label><script>window.edits=0;document.addEventListener('input',()=>window.edits++);document.addEventListener('change',()=>window.edits++);</script>`
            )
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            const field = page.locator("#field")
            yield* field.selectText()
            assert.deepStrictEqual(
              yield* page.evaluateInMainWorld(() => {
                const input = document.getElementById("field") as HTMLInputElement
                return [input.selectionStart, input.selectionEnd, input.value]
              }),
              [0, 9, "unchanged"]
            )
            yield* page.locator("#label").selectText()
            assert.deepStrictEqual(
              yield* page.evaluateInMainWorld(() => {
                const input = document.getElementById("field") as HTMLInputElement
                return [input.selectionStart, input.selectionEnd]
              }),
              [0, 9]
            )
            assert.strictEqual(yield* page.evaluateInMainWorld(() => (window as unknown as { edits: number }).edits), 0)
          })),
        timeout
      )

      it.effect("selectText selects within the target frame document", () =>
        Effect.scoped(Effect.gen(function*() {
          const { url } = yield* fixture(() => `<iframe srcdoc='<p id="target" tabindex="0">frame text</p>'></iframe>`)
          const page = yield* newPage
          yield* page.goto(url)
          const target = page.frame(page.locator("iframe")).locator("#target")
          yield* target.selectText()
          assert.strictEqual(
            yield* page.evaluateInMainWorld(() =>
              (document.querySelector("iframe") as HTMLIFrameElement).contentDocument!.getSelection()?.toString()
            ),
            "frame text"
          )
          assert.strictEqual(yield* page.evaluateInMainWorld(() => getSelection()?.toString()), "")
        })), timeout)

      it.effect(
        "dispatchEvent constructs an explicit custom event on a hidden disabled target exactly once",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<button id="target" disabled hidden>Target</button>${out}
            <script>let count = 0; document.addEventListener('sample', e => {
              document.querySelector('#out').textContent = JSON.stringify([++count, e.detail, e.bubbles, e.cancelable, e.composed, e.isTrusted]);
              e.preventDefault();
            });</script>`
            )
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            yield* page.locator("#target").dispatchEvent("sample", {
              eventClass: "CustomEvent",
              init: { detail: { value: 42 } }
            })
            assert.deepStrictEqual(JSON.parse(yield* page.locator("#out").readText), [
              1,
              { value: 42 },
              true,
              true,
              true,
              false
            ])
            // The init object and its 295 arrays fit the 296 levels of an evaluation argument.
            let detail: unknown = 42
            for (let i = 0; i < 295; i++) detail = [detail]
            yield* page.locator("#target").dispatchEvent("sample", { eventClass: "CustomEvent", init: { detail } })
            assert.strictEqual(
              yield* page.locator("#out").readText,
              JSON.stringify([2, detail, true, true, true, false])
            )
            const deeper = yield* Effect.flip(
              page.locator("#target").dispatchEvent("sample", {
                eventClass: "CustomEvent",
                init: { detail: [detail] }
              })
            )
            assert.deepInclude((deeper as Locator.LocatorError).reason, {
              _tag: "NotSerializable",
              path: `args[0].init.detail${"[0]".repeat(295)}`
            })
          })),
        timeout
      )

      it.effect(
        "dispatchEvent passes a handle in its initialization as itself",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() => `<button id="target">Target</button>${out}`)
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            // The handle and the listener that compares it live in the realm the event is constructed in
            const listen = () => {
              const value = {}
              document.addEventListener("sample", (event) => {
                document.querySelector("#out")!.textContent = String((event as CustomEvent).detail === value)
              })
              return value
            }
            const handle = (yield* supports("isolatedWorlds"))
              ? yield* page.evaluateHandle(listen)
              : yield* page.evaluateHandleInMainWorld(listen)
            yield* page.locator("#target").dispatchEvent("sample", {
              eventClass: "CustomEvent",
              init: { detail: handle }
            })
            assert.strictEqual(yield* page.locator("#out").readText, "true")
          })),
        timeout
      )

      it.effect(
        "dispatchEvent uses a frame's constructors and explicit event flags",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const inner = `<button id="target">Target</button><p id="out"></p><script>
            document.querySelector('button').addEventListener('click', e => document.querySelector('#out').textContent = JSON.stringify([e instanceof MouseEvent, e.clientX, e.bubbles, e.cancelable, e.composed]));</script>`
            const { url } = yield* fixture((origin) =>
              `<iframe style="margin-top:3000px" src="${
                fixtureUrl(origin.replace("127.0.0.1", "localhost"), inner)
              }"></iframe>`
            )
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            const frame = page.frame(page.locator("iframe"))
            yield* frame.locator("#target").dispatchEvent("click", {
              eventClass: "MouseEvent",
              init: { clientX: 27, bubbles: false, cancelable: false, composed: false }
            })
            assert.strictEqual(yield* page.evaluateInMainWorld(() => window.scrollY), 0)
            assert.deepStrictEqual(JSON.parse(yield* frame.locator("#out").readText), [true, 27, false, false, false])
          })),
        timeout
      )

      it.effect(
        "dispatchEvent is strict, waits for attachment, supports trial and preserves deadlines",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<div></div><div></div>${out}<script>
            document.addEventListener('sample', () => document.querySelector('#out').textContent = 'sent');
            setTimeout(() => { const node = document.createElement('button'); node.id = 'later'; document.body.append(node); }, 100);</script>`
            )
            const page = yield* newPage
            yield* page.goto(url)
            const strict = yield* page.locator("div").dispatchEvent("sample").pipe(Effect.flip)
            assert(Locator.isLocatorError(strict))
            assert.strictEqual(strict.reason._tag, "StrictViolation")
            yield* page.locator("#later").dispatchEvent("sample", {
              trial: true,
              eventClass: "MissingEvent" as "Event"
            })
            assert.strictEqual(yield* page.locator("#out").readText, "nothing yet")
            yield* page.locator("#later").dispatchEvent("sample")
            assert.strictEqual(yield* page.locator("#out").readText, "sent")
            const missing = yield* page.locator("#missing").dispatchEvent("sample").pipe(
              Deadline.within("50 millis"),
              Effect.flip
            )
            assert(Deadline.isTimeout(missing))
          })),
        timeout
      )

      it.effect(
        "dispatchEvent refuses unavailable constructors, invalid DOM initialization and cycles without sending",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<button id="target">Target</button>${out}<script>
            document.addEventListener('sample', () => document.querySelector('#out').textContent = 'sent');</script>`
            )
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            const target = page.locator("#target")
            const unavailable = yield* target.dispatchEvent("sample", { eventClass: "MissingEvent" as "Event" }).pipe(
              Effect.flip
            )
            assert(Locator.isLocatorError(unavailable))
            assert.strictEqual(unavailable.reason._tag, "Unsupported")
            assert.deepStrictEqual(unavailable.diagnostics.dispatch, { _tag: "NotSent" })
            const invalid = yield* target.dispatchEvent("sample", {
              eventClass: "FocusEvent",
              init: { relatedTarget: {} }
            }).pipe(Effect.flip)
            assert(Locator.isLocatorError(invalid))
            assert.strictEqual(invalid.reason._tag, "InvalidInput")
            assert.deepStrictEqual(invalid.diagnostics.dispatch, { _tag: "NotSent" })
            const cycle: Record<string, unknown> = {}
            cycle.self = cycle
            const serialized = yield* target.dispatchEvent("sample", { init: cycle }).pipe(Effect.flip)
            assert(Locator.isLocatorError(serialized))
            assert.strictEqual(serialized.reason._tag, "NotSerializable")
            assert.deepStrictEqual(serialized.diagnostics.dispatch, { _tag: "NotSent" })
            assert.strictEqual(yield* page.locator("#out").readText, "nothing yet")
            yield* target.dispatchEvent("sample")
            assert.strictEqual(yield* page.locator("#out").readText, "sent")
          })),
        timeout
      )

      it.effect(
        "dispatchEvent resolves again if its node detaches before dispatch",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<button id="target">Target</button>${out}<script>
            let count = 0; document.addEventListener('sample', () => document.querySelector('#out').textContent = String(++count));</script>`
            )
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            const target = page.locator("#target") as LocatorImpl
            const adapter = target.owner.runtime.model.adapter
            const original = adapter.evaluate
            let replaced = false
            const intercepted: typeof original = (realm, call) => {
              if (!replaced && call.functionDeclaration.includes("function dispatchDOMEvent")) {
                replaced = true
                return original(realm, {
                  ...call,
                  functionDeclaration: `function(element, ...args) {
                const next = element.cloneNode(true); element.replaceWith(next);
                return (${call.functionDeclaration})(element, ...args);
              }`
                })
              }
              return original(realm, call)
            }
            Object.assign(adapter, { evaluate: intercepted })
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                Object.assign(adapter, { evaluate: original })
              })
            )
            yield* target.dispatchEvent("sample")
            assert(replaced)
            assert.strictEqual(yield* page.locator("#out").readText, "1")
          })),
        timeout
      )

      // The guard itself: each thing a case can leave in the shared context is reported, and the cases after get a
      // new context. Each is left through a scope that is never closed, as a case's own leak would be. A popup closes
      // with its opener's scope where the backend knows its opener, so it can be left only where it doesn't
      suite.effect(
        "the shared context reports what a case leaves in it, and is replaced",
        () =>
          Effect.gen(function*() {
            const shared = yield* SharedContext.Shared
            const { url, origin } = yield* fixture(() =>
              `<button onclick="window.open(location.href)">Open</button>${out}`
            )
            const inContext =
              <A, E>(f: (context: UserContext.UserContext) => Effect.Effect<A, E, Scope.Scope>) =>
              (leaked: Scope.Scope) => Effect.flatMap(shared.current, f).pipe(Scope.provide(leaked))
            const inPage = (act: (page: Page.Page) => Effect.Effect<unknown, unknown>) => () =>
              Effect.scoped(Effect.gen(function*() {
                const page = yield* newPage
                yield* page.goto(url)
                yield* act(page)
              }))
            const leaks: ReadonlyArray<
              readonly [
                string | undefined,
                (leaked: Scope.Scope) => Effect.Effect<unknown, unknown, SharedContext.Shared>
              ]
            > = [
              ["page(s) open", inContext((context) => context.newPage)],
              [
                (yield* supports("popups.opener")) ? undefined : "page(s) open",
                inPage((page) =>
                  page.getByRole("button", { name: "Open" }).click().pipe(
                    Effect.andThen(page.context.pages.waitFor((pages) => pages.length > 1))
                  )
                )
              ],
              ["route(s) on the context", inContext((context) => context.route("**/never", () => Route.fallthrough))],
              ["InitScript declaration on the context", inContext((context) => context.addInitScript(() => {}))],
              [
                "a cookie left",
                inPage((page) => page.evaluateInMainWorld(() => void (document.cookie = "left=1; path=/")))
              ],
              [
                "localStorage item(s)",
                inPage((page) => page.evaluateInMainWorld(() => localStorage.setItem("left", "1")))
              ],
              ...((yield* supports("permissions"))
                ? [
                  [
                    "a grant of geolocation",
                    inContext((context) => context.grant(["geolocation"], { origin }))
                  ] as const
                ]
                : [])
            ]
            for (const [index, [expected, leak]] of leaks.entries()) {
              const leaked = yield* Scope.make()
              const before = yield* shared.current
              yield* leak(leaked)
              const left = yield* shared.settle
              if (expected === undefined) {
                assert.deepStrictEqual(left, [], `${index}: nothing is left`)
                assert.strictEqual(yield* shared.current, before, `${index}: a clean context is kept`)
              } else {
                assert(left.some((each) => each.includes(expected)), `${index}, ${expected}: ${JSON.stringify(left)}`)
                assert.notStrictEqual(yield* shared.current, before, `${index}, ${expected}: the context is replaced`)
              }
              yield* Scope.close(leaked, Exit.void)
            }
            const kept = yield* shared.current
            assert.deepStrictEqual(yield* shared.settle, [], "a clean context")
            assert.strictEqual(yield* shared.current, kept, "a clean context is kept")
          }),
        timeout
      )
      it.effect(
        "reports an unsupported role filter in a nested branch beyond a missing frame",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() => "<a href=\"/\">Link</a>")
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            const outer = page.frame(page.locator("#absent-frame"))
            const nested = outer.frame(outer.locator("#deeper")).locator("a")
              .filter({ has: Locator.relative.getByRole("link", { pressed: false }) })
            const error = yield* nested.count.pipe(Effect.flip)
            assert(Locator.isLocatorError(error), String(error))
            assert.strictEqual(error.reason._tag, "InvalidInput")
          })),
        timeout
      )

      it.effect(
        "reports unsupported role filters as typed selector errors on use",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() => "<a href=\"/\">Link</a>")
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            // Construction remains lazy, including under a scope that matches nothing.
            const invalid = page.getByRole("link", { pressed: false })
            const empty = page.locator("#missing").getByRole("link", { pressed: false })
            const missingFrame = page.frame(page.locator("#absent-frame")).getByRole("link", { pressed: false })
            for (
              const operation of [
                invalid.count,
                empty.count,
                invalid.readText,
                invalid.click(),
                invalid.evaluate(() => true),
                missingFrame.count,
                missingFrame.readText,
                missingFrame.click(),
                missingFrame.evaluate(() => true)
              ]
            ) {
              const error = yield* operation.pipe(Effect.flip)
              assert(Locator.isLocatorError(error), String(error))
              assert.strictEqual(error.reason._tag, "InvalidInput")
              if (error.reason._tag === "InvalidInput") {
                assert.strictEqual(error.reason.input, "selector")
                assert.strictEqual(error.reason.expected, "a role query with supported state filters")
                assert.include(error.reason.hint ?? "", "pressed")
              }
            }
            for (const candidate of [invalid, missingFrame]) {
              const assertion = yield* candidate.pipe(Expect.toHaveCount(0), Effect.flip)
              assert.strictEqual(assertion._tag, "ExpectationFailed")
            }
            assert.strictEqual(yield* page.frame(page.locator("#absent-frame")).getByRole("link").count, 0)
            assert.strictEqual(yield* page.getByRole("link").count, 1)
          })),
        timeout
      )

      it.effect(
        "blurs only the matched element with native focus events and no input",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<input id="a"><input id="b"><input id="hidden" hidden inert disabled><div id="plain"></div><math tabindex="0" id="math"><mi>x</mi></math><p id="events"></p>
            <script>
              const record = e => document.querySelector('#events').textContent += e.type + ':' + e.target.id + ';';
              for (const element of document.querySelectorAll('input, div, math')) element.addEventListener('blur', record);
              for (const type of ['focusout', 'keydown', 'pointerdown', 'input'])
                document.addEventListener(type, record, true);
            </script>`
            )
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            yield* page.locator("#a").focus()
            const native = yield* page.evaluateInMainWorld(() => {
              const field = document.querySelector<HTMLInputElement>("#a")!
              const hasFocus = document.hasFocus()
              field.blur()
              const events = document.querySelector("#events")!
              const recorded = events.textContent!
              events.textContent = ""
              return { hasFocus, events: recorded }
            })
            assert.isTrue(native.hasFocus)
            assert.include(native.events, "focusout:a;")
            assert.include(native.events, "blur:a;")
            yield* page.locator("#a").focus()
            yield* page.locator("#a").blur({ trial: true })
            yield* page.locator("#b").blur()
            yield* page.locator("#a").pipe(Expect.toBeFocused)
            yield* page.locator("#hidden").blur()
            yield* page.locator("#plain").blur()
            yield* page.locator("#events").pipe(Expect.toHaveText(""))
            yield* page.locator("#a").blur()
            yield* page.locator("#events").pipe(Expect.toHaveText(native.events))
            yield* page.locator("#a").blur()
            yield* page.locator("#events").pipe(Expect.toHaveText(native.events))
            assert.notStrictEqual(yield* page.evaluateInMainWorld(() => document.activeElement?.id), "a")
            yield* page.evaluateInMainWorld(() => {
              document.querySelector("#events")!.textContent = ""
              document.querySelector<MathMLElement>("#math")!.focus()
            })
            const nativeMath = yield* page.evaluateInMainWorld(() => {
              const events = document.querySelector("#events")!
              const field = document.querySelector<MathMLElement>("#math")!
              const hasFocus = document.hasFocus()
              field.blur()
              const recorded = events.textContent!
              events.textContent = ""
              return { hasFocus, events: recorded }
            })
            yield* page.evaluateInMainWorld(() => document.querySelector<MathMLElement>("#math")!.focus())
            yield* page.locator("#math").blur()
            yield* page.locator("#events").pipe(Expect.toHaveText(nativeMath.events))
            console.log("Native blur events", { html: native, math: nativeMath })
            yield* page.evaluateInMainWorld(() => {
              const foreign = document.createElementNS("urn:example", "widget")
              foreign.setAttribute("id", "foreign")
              document.body.append(foreign)
            })
            const wrong = yield* page.locator("#foreign").blur({ trial: true }).pipe(Effect.flip)
            assert(Locator.isLocatorError(wrong))
            assert.strictEqual(wrong.reason._tag, "WrongElement")
            const strict = yield* page.locator("input").blur().pipe(Effect.flip)
            assert(Locator.isLocatorError(strict))
            assert.strictEqual(strict.reason._tag, "StrictViolation")
            const missing = yield* page.locator("#absent").blur().pipe(Deadline.within("100 millis"), Effect.flip)
            assert(Deadline.isTimeout(missing))
            assert.strictEqual(missing.operation, "Locator.blur")
            assert.deepStrictEqual(missing.diagnostics.dispatch, { _tag: "NotSent" })
          })),
        timeout
      )

      it.effect("counts a shadow host whose tree holds focus as focused", () =>
        Effect.scoped(Effect.gen(function*() {
          const { url } = yield* fixture(() =>
            `<div id="host"></div><input id="outside"><script>
            document.querySelector('#host').attachShadow({ mode: 'open' }).innerHTML = '<input id="inner">';
          </script>`
          )
          const page = yield* newPage
          yield* page.goto(url, { waitUntil: "load" })
          yield* page.locator("#inner").focus()
          // The document's active element is retargeted to the host; :focus follows it where the window has focus.
          assert.strictEqual(yield* page.evaluateInMainWorld(() => document.activeElement?.id), "host")
          yield* page.locator("#inner").pipe(Expect.toBeFocused)
          yield* page.locator("#host").pipe(Expect.toBeFocused)
          const error = yield* page.locator("#outside").pipe(
            Expect.toBeFocused,
            Deadline.within("1 second"),
            Effect.flip
          )
          assert(Expect.isExpectationFailed(error), String(error))
        })), timeout)

      it.effect(
        "keeps blur in its owning context and uses the backend's engine world",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<input id="field"><p id="out"></p><script>
            const nativeBlur = HTMLElement.prototype.blur;
            HTMLElement.prototype.blur = function() {
              document.querySelector('#out').textContent = 'page blur';
              return nativeBlur.call(this);
            };
          </script>`
            )
            const context = yield* Browser.newContext()
            const page = yield* context.newPage
            const other = yield* newPage
            yield* other.goto(url, { waitUntil: "load" })
            yield* other.locator("#field").focus()
            yield* page.goto(url, { waitUntil: "load" })
            yield* page.locator("#field").focus()
            yield* page.locator("#field").blur()
            const isolated = yield* supports("isolatedWorlds")
            yield* page.locator("#out").pipe(Expect.toHaveText(isolated ? "" : "page blur"))
            yield* other.locator("#out").pipe(Expect.toHaveText(""))
            assert.strictEqual(yield* other.evaluateInMainWorld(() => document.activeElement?.id), "field")
          })),
        timeout
      )

      for (const [ancestor, action] of [[false, "click"], [true, "check"], [false, "fill"]] as const) {
        it.effect(
          `acts on transparent controls with ${ancestor ? "ancestor" : "own"} opacity using ${action}`,
          () =>
            Effect.gen(function*() {
              const { url } = yield* fixture(() =>
                `<!doctype html><div style="opacity:${ancestor ? 0 : 1}"><input id="target" type="${
                  action === "check" ? "checkbox" : "text"
                }" style="opacity:${
                  ancestor ? 1 : 0
                }" onclick="document.querySelector('#out').textContent='clicked'"></div><output id="out"></output>`
              )
              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* newPage
                yield* page.goto(url, { waitUntil: "load" })
                const target = page.locator("#target")
                assert.strictEqual(yield* target.isVisible, false)
                yield* target.filter({ visible: true }).pipe(Expect.toHaveCount(0))
                yield* target.filter({ visible: false }).pipe(Expect.toHaveCount(1))
                yield* target.pipe(Expect.toBeHidden)
                const unseen = yield* target.pipe(Expect.toBeVisible, Deadline.within("200 millis"), Effect.flip)
                assert.strictEqual(unseen._tag, "ExpectationFailed")
                if (action === "fill") {
                  yield* target.fill("Ada").pipe(Deadline.within("1 second"))
                  yield* target.pipe(Expect.toHaveValue("Ada"))
                } else {
                  yield* target[action]().pipe(Deadline.within("1 second"))
                  yield* page.locator("#out").pipe(Expect.toHaveText("clicked"))
                  if (action === "check") yield* target.pipe(Expect.toBeChecked)
                }
              }))
            }),
          timeout
        )
      }

      for (
        const [ancestor, action] of [[false, "clear"], [true, "focus"], [false, "press"], [true, "pressSequentially"], [
          false,
          "selectOption"
        ], [true, "scrollIntoView"]] as const
      ) {
        it.effect(
          `runs ${action} on transparent controls with ${ancestor ? "ancestor" : "own"} opacity`,
          () =>
            Effect.gen(function*() {
              const opacity = ancestor ? 1 : 0
              const control = action === "selectOption"
                ? `<select id="target" style="opacity:${opacity}"><option>a</option><option>b</option></select>`
                : `<input id="target" value="${action === "clear" ? "x" : ""}" style="opacity:${opacity}">`
              const { url } = yield* fixture(() =>
                `<!doctype html>${
                  action === "scrollIntoView" ? "<div style=\"height:3000px\"></div>" : ""
                }<div style="opacity:${ancestor ? 0 : 1}">${control}</div>`
              )
              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* newPage
                yield* page.goto(url, { waitUntil: "load" })
                const target = page.locator("#target")
                const within = Deadline.within("3 seconds")
                if (action === "clear") {
                  yield* target.clear().pipe(within)
                  yield* target.pipe(Expect.toHaveValue(""))
                } else if (action === "focus") {
                  yield* target.focus().pipe(within)
                  yield* target.pipe(Expect.toBeFocused)
                } else if (action === "press") {
                  yield* target.press("a").pipe(within)
                  yield* target.pipe(Expect.toHaveValue("a"))
                } else if (action === "pressSequentially") {
                  yield* target.pressSequentially("a").pipe(within)
                  yield* target.pipe(Expect.toHaveValue("a"))
                } else if (action === "selectOption") {
                  yield* target.selectOption({ label: "b" }).pipe(within)
                  yield* target.pipe(Expect.toHaveValue("b"))
                } else {
                  yield* target.scrollIntoView().pipe(within)
                  assert.isAbove(yield* page.evaluateInMainWorld(() => globalThis.scrollY), 0)
                }
              }))
            }),
          timeout
        )
      }

      it.effect("focuses a zero-height element, and waits for it with visible opted in", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() => `<!doctype html><div id="target" tabindex="0"></div><input id="other">`)
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url)
            const target = page.locator("#target")
            yield* target.focus().pipe(Deadline.within("1 second"))
            assert.isTrue(
              yield* page.evaluateInMainWorld(() => document.activeElement === document.getElementById("target"))
            )
            yield* page.locator("#other").focus()
            const error = yield* target.focus({ checks: { visible: true } }).pipe(
              Deadline.within("1 second"),
              Effect.flip
            )
            assert(Deadline.isTimeout(error), String(error))
            assert.include(String(error.hint.pipe(Option.getOrUndefined)), "isn't visible")
          }))
        }), timeout)

      for (const style of ["visibility:hidden", "height:0"] as const) {
        it.effect(`scrolls an element with ${style} into view`, () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<!doctype html><div style="height:3000px"></div><div id="target" style="${style}">Target</div><div style="height:3000px"></div>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url)
              yield* page.locator("#target").scrollIntoView().pipe(Deadline.within("1 second"))
              assert.isAbove(yield* page.evaluateInMainWorld(() => globalThis.scrollY), 0)
            }))
          }), timeout)
      }

      for (
        const [label, html] of [
          ["display:none", `<div id="target" style="display:none">Target</div>`],
          [
            "display:contents under display:none",
            `<div style="display:none"><div id="target" style="display:contents"><p>Target</p></div></div>`
          ]
        ] as const
      ) {
        it.effect(`waits to scroll an element with no box: ${label}`, () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() => `<!doctype html><div style="height:3000px"></div>${html}`)
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url)
              const error = yield* page.locator("#target").scrollIntoView().pipe(
                Deadline.within("1 second"),
                Effect.flip
              )
              assert(Deadline.isTimeout(error), String(error))
              assert.include(String(error.hint.pipe(Option.getOrUndefined)), "isn't visible")
              assert.strictEqual(yield* page.evaluateInMainWorld(() => globalThis.scrollY), 0)
            }))
          }), timeout)
      }

      it.effect("scrolls a display-contents element with a rendered child into view", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() =>
            `<!doctype html><div style="height:3000px"></div><div id="target" style="display:contents"><p>Target</p></div><div style="height:3000px"></div>`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url)
            yield* page.locator("#target").scrollIntoView().pipe(Deadline.within("1 second"))
            assert.isAbove(yield* page.evaluateInMainWorld(() => globalThis.scrollY), 0)
          }))
        }), timeout)

      for (
        const [layout, html] of [
          [
            "behind",
            `<label style="position:relative;display:block;padding:10px"><input id="target" type="checkbox" style="position:absolute;opacity:0;z-index:-1"><span>Accept terms</span></label>`
          ],
          [
            "under",
            `<input id="target" type="checkbox" style="position:absolute;opacity:0"><label for="target" style="position:relative;display:block;padding:10px"><span>Accept terms</span></label>`
          ]
        ] as const
      ) {
        it.effect(
          `checks a transparent control ${layout} its label through the label's text`,
          () =>
            Effect.gen(function*() {
              const { url } = yield* fixture(() => `<!doctype html>${html}`)
              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* newPage
                yield* page.goto(url)
                const control = page.locator("#target")
                const error = yield* control.check().pipe(Deadline.within("1 second"), Effect.flip)
                assert.strictEqual(error._tag, "Timeout")
                assert.include(
                  String((error as Deadline.Timeout).hint.pipe(Option.getOrUndefined)),
                  "covers the element's action point"
                )
                yield* page.getByText("Accept terms").check().pipe(Deadline.within("3 seconds"))
                yield* control.pipe(Expect.toBeChecked)
                yield* page.getByText("Accept terms").uncheck().pipe(Deadline.within("3 seconds"))
                assert.strictEqual(yield* control.isChecked, false)
              }))
            }),
          timeout
        )
      }

      it.effect(
        "clicks a link whose slotted text is forwarded through nested shadow roots",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<div id="outer">Sign up</div><script>
            window.clickCount=0;
            outer.attachShadow({mode:'open'}).innerHTML='<div id="inner"><slot></slot></div>';
            outer.shadowRoot.querySelector('#inner').attachShadow({mode:'open'}).innerHTML='<a id="inner-link" href="#" onclick="clickCount++"><slot></slot></a>';
            </script>`
            )
            const page = yield* newPage
            yield* page.goto(url)
            yield* page.locator("#inner-link").click().pipe(Deadline.within("3 seconds"))
            assert.strictEqual(
              yield* page.evaluateInMainWorld(() => (globalThis as unknown as { clickCount: number }).clickCount),
              1
            )
          })),
        timeout
      )

      // Inside a shadow root, Firefox's elementFromPoint and elementsFromPoint leave out the host's own boxes, so its
      // hit test answers with the button under the host's ::before, which native input never reaches. Which boxes a
      // shadow root's hit test reports is unspecified (w3c/webcomponents#735, #736), and the answers match a label
      // slotted into the button, so Strider can't tell the cover apart without singling out pseudo-elements. A
      // backend with the capability in part asserts what it does today, so the case fails when that changes.
      it.effect(
        "refuses a trial click through a shadow host's covering pseudo-element",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<div id="outer" onclick="clickCount+=100"></div><script>
            window.clickCount=0;
            outer.attachShadow({mode:'open'}).innerHTML='<style>:host{position:relative;display:block;width:120px;height:40px}:host::before{content:"";position:absolute;inset:0;z-index:2;background:red}</style><button id="target" onclick="clickCount++" style="position:absolute;inset:0">Target</button>';
            </script>`
            )
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            const point = yield* page.evaluateInMainWorld(() => {
              const rect = document.querySelector("#outer")!.shadowRoot!.querySelector("#target")!
                .getBoundingClientRect()
              return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
            })
            // Native input reaches only the host; a hit on the button would also increment its own counter.
            yield* page.mouse.click(point)
            assert.strictEqual(
              yield* page.evaluateInMainWorld(() => (globalThis as unknown as { clickCount: number }).clickCount),
              100
            )
            const trial = yield* page.locator("#target").click({ trial: true }).pipe(
              Deadline.within("1 second"),
              Effect.exit
            )
            if (yield* fullySupports("hitTest.shadowHostBoxes")) {
              assert(Exit.isFailure(trial), "A trial click must refuse the button covered by its host")
              assert.include(Cause.pretty(trial.cause), "covers")
            } else {
              assert(Exit.isSuccess(trial), "The hit test misses the host's own boxes, so the trial passes")
              // A trial dispatches nothing; the real click above still reached only the host
              assert.strictEqual(
                yield* page.evaluateInMainWorld(() => (globalThis as unknown as { clickCount: number }).clickCount),
                100
              )
            }
          })),
        timeout
      )

      /** A custom element whose shadow root wraps its slotted children in a link that counts its clicks. */
      const shadowLink = (content: string) =>
        `<!doctype html><script>window.clickCount=0;customElements.define("my-link",class extends HTMLElement{constructor(){super();this.attachShadow({mode:"open"}).innerHTML='<a href="#" id="inner-link" onclick="clickCount++"><slot></slot></a>'}})</script><my-link>${content}</my-link>`

      for (
        const [label, content] of [["slotted text", "Sign up"], ["a slotted element", "<span>Sign up</span>"]] as const
      ) {
        it.effect(`clicks a link in a shadow root whose label is ${label}`, () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() => shadowLink(content))
            const page = yield* newPage
            yield* page.goto(url)
            yield* page.locator("#inner-link").click().pipe(Deadline.within("3 seconds"))
            assert.strictEqual(
              yield* page.evaluateInMainWorld(() => (globalThis as unknown as { clickCount: number }).clickCount),
              1
            )
          })), timeout)

        it.effect(`names a link in a shadow root by its label, ${label}`, () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() => shadowLink(content))
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            assert.strictEqual(yield* page.getByRole("link", { name: "Sign up" }).count, 1)
          })), timeout)
      }

      it.effect(
        "hides a slotted element under an aria-hidden shadow element from role queries",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<!doctype html><script>customElements.define("hidden-slot",class extends HTMLElement{constructor(){super();this.attachShadow({mode:"open"}).innerHTML='<div aria-hidden="true"><slot></slot></div>'}})</script><hidden-slot><button>Hidden</button></hidden-slot><button>Shown</button>`
            )
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            assert.strictEqual(yield* page.getByRole("button").count, 1)
            assert.strictEqual(yield* page.getByRole("button", { name: "Shown" }).count, 1)
          })),
        timeout
      )

      it.effect("inherits aria-disabled through a slot's shadow ancestors", () =>
        Effect.scoped(Effect.gen(function*() {
          const { url } = yield* fixture(() =>
            `<div id="host"><button>Save</button></div><script>host.attachShadow({mode:'open'}).innerHTML='<div role="group" aria-disabled="true"><slot></slot></div>'</script>`
          )
          const page = yield* newPage
          yield* page.goto(url, { waitUntil: "load" })
          assert.strictEqual(yield* page.getByRole("button").count, 1)
          assert.strictEqual(yield* page.getByRole("button", { disabled: true }).count, 1)
        })), timeout)

      it.effect(
        "applies aria-disabled only to an element whose role supports it",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() => `<span aria-disabled="true"><h1>Heading</h1></span>`)
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            assert.strictEqual(yield* page.locator("h1").isEnabled, true)
            assert.strictEqual(yield* page.getByRole("heading", { disabled: true }).count, 0)
            assert.strictEqual(yield* page.getByRole("heading", { disabled: false }).count, 1)
          })),
        timeout
      )

      it.effect(
        "does not infer a new pointer cursor on content inheriting it from a slot",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<div id="host"><span id="label">Save</span></div><script>host.attachShadow({mode:'open'}).innerHTML='<div style="cursor:pointer"><slot></slot></div>'</script>`
            )
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            const snapshot = yield* page.locator("#label").snapshot()
            assert.deepStrictEqual(snapshot.root.role, { _tag: "Aria", role: "generic" })
          })),
        timeout
      )

      it.effect("fills a transparent control under a cover, with no pointer to hit-test", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() =>
            `<!doctype html><input id="target" style="opacity:0;position:absolute;left:20px;top:20px"><div style="position:absolute;inset:0;background:white"></div>`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url)
            const target = page.locator("#target")
            yield* target.fill("Ada").pipe(Deadline.within("3 seconds"))
            yield* target.pipe(Expect.toHaveValue("Ada"))
          }))
        }), timeout)

      for (
        const [state, action] of [["covered", "click"], ["visibility", "click"], ["disabled", "click"], [
          "readonly",
          "fill"
        ], ["inert", "click"]] as const
      ) {
        it.effect(`blocks transparent ${state} controls for ${action}`, () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<!doctype html><input id="target" style="opacity:0;position:absolute;left:20px;top:20px;${
                state === "visibility" ? "visibility:hidden" : ""
              }" ${
                state === "disabled" || state === "readonly" || state === "inert" ? state : ""
              } onclick="document.querySelector('#out').textContent='clicked'">${
                state === "covered" ? "<div style=\"position:absolute;inset:0;background:white\"></div>" : ""
              }<output id="out"></output>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url)
              const target = page.locator("#target")
              const error = yield* (action === "fill" ? target.fill("Ada") : target.click()).pipe(
                Deadline.within("1 second"),
                Effect.flip
              )
              assert.strictEqual(error._tag, "Timeout")
              assert.include(
                String((error as Deadline.Timeout).hint.pipe(Option.getOrUndefined)),
                {
                  covered: "covers the element's action point",
                  visibility: "isn't visible",
                  disabled: "disabled",
                  readonly: "read-only",
                  inert: "inert"
                }[state]
              )
              yield* target.pipe(Expect.toHaveValue(""))
              yield* page.locator("#out").pipe(Expect.toHaveText(""))
            }))
          }), timeout)
      }

      for (const shape of wrappedLinks) {
        for (const partial of shape.id === "three" ? [false, true] : [false]) {
          it.effect(
            `dispatches click to first visible fragment for wrapped link ${shape.id}${
              partial ? " partially above viewport" : ""
            }`,
            () =>
              Effect.gen(function*() {
                const { url } = yield* fixture(() => wrappedLinkHtml(shape, partial))
                yield* Effect.scoped(Effect.gen(function*() {
                  const page = yield* newPage
                  yield* page.goto(url, { waitUntil: "load" })
                  const geometry: LinkGeometry = yield* page.evaluateInMainWorld(() => ({
                    rects: Array.from(
                      document.querySelector("#go")!.getClientRects(),
                      (r) => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom })
                    ),
                    width: innerWidth,
                    height: innerHeight
                  }))
                  assert.strictEqual(geometry.rects.length, shape.fragments)
                  if (partial) assert.isBelow(geometry.rects[0]!.bottom, 0)
                  const first = geometry.rects.find((r) => r.bottom > 0 && r.top < geometry.height)!
                  yield* page.locator("#go").click().pipe(Deadline.within("1 second"))
                  const event = JSON.parse(yield* page.locator("#out").readText) as {
                    target: string
                    x: number
                    y: number
                  }
                  assert.strictEqual(event.target, "go")
                  assert.strictEqual(
                    yield* page.evaluateInMainWorld(() => document.querySelector("#out")!.getAttribute("data-clicked")),
                    "go"
                  )
                  const x = (Math.max(0, first.left) + Math.min(geometry.width, first.right)) / 2
                  const y = (Math.max(0, first.top) + Math.min(geometry.height, first.bottom)) / 2
                  assert.closeTo(event.x, x, 1)
                  assert.closeTo(event.y, y, 1)
                  assert.isAtLeast(event.x, first.left)
                  assert.isBelow(event.x, first.right)
                  assert.isAtLeast(event.y, Math.max(0, first.top))
                  assert.isBelow(event.y, first.bottom)
                  if (name === "Firefox") {
                    assert.strictEqual(event.x, Math.round(x))
                    assert.strictEqual(event.y, Math.round(y))
                  }
                }))
              }),
            timeout
          )
        }
      }

      it.effect("clicks a later line when the first fragment centre is covered", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() =>
            `<style>body{margin:0;font:16px/24px monospace}#box{position:absolute;left:20px;top:20px;width:240px}</style><div id="box"><a id="go" href="#">${
              Array(6).fill("abcdefghij").join(" ")
            }</a></div><div style="position:absolute;left:0;top:0;width:400px;height:44px"></div><output id="out"></output>${recordsClick}`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            const centers = yield* page.evaluateInMainWorld(() =>
              Array.from(document.querySelector("#go")!.getClientRects(), (r) => (r.top + r.bottom) / 2)
            )
            assert.strictEqual(centers.length, 3)
            yield* page.locator("#go").click().pipe(Deadline.within("1 second"))
            const event = JSON.parse(yield* page.locator("#out").readText) as { target: string; y: number }
            assert.strictEqual(event.target, "go")
            assert.closeTo(event.y, centers[1]!, 1)
          }))
        }), timeout)

      // A frame slides along the page, its button reporting where in it a click landed. A slide that ends is the shorter
      const slidingFrame = (src: string, animation: string) =>
        `<!doctype html><style>body{margin:0}@keyframes slide{from{left:40px}to{left:290px}}</style>
        <iframe style="position:absolute;left:40px;top:40px;width:300px;height:200px;animation:slide ${
          animation === "forwards" ? "600ms" : "1s"
        } linear ${animation}" src="${src}"></iframe>`
      const offCentreButton = `<!doctype html><style>body{margin:0}</style>
        <button id="go" style="position:absolute;left:100px;top:40px;width:40px;height:20px;border:0;padding:0"></button>
        <output id="out"></output><script>go.onclick = (event) =>
          out.textContent = Math.round(event.clientX - 120) + "," + Math.round(event.clientY - 50)</script>`

      const slidTo = (page: Page.Page) =>
        page.evaluateInMainWorld(() => document.querySelector("iframe")!.getBoundingClientRect().left)

      it.effect(
        "times out on a button in a frame that keeps sliding, naming the frame",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* newPage
            const child = fixtureUrl(origin, offCentreButton)
            yield* page.goto(fixtureUrl(origin, slidingFrame(child, "infinite alternate")), { waitUntil: "load" })
            const frame = page.frame(page.locator("iframe"))
            const error = yield* frame.locator("#go").click().pipe(Deadline.within("1 second"), Effect.flip)
            assert.strictEqual(yield* frame.locator("#out").readText, "")
            assert(Deadline.isTimeout(error), String(error))
            assert.include(error.message, "kept moving")
            assert.include(error.message, "iframe")
          })),
        timeout
      )

      it.effect(
        "clicks the centre of a button once its frame has slid into place",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* newPage
            const child = fixtureUrl(origin, offCentreButton)
            yield* page.goto(fixtureUrl(origin, slidingFrame(child, "forwards")), { waitUntil: "load" })
            const frame = page.frame(page.locator("iframe"))
            yield* frame.locator("#go").click()
            assert.strictEqual(yield* slidTo(page), 290)
            assert.strictEqual(yield* frame.locator("#out").readText, "0,0")
          })),
        timeout
      )

      it.effect(
        "clicks a button once its frame has slid into place on a page with a locator handler",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* newPage
            const child = fixtureUrl(origin, offCentreButton)
            yield* page.goto(fixtureUrl(origin, slidingFrame(child, "forwards")), { waitUntil: "load" })
            yield* page.addLocatorHandler(page.locator("#absent"), () => Effect.void)
            const frame = page.frame(page.locator("iframe"))
            yield* frame.locator("#go").click()
            assert.strictEqual(yield* slidTo(page), 290)
            assert.strictEqual(yield* frame.locator("#out").readText, "0,0")
          })),
        timeout
      )

      it.effect(
        "a focus trial that checks the pointer waits for a sliding iframe",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* newPage
            const child = fixtureUrl(origin, offCentreButton)
            yield* page.goto(fixtureUrl(origin, slidingFrame(child, "infinite alternate")), { waitUntil: "load" })
            const button = page.frame(page.locator("iframe")).locator("#go")
            const result = yield* button.focus({ trial: true, checks: { stable: true, receivesPointer: true } }).pipe(
              Deadline.within("1 second"),
              Effect.result
            )
            assert(Result.isFailure(result) && Deadline.isTimeout(result.failure))
          })),
        timeout
      )

      // Hold back rendering updates in the enclosing document alone, leaving timers and the button's updates running.
      const unrenderedParent = Effect.fnUntraced(function*(replace = false, style = "") {
        const { origin } = yield* site
        const page = yield* newPage
        const child = fixtureUrl(origin, offCentreButton)
        const first = replace ? `<iframe id="first" src="${child}"></iframe>` : ""
        yield* page.goto(
          fixtureUrl(origin, `<style>iframe{display:block;${style}}</style>${first}<iframe src="${child}"></iframe>`),
          { waitUntil: "load" }
        )
        const button = page.frame(page.locator("iframe").first).locator("#go")
        assert(button instanceof LocatorImpl)
        let replaced = false
        const adapter = button.owner.runtime.model.adapter
        const descriptor = Object.getOwnPropertyDescriptor(adapter, "evaluate")!
        const original = adapter.evaluate
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            Object.defineProperty(adapter, "evaluate", {
              ...descriptor,
              value: ((realm, call) => {
                const run = original(realm, call)
                if (call.functionDeclaration === Engine.install) {
                  return Effect.andThen(
                    original(realm, {
                      ...call,
                      arguments: [],
                      functionDeclaration: `() => {
                        if (window !== top) return
                        const frame = globalThis.requestAnimationFrame.bind(globalThis)
                        globalThis.requestAnimationFrame = callback => document.querySelector("#first") ? frame(callback) : 0
                      }`
                    }),
                    run
                  )
                }
                const arg = call.arguments[0]
                if (
                  replace && !replaced && arg?._tag === "Value" && arg.value.type === "string" &&
                  arg.value.value.includes("\"op\":\"frame\"") && arg.value.value.includes("\"point\":{")
                ) {
                  // After the first round's frame check the next iframe takes its place, at the very same coordinates.
                  replaced = true
                  return Effect.tap(
                    run,
                    () => page.evaluateInMainWorld(() => document.querySelector("#first")?.remove()).pipe(Effect.orDie)
                  )
                }
                return run
              }) as typeof adapter.evaluate
            })
          }),
          () => Effect.sync(() => Object.defineProperty(adapter, "evaluate", descriptor))
        )
        return button
      })

      it.effect(
        "reports no rendering update when mapping a click through a scaled iframe",
        () =>
          Effect.scoped(Effect.gen(function*() {
            // The point's first reading waits for updates, sees none, and gives the reason without reading the iframe again.
            const button = yield* unrenderedParent(false, "transform:scale(.75)")
            const error = yield* button.click().pipe(Deadline.within("1 second"), Effect.flip)
            assert(Deadline.isTimeout(error), String(error))
            assert.include(error.message, "rendered no frame")
          })),
        timeout
      )

      it.effect(
        "a click needs fresh rendering updates for a replacement iframe at the same coordinates",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const button = yield* unrenderedParent(true)
            const result = yield* button.click().pipe(Deadline.within("1 second"), Effect.result)
            assert(Result.isFailure(result) && Deadline.isTimeout(result.failure))
          })),
        timeout
      )

      it.effect(
        "an explicit click without viewport or pointer checks still needs iframe rendering updates",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const button = yield* unrenderedParent()
            const result = yield* button.click({
              position: { x: 5, y: 5 },
              checks: { inViewport: false, receivesPointer: false }
            }).pipe(Deadline.within("1 second"), Effect.result)
            assert(Result.isFailure(result) && Deadline.isTimeout(result.failure))
            assert.include(result.failure.message, "rendered no frame")
          })),
        timeout
      )

      it.effect("waits for a sliding frame that holds a cross-site frame", () =>
        Effect.scoped(Effect.gen(function*() {
          const { crossSite, origin } = yield* site
          const page = yield* newPage
          const middle = fixtureUrl(
            origin,
            `<!doctype html><style>body{margin:0}iframe{width:300px;height:200px;border:0}</style><iframe src="${
              fixtureUrl(crossSite, offCentreButton)
            }"></iframe>`
          )
          yield* page.goto(fixtureUrl(origin, slidingFrame(middle, "forwards")), { waitUntil: "load" })
          const outer = page.frame(page.locator("iframe"))
          const inner = outer.frame(outer.locator("iframe"))
          yield* inner.locator("#go").click()
          assert.strictEqual(yield* slidTo(page), 290)
          assert.strictEqual(yield* inner.locator("#out").readText, "0,0")
        })), timeout)

      it.effect(
        "clicks in a sliding frame with stable off, sampling no frame",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* newPage
            const child = fixtureUrl(
              origin,
              `<!doctype html><style>body{margin:0}</style>
            <button id="go" style="width:300px;height:200px" onclick="out.textContent = 'clicked'"></button>
            <output id="out" style="position:absolute;left:0;top:0"></output>`
            )
            yield* page.goto(fixtureUrl(origin, slidingFrame(child, "infinite alternate")), { waitUntil: "load" })
            const frame = page.frame(page.locator("iframe"))
            const button = frame.locator("#go")
            assert(button instanceof LocatorImpl)
            const adapter = button.owner.runtime.model.adapter
            const descriptor = Object.getOwnPropertyDescriptor(adapter, "evaluate")!
            const original = adapter.evaluate
            let samples = 0
            yield* Effect.acquireRelease(
              Effect.sync(() => {
                Object.defineProperty(adapter, "evaluate", {
                  ...descriptor,
                  value: ((realm, call) => {
                    const arg = call.arguments[0]
                    if (
                      arg?._tag === "Value" && arg.value.type === "string" &&
                      /"Measure"|"watch":|"collect":/.test(arg.value.value)
                    ) {
                      samples++
                    }
                    return original(realm, call)
                  }) as typeof adapter.evaluate
                })
              }),
              () => Effect.sync(() => Object.defineProperty(adapter, "evaluate", descriptor))
            )
            yield* button.click({ checks: { stable: false } }).pipe(Deadline.within("5 seconds"))
            assert.strictEqual(yield* frame.locator("#out").readText, "clicked")
            assert.strictEqual(samples, 0)
          })),
        timeout
      )

      it.effect(
        "waits for a sliding frame to stop before scrolling an element in it into view",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* newPage
            const child = fixtureUrl(
              origin,
              `<!doctype html><style>body{margin:0;height:2000px}</style>
            <p id="far" style="position:absolute;top:1000px">far</p><output id="out" style="position:fixed"></output>
            <script>onscroll = () => out.textContent = "scrolled"</script>`
            )
            yield* page.goto(fixtureUrl(origin, slidingFrame(child, "infinite alternate")), { waitUntil: "load" })
            const frame = page.frame(page.locator("iframe"))
            const result = yield* frame.locator("#far").scrollIntoView().pipe(
              Deadline.within("1 second"),
              Effect.result
            )
            assert(Result.isFailure(result) && Deadline.isTimeout(result.failure))
            assert.strictEqual(yield* frame.locator("#out").readText, "")
          })),
        timeout
      )

      it.effect(
        "watches each iframe once to scroll an element in still ones into view",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* newPage
            const child = fixtureUrl(
              origin,
              `<!doctype html><style>body{margin:0;height:2000px}</style>
            <p id="far" style="position:absolute;top:1000px">far</p><output id="out" style="position:fixed"></output>
            <script>onscroll = () => out.textContent = "scrolled"</script>`
            )
            const middle = fixtureUrl(origin, `<iframe src="${child}"></iframe>`)
            yield* page.goto(fixtureUrl(origin, `<iframe src="${middle}" style="height:250px"></iframe>`), {
              waitUntil: "load"
            })
            const outer = page.frame(page.locator("iframe"))
            const frame = outer.frame(outer.locator("iframe"))
            const far = frame.locator("#far")
            yield* frame.locator("#out").readText
            assert(far instanceof LocatorImpl)
            const adapter = far.owner.runtime.model.adapter
            const descriptor = Object.getOwnPropertyDescriptor(adapter, "evaluate")!
            const original = adapter.evaluate
            let watches = 0
            let collects = 0
            let samples = 0
            yield* Effect.acquireRelease(
              Effect.sync(() => {
                Object.defineProperty(adapter, "evaluate", {
                  ...descriptor,
                  value: ((realm, call) => {
                    const arg = call.arguments[0]
                    if (arg?._tag === "Value" && arg.value.type === "string") {
                      if (arg.value.value.includes(`"watch":`)) watches++
                      if (arg.value.value.includes(`"collect":`)) collects++
                      if (arg.value.value.includes(`"Measure"`)) samples++
                    }
                    return original(realm, call)
                  }) as typeof adapter.evaluate
                })
              }),
              () => Effect.sync(() => Object.defineProperty(adapter, "evaluate", descriptor))
            )
            yield* far.scrollIntoView().pipe(Deadline.within("5 seconds"))
            yield* frame.locator("#out").pipe(Expect.toHaveText("scrolled"))
            assert.deepStrictEqual({ watches, collects, samples }, { watches: 2, collects: 2, samples: 0 })
          })),
        timeout
      )

      it.effect("retries a frame-bounds NoMatch response", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() =>
            `<iframe srcdoc='<a id="go" href="#">Go</a><output id="out"></output>${recordsClick}'></iframe>`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            const locator = page.frame(page.locator("iframe")).locator("#go")
            assert(locator instanceof LocatorImpl)
            const adapter = locator.owner.runtime.model.adapter
            const descriptor = Object.getOwnPropertyDescriptor(adapter, "evaluate")!
            const original = adapter.evaluate
            let reads = 0
            yield* Effect.acquireRelease(
              Effect.sync(() => {
                Object.defineProperty(adapter, "evaluate", {
                  ...descriptor,
                  value: ((realm, call) => {
                    const arg = call.arguments[0]
                    if (
                      call.functionDeclaration === Engine.run && arg?._tag === "Value" && arg.value.type === "string" &&
                      JSON.parse(arg.value.value).op === "frame"
                    ) {
                      reads++
                      if (reads === 1) {
                        return Effect.succeed(
                          {
                            _tag: "Value",
                            value: { type: "string", value: JSON.stringify({ _tag: "NoMatch" }) }
                          } as const
                        )
                      }
                    }
                    return original(realm, call)
                  }) as typeof adapter.evaluate
                })
              }),
              () => Effect.sync(() => Object.defineProperty(adapter, "evaluate", descriptor))
            )
            yield* locator.click().pipe(Deadline.within("2 seconds"))
            assert.isAtLeast(reads, 2)
            const event = JSON.parse(yield* page.frame(page.locator("iframe")).locator("#out").readText) as {
              target: string
            }
            assert.strictEqual(event.target, "go")
          }))
        }), timeout)

      for (
        const [title, parent] of [
          [
            "whose first line its parent's scrolling ancestor clips",
            (frame: string) =>
              `<style>body{margin:0}#s{position:absolute;left:20px;top:20px;width:300px;height:100px;overflow:auto}iframe{display:block;width:280px;height:300px;border:0}</style><div id="s">${frame}</div><script>s.scrollTop=24</script>`
          ],
          [
            "whose first line an overlay in its parent covers",
            (frame: string) =>
              `<style>body{margin:0}iframe{position:absolute;left:20px;top:20px;width:300px;height:200px;border:0}#o{position:absolute;left:0;top:0;width:400px;height:44px;background:#fff}</style>${frame}<div id="o"></div>`
          ]
        ] as const
      ) {
        it.effect(`clicks a wrapped link in an iframe ${title}`, () =>
          Effect.gen(function*() {
            const inner =
              `<!doctype html><style>body{margin:0;font:16px/24px monospace;width:240px}</style><a id="go" href="#go">${
                Array(6).fill("abcdefghij").join(" ")
              }</a><output id="out"></output>${recordsClick}`
            const { url } = yield* fixture(() => `<!doctype html>${parent(`<iframe srcdoc='${inner}'></iframe>`)}`)
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url, { waitUntil: "load" })
              const frame = page.frame(page.locator("iframe"))
              yield* frame.locator("#go").click().pipe(Deadline.within("1 second"))
              assert.strictEqual(JSON.parse(yield* frame.locator("#out").readText).target, "go")
            }))
          }), timeout)
      }

      for (const coveredIn of ["outer", "middle"] as const) {
        it.effect(
          `selects a later fragment through nested cross-origin frames covered in ${coveredIn}`,
          () =>
            Effect.gen(function*() {
              const { origin, crossSite } = yield* site
              const leaf =
                `<!doctype html><style>body{margin:0;font:16px/24px monospace;width:240px}</style><a id="go" href="#">${
                  Array(6).fill("abcdefghij").join(" ")
                }</a><output id="out"></output>${recordsClick}`
              const cover =
                `<div id="cover" style="position:absolute;left:0;top:0;width:400px;height:24px;background:white"></div>`
              const middle = `<style>body{margin:0}iframe{width:300px;height:150px;border:0}</style><iframe src="${
                fixtureUrl(origin, leaf)
              }"></iframe>${coveredIn === "middle" ? cover : ""}`
              const html = `<style>body{margin:0}iframe{width:300px;height:160px;border:0}</style><iframe src="${
                fixtureUrl(crossSite, middle)
              }"></iframe>${coveredIn === "outer" ? cover : ""}`
              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* newPage
                yield* page.goto(fixtureUrl(origin, html), { waitUntil: "load" })
                const outer = page.frame(page.locator("iframe"))
                const inner = outer.frame(outer.locator("iframe"))
                yield* inner.locator("#go").click().pipe(Deadline.within("1 second"))
                const event = JSON.parse(yield* inner.locator("#out").readText) as { target: string; y: number }
                assert.strictEqual(event.target, "go")
                assert.isAtLeast(event.y, 24)
                assert.isBelow(event.y, 48)
              }))
            }),
          timeout
        )
      }

      it.effect(
        "keeps an opener alive when its popup closes with focus in a frame nested in another origin's",
        () =>
          Effect.gen(function*() {
            // Stock WebKit reports a popup as the browser's page, not its opener's, so there is no popup to read.
            if (!(yield* supports("popups.opener"))) return
            const { origin, crossSite } = yield* site
            const leaf = `<button onclick="this.textContent='clicked'">go</button>`
            const middle = `<iframe src="${fixtureUrl(origin, leaf)}"></iframe>`
            const nested = `<iframe src="${fixtureUrl(crossSite, middle)}"></iframe>`
            const opener = `<button data-url="${fixtureUrl(origin, nested).replaceAll("&", "&amp;")}"
            onclick="window.open(this.dataset.url)">open</button>`
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(fixtureUrl(origin, opener), { waitUntil: "load" })
              const opened = yield* Popup.next(page)
              yield* page.locator("button").click()
              const popup = yield* opened
              const outer = popup.frame(popup.locator("iframe"))
              const button = outer.frame(outer.locator("iframe")).locator("button")
              yield* button.click()
              yield* button.pipe(Expect.toHaveText("clicked"))
              yield* popup.close()
              assert.strictEqual(yield* page.locator("button").readText, "open")
            }))
          }),
        timeout
      )

      it.effect("keeps a frame's focus when another frame of its origin is removed", () =>
        Effect.gen(function*() {
          // Without focus emulation a page behind another reports no focus, so there is nothing to keep.
          if (!(yield* supports("emulation.focus"))) return
          const { origin, crossSite } = yield* site
          // The frame answers the page, since stock WebKit can't evaluate in a frame.
          const child = fixtureUrl(
            crossSite,
            `<input><script>onmessage=e=>e.source.postMessage(document.hasFocus(),"*")</script>`
          )
          const html = `<iframe id="first" src="${child}"></iframe><iframe id="second" src="${child}"></iframe>`
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(fixtureUrl(origin, html), { waitUntil: "load" })
            const second = page.frame(page.locator("#second"))
            yield* second.locator("input").click()
            // A page opened later takes the browser's own focus, so only focus emulation keeps the first one's.
            yield* newPage
            const focused = page.evaluateInMainWorld(() =>
              new Promise<boolean>((resolve) => {
                addEventListener("message", (event) => resolve(event.data), { once: true })
                document.querySelector<HTMLIFrameElement>("#second")!.contentWindow!.postMessage("focus?", "*")
              })
            )
            assert.isTrue(yield* focused)
            yield* page.evaluateInMainWorld(() => document.querySelector("#first")!.remove())
            assert.isTrue(yield* focused)
          }))
        }), timeout)

      it.effect("gives focus to a frame that navigates out of its page's renderer", () =>
        Effect.gen(function*() {
          if (!(yield* supports("emulation.focus"))) return
          const { origin, crossSite } = yield* site
          // A third site on loopback: Chromium resolves `*.localhost` itself, and macOS answers on no other address
          const third = origin.replace("127.0.0.1", "other.localhost")
          const home = fixtureUrl(origin, `<button onclick="this.textContent='clicked'">go</button>`)
          const away = fixtureUrl(
            third,
            `<a href="${home.replaceAll("&", "&amp;")}">back</a><input><script>
              onmessage=e=>e.source.postMessage(document.hasFocus(),"*")</script>`
          )
          const start = fixtureUrl(origin, `<a href="${away.replaceAll("&", "&amp;")}">away</a>`)
          const middle = `<iframe src="${start.replaceAll("&", "&amp;")}"></iframe>`
          const html = `<iframe src="${fixtureUrl(crossSite, middle).replaceAll("&", "&amp;")}"></iframe><p>open</p>`
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(fixtureUrl(origin, html), { waitUntil: "load" })
            const outer = page.frame(page.locator("iframe"))
            const inner = outer.frame(outer.locator("iframe"))
            yield* inner.locator("a").click()
            yield* inner.locator("input").click()
            // A page opened later takes the browser's own focus, so only focus emulation keeps the first one's.
            yield* newPage
            const focused = page.evaluateInMainWorld(() =>
              new Promise<boolean>((resolve) => {
                addEventListener("message", (event) => resolve(event.data), { once: true })
                document.querySelector("iframe")!.contentWindow![0]!.postMessage("focus?", "*")
              })
            )
            assert.isTrue(yield* focused)
          }))
        }), timeout)

      it.effect(
        "keeps a page alive as a frame that navigated into its renderer is removed",
        () =>
          Effect.gen(function*() {
            if (!(yield* supports("emulation.focus"))) return
            const { origin, crossSite } = yield* site
            // A third site on loopback: Chromium resolves `*.localhost` itself, and macOS answers on no other address
            const third = origin.replace("127.0.0.1", "other.localhost")
            const home = fixtureUrl(origin, `<button onclick="this.textContent='clicked'">go</button>`)
            const away = fixtureUrl(third, `<a href="${home.replaceAll("&", "&amp;")}">in</a>`)
            const middle = `<iframe src="${away.replaceAll("&", "&amp;")}"></iframe>`
            const html = `<iframe src="${fixtureUrl(crossSite, middle).replaceAll("&", "&amp;")}"></iframe><p>open</p>`
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(fixtureUrl(origin, html), { waitUntil: "load" })
              const outer = page.frame(page.locator("iframe"))
              const inner = outer.frame(outer.locator("iframe"))
              yield* inner.locator("a").click()
              yield* inner.locator("button").click()
              yield* inner.locator("button").pipe(Expect.toHaveText("clicked"))
              // A page opened later takes the browser's own focus, which would otherwise hide the crash.
              yield* newPage
              yield* page.evaluateInMainWorld(() => document.querySelector("iframe")!.remove())
              assert.strictEqual(yield* page.locator("p").readText, "open")
            }))
          }),
        timeout
      )

      it.effect(
        "keeps the page focused when a returning frame removes itself in its first script",
        () =>
          Effect.gen(function*() {
            if (!(yield* supports("emulation.focus"))) return
            const { origin, crossSite } = yield* site
            const third = origin.replace("127.0.0.1", "other.localhost")
            const home = fixtureUrl(origin, `<script>top.document.querySelector("iframe").remove()</script>`)
            const away = fixtureUrl(third, `<script>onmessage=()=>location.href=${JSON.stringify(home)}</script>`)
            const middle = `<iframe src="${away}"></iframe>`
            const html = `<iframe src="${fixtureUrl(crossSite, middle)}"></iframe>`
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(fixtureUrl(origin, html), { waitUntil: "load" })
              yield* newPage
              const focused = page.evaluateInMainWorld(() => document.hasFocus())
              assert.isTrue(yield* focused)
              // The new document can remove its enclosing iframe before the adapter hears back from its session.
              yield* page.evaluateInMainWorld(() => window[0]![0]!.postMessage("go", "*"))
              yield* page.locator("iframe").pipe(Expect.toHaveCount(0))
              assert.isTrue(yield* focused)
            }))
          }),
        timeout
      )

      const siblingFocus = Effect.fnUntraced(function*(sandboxed: boolean) {
        if (!(yield* supports("emulation.focus"))) return
        const { origin, crossSite } = yield* site
        const third = origin.replace("127.0.0.1", "other.localhost")
        const child = fixtureUrl(
          crossSite,
          `<input><script>onmessage=e=>e.source.postMessage(document.hasFocus(),"*")</script>`
        )
        const attributes = sandboxed ? `sandbox="allow-scripts"` : ""
        const html = `<iframe ${attributes} id="first" src="${child}"></iframe>
              <iframe ${attributes} id="second" src="${child}"></iframe>`
        yield* Effect.scoped(Effect.gen(function*() {
          // WebKit cannot export an opaque origin's storage when checking the shared context.
          const open = sandboxed ? (yield* Browser.newContext()).newPage : newPage
          const page = yield* open
          yield* page.goto(fixtureUrl(origin, html), { waitUntil: "load" })
          yield* page.frame(page.locator("#second")).locator("input").click()
          yield* open
          const focused = page.evaluateInMainWorld(() =>
            new Promise<boolean>((resolve) => {
              addEventListener("message", (event) => resolve(event.data), { once: true })
              document.querySelector<HTMLIFrameElement>("#second")!.contentWindow!.postMessage("focus?", "*")
            })
          )
          assert.isTrue(yield* focused)
          yield* page.evaluateInMainWorld(
            (url) =>
              new Promise<void>((resolve) => {
                const first = document.querySelector<HTMLIFrameElement>("#first")!
                first.onload = () => resolve()
                first.src = url
              }),
            fixtureUrl(third, "<p>away</p>")
          )
          assert.isTrue(yield* focused)
        }))
      })

      it.effect(
        "keeps a frame's focus when another frame of its origin navigates to another",
        () => siblingFocus(false),
        timeout
      )

      it.effect(
        "keeps a sandboxed frame's focus when its sandboxed sibling navigates to another site",
        () => siblingFocus(true),
        timeout
      )

      it.effect(
        "waits for an offscreen explicit drop point during a synthetic or trial drag",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<button id="source" draggable="true" style="position:fixed;left:100px">Drag</button>
            <div id="target" style="position:fixed;left:-60px;top:10px;width:100px;height:40px"
              ondragover="event.preventDefault()" ondrop="this.textContent = event.clientX"></div>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url, { waitUntil: "load" })
              const target = page.locator("#target")
              const drag = (trial: boolean) =>
                page.locator("#source").dragTo(target, { targetPosition: { x: 10, y: 10 }, html: "synthetic", trial })
                  .pipe(Deadline.within("1 second"), Effect.result)
              // A drag checks its target while holding the page's input permit, so overlapping drags would spend each
              // other's deadlines waiting for it
              const outcomes = [yield* drag(false), yield* drag(true)]
              const dropped = yield* target.readText
              for (const outcome of outcomes) {
                assert(outcome._tag === "Failure", `drag succeeded; drop clientX: ${dropped}`)
                const error = outcome.failure
                assert(Deadline.isTimeout(error), String(error))
                assert(
                  error.history.some((entry) => (entry.value as { _tag: string })._tag === "OutsideViewport"),
                  JSON.stringify(error.history)
                )
              }
              assert.strictEqual(dropped, "")
            }))
          }),
        timeout
      )

      it.effect(
        "delivers a synthetic drop at the checked centre of a partly visible target",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<button id="source" draggable="true" style="position:fixed;left:100px">Drag</button>
            <div id="target" style="position:fixed;left:-60px;top:10px;width:100px;height:40px"
              ondragover="event.preventDefault()" ondrop="this.textContent = event.clientX"></div>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url, { waitUntil: "load" })
              const target = page.locator("#target")
              yield* page.locator("#source").dragTo(target, { html: "synthetic" })
              // The visible part spans [0, 40), so its centre is 20.
              assert.strictEqual(yield* target.readText, "20")
            }))
          }),
        timeout
      )

      it.effect(
        "fails a drag at once when its target is ambiguous or invalid, and waits for a missing one",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.setContent(`<button id="source" onclick="window.clicks++">Drag</button>
              <button id="other" onclick="window.clicks++">Other</button>
              <div class="drop">A</div><div class="drop">B</div>
              <iframe srcdoc="<p id='inside'>one</p>"></iframe><iframe srcdoc="<p id='inside'>two</p>"></iframe>
              <script>window.clicks = 0</script>`)
            const source = page.locator("#source")
            const clicks = page.evaluateInMainWorld(() => (globalThis as unknown as { clicks: number }).clicks)
            let clicked = 0
            for (
              const [target, reason] of [
                [page.locator(".drop"), "StrictViolation"],
                [page.locator("div[["), "InvalidInput"],
                [page.frame(page.locator("iframe")).locator("#inside"), "StrictViolation"],
                [page.frame(page.locator("#other")).locator("#inside"), "WrongElement"]
              ] as const
            ) {
              const expected = yield* target.click().pipe(Deadline.within("5 seconds"), Effect.flip)
              const error = yield* source.dragTo(target).pipe(Deadline.within("5 seconds"), Effect.flip)
              assert(Locator.isLocatorError(error), String(error))
              assert(Locator.isLocatorError(expected), String(expected))
              assert.strictEqual(error.reason._tag, reason, error.message)
              assert.strictEqual(error.operation, "Locator.dragTo")
              assert.strictEqual(error.locator, expected.locator)
              assert.strictEqual(error.diagnostics.dispatch._tag, "NotSent")
              // This click arms no guard of its own, which would replace one the failed drag left armed, so that one
              // would stop it
              yield* page.locator("#other").click({ checks: { receivesPointer: false } })
              yield* source.click()
              clicked += 2
              assert.strictEqual(yield* clicks, clicked)
            }

            const dragging = yield* source.dragTo(page.locator("#late")).pipe(Effect.forkChild)
            yield* Effect.sleep("500 millis")
            yield* page.evaluateInMainWorld(() => {
              const late = document.createElement("div")
              late.id = "late"
              late.textContent = "Late"
              late.onmouseup = () => late.textContent = "dropped"
              document.body.prepend(late)
            })
            yield* Fiber.join(dragging)
            assert.strictEqual(yield* page.locator("#late").readText, "dropped")
          })),
        timeout
      )

      for (const mode of ["wholly covered", "explicit covered", "disabled pointer checks", "drag target"] as const) {
        it.effect(`preserves ${mode} through parent coverage`, () =>
          Effect.gen(function*() {
            const inner =
              `<!doctype html><style>body{margin:0;font:16px/24px monospace;width:240px}</style><a id="go" href="#">${
                Array(6).fill("abcdefghij").join(" ")
              }</a><output id="out"></output>${recordsClick}`
            const { url } = yield* fixture(() =>
              `<style>body{margin:0}iframe{position:absolute;left:20px;top:20px;width:300px;height:150px;border:0}</style><iframe srcdoc='${inner}'></iframe><div id="cover" style="position:absolute;left:0;top:0;width:400px;height:200px"></div>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url, { waitUntil: "load" })
              const frame = page.frame(page.locator("iframe"))
              const target = frame.locator("#go")
              if (mode === "disabled pointer checks") {
                yield* target.click({ trial: true, checks: { receivesPointer: false } }).pipe(
                  Deadline.within("1 second")
                )
              } else if (mode === "drag target") {
                assert(target instanceof LocatorImpl)
                const point = yield* target.pointOf(undefined, undefined, {}).pipe(Operation.named("test.dragTarget"))
                assert(point._tag === "Point")
                const expected = yield* page.evaluateInMainWorld(() => {
                  const rect = document.querySelector("iframe")!.contentDocument!.querySelector("#go")!
                    .getClientRects()[0]!
                  return { x: 20 + (rect.left + rect.right) / 2, y: 20 + (rect.top + rect.bottom) / 2 }
                })
                assert.deepStrictEqual({ x: point.point.x, y: point.point.y }, expected)
              } else {
                const error = yield* target.click({
                  position: mode === "explicit covered" ? { x: 2, y: 2 } : undefined
                }).pipe(Deadline.within("1 second"), Effect.flip)
                assert(Deadline.isTimeout(error), String(error))
                assert(error.history.some((e) => {
                  const value = e.value as { _tag: string; by?: string }
                  return value._tag === "Covered" && value.by?.includes("#cover")
                }))
              }
              assert.strictEqual(yield* frame.locator("#out").readText, "")
            }))
          }), timeout)
      }

      // Input into a cross-site frame goes on its own session on Chromium, where the browser doesn't hit-test the
      // parent: the parent's cover refuses the click before anything is sent
      it.effect("refuses a click into a cross-site frame its parent covers", () =>
        Effect.gen(function*() {
          const { origin, crossSite } = yield* site
          const inner =
            `<!doctype html><style>body{margin:0}</style><button id="go" style="width:100px;height:40px">Go</button><output id="out"></output>${recordsClick}`
          const html =
            `<style>body{margin:0}iframe{position:absolute;left:20px;top:20px;width:300px;height:150px;border:0}</style><iframe src="${
              fixtureUrl(crossSite, inner)
            }"></iframe><div id="cover" style="position:absolute;left:0;top:0;width:400px;height:200px"></div>`
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(fixtureUrl(origin, html), { waitUntil: "load" })
            const frame = page.frame(page.locator("iframe"))
            const error = yield* frame.locator("#go").click().pipe(Deadline.within("1 second"), Effect.flip)
            assert(Deadline.isTimeout(error), String(error))
            assert(error.history.some((e) => {
              const value = e.value as { _tag: string; by?: string }
              return value._tag === "Covered" && value.by?.includes("#cover")
            }))
            assert.strictEqual(yield* frame.locator("#out").readText, "")
          }))
        }), timeout)

      // A frame of the page's origin takes the page's coordinates as they are, with no lookup on any backend
      it.effect("clicks by coordinates into a frame of the page's origin", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          const inner =
            `<!doctype html><style>body{margin:0}</style><button id="go" style="width:100px;height:40px">Go</button><script>document.getElementById("go").addEventListener("click", (e) => parent.postMessage(e.target.id + ":" + e.isTrusted, "*"))</script>`
          const html =
            `<style>body{margin:0}iframe{position:absolute;left:20px;top:20px;width:300px;height:150px;border:0}</style><iframe src="${
              fixtureUrl(origin, inner)
            }"></iframe><output id="out"></output><script>addEventListener("message", (e) => { ${
              say("String(e.data)")
            } })</script>`
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(fixtureUrl(origin, html), { waitUntil: "load" })
            yield* page.mouse.click({ x: 70, y: 40 })
            yield* page.locator("#out").pipe(Expect.toHaveText("go:true"))
          }))
        }), timeout)

      // A frame's own document says where input landed, as the offset from its button's centre in its coordinates
      const offCentre = (top: number, left = 170) =>
        `<!doctype html><style>html{scrollbar-width:none}body{margin:0;height:900px}</style><button id="go" aria-label="Go" style="position:absolute;left:${left}px;top:${top}px;width:20px;height:10px;border:0;padding:0;background:#f00"></button><output id="out"></output><script>addEventListener("click",e=>{const r=go.getBoundingClientRect();out.textContent=JSON.stringify({target:e.target.id,x:e.clientX-r.x-r.width/2,y:e.clientY-r.y-r.height/2})})</script>`
      const framed = (src: string, css: string) =>
        `<iframe style="position:absolute;left:40px;top:40px;width:300px;height:200px;border:7px solid;padding:11px;${css}" src="${src}"></iframe>`
      const assertCentred = Effect.fnUntraced(function*(frame: Pick<Page.Page, "locator">) {
        // Another process's document can take a moment to write what it saw
        const text = yield* frame.locator("#out").readText.pipe(
          Effect.repeat({ until: (text) => text !== "", times: 20, schedule: Schedule.spaced("50 millis") })
        )
        assert.notStrictEqual(text, "", "the frame saw no click")
        const seen = JSON.parse(text) as { target: string; x: number; y: number }
        assert.strictEqual(seen.target, "go", text)
        assert.closeTo(seen.x, 0, 2, text)
        assert.closeTo(seen.y, 0, 2, text)
      })

      it.effect("clicks in a frame translated inside a closed shadow root", () =>
        Effect.scoped(Effect.gen(function*() {
          const { origin } = yield* site
          // The frame counts its clicks, since what the first one wrote would answer for the second
          const child = fixtureUrl(
            (yield* site).origin,
            `${
              offCentre(40, 230)
            }<script>let n=0;addEventListener("click",()=>document.body.dataset.clicks=++n)</script>`
          )
          const page = yield* newPage
          // The iframe is in the light DOM. Only the ancestor moving its slot is inside the closed root.
          yield* page.goto(
            fixtureUrl(
              origin,
              `<!doctype html><body style="margin:0"><div id="widget">${framed(child, "")}</div>
                <script>widget.attachShadow({mode:"closed"}).innerHTML='<div style="translate:60px 20px"><slot></slot></div>'</script>`
            ),
            { waitUntil: "load" }
          )
          const frame = page.frame(page.locator("iframe"))
          assert.strictEqual(yield* frame.locator("#go").count, 1)
          yield* frame.locator("#go").click().pipe(Deadline.within("3 seconds"))
          yield* assertCentred(frame)
          yield* page.mouse.click({ x: 40 + 18 + 60 + 240, y: 40 + 18 + 20 + 45 })
          yield* assertCentred(frame)
          assert.deepStrictEqual(yield* frame.locator("body").readAttribute("data-clicks"), Option.some("2"))
        })), timeout)

      for (
        const { css, left, plane, title, top, where, world } of [
          {
            title: "a frame shifted by a CSS translation",
            css: "transform:translate(60px,20px)",
            where: "sameOrigin" as const,
            top: 40,
            left: 230
          },
          {
            title: "a cross-site frame on a straight horizontal motion path",
            css: "offset-path:path('M 180 160 H 350');offset-distance:25%",
            where: "crossSite" as const,
            top: 40,
            left: 230
          },
          {
            title: "a scaled frame, scrolling inside it",
            css: "transform:scale(.5)",
            where: "sameOrigin" as const,
            top: 500
          },
          {
            title: "a translated, scaled, and 3D-rotated cross-site frame",
            css: "transform:translate(100px,100px) scale(1.2) rotate3d(1,1,1,25deg)",
            where: "crossSite" as const,
            top: 3,
            left: 275
          },
          { title: "a zoomed frame", css: "zoom:1.5", where: "sameOrigin" as const, top: 90 },
          // Firefox puts a site in one process, whatever the origin
          {
            title: "a turned frame of the same site and another origin",
            css: "transform:scale(.8) rotate(20deg)",
            where: "sameSite" as const,
            top: 90
          },
          {
            title: "a flat turned frame under its parent's perspective",
            css: "transform:rotate(15deg)",
            world: "perspective:400px",
            where: "sameOrigin" as const,
            top: 90
          },
          {
            title: "a frame turned in its parent's perspective",
            css: "transform:rotateY(35deg)",
            world: "perspective:400px",
            where: "sameOrigin" as const,
            top: 90,
            plane: "3D" as const
          }
        ]
      ) {
        it.effect(`clicks an element in ${title}`, () =>
          Effect.scoped(Effect.gen(function*() {
            const served = yield* site
            const other = where === "sameSite" ? (yield* site).origin : undefined
            const child = fixtureUrl(
              where === "crossSite" ? served.crossSite : other ?? served.origin,
              offCentre(top, left)
            )
            const page = yield* newPage
            yield* page.goto(
              fixtureUrl(
                served.origin,
                `<!doctype html><style>body{margin:0}</style><div style="${world ?? ""}">${framed(child, css)}</div>`
              ),
              { waitUntil: "load" }
            )
            const frame = page.frame(page.locator("iframe"))
            // A backend without native point conversion can't map a point through a plane turned out of the page's
            if (plane === "3D" && !(yield* fullySupports("boundingBox.frameTransforms"))) {
              const error = yield* frame.locator("#go").click().pipe(Deadline.within("1 second"), Effect.flip)
              assert.include(error.message, "can't map a point through a frame")
              return
            }
            yield* frame.locator("#go").click().pipe(Deadline.within("3 seconds"))
            yield* assertCentred(frame)
          })), timeout)
      }

      it.effect(
        "clicks an element in a turned cross-site frame nested in a transformed frame",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { origin, crossSite } = yield* site
            const inner =
              `<iframe style="position:absolute;left:10px;top:10px;width:240px;height:140px;border:7px solid;padding:11px;transform:rotate(-30deg)" src="${
                fixtureUrl(crossSite, offCentre(100, 215))
              }"></iframe>`
            const middle = fixtureUrl(origin, `<!doctype html><style>body{margin:0}</style>${inner}`)
            const page = yield* newPage
            yield* page.goto(
              fixtureUrl(
                origin,
                `<!doctype html><style>body{margin:0}</style>${framed(middle, "transform:scale(.8) rotate(40deg)")}`
              ),
              { waitUntil: "load" }
            )
            const outer = page.frame(page.locator("iframe"))
            const frame = outer.frame(outer.locator("iframe"))
            yield* frame.locator("#go").click().pipe(Deadline.within("3 seconds"))
            yield* assertCentred(frame)
          })),
        timeout
      )

      it.effect("clicks by coordinates into a scaled cross-site frame", () =>
        Effect.scoped(Effect.gen(function*() {
          const { origin, crossSite } = yield* site
          const page = yield* newPage
          yield* page.goto(
            fixtureUrl(
              origin,
              `<!doctype html><style>body{margin:0}</style>${
                framed(fixtureUrl(crossSite, offCentre(90)), "transform:scale(.5);transform-origin:0 0")
              }`
            ),
            { waitUntil: "load" }
          )
          const frame = page.frame(page.locator("iframe"))
          assert.strictEqual(yield* frame.locator("#go").count, 1)
          // The content box starts 18px inside the frame's border box, and everything from there is at half size
          yield* page.mouse.click({ x: 40 + (18 + 180) / 2, y: 40 + (18 + 95) / 2 })
          yield* assertCentred(frame)
        })), timeout)

      it.effect(
        "clicks by coordinates in and beside a cross-site frame inside a scaled frame",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { origin, crossSite } = yield* site
            const inner = `<iframe style="position:absolute;left:0;top:0;width:200px;height:120px;border:0" src="${
              fixtureUrl(crossSite, offCentre(90))
            }"></iframe>`
            const middle = fixtureUrl(origin, offCentre(150, 250) + inner)
            const page = yield* newPage
            yield* page.goto(
              fixtureUrl(
                origin,
                `<!doctype html><style>body{margin:0}</style>${
                  framed(middle, "transform:scale(.5);transform-origin:0 0")
                }`
              ),
              { waitUntil: "load" }
            )
            const outer = page.frame(page.locator("iframe"))
            const frame = outer.frame(outer.locator("iframe"))
            assert.strictEqual(yield* frame.locator("#go").count, 1)
            yield* page.mouse.click({ x: 40 + (18 + 180) / 2, y: 40 + (18 + 95) / 2 })
            yield* assertCentred(frame)
            yield* page.mouse.click({ x: 40 + (18 + 260) / 2, y: 40 + (18 + 155) / 2 })
            yield* assertCentred(outer)
          })),
        timeout
      )

      it.effect(
        "clicks by coordinates into a perspective-turned frame on another port",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { origin } = yield* site
            const other = (yield* site).origin
            assert.notStrictEqual(new URL(other).port, new URL(origin).port)
            const page = yield* newPage
            yield* page.goto(
              fixtureUrl(
                origin,
                `<!doctype html><style>body{margin:0}</style><div style="perspective:400px">${
                  framed(fixtureUrl(other, offCentre(95, 140)), "transform:rotateY(35deg)")
                }</div>`
              ),
              { waitUntil: "load" }
            )
            const frame = page.frame(page.locator("iframe"))
            assert.strictEqual(yield* frame.locator("#go").count, 1)
            // Rotation about the frame's centre leaves the button's centre at the same page point.
            yield* page.mouse.click({ x: 40 + 18 + 150, y: 40 + 18 + 100 })
            yield* assertCentred(frame)
          })),
        timeout
      )

      it.effect(
        "clicks by coordinates into a translated frame on another port",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { origin } = yield* site
            const other = (yield* site).origin
            const page = yield* newPage
            yield* page.goto(
              fixtureUrl(
                origin,
                `<!doctype html><style>body{margin:0}</style>${
                  framed(fixtureUrl(other, offCentre(40, 230)), "transform:translate(60px,20px)")
                }`
              ),
              { waitUntil: "load" }
            )
            const frame = page.frame(page.locator("iframe"))
            assert.strictEqual(yield* frame.locator("#go").count, 1)
            yield* page.mouse.click({ x: 40 + 18 + 60 + 240, y: 40 + 18 + 20 + 45 })
            yield* assertCentred(frame)
          })),
        timeout
      )

      it.effect("drags from a frame to a point outside its viewport", () =>
        Effect.scoped(Effect.gen(function*() {
          const { origin } = yield* site
          const page = yield* newPage
          const child = fixtureUrl(
            origin,
            `<button id="handle">Drag</button><script>
              handle.onpointerdown = () => parent.document.querySelector("output").textContent = "down"
              onpointerup = () => parent.document.querySelector("output").textContent += " up"
            </script>`
          )
          yield* page.goto(
            fixtureUrl(
              origin,
              `<!doctype html>${framed(child, "")}
              <button id="end" style="position:absolute;left:400px;top:350px">End</button>
              <output></output><script>onpointerup = () => document.querySelector("output").textContent += " up"</script>`
            ),
            { waitUntil: "load" }
          )
          const frame = page.frame(page.locator("iframe"))
          yield* frame.locator("#handle").dragTo(page.locator("#end")).pipe(Deadline.within("3 seconds"))
          assert.strictEqual(yield* page.locator("output").readText, "down up")
        })), timeout)

      it.effect("refuses input by coordinates into a frame it can't map", () =>
        Effect.scoped(Effect.gen(function*() {
          // Every backend with native point conversion maps the frame
          if (yield* fullySupports("boundingBox.frameTransforms")) return
          const { origin, crossSite } = yield* site
          const page = yield* newPage
          yield* page.goto(
            fixtureUrl(
              origin,
              `<!doctype html><style>body{margin:0}</style><div style="perspective:400px">${
                framed(fixtureUrl(crossSite, offCentre(90)), "transform:rotateY(35deg)")
              }</div>`
            ),
            { waitUntil: "load" }
          )
          const frame = page.frame(page.locator("iframe"))
          assert.strictEqual(yield* frame.locator("#go").count, 1)
          const error = yield* page.mouse.click({ x: 190, y: 140 }).pipe(Effect.flip)
          assert.deepInclude((error as { readonly reason: unknown }).reason, {
            _tag: "Unsupported",
            capability: "boundingBox.frameTransforms"
          })
          assert.strictEqual(yield* frame.locator("#out").readText, "")
        })), timeout)

      it.effect("captures an element in a scaled frame", () =>
        Effect.scoped(Effect.gen(function*() {
          const { origin } = yield* site
          const page = yield* newPage
          yield* page.goto(
            fixtureUrl(
              origin,
              `<!doctype html><style>body{margin:0}</style>${
                framed(fixtureUrl(origin, offCentre(90)), "transform:scale(.5)")
              }`
            ),
            { waitUntil: "load" }
          )
          const target = page.frame(page.locator("iframe")).locator("#go")
          const shot = yield* page.screenshot({ area: { element: target } }).pipe(Deadline.within("3 seconds"))
          const view = new DataView(shot.buffer, shot.byteOffset, shot.byteLength)
          const size = { width: view.getUint32(16), height: view.getUint32(20) }
          assert.closeTo(size.width, 10, 1, JSON.stringify(size))
          assert.closeTo(size.height, 5, 1, JSON.stringify(size))
          const red = pngRegion(shot, { x: 0, y: 0, ...size })
            .filter((pixel) => pixel[0]! > 240 && pixel[1]! < 10 && pixel[2]! < 10)
          assert.isAtLeast(red.length, 36, "pixels of the red button")
        })), timeout)

      for (const mode of ["visible control", "explicit scroll control", "automatic scroll"] as const) {
        it.effect(`clicks a wholly hidden nested-scroller link: ${mode}`, () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<!doctype html><style>body{margin:0}#s{position:absolute;left:20px;top:100px;width:240px;height:60px;overflow:auto}#go{display:block;width:100px;height:24px;margin-top:${
                mode === "visible control" ? 0 : 120
              }px}#tail{height:160px}</style><div id="s"><a id="go" href="#go">Click me</a><div id="tail"></div></div><output id="out"></output><script>document.querySelector('#go').addEventListener('click',e=>{e.preventDefault();document.querySelector('#out').textContent=String(e.isTrusted)})</script>`
            )
            const page = yield* SharedContext.newPage
            yield* page.goto(url, { waitUntil: "load" })
            const geometry = () =>
              page.evaluateInMainWorld(() => {
                const target = document.querySelector("#go")!
                const scroller = document.querySelector("#s")!
                const r = target.getBoundingClientRect()
                const s = scroller.getBoundingClientRect()
                return {
                  left: r.left,
                  right: r.right,
                  top: r.top,
                  bottom: r.bottom,
                  scrollerTop: s.top + scroller.clientTop,
                  scrollerBottom: s.top + scroller.clientTop + scroller.clientHeight,
                  viewportWidth: innerWidth,
                  viewportHeight: innerHeight,
                  scrollTop: scroller.scrollTop,
                  hit: document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2)?.tagName
                }
              })
            const before = yield* geometry()
            assert.isAbove(before.left, 0)
            assert.isBelow(before.right, before.viewportWidth)
            assert.isAbove(before.top, 0)
            assert.isBelow(before.bottom, before.viewportHeight)
            assert.strictEqual(before.scrollTop, 0)
            if (mode === "visible control") {
              assert.isAtLeast(before.top, before.scrollerTop)
              assert.isAtMost(before.bottom, before.scrollerBottom)
              assert.strictEqual(before.hit, "A")
            } else {
              assert.isAtLeast(before.top, before.scrollerBottom)
              // The hit is the document background, with no overlay in this fixture.
              assert.strictEqual(before.hit, "HTML")
            }
            const target = page.locator("#go")
            if (mode === "explicit scroll control") {
              yield* target.scrollIntoView().pipe(Deadline.within("1 second"))
              const after = yield* geometry()
              assert.isAbove(after.scrollTop, 0)
              assert.isAtLeast(after.top, after.scrollerTop)
              assert.isAtMost(after.bottom, after.scrollerBottom)
              assert.strictEqual(after.hit, "A")
            }
            const error = yield* target.click().pipe(
              Deadline.within("1 second"),
              Effect.match({ onFailure: (error) => error, onSuccess: () => undefined })
            )
            if (error !== undefined) {
              assert(Deadline.isTimeout(error), String(error))
              assert(error.history.some((entry) => (entry.value as { _tag: string })._tag === "Covered"))
              assert.deepStrictEqual(yield* geometry(), before)
              assert.strictEqual(yield* page.locator("#out").readText, "")
              return yield* Effect.fail(error)
            }
            assert.strictEqual(yield* page.locator("#out").readText, "true")
          })), timeout)
      }

      for (
        const mode of [
          "horizontal",
          "multiple",
          "pointer disabled",
          "viewport disabled",
          "explicit",
          "overlay",
          "escape"
        ] as const
      ) {
        it.effect(
          `scrolls ancestor clipping independently of coverage: ${mode}`,
          () =>
            Effect.scoped(Effect.gen(function*() {
              const hidden = mode !== "overlay" && mode !== "escape"
              const { url } = yield* fixture(() =>
                `<!doctype html><style>body{margin:0}#s{position:absolute;left:20px;top:100px;width:240px;height:60px;overflow:auto}#inner{width:${
                  mode === "multiple" ? 400 : 240
                }px;height:${
                  mode === "multiple" ? 80 : 260
                }px;overflow:auto}#go{display:block;width:100px;height:24px;margin-top:${
                  hidden && mode !== "horizontal" ? 120 : 0
                }px;margin-left:${mode === "horizontal" ? 300 : 0}px;${
                  mode === "escape" ? "position:fixed;left:300px;top:100px" : ""
                }}#tail{width:600px;height:300px}</style><div id="s"><div id="inner"><a id="go" href="#">Go</a><div id="tail"></div></div></div>${
                  mode === "overlay" ? "<div style=\"position:fixed;inset:0;background:white\"></div>" : ""
                }<output id="out"></output><script>go.onclick=e=>{e.preventDefault();out.textContent=JSON.stringify({trusted:e.isTrusted,x:e.offsetX,y:e.offsetY,clientY:e.clientY,top:go.getBoundingClientRect().top})}</script>`
              )
              const page = yield* SharedContext.newPage
              yield* page.goto(url, { waitUntil: "load" })
              const scrolls = () =>
                page.evaluateInMainWorld(() =>
                  ["s", "inner"].map((id) => {
                    const el = document.getElementById(id)!
                    return { x: el.scrollLeft, y: el.scrollTop }
                  })
                )
              const before = yield* scrolls()
              const error = yield* page.locator("#go").click({
                checks: { inViewport: mode !== "viewport disabled", receivesPointer: mode !== "pointer disabled" },
                position: mode === "explicit" ? { x: 7, y: 9 } : undefined
              }).pipe(
                Deadline.within("1 second"),
                Effect.match({ onFailure: (error) => error, onSuccess: () => undefined })
              )
              if (mode === "viewport disabled" || mode === "overlay") {
                assert(Deadline.isTimeout(error), String(error))
                // The overlay's target is at the top of both scrollers, where no alignment moves them
                assert.deepStrictEqual(yield* scrolls(), before)
                assert.strictEqual(yield* page.locator("#out").readText, "")
              } else {
                assert.strictEqual(error, undefined, String(error))
                const click = JSON.parse(yield* page.locator("#out").readText)
                assert.strictEqual(click.trusted, true)
                const after = yield* scrolls()
                if (mode === "escape") assert.deepStrictEqual(after, before)
                else assert.notDeepEqual(after, before)
                if (mode === "horizontal") assert.isAbove(after[1]!.x, 0)
                if (mode === "multiple") {
                  assert.isAbove(after[0]!.y, 0)
                  assert.isAbove(after[1]!.y, 0)
                }
                if (mode === "explicit") {
                  if (yield* fullySupports("input.fractionalPointer")) {
                    assert.deepStrictEqual({ x: click.x, y: click.y }, { x: 7, y: 9 })
                  } else {
                    // Whole-pixel delivery: Firefox rounds the point sent, within half a pixel, and WebKit truncates
                    // it, landing up to a pixel above.
                    assert.strictEqual(click.x, 7, JSON.stringify(click))
                    assertQuantized(name, click.clientY, click.top + 9, JSON.stringify(click))
                  }
                }
              }
            })),
          timeout
        )
      }

      // A covered target in view is scrolled with the next alignment of a cycle (end, center, start), instantly,
      // and checked again; with the inViewport check off nothing scrolls
      for (const mode of ["header", "strip", "everything", "viewport disabled"] as const) {
        it.effect(`scrolls a covered target to another alignment: ${mode}`, () =>
          Effect.scoped(Effect.gen(function*() {
            const cover = mode === "strip"
              ? "left:0;right:0;top:0;bottom:60px"
              : mode === "everything"
              ? "inset:0"
              : "left:0;right:0;top:0;height:100px"
            const { url } = yield* fixture(() =>
              `<!doctype html><style>html{${
                mode === "strip" ? "scroll-behavior:smooth" : ""
              }}body{margin:0;height:3000px}#cover{position:fixed;z-index:1;${cover};background:#ccc}#go{position:absolute;left:20px;top:1000px;width:100px;height:40px}</style><div id="cover"></div><button id="go">Go</button><output id="out"></output><script>go.onclick=e=>out.textContent=String(e.isTrusted)</script>`
            )
            const page = yield* SharedContext.newPage
            yield* page.goto(url, { waitUntil: "load" })
            // The target is in view, under the cover: at 40 px, or at 300 px for the strip's
            yield* page.evaluateInMainWorld((top: number) =>
              new Promise<void>((resolve) => {
                scrollTo({ top, behavior: "instant" })
                requestAnimationFrame(() =>
                  requestAnimationFrame(() => {
                    const seen: Array<number> = []
                    ;(window as unknown as { seen: Array<number> }).seen = seen
                    addEventListener("scroll", () => seen.push(scrollY))
                    resolve()
                  })
                )
              }), mode === "strip" ? 700 : 960)
            const seen = page.evaluateInMainWorld(() => (window as unknown as { seen: Array<number> }).seen)
            const error = yield* page.locator("#go").click({
              checks: { inViewport: mode !== "viewport disabled" }
            }).pipe(
              Deadline.within("1 second"),
              Effect.match({ onFailure: (error) => error, onSuccess: () => undefined })
            )
            if (mode === "header" || mode === "strip") {
              assert.strictEqual(error, undefined, String(error))
              assert.strictEqual(yield* page.locator("#out").readText, "true")
              // Instant, despite the page's smooth scrolling: one scroll, and a second at most
              if (mode === "strip") assert.isAtMost((yield* seen).length, 2, JSON.stringify(yield* seen))
              return
            }
            assert(Deadline.isTimeout(error), String(error))
            assert(
              error.history.some((entry) => (entry.value as { _tag: string })._tag === "Covered"),
              JSON.stringify(error.history)
            )
            assert.strictEqual(yield* page.locator("#out").readText, "")
            if (mode === "everything") {
              assert.isAtLeast(new Set(yield* seen).size, 3, JSON.stringify(yield* seen))
            } else {
              assert.deepStrictEqual(yield* seen, [])
              assert.strictEqual(yield* page.evaluateInMainWorld(() => scrollY), 960)
            }
          })), timeout)
      }

      it.effect(
        "preserves an explicit offset at a half-pixel padding-box origin",
        () =>
          Effect.scoped(Effect.gen(function*() {
            // Preserve the post-scroll geometry from the Firefox failure: (20, 110.5), with offset (7, 9).
            const { url } = yield* fixture(() =>
              `<!doctype html><style>body{margin:0}#go{position:absolute;left:20px;top:110.5px;display:block;width:100px;height:24px}</style><a id="go" href="#">Go</a><output id="out"></output><script>go.onpointerdown=e=>window.pointerY=e.clientY;go.onclick=e=>{e.preventDefault();out.textContent=JSON.stringify({trusted:e.isTrusted,x:e.offsetX,y:e.offsetY,clientY:e.clientY,pointerY:window.pointerY,top:go.getBoundingClientRect().top})}</script>`
            )
            const page = yield* SharedContext.newPage
            yield* page.goto(url, { waitUntil: "load" })
            yield* page.locator("#go").click({ position: { x: 7, y: 9 } })
            const click = JSON.parse(yield* page.locator("#out").readText)
            assert.isTrue(click.trusted)
            assert.strictEqual(click.top, 110.5)
            if (yield* fullySupports("input.fractionalPointer")) {
              assert.deepStrictEqual({ x: click.x, y: click.y }, { x: 7, y: 9 }, JSON.stringify(click))
              assert.strictEqual(click.pointerY, click.top + 9, JSON.stringify(click))
            } else {
              // Whole-pixel delivery: Firefox rounds the point sent, within half a pixel, and WebKit truncates it,
              // landing up to a pixel above. A half-pixel point can't tell the two apart; the quarter-pixel click
              // below can.
              assert.strictEqual(click.x, 7, JSON.stringify(click))
              assertQuantized(name, click.clientY, click.top + 9, JSON.stringify(click))
            }
            // A quarter-pixel point (119.75): rounding delivers 120 and truncation 119.
            yield* page.locator("#go").click({ position: { x: 7, y: 9.25 } })
            const quarter = JSON.parse(yield* page.locator("#out").readText)
            assert.isTrue(quarter.trusted)
            assert.strictEqual(quarter.x, 7, JSON.stringify(quarter))
            if (yield* fullySupports("input.fractionalPointer")) {
              assert.strictEqual(quarter.pointerY, quarter.top + 9.25, JSON.stringify(quarter))
            } else {
              assertQuantized(name, quarter.clientY, quarter.top + 9.25, JSON.stringify(quarter))
            }
          })),
        timeout
      )

      // An explicit position far inside an element larger than the viewport is scrolled into view itself, in the
      // page and in a scrolling container. At (1900, 1910) of a 6000 px button, none of the element's alignments
      // (start, center, end) brings the point into view.
      for (const scroller of ["page", "container"] as const) {
        it.effect(
          `scrolls an explicit position on a large element into view: ${scroller}`,
          () =>
            Effect.scoped(Effect.gen(function*() {
              // A default button: border-box sizing, its own padding, and the body's margin
              const button = `<button id="go" style="width:6000px;height:6000px;border-width:8px">Go</button>`
              const { url } = yield* fixture(() =>
                `<!doctype html>${
                  scroller === "container"
                    ? `<div style="width:200px;height:200px;overflow:auto">${button}</div>`
                    : button
                }<output id="out"></output><script>go.onclick=e=>out.textContent=JSON.stringify({trusted:e.isTrusted,x:e.offsetX,y:e.offsetY})</script>`
              )
              const page = yield* SharedContext.newPage
              yield* page.goto(url, { waitUntil: "load" })
              yield* page.locator("#go").click({ position: { x: 1900, y: 1910 } }).pipe(Deadline.within("1 second"))
              const click = JSON.parse(yield* page.locator("#out").readText)
              assert.deepStrictEqual(click, { trusted: true, x: 1900, y: 1910 })
            })),
          timeout
        )
      }

      it.effect(
        "scrolls an explicit position on a large element into view in an odd-sized scrollport",
        () =>
          Effect.scoped(Effect.gen(function*() {
            // An odd scrollport puts the centered scroll target at a half-pixel (N + 0.5). overflow:hidden has no
            // scrollbars, so its client box is 201x201 on every platform regardless of scrollbar metrics.
            const button = `<button id="go" style="width:6000px;height:6000px;border-width:8px">Go</button>`
            const record =
              `<output id="out"></output><script>go.onclick=e=>out.textContent=JSON.stringify({trusted:e.isTrusted,x:e.offsetX,y:e.offsetY})</script>`
            const container = yield* fixture(() =>
              `<!doctype html><div style="width:201px;height:201px;overflow:hidden">${button}</div>${record}`
            )
            const page = yield* SharedContext.newPage
            yield* page.goto(container.url, { waitUntil: "load" })
            yield* page.locator("#go").click({ position: { x: 1900, y: 1910 } }).pipe(Deadline.within("1 second"))
            const containerClick = JSON.parse(yield* page.locator("#out").readText)
            let viewportClick = { trusted: true, x: 1900, y: 1910 }
            if (yield* supports("emulation.viewport")) {
              const doc = yield* fixture(() => `<!doctype html>${button}${record}`)
              yield* page.emulate({ viewport: { width: 641, height: 481 } })
              yield* page.goto(doc.url, { waitUntil: "load" })
              yield* page.locator("#go").click({ position: { x: 1900, y: 1910 } }).pipe(Deadline.within("1 second"))
              viewportClick = JSON.parse(yield* page.locator("#out").readText)
            }
            assert.deepStrictEqual(
              { container: containerClick, viewport: viewportClick },
              {
                container: { trusted: true, x: 1900, y: 1910 },
                viewport: { trusted: true, x: 1900, y: 1910 }
              }
            )
          })),
        timeout
      )

      it.effect(
        "preserves an explicit click offset in a frame at a half-pixel origin",
        () =>
          Effect.scoped(Effect.gen(function*() {
            // The frame's centre at 100.5 CSS pixels is pixel 111 in the page. Keeping the button at a
            // half-pixel origin makes that centre reachable even with whole-pixel scroll offsets.
            const { origin } = yield* site
            const child = fixtureUrl(
              origin,
              `<!doctype html><style>html { scrollbar-width:none } body { margin:0 }</style>
             <button id="go" style="position:relative;left:.5px;top:.5px;width:6000px;height:6000px;border:0;padding:0">Go</button>
             <output id="out"></output><script>go.onclick=e=>out.textContent=JSON.stringify([e.offsetX,e.offsetY])</script>`
            )
            const url = fixtureUrl(
              origin,
              `<!doctype html><iframe style="position:fixed;left:10.5px;top:10.5px;width:201px;height:201px;border:0" src="${child}"></iframe>`
            )
            const page = yield* SharedContext.newPage
            yield* page.goto(url, { waitUntil: "load" })
            const frame = page.frame(page.locator("iframe"))
            yield* frame.locator("#go").click({ position: { x: 1900, y: 1910 } }).pipe(Deadline.within("1 second"))
            assert.deepStrictEqual(JSON.parse(yield* frame.locator("#out").readText), [1900, 1910])
          })),
        timeout
      )

      it.effect(
        "clicks an explicit position in the visible corner of a horizontally mirrored scroller",
        () =>
          Effect.scoped(Effect.gen(function*() {
            // Only the top-right corner is visible. Reflecting X leaves the bottom border below that corner.
            // Start partway across so the scroller has room to move in either direction.
            const { url } = yield* fixture(() =>
              `<!doctype html><style>
                #s { position:fixed;left:-150px;top:calc(100vh - 40px);width:200px;height:200px;
                     overflow:auto;transform:scaleX(-1);border-bottom:80px solid }
                #go { display:block;width:6000px;height:100px;border:0;padding:0 }
              </style><div id="s"><button id="go">Go</button></div><output id="out"></output>
              <script>s.scrollLeft=3000</script>${recordsClick}`
            )
            const page = yield* SharedContext.newPage
            yield* page.goto(url, { waitUntil: "load" })
            yield* page.locator("#go").click({ position: { x: 1900, y: 10 }, checks: { receivesPointer: false } })
              .pipe(Deadline.within("1 second"))
            assert.strictEqual(JSON.parse(yield* page.locator("#out").readText).target, "go")
          })),
        timeout
      )

      it.effect(
        "scrolls an explicit position inside a reflected scrollport",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<!doctype html><style>body{margin:0}</style><div id="s" style="width:200px;height:200px;overflow:auto;transform:scaleX(-1)"><button id="go" style="display:block;width:6000px;height:100px;border:0;padding:0">Go</button></div><output id="out"></output>${recordsClick}`
            )
            const page = yield* SharedContext.newPage
            yield* page.goto(url, { waitUntil: "load" })
            // Prove the requested viewport offset can be exposed by this scroller, then restore the initial state.
            const reachable = yield* page.evaluateInMainWorld(() => {
              const scroller = document.getElementById("s")!
              const target = document.getElementById("go")!
              scroller.scrollLeft = 4000
              const rect = target.getBoundingClientRect()
              const exposed = document.elementFromPoint(rect.left + 1900, rect.top + 10) === target
              scroller.scrollLeft = 0
              return exposed
            })
            assert.strictEqual(reachable, true)
            yield* page.locator("#go").click({ position: { x: 1900, y: 10 } }).pipe(Deadline.within("1 second"))
            assert.strictEqual(JSON.parse(yield* page.locator("#out").readText).target, "go")
          })),
        timeout
      )

      it.effect(
        "scrolls an explicit position out from under the border of a half-turned scrollport",
        () =>
          Effect.scoped(Effect.gen(function*() {
            // The half turn draws the left and top borders at the right and bottom, over the requested point. Without
            // the pointer check, only the viewport check's scroll can bring the point out.
            const { url } = yield* fixture(() =>
              `<!doctype html><style>body{margin:0}</style><div id="s" style="width:200px;height:200px;overflow:auto;border:solid red;border-width:60px 0 0 60px;transform:rotate(180deg)"><button id="go" style="display:block;width:6000px;height:6000px;border:0;padding:0">Go</button></div><output id="out"></output><script>s.scrollTo(2000,2000)</script>${recordsClick}`
            )
            const page = yield* SharedContext.newPage
            yield* page.goto(url, { waitUntil: "load" })
            yield* page.locator("#go").click({ position: { x: 4030, y: 4030 }, checks: { receivesPointer: false } })
              .pipe(
                Deadline.within("1 second")
              )
            assert.strictEqual(JSON.parse(yield* page.locator("#out").readText).target, "go")
          })),
        timeout
      )

      it.effect(
        "scrolls an explicit position past a vertical overlay in a rotated scroller",
        () =>
          Effect.scoped(Effect.gen(function*() {
            // The overlay covers the diagonal from the top left to the bottom right of the rotated box.
            // The button is exposed on both sides of it.
            const page = yield* SharedContext.newPage
            yield* page.setContent(
              `<!doctype html><style>body{margin:0;overflow:hidden}</style>
              <div style="position:absolute;left:200px;top:200px;width:200px;height:200px;overflow:hidden;transform:rotate(35deg);">
                <button id="go" style="display:block;width:6000px;height:6000px;border:0;padding:0">Go</button>
              </div><div style="position:fixed;background:red;left:230px;top:0;width:140px;height:100vh"></div><output id="out"></output>${recordsClick}`
            )
            yield* page.locator("#go").click({ position: { x: 4178, y: 4178 } }).pipe(Deadline.within("1 second"))
            assert.strictEqual(JSON.parse(yield* page.locator("#out").readText).target, "go")
          })),
        timeout
      )

      it.effect(
        "aligns an explicit position at the exposed top or bottom of a vertically scrolling skewed box",
        () =>
          Effect.scoped(Effect.gen(function*() {
            // Only the top or the bottom 30 px of the box are clear, where the point's line of travel crosses it
            const page = yield* SharedContext.newPage
            for (
              const [overlay, x] of [["top:230px;height:100vh", 3020], ["top:0;height:370px", 3170]] as const
            ) {
              yield* page.setContent(
                `<!doctype html><style>body{margin:0;overflow:hidden}</style>
                <div style="position:absolute;left:200px;top:200px;width:200px;height:200px;overflow:hidden;transform:skewX(45deg);">
                  <button id="go" style="display:block;width:180px;height:6000px;border:0;padding:0">Go</button>
                </div><div style="position:fixed;background:red;left:0;width:100vw;${overlay}"></div><output id="out"></output>${recordsClick}`
              )
              yield* page.locator("#go").click({ position: { x, y: 3000 } }).pipe(Deadline.within("1 second"))
              assert.strictEqual(JSON.parse(yield* page.locator("#out").readText).target, "go")
            }
          })),
        timeout
      )

      it.effect(
        "scrolls a point just beyond a skewed scroller's edge with pointer checks off",
        () =>
          Effect.scoped(Effect.gen(function*() {
            // The horizontal scroll leaves the point one pixel into the bottom border.
            const page = yield* SharedContext.newPage
            yield* page.setContent(
              `<!doctype html><style>body{margin:0;overflow:hidden}</style>
              <div style="position:absolute;left:200px;top:200px;width:200px;height:200px;overflow:hidden;transform:skewY(45deg);border:5px solid red">
                <button id="go" style="display:block;width:6000px;height:6000px;border:0;padding:0">Go</button>
              </div><output id="out"></output>${recordsClick}`
            )
            yield* page.locator("#go").click({ position: { x: 3000, y: 3201 }, checks: { receivesPointer: false } })
              .pipe(Deadline.within("1 second"))
            assert.strictEqual(JSON.parse(yield* page.locator("#out").readText).target, "go")
          })),
        timeout
      )

      it.effect(
        "scrolls display: contents text past a boxless ancestor whose transform does not apply",
        () =>
          Effect.scoped(Effect.gen(function*() {
            // Neither a box-less wrapper nor an inline box draws its transform, though a browser reports it, a ruby's
            // included. A skew taken from one would tilt an axis of the scroller, placing the text at the left edge
            // well outside the short scrollport. In a wide box turned by 45 degrees, even a small skew does.
            const page = yield* SharedContext.newPage
            const short = { turn: "", width: 400, height: 45, box: "" }
            const long = {
              turn: "transform:rotate(45deg);transform-origin:100px 300px",
              width: 3200,
              height: 24,
              box: ""
            }
            const wrappers = [
              { ...short, tag: "div", style: "display:contents;transform:skewY(45deg)" },
              { ...short, tag: "span", style: "transform:skewY(45deg)" },
              { ...short, tag: "div", style: "display:contents;transform:skewX(20deg)", box: "transform:skewY(45deg)" },
              { ...short, tag: "span", style: "transform:skewX(20deg)", box: "transform:skewY(45deg)" },
              { ...long, tag: "span", style: "transform:skewY(1deg)" },
              { ...long, tag: "ruby", style: "transform:skewY(1deg)" }
            ]
            for (const { box, height, style, tag, turn, width } of wrappers) {
              yield* page.setContent(
                `<!doctype html><style>body{margin:0;overflow:hidden}</style>
                <div style="${turn}">
                  <${tag} style="${style}">
                    <div style="position:absolute;left:100px;top:300px;width:${width}px;height:${height}px;overflow:hidden;${box}">
                      <div style="height:1000px"></div><span id="go" style="display:contents">hi</span><div style="height:1000px"></div>
                    </div>
                  </${tag}>
                </div><output id="out"></output>${recordsClick}`
              )
              yield* page.locator("#go").click().pipe(Deadline.within("1 second"))
              assert.strictEqual(JSON.parse(yield* page.locator("#out").readText).target, "go", `${tag} ${style}`)
            }
          })),
        timeout
      )

      it.effect(
        "scrolls display: contents text into view in a skewed box with one axis to scroll",
        () =>
          Effect.scoped(Effect.gen(function*() {
            // The text is at the left of a wide, low box, where a perpendicular horizontal axis misplaces it
            const page = yield* SharedContext.newPage
            yield* page.setContent(
              `<!doctype html><style>body{margin:0;overflow:hidden}</style>
              <div style="position:absolute;left:100px;top:200px;width:600px;height:40px;overflow:hidden;transform:skewX(45deg)">
                <div style="height:1000px"></div><span id="go" style="display:contents">hi</span><div style="height:1000px"></div>
              </div><output id="out"></output>${recordsClick}`
            )
            yield* page.locator("#go").click().pipe(Deadline.within("1 second"))
            assert.strictEqual(JSON.parse(yield* page.locator("#out").readText).target, "go")
          })),
        timeout
      )

      it.effect(
        "scrolls an explicit position between snap points in a quarter-turned scroller",
        () =>
          Effect.scoped(Effect.gen(function*() {
            // Both offsets snap every 500 px, and only (4000, 4500) shows the point. Which of them a relative scroll
            // snaps to depends on the way it travels.
            const offsets = Array.from({ length: 12 }, (_, index) => index * 500)
            const marks = offsets.flatMap((top) =>
              offsets.map((left) =>
                `<i style="position:absolute;top:${top}px;left:${left}px;width:1px;height:1px;scroll-snap-align:start"></i>`
              )
            ).join("")
            const page = yield* SharedContext.newPage
            yield* page.setContent(
              `<!doctype html><style>body{margin:0;overflow:hidden}</style>
              <div style="position:absolute;left:200px;top:200px;width:200px;height:200px;overflow:auto;transform:rotate(90deg);scroll-snap-type:both mandatory">
                <button id="go" style="display:block;width:6000px;height:6000px;border:0;padding:0">Go</button>${marks}
              </div><output id="out"></output>${recordsClick}`
            )
            yield* page.locator("#go").click({ position: { x: 1480, y: 4080 } }).pipe(Deadline.within("1 second"))
            assert.strictEqual(JSON.parse(yield* page.locator("#out").readText).target, "go")
          })),
        timeout
      )

      it.effect(
        "scrolls an explicit position out from under the border of a quarter-turned scrollport",
        () =>
          Effect.scoped(Effect.gen(function*() {
            // The quarter turn draws the wide left border along the top, over the box's centre, and moves the point
            // across the page as the box scrolls down.
            const { url } = yield* fixture(() =>
              `<!doctype html><style>body{margin:0}</style><div id="s" style="position:absolute;left:100px;top:200px;width:100px;height:120px;overflow:auto;border:solid red;border-width:0 0 0 200px;transform:rotate(90deg)"><button id="go" style="display:block;width:6000px;height:6000px;border:0;padding:0">Go</button></div><output id="out"></output>${recordsClick}`
            )
            const page = yield* SharedContext.newPage
            yield* page.goto(url, { waitUntil: "load" })
            yield* page.locator("#go").click({ position: { x: 4090, y: 1900 } }).pipe(Deadline.within("1 second"))
            assert.strictEqual(JSON.parse(yield* page.locator("#out").readText).target, "go")
          })),
        timeout
      )

      it.effect(
        "scrolls an explicit position inside a scrollport turned by 45 degrees",
        () =>
          Effect.scoped(Effect.gen(function*() {
            // Each scroll offset moves the point as far across the page as down it. The position is from the corner of
            // the button's bounding box, which lies outside the turned button.
            const { url } = yield* fixture(() =>
              `<!doctype html><style>body{margin:0}</style><div id="s" style="position:absolute;left:200px;top:200px;width:200px;height:200px;overflow:auto;transform:rotate(45deg)"><button id="go" style="display:block;width:6000px;height:6000px;border:0;padding:0">Go</button></div><output id="out"></output>${recordsClick}`
            )
            const page = yield* SharedContext.newPage
            yield* page.goto(url, { waitUntil: "load" })
            yield* page.locator("#go").click({ position: { x: 4236, y: 2694 } }).pipe(Deadline.within("1 second"))
            assert.strictEqual(JSON.parse(yield* page.locator("#out").readText).target, "go")
          })),
        timeout
      )

      it.effect(
        "scrolls an explicit position inside a quarter-turned scrollport with one axis to scroll",
        () =>
          Effect.scoped(Effect.gen(function*() {
            // Only the box's own horizontal offset can move, which moves the point down the page. The point starts
            // outside the box along that page axis only, so the offset that looks like it should move it can't.
            const { url } = yield* fixture(() =>
              `<!doctype html><style>body{margin:0}</style><div style="position:absolute;left:200px;top:200px;width:200px;height:200px;overflow:auto;transform:rotate(90deg)"><button id="go" style="display:block;width:6000px;height:100px;border:0;padding:0">Go</button></div><output id="out"></output>${recordsClick}`
            )
            const page = yield* SharedContext.newPage
            yield* page.goto(url, { waitUntil: "load" })
            yield* page.locator("#go").click({ position: { x: 50, y: 1900 } }).pipe(Deadline.within("1 second"))
            assert.strictEqual(JSON.parse(yield* page.locator("#out").readText).target, "go")
          })),
        timeout
      )

      it.effect(
        "aligns a covered explicit position inside a quarter-turned scrollport",
        () =>
          Effect.scoped(Effect.gen(function*() {
            // The overlay covers the lower half of the box, the point's place when it is at the centre or at the end.
            const { url } = yield* fixture(() =>
              `<!doctype html><style>body{margin:0}</style><div style="position:absolute;left:200px;top:200px;width:200px;height:200px;overflow:auto;transform:rotate(90deg)"><button id="go" style="display:block;width:6000px;height:6000px;border:0;padding:0">Go</button></div><div style="position:absolute;left:200px;top:300px;width:200px;height:100px;background:red"></div><output id="out"></output>${recordsClick}`
            )
            const page = yield* SharedContext.newPage
            yield* page.goto(url, { waitUntil: "load" })
            yield* page.locator("#go").click({ position: { x: 4090, y: 1900 } }).pipe(Deadline.within("1 second"))
            assert.strictEqual(JSON.parse(yield* page.locator("#out").readText).target, "go")
          })),
        timeout
      )

      it.effect(
        "scrolls an explicit position into the part of a quarter-turned scrollport in view",
        () =>
          Effect.scoped(Effect.gen(function*() {
            // Only a strip along the top of the turned box is on screen, so the middle of its scrollport isn't
            const { url } = yield* fixture(() =>
              `<!doctype html><style>body{margin:0;overflow:hidden}</style><div style="position:fixed;left:-200px;top:calc(100vh + 350px);width:1200px;height:200px;overflow:auto;transform:rotate(90deg)"><button id="go" style="display:block;width:6000px;height:6000px;border:0;padding:0">Go</button></div><output id="out"></output>${recordsClick}`
            )
            const page = yield* SharedContext.newPage
            yield* page.goto(url, { waitUntil: "load" })
            yield* page.locator("#go").click({ position: { x: 3000, y: 3000 } }).pipe(Deadline.within("1 second"))
            assert.strictEqual(JSON.parse(yield* page.locator("#out").readText).target, "go")
          })),
        timeout
      )

      it.effect(
        "aligns a covered explicit position within the part of a quarter-turned scrollport in view",
        () =>
          Effect.scoped(Effect.gen(function*() {
            // The overlay covers the middle of the strip on screen
            const { url } = yield* fixture(() =>
              `<!doctype html><style>body{margin:0;overflow:hidden}</style><div style="position:fixed;overflow:auto;left:-200px;top:calc(100vh + 350px);width:1200px;height:200px;transform:rotate(90deg)"><button id="go" style="display:block;width:6000px;height:6000px;border:0;padding:0">Go</button></div><div style="position:fixed;left:300px;top:calc(100vh - 100px);width:200px;height:100px;background:red"></div><output id="out"></output>${recordsClick}`
            )
            const page = yield* SharedContext.newPage
            yield* page.goto(url, { waitUntil: "load" })
            yield* page.locator("#go").click({ position: { x: 3000, y: 3000 } }).pipe(Deadline.within("1 second"))
            assert.strictEqual(JSON.parse(yield* page.locator("#out").readText).target, "go")
          })),
        timeout
      )

      it.effect(
        "leaves a scroller at its end there when the page brings an explicit position into view",
        () =>
          Effect.scoped(Effect.gen(function*() {
            // The scroller straddles the viewport's bottom edge, and the point is just below that edge. It would stay
            // in the scroller's view if measuring the scroller left it short of its end.
            const { url } = yield* fixture(() =>
              `<!doctype html><style>body{margin:0;height:5000px}</style><div style="height:calc(100vh - 100px)"></div><div id="s" style="width:200px;height:300px;overflow:auto"><button id="go" style="display:block;width:100px;height:2000px;border:0;padding:0">Go</button></div><output id="out"></output><script>s.scrollTop=1700</script>${recordsClick}`
            )
            const page = yield* SharedContext.newPage
            yield* page.goto(url, { waitUntil: "load" })
            yield* page.locator("#go").click({ position: { x: 10, y: 1810 } }).pipe(Deadline.within("1 second"))
            assert.strictEqual(JSON.parse(yield* page.locator("#out").readText).target, "go")
            const at = yield* page.evaluateInMainWorld(() => ({
              scroller: document.getElementById("s")!.scrollTop,
              page: window.scrollY > 0
            }))
            assert.deepStrictEqual(at, { scroller: 1700, page: true })
          })),
        timeout
      )

      for (const behavior of ["scroll-behavior:smooth", "scroll-snap-type:both mandatory"] as const) {
        it.effect(`scrolls an explicit position with ${behavior}`, () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<!doctype html><div style="width:200px;height:200px;overflow:auto;${behavior}"><button id="go" style="width:6000px;height:6000px;border-width:8px;scroll-snap-align:start">Go</button></div><output id="out"></output><script>go.onclick=e=>out.textContent=JSON.stringify({x:e.offsetX,y:e.offsetY})</script>`
            )
            const page = yield* SharedContext.newPage
            yield* page.goto(url, { waitUntil: "load" })
            yield* page.locator("#go").click({ position: { x: 1900, y: 1910 } }).pipe(Deadline.within("1 second"))
            assert.deepStrictEqual(JSON.parse(yield* page.locator("#out").readText), { x: 1900, y: 1910 })
          })), timeout)
      }

      it.effect(
        "leaves an unrelated scroller unchanged when clicking an explicit position",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<!doctype html><div id="s" style="width:100px;height:100px;overflow:auto"><div style="height:1000px"></div><button id="go" style="position:fixed;left:300px;top:300px;width:100px;height:40px">Go</button></div><output id="out"></output>${recordsClick}`
            )
            const page = yield* SharedContext.newPage
            yield* page.goto(url, { waitUntil: "load" })
            const before = yield* page.evaluateInMainWorld(async () => {
              const scroller = document.getElementById("s")!
              scroller.scrollTo({ top: 10.5, behavior: "instant" })
              await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
              scroller.setAttribute("data-scrolls", "0")
              scroller.addEventListener("scroll", () => {
                scroller.setAttribute("data-scrolls", String(Number(scroller.getAttribute("data-scrolls")) + 1))
              })
              return scroller.scrollTop
            })
            yield* page.locator("#go").click({ position: { x: 10, y: 10 } }).pipe(Deadline.within("1 second"))
            const after = yield* page.evaluateInMainWorld(async () => {
              await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
              const scroller = document.getElementById("s")!
              return { top: scroller.scrollTop, events: Number(scroller.getAttribute("data-scrolls")) }
            })
            assert.strictEqual(after.top, before, JSON.stringify({ before, after }))
            assert.strictEqual(after.events, 0, JSON.stringify({ before, after }))
            assert.strictEqual(JSON.parse(yield* page.locator("#out").readText).target, "go")
          })),
        timeout
      )

      for (const clipping of ["overflow:clip", "contain:paint"] as const) {
        it.effect(
          `viewport check alone does not scroll unrelated scrollers for ${clipping}`,
          () =>
            Effect.scoped(Effect.gen(function*() {
              const { url } = yield* fixture(() =>
                `<!doctype html><style>body{margin:0}#s{position:absolute;left:20px;top:100px;width:240px;height:150px;overflow:auto}#clip{display:flow-root;margin-top:80px;width:200px;height:40px;${clipping}}#go{display:block;margin-top:120px;width:100px;height:24px}#tail{height:600px}</style><div id="s"><div id="clip"><a id="go" href="#">Go</a></div><div id="tail"></div></div><output id="out"></output><script>go.onclick=e=>{e.preventDefault();out.textContent=String(e.isTrusted)}</script>`
              )
              const page = yield* SharedContext.newPage
              yield* page.goto(url, { waitUntil: "load" })
              const before = yield* page.evaluateInMainWorld(() => document.getElementById("s")!.scrollTop)
              const clipped = yield* page.evaluateInMainWorld(() => {
                const target = document.getElementById("go")!.getBoundingClientRect()
                const clip = document.getElementById("clip")!.getBoundingClientRect()
                return target.top >= clip.bottom
              })
              assert.strictEqual(clipped, true)
              // The viewport check alone: the pointer check would find the clipped target covered and scroll it to
              // other alignments. Without it, the click lands on what is at the point, and nothing scrolls
              yield* page.locator("#go").click({ checks: { receivesPointer: false } }).pipe(Deadline.within("1 second"))
              assert.strictEqual(yield* page.evaluateInMainWorld(() => document.getElementById("s")!.scrollTop), before)
              assert.strictEqual(yield* page.locator("#out").readText, "")
            })),
          timeout
        )
      }

      for (const viewport of [true, false]) {
        it.effect(
          `routes parent scroller checks across origins with inViewport=${viewport}`,
          () =>
            Effect.scoped(Effect.gen(function*() {
              const { origin, crossSite } = yield* site
              const leaf =
                `<style>body{margin:0}</style><a id="go" href="#">Go</a><output id="out"></output><script>go.onclick=e=>{e.preventDefault();out.textContent=String(e.isTrusted)}</script>`
              const html =
                `<style>body{margin:0}#s{position:absolute;left:20px;top:100px;width:240px;height:60px;overflow:auto}iframe{display:block;margin-top:120px;width:200px;height:40px;border:0}#tail{height:300px}</style><div id="s"><iframe src="${
                  fixtureUrl(crossSite, leaf)
                }"></iframe><div id="tail"></div></div>`
              const page = yield* SharedContext.newPage
              yield* page.goto(fixtureUrl(origin, html), { waitUntil: "load" })
              const frame = page.frame(page.locator("iframe"))
              const error = yield* frame.locator("#go").click({ checks: { inViewport: viewport } }).pipe(
                Deadline.within("1 second"),
                Effect.match({ onFailure: (error) => error, onSuccess: () => undefined })
              )
              const scroll = yield* page.evaluateInMainWorld(() => document.getElementById("s")!.scrollTop)
              if (viewport) {
                assert.strictEqual(error, undefined, String(error))
                assert.isAbove(scroll, 0)
                assert.strictEqual(yield* frame.locator("#out").readText, "true")
              } else {
                assert(Deadline.isTimeout(error), String(error))
                assert.strictEqual(scroll, 0)
                assert.strictEqual(yield* frame.locator("#out").readText, "")
              }
            })),
          timeout
        )
      }

      it.effect(
        "clicks a link in a frame wholly clipped by a parent-document scroller",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<!doctype html><style>body{margin:0}#s{position:absolute;left:20px;top:100px;width:240px;height:60px;overflow:auto}iframe{display:block;margin-top:120px;width:200px;height:40px;border:0}#tail{height:300px}</style><div id="s"><iframe srcdoc='<style>body{margin:0}</style><a id="go" href="#">Go</a><output id="out"></output><script>go.onclick=e=>{e.preventDefault();out.textContent=String(e.isTrusted)}</script>'></iframe><div id="tail"></div></div>`
            )
            const page = yield* SharedContext.newPage
            yield* page.goto(url, { waitUntil: "load" })
            // The frame lies inside the document viewport but wholly below the scroller's client area.
            const geometry = yield* page.evaluateInMainWorld(() => {
              const frame = document.querySelector("iframe")!.getBoundingClientRect()
              const scroller = document.getElementById("s")!.getBoundingClientRect()
              return { frameTop: frame.top, frameBottom: frame.bottom, scrollerBottom: scroller.bottom }
            })
            assert.isAtLeast(geometry.frameTop, geometry.scrollerBottom)
            assert.isBelow(geometry.frameBottom, 600)
            const frame = page.frame(page.locator("iframe"))
            const error = yield* frame.locator("#go").click().pipe(
              Deadline.within("1 second"),
              Effect.match({ onFailure: (error) => error, onSuccess: () => undefined })
            )
            assert.strictEqual(error, undefined, String(error))
            assert.strictEqual(yield* frame.locator("#out").readText, "true")
          })),
        timeout
      )

      // The parent's observers never report, so whether its scroller clips the frame is never answered. Unless the
      // frame is removed meanwhile, the parent gets no rendering update either, as when nothing is drawn.
      const unansweredClipping = Effect.fnUntraced(function*(remove: boolean) {
        const { url } = yield* fixture(() =>
          `<!doctype html><style>body{margin:0}#s{position:absolute;left:20px;top:100px;width:240px;height:60px;overflow:auto}iframe{display:block;margin-top:120px;width:200px;height:40px;border:0}#tail{height:300px}</style><div id="s"><iframe srcdoc='<a id="go" href="#">Go</a>'></iframe><div id="tail"></div></div>`
        )
        const page = yield* newPage
        yield* page.goto(url, { waitUntil: "load" })
        const link = page.frame(page.locator("iframe")).locator("#go")
        assert(link instanceof LocatorImpl)
        const adapter = link.owner.runtime.model.adapter
        const descriptor = Object.getOwnPropertyDescriptor(adapter, "evaluate")!
        const original = adapter.evaluate
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            Object.defineProperty(adapter, "evaluate", {
              ...descriptor,
              value: ((realm, call) => {
                const run = original(realm, call)
                if (call.functionDeclaration !== Engine.install) return run
                return Effect.andThen(
                  original(realm, {
                    ...call,
                    arguments: [],
                    functionDeclaration: `() => {
                      if (window !== top) return
                      // On the prototype: where the engine kept the constructor from the document's start, a
                      // replaced global never reaches it.
                      IntersectionObserver.prototype.observe = () => {
                        if (${remove}) setTimeout(() => document.querySelector("iframe")?.remove(), 100)
                      }
                      if (!${remove}) globalThis.requestAnimationFrame = () => 0
                    }`
                  }),
                  run
                )
              }) as typeof adapter.evaluate
            })
          }),
          () => Effect.sync(() => Object.defineProperty(adapter, "evaluate", descriptor))
        )
        const error = yield* link.click().pipe(
          Deadline.within("1 second"),
          Effect.match({ onFailure: (error) => error, onSuccess: () => undefined })
        )
        assert(error !== undefined && Deadline.isTimeout(error), `the click ended as: ${String(error)}`)
        return {
          message: error.message,
          history: error.history.map((entry) => (entry.value as { _tag: string })._tag),
          frames: yield* page.locator("iframe").count
        }
      })

      it.effect(
        "reports no rendered frame, not a missing element, when a frame's clipping goes unanswered",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { frames, history, message } = yield* unansweredClipping(false)
            assert.strictEqual(frames, 1)
            assert.include(message, "rendered no frame")
            assert.notInclude(history, "NoMatch")
          })),
        timeout
      )

      it.effect(
        "reports a frame removed while its clipping is unanswered as missing",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { frames, history } = yield* unansweredClipping(true)
            assert.strictEqual(frames, 0)
            assert.include(history, "NoMatch")
          })),
        timeout
      )

      for (const handlers of [false, true]) {
        for (
          const [attribute, reason] of [["disabled", "Disabled"], ["readonly", "ReadOnly"], ["inert", "Inert"]] as const
        ) {
          it.effect(
            `retains initial ${reason} when a later reply stalls with handlers=${handlers}`,
            () =>
              Effect.gen(function*() {
                const { url } = yield* fixture(() => `<input id="go" value="old" ${attribute}>`)
                yield* Effect.scoped(Effect.gen(function*() {
                  const page = yield* newPage
                  yield* page.goto(url, { waitUntil: "load" })
                  const locator = page.locator("#go")
                  assert(locator instanceof LocatorImpl)
                  yield* locator.isVisible
                  if (handlers) yield* page.addLocatorHandler(page.locator("#absent"), () => Effect.void)
                  const adapter = locator.owner.runtime.model.adapter
                  const original = adapter.evaluate
                  let observed = false
                  let stalled = false
                  const evaluate: typeof original = Effect.fnUntraced(function*(realm, call) {
                    const argument = call.arguments[0]
                    const engine = call.functionDeclaration === Engine.run ||
                      call.functionDeclaration === Engine.cooperate
                    const request = engine && argument?._tag === "Value" && argument.value.type === "string"
                      ? JSON.parse(argument.value.value) :
                      undefined
                    const hold = observed &&
                      (request?.op === "act" || request?.command === "start" || request?.command === "resume")
                    const result = yield* original(realm, call)
                    if (hold) {
                      stalled = true
                      yield* Effect.interruptible(Effect.sleep("1500 millis"))
                      return result
                    }
                    if (engine && result._tag === "Value" && result.value.type === "string") {
                      const decoded = JSON.parse(result.value.value)
                      const response = decoded._tag === "Done" ? decoded.response : decoded
                      if (
                        response._tag === "NotReady" && response.checked && response.reason._tag === reason
                      ) observed = true
                    }
                    return result
                  })
                  const bounded = BoundedAdapter.make({ evaluate } as unknown as Adapter.AdapterConnection)
                  yield* Effect.acquireRelease(
                    Effect.sync(() => Object.assign(adapter, { evaluate: bounded.evaluate })),
                    () =>
                      Effect.sync(() => {
                        Object.assign(adapter, { evaluate: original })
                      })
                  )
                  const error = yield* locator.fill("new").pipe(Deadline.within("1 second"), Effect.flip)
                  assert(Deadline.isTimeout(error), String(error))
                  assert.strictEqual(observed, true)
                  assert.strictEqual(stalled, true)
                  assert.deepStrictEqual(error.history.map((entry) => (entry.value as { _tag: string })._tag), [reason])
                  assert.strictEqual(yield* locator.readValue, "old")
                }))
              }),
            timeout
          )
        }
      }

      it.effect(
        "reports no NotStable for a still element whose click times out while covered",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<!doctype html><style>body{margin:0}#go{position:absolute;left:20px;top:20px;width:100px;height:40px}#cover{position:absolute;left:0;top:0;width:300px;height:200px}</style><button id="go">Go</button><div id="cover"></div>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url)
              const error = yield* page.locator("#go").click().pipe(Deadline.within("1 second"), Effect.flip)
              assert(Deadline.isTimeout(error), String(error))
              // The button never moves, so its unsettled baseline sample is not evidence that it was unstable
              assert.deepStrictEqual(
                error.history.map((entry) => (entry.value as { _tag: string })._tag),
                ["Covered"]
              )
            }))
          }),
        timeout
      )

      it.effect(
        "continues at center when a locator handler runs after the first covered scroll to end",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<!doctype html><style>body{margin:0}.cover{position:fixed;left:0;width:200px;background:red}</style>
              <div id="s" style="width:200px;height:200px;overflow:auto">
                <div style="height:1000px"></div><button id="go" style="display:block;width:100%;height:40px;border:0;padding:0">Go</button><div style="height:1000px"></div>
              </div>
              <div class="cover" id="upper" style="top:0;height:60px"></div>
              <div class="cover" id="middle" style="top:60px;height:80px"></div>
              <div class="cover" style="top:140px;height:60px"></div>
              <div id="trigger" hidden>Dismiss</div>
              <script>
                s.scrollTop=920
                s.onscroll=()=>{
                  if(s.scrollTop===840) trigger.hidden=false
                  if(s.scrollTop===920 && upper.hidden) middle.hidden=true
                }
              </script>`
            )
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            // No alignment is free at first. The handler frees start immediately, but center becomes free
            // only if the page gets its scroll event there.
            yield* page.addLocatorHandler(page.locator("#trigger"), () =>
              page.evaluateInMainWorld(() => {
                document.getElementById("trigger")!.hidden = true
                document.getElementById("upper")!.hidden = true
              }))
            yield* page.locator("#go").click()
            assert.strictEqual(yield* page.evaluateInMainWorld(() => document.getElementById("s")!.scrollTop), 920)
          })),
        timeout
      )

      it.effect(
        "starts stability over when a locator handler outlasts the round that called it",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() => `<button id="go">Go</button><div hidden>Overlay</div>`)
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            const button = page.locator("#go")
            assert(button instanceof LocatorImpl)
            let handled = false
            yield* page.addLocatorHandler(page.locator("div"), () =>
              Effect.gen(function*() {
                // Let the one-second round end while its callback has the page.
                yield* Effect.sleep("1100 millis")
                yield* page.evaluateInMainWorld(() => {
                  document.querySelector("div")!.hidden = true
                })
                handled = true
              }))
            const adapter = button.owner.runtime.model.adapter
            const original = adapter.evaluate
            let before = 0
            let after = 0
            let final = false
            const evaluate: typeof original = Effect.fnUntraced(function*(realm, call) {
              const argument = call.arguments[0]
              const command = call.functionDeclaration === Engine.cooperate && argument?._tag === "Value" &&
                  argument.value.type === "string"
                ? JSON.parse(argument.value.value) as Engine.CooperativeCommand
                : undefined
              if (command?.command === "start" && command.final) final = true
              const result = yield* original(realm, call)
              if (!final && command?.command === "resume" && command.decision !== "restart") {
                // A live session samples on invalidate too. An expired one just returns its saved answer.
                assert(result._tag === "Value" && result.value.type === "string")
                const reply = JSON.parse(result.value.value) as Engine.CooperativeResponse
                if (reply._tag !== "Check" && !(reply._tag === "Done" && reply.response._tag === "Ready")) return result
                if (handled) after++
                else if (++before === 3) {
                  // Show the trigger between samples, with the button still at the same coordinates.
                  yield* page.evaluateInMainWorld(() => {
                    document.querySelector("div")!.hidden = false
                  }).pipe(Effect.orDie)
                }
              }
              return result
            })
            yield* Effect.acquireRelease(
              Effect.sync(() => Object.assign(adapter, { evaluate })),
              () => Effect.sync(() => Object.assign(adapter, { evaluate: original }))
            )
            yield* button.click({ checks: { stable: { frames: 4 } } })
            assert.isTrue(handled)
            // The readiness check needs a fresh baseline and four further samples before the input permit.
            assert.isAtLeast(after, 5)
          })),
        timeout
      )

      it.effect(
        "clicks a still button when its rendering updates come too far apart for one round to settle it",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<!doctype html><button id="go">Go</button><output id="out"></output>${recordsClick}`
            )
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            const button = page.locator("#go")
            assert(button instanceof LocatorImpl)
            const adapter = button.owner.runtime.model.adapter
            const descriptor = Object.getOwnPropertyDescriptor(adapter, "evaluate")!
            const original = adapter.evaluate
            yield* Effect.acquireRelease(
              Effect.sync(() => {
                Object.defineProperty(adapter, "evaluate", {
                  ...descriptor,
                  value: ((realm, call) => {
                    const run = original(realm, call)
                    if (call.functionDeclaration !== Engine.install) return run
                    return Effect.andThen(
                      original(realm, {
                        ...call,
                        arguments: [],
                        // A round lasts a second at most, and the button is settled after two updates
                        functionDeclaration: `() => {
                          globalThis.requestAnimationFrame = (callback) => setTimeout(() => {
                            const root = document.documentElement
                            root.dataset.updates = Number(root.dataset.updates ?? 0) + 1
                            callback(performance.now())
                          }, 600)
                          globalThis.cancelAnimationFrame = (id) => clearTimeout(id)
                        }`
                      }),
                      run
                    )
                  }) as typeof adapter.evaluate
                })
              }),
              () => Effect.sync(() => Object.defineProperty(adapter, "evaluate", descriptor))
            )
            const result = yield* button.click().pipe(Deadline.within("4 seconds"), Effect.result)
            const updates = yield* page.evaluateInMainWorld(() => document.documentElement.dataset.updates)
            assert(
              Result.isSuccess(result),
              Result.isFailure(result)
                ? `${String(result.failure)} after ${updates} updates: ${
                  JSON.stringify(Deadline.isTimeout(result.failure) ? result.failure.history : [])
                }`
                : ""
            )
            assert.strictEqual(JSON.parse(yield* page.locator("#out").readText).target, "go")
          })),
        timeout
      )

      // With receivesPointer off, the click is sent to the first geometric centre and lands on whatever is there
      it.effect("clicks through to a cover when receivesPointer is disabled", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() =>
            `<!doctype html><style>body{margin:0}#go{position:absolute;left:20px;top:20px;width:100px;height:40px}#cover{position:absolute;left:0;top:0;width:300px;height:200px}</style><button id="go">Go</button><div id="cover"></div><script>window.clicks=[];go.addEventListener('click',()=>clicks.push('go'));cover.addEventListener('click',()=>clicks.push('cover'))</script>`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            yield* page.locator("#go").click({ checks: { receivesPointer: false } }).pipe(Deadline.within("1 second"))
            assert.deepStrictEqual(
              yield* page.evaluateInMainWorld(() => (window as unknown as { clicks: Array<string> }).clicks),
              [
                "cover"
              ]
            )
          }))
        }), timeout)

      it.effect("clicks a wrapped link whose first line a scrolling ancestor clips", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() =>
            `<!doctype html><style>body{margin:0;font:16px/24px monospace}#s{position:absolute;left:20px;top:100px;width:240px;height:48px;overflow:auto}</style><div id="s"><a id="go" href="#go">${
              Array(6).fill("abcdefghij").join(" ")
            }</a></div><output id="out"></output>${recordsClick}<script>s.scrollTop=24</script>`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            const lines = yield* page.evaluateInMainWorld(() => {
              const rects = document.querySelector("#go")!.getClientRects()
              return { count: rects.length, firstBottom: rects[0]!.bottom }
            })
            assert.strictEqual(lines.count, 3)
            assert.isAtMost(lines.firstBottom, 100)
            yield* page.locator("#go").click().pipe(Deadline.within("1 second"))
            assert.strictEqual(JSON.parse(yield* page.locator("#out").readText).target, "go")
          }))
        }), timeout)

      it.effect(
        "clicks a wrapped link in an iframe whose first line is above the page's viewport",
        () =>
          Effect.gen(function*() {
            const inner =
              `<!doctype html><style>body{margin:0;font:16px/24px monospace;width:240px}</style><a id="go" href="#go">${
                Array(6).fill("abcdefghij").join(" ")
              }</a><output id="out"></output>${recordsClick}`
            const { url } = yield* fixture(() =>
              `<!doctype html><style>body{margin:0}iframe{position:absolute;left:20px;top:-24px;width:300px;height:200px;border:0}</style><iframe srcdoc='${inner}'></iframe>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url, { waitUntil: "load" })
              const frame = page.frame(page.locator("iframe"))
              yield* frame.locator("#go").click().pipe(Deadline.within("1 second"))
              assert.strictEqual(JSON.parse(yield* frame.locator("#out").readText).target, "go")
            }))
          }),
        timeout
      )

      it.effect(
        "clicks a wrapped link whose box crosses the viewport while no line does",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<!doctype html><style>body{margin:0;width:6000px;font:16px/24px monospace}#b{width:5100px}#p{display:inline-block;width:5000px;height:1px}</style><div id="b"><span id="p"></span><a id="go" href="#go">abcdefghij abcdefghij</a></div><output id="out"></output>${recordsClick}<script>scrollTo(1000,0)</script>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url, { waitUntil: "domContentLoaded" })
              const seen = yield* page.evaluateInMainWorld(() => {
                const go = document.querySelector("#go")!
                const box = go.getBoundingClientRect()
                return {
                  lines: go.getClientRects().length,
                  visibleLines: Array.from(go.getClientRects()).filter((r) =>
                    r.right > 0 && r.left < innerWidth
                  ).length,
                  boxCrosses: box.left < innerWidth && box.right > 0
                }
              })
              assert.deepStrictEqual(seen, { lines: 2, visibleLines: 0, boxCrosses: true })
              yield* page.locator("#go").click().pipe(Deadline.within("1 second"))
              assert.strictEqual(JSON.parse(yield* page.locator("#out").readText).target, "go")
            }))
          }),
        timeout
      )

      for (const position of ["fixed", "absolute"] as const) {
        it.effect(`clicks a ${position} link that escapes an overflow ancestor`, () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<!doctype html><style>body{margin:0}#s{margin:100px;width:30px;height:30px;overflow:hidden}#go{position:${position};left:300px;top:100px}</style><div id="s"><a id="go" href="#go">Go</a></div><output id="out"></output>${recordsClick}`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url, { waitUntil: "load" })
              yield* page.locator("#go").click().pipe(Deadline.within("1 second"))
              assert.strictEqual(JSON.parse(yield* page.locator("#out").readText).target, "go")
            }))
          }), timeout)
      }

      for (const position of ["fixed", "absolute"] as const) {
        it.effect(
          `clicks a link inside a ${position} box that escapes an overflow ancestor`,
          () =>
            Effect.gen(function*() {
              const { url } = yield* fixture(() =>
                `<!doctype html><style>body{margin:0}#s{margin:100px;width:30px;height:30px;overflow:hidden}#box{position:${position};left:300px;top:100px}</style><div id="s"><span id="box"><a id="go" href="#go">Go</a></span></div><output id="out"></output>${recordsClick}`
              )
              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* newPage
                yield* page.goto(url, { waitUntil: "load" })
                yield* page.locator("#go").click().pipe(Deadline.within("1 second"))
                assert.strictEqual(JSON.parse(yield* page.locator("#out").readText).target, "go")
              }))
            }),
          timeout
        )
      }

      it.effect("clicks a wrapped link clipped by nested cross-origin parent frames", () =>
        Effect.gen(function*() {
          const { origin, crossSite } = yield* site
          const inner =
            `<!doctype html><style>body{margin:0;font:16px/24px monospace;width:240px}</style><a id="go" href="#go">${
              Array(6).fill("abcdefghij").join(" ")
            }</a><output id="out"></output>${recordsClick}`
          const innerUrl = fixtureUrl(origin, inner)
          const middle =
            `<!doctype html><style>body{margin:0}iframe{position:absolute;left:0;top:0;width:300px;height:200px;border:0}</style><iframe src="${innerUrl}"></iframe>`
          const url = fixtureUrl(
            origin,
            `<!doctype html><style>body{margin:0}iframe{position:absolute;left:20px;top:-24px;width:300px;height:200px;border:0}</style><iframe src="${
              fixtureUrl(crossSite, middle)
            }"></iframe>`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            const outer = page.frame(page.locator("iframe"))
            const innerFrame = outer.frame(outer.locator("iframe"))
            yield* innerFrame.locator("#go").click().pipe(Deadline.within("1 second"))
            const event = JSON.parse(yield* innerFrame.locator("#out").readText) as { target: string; y: number }
            assert.strictEqual(event.target, "go")
            assert.isAtLeast(event.y, 24)
            assert.isBelow(event.y, 48)
          }))
        }), timeout)

      const clippingFixtures = [
        {
          title: "a link inside an inline ancestor whose overflow has no effect",
          html:
            `<!doctype html><span style="overflow:hidden"><a id="go" href="#go">Go somewhere</a></span><output id="out"></output>`
        },
        {
          title: "a link inside a display: contents ancestor with overflow set",
          html:
            `<!doctype html><div style="display:contents;overflow:hidden"><a id="go" href="#go">Go somewhere</a></div><output id="out"></output>`
        },
        {
          title: "a shape inside a nested svg",
          html:
            `<!doctype html><svg width="200" height="200"><svg x="10" y="10" width="100" height="100"><rect id="go" width="50" height="50"/></svg></svg><output id="out"></output>`
        },
        {
          title: "a button in a foreignObject of an svg scaled by its viewBox",
          html:
            `<!doctype html><style>body{margin:0}</style><svg viewBox="0 0 100 100" width="400" height="400"><foreignObject width="100" height="100"><button id="go" style="margin-left:60px;margin-top:60px;display:block">Go</button></foreignObject></svg><output id="out"></output>`
        },
        {
          title: "a shape in an svg under a scaling transform",
          html:
            `<!doctype html><style>body{margin:0}</style><div style="transform:scale(2);transform-origin:0 0;width:100px;height:100px"><svg width="100" height="100"><rect id="go" x="80" y="80" width="15" height="15"/></svg></div><output id="out"></output>`
        },
        {
          title: "an absolute link outside a zero-height body whose overflow is hidden",
          html:
            `<!doctype html><style>html,body{margin:0;overflow:hidden}</style><a id="go" href="#go" style="position:absolute;left:50px;top:50px">Go</a><output id="out" style="position:absolute;top:100px"></output>`
        },
        {
          title: "a button in a popover whose transformed ancestor clips its box",
          html:
            `<!doctype html><style>body{margin:0}#c{transform:translateY(0);overflow:hidden;width:20px;height:20px}#p{position:fixed;inset:auto;left:100px;top:100px;margin:0}</style><div id="c"><div id="p" popover><button id="go">Go</button></div></div><output id="out" style="position:absolute;top:200px"></output><script>p.showPopover()</script>`
        }
      ] as const
      for (const { html, title } of clippingFixtures) {
        it.effect(`clicks ${title}`, () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() => `${html}${recordsClick}`)
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url, { waitUntil: "load" })
              yield* page.locator("#go").click().pipe(Deadline.within("1 second"))
              assert.strictEqual(JSON.parse(yield* page.locator("#out").readText).target, "go")
            }))
          }), timeout)
      }

      for (
        const [title, html] of [
          [
            "a fixed target outside an ancestor scrollport",
            `<div style="width:100px;height:100px;overflow:auto"><div style="height:1000px"></div><button id="go" style="position:fixed;left:300px;top:300px;width:100px;height:40px">Go</button></div>`
          ],
          [
            "a target inside a scaled scrollport",
            `<div style="width:200px;height:200px;overflow:auto;transform:scale(2);transform-origin:0 0"><button id="go" style="display:block;margin-top:120px;width:100px;height:40px">Go</button><div style="height:1000px"></div></div>`
          ]
        ] as const
      ) {
        it.effect(`clicks an explicit position on ${title}`, () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<!doctype html><style>body{margin:0}</style>${html}<output id="out"></output>${recordsClick}`
            )
            const page = yield* SharedContext.newPage
            yield* page.goto(url, { waitUntil: "load" })
            // Both points are already exposed; an ancestor's unrelated scroll extent must not hide them.
            const hit = yield* page.evaluateInMainWorld(() => {
              const rect = document.getElementById("go")!.getBoundingClientRect()
              return document.elementFromPoint(rect.left + 12, rect.top + 12)?.id
            })
            assert.strictEqual(hit, "go")
            yield* page.locator("#go").click({ position: { x: 10, y: 10 } }).pipe(Deadline.within("1 second"))
            assert.strictEqual(JSON.parse(yield* page.locator("#out").readText).target, "go")
          })), timeout)
      }

      it.effect(
        "scrolls an explicit position within the exposed part of a clipped frame",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { origin } = yield* site
            const child = fixtureUrl(
              origin,
              `<!doctype html><style>body{margin:0}#s{position:fixed;left:0;top:0;width:200px;height:600px;overflow:auto}#go{width:150px;height:6000px}</style><div id="s"><button id="go">Go</button></div><output id="out"></output>${recordsClick}`
            )
            const url = fixtureUrl(
              origin,
              `<!doctype html><iframe style="position:fixed;left:0;top:-400px;width:300px;height:600px;border:0" src="${child}"></iframe>`
            )
            const page = yield* SharedContext.newPage
            yield* page.goto(url, { waitUntil: "load" })
            const frame = page.frame(page.locator("iframe"))
            const reachable = yield* page.evaluateInMainWorld(() => {
              const childDocument = document.querySelector("iframe")!.contentDocument!
              const scroller = childDocument.getElementById("s")!
              const target = childDocument.getElementById("go")!
              scroller.scrollTop = 1402
              const rect = target.getBoundingClientRect()
              const style = getComputedStyle(target)
              const x = rect.left + parseFloat(style.borderLeftWidth) + 50
              const y = rect.top + parseFloat(style.borderTopWidth) + 1900
              const exposed = y >= 400 && y < 600 && childDocument.elementFromPoint(x, y) === target
              scroller.scrollTop = 0
              return exposed
            })
            assert.strictEqual(reachable, true)
            yield* frame.locator("#go").click({ position: { x: 50, y: 1900 } }).pipe(Deadline.within("1 second"))
            assert.strictEqual(JSON.parse(yield* frame.locator("#out").readText).target, "go")
          })),
        timeout
      )

      it.effect(
        "clicks at an explicit position inside an inline ancestor whose overflow has no effect",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<!doctype html><span style="overflow:hidden"><a id="go" href="#go">Go somewhere</a></span><output id="out"></output>${recordsClick}`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url, { waitUntil: "load" })
              yield* page.locator("#go").click({ position: { x: 2, y: 2 } }).pipe(Deadline.within("1 second"))
              assert.strictEqual(JSON.parse(yield* page.locator("#out").readText).target, "go")
            }))
          }),
        timeout
      )

      it.effect("dispatches click inside a one-pixel fragment after rounding", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() =>
            `<!doctype html><a id="go" style="position:fixed;left:0;top:20px;width:1px;height:10px"></a><output id="out"></output><script>go.onpointerdown=e=>out.textContent=JSON.stringify({x:e.clientX,y:e.clientY,target:e.target.id});go.onclick=()=>out.dataset.clicked="go"</script>`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            yield* page.locator("#go").click().pipe(Deadline.within("1 second"))
            assert.deepStrictEqual(JSON.parse(yield* page.locator("#out").readText), { x: 0, y: 25, target: "go" })
            assert.strictEqual(
              yield* page.evaluateInMainWorld(() => document.querySelector("#out")!.getAttribute("data-clicked")),
              "go"
            )
          }))
        }), timeout)

      it.effect("dispatches explicit position from the padding-box origin", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() =>
            `<!doctype html><style>body{margin:0}#go{position:absolute;left:40px;top:60px;border-style:solid;border-width:7px 11px 13px 5px;padding:19px;width:100px;height:80px}</style><a id="go" href="#">Go</a><output id="out"></output><script>go.onpointerdown=e=>out.textContent=JSON.stringify({x:e.clientX,y:e.clientY,target:e.target.id});go.onclick=e=>e.preventDefault()</script>`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            yield* page.locator("#go").click({ position: { x: 13, y: 9 } })
            assert.deepStrictEqual(JSON.parse(yield* page.locator("#out").readText), { x: 58, y: 76, target: "go" })
          }))
        }), timeout)

      it.effect("uses each action's rendered default and honors both overrides", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() =>
            `<input id="text"><input id="box" type="checkbox"><input id="checked" type="checkbox" checked><input id="file" type="file"><select id="select"><option value="a">A</option></select><button id="end">End</button>`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url)
            const text = page.locator("#text")
            assert(text instanceof LocatorImpl)
            const rounds = yield* observeChecks(text)
            const actions: ReadonlyArray<
              readonly [boolean, (options: Locator.ActionOptions) => Effect.Effect<unknown, unknown>]
            > = [
              [true, (o) => text.click(o)],
              [true, (o) => text.dblclick(o)],
              [true, (o) => text.tap(o)],
              [true, (o) => text.hover(o)],
              [true, (o) => page.locator("#box").check(o)],
              [true, (o) => page.locator("#checked").uncheck(o)],
              [true, (o) => text.dragTo(page.locator("#end"), o)],
              [false, (o) => text.fill("value", o)],
              [false, (o) => text.clear(o)],
              [false, (o) => text.focus(o)],
              [false, (o) => text.blur(o)],
              [false, (o) => text.selectText(o)],
              [false, (o) => text.press("a", o)],
              [false, (o) => text.pressSequentially("a", o)],
              [false, (o) => page.locator("#select").selectOption({ value: "a" }, o)],
              [false, (o) => page.locator("#file").setInputFiles([], o)],
              [false, (o) => text.scrollIntoView(o)]
            ]
            for (const [defaultRendered, act] of actions) {
              for (const rendered of [undefined, false, true]) {
                rounds.length = 0
                yield* act({ trial: true, checks: { stable: false, ...(rendered === undefined ? {} : { rendered }) } })
                assert.isAtLeast(rounds.length, 1)
                for (const round of rounds) {
                  assert.strictEqual(round.request.checks.rendered, rendered ?? defaultRendered)
                  assert.strictEqual(round.frames, (rendered ?? defaultRendered) ? 1 : 0)
                }
              }
            }
          }))
        }), timeout)

      it.effect("applies the rendered choice to both drag endpoints", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() => `<button id="start">Start</button><button id="end">End</button>`)
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url)
            const start = page.locator("#start")
            assert(start instanceof LocatorImpl)
            const rounds = yield* observeChecks(start)
            for (const rendered of [undefined, false, true]) {
              rounds.length = 0
              yield* start.dragTo(page.locator("#end"), {
                checks: { stable: false, ...(rendered === undefined ? {} : { rendered }) }
              })
              assert(rounds.some((round) =>
                round.request.steps.some((step) => step._tag === "Css" && step.selector === "#end")
              ))
              for (const round of rounds) {
                assert.strictEqual(round.request.checks.rendered, rendered ?? true)
                assert.strictEqual(round.frames, (rendered ?? true) ? 1 : 0)
              }
            }
          }))
        }), timeout)

      it.effect("revalidates fill immediately under the input permit with rendered off", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() => `<input id="field">`)
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url)
            const field = page.locator("#field")
            assert(field instanceof LocatorImpl)
            const rounds = yield* observeChecks(field)
            const input = field.owner.page.input
            const original = input.withPermit
            yield* Effect.acquireRelease(
              Effect.sync(() => {
                input.withPermit = (effect) =>
                  original(Effect.andThen(
                    page.evaluateInMainWorld(() => {
                      ;(document.getElementById("field") as HTMLInputElement).disabled = true
                    }).pipe(Effect.orDie),
                    effect
                  ))
              }),
              () =>
                Effect.sync(() => {
                  input.withPermit = original
                })
            )
            const error = yield* field.fill("unsafe").pipe(Deadline.within("500 millis"), Effect.flip)
            assert(Deadline.isTimeout(error), String(error))
            assert.strictEqual(yield* field.readValue, "")
            assert(rounds.some((round) =>
              round.request.apply && round.response._tag === "NotReady" && round.response.reason._tag === "Disabled"
            ))
            assert(rounds.every((round) =>
              !round.request.checks.rendered
            ))
          }))
        }), timeout)

      for (
        const [action, change] of [
          ["click", "replaced"],
          ["check", "moved"],
          ["uncheck", "disabled"],
          ["check", "covered"],
          ["click", "interrupted"],
          ["uncheck", "expired"]
        ] as const
      ) {
        it.effect(`handles a queued ${action} when ${change}`, () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<${
                action === "click" ? "button" : `input type="checkbox" ${action === "uncheck" ? "checked" : ""}`
              } id="go" data-name="old" onclick="const out = document.getElementById('out'); out.dataset.count = String(Number(out.dataset.count ?? 0) + 1); out.textContent = this.dataset.name + ' clicked ' + out.dataset.count">${
                action === "click" ? "Go</button>" : ""
              }${out}`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url)
              const locator = page.locator("#go")
              assert(locator instanceof LocatorImpl)
              const rounds = yield* observeChecks(locator)
              const input = locator.owner.page.input
              const original = input.withPermit
              const waiting = yield* Deferred.make<void>()
              // Observe the actual permit boundary after preflight, without a sleep or a timing assumption.
              yield* Effect.acquireRelease(
                Effect.sync(() => {
                  input.withPermit = (effect) => Effect.andThen(Deferred.succeed(waiting, undefined), original(effect))
                }),
                () =>
                  Effect.sync(() => {
                    input.withPermit = original
                  })
              )
              const clicked = yield* original(Effect.gen(function*() {
                const fiber = yield* locator[action]().pipe(Deadline.within("2 seconds"), Effect.forkScoped)
                yield* Deferred.await(waiting)
                assert.strictEqual(yield* page.locator("#out").readText, "nothing yet")
                if (change === "expired") {
                  const error = yield* Fiber.join(fiber).pipe(Effect.flip)
                  assert(Deadline.isTimeout(error), String(error))
                  assert.strictEqual(yield* page.locator("#out").readText, "nothing yet")
                } else if (change === "interrupted") {
                  yield* Fiber.interrupt(fiber)
                } else {
                  yield* page.evaluateInMainWorld((change: string) => {
                    const button = document.getElementById("go") as HTMLInputElement
                    if (change === "replaced") {
                      const replacement = button.cloneNode(true) as HTMLInputElement
                      replacement.dataset["name"] = "new"
                      button.replaceWith(replacement)
                    } else if (change === "moved") {
                      button.style.marginLeft = "200px"
                    } else if (change === "disabled") {
                      button.disabled = true
                    } else {
                      const cover = document.createElement("div")
                      cover.style.cssText = "position:fixed;inset:0;z-index:1"
                      document.body.append(cover)
                    }
                  }, change)
                }
                return fiber
              }))
              if (change === "disabled" || change === "covered") {
                const error = yield* Fiber.join(clicked).pipe(Effect.flip)
                assert(Deadline.isTimeout(error), String(error))
                assert(
                  error.history.some((entry) =>
                    (entry.value as { _tag: string })._tag === (change === "disabled" ? "Disabled" : "Covered")
                  )
                )
                assert.strictEqual(yield* page.locator("#out").readText, "nothing yet")
              } else {
                if (change === "interrupted" || change === "expired") {
                  rounds.length = 0
                  yield* locator[action]()
                } else yield* Fiber.join(clicked)
                assert.strictEqual(
                  yield* page.locator("#out").readText,
                  `${change === "replaced" ? "new" : "old"} clicked 1`
                )
              }
              if (change !== "expired" && change !== "interrupted") {
                assert(
                  rounds.filter((round) => round.request.apply).every((round) => round.request.stability === undefined)
                )
              }
              if (change !== "expired" && change !== "interrupted") {
                const applied = rounds.find((round) => round.request.apply)
                if (applied?.response._tag === "Ready") assert.isAtLeast(applied.frames, 2)
              }
              if (action !== "click" && change !== "disabled" && change !== "covered") {
                assert.strictEqual(yield* locator.isChecked, action === "check")
              }
            }))
          }), timeout)
      }

      // On stock WebKit, a mousedown handler that opens a dialog loses mouseup and click,
      // even though the click operation can succeed.
      if (name !== "WebKit") {
        it.effect("finishes a click whose mousedown opens a dialog", () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<button id="go" onmousedown="confirm('Go?'); out.textContent += 'down '" onmouseup="out.textContent += 'up '" onclick="out.textContent += 'click'">Go</button><p id="out"></p>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url)
              yield* page.locator("#go").click()
              assert.strictEqual(yield* page.locator("#out").readText, "down up click")
            }))
          }), timeout)

        it.effect("finishes a dblclick whose mousedown opens a dialog", () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<button id="go" onmousedown="if (!window.__asked) { window.__asked = true; confirm('Go?'); } out.textContent += 'down '" onmouseup="out.textContent += 'up '" onclick="out.textContent += 'click '" ondblclick="out.textContent += 'dblclick'">Go</button><p id="out"></p>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url)
              yield* page.locator("#go").dblclick()
              assert.strictEqual(yield* page.locator("#out").readText, "down up click down up click dblclick")
            }))
          }), timeout)
      }

      it.effect("reuses same-frame stability across dblclick, hover, and scrollIntoView", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() =>
            `<button id="go" ondblclick="out.textContent += 'dbl '" onmouseenter="out.textContent += 'hover '">Go</button><p id="out"></p>`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url)
            const go = page.locator("#go")
            assert(go instanceof LocatorImpl)
            const rounds = yield* observeChecks(go)
            for (const action of ["dblclick", "hover", "scrollIntoView"] as const) {
              rounds.length = 0
              yield* go[action]()
              assert.strictEqual(rounds.length, 2)
              assert.strictEqual(rounds[0]!.request.stability, "capture")
              const first = rounds[0]!.response
              assert(first._tag === "Ready" && typeof first.stability === "string")
              assert.strictEqual(rounds[1]!.request.stability, first.stability)
              assert.strictEqual(rounds[0]!.frames, 2)
            }
            rounds.length = 0
            yield* go.dblclick({ checks: { stable: false } })
            assert.strictEqual(rounds.length, 2)
            assert.strictEqual(rounds[0]!.request.stability, undefined)
            assert.strictEqual(rounds[1]!.request.stability, undefined)
            assert.include(yield* page.locator("#out").readText, "hover")
            assert.include(yield* page.locator("#out").readText, "dbl")
          }))
        }), timeout)

      it.effect(
        "withholds stability reuse when dblclick queues, expires across a frame, or annotates",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<button id="go" ondblclick="out.textContent += 'dbl '">Go</button><p id="out"></p>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url)
              const go = page.locator("#go")
              assert(go instanceof LocatorImpl)
              const rounds = yield* observeChecks(go)
              const input = go.owner.page.input

              // 1. Queued behind another permit holder
              const originalWithPermit = input.withPermit
              const waiting = yield* Deferred.make<void>()
              yield* Effect.acquireRelease(
                Effect.sync(() => {
                  input.withPermit = (effect) =>
                    Effect.andThen(Deferred.succeed(waiting, undefined), originalWithPermit(effect))
                }),
                () =>
                  Effect.sync(() => {
                    input.withPermit = originalWithPermit
                  })
              )
              const queued = yield* originalWithPermit(Effect.gen(function*() {
                const fiber = yield* go.dblclick().pipe(Effect.forkScoped)
                yield* Deferred.await(waiting)
                return fiber
              }))
              yield* Fiber.join(queued)
              assert.strictEqual(rounds.length, 2)
              assert.strictEqual(rounds[0]!.request.stability, "capture")
              assert.strictEqual(rounds[1]!.request.stability, undefined)
              assert.isAtLeast(rounds[1]!.frames, 2)

              // 2. Token expires across a rendering frame before the check under the immediate permit
              rounds.length = 0
              const originalAvailable = input.withPermitsIfAvailable
              const available = originalAvailable.bind(input)
              yield* Effect.acquireRelease(
                Effect.sync(() => {
                  input.withPermitsIfAvailable = (permits) => (effect) =>
                    available(permits)(Effect.andThen(
                      page.evaluateInMainWorld(() =>
                        new Promise<void>((resolve) =>
                          requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
                        )
                      ).pipe(Effect.orDie),
                      effect
                    ))
                }),
                () =>
                  Effect.sync(() => {
                    input.withPermitsIfAvailable = originalAvailable
                  })
              )
              yield* go.dblclick()
              assert.strictEqual(rounds.length, 2)
              assert.strictEqual(rounds[0]!.request.stability, "capture")
              assert.strictEqual(typeof rounds[1]!.request.stability, "string")
              assert.isAtLeast(rounds[1]!.frames, 2)
              input.withPermitsIfAvailable = originalAvailable

              // 3. overlay.actions annotates the attempt before the permit check
              rounds.length = 0
              const overlay = yield* page.capability(Capability.Overlay)
              yield* Effect.scoped(Effect.gen(function*() {
                yield* overlay.actions({ duration: "0 millis", cursor: "none" })
                yield* go.dblclick()
              }))
              assert.strictEqual(rounds.length, 2)
              assert.strictEqual(rounds[1]!.request.stability, undefined)
              assert.isAtLeast(rounds[1]!.frames, 2)
              assert.strictEqual(yield* page.locator("#out").readText, "dbl dbl dbl")
            }))
          }),
        timeout
      )

      it.effect("serializes competing clicks and delivers each gesture once", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() =>
            `<button id="go" onmousedown="out.textContent += 'down '" onmouseup="out.textContent += 'up '" onclick="out.textContent += 'click '">Go</button><p id="out"></p>`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url)
            const button = page.locator("#go")
            yield* Effect.all([button.click(), button.click()], { concurrency: "unbounded" })
            assert.strictEqual(yield* page.locator("#out").readText, "down up click down up click")
          }))
        }), timeout)

      it.effect("runs call site 1 up to its storage state: fill, click, and expect", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() =>
            `<form onsubmit="event.preventDefault(); ${
              say("'Welcome ' + this.email.value + ' (' + this.password.value.length + ')'")
            }"><label>Email <input name="email"></label><label>Password <input name="password" type="password"></label><button>Sign in</button></form>${out}`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url)
            yield* page.getByLabel("Email").fill("me@example.com")
            yield* page.getByLabel("Password").fill(Redacted.make("hunter2"))
            yield* page.getByRole("button", { name: "Sign in" }).click()
            yield* page.getByText("Welcome me@example.com (7)").pipe(Expect.toBeVisible)
            assert.strictEqual(yield* page.getByLabel("Email").readValue, "me@example.com")
          }))
        }), timeout)

      it.effect("fills an unknown input type as text", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() => `<input id="field" type="invalid-type" value="old">`)
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            const field = page.locator("#field")
            assert.strictEqual(
              yield* page.evaluateInMainWorld(() => (document.querySelector("#field") as HTMLInputElement).type),
              "text"
            )
            yield* field.fill("new text")
            assert.strictEqual(yield* field.readValue, "new text")
          }))
        }), timeout)

      it.effect("fills, clears and types into every kind of field", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() =>
            `<input id="name" value="old"><textarea id="notes"></textarea><div id="rich" contenteditable="true">old</div><input id="day" type="date"><input id="boxless-day" type="date" hidden><input id="keys"><div id="plain">plain</div>`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url)
            const field = page.locator("#name")
            yield* field.fill("Ada")
            assert.strictEqual(yield* field.readValue, "Ada")
            yield* field.clear()
            assert.strictEqual(yield* field.readValue, "")
            yield* page.locator("#notes").fill("one\ntwo")
            assert.strictEqual(yield* page.locator("#notes").readValue, "one\ntwo")
            yield* page.locator("#rich").fill("new text")
            assert.strictEqual(yield* page.locator("#rich").readText, "new text")
            yield* page.locator("#day").fill("2026-10-23")
            assert.strictEqual(yield* page.locator("#day").readValue, "2026-10-23")
            yield* page.locator("#day").clear()
            assert.strictEqual(yield* page.locator("#day").readValue, "")
            const boxless = page.locator("#boxless-day")
            yield* boxless.fill("2026-10-23", { checks: { visible: false } })
            assert.strictEqual(yield* boxless.readValue, "2026-10-23")
            const refused = yield* page.locator("#day").fill("soon").pipe(Effect.flip)
            assert(Locator.isLocatorError(refused) && refused.reason._tag === "InvalidInput", String(refused))
            const plain = yield* page.locator("#plain").fill("x").pipe(Effect.flip)
            assert(Locator.isLocatorError(plain) && plain.reason._tag === "NotEditable", String(plain))
            const keys = page.locator("#keys")
            yield* keys.pressSequentially(Redacted.make("héllo"), { delay: "10 millis" })
            yield* keys.press("a", { modifiers: ["Shift"] })
            assert.strictEqual(yield* keys.readValue, "hélloA")
            yield* keys.press("Backspace")
            assert.strictEqual(yield* keys.readValue, "héllo")
            const unknown = yield* keys.press("NotAKey").pipe(Effect.flip)
            assert(Locator.isLocatorError(unknown) && unknown.reason._tag === "InvalidInput", String(unknown))
          }))
        }), timeout)

      // Browsers serialize valid values differently from their source spelling.
      for (
        const [type, value, expected] of [
          ["range", "42.0", "42"],
          ["range", "1e1", "10"],
          ["range", "0", "0"],
          ["range", "100", "100"],
          ["color", "#AbCd00", "#abcd00"],
          ["datetime-local", "2020-03-02T06:20:00", "2020-03-02T06:20"],
          ["datetime-local", "2020-03-02T06:20:01.123", "2020-03-02T06:20:01.123"],
          ["datetime-local", "", ""]
        ] as const
      ) {
        it.effect(`fills normalized ${type} value ${value}`, () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<input id="field" type="${type}" min="0" max="100" oninput="events.textContent += 'input;'" onchange="events.textContent += 'change;'"><p id="events"></p>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url)
              yield* page.locator("#field").fill(value)
              const actual = yield* page.locator("#field").readValue
              assert.strictEqual(
                type === "range" ? Number(actual) : actual,
                type === "range" ? Number(expected) : expected
              )
              assert.strictEqual(yield* page.locator("#events").readText, "input;change;")
            }))
          }), timeout)
      }

      for (
        const [type, initial, invalid] of [
          ["range", "25", "soon"],
          ["range", "25", "101"],
          ["range", "25", "-1"],
          ["range", "25", "42.5"],
          ["range", "25", ""],
          ["range", "25", "0x19"],
          ["range", "25", "Infinity"],
          ["color", "#123456", ""],
          ["color", "#123456", "#gggggg"],
          ["datetime-local", "2020-03-02T05:15", "2020-02-30T06:20"]
        ] as const
      ) {
        it.effect(`rejects invalid ${type} value ${invalid} without mutation or events`, () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<input id="field" type="${type}" min="0" max="100" value="${initial}" onfocus="events.textContent += 'focus;'" oninput="events.textContent += 'input;'" onchange="events.textContent += 'change;'"><p id="events"></p>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url)
              const refused = yield* page.locator("#field").fill(invalid).pipe(Effect.flip)
              assert(Locator.isLocatorError(refused) && refused.reason._tag === "InvalidInput", String(refused))
              const state = {
                value: yield* page.locator("#field").readValue,
                events: yield* page.locator("#events").readText
              }
              assert.deepStrictEqual(state, { value: initial, events: "" })
            }))
          }), timeout)
      }

      // A focus handler runs between validation and assignment, and may change the constraints.
      it.effect("rejects a range value a focus handler's new max clamps, without events", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() =>
            `<input id="field" type="range" min="0" max="100" value="25" onfocus="this.max = '10'; events.textContent += 'focus;'" oninput="events.textContent += 'input;'" onchange="events.textContent += 'change;'"><p id="events"></p>`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url)
            const result = yield* page.locator("#field").fill("42").pipe(Effect.result)
            const state = {
              refused: result._tag === "Failure" && Locator.isLocatorError(result.failure) &&
                result.failure.reason._tag === "InvalidInput",
              value: yield* page.locator("#field").readValue,
              events: yield* page.locator("#events").readText
            }
            assert.deepStrictEqual(state, { refused: true, value: "10", events: "focus;" })
          }))
        }), timeout)

      // Focus can remove editability after the initial actionability check.
      for (
        const [changesType, property, restores] of [[false, "readOnly", true], [false, "disabled", false], [
          true,
          "readOnly",
          false
        ]] as const
      ) {
        it.effect(
          `focus-time ${property}: ${
            restores ? "waits until editability returns" : "times out without writing or input/change events"
          }${changesType ? " after switching to text" : ""}`,
          () =>
            Effect.gen(function*() {
              const { url } = yield* fixture(() =>
                `<input id="field" type="date" tabindex="0" value="2020-03-02" onfocus="if (this.dataset.focused) return; this.dataset.focused = 'yes'; ${
                  changesType ? "this.type = 'text';" : ""
                } this.${property} = true; events.textContent += 'focus;'; ${
                  restores
                    ? `setTimeout(() => { before.textContent = this.value + '|' + events.textContent; this.${property} = false; events.textContent += 'editable;'; }, 250);`
                    : ""
                }" oninput="events.textContent += 'input;'" onchange="events.textContent += 'change;'"><p id="events"></p><p id="before"></p>`
              )
              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* newPage
                yield* page.goto(url)
                const result = yield* page.locator("#field").fill("2020-03-03").pipe(
                  Deadline.within("1 second"),
                  Effect.result
                )
                const events = yield* page.locator("#events").readText
                const value = yield* page.locator("#field").readValue
                if (restores) {
                  assert.deepStrictEqual({
                    result: result._tag,
                    value,
                    events,
                    before: yield* page.locator("#before").readText
                  }, {
                    result: "Success",
                    value: "2020-03-03",
                    events: "focus;editable;input;change;",
                    before: "2020-03-02|focus;"
                  })
                } else {
                  assert.deepStrictEqual({ result: result._tag, value, events }, {
                    result: "Failure",
                    value: "2020-03-02",
                    events: "focus;"
                  })
                  assert(result._tag === "Failure")
                  assert(Deadline.isTimeout(result.failure), String(result.failure))
                  assert(result.failure.history.some((entry) =>
                    (entry.value as { _tag: string })._tag === (property === "readOnly" ? "ReadOnly" : "Disabled")
                  ))
                }
              }))
            }),
          timeout
        )
      }

      // Turning a check off skips it after focus too.
      for (
        const [property, attribute, check] of [["readOnly", "readonly", "editable"], [
          "disabled",
          "disabled",
          "enabled"
        ]] as const
      ) {
        it.effect(
          `focus-time ${property}: ${check} check turned off writes the date input`,
          () =>
            Effect.gen(function*() {
              const { url } = yield* fixture(() =>
                `<input id="field" type="date" tabindex="0" value="2020-03-02" ${attribute} onfocus="events.textContent += 'focus;'" oninput="events.textContent += 'input;'" onchange="events.textContent += 'change;'"><p id="events"></p>`
              )
              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* newPage
                yield* page.goto(url)
                const result = yield* page.locator("#field").fill("2020-03-03", { checks: { [check]: false } }).pipe(
                  Deadline.within("1 second"),
                  Effect.result
                )
                assert.deepStrictEqual({
                  result: result._tag,
                  value: yield* page.locator("#field").readValue
                }, { result: "Success", value: "2020-03-03" })
              }))
            }),
          timeout
        )
      }

      it.effect("reports pointer-events none on the containing iframe", () =>
        Effect.scoped(Effect.gen(function*() {
          const { url } = yield* fixture(() =>
            `<iframe id="frame" style="pointer-events:none" srcdoc='<button id="go">Go</button>'></iframe>`
          )
          const page = yield* newPage
          yield* page.goto(url, { waitUntil: "load" })
          const error = yield* page.frame(page.locator("iframe")).locator("#go").click().pipe(
            Deadline.within("1 second"),
            Effect.flip
          )
          assert(Deadline.isTimeout(error), String(error))
          assert.include(error.message, "iframe#frame doesn't receive pointer events")
        })), timeout)

      for (const event of ["mousedown", "click"] as const) {
        it.effect(`clicks a target in an iframe its ${event} removes`, () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<iframe srcdoc='<div id="go" style="height:40px">Go</div><script>go.addEventListener("${event}",()=>frameElement.remove())</script>'></iframe>`
            )
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            yield* page.frame(page.locator("iframe")).locator("#go").click().pipe(Deadline.within("1 second"))
            assert.strictEqual(yield* page.locator("iframe").count, 0)
          })), timeout)
      }

      it.effect(
        "does not move the mouse after a completed click removes its iframe",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<iframe srcdoc='<div id="go" style="height:40px">Go</div><script>go.onclick=()=>{parent.document.body.dataset.moves="0";frameElement.remove()}</script>'></iframe><script>document.addEventListener("mousemove",()=>{if(document.body.dataset.moves!==undefined)document.body.dataset.moves=String(Number(document.body.dataset.moves)+1)})</script>`
            )
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            yield* page.frame(page.locator("iframe")).locator("#go").click().pipe(Deadline.within("1 second"))
            assert.strictEqual(yield* page.evaluateInMainWorld(() => document.body.dataset.moves), "0")
          })),
        timeout
      )

      it.effect("clicks a target whose ancestor iframe is removed", () =>
        Effect.scoped(Effect.gen(function*() {
          const inner =
            `<div id="go" style="height:40px">Go</div><script>go.onmousedown=()=>parent.frameElement.remove()</script>`
          const outer = `<iframe srcdoc="${inner.replaceAll("\"", "&quot;")}"></iframe>`
          const { url } = yield* fixture(() =>
            `<iframe srcdoc="${outer.replaceAll("&", "&amp;").replaceAll("\"", "&quot;")}"></iframe>`
          )
          const page = yield* newPage
          yield* page.goto(url, { waitUntil: "load" })
          const outerFrame = page.frame(page.locator("iframe"))
          yield* outerFrame.frame(outerFrame.locator("iframe")).locator("#go").click().pipe(
            Deadline.within("1 second")
          )
          assert.strictEqual(yield* page.locator("iframe").count, 0)
        })), timeout)

      it.effect(
        "keeps an earlier held key after a click removes its iframe",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<iframe srcdoc='<div id="go" style="height:40px">Go</div><script>go.onclick=()=>frameElement.remove()</script>'></iframe><input id="text" onkeydown="this.dataset.shift=String(event.shiftKey)">`
            )
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            yield* page.keyboard.hold("Shift")
            yield* page.frame(page.locator("iframe")).locator("#go").click().pipe(Deadline.within("1 second"))
            yield* page.locator("#text").focus()
            yield* page.keyboard.press("a")
            assert.strictEqual(yield* page.locator("#text").readValue, "A")
            assert.strictEqual(
              yield* page.evaluateInMainWorld(() => document.querySelector("#text")!.getAttribute("data-shift")),
              "true"
            )
          })),
        timeout
      )

      // On macOS, a native key event the page leaves unhandled can reach a menu item, such as About
      it.effect("a key goes to the page and not to the browser", () =>
        Effect.scoped(Effect.gen(function*() {
          const { url } = yield* fixture(() =>
            `<p id="out"></p><script>addEventListener("keydown",e=>{if(e.key!=="Control")document.getElementById("out").textContent+=(e.ctrlKey?"Control+":"")+e.key+";"})</script>`
          )
          const page = yield* newPage
          yield* page.goto(url, { waitUntil: "load" })
          yield* page.activate
          const browser = yield* Browser.Browser
          const before = (yield* browser.pages).length
          yield* page.keyboard.press("t", { modifiers: ["Control"] })
          yield* page.keyboard.press("Delete")
          yield* page.keyboard.press("Escape")
          assert.strictEqual(yield* page.locator("#out").readText, "Control+t;Delete;Escape;")
          // A tab the browser opens of its own accord, in any context, is listed after the key is answered
          yield* BrowserClock.sleep(1000)
          // Chromium reuses a help tab that is already open, so the count alone can miss one the keys opened
          const urls = yield* Effect.forEach(yield* browser.pages, (open) => open.url)
          assert.deepStrictEqual(urls.map(String).filter((url) => url.startsWith("chrome:")), [])
          assert.strictEqual((yield* browser.pages).length, before)
        })), timeout)

      it.effect(
        "a key pressed with the access key modifiers activates the element",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<input id="text" value="one two"><button accesskey="b" onclick="log('click')">Go</button><p id="out"></p><script>const log=(entry)=>out.textContent+=entry+";";for(const type of ["keydown","keypress"])addEventListener(type,(e)=>{if(e.code==="KeyB"||e.code==="KeyY")log(type+" "+e.code)})</script>`
            )
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            const field = page.locator("#text")
            const out = page.locator("#out")
            // Each browser's own chord for a page's access keys, which macOS changes for Chromium and Firefox
            const mac = process.platform === "darwin"
            const modifiers = name === "WebKit"
              ? ["Alt" as const]
              : mac
              ? ["Control" as const, "Alt" as const]
              : name === "Firefox"
              ? ["Alt" as const, "Shift" as const]
              : ["Alt" as const]
            yield* field.focus()
            yield* page.evaluateInMainWorld(() => (document.getElementById("text") as HTMLInputElement).select())
            yield* page.keyboard.press("ArrowRight")
            yield* page.keyboard.press("b", { modifiers })
            const logged = yield* out.readText
            if (name !== "Chromium") {
              // WebKit clicks before the page's `keydown`, and the others after it
              assert.deepStrictEqual(logged.split(";").filter(Boolean).sort(), ["click", "keydown KeyB"])
              return
            }
            assert.strictEqual(logged, "keydown KeyB;click;")
            // On macOS, Control+Option+B also moves the caret a word back, as it does for a person
            assert.strictEqual(
              yield* page.evaluateInMainWorld(() =>
                (document.getElementById("text") as HTMLInputElement).selectionStart
              ),
              mac ? 4 : 7
            )
            // No element has this letter, and the key still types nothing
            yield* field.focus()
            yield* page.keyboard.press("y", { modifiers })
            assert.strictEqual(yield* out.readText, "keydown KeyB;click;keydown KeyY;")
            assert.strictEqual(yield* field.readValue, "one two")
          })),
        timeout
      )

      it.effect(
        "the platform's editing shortcuts select, copy, paste, and undo",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() => `<input id="text">`)
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            const input = page.locator("#text")
            yield* input.fill("abc")
            yield* input.focus()
            const shortcut = { modifiers: [process.platform === "darwin" ? "Meta" as const : "Control" as const] }
            const state = page.evaluateInMainWorld(() => {
              const field = document.getElementById("text") as HTMLInputElement
              return [field.value, field.selectionStart, field.selectionEnd]
            })
            // Every step is taken before any is checked, so a failure shows what each one did
            yield* page.keyboard.press("a", shortcut)
            const selected = yield* state
            yield* page.keyboard.press("c", shortcut)
            const copied = yield* state
            yield* page.keyboard.press("ArrowRight")
            const moved = yield* state
            yield* page.keyboard.press("v", shortcut)
            const pasted = yield* state
            // WebKitGTK's own key bindings have no undo, which it leaves to the application around it, so Control+z
            // undoes nothing there, as when a person presses it
            const undone = name === "WebKit"
              ? {}
              : yield* page.keyboard.press("z", shortcut).pipe(
                Effect.andThen(input.readValue),
                Effect.map((value) => ({ undone: value }))
              )
            assert.deepStrictEqual({ selected, copied, moved, pasted, ...undone }, {
              selected: ["abc", 0, 3],
              copied: ["abc", 0, 3],
              moved: ["abc", 3, 3],
              pasted: ["abcabc", 6, 6],
              ...(name === "WebKit" ? {} : { undone: "abc" })
            })
          })),
        timeout
      )

      it.effect("taps a target whose touchstart removes its iframe", () =>
        Effect.scoped(Effect.gen(function*() {
          if (!(yield* supports("input.touch"))) return
          const { url } = yield* fixture(() =>
            `<iframe srcdoc='<div id="go" style="height:40px">Go</div><script>go.addEventListener("touchstart",()=>frameElement.remove())</script>'></iframe>`
          )
          const page = yield* newPage
          yield* page.goto(url, { waitUntil: "load" })
          yield* page.frame(page.locator("iframe")).locator("#go").tap().pipe(Deadline.within("1 second"))
          assert.strictEqual(yield* page.locator("iframe").count, 0)
        })), timeout)

      it.effect(
        "clicks normally after a click whose mousedown removes its iframe",
        () =>
          Effect.scoped(Effect.gen(function*() {
            // Cross-site, so the input goes to the frame's own context. The frame is busy while its parent removes it
            const { origin, crossSite } = yield* site
            const child =
              `<div id="go" style="height:40px">Go</div><script>go.addEventListener("mousedown",()=>{parent.postMessage("remove","*");const end=Date.now()+200;while(Date.now()<end);})</script>`
            const url = fixtureUrl(
              origin,
              `<iframe src="${
                fixtureUrl(crossSite, child)
              }"></iframe><button id="b" style="display:block;width:100px;height:40px">Next</button><script>onmessage=()=>document.querySelector("iframe").remove();window.events=[];for(const type of ["mousedown","mouseup","click"])document.addEventListener(type,e=>events.push(e.type+" "+e.target.id+" "+e.buttons),true)</script>`
            )
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            yield* page.frame(page.locator("iframe")).locator("#go").click().pipe(Deadline.within("1 second"))
            yield* page.locator("iframe").pipe(Expect.toHaveCount(0))
            yield* page.locator("#b").click().pipe(Deadline.within("1 second"))
            const events = yield* page.evaluateInMainWorld(() =>
              (globalThis as unknown as { events: Array<string> }).events
            )
            // Nothing of the first click's button stays down: the next click's press is a press of the left button
            assert.deepStrictEqual(events.filter((event) => event.includes(" b ")), [
              "mousedown b 1",
              "mouseup b 0",
              "click b 0"
            ])
          })),
        timeout
      )

      it.effect(
        "clicks a pointer-events none target through its pointer-events auto descendant",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<button id="go" style="pointer-events:none;padding:0" onclick="out.textContent='clicked'"><span style="display:block;padding:20px;pointer-events:auto">Go</span></button><output id="out"></output>`
            )
            const page = yield* newPage
            yield* page.goto(url)
            yield* page.locator("#go").click().pipe(Deadline.within("1 second"))
            assert.strictEqual(yield* page.locator("#out").readText, "clicked")
          })),
        timeout
      )

      // The browser hands a pointer at a pointer-events none element to whatever is under it: inside a button or
      // link, that is the button or link, which runs its handler as it does for a person.
      it.effect(
        "clicks a pointer-events none label inside a button through the button",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<button onclick="out.textContent='clicked'"><label style="pointer-events:none">Click target</label></button><output id="out"></output>`
            )
            const page = yield* newPage
            yield* page.goto(url)
            yield* page.getByText("Click target").click().pipe(Deadline.within("1 second"))
            assert.strictEqual(yield* page.locator("#out").readText, "clicked")
          })),
        timeout
      )

      it.effect(
        "clicks a pointer-events none element inside a role=link through the link",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<div role="link" onclick="out.textContent='clicked'"><div id="inner" style="pointer-events:none">Inner</div></div><output id="out"></output>`
            )
            const page = yield* newPage
            yield* page.goto(url)
            yield* page.locator("#inner").click().pipe(Deadline.within("1 second"))
            assert.strictEqual(yield* page.locator("#out").readText, "clicked")
          })),
        timeout
      )

      it.effect(
        "hovers a pointer-events none label inside a button through the button",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<button onmouseover="out.textContent='hovered'"><label style="pointer-events:none">Click target</label></button><output id="out"></output>`
            )
            const page = yield* newPage
            yield* page.goto(url)
            yield* page.getByText("Click target").hover().pipe(Deadline.within("1 second"))
            assert.strictEqual(yield* page.locator("#out").readText, "hovered")
          })),
        timeout
      )

      it.effect(
        "hovers a disabled button and a span inside one without waiting for enabled",
        () =>
          Effect.scoped(Effect.gen(function*() {
            // Browsers may not deliver mouse events to a disabled control, so the hover is read from its wrapper
            const { url } = yield* fixture(() =>
              `<div id="a"><button disabled>Plain</button></div>` +
              `<div id="b"><button disabled><span>Inner</span></button></div>`
            )
            const page = yield* newPage
            yield* page.goto(url)
            // The browser updates :hover after the move, so the expectations wait for it
            yield* page.getByRole("button", { name: "Plain" }).hover().pipe(Deadline.within("1 second"))
            yield* page.locator("#a:hover").pipe(Expect.toBeVisible, Deadline.within("1 second"))
            yield* page.getByText("Inner").hover().pipe(Deadline.within("1 second"))
            yield* page.locator("#b:hover").pipe(Expect.toBeVisible, Deadline.within("1 second"))
            yield* page.locator("#a:hover").pipe(Expect.toHaveCount(0), Deadline.within("1 second"))
          })),
        timeout
      )

      it.effect(
        "refuses a pointer-events none element outside any button or link",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<div onclick="out.textContent='clicked'"><span id="go" style="pointer-events:none">Go</span></div><output id="out"></output>`
            )
            const page = yield* newPage
            yield* page.goto(url)
            const error = yield* page.locator("#go").click().pipe(Deadline.within("1 second"), Effect.flip)
            assert(Deadline.isTimeout(error), String(error))
            assert.include(error.message, "span#go \"Go\" doesn't receive pointer events: its pointer-events is none")
            assert.strictEqual(yield* page.locator("#out").readText, "")
          })),
        timeout
      )

      it.effect(
        "clicks a pointer-events none target across a shadow root through its button",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<button onclick="out.textContent='clicked'"><span id="host" style="pointer-events:none"></span></button><output id="out"></output><script>host.attachShadow({mode:'open'}).innerHTML='<span id="inner" style="pointer-events:none">Click target</span>'</script>`
            )
            const page = yield* newPage
            yield* page.goto(url)
            yield* page.locator("#inner").click().pipe(Deadline.within("1 second"))
            assert.strictEqual(yield* page.locator("#out").readText, "clicked")
          })),
        timeout
      )

      it.effect(
        "clicks a pointer-events none slotted target through its enclosing link",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<span id="host"><span id="inner" style="pointer-events:none">Click target</span></span><output id="out"></output><script>host.attachShadow({mode:'open'}).innerHTML='<a href="#"><slot></slot></a>';host.shadowRoot.querySelector('a').onclick=()=>out.textContent='clicked'</script>`
            )
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            yield* page.locator("#inner").click().pipe(Deadline.within("1 second"))
            assert.strictEqual(yield* page.locator("#out").readText, "clicked")
          })),
        timeout
      )

      it.effect(
        "rechecks a modal created by a fill focus callback before writing",
        () =>
          Effect.scoped(Effect.gen(function*() {
            // On focus, not focusin: WebKit fires no focusin for a date input's focus() in a page that has focus
            const { url } = yield* fixture(() =>
              `<input id="field" type="date" value="2020-03-02" onfocus="if (!document.querySelector('dialog')) { const d = document.createElement('dialog'); d.textContent = 'Stop'; document.body.append(d); d.showModal(); }">`
            )
            const page = yield* newPage
            yield* page.goto(url)
            const result = yield* page.locator("#field").fill("2020-03-03").pipe(
              Deadline.within("1 second"),
              Effect.result
            )
            assert.deepStrictEqual({ result: result._tag, value: yield* page.locator("#field").readValue }, {
              result: "Failure",
              value: "2020-03-02"
            })
          })),
        timeout
      )

      it.effect(
        "finds a newly attached native modal in nested shadow roots outside the query scope",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<section id="scope"><button id="go">Go</button></section><div id="host"></div>`
            )
            const page = yield* newPage
            yield* page.goto(url)
            const target = page.locator("#scope").locator("#go")
            yield* target.click()
            yield* page.evaluateInMainWorld(() => {
              const root = document.querySelector("#host")!.attachShadow({ mode: "open" })
              root.innerHTML = "<div id=\"nested\"></div>"
              const inner = root.querySelector("div")!.attachShadow({ mode: "open" })
              inner.innerHTML = "<dialog id=\"native\">Choose</dialog>"
              inner.querySelector("dialog")!.showModal()
            })
            const error = yield* target.click().pipe(Deadline.within("1 second"), Effect.flip)
            assert(Deadline.isTimeout(error), String(error))
            assert.include(error.message, "A modal dialog, dialog#native \"Choose\", blocks the element")
            yield* page.evaluateInMainWorld(() => {
              document.querySelector("#host")!.shadowRoot!.querySelector("div")!.shadowRoot!
                .querySelector("dialog")!.close()
            })
            yield* target.click()
          })),
        timeout
      )

      it.effect(
        "omits field content when describing a descendant inside a textbox",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<div role="textbox"><span id="private" inert>private-field-content</span></div>`
            )
            const page = yield* newPage
            yield* page.goto(url)
            const error = yield* page.locator("#private").click().pipe(Deadline.within("1 second"), Effect.flip)
            assert(Deadline.isTimeout(error), String(error))
            assert.include(error.message, "span#private")
            assert.notInclude(error.message, "private-field-content")
          })),
        timeout
      )

      it.effect(
        "keeps ordinary and input button labels in element descriptions",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<div id="app" inert><button id="go">Pay</button><input type="button" value="Confirm"></div>`
            )
            const page = yield* newPage
            yield* page.goto(url)
            const error = yield* page.locator("#go").click().pipe(Deadline.within("1 second"), Effect.flip)
            assert(Deadline.isTimeout(error), String(error))
            assert.include(error.message, "div#app \"PayConfirm\"")
          })),
        timeout
      )

      it.effect("names an open aria-modal dialog inside a shadow root", () =>
        Effect.scoped(Effect.gen(function*() {
          const { url } = yield* fixture(() =>
            `<div id="app" inert><button id="go">Pay</button></div><div id="host"></div><script>host.attachShadow({mode:'open'}).innerHTML='<div id="picker" role="dialog" aria-modal="true">Pick one</div>'</script>`
          )
          const page = yield* newPage
          yield* page.goto(url, { waitUntil: "load" })
          const error = yield* page.locator("#go").click().pipe(Deadline.within("1 second"), Effect.flip)
          assert(Deadline.isTimeout(error), String(error))
          assert.include(error.message, "a modal dialog, div#picker \"Pick one\", is open")
        })), timeout)

      it.effect(
        "omits an aria-modal dialog made inert by its slot's shadow ancestor",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<div id="app" inert><button id="go">Pay</button></div><div id="host"><div role="dialog" aria-modal="true">Pick one</div></div><script>host.attachShadow({mode:'open'}).innerHTML='<div inert><slot></slot></div>'</script>`
            )
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            const error = yield* page.locator("#go").click().pipe(Deadline.within("1 second"), Effect.flip)
            assert(Deadline.isTimeout(error), String(error))
            assert.notInclude(error.message, "modal dialog")
          })),
        timeout
      )

      it.effect(
        "an inert target's Timeout names the inert ancestor and the open modal dialog",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<div id="app" inert><button id="go">Pay</button></div><div role="dialog" aria-modal="true" aria-label="Choose a hospital"><p>Pick one</p></div>`
            )
            const page = yield* newPage
            yield* page.goto(url)
            const error = yield* page.locator("#go").click().pipe(Deadline.within("1 second"), Effect.flip)
            assert(Deadline.isTimeout(error), String(error))
            const text = JSON.stringify(error.last) + JSON.stringify(error.hint) + error.message
            assert.include(text, "div#app")
            assert.include(text, `a modal dialog, div "Pick one", is open`)
          })),
        timeout
      )

      it.effect(
        "an inert target's Timeout names no dialog for an aria-modal dialog that isn't rendered",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<div id="app" inert><button id="go">Pay</button></div><div role="dialog" aria-modal="true" style="display:none"><p>Pick one</p></div>`
            )
            const page = yield* newPage
            yield* page.goto(url)
            const error = yield* page.locator("#go").click().pipe(Deadline.within("1 second"), Effect.flip)
            assert(Deadline.isTimeout(error), String(error))
            assert.include(error.message, "div#app")
            assert.notInclude(error.message, "dialog")
          })),
        timeout
      )

      for (
        const [change, handler, reason] of [
          ["hidden target", `this.style.visibility='hidden'`, "NotVisible"]
        ] as const
      ) {
        it.effect(
          `checks fill rendering after focus-time ${change} before native insertion`,
          () =>
            Effect.scoped(Effect.gen(function*() {
              const { url } = yield* fixture(() =>
                `<input id="go" value="old" onfocus="this.removeAttribute('onfocus');${handler}" oninput="out.textContent=this.value+':'+event.isTrusted"><output id="out">untouched</output>`
              )
              const page = yield* newPage
              yield* page.goto(url)
              const target = page.locator("#go")
              assert(target instanceof LocatorImpl)
              // Stock WebKit needs a synthetic missing-focus notification; this does not cover native focus events.
              yield* observeChecks(target, true)
              const error = yield* target.fill("filled").pipe(Deadline.within("1 second"), Effect.flip)
              assert(Deadline.isTimeout(error), String(error))
              assert(error.history.some((entry) => (entry.value as { _tag: string })._tag === reason))
              assert.strictEqual(yield* target.readValue, "old")
              assert.strictEqual(yield* page.locator("#out").readText, "untouched")
            })),
          timeout
        )
      }

      for (
        const [type, property, block, restore, check, reason, mode] of [
          [
            "text",
            "hidden",
            "this.style.visibility='hidden'",
            "this.style.visibility='visible'",
            "visible",
            "NotVisible",
            "recovery"
          ],
          [
            "text",
            "hidden",
            "this.style.visibility='hidden'",
            "this.style.visibility='visible'",
            "visible",
            "NotVisible",
            "override"
          ],
          ["text", "inert", "this.inert=true", "this.inert=false", "notInert", "Inert", "override"],
          ["date", "inert", "this.inert=true", "this.inert=false", "notInert", "Inert", "blocked"],
          ["date", "inert", "this.inert=true", "this.inert=false", "notInert", "Inert", "recovery"],
          [
            "date",
            "hidden",
            "this.style.visibility='hidden'",
            "this.style.visibility='visible'",
            "visible",
            "NotVisible",
            "override"
          ]
        ] as const
      ) {
        it.effect(`focus-time rendering: ${type} ${property} ${mode}`, () =>
          Effect.scoped(Effect.gen(function*() {
            const old = type === "date" ? "2020-03-02" : "old"
            const value = type === "date" ? "2020-03-03" : "filled"
            const { url } = yield* fixture(() =>
              `<input id="go" type="${type}" value="${old}" onfocus="this.removeAttribute('onfocus');${block};${
                mode === "recovery"
                  ? `setTimeout(() => { before.textContent=this.value+'|'+out.textContent; ${restore} }, 250)`
                  : ""
              }" oninput="out.textContent='input'" onchange="out.textContent+=';change'"><output id="out">untouched</output><output id="before"></output>`
            )
            const page = yield* newPage
            yield* page.goto(url)
            const target = page.locator("#go")
            assert(target instanceof LocatorImpl)
            // WebKit uses a synthetic missing-focus notification with native insertion, not native focus-event coverage.
            yield* observeChecks(target, true)
            const result = yield* target.fill(value, {
              checks: mode === "override" ? { [check]: false } : {}
            }).pipe(Deadline.within("1 second"), Effect.result)
            if (mode === "blocked") {
              assert(result._tag === "Failure")
              assert(Deadline.isTimeout(result.failure), String(result.failure))
              assert(result.failure.history.some((entry) => (entry.value as { _tag: string })._tag === reason))
              assert.strictEqual(yield* target.readValue, old)
              assert.strictEqual(yield* page.locator("#out").readText, "untouched")
            } else if (type === "text" && mode === "override") {
              // An override skips readiness, but a hidden or inert element can't keep the focus that input
              // needs, so nothing is sent
              assert(result._tag === "Failure" && isFocusMiss(result.failure), String(result))
              assert.strictEqual(yield* target.readValue, old)
              assert.strictEqual(yield* page.locator("#out").readText, "untouched")
            } else {
              assert.strictEqual(result._tag, "Success")
              if (mode === "recovery") {
                assert.strictEqual(yield* page.locator("#before").readText, old + "|untouched")
                assert.strictEqual(yield* target.readValue, value)
                assert.isTrue((yield* page.locator("#out").readText).startsWith("input"))
              } else if (type === "date") {
                assert.strictEqual(yield* target.readValue, value)
                assert.strictEqual(yield* page.locator("#out").readText, "input;change")
              }
              // An override skips readiness; native typing can still refuse a hidden or inert target.
            }
          })), timeout)
      }

      // A text input takes the typing path; a focus handler can make it read-only there too.
      it.effect("focus-time readOnly: a text input times out with ReadOnly, unchanged", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() =>
            `<input id="field" type="text" value="old" onfocus="this.readOnly = true; events.textContent += 'focus;'" oninput="events.textContent += 'input;'" onchange="events.textContent += 'change;'"><p id="events"></p>`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url)
            const result = yield* page.locator("#field").fill("new").pipe(
              Deadline.within("1 second"),
              Effect.result
            )
            const state = {
              result: result._tag,
              timeout: result._tag === "Failure" && Deadline.isTimeout(result.failure) &&
                result.failure.history.some((entry) => (entry.value as { _tag: string })._tag === "ReadOnly"),
              value: yield* page.locator("#field").readValue,
              events: yield* page.locator("#events").readText
            }
            assert.deepStrictEqual(state, { result: "Failure", timeout: true, value: "old", events: "focus;" })
          }))
        }), timeout)

      for (
        const [property, mode] of [["readOnly", "override"], ["disabled", "restored"], ["disabled", "override"], [
          "disabled",
          "blocked"
        ]] as const
      ) {
        it.effect(`focus-time ${property}: text fill ${mode}`, () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<input id="field" type="text" value="old" onfocus="if (this.dataset.focused) return; this.dataset.focused = 'yes'; this.${property} = true; events.textContent += 'focus;'; ${
                mode === "restored"
                  ? `setTimeout(() => { before.textContent = this.value + '|' + events.textContent; this.${property} = false; events.textContent += 'editable;'; }, 250);`
                  : ""
              }" oninput="events.textContent += 'input;'" onchange="events.textContent += 'change;'"><p id="events"></p><p id="before"></p>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url)
              const result = yield* page.locator("#field").fill("new", {
                checks: mode === "override" ? { [property === "readOnly" ? "editable" : "enabled"]: false } : {}
              }).pipe(Deadline.within("1 second"), Effect.result)
              const state = {
                result: result._tag,
                value: yield* page.locator("#field").readValue,
                events: yield* page.locator("#events").readText
              }
              if (mode === "blocked") {
                assert.deepStrictEqual(state, { result: "Failure", value: "old", events: "focus;" })
                assert(result._tag === "Failure")
                assert(Deadline.isTimeout(result.failure), String(result.failure))
                assert(result.failure.history.some((entry) => (entry.value as { _tag: string })._tag === "Disabled"))
              } else if (mode === "restored") {
                assert.deepStrictEqual(state, {
                  result: "Success",
                  value: "new",
                  events: "focus;editable;input;"
                })
                assert.strictEqual(yield* page.locator("#before").readText, "old|focus;")
              } else {
                // Skipping actionability does not bypass the browser's native typing restrictions: a disabled
                // input can't keep the focus, and a read-only one takes no text
                assert.deepStrictEqual(state, { result: "Failure", value: "old", events: "focus;" })
                assert(result._tag === "Failure")
                assert(
                  property === "disabled" ? isFocusMiss(result.failure) : isUninserted(result.failure),
                  String(result)
                )
              }
            }))
          }), timeout)
      }

      // A focus handler can also make the typing target a kind that takes no text at all.
      for (
        const [kind, html] of [
          [
            "contenteditable off",
            `<div id="field" contenteditable="true" onfocus="this.contentEditable = 'false'; events.textContent += 'focus;'" oninput="events.textContent += 'input;'">old</div><p id="events"></p>`
          ],
          [
            "type checkbox",
            `<input id="field" type="text" value="old" onfocus="this.type = 'checkbox'; events.textContent += 'focus;'" oninput="events.textContent += 'input;'" onchange="events.textContent += 'change;'"><p id="events"></p>`
          ]
        ] as const
      ) {
        for (const editable of [true, false]) {
          it.effect(
            `focus-time ${kind}: text fill ${
              editable ? "fails NotEditable, unchanged" : "skips NotEditable with editable check off"
            }`,
            () =>
              Effect.gen(function*() {
                const { url } = yield* fixture(() => html)
                yield* Effect.scoped(Effect.gen(function*() {
                  const page = yield* newPage
                  yield* page.goto(url)
                  const result = yield* page.locator("#field").fill("new", { checks: { editable } }).pipe(
                    Deadline.within("1 second"),
                    Effect.result
                  )
                  const field = page.locator("#field")
                  const state = {
                    notEditable: result._tag === "Failure" && Locator.isLocatorError(result.failure) &&
                      result.failure.reason._tag === "NotEditable",
                    value: kind === "type checkbox" ? yield* field.readValue : yield* field.readText,
                    events: yield* page.locator("#events").readText
                  }
                  assert(result._tag === "Failure", String(result))
                  if (!editable) {
                    // A contenteditable that is off is no longer focusable: Chromium has moved the focus off it
                    // before the check, and Firefox and stock WebKit haven't
                    assert(
                      isUninserted(result.failure) ||
                        (kind === "contenteditable off" && isFocusMiss(result.failure)),
                      String(result)
                    )
                  }
                  assert.deepStrictEqual(
                    state,
                    { notEditable: editable, value: "old", events: "focus;" },
                    String(result)
                  )
                }))
              }),
            timeout
          )
        }
      }

      for (const type of ["range", "file", "checkbox"] as const) {
        it.effect(`rejects a date fill after a focus handler changes type to ${type}`, () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<input id="field" type="date" tabindex="0" value="2020-03-02" onfocus="this.type = '${type}'; before.textContent = this.value; events.textContent += 'focus;'" oninput="events.textContent += 'input;'" onchange="events.textContent += 'change;'"><p id="before"></p><p id="events"></p>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url)
              const result = yield* page.locator("#field").fill("2020-03-03").pipe(Effect.result)
              const state = {
                refused: result._tag === "Failure" && Locator.isLocatorError(result.failure) &&
                  result.failure.reason._tag === "InvalidInput",
                value: yield* page.locator("#field").readValue,
                events: yield* page.locator("#events").readText
              }
              assert.deepStrictEqual(
                state,
                { refused: true, value: yield* page.locator("#before").readText, events: "focus;" }
              )
            }))
          }), timeout)
      }

      for (
        const [type, initial, value] of [["date", "2020-03-02", "2020-03-03"], ["time", "12:30", "12:34"]] as const
      ) {
        it.effect(
          `rejects invalid numeric text after a focus handler changes ${type} to number`,
          () =>
            Effect.gen(function*() {
              const { url } = yield* fixture(() =>
                `<input id="field" type="${type}" tabindex="0" value="${initial}" onfocus="this.type = 'number'; this.value = '7'; before.textContent = this.value; events.textContent += 'focus;'" onkeydown="events.textContent += 'keydown;'" onbeforeinput="events.textContent += 'beforeinput;'" oninput="events.textContent += 'input;'" onchange="events.textContent += 'change;'"><p id="before"></p><p id="events"></p>`
              )
              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* newPage
                yield* page.goto(url)
                const result = yield* page.locator("#field").fill(value).pipe(Effect.result)
                const state = {
                  refused: result._tag === "Failure" && Locator.isLocatorError(result.failure) &&
                    result.failure.reason._tag === "InvalidInput",
                  value: yield* page.locator("#field").readValue,
                  events: yield* page.locator("#events").readText
                }
                assert.deepStrictEqual(state, { refused: true, value: "7", events: "focus;" })
                assert.strictEqual(yield* page.locator("#before").readText, "7")
              }))
            }),
          timeout
        )
      }

      it.effect("fills as text after a focus handler changes a date input to text", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() =>
            `<input id="field" type="date" tabindex="0" value="2020-03-02" onfocus="this.type = 'text'">`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url)
            yield* page.locator("#field").fill("2020-03-03")
            assert.strictEqual(yield* page.locator("#field").readValue, "2020-03-03")
          }))
        }), timeout)

      for (
        const [label, value] of [
          ["number", 123],
          ["null", null],
          ["undefined", undefined],
          ["boolean", true],
          ["object", {}],
          ["array", ["private-caller-value"]],
          ["Redacted number", Redacted.make(123)],
          ["Redacted null", Redacted.make(null)],
          ["Redacted object", Redacted.make({ secret: "private-caller-value" })],
          ["Redacted array", Redacted.make(["private-caller-value"])]
        ] as const
      ) {
        it.effect(`pressSequentially rejects ${label} without mutation or events`, () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<input id="field" value="old" onfocus="events.textContent += 'focus;'" oninput="events.textContent += 'input;'" onchange="events.textContent += 'change;'"><p id="events"></p>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url)
              const field = page.locator("#field")
              const result = yield* Effect.suspend(() => field.pressSequentially(value as unknown as string)).pipe(
                Effect.exit
              )
              const error = result._tag === "Failure" ? Cause.findErrorOption(result.cause) : Option.none()
              assert.deepStrictEqual({
                value: yield* field.readValue,
                events: yield* page.locator("#events").readText,
                reason: Option.isSome(error) && Locator.isLocatorError(error.value)
                  ? error.value.reason._tag
                  : result._tag
              }, { value: "old", events: "", reason: "InvalidInput" })
              assert.notInclude(JSON.stringify(result), "private-caller-value")
            }))
          }), timeout)
      }

      it.effect("pressSequentially preserves strings and Redacted strings", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() => `<input id="field">`)
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            const field = page.locator("#field")
            for (const value of ["123", Redacted.make("abc"), "", Redacted.make("")]) {
              yield* field.clear()
              yield* field.pressSequentially(value)
              assert.strictEqual(yield* field.readValue, Redacted.isRedacted(value) ? Redacted.value(value) : value)
            }
          }))
        }), timeout)

      // An input that wasn't focused takes the keys at the start of its value, whatever selection it kept from
      // before or a browser makes as it gains focus.
      it.effect(
        "press and pressSequentially type at the start of an input that wasn't focused",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<input id="kept" value="hello"><input id="keptSequence" value="hello"><input id="fresh" value="hello"><input id="freshSequence" value="hello"><input id="redirected" value="hello"><button id="away">away</button><script>for (const id of ["kept", "keptSequence", "redirected"]) { const input = document.getElementById(id); input.focus(); input.setSelectionRange(2, 4) } const away = document.getElementById("away"); away.focus(); document.getElementById("redirected").addEventListener("focus", () => away.focus())</script>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url, { waitUntil: "load" })
              yield* page.locator("#kept").press("w")
              // An input already focused keeps its caret, so the next key follows the last
              yield* page.locator("#kept").press("x")
              yield* page.locator("#keptSequence").pressSequentially("world")
              yield* page.locator("#fresh").press("w")
              yield* page.locator("#freshSequence").pressSequentially("world")
              // When a focus handler moves focus elsewhere, press fails before touching the input's selection
              const redirected = yield* page.locator("#redirected").press("w").pipe(Effect.flip)
              assert(isFocusMiss(redirected), String(redirected))
              assert.deepStrictEqual({
                kept: yield* page.locator("#kept").readValue,
                keptSequence: yield* page.locator("#keptSequence").readValue,
                fresh: yield* page.locator("#fresh").readValue,
                freshSequence: yield* page.locator("#freshSequence").readValue,
                redirected: yield* page.evaluateInMainWorld(() => {
                  const input = document.getElementById("redirected") as HTMLInputElement
                  return { value: input.value, start: input.selectionStart, end: input.selectionEnd }
                })
              }, {
                kept: "wxhello",
                keptSequence: "worldhello",
                fresh: "whello",
                freshSequence: "worldhello",
                redirected: { value: "hello", start: 2, end: 4 }
              })
            }))
          }),
        timeout
      )

      it.effect("press and pressSequentially preserve an unfocused number input's value", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() =>
            `<input id="single" type="number" value="2"><input id="sequence" type="number" value="2">`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            yield* page.locator("#single").press("1")
            yield* page.locator("#sequence").pressSequentially("13")
            assert.deepStrictEqual({
              single: yield* page.locator("#single").readValue,
              sequence: yield* page.locator("#sequence").readValue
            }, { single: "12", sequence: "132" })
          }))
        }), timeout)

      it.effect("press preserves a document selection when focusing a checkbox", () =>
        Effect.gen(function*() {
          // Stock WebKit clears a prior document selection natively when focus() activates a checkbox in a focused
          // window; selecting inside the focus listener keeps a selection in place when the typing caret fallback runs.
          const { url } = yield* fixture(() =>
            `<p id="text">selected paragraph</p><input id="check" type="checkbox"><script>const selectText = () => { const range = document.createRange(); range.selectNodeContents(document.getElementById("text")); const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range) }; selectText(); document.getElementById("check").addEventListener("focus", selectText)</script>`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            yield* page.locator("#check").press("Space")
            assert.isTrue(yield* page.locator("#check").isChecked)
            assert.strictEqual(
              yield* page.evaluateInMainWorld(() => getSelection()?.toString()),
              "selected paragraph"
            )
          }))
        }), timeout)

      // JavaScript callers bypass the string type, including inside Redacted.
      for (
        const [label, value] of [
          ["number", 123],
          ["null", null],
          ["undefined", undefined],
          ["boolean", true],
          ["object", {}],
          ["Redacted number", Redacted.make(123)],
          ["nonnumeric text", "abc"],
          ["whitespace", " "],
          ["hexadecimal", "0x10"],
          ["infinity", "Infinity"],
          ["overflow", "1e309"],
          ["leading plus", "+1"],
          ["trailing decimal point", "1."],
          ["incomplete exponent", "1e"],
          ["Redacted nonnumeric text", Redacted.make("abc")]
        ] as const
      ) {
        it.effect(`fill rejects ${label} without mutation or events`, () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<input id="field" type="number" value="42" oninput="events.textContent += 'input;'" onchange="events.textContent += 'change;'"><p id="events"></p>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url)
              const field = page.locator("#field")
              const result = yield* field.fill(value as unknown as string).pipe(Effect.exit)
              const error = result._tag === "Failure" ? Cause.findErrorOption(result.cause) : Option.none()
              assert.deepStrictEqual({
                value: yield* field.readValue,
                events: yield* page.locator("#events").readText,
                reason: Option.isSome(error) && Locator.isLocatorError(error.value)
                  ? error.value.reason._tag
                  : result._tag
              }, { value: "42", events: "", reason: "InvalidInput" })
            }))
          }), timeout)
      }

      it.effect(
        "fill preserves valid numeric strings, Redacted strings and empty clearing",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() => `<input id="field" type="number" value="42">`)
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url, { waitUntil: "load" })
              const field = page.locator("#field")
              for (const value of ["123", "-12.5", ".5", "1e2", "-0", Redacted.make("7"), "", Redacted.make("")]) {
                yield* field.fill(value)
                assert.strictEqual(yield* field.readValue, Redacted.isRedacted(value) ? Redacted.value(value) : value)
              }
            }))
          }),
        timeout
      )

      it.effect("fill rejects number-input text without focusing the input", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() =>
            `<input id="other"><input id="field" type="number" value="42" onfocus="events.textContent += 'focus;'" onselect="events.textContent += 'select;'"><p id="events"></p>`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url)
            yield* page.locator("#other").focus()
            yield* page.locator("#field").fill("abc").pipe(Effect.exit)
            assert.strictEqual(yield* page.locator("#events").readText, "")
            yield* page.keyboard.press("z")
            assert.strictEqual(yield* page.locator("#other").readValue, "z")
          }))
        }), timeout)

      it.effect("fill ignores a number input's min, max and step", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() => `<input id="field" type="number" min="10" max="20" step="3" value="13">`)
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            const field = page.locator("#field")
            for (const value of ["5", "25", "14.5"]) {
              yield* field.fill(value)
              assert.strictEqual(yield* field.readValue, value)
            }
          }))
        }), timeout)

      it.effect(
        "fills an inherited editable descendant across frames without replacing surrounding content",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture((origin) =>
              `<div id="parent" contenteditable>old parent</div><iframe src="${
                fixtureUrl(
                  origin,
                  `<body contenteditable onfocus="getSelection().selectAllChildren(this)"><p id="before">before</p><section><p id="target">old</p></section><p id="after">after</p></body>`
                )
              }"></iframe>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url)
              yield* page.locator("#parent").fill("parent")
              const frame = page.frame(page.locator("iframe"))
              yield* frame.locator("#target").fill("new")
              assert.strictEqual(yield* frame.locator("#target").readText, "new")
              assert.strictEqual(yield* frame.locator("#before").readText, "before")
              assert.strictEqual(yield* frame.locator("#after").readText, "after")
              assert.strictEqual(yield* page.locator("#parent").readText, "parent")
            }))
          }),
        timeout
      )

      it.effect(
        "fills an input then a paragraph in a top-level design-mode document",
        (context) =>
          Effect.gen(function*() {
            if (!(yield* supports("input.topLevelDesignMode"))) {
              context.skip("Firefox cannot focus inputs in top-level design-mode documents; native typing reaches BODY")
            }
            const { url } = yield* fixture(() =>
              "<input id=\"other\"><p id=\"target\">old</p><script>document.designMode = \"on\"</script>"
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url, { waitUntil: "load" })
              yield* page.locator("#other").fill("other")
              yield* page.locator("#target").fill("new")
              assert.deepStrictEqual({
                input: yield* page.locator("#other").readValue,
                paragraph: yield* page.locator("#target").readText
              }, { input: "other", paragraph: "new" })
            }))
          }),
        timeout
      )

      for (
        const change of [
          "replace",
          "detach",
          "hide",
          "inert",
          "disable",
          "disable with checks off",
          "readonly",
          "readonly with checks off",
          "restore"
        ] as const
      ) {
        it.effect(
          `rechecks a top-level design-mode target when blur handlers ${change} it`,
          (context) =>
            Effect.gen(function*() {
              if (!(yield* supports("input.topLevelDesignMode"))) {
                context.skip(
                  "Firefox cannot focus inputs in top-level design-mode documents; native typing reaches BODY"
                )
              }
              const mutation = change === "replace"
                ? "target.outerHTML = \"<p id=target>replacement</p>\""
                : change === "detach"
                ? "target.remove()"
                : change === "hide"
                ? "target.style.display = \"none\""
                : change === "inert"
                ? "target.inert = true"
                : change === "restore"
                ? "target.style.display = \"none\"; setTimeout(() => target.style.display = \"\", 100)"
                : change.startsWith("readonly")
                ? "target.setAttribute(\"aria-readonly\", \"true\")"
                : "target.setAttribute(\"role\", \"textbox\"); target.setAttribute(\"aria-disabled\", \"true\")"
              const { url } = yield* fixture(() =>
                `<input id="other"><p id="target">old</p><script>
              document.designMode = "on";
              document.getElementById("other").onblur = () => {
                document.body.dataset.blurred = "yes";
                const target = document.getElementById("target");
                ${mutation};
              };
              </script>`
              )
              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* newPage
                yield* page.goto(url, { waitUntil: "load" })
                yield* page.activate
                yield* page.locator("#other").click()
                yield* page.locator("#other").fill("other")
                if (
                  change === "replace" || change === "restore" || change === "disable with checks off" ||
                  change === "readonly with checks off"
                ) {
                  yield* page.locator("#target").fill("new", {
                    checks: {
                      enabled: change !== "disable with checks off",
                      editable: change !== "readonly with checks off"
                    }
                  }).pipe(Deadline.within("3 seconds"))
                  assert.strictEqual(yield* page.locator("#target").readText, "new")
                } else {
                  // WebKit makes inert content non-editable too; isolate the inert check on every backend.
                  const error = yield* page.locator("#target").fill("new", {
                    checks: { editable: change !== "inert" }
                  }).pipe(
                    Deadline.within("1 second"),
                    Effect.flip
                  )
                  assert(Deadline.isTimeout(error), String(error))
                  const expected = {
                    detach: "NoMatch",
                    hide: "NotVisible",
                    inert: "Inert",
                    disable: "Disabled",
                    readonly: "ReadOnly"
                  }[change]
                  assert(error.history.some((entry) => (entry.value as { _tag: string })._tag === expected))
                  if (change !== "detach") assert.strictEqual(yield* page.locator("#target").readText, "old")
                }
                assert.strictEqual(yield* page.locator("#other").readValue, "other")
                assert.strictEqual(yield* page.evaluateInMainWorld(() => document.body.dataset.blurred), "yes")
              }))
            }),
          timeout
        )
      }

      it.effect(
        "fills a paragraph after an input in a shadow root of a top-level design-mode document",
        (context) =>
          Effect.gen(function*() {
            if (!(yield* supports("input.topLevelDesignMode"))) {
              context.skip("Firefox cannot focus inputs in top-level design-mode documents; native typing reaches BODY")
            }
            const { url } = yield* fixture(() =>
              `<div id="host"></div><p id="target">old</p><script>
              document.getElementById("host").attachShadow({ mode: "open" }).innerHTML = "<input id=other>";
              document.designMode = "on";
              </script>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url)
              yield* page.locator("#other").fill("other")
              yield* page.locator("#target").fill("new")
              assert.deepStrictEqual({
                input: yield* page.locator("#other").readValue,
                paragraph: yield* page.locator("#target").readText
              }, { input: "other", paragraph: "new" })
            }))
          }),
        timeout
      )

      it.effect(
        "guards native design-mode fill when focus or selection changes after preparation",
        (context) =>
          Effect.gen(function*() {
            if (!(yield* supports("input.topLevelDesignMode"))) context.skip()
            const { url } = yield* fixture(() =>
              `<input id="other" value="other"><p id="target">old</p><p id="alternate">safe</p><script>document.designMode="on";
            window.addEventListener("beforeinput", e => {
              if (document.body.dataset.cancel === "yes" && e.target.id === "other") e.preventDefault();
            }, true);
            document.addEventListener("beforeinput", e => {
              if (e.target.id === "other") document.body.dataset.wrong = "yes";
            });</script>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url, { waitUntil: "load" })
              yield* page.activate
              const target = page.locator("#target")
              assert(target instanceof LocatorImpl)
              const adapter = target.owner.runtime.model.adapter
              const original = adapter.dispatchInput
              for (
                const [value, change, cancel] of [
                  ["new", "focus", false],
                  ["", "focus", false],
                  ["new", "selection", false],
                  // The page cancels the input aimed at the other field, which says nothing of the target's
                  ["new", "focus", true]
                ] as const
              ) {
                yield* page.evaluateInMainWorld((cancel) => {
                  document.getElementById("target")!.textContent = "old"
                  delete document.body.dataset.wrong
                  document.body.dataset.cancel = cancel ? "yes" : "no"
                }, cancel)
                let changed = false
                const dispatchInput: typeof original = Effect.fnUntraced(
                  function*(...args: Parameters<typeof original>) {
                    if (!changed) {
                      changed = true
                      yield* (change === "focus"
                        ? page.evaluateInMainWorld(() => (document.getElementById("other") as HTMLInputElement).focus())
                        : page.evaluateInMainWorld(() => {
                          const range = document.createRange()
                          range.selectNodeContents(document.getElementById("alternate")!)
                          const selection = getSelection()!
                          selection.removeAllRanges()
                          selection.addRange(range)
                        })).pipe(Effect.orDie)
                    }
                    return yield* original(...args)
                  }
                )
                yield* Effect.acquireUseRelease(
                  Effect.sync(() => Object.assign(adapter, { dispatchInput })),
                  () => target.fill(value).pipe(Deadline.within("2 seconds")),
                  () => Effect.sync(() => Object.assign(adapter, { dispatchInput: original }))
                )
                assert.strictEqual(yield* page.locator("#other").readValue, "other")
                assert.strictEqual(yield* target.readText, value)
                assert.strictEqual(yield* page.locator("#alternate").readText, "safe")
                assert.strictEqual(yield* page.evaluateInMainWorld(() => document.body.dataset.wrong), undefined)
              }
              yield* page.evaluateInMainWorld(() => {
                delete document.body.dataset.cancel
                const other = document.getElementById("other") as HTMLInputElement
                other.focus()
                other.setSelectionRange(5, 5)
              })
              yield* page.keyboard.insertText("x")
              assert.strictEqual(yield* page.locator("#other").readValue, "otherx")
            }))
          }),
        timeout
      )

      // Each document reports its field's focus and value to the top one, which posts it what to do, across sites too
      const shownField = (field: string, documentName: string) =>
        `<style>html,body{margin:0}${field}{display:block;width:100vw;height:100vh}</style><${field} id="field"></${field}>
        <script>
          const field = document.getElementById("field")
          const report = () => top.postMessage({ name: "${documentName}", value: field.value, focused: document.activeElement === field, selected: field.selectionEnd - field.selectionStart }, "*")
          field.onfocus = field.oninput = report
          addEventListener("message", (event) => {
            if (event.data.name !== "${documentName}") return
            if (event.data.action === "focus") field.focus()
            else field.select()
            report()
          })
          report()
        </script>`

      const shown = (tag: string, documentName: string, url: string) => {
        const size = `id="${documentName}" style="width:120px;height:60px"`
        return tag === "object"
          ? `<object ${size} type="text/html" data="${url}"></object>`
          : tag === "embed"
          ? `<embed ${size} type="text/html" src="${url}">`
          : `<iframe ${size} src="${url}"></iframe>`
      }

      const report = `<script>
        window.fields = {}
        const sources = {}
        addEventListener("message", (event) => {
          window.fields[event.data.name] = event.data
          sources[event.data.name] = event.source
        })
        window.send = (name, action) => sources[name].postMessage({ name, action }, "*")
      </script>`

      const readFields = (page: Page.Page) =>
        page.evaluateInMainWorld(() =>
          (window as unknown as { fields: Record<string, { value: string; focused: boolean; selected: number }> })
            .fields
        )

      // What a document reports arrives after the call that changed it, across sites
      const whenShown = (
        page: Page.Page,
        documentName: string,
        holds: (field: { value: string; focused: boolean; selected: number }) => boolean
      ) =>
        readFields(page).pipe(
          Effect.filterOrFail(
            (fields) => fields[documentName] !== undefined && holds(fields[documentName]),
            (fields) => `${documentName} reports ${JSON.stringify(fields[documentName])}`
          ),
          Effect.map((fields) => fields[documentName]!.value),
          Effect.retry({ times: 50, schedule: Schedule.spaced("100 millis") })
        )

      // Focuses the field a frame element shows: a gesture, since stock WebKit gives a cross-site frame's script no
      // focus, or on Firefox, which delivers no click into a cross-site frame, its document's own `focus()`
      const focusShown = Effect.fnUntraced(function*<E, R>(
        page: Page.Page,
        documentName: string,
        click: Effect.Effect<unknown, E, R>
      ) {
        // The document says it has loaded, after which it can be posted to
        yield* whenShown(page, documentName, () => true)
        if (name === "Firefox") {
          yield* page.evaluateInMainWorld(
            (documentName) =>
              (window as unknown as { send: (name: string, action: string) => void }).send(documentName, "focus"),
            documentName
          )
        } else {
          yield* click
        }
        yield* whenShown(page, documentName, (field) => field.focused)
      })

      // No locator reaches into a closed shadow root, so what is in one is clicked at its middle, found through the
      // root the page keeps
      const clickIn = (page: Page.Page, root: string, id: string) =>
        page.evaluateInMainWorld(
          ([root, id]) => {
            const element = (window as unknown as Record<string, ShadowRoot>)[root!]!.getElementById(id!)!
            element.scrollIntoView({ block: "nearest" })
            const box = element.getBoundingClientRect()
            return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
          },
          [root, id] as const
        ).pipe(Effect.flatMap((point) => page.mouse.click(point)))

      it.effect(
        "releases a detached shadow host after insertText follows focus into its frame",
        (context) =>
          Effect.scoped(Effect.gen(function*() {
            if (name === "Chromium") context.skip("Native insertion does not ask the page script to follow focus")
            const { origin } = yield* site
            const page = yield* newPage
            yield* page.goto(
              fixtureUrl(
                origin,
                `<input><div id="host"></div><script>
                  window.root = document.getElementById("host").attachShadow({ mode: "closed" })
                  window.root.innerHTML = '<iframe srcdoc="<input>"></iframe>'
                  window.root.querySelector("iframe").onload = function() {
                    this.contentDocument.querySelector("input").focus()
                  }
                </script>`
              ),
              { waitUntil: "load" }
            )
            assert.strictEqual(yield* page.evaluateInMainWorld(() => document.activeElement?.id), "host")
            yield* page.keyboard.insertText("x")
            const value = yield* page.evaluateInMainWorld(() => {
              document.querySelector("input")!.focus()
              const host = document.getElementById("host")!
              const state = window as unknown as { root?: ShadowRoot; weak?: WeakRef<Element> }
              const value = state.root!.querySelector("iframe")!.contentDocument!.querySelector("input")!.value
              state.root!.replaceChildren()
              delete state.root
              state.weak = new WeakRef(host)
              host.remove()
              return value
            })
            assert.strictEqual(value, "x")
            yield* page.collectGarbage
            assert.isTrue(
              yield* page.evaluateInMainWorld(() =>
                (window as unknown as { weak: WeakRef<Element> }).weak.deref() === undefined
              )
            )
          })),
        timeout
      )

      for (const direction of ["leaves", "enters"] as const) {
        it.effect(
          `does not edit the old selection when focus ${direction} a closed-root frame during insertText`,
          () =>
            Effect.scoped(Effect.gen(function*() {
              const entering = direction === "enters"
              const asksChildren = !(yield* fullySupports("frames.contentFrame"))
              if (entering && !asksChildren) return
              const { origin } = yield* site
              const page = yield* newPage
              const child = fixtureUrl(
                origin,
                `<div contenteditable id="editor" style="height:80px">old</div>
              <script>
                // Return the real answer, then move focus before the next round on stock WebKit.
                const hasFocus = Document.prototype.hasFocus
                Document.prototype.hasFocus = function() {
                  const focused = hasFocus.call(this)
                  if (${entering} && !focused) queueMicrotask(() => document.getElementById("editor").focus())
                  if (!${entering} && focused) queueMicrotask(() => parent.document.querySelector("input").focus())
                  return focused
                }
              </script>`
              )
              yield* page.goto(
                fixtureUrl(
                  origin,
                  `<input><div contenteditable id="old">old</div><div id="host"></div><script>
                  window.inner = document.getElementById("host").attachShadow({ mode: "closed" })
                  window.inner.innerHTML = ${JSON.stringify(shown("iframe", "frame", child))}
                </script>`
                ),
                { waitUntil: "load" }
              )
              const active = page.evaluateInMainWorld(() => document.activeElement?.localName)
              if (entering) {
                yield* page.locator("#old").click()
                yield* page.evaluateInMainWorld(() => document.getElementById("old")!.blur())
                assert.strictEqual(yield* active, "body")
                yield* page.keyboard.insertText("x")
                assert.strictEqual(yield* page.evaluateInMainWorld(() => document.activeElement?.id), "host")
                assert.strictEqual(
                  yield* page.evaluateInMainWorld(() => document.getElementById("old")!.textContent),
                  "old"
                )
                return
              }
              yield* clickIn(page, "inner", "frame")
              assert.strictEqual(yield* active, "div")
              yield* page.keyboard.insertText("x")
              const value = yield* page.evaluateInMainWorld(() => {
                const root = (window as unknown as { inner: ShadowRoot }).inner
                return root.querySelector("iframe")!.contentDocument!.getElementById("editor")!.textContent
              })
              if (!asksChildren) {
                assert.include(value!, "x")
              } else {
                assert.strictEqual(yield* active, "input")
                assert.strictEqual(value, "old")
              }
            })),
          timeout
        )
      }

      for (const tree of ["document", "open shadow root", "closed shadow root"] as const) {
        it.effect(
          `inserts text into a field in an object or embed document in the ${tree}, as in an iframe's`,
          () =>
            Effect.scoped(Effect.gen(function*() {
              const { origin, crossSite } = yield* site
              const page = yield* newPage
              const cases = [
                ["iframe", "iframe", origin],
                ["object", "sameObject", origin],
                ["object", "crossObject", crossSite],
                ["embed", "sameEmbed", origin],
                ["embed", "crossEmbed", crossSite],
                ["embed", "otherCrossEmbed", crossSite]
              ] as const
              const html = cases.map(([tag, documentName, from]) =>
                shown(tag, documentName, fixtureUrl(from, shownField("input", documentName)))
              ).join("")
              const content = tree === "document"
                ? html
                : tree === "open shadow root"
                ? `<div id="host"></div><script>document.getElementById("host").attachShadow({ mode: "open" }).innerHTML = ${
                  JSON.stringify(html)
                }</script>`
                // The editor was in use before a frame took the focus, and must see none of the text
                : `<div id="editor" contenteditable>old</div><div id="host"></div><script>
                  window.inner = document.getElementById("host").attachShadow({ mode: "closed" })
                  window.inner.innerHTML = ${JSON.stringify(html)}
                  window.edits = []
                  for (const type of ["beforeinput", "input"]) {
                    document.getElementById("editor").addEventListener(type, () => window.edits.push(type))
                  }
                </script>`
              yield* page.goto(fixtureUrl(origin, report + content), { waitUntil: "load" })
              const inserted: Record<string, string> = {}
              const replaced: Record<string, string> = {}
              for (const [, documentName] of cases) {
                const closed = tree === "closed shadow root"
                if (closed) yield* page.locator("#editor").click()
                yield* focusShown(
                  page,
                  documentName,
                  Effect.gen(function*() {
                    if (closed) yield* clickIn(page, "inner", documentName)
                    else yield* page.locator(`#${documentName}`).click()
                  })
                )
                assert.strictEqual(
                  yield* page.evaluateInMainWorld(() =>
                    ((window as unknown as { inner?: ShadowRoot }).inner ??
                      document.getElementById("host")?.shadowRoot ?? document).activeElement?.id
                  ),
                  documentName
                )
                yield* page.keyboard.insertText("x")
                inserted[documentName] = yield* whenShown(page, documentName, (field) => field.value !== "")
                yield* page.evaluateInMainWorld(
                  (documentName) =>
                    (window as unknown as { send: (name: string, action: string) => void }).send(
                      documentName,
                      "select"
                    ),
                  documentName
                )
                yield* whenShown(page, documentName, (field) => field.selected > 0)
                yield* page.keyboard.insertText("\n")
                replaced[documentName] = yield* whenShown(page, documentName, (field) => field.selected === 0)
              }
              assert.deepStrictEqual(inserted, Object.fromEntries(cases.map(([, documentName]) => [documentName, "x"])))
              // What a line break leaves of a selected value is the browser's, so the iframe's field says what it is
              assert.notStrictEqual(replaced.iframe, "x")
              assert.deepStrictEqual(
                replaced,
                Object.fromEntries(cases.map(([, documentName]) => [documentName, replaced.iframe]))
              )
              if (tree === "closed shadow root") {
                assert.deepStrictEqual(
                  yield* page.evaluateInMainWorld(() => [
                    document.getElementById("editor")!.textContent,
                    (window as unknown as { edits: Array<string> }).edits
                  ]),
                  ["old", []]
                )
              }
            })),
          timeout
        )
      }

      it.effect(
        "inserts text where the focus is through closed shadow roots, in a page behind another too",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { origin, crossSite } = yield* site
            const page = yield* newPage
            // A document whose `hasFocus` says false stands in for a focused frame that no child admits to
            const mute = fixtureUrl(
              origin,
              `<script>Document.prototype.hasFocus = () => false</script>${shownField("input", "mute")}`
            )
            const deep = shown("iframe", "deep", fixtureUrl(crossSite, shownField("input", "deep")))
            yield* page.goto(
              fixtureUrl(
                origin,
                `${report}<div id="m"></div><script>
                  window.outer = document.getElementById("m").attachShadow({ mode: "closed" })
                  window.outer.innerHTML = ${JSON.stringify(shown("iframe", "mute", mute))}
                  // The body hosts a root with a field of its own and a root inside it that holds a frame
                  window.hostBody = () => {
                    window.first = document.body.attachShadow({ mode: "closed" })
                    window.first.innerHTML = '<input id="direct"><div id="nested"></div>'
                    window.second = window.first.getElementById("nested").attachShadow({ mode: "closed" })
                    window.second.innerHTML = ${JSON.stringify(deep)}
                  }
                </script>`
              ),
              { waitUntil: "load" }
            )
            yield* newPage

            yield* focusShown(page, "mute", clickIn(page, "outer", "mute"))
            const exit = yield* Effect.result(page.keyboard.insertText("x"))
            if (yield* fullySupports("frames.contentFrame")) {
              assert(Result.isSuccess(exit), Result.isFailure(exit) ? String(exit.failure) : "")
              yield* whenShown(page, "mute", (field) => field.value === "x")
            } else {
              assert(Result.isFailure(exit))
              assert.include(String(exit.failure), "may be in a frame inside a closed shadow root")
              assert.strictEqual(yield* whenShown(page, "mute", () => true), "")
            }

            // With nothing focused, the body has the focus as far as a script sees, and no frame says otherwise
            yield* page.mouse.click({ x: 300, y: 300 })
            assert.strictEqual(yield* page.evaluateInMainWorld(() => document.activeElement?.localName), "body")
            yield* page.keyboard.insertText("w")

            yield* page.evaluateInMainWorld(() => (window as unknown as { hostBody: () => void }).hostBody())
            yield* focusShown(page, "deep", clickIn(page, "second", "deep"))
            yield* page.keyboard.insertText("y")
            yield* whenShown(page, "deep", (field) => field.value === "y")

            yield* clickIn(page, "first", "direct")
            yield* page.keyboard.insertText("z")
            assert.strictEqual(
              yield* page.evaluateInMainWorld(() =>
                ((window as unknown as { first: ShadowRoot }).first.getElementById("direct") as HTMLInputElement).value
              ),
              "z"
            )
          })),
        timeout
      )

      it.effect(
        "inserts text into a field in an object document inside an iframe",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { origin, crossSite } = yield* site
            const page = yield* newPage
            const child = fixtureUrl(
              origin,
              shown("object", "nested", fixtureUrl(crossSite, shownField("input", "nested")))
            )
            yield* page.goto(fixtureUrl(origin, `${report}<iframe id="outer" src="${child}"></iframe>`), {
              waitUntil: "load"
            })
            yield* focusShown(page, "nested", page.frame(page.locator("#outer")).locator("#nested").click())
            assert.strictEqual(yield* page.evaluateInMainWorld(() => document.activeElement?.id), "outer")
            yield* page.keyboard.insertText("x")
            assert.strictEqual(yield* whenShown(page, "nested", (field) => field.value !== ""), "x")
          })),
        timeout
      )

      it.effect(
        "inserts nothing where the focused object shows no document",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { origin, crossSite } = yield* site
            const page = yield* newPage
            const child = fixtureUrl(crossSite, shownField("input", "other"))
            yield* page.goto(
              fixtureUrl(origin, `${report}<object id="empty" tabindex="0"></object><iframe src="${child}"></iframe>`),
              { waitUntil: "load" }
            )
            yield* whenShown(page, "other", () => true)
            yield* page.locator("#empty").focus()
            assert.strictEqual(yield* page.evaluateInMainWorld(() => document.activeElement?.id), "empty")
            yield* page.keyboard.insertText("x")
            assert.strictEqual(yield* whenShown(page, "other", () => true), "")
          })),
        timeout
      )

      // An `embed` gives no window of its own, so a browser that names a frame only by its window can't tell an empty
      // one from one showing another site's document
      it.effect(
        "says why where the focused embed's frame can't be told and no child frame has the focus",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { origin, crossSite } = yield* site
            const page = yield* newPage
            const child = fixtureUrl(crossSite, shownField("input", "other"))
            yield* page.goto(
              fixtureUrl(
                origin,
                `${report}<embed id="empty" tabindex="0" type="image/gif" src="data:image/gif;base64,R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw=="><iframe src="${child}"></iframe>`
              ),
              { waitUntil: "load" }
            )
            yield* page.locator("#empty").focus()
            assert.strictEqual(yield* page.evaluateInMainWorld(() => document.activeElement?.id), "empty")
            const exit = yield* Effect.result(page.keyboard.insertText("x"))
            if (yield* fullySupports("frames.contentFrame")) assert(Result.isSuccess(exit))
            else {
              assert(Result.isFailure(exit))
              assert.include(String(exit.failure), "no child frame says it has the focus")
            }
            assert.strictEqual((yield* readFields(page)).other?.value ?? "", "")
          })),
        timeout
      )

      it.effect("retains native design-mode events in the prepared child document", () =>
        Effect.gen(function*() {
          const { origin, crossSite } = yield* site
          const record = `<script>
            const nativeEvents = [];
            document.documentElement.dataset.nativeEvents = "[]";
            for (const type of ["keydown", "keypress", "keyup", "beforeinput", "input"]) {
              window.addEventListener(type, event => {
                nativeEvents.push({ type, target: event.target.tagName, trusted: event.isTrusted,
                  inputType: event.inputType || null, data: event.data || null });
                document.documentElement.dataset.nativeEvents = JSON.stringify(nativeEvents);
              }, true);
            }
          </script>`
          const child = fixtureUrl(
            crossSite,
            `<p id="target">old</p>${record}<script>document.designMode="on";</script>`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(
              fixtureUrl(origin, `<input id="other" value="other"><iframe src="${child}"></iframe>${record}`),
              { waitUntil: "load" }
            )
            yield* page.activate
            const frame = page.frame(page.locator("iframe"))
            const target = frame.locator("#target")
            yield* target.fill("new")
            const parentEvents = yield* page.evaluateInMainWorld(() =>
              JSON.parse(document.documentElement.dataset.nativeEvents!) as Array<{ type: string; target: string }>
            )
            const childEvents = JSON.parse(
              Option.getOrThrow(yield* frame.locator("html").readAttribute("data-native-events"))
            ) as Array<{ type: string; target: string; trusted: boolean; data: string | null }>
            console.info("native design-mode frame evidence", JSON.stringify({ parentEvents, childEvents }))
            // Where the browser's editing command fires no beforeinput (input.insertText partial, Firefox), Strider
            // dispatches it itself, untrusted
            const trustedBeforeInput = yield* fullySupports("input.insertText")
            assert(childEvents.some((event) => event.type === "beforeinput" && event.trusted === trustedBeforeInput))
            assert(childEvents.some((event) => event.type === "input" && event.trusted))
            assert(!parentEvents.some((event) => event.type === "beforeinput" || event.type === "input"))
            assert.strictEqual(yield* target.readText, "new")
            assert.strictEqual(yield* page.locator("#other").readValue, "other")
          }))
        }), timeout)

      it.effect(
        "keeps a design-mode fill in its child when beforeinput focuses the parent",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { origin } = yield* site
            const child = fixtureUrl(
              origin,
              `<p id="target">old</p><script>
            document.designMode = "on";
            document.addEventListener("beforeinput", () => {
              parent.document.body.dataset.beforeInput = "seen";
              parent.document.getElementById("other").focus();
            }, { once: true });
          </script>`
            )
            const page = yield* newPage
            yield* page.goto(fixtureUrl(origin, `<input id="other" value="safe"><iframe src="${child}"></iframe>`), {
              waitUntil: "load"
            })
            const target = page.frame(page.locator("iframe")).locator("#target")
            const exit = yield* target.fill("new").pipe(Deadline.within("2 seconds"), Effect.exit)
            assert.strictEqual(yield* page.evaluateInMainWorld(() => document.body.dataset.beforeInput), "seen")
            assert.strictEqual(yield* page.locator("#other").readValue, "safe")
            if (Exit.isSuccess(exit)) assert.strictEqual(yield* target.readText, "new")
          })),
        timeout
      )

      it.effect(
        "guards design-mode insertion when focus moves into an ancestor document",
        () =>
          Effect.gen(function*() {
            const { origin, crossSite } = yield* site
            const child = fixtureUrl(crossSite, `<p id="target">old</p><script>document.designMode="on";</script>`)
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(fixtureUrl(origin, `<input id="other" value="other"><iframe src="${child}"></iframe>`), {
                waitUntil: "load"
              })
              yield* page.activate
              const target = page.frame(page.locator("iframe")).locator("#target")
              assert(target instanceof LocatorImpl)
              const adapter = target.owner.runtime.model.adapter
              const original = adapter.dispatchInput
              const originalEvaluate = adapter.evaluate
              let changed = false
              const dispatchInput: typeof original = Effect.fnUntraced(function*(...args: Parameters<typeof original>) {
                if (!changed) {
                  changed = true
                  yield* page.evaluateInMainWorld(() => (document.getElementById("other") as HTMLInputElement).focus())
                    .pipe(Effect.orDie)
                }
                return yield* original(...args)
              })
              const evaluate: typeof originalEvaluate = Effect.fnUntraced(function*(realm, call) {
                const argument = call.arguments[0]
                const request = call.functionDeclaration === Engine.run && argument?._tag === "Value" &&
                    argument.value.type === "string"
                  ? JSON.parse(argument.value.value) as Engine.Request :
                  undefined
                if (!changed && request?.op === "insert") {
                  changed = true
                  yield* page.evaluateInMainWorld(() => (document.getElementById("other") as HTMLInputElement).focus())
                    .pipe(Effect.orDie)
                }
                return yield* originalEvaluate(realm, call)
              })
              yield* Effect.acquireUseRelease(
                Effect.sync(() => Object.assign(adapter, { dispatchInput, evaluate })),
                () => target.fill("new").pipe(Deadline.within("2 seconds")),
                () => Effect.sync(() => Object.assign(adapter, { dispatchInput: original, evaluate: originalEvaluate }))
              )
              assert(changed, "the test must move focus at the insertion boundary")
              assert.strictEqual(yield* page.locator("#other").readValue, "other")
              assert.strictEqual(yield* target.readText, "new")
            }))
          }),
        timeout
      )

      it.effect(
        "holds already queued ordinary input until interrupted fill guards are removed",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const child = fixtureUrl(origin, `<p id="target">old</p><script>document.designMode="on";</script>`)
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(fixtureUrl(origin, `<input id="other" value="other"><iframe src="${child}"></iframe>`), {
                waitUntil: "load"
              })
              const target = page.frame(page.locator("iframe")).locator("#target")
              assert(target instanceof LocatorImpl)
              const adapter = target.owner.runtime.model.adapter
              const original = adapter.evaluate
              const armed = yield* Deferred.make<void>()
              const cleaning = yield* Deferred.make<void>()
              const release = yield* Deferred.make<void>()
              const queued = yield* Deferred.make<void>()
              const input = target.owner.page.input
              const withPermit = input.withPermit.bind(input)
              const evaluate: typeof original = Effect.fnUntraced(function*(realm, call) {
                const argument = call.arguments[0]
                const request = call.functionDeclaration === Engine.run && argument?._tag === "Value" &&
                    argument.value.type === "string"
                  ? JSON.parse(argument.value.value) as Engine.Request :
                  undefined
                if (request?.op === "fillDisarm") {
                  yield* Deferred.succeed(cleaning, undefined)
                  yield* Deferred.await(release)
                }
                const result = yield* original(realm, call)
                if (request?.op === "fillGuard" && !request.ancestor) {
                  yield* Deferred.succeed(armed, undefined)
                  return yield* Effect.never
                }
                return result
              })
              yield* Effect.acquireUseRelease(
                Effect.sync(() => Object.assign(adapter, { evaluate })),
                () =>
                  Effect.gen(function*() {
                    const fill = yield* target.fill("new").pipe(Effect.forkScoped)
                    yield* Deferred.await(armed).pipe(Effect.timeout("2 seconds"))
                    yield* page.evaluateInMainWorld(() => {
                      const other = document.getElementById("other") as HTMLInputElement
                      other.focus()
                      other.setSelectionRange(5, 5)
                    })
                    yield* Effect.sync(() =>
                      Object.assign(input, {
                        withPermit: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
                          Deferred.succeed(queued, undefined).pipe(Effect.andThen(withPermit(effect)))
                      })
                    )
                    const ordinary = yield* page.keyboard.insertText("x").pipe(Effect.forkScoped)
                    yield* Deferred.await(queued)
                    yield* Effect.yieldNow
                    yield* Fiber.interrupt(fill).pipe(Effect.timeout("2 seconds"))
                    yield* Deferred.await(cleaning).pipe(Effect.timeout("2 seconds"))
                    assert.strictEqual(
                      ordinary.pollUnsafe(),
                      undefined,
                      "queued input must remain blocked during cleanup"
                    )
                    yield* Deferred.succeed(release, undefined)
                    yield* Fiber.join(ordinary).pipe(Effect.timeout("2 seconds"))
                    assert.strictEqual(yield* page.locator("#other").readValue, "otherx")
                    assert.strictEqual(yield* target.readText, "old")
                  }),
                () =>
                  Effect.gen(function*() {
                    yield* Deferred.succeed(release, undefined)
                    yield* Effect.sync(() => {
                      Object.assign(adapter, { evaluate: original })
                      Object.assign(input, { withPermit })
                    })
                  })
              )
            }))
          }),
        timeout
      )

      it.effect(
        "keeps ordinary input blocked when fill guard cleanup fails in a live document",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const child = fixtureUrl(origin, `<p id="target">old</p><script>document.designMode="on";</script>`)
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(fixtureUrl(origin, `<input id="other" value="other"><iframe src="${child}"></iframe>`), {
                waitUntil: "load"
              })
              const target = page.frame(page.locator("iframe")).locator("#target")
              assert(target instanceof LocatorImpl)
              const adapter = target.owner.runtime.model.adapter
              const original = adapter.evaluate
              const armed = yield* Deferred.make<void>()
              const failed = yield* Deferred.make<void>()
              let cleanupAttempts = 0
              const evaluate: typeof original = Effect.fnUntraced(function*(realm, call) {
                const argument = call.arguments[0]
                const request = call.functionDeclaration === Engine.run && argument?._tag === "Value" &&
                    argument.value.type === "string"
                  ? JSON.parse(argument.value.value) as Engine.Request :
                  undefined
                if (request?.op === "fillDisarm") {
                  cleanupAttempts++
                  if (cleanupAttempts === 2) yield* Deferred.succeed(failed, undefined)
                  return yield* Effect.die("injected cleanup failure in a still-live document")
                }
                const result = yield* original(realm, call)
                if (request?.op === "fillGuard" && !request.ancestor) {
                  yield* Deferred.succeed(armed, undefined)
                  return yield* Effect.never
                }
                return result
              })
              yield* Effect.acquireUseRelease(
                Effect.sync(() => Object.assign(adapter, { evaluate })),
                () =>
                  Effect.gen(function*() {
                    const fill = yield* target.fill("new").pipe(Effect.forkScoped)
                    yield* Deferred.await(armed).pipe(Effect.timeout("2 seconds"))
                    yield* Fiber.interrupt(fill).pipe(Effect.timeout("2 seconds"))
                    yield* Deferred.await(failed).pipe(Effect.timeout("2 seconds"))
                    yield* page.evaluateInMainWorld(() => {
                      const other = document.getElementById("other") as HTMLInputElement
                      other.focus()
                      other.setSelectionRange(5, 5)
                    })
                    const exit = yield* page.keyboard.insertText("x").pipe(Deadline.within("100 millis"), Effect.exit)
                    assert(Exit.isFailure(exit), "unconfirmed cleanup must prevent native input from being sent")
                    assert.strictEqual(cleanupAttempts, 2, "cleanup must attempt every document after a failure")
                    assert.strictEqual(yield* page.locator("#other").readValue, "other")
                    assert.strictEqual(yield* target.readText, "old")
                  }),
                () => Effect.sync(() => Object.assign(adapter, { evaluate: original }))
              )
            }))
          }),
        timeout
      )

      it.effect(
        "releases design-mode insertion guards on failure, interruption and dialogs",
        () =>
          Effect.gen(function*() {
            const { origin, crossSite } = yield* site
            const child = fixtureUrl(
              crossSite,
              `<p id="probe">child</p><p id="target">old</p><script>document.designMode="on";</script>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(fixtureUrl(origin, `<input id="other" value="other"><iframe src="${child}"></iframe>`), {
                waitUntil: "load"
              })
              yield* page.activate
              const frame = page.frame(page.locator("iframe"))
              const target = frame.locator("#target")
              const probe = frame.locator("#probe")
              assert(target instanceof LocatorImpl)
              const adapter = target.owner.runtime.model.adapter
              const original = adapter.evaluate
              const shown = yield* Deferred.make<void>()
              const releaseDialog = yield* Deferred.make<void>()
              yield* Dialog.handle(page, (dialog) =>
                Deferred.succeed(shown, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseDialog)),
                  Effect.andThen(Dialog.dismissAll(dialog))
                ))
              let probes = 0
              for (const phase of ["failure", "interruption", "dialog"] as const) {
                const armed = yield* Deferred.make<void>()
                const evaluate: typeof original = Effect.fnUntraced(function*(realm, call) {
                  const result = yield* original(realm, call)
                  const argument = call.arguments[0]
                  const request = call.functionDeclaration === Engine.run && argument?._tag === "Value" &&
                      argument.value.type === "string"
                    ? JSON.parse(argument.value.value) as Engine.Request :
                    undefined
                  if (request?.op === "fillGuard" && !request.ancestor) {
                    yield* Deferred.succeed(armed, undefined)
                    if (phase === "failure") return yield* Effect.die("injected after installing the insertion guards")
                    return yield* Effect.never
                  }
                  return result
                })
                yield* Effect.acquireUseRelease(
                  Effect.sync(() => Object.assign(adapter, { evaluate })),
                  () =>
                    Effect.gen(function*() {
                      const fiber = yield* target.fill("new").pipe(Deadline.within("2 seconds"), Effect.forkScoped)
                      yield* Deferred.await(armed).pipe(Effect.timeout("2 seconds"))
                      let opening: Fiber.Fiber<unknown, unknown> | undefined
                      if (phase === "dialog") {
                        opening = yield* page.evaluateInMainWorld(() => alert("hold insertion cleanup")).pipe(
                          Effect.forkScoped
                        )
                        yield* Deferred.await(shown).pipe(Effect.timeout("2 seconds"))
                      }
                      if (phase !== "failure") yield* Fiber.interrupt(fiber)
                      const exit = yield* Fiber.await(fiber)
                      assert(Exit.isFailure(exit))
                      if (phase === "dialog") {
                        yield* Deferred.succeed(releaseDialog, undefined)
                        yield* page.status.waitFor((status) => status._tag === "Open" && Option.isNone(status.prompt))
                          .pipe(Deadline.within("2 seconds"))
                        if (opening !== undefined) yield* Fiber.await(opening)
                      }
                    }),
                  () => Effect.sync(() => Object.assign(adapter, { evaluate: original }))
                )
                yield* page.evaluateInMainWorld(() => {
                  const other = document.getElementById("other") as HTMLInputElement
                  other.value = "other"
                  other.focus()
                  other.setSelectionRange(5, 5)
                })
                yield* page.keyboard.insertText("x")
                assert.strictEqual(yield* page.locator("#other").readValue, "otherx")
                yield* probe.click()
                yield* probe.press("End")
                yield* probe.press("x")
                probes++
                assert.strictEqual(yield* probe.readText, "child" + "x".repeat(probes))
                assert.strictEqual(yield* target.readText, "old")
              }
            }))
          }),
        timeout
      )

      it.effect("does not replay partially inserted design-mode text after focus moves", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture((origin) =>
            `<input id="other" value="other"><iframe src="${
              fixtureUrl(
                origin,
                `<p id="target">old</p><output id="events">0</output><script>
              document.designMode="on";
              document.addEventListener("input", () => {
                const events = document.getElementById("events");
                events.textContent = String(Number(events.textContent) + 1);
                parent.document.getElementById("other").focus();
              });</script>`
              )
            }"></iframe>`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            yield* page.activate
            const frame = page.frame(page.locator("iframe"))
            const result = yield* frame.locator("#target").fill("new").pipe(Deadline.within("2 seconds"), Effect.result)
            assert.strictEqual(yield* page.locator("#other").readValue, "other")
            const inputs = Number(yield* frame.locator("#events").readText)
            const text = yield* frame.locator("#target").readText
            if (result._tag === "Success") {
              assert.strictEqual(text, "new")
              assert.isAtLeast(inputs, 1)
            } else {
              assert(
                Locator.isLocatorError(result.failure) && result.failure.reason._tag === "BackendFailure",
                String(result.failure)
              )
              assert.strictEqual(inputs, 1)
              assert.isAbove(text.length, 0)
              assert.isBelow(text.length, 3)
              assert("new".startsWith(text))
            }
          }))
        }), timeout)

      it.effect(
        "fills a zero-size input that keeps focus with the visible check off",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<input id="field" value="old" style="width:0;height:0;border:0;padding:0">`
            )
            const page = yield* newPage
            yield* page.goto(url)
            yield* page.locator("#field").fill("new", { checks: { visible: false } })
            assert.strictEqual(yield* page.locator("#field").readValue, "new")
          })),
        timeout
      )

      it.effect(
        "does not fill another field when an overridden target cannot take focus",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<input id="other" value="keep"><input id="target" value="old" style="visibility:hidden">`
            )
            const page = yield* newPage
            yield* page.goto(url)
            yield* page.locator("#other").focus()
            const result = yield* page.locator("#target").fill("new", {
              checks: { visible: false }
            }).pipe(Effect.result)
            assert.deepStrictEqual({
              result: result._tag,
              other: yield* page.locator("#other").readValue,
              target: yield* page.locator("#target").readValue
            }, { result: "Failure", other: "keep", target: "old" })
          })),
        timeout
      )

      it.effect(
        "does not press into another field when an overridden target cannot take focus",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<input id="other" value="keep" onkeydown="events.textContent += 'keydown;'"><input id="target" value="old" style="visibility:hidden"><p id="events"></p>`
            )
            const page = yield* newPage
            yield* page.goto(url)
            yield* page.locator("#other").focus()
            const error = yield* page.locator("#target").press("x", { checks: { visible: false } }).pipe(Effect.flip)
            assert(Locator.isLocatorError(error) && error.reason._tag === "WrongElement", String(error))
            assert.deepStrictEqual({
              other: yield* page.locator("#other").readValue,
              target: yield* page.locator("#target").readValue,
              events: yield* page.locator("#events").readText
            }, { other: "keep", target: "old", events: "" })
          })),
        timeout
      )

      it.effect(
        "reports NotVisible when clicking a boxless element with the visible check off",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<!doctype html><style>body{margin:0}#hidden{visibility:hidden;width:80px;height:30px}#zero{width:0;height:0}</style><button id="none" style="display:none">None</button><button id="contents" style="display:contents"></button><div id="zero"></div><button id="hidden">Hidden</button>${out}${recordsClick}`
            )
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            const rectCounts = yield* page.evaluateInMainWorld(() => ({
              none: document.getElementById("none")!.getClientRects().length,
              contents: document.getElementById("contents")!.getClientRects().length,
              zero: document.getElementById("zero")!.getClientRects().length,
              hidden: document.getElementById("hidden")!.getClientRects().length
            }))
            assert.strictEqual(rectCounts.none, 0)
            assert.strictEqual(rectCounts.contents, 0)
            assert.isAbove(rectCounts.zero, 0)
            assert.isAbove(rectCounts.hidden, 0)

            const clickOutcome = (selector: string, options: Parameters<Locator.Locator["click"]>[0]) =>
              page.locator(selector).click(options).pipe(
                Deadline.within("300 millis"),
                Effect.match({
                  onFailure: (error) =>
                    Deadline.isTimeout(error)
                      ? Option.match(error.last, {
                        onNone: () => "Timeout(none)",
                        onSome: ({ value }) => (value as { _tag?: string })._tag ?? "Timeout(unknown)"
                      })
                      : String(error),
                  onSuccess: () => "clicked"
                })
              )

            const outcomes = {
              none: yield* clickOutcome("#none", { checks: { visible: false } }),
              contents: yield* clickOutcome("#contents", { checks: { visible: false } }),
              explicitPosition: yield* clickOutcome("#none", {
                position: { x: 1, y: 1 },
                checks: { visible: false, inViewport: false, receivesPointer: false }
              }),
              zero: yield* clickOutcome("#zero", { checks: { visible: false } })
            }
            const beforeHidden = yield* page.locator("#out").readText
            yield* page.locator("#hidden").click({ checks: { visible: false, receivesPointer: false } })
            const afterHidden = yield* page.locator("#out").readText
            assert.deepStrictEqual(outcomes, {
              none: "NotVisible",
              contents: "NotVisible",
              explicitPosition: "NotVisible",
              zero: "OutsideViewport"
            })
            assert.strictEqual(beforeHidden, "nothing yet")
            assert.notStrictEqual(afterHidden, "nothing yet")
          })),
        timeout
      )

      it.effect(
        "says the element wasn't scrolled when clicking below the fold with the inViewport check off",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<!doctype html><style>body{margin:0;height:3000px}</style><button id="below" style="position:absolute;top:2000px">Below</button><button id="source">Source</button><button id="off" style="position:fixed;left:-300px;top:10px;width:80px;height:30px">Off</button><button id="partly" style="position:fixed;left:-50px;top:60px;width:80px;height:30px">Partly</button><iframe style="position:absolute;left:200px;top:3000px;width:300px;height:2500px;border:0" srcdoc="<style>body{margin:0}</style><button style='position:absolute;top:2400px'>Framed</button>"></iframe>`
            )
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })

            const hintOf = <A, E>(action: Effect.Effect<A, E>) =>
              action.pipe(
                Deadline.within("1 second"),
                Effect.match({
                  onFailure: (error) => Deadline.isTimeout(error) ? Option.getOrNull(error.hint) : String(error),
                  onSuccess: () => "succeeded"
                })
              )

            // A new page's engine install and first frame, which the click's deadline doesn't have to cover
            yield* page.locator("#source").click({ trial: true })
            // None of these moves the page, so they wait out their deadlines together
            const { click, drag, offLeft } = yield* Effect.all({
              click: hintOf(page.locator("#below").click({ checks: { inViewport: false } })),
              // An explicit position off the screen, on an element partly in view
              offLeft: hintOf(
                page.locator("#partly").click({
                  position: { x: 10, y: 10 },
                  checks: { inViewport: false, receivesPointer: true }
                })
              ),
              // A drag scrolls its target whatever its own checks say, so the target's hint stays
              drag: hintOf(page.locator("#source").dragTo(page.locator("#off"), { checks: { inViewport: false } }))
            }, { concurrency: "unbounded" })
            const scrollY = yield* page.evaluateInMainWorld(() => window.scrollY)
            // In view in the iframe's own viewport, below the page's fold. Last, since the iframe starts wholly out of view,
            // so the action scrolls it in whatever its checks say, and the page moves
            const framed = page.frame(page.locator("iframe")).locator("button")
            yield* framed.count
            const belowFold = yield* hintOf(
              framed.click({ position: { x: 5, y: 5 }, checks: { inViewport: false, receivesPointer: true } })
            )
            const pageScrolled = (yield* page.evaluateInMainWorld(() => window.scrollY)) > 0
            const unscrolled =
              "The element has no action point in the viewport, and the inViewport check is off, so it wasn't scrolled into view"
            assert.deepStrictEqual({ click, scrollY, offLeft, drag, belowFold, pageScrolled }, {
              click: unscrolled,
              scrollY: 0,
              offLeft: unscrolled,
              drag: "The element is outside the viewport, even after it was scrolled into view",
              belowFold: unscrolled,
              pageScrolled: true
            })
          })),
        timeout
      )

      it.effect(
        "presses on an element that cannot take focus while nothing else has it",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<body onkeydown="events.textContent += event.key + ';'"><div id="panel">panel</div><p id="events"></p></body>`
            )
            const page = yield* newPage
            yield* page.goto(url)
            yield* page.locator("#panel").press("Escape")
            yield* page.locator("#panel").pressSequentially("ab")
            assert.strictEqual(yield* page.locator("#events").readText, "Escape;a;b;")
          })),
        timeout
      )

      it.effect(
        "delivers Escape to the root element when it has the focus",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<html tabindex="0" onkeydown="events.textContent = event.target.tagName"><body><div id="panel"></div><p id="events"></p></body></html>`
            )
            const page = yield* newPage
            yield* page.goto(url)
            yield* page.locator("html").focus()
            yield* page.locator("#panel").press("Escape")
            assert.strictEqual(yield* page.locator("#events").readText, "HTML")
          })),
        timeout
      )

      it.effect(
        "does not press on an element that cannot take focus while another field has it",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<body onkeydown="events.textContent += event.key + ';'"><input id="other" value="keep"><div id="panel">panel</div><p id="events"></p></body>`
            )
            const page = yield* newPage
            yield* page.goto(url)
            yield* page.locator("#other").focus()
            const error = yield* page.locator("#panel").press("Escape").pipe(Effect.flip)
            assert(isFocusMiss(error), String(error))
            const typed = yield* page.locator("#panel").pressSequentially("ab").pipe(Effect.flip)
            assert(isFocusMiss(typed), String(typed))
            assert.deepStrictEqual({
              other: yield* page.locator("#other").readValue,
              events: yield* page.locator("#events").readText
            }, { other: "keep", events: "" })
          })),
        timeout
      )

      /** A design-mode paragraph saying `old`, with the page's script, opened in a page that has the focus. */
      const designModePage = Effect.fnUntraced(function*(script: string) {
        const { url } = yield* fixture(() =>
          `<p id="target">old</p><script>document.designMode = "on"\n${script}</script>`
        )
        const page = yield* newPage
        yield* page.goto(url, { waitUntil: "load" })
        yield* page.activate
        return { page, target: page.locator("#target") }
      })

      // Move focus after preparation, just before the browser gets Delete. The span is part of the
      // paragraph. The input is a separate field, and the wrapper no longer contains the paragraph.
      const clearAfterFocusMoves = Effect.fnUntraced(function*(recipient: "input" | "span" | "div") {
        const { page, target } = yield* designModePage(`
          const target = document.getElementById("target")
          const other = document.createElement("${recipient}")
          other.tabIndex = 0
          other.id = "other"
          if (other.tagName === "SPAN") {
            other.contentEditable = "true"
            other.textContent = "child"
          }
          if (other.tagName === "DIV") {
            target.replaceWith(other)
            other.append(target)
          } else {
            target.append(other)
          }
          window.addEventListener("keydown", event => {
            if (event.target !== other) return
            document.body.dataset.canceled = "yes"
            event.preventDefault()
            if (other.tagName === "SPAN") target.textContent = "written"
          }, true)
        `)
        assert(target instanceof LocatorImpl)
        const adapter = target.owner.runtime.model.adapter
        const original = adapter.dispatchInput
        let moved = false
        const dispatchInput: typeof original = Effect.fnUntraced(function*(...args: Parameters<typeof original>) {
          if (!moved) {
            moved = true
            yield* page.evaluateInMainWorld(() => {
              const target = document.getElementById("target")!
              const other = document.getElementById("other")!
              if (other.tagName === "DIV") {
                other.after(target)
                other.textContent = "another editor"
              }
              other.focus()
            }).pipe(Effect.orDie)
          }
          return yield* original(...args)
        })
        yield* Effect.acquireUseRelease(
          Effect.sync(() => Object.assign(adapter, { dispatchInput })),
          () => target.clear().pipe(Deadline.within("2 seconds")),
          () => Effect.sync(() => Object.assign(adapter, { dispatchInput: original }))
        )
        assert.strictEqual(yield* page.evaluateInMainWorld(() => document.body.dataset.canceled), "yes")
        assert.strictEqual(yield* target.readText, recipient === "span" ? "written" : "")
      })

      it.effect(
        "keeps the text a design-mode editor writes when canceling Delete and removing its focused child",
        (context) =>
          Effect.gen(function*() {
            if (!(yield* supports("input.topLevelDesignMode"))) context.skip()
            yield* clearAfterFocusMoves("span")
          }),
        timeout
      )

      it.effect(
        "retries a design-mode clear when a nested input cancels its own Delete",
        (context) =>
          Effect.gen(function*() {
            if (!(yield* supports("input.topLevelDesignMode"))) context.skip()
            yield* clearAfterFocusMoves("input")
          }),
        timeout
      )

      it.effect(
        "retries a design-mode clear when a former ancestor cancels its own Delete",
        (context) =>
          Effect.gen(function*() {
            if (!(yield* supports("input.topLevelDesignMode"))) context.skip()
            yield* clearAfterFocusMoves("div")
          }),
        timeout
      )

      it.effect(
        "clears a design-mode paragraph when the page focuses a button after the selection is made",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { target } = yield* designModePage(
              `const button = document.createElement("button")
              document.body.append(button)
              document.addEventListener("selectionchange", () => setTimeout(() => button.focus()), { once: true })`
            )
            yield* target.clear()
            assert.strictEqual(yield* target.readText, "")
          })),
        timeout
      )

      const offInBeforeInput =
        `document.addEventListener("beforeinput", () => { document.designMode = "off" }, { capture: true, once: true })`

      it.effect(
        "fails a design-mode fill when the page turns design mode off before the text is inserted",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { page, target } = yield* designModePage(offInBeforeInput)
            const result = yield* target.fill("new").pipe(Effect.result)
            assert.strictEqual(yield* page.evaluateInMainWorld(() => document.body.innerText.trim()), "old")
            assert(result._tag === "Failure", "fill succeeded without inserting text")
            assert(isUninserted(result.failure), String(result.failure))
          })),
        timeout
      )

      it.effect(
        "fails a design-mode fill when a listener hides beforeinput and turns editing off after setContent",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.setContent(`<p id="target">old</p><script>
              document.designMode = "on"
              window.addEventListener("beforeinput", (event) => {
                event.stopImmediatePropagation()
                document.designMode = "off"
              }, { capture: true, once: true })
            </script>`)
            yield* page.activate
            const target = page.locator("#target")
            const result = yield* target.fill("new").pipe(Effect.result)
            assert.strictEqual(yield* target.readText, "old")
            assert(result._tag === "Failure", "fill succeeded without inserting text")
            assert(isUninserted(result.failure), String(result.failure))
          })),
        timeout
      )

      it.effect(
        "accepts a design-mode fill a listener hides and cancels after setContent, to write the text itself later",
        (context) =>
          Effect.scoped(Effect.gen(function*() {
            if (name === "Chromium") {
              context.skip("Chromium can't see a canceled beforeinput that's hidden after document.open")
            }
            const page = yield* newPage
            yield* page.setContent(`<p id="target">old</p><input id="other"><script>
              document.designMode = "on"
              window.written = new Promise((resolve) => {
                window.addEventListener("beforeinput", (event) => {
                  event.stopImmediatePropagation()
                  const other = document.getElementById("other")
                  if (event.target === other) return
                  event.preventDefault()
                  // The page's own edit of another field, whose \`input\` isn't the fill's
                  other.focus()
                  document.execCommand("insertText", false, "side")
                  other.blur()
                  document.designMode = "off"
                  setTimeout(() => {
                    document.getElementById("target").textContent = "new"
                    resolve()
                  }, 100)
                }, { capture: true })
              })
            </script>`)
            yield* page.activate
            const target = page.locator("#target")
            yield* target.fill("new")
            yield* page.evaluateInMainWorld(() => (window as unknown as { written: Promise<void> }).written)
            assert.strictEqual(yield* target.readText, "new")
            // Firefox's command leaves the other field empty
            if (name === "WebKit") assert.strictEqual(yield* page.locator("#other").readValue, "side")
          })),
        timeout
      )

      it.effect(
        "fails a design-mode fill when document.open leaves nowhere for the text to go",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { page, target } = yield* designModePage(
              `window.original = document.getElementById("target")
              window.addEventListener("beforeinput", () => {
                document.open()
                document.write("<p id=target>replacement</p>")
                document.close()
                document.designMode = "off"
              }, { capture: true, once: true })`
            )
            const result = yield* target.fill("new").pipe(Effect.result)
            assert.deepStrictEqual(
              yield* page.evaluateInMainWorld(() => [
                (window as unknown as { original: Element }).original.textContent,
                document.body.textContent
              ]),
              ["old", "replacement"]
            )
            assert(result._tag === "Failure", "fill succeeded without inserting text")
            assert(
              isUninserted(result.failure) ||
                (Locator.isLocatorError(result.failure) && result.failure.reason._tag === "NotEditable"),
              String(result.failure)
            )
          })),
        timeout
      )

      for (const action of ["clear", "fill"] as const) {
        it.effect(
          `fails a design-mode ${action === "fill" ? "empty fill" : "clear"} when the page turns design mode off first`,
          () =>
            Effect.scoped(Effect.gen(function*() {
              const { page, target } = yield* designModePage(offInBeforeInput)
              const result = yield* (action === "clear" ? target.clear() : target.fill("")).pipe(Effect.result)
              assert.strictEqual(yield* page.evaluateInMainWorld(() => document.body.innerText.trim()), "old")
              assert(result._tag === "Failure", "succeeded without deleting text")
              assert(isUndeleted(result.failure), String(result.failure))
            })),
          timeout
        )
      }

      it.effect(
        "accepts a design-mode fill the page cancels, to write the text itself later",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { page, target } = yield* designModePage(
              `window.written = new Promise((resolve) => {
                document.addEventListener("beforeinput", (event) => {
                  event.preventDefault()
                  document.designMode = "off"
                  setTimeout(() => {
                    document.getElementById("target").textContent = "new"
                    resolve()
                  }, 100)
                }, { capture: true, once: true })
              })`
            )
            yield* target.fill("new")
            yield* page.evaluateInMainWorld(() => (window as unknown as { written: Promise<void> }).written)
            assert.strictEqual(yield* target.readText, "new")
          })),
        timeout
      )

      /**
       * Fills each design-mode page, whose own `window` listener, added before the fill, cancels the first event of a
       * type and writes `written` itself. Asserts that every fill succeeds, keeps that text, and sends one such event.
       */
      const handledByPage = Effect.fnUntraced(function*(
        pages: ReadonlyArray<{
          readonly value: "clear" | "" | "new"
          readonly type: "beforeinput" | "keydown"
          readonly write: string
          /** What the page does before that: how it lays itself out, or another listener. */
          readonly setup?: string
        }>
      ) {
        const outcomes = []
        for (const entry of pages) {
          const { setup = "", type, value, write } = entry
          outcomes.push(
            yield* Effect.scoped(Effect.gen(function*() {
              const { page, target } = yield* designModePage(
                `${setup}
                window.events = 0
                window.addEventListener("${type}", () => { window.events++ }, true)
                window.addEventListener("${type}", (event) => {
                  event.preventDefault()
                  ${write}
                }, { capture: true, once: true })`
              )
              const result = yield* (value === "clear" ? target.clear() : target.fill(value)).pipe(Effect.result)
              return {
                ...entry,
                failure: result._tag === "Failure" ? String(result.failure) : undefined,
                text: yield* target.readText,
                events: yield* page.evaluateInMainWorld(() => (window as unknown as { events: number }).events)
              }
            }))
          )
        }
        assert.deepStrictEqual(
          outcomes,
          pages.map((page) => ({ ...page, failure: undefined, text: "written", events: 1 }))
        )
      })

      const writeInNewBody = `const target = document.getElementById("target")
        target.textContent = "written"
        const body = document.createElement("body")
        body.append(target)
        document.body = body`

      const writeInPlace = `document.getElementById("target").textContent = "written"`
      const writeReplacement = `const written = document.createElement("p")
        written.id = "target"
        written.textContent = "written"
        document.getElementById("target").replaceWith(written)`

      const savePreviousBody = `const previous = document.body
        ${writeInNewBody}
        window.snapshot = document.implementation.createHTMLDocument()
        window.snapshot.body = previous`

      // The paragraph in an editable island, itself inside content that isn't editable
      const inIsland = `const outer = document.createElement("div")
        outer.contentEditable = "false"
        const island = document.createElement("div")
        island.contentEditable = "true"
        island.append(document.getElementById("target"))
        outer.append(island)
        document.body.prepend(outer)`

      it.effect(
        "rejects a design-mode clear when Delete leaves an editable island and the body cancels its own input",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { page, target } = yield* designModePage(`
              ${inIsland}
              const other = document.createElement("p")
              other.id = "other"
              other.textContent = "other"
              document.body.append(other)
              document.addEventListener("keydown", () => {
                document.body.focus()
                getSelection().selectAllChildren(other)
              }, true)
              window.addEventListener("beforeinput", event => {
                if (event.target !== document.body || getSelection().toString() !== "other") return
                event.preventDefault()
                document.body.dataset.canceled = "yes"
              }, true)
            `)
            const result = yield* target.clear().pipe(Effect.result)
            assert.strictEqual(yield* page.evaluateInMainWorld(() => document.body.dataset.canceled), "yes")
            assert.strictEqual(yield* target.readText, "old")
            assert.strictEqual(yield* page.locator("#other").readText, "other")
            assert(result._tag === "Failure", String(result))
            assert(Locator.isLocatorError(result.failure) && result.failure.reason._tag === "BackendFailure")
            assert.strictEqual(result.failure.reason.kind, "Rejected")
          })),
        timeout
      )

      // Renders again on the Delete key, without canceling it, so another body receives the input that follows
      // A window capture listener runs before the guard, a document capture listener after it.
      const newBodyOnKeydown = (on: "window" | "document") =>
        `${on}.addEventListener("keydown", () => {
          const target = document.getElementById("target")
          const body = document.createElement("body")
          body.append(target)
          document.body = body
          getSelection().selectAllChildren(target)
        }, { capture: true, once: true })`

      // Renders the editable island again on the Delete key, without canceling it
      const newIslandOnKeydown = `${inIsland}
        document.addEventListener("keydown", () => {
          const target = document.getElementById("target")
          const next = document.createElement("div")
          next.contentEditable = "true"
          next.append(target)
          island.replaceWith(next)
          getSelection().selectAllChildren(target)
        }, { capture: true, once: true })`

      it.effect(
        "keeps a design-mode edit when the page moves what received the input or the paragraph",
        () =>
          handledByPage([
            { value: "clear", type: "keydown", write: savePreviousBody },
            { value: "new", type: "beforeinput", write: savePreviousBody },
            { value: "clear", type: "beforeinput", write: writeReplacement, setup: inIsland },
            { value: "clear", type: "beforeinput", write: writeReplacement, setup: newBodyOnKeydown("window") },
            { value: "clear", type: "beforeinput", write: writeReplacement, setup: newBodyOnKeydown("document") },
            { value: "clear", type: "beforeinput", write: writeInPlace, setup: newIslandOnKeydown }
          ]),
        timeout
      )

      it.effect(
        "keeps a design-mode clear the page handles after switching to contenteditable on Delete",
        () =>
          handledByPage([
            {
              value: "clear",
              type: "beforeinput",
              write:
                `if (event.target === editor && getSelection().toString() === "old") target.textContent = "written"`,
              setup: `const target = document.getElementById("target")
                const editor = document.createElement("div")
                editor.contentEditable = "true"
                target.replaceWith(editor)
                editor.append(target)
                document.addEventListener("keydown", () => {
                  document.designMode = "off"
                  editor.focus()
                  getSelection().selectAllChildren(target)
                }, { capture: true, once: true })`
            }
          ]),
        timeout
      )

      it.effect(
        "accepts a design-mode fill or clear the page's window listener cancels and writes itself",
        () =>
          handledByPage([
            { value: "clear", type: "beforeinput", write: writeInPlace },
            { value: "clear", type: "keydown", write: writeInPlace },
            { value: "", type: "beforeinput", write: writeInPlace },
            { value: "new", type: "beforeinput", write: writeInPlace }
          ]),
        timeout
      )

      it.effect(
        "accepts a canceled design-mode fill or clear when the page replaces the element or turns design mode off",
        () =>
          handledByPage([
            { value: "clear", type: "keydown", write: writeReplacement },
            { value: "new", type: "beforeinput", write: writeReplacement },
            { value: "new", type: "beforeinput", write: `${writeInPlace}\n document.designMode = "off"` }
          ]),
        timeout
      )

      it.effect(
        "accepts a design-mode fill when the page turns design mode off after the text went in",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { target } = yield* designModePage(
              `document.addEventListener("input", () => { document.designMode = "off" }, { capture: true, once: true })`
            )
            yield* target.fill("new")
            assert.strictEqual(yield* target.readText, "new")
          })),
        timeout
      )

      it.effect(
        "fill fails when the element stops taking text before the text is inserted",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<button id="away">away</button><div id="edit" contenteditable onbeforeinput="this.contentEditable = 'false'; getSelection().removeAllRanges(); document.getElementById('away').focus()">old</div>`
            )
            const page = yield* newPage
            yield* page.goto(url)
            const edit = page.locator("#edit")
            const error = yield* edit.fill("new").pipe(Effect.flip)
            assert(isUninserted(error), String(error))
            assert.strictEqual(yield* edit.readText, "old")
          })),
        timeout
      )

      it.effect(
        "fill fails when a nested control takes an unrelated edit and the editor locks",
        (context) =>
          Effect.scoped(Effect.gen(function*() {
            if (name !== "Chromium") context.skip("Only a native insertion is watched before dispatch")
            const { url } = yield* fixture(() =>
              `<div id="field" contenteditable onfocus="queueMicrotask(() => {
                other.focus()
                document.execCommand('insertText', false, 'other')
                other.readOnly = true; other.blur()
                this.contentEditable = 'false'
              })">old<input id="other"></div>`
            )
            const page = yield* newPage
            yield* page.goto(url)
            const field = page.locator("#field")
            const result = yield* field.fill("new").pipe(Effect.result)
            assert.strictEqual(yield* field.readText, "old")
            assert.strictEqual(yield* page.locator("#other").readValue, "other")
            assert(result._tag === "Failure")
            assert(isUninserted(result.failure), String(result.failure))
          })),
        timeout
      )

      it.effect(
        "fill fails when its beforeinput handler edits another field and then locks its own",
        (context) =>
          Effect.scoped(Effect.gen(function*() {
            if (name !== "Chromium") context.skip("Only a native insertion is watched before dispatch")
            const { url } = yield* fixture(() =>
              `<input id="field" value="old" onbeforeinput="if (event.data === 'new') {
                other.focus()
                document.execCommand('insertText', false, 'other')
                other.readOnly = true; other.blur()
                this.readOnly = true
              }"><input id="other">`
            )
            const page = yield* newPage
            yield* page.goto(url)
            const field = page.locator("#field")
            const result = yield* field.fill("new").pipe(Effect.result)
            assert.strictEqual(yield* field.readValue, "old")
            assert.strictEqual(yield* page.locator("#other").readValue, "other")
            assert(result._tag === "Failure")
            assert(isUninserted(result.failure), String(result.failure))
          })),
        timeout
      )

      it.effect(
        "fill recognizes a canceled beforeinput from the field's new editing host",
        (context) =>
          Effect.scoped(Effect.gen(function*() {
            if (name !== "Chromium") context.skip("Only a native insertion is watched before dispatch")
            const { url } = yield* fixture(() =>
              `<div id="root" contenteditable onbeforeinput="
                event.preventDefault()
                this.contentEditable = field.contentEditable = 'false'
                this.blur()
                window.addEventListener('commit', () => { field.textContent = event.data })
              "></div><div id="field" contenteditable onfocus="queueMicrotask(() => {
                root.moveBefore(this, null)
                root.focus()
                getSelection().selectAllChildren(this)
              })">old</div>`
            )
            const page = yield* newPage
            yield* page.goto(url)
            const field = page.locator("#field")
            const result = yield* field.fill("new").pipe(Effect.result)
            yield* page.evaluateInMainWorld(() => window.dispatchEvent(new Event("commit")))
            assert.strictEqual(yield* field.readText, "new")
            assert(result._tag === "Success", result._tag === "Failure" ? String(result.failure) : "")
          })),
        timeout
      )

      it.effect(
        "fill recognizes a canceled beforeinput after focus moves the field into a closed shadow root",
        (context) =>
          Effect.scoped(Effect.gen(function*() {
            if (name !== "Chromium") context.skip("Only a native insertion is watched before dispatch")
            const { url } = yield* fixture(() =>
              `<div id="root"></div><input id="field"><output></output><script>
                const shadow = root.attachShadow({ mode: "closed" })
                const input = document.querySelector("input")
                input.addEventListener("focus", () => queueMicrotask(() => {
                  shadow.appendChild(input)
                  input.focus()
                }), { once: true })
                input.addEventListener("beforeinput", event => {
                  event.preventDefault()
                  input.readOnly = true
                  input.blur()
                  window.addEventListener("commit", () => {
                    input.value = event.data
                    document.querySelector("output").textContent = input.value
                  })
                })
              </script>`
            )
            const page = yield* newPage
            yield* page.goto(url)
            const result = yield* page.locator("#field").fill("new").pipe(Effect.result)
            yield* page.evaluateInMainWorld(() => window.dispatchEvent(new Event("commit")))
            assert.strictEqual(yield* page.locator("output").readText, "new")
            assert(result._tag === "Success", result._tag === "Failure" ? String(result.failure) : "")
          })),
        timeout
      )

      it.effect(
        "fill recognizes a canceled beforeinput when Chromium replaces a lone surrogate",
        (context) =>
          Effect.scoped(Effect.gen(function*() {
            if (name !== "Chromium") context.skip("Only a native insertion is matched by its event data")
            const { url } = yield* fixture(() =>
              `<input value="old" onbeforeinput="event.preventDefault(); this.readOnly = true; this.blur()
                window.addEventListener('commit', () => { this.value = event.data })">`
            )
            const page = yield* newPage
            yield* page.goto(url)
            const field = page.locator("input")
            const result = yield* field.fill("a\uD800b").pipe(Effect.result)
            yield* page.evaluateInMainWorld(() => window.dispatchEvent(new Event("commit")))
            assert.strictEqual(yield* field.readValue, "a\uFFFDb")
            assert(result._tag === "Success", result._tag === "Failure" ? String(result.failure) : "")
          })),
        timeout
      )

      it.effect(
        "fill succeeds when an earlier window listener takes over beforeinput and writes later",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<input id="field" value="old"><script>
              window.addEventListener("beforeinput", event => {
                event.preventDefault()
                event.stopImmediatePropagation()
                const field = event.target
                field.readOnly = true
                field.blur()
                window.addEventListener("commit", () => { field.value = event.data })
              }, true)
            </script>`
            )
            const page = yield* newPage
            yield* page.goto(url)
            const field = page.locator("#field")
            const result = yield* field.fill("new").pipe(Effect.result)
            yield* page.evaluateInMainWorld(() => window.dispatchEvent(new Event("commit")))
            assert.strictEqual(yield* field.readValue, "new")
            assert(result._tag === "Success", result._tag === "Failure" ? String(result.failure) : "")
          })),
        timeout
      )

      it.effect(
        "fill fails when a focus handler edits a different field and leaves nowhere for the text",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<input id="other"><input id="field" value="old" onfocus="queueMicrotask(() => {
                other.focus()
                document.execCommand('insertText', false, 'other')
                other.readOnly = true; other.blur()
                this.readOnly = true
              })">`
            )
            const page = yield* newPage
            yield* page.goto(url)
            const field = page.locator("#field")
            const result = yield* field.fill("new").pipe(Effect.result)
            assert.strictEqual(yield* field.readValue, "old")
            assert.strictEqual(yield* page.locator("#other").readValue, "other")
            assert(result._tag === "Failure")
            assert(isUninserted(result.failure), String(result.failure))
          })),
        timeout
      )

      it.effect(
        "clear succeeds when an earlier window listener sees the deletion and restores and locks the field",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const fields = {
              input: `<input id="field" value="old">`,
              contenteditable: `<div id="field" contenteditable>old</div>`
            }
            const page = yield* newPage
            for (const [name, html] of Object.entries(fields)) {
              yield* page.setContent(`${html}${out}<script>
                window.addEventListener("input", event => {
                  const field = event.target
                  const key = "value" in field ? "value" : "textContent"
                  if (field[key] !== "") return
                  ${say("'deleted'")}
                  field[key] = "old"
                  field.readOnly = true
                  field.contentEditable = "false"
                }, true)
              </script>`)
              const field = page.locator("#field")
              const result = yield* field.clear().pipe(Effect.result)
              assert.strictEqual(yield* page.locator("#out").readText, "deleted", name)
              assert.strictEqual(yield* name === "input" ? field.readValue : field.readText, "old", name)
              assert(result._tag === "Success", `${name}: ${result._tag === "Failure" ? String(result.failure) : ""}`)
            }
          })),
        timeout
      )

      it.effect(
        "clear and an empty fill fail when the field stops taking input before anything is deleted",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const focusOnDelete = (move: string) =>
              `<button>b</button><iframe></iframe><script>{ const button = document.querySelector("button")
                document.addEventListener("keydown", () => { ${move} }, { once: true }) }</script>`
            const saysUnchanged = (failure: unknown) =>
              isUndeleted(failure) && String(failure).includes("stopped taking text or lost the focus")
            const framedOnSelection = {
              input: `<input id="field" value="old">`,
              editor: `<div id="field" contenteditable>old</div>`
            }
            const pages = {
              replacedOnFocus: `<input id="field" value="old" ${replacesOnFocus}>`,
              readOnlyOnFocus:
                `<input id="field" value="old" onfocus="queueMicrotask(() => { this.readOnly = true })">`,
              readOnlyInBeforeInput: `<input id="field" value="old" onbeforeinput="this.readOnly = true">`,
              disabledInBeforeInput: `<input id="field" value="old" onbeforeinput="this.disabled = true">`,
              editingOffInBeforeInput:
                `<div id="field" contenteditable onbeforeinput="this.contentEditable = 'false'">old</div>`,
              formattedAndLocked: `<div id="field" contenteditable onbeforeinput="
                if (event.inputType.startsWith('delete')) {
                  document.execCommand('bold')
                  this.contentEditable = 'false'
                }">old</div>`,
              // The field is gone, so the key lands on the body, whose cancellation says nothing of the field
              replacedAndKeyCanceledElsewhere: `<input id="field" value="old" ${replacesOnFocus}><script>
                document.body.addEventListener("keydown", event => event.preventDefault())</script>`,
              // The selection stays in the field, but Delete goes by the focus
              buttonOnKeyDown: `<input id="field" value="old">${focusOnDelete("button.focus()")}`,
              editorButtonOnKeyDown: `<div id="field" contenteditable>old</div>${focusOnDelete("button.focus()")}`,
              editorFrameOnKeyDown: `<div id="field" contenteditable>old</div>${
                focusOnDelete(`document.querySelector("iframe").focus()`)
              }`,
              editorBlurOnKeyDown: `<div id="field" contenteditable>old</div>${
                focusOnDelete("document.activeElement.blur()")
              }`,
              editorOwnButtonOnKeyDown: `<div contenteditable><p id="field">old</p><span contenteditable="false">${
                focusOnDelete("button.focus()")
              }</span></div>`
            }
            const page = yield* newPage
            const wrong: Array<string> = []
            for (const [name, html] of Object.entries(pages)) {
              const { url } = yield* fixture(() => html)
              const field = page.locator("#field")
              for (const [action, run] of [["clear", field.clear()], ["fill", field.fill("")]] as const) {
                yield* page.goto(url, { waitUntil: "load" })
                const result = yield* run.pipe(Effect.result)
                const left = /^editor|^editingOff|^formatted/.test(name)
                  ? yield* field.readText
                  : yield* field.readValue
                if (result._tag === "Success") wrong.push(`${name} ${action}: succeeded`)
                else if (!isUndeleted(result.failure)) wrong.push(`${name} ${action}: ${String(result.failure)}`)
                if (left !== "old") wrong.push(`${name} ${action}: left ${left}`)
              }
            }
            // A button inside the target can take the focus without taking the deletion.
            const nested = yield* fixture(() =>
              `<div id="field" contenteditable>old<span contenteditable="false"><button>b</button></span></div>
                <script>document.addEventListener("keydown", () => document.querySelector("button").focus(),
                  { once: true })</script>`
            )
            yield* page.goto(nested.url, { waitUntil: "load" })
            const editor = page.locator("#field")
            const cleared = yield* editor.clear().pipe(Effect.result)
            const remaining = yield* editor.readText
            if (cleared._tag === "Success" ? remaining !== "" : !isUndeleted(cleared.failure) || remaining !== "oldb") {
              wrong.push(`nested button: ${cleared._tag}, left ${remaining}`)
            }
            // The watch can't see into a frame's document, so it fails wherever the target is unchanged
            const inFrame = yield* fixture(() =>
              `<div id="field" contenteditable>old</div><iframe srcdoc="<input value=other>"></iframe>
                <script>document.addEventListener("keydown",
                  () => document.querySelector("iframe").contentDocument.querySelector("input").focus(),
                  { once: true })</script>`
            )
            yield* page.goto(inFrame.url, { waitUntil: "load" })
            const outer = page.locator("#field")
            const moved = yield* outer.clear().pipe(Effect.result)
            const kept = yield* outer.readText
            if (moved._tag === "Success" ? kept !== "" : !saysUnchanged(moved.failure) || kept !== "old") {
              wrong.push(
                `input in a frame: ${moved._tag === "Success" ? "Success" : String(moved.failure)}, left ${kept}`
              )
            }
            // Text too, where the focus leaves once the contents are selected
            for (const [name, html] of Object.entries(framedOnSelection)) {
              const { url } = yield* fixture(() =>
                `${html}<iframe></iframe><script>document.addEventListener("selectionchange",
                  () => document.querySelector("iframe").focus(), { once: true })</script>`
              )
              yield* page.goto(url, { waitUntil: "load" })
              const field = page.locator("#field")
              const result = yield* field.fill("new").pipe(Effect.result)
              const left = name === "editor" ? yield* field.readText : yield* field.readValue
              // WebKit's text can still go in, so it succeeds only if it did
              if ((result._tag === "Success") !== (left === "new")) {
                wrong.push(`${name} fill on selection: ${result._tag}, left ${left}`)
              } else if (result._tag === "Failure" && !isUninserted(result.failure)) {
                wrong.push(`${name} fill on selection: ${String(result.failure)}`)
              }
            }
            // A design-mode document takes keys on some backends wherever its selection is: it succeeds only if it did
            for (const framed of [false, true]) {
              const button = framed ? "parent.document.querySelector('button')" : "document.querySelector('button')"
              const markup = `<p id="field">old</p><script>document.designMode = "on"
                document.addEventListener("keydown", () => ${button}.focus(), { once: true })</script>`
              const { url } = yield* fixture(() =>
                framed
                  ? `<button>b</button><iframe srcdoc="${markup.replaceAll("\"", "&quot;")}"></iframe>`
                  : `<button>b</button>${markup}`
              )
              const root = framed ? page.frame(page.locator("iframe")) : page
              for (const action of ["clear", "fill"] as const) {
                yield* page.goto(url, { waitUntil: "load" })
                const field = root.locator("#field")
                const result = yield* (action === "clear" ? field.clear() : field.fill("")).pipe(Effect.result)
                const left = yield* field.readText
                if ((result._tag === "Success") !== (left === "")) {
                  wrong.push(`design mode${framed ? " in a frame" : ""} ${action}: ${result._tag}, left ${left}`)
                }
              }
            }
            assert.deepStrictEqual(wrong, [])
          })),
        timeout
      )

      it.effect(
        "clear succeeds on an already empty field, and where the page cancels or undoes the deletion",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const pages = {
              empty: [`<input id="field" onfocus="queueMicrotask(() => { this.readOnly = true })">`, ""],
              canceled: [`<input id="field" value="old" onbeforeinput="event.preventDefault()">`, "old"],
              canceledAndLocked: [
                `<input id="field" value="old" onbeforeinput="event.preventDefault(); this.readOnly = true">`,
                "old"
              ],
              keyCanceledAndLocked: [
                `<input id="field" value="old" onkeydown="event.preventDefault(); this.readOnly = true">`,
                "old"
              ],
              // The window sees only the shadow host as the key's target, and a selector can't reach the field after
              movedIntoClosedShadowRoot: [
                `<div id="root"></div><input id="field" value="old"><script>
                  const shadow = root.attachShadow({ mode: "closed" })
                  field.onkeydown = event => { event.preventDefault(); event.target.readOnly = true }
                  field.addEventListener("focus", () => queueMicrotask(() => {
                    const input = field
                    shadow.appendChild(input)
                    input.focus()
                  }), { once: true })
                </script>`,
                undefined
              ],
              restoredAndLocked: [
                `<input id="field" value="old" oninput="this.value = 'old'; this.readOnly = true">`,
                "old"
              ],
              // The page's own doing, so the focus it leaves on a button says nothing
              keyCanceledThenButton: [
                `<input id="field" value="old" onkeydown="event.preventDefault(); this.nextElementSibling.focus()">
                  <button>b</button>`,
                "old"
              ],
              canceledThenButton: [
                `<input id="field" value="old" onbeforeinput="event.preventDefault(); this.nextElementSibling.focus()">
                  <button>b</button>`,
                "old"
              ],
              restoredThenButton: [
                `<input id="field" value="old" oninput="this.value = 'old'; this.nextElementSibling.focus()">
                  <button>b</button>`,
                "old"
              ],
              // The key goes to the other field
              movedToAnotherField: [
                `<input id="field" value="old" onkeydown="this.nextElementSibling.focus()"><input value="other">`,
                "old"
              ]
            } as const
            const page = yield* newPage
            for (const [name, [html, left]] of Object.entries(pages)) {
              const { url } = yield* fixture(() => html)
              yield* page.goto(url, { waitUntil: "load" })
              const field = page.locator("#field")
              const result = yield* field.clear().pipe(Effect.result)
              assert(result._tag === "Success", `${name}: ${result._tag === "Failure" ? String(result.failure) : ""}`)
              if (left !== undefined) assert.strictEqual(yield* field.readValue, left, name)
            }
          })),
        timeout
      )

      it.effect(
        "fill succeeds when the page restores and locks the field after a single line break",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const fields = {
              textarea: `<textarea id="field">old</textarea>`,
              contenteditable: `<div id="field" contenteditable>old</div>`
            }
            const page = yield* newPage
            const failures: Array<string> = []
            for (const [name, html] of Object.entries(fields)) {
              const { url } = yield* fixture(() =>
                `${html}${out}<script>
                  document.querySelector("#field").addEventListener("input", function() {
                    if ("value" in this) {
                      if (this.value !== "\\n") return
                      this.value = "old"
                      this.readOnly = true
                    } else {
                      if (!this.querySelector("br")) return
                      this.textContent = "old"
                      this.contentEditable = "false"
                    }
                    ${say("'restored'")}
                  })
                </script>`
              )
              yield* page.goto(url, { waitUntil: "load" })
              const field = page.locator("#field")
              const result = yield* field.fill("\n").pipe(Effect.result)
              assert.strictEqual(yield* page.locator("#out").readText, "restored", name)
              assert.strictEqual(yield* name === "textarea" ? field.readValue : field.readText, "old", name)
              if (result._tag === "Failure") failures.push(`${name}: ${String(result.failure)}`)
            }
            assert.deepStrictEqual(failures, [])
          })),
        timeout
      )

      it.effect(
        "fill fails when a beforeinput handler formats the editor and then locks it",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<div id="field" contenteditable onbeforeinput="
                if (event.inputType.startsWith('insert')) {
                  document.execCommand('bold')
                  this.contentEditable = 'false'
                }">old</div>`
            )
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            const field = page.locator("#field")
            const result = yield* field.fill("new").pipe(Effect.result)
            assert.strictEqual(yield* field.readText, "old")
            assert(result._tag === "Failure", "succeeded")
            assert(isUninserted(result.failure), String(result.failure))
          })),
        timeout
      )

      it.effect(
        "fill fails when the field is made read-only as it takes focus",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<input id="field" value="old" onfocus="queueMicrotask(() => { this.readOnly = true })">`
            )
            const page = yield* newPage
            yield* page.goto(url)
            const error = yield* page.locator("#field").fill("new").pipe(Effect.flip)
            assert(isUninserted(error), String(error))
            assert.strictEqual(yield* page.locator("#field").readValue, "old")
          })),
        timeout
      )

      it.effect(
        "fill fails when a field in a cross-site frame is replaced as it takes focus",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { crossSite, origin } = yield* site
            const inner = fixtureUrl(
              crossSite,
              `<input id="field" value="old" onfocus="queueMicrotask(() => { this.replaceWith(this.cloneNode()) })">`
            )
            const page = yield* newPage
            yield* page.goto(fixtureUrl(origin, `<iframe id="frame" src="${inner}"></iframe>`))
            const field = page.frame(page.locator("#frame")).locator("#field")
            const error = yield* field.fill("new").pipe(Effect.flip)
            assert(isUninserted(error), String(error))
            assert.strictEqual(yield* field.readValue, "old")
          })),
        timeout
      )

      const leftWatch = (when: "during" | "after" | "rejected") => (context: { skip: (note: string) => void }) =>
        Effect.scoped(Effect.gen(function*() {
          // By name, before a page: no capability says which backend inserts natively
          if (name !== "Chromium") context.skip("Only a native insertion is watched")
          // A field that turns read-only as it takes focus gets no `beforeinput`, so the page never reports
          // and the read that "rejected" fails is always sent
          const { url } = yield* fixture(() =>
            when === "rejected"
              ? `<input id="field" value="old" onfocus="queueMicrotask(() => { this.readOnly = true })">`
              : `<input id="field" value="old">`
          )
          const page = yield* newPage
          yield* page.goto(url)
          const field = page.locator("#field")
          assert(field instanceof LocatorImpl)
          const adapter = field.owner.runtime.model.adapter
          const { dispatchInput, evaluate } = adapter
          const reached = yield* Deferred.make<void>()
          const removed = yield* Deferred.make<void>()
          const arrive = yield* Deferred.make<void>()
          const armed = yield* Deferred.make<void>()
          let rejected = false
          let arming: Parameters<typeof evaluate> | undefined
          let token = ""
          const restore = Effect.sync(() => void Object.assign(adapter, { dispatchInput, evaluate }))
          yield* Effect.addFinalizer(() => restore)
          const held: typeof evaluate = (realm, call) => {
            const argument = call.arguments[0]
            const request = argument?._tag === "Value" && argument.value.type === "string"
              ? argument.value.value
              : ""
            const watched = /"watch":\{"token":"([^"]+)"/.exec(request)
            if (watched !== null) {
              token = watched[1]!
              arming = [realm, call]
              if (when === "during") {
                // The round reaches the page only after the fill is gone and its removal has been answered
                const late = Deferred.await(arrive).pipe(
                  Effect.andThen(evaluate(realm, call)),
                  Effect.ensuring(Deferred.succeed(armed, undefined))
                )
                return Effect.forkDetach(late).pipe(
                  Effect.andThen(Deferred.succeed(reached, undefined)),
                  Effect.andThen(Effect.never)
                )
              }
            }
            if (when === "rejected" && request.includes(`"op":"insertionRead"`) && !rejected) {
              rejected = true
              return Effect.fail(
                new Adapter.AdapterError({
                  reason: new Reason.BackendFailure({
                    kind: "Rejected",
                    method: "evaluate",
                    hint: "test rejection"
                  })
                })
              )
            }
            const answer = evaluate(realm, call)
            return request.includes(`"op":"insertionRead"`)
              ? answer.pipe(Effect.ensuring(Deferred.succeed(removed, undefined)))
              : answer
          }
          const unsent: typeof dispatchInput = () =>
            Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.never))
          Object.assign(adapter, { evaluate: held, dispatchInput: when === "after" ? unsent : dispatchInput })
          if (when === "rejected") {
            yield* field.fill("new")
            assert.isTrue(rejected)
          } else {
            const fill = yield* field.fill("new").pipe(Effect.forkScoped)
            yield* Deferred.await(reached)
            yield* Fiber.interrupt(fill)
            yield* Deferred.await(removed)
          }
          if (when === "during") {
            yield* Deferred.succeed(arrive, undefined)
            yield* Deferred.await(armed)
          }
          yield* restore
          // A watch still on the field would now answer that nothing went in
          yield* field.evaluate((element) => element.remove())
          const [realm, call] = arming!
          const answer = yield* evaluate(realm, {
            ...call,
            arguments: [{
              _tag: "Value",
              value: { type: "string", value: JSON.stringify({ op: "insertionRead", watch: token }) }
            }]
          })
          assert(answer._tag === "Value" && answer.value.type === "string", answer._tag)
          assert.deepStrictEqual(JSON.parse(answer.value.value), { _tag: "Insertion", nothing: false })
        }))

      it.effect(
        "a fill interrupted during the round that watches its field leaves no watch",
        leftWatch("during"),
        timeout
      )
      it.effect(
        "a fill interrupted after the round that watches its field leaves no watch",
        leftWatch("after"),
        timeout
      )
      it.effect("a fill whose first watch read is rejected leaves no watch", leftWatch("rejected"), timeout)

      it.effect(
        "fill succeeds on a field adopted from another document that locks itself once the text is in",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<iframe id="source" srcdoc='<input id="field" value="old">'></iframe><script>
            addEventListener("load", () => {
              const field = document.adoptNode(source.contentDocument.getElementById("field"))
              field.oninput = () => { field.readOnly = true; field.blur() }
              document.body.append(field)
            })</script>`
            )
            const page = yield* newPage
            yield* page.goto(url)
            const field = page.locator("#field")
            yield* field.fill("new")
            yield* field.pipe(Expect.toHaveValue("new"))
          })),
        timeout
      )

      it.effect(
        "fill succeeds where the page takes the text over or the field keeps it out",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<input id="canceled" value="old" onbeforeinput="event.preventDefault(); this.readOnly = true; this.blur(); const data = event.data; setTimeout(() => { this.value = data }, 100)"><input id="full" value="" maxlength="0">`
            )
            const page = yield* newPage
            yield* page.goto(url)
            for (const [field, expected] of [["#canceled", "new"], ["#full", ""]] as const) {
              yield* page.locator(field).fill("new")
              yield* page.locator(field).pipe(Expect.toHaveValue(expected))
            }
          })),
        timeout
      )

      it.effect(
        "fills safely or reports the blocker when a top-level design-mode blur handler refocuses the input",
        (context) =>
          Effect.gen(function*() {
            if (!(yield* supports("input.topLevelDesignMode"))) {
              context.skip("Firefox cannot focus inputs in top-level design-mode documents; native typing reaches BODY")
            }
            const { url } = yield* fixture(() =>
              `<input id="other"><p id="target">old</p><script>
              document.designMode = "on";
              const other = document.getElementById("other");
              document.addEventListener("beforeinput", (event) => {
                if (event.data === "new") {
                  document.body.dataset.insertionTarget = event.target === other ? "other" : "document";
                }
              });
              other.onblur = () => {
                document.body.dataset.blurs = String(Number(document.body.dataset.blurs ?? 0) + 1);
                setTimeout(() => {
                  other.focus();
                  document.body.dataset.refocuses = String(Number(document.body.dataset.refocuses ?? 0) + 1);
                });
              };
              </script>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url, { waitUntil: "load" })
              yield* page.activate
              yield* page.locator("#other").click()
              yield* page.locator("#other").fill("other")
              const error = yield* page.locator("#target").fill("new").pipe(
                Deadline.within("1 second"),
                Effect.match({ onSuccess: () => undefined, onFailure: (error) => error })
              )
              assert.isAbove(
                yield* page.evaluateInMainWorld(() => Number(document.body.dataset.blurs ?? 0)),
                0,
                "the native blur handler must execute"
              )
              assert.notStrictEqual(
                yield* page.evaluateInMainWorld(() => document.body.dataset.insertionTarget),
                "other",
                "native insertion must not reach the previously focused input"
              )
              assert.strictEqual(yield* page.locator("#other").readValue, "other")
              // Scheduled refocus can race insertion. Successful completion is valid only on the intended target.
              assert.strictEqual(yield* page.locator("#target").readText, error === undefined ? "new" : "old")
              if (error !== undefined) {
                assert(Deadline.isTimeout(error), String(error))
                assert.isAbove(
                  yield* page.evaluateInMainWorld(() => Number(document.body.dataset.refocuses ?? 0)),
                  0,
                  "the asynchronous handler must run before it can block filling"
                )
                // A confirmed focus blocker was not sent. An unanswered apply call may have mutated the page,
                // so its dispatch stays unconfirmed even when earlier rounds reported PreparingFocus.
                assert.oneOf(JSON.stringify([error.phase, error.diagnostics.dispatch]), [
                  JSON.stringify(["waitingForCondition", { _tag: "NotSent" }]),
                  JSON.stringify(["dispatchedUnconfirmed", { _tag: "MayHaveBeenSent" }])
                ])
                // The target exists and passes every check. The focus blocker must not erase that evidence.
                assert(
                  error.history.some((entry) => {
                    const value = entry.value as { _tag: string; from?: string }
                    return value._tag === "PreparingFocus" && value.from?.includes("#other")
                  }),
                  JSON.stringify(error.history)
                )
              }
            }))
          }),
        timeout
      )

      it.effect("fills a paragraph of a design-mode frame after filling the parent", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture((origin) =>
            `<div id="parent" contenteditable>old parent</div><iframe src="${
              fixtureUrl(origin, `<body><p id="target">old</p><script>document.designMode = "on"</script></body>`)
            }"></iframe>`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            yield* page.locator("#parent").fill("parent")
            const frame = page.frame(page.locator("iframe"))
            yield* frame.locator("#target").fill("new")
            assert.strictEqual(yield* frame.locator("#target").readText, "new")
            assert.strictEqual(yield* page.locator("#parent").readText, "parent")
          }))
        }), timeout)

      // Selection and checked state are independent on these ARIA roles.
      for (const role of ["option", "treeitem"] as const) {
        for (
          const [state, attributes, expected] of [
            ["checked", "aria-checked=\"true\" aria-selected=\"false\"", true],
            ["unchecked", "aria-checked=\"false\" aria-selected=\"true\"", false]
          ] as const
        ) {
          it.effect(`reads ${role} checked state from aria-checked when ${state}`, () =>
            Effect.gen(function*() {
              const { url } = yield* fixture(() => `<div id="target" role="${role}" ${attributes}>Item</div>`)
              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* newPage
                yield* page.goto(url, { waitUntil: "load" })
                const target = page.locator("#target")
                assert.strictEqual(yield* target.isChecked, expected)
              }))
            }), timeout)
        }

        it.effect(`expects ${role} checked state independently of selection`, () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<div id="target" role="${role}" aria-checked="true" aria-selected="false">Item</div>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url)
              yield* page.locator("#target").pipe(Expect.toBeChecked, Deadline.within("1 second"))
            }))
          }), timeout)

        for (const initial of [false, true] as const) {
          const checked = initial !== true
          it.effect(
            `${checked ? "checks" : "unchecks"} ${role} with aria-checked ${String(initial)}`,
            () =>
              Effect.gen(function*() {
                const { url } = yield* fixture(() =>
                  `<div id="target" role="${role}" aria-checked="${initial}" aria-selected="${!initial}" onclick="this.setAttribute('aria-checked', '${checked}')">Item</div>`
                )
                yield* Effect.scoped(Effect.gen(function*() {
                  const page = yield* newPage
                  yield* page.goto(url)
                  const target = page.locator("#target")
                  yield* checked ? target.check() : target.uncheck()
                  assert.deepStrictEqual(yield* target.readAttribute("aria-checked"), Option.some(String(checked)))
                }))
              }),
            timeout
          )
        }

        it.effect(`snapshots ${role} checked and selected independently`, () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<div role="${role}" aria-label="Checked" aria-checked="true" aria-selected="false">Checked</div><div role="${role}" aria-label="Selected" aria-checked="false" aria-selected="true">Selected</div><div role="${role}" aria-label="Both" aria-checked="true" aria-selected="true">Both</div>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url, { waitUntil: "load" })
              const snapshot = yield* page.snapshot()
              const nodes = [...snapshot.refs.values()]
              const checked = nodes.find((node) => node.name._tag === "Accessible" && node.name.value === "Checked")!
              const selected = nodes.find((node) => node.name._tag === "Accessible" && node.name.value === "Selected")!
              assert.isTrue(checked.states.has("checked"))
              assert.isFalse(checked.states.has("selected"))
              assert.isFalse(selected.states.has("checked"))
              assert.isTrue(selected.states.has("selected"))
              const both = nodes.find((node) => node.name._tag === "Accessible" && node.name.value === "Both")!
              assert.isTrue(both.states.has("checked"))
              assert.isTrue(both.states.has("selected"))
            }))
          }), timeout)
      }

      it.effect(
        "expects an indeterminate checkbox, native or aria-checked mixed, and an unchecked one",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<input id="native" type="checkbox"><div id="aria" role="checkbox" aria-checked="mixed">Mixed</div><input id="checked" type="checkbox" checked><input id="unchecked" type="checkbox"><script>document.querySelector("#native").indeterminate = true</script>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url, { waitUntil: "load" })
              yield* page.locator("#native").pipe(
                Expect.toBeChecked({ indeterminate: true }),
                Deadline.within("1 second")
              )
              yield* page.locator("#aria").pipe(
                Expect.toBeChecked({ indeterminate: true }),
                Deadline.within("1 second")
              )
              yield* page.locator("#unchecked").pipe(
                Expect.toBeChecked({ checked: false }),
                Deadline.within("1 second")
              )
              const error = yield* page.locator("#checked").pipe(
                Expect.toBeChecked({ indeterminate: true }),
                Deadline.within("300 millis"),
                Effect.flip
              )
              assert(Expect.isExpectationFailed(error), String(error))
              assert.strictEqual(error.condition, "to be indeterminate")
              assert.deepStrictEqual(Option.map(error.last, (entry) => entry.value), Option.some("checked"))
            }))
          }),
        timeout
      )

      it.effect("waits for a checkbox to become indeterminate", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() =>
            `<input id="box" type="checkbox"><script>setTimeout(() => { document.querySelector("#box").indeterminate = true }, 200)</script>`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            yield* page.locator("#box").pipe(Expect.toBeChecked({ indeterminate: true }), Deadline.within("1 second"))
          }))
        }), timeout)

      for (const role of ["checkbox", "radio"] as const) {
        it.effect(`interprets checked keywords consistently for ${role}`, () =>
          Effect.gen(function*() {
            const tokens = ["true", "TRUE", "True", "false", "FALSE", "False", "mixed", "MIXED", "Mixed"]
            const { url } = yield* fixture(() =>
              tokens.map((token, i) =>
                `<div id="token${i}" role="${role}" aria-label="Token${i}" aria-checked="${token}" onclick="this.setAttribute('aria-checked', this.getAttribute('aria-checked').toLowerCase() === 'true' ? 'false' : 'true')">Token${i}</div>`
              ).join("")
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url, { waitUntil: "load" })
              const snapshot = yield* page.snapshot()
              for (const [i, token] of tokens.entries()) {
                const target = page.locator(`#token${i}`)
                const checked = i < 3
                const mixed = i >= 6 && ["checkbox", "menuitemcheckbox", "option", "treeitem"].includes(role)
                assert.strictEqual(yield* target.isChecked, checked, token)
                for (const value of [true, false]) {
                  assert.strictEqual(
                    yield* page.getByRole(role, { name: `Token${i}`, exact: true, checked: value }).count,
                    !mixed && checked === value ? 1 : 0,
                    token
                  )
                }
                const node = [...snapshot.refs.values()].find((node) =>
                  node.name._tag === "Accessible" && node.name.value === `Token${i}`
                )!
                assert.strictEqual(node.states.has("checked"), checked, token)
                // Exercise actual clicks and their postconditions, including the boolean view of mixed.
                if (checked) {
                  yield* target.check()
                  yield* target.uncheck()
                  assert.isFalse(yield* target.isChecked)
                } else {
                  yield* target.uncheck()
                  yield* target.check()
                  assert.isTrue(yield* target.isChecked)
                }
              }
            }))
          }), timeout)
      }

      // Option and treeitem are checkable with no aria-checked: check clicks, then requires aria-checked="true"
      for (const kind of ["option", "treeitem", "native option"] as const) {
        it.effect(
          `clicks ${kind} for check and fails StateUnchanged when only its selection changes`,
          () =>
            Effect.gen(function*() {
              const { url } = yield* fixture(() =>
                `${
                  kind === "native option"
                    ? `<select id="selection" size="2"><option value="a" selected>First</option><option id="target" value="b">Second</option></select>`
                    : `<div id="target" role="${kind}" aria-selected="false" onclick="this.setAttribute('aria-selected', 'true')">Item</div>`
                }<script>document.body.dataset.events = '0';
                  document.addEventListener('click', () => { document.body.dataset.events = String(Number(document.body.dataset.events) + 1) }, true)</script>`
              )
              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* newPage
                yield* page.goto(url, { waitUntil: "load" })
                const target = page.locator("#target")
                assert.isFalse(yield* target.isChecked)
                yield* target.pipe(Expect.toBeChecked({ checked: false }), Deadline.within("1 second"))
                // Already unchecked, so uncheck sends no input
                yield* target.uncheck()
                assert.deepStrictEqual(yield* page.locator("body").readAttribute("data-events"), Option.some("0"))
                const native = kind === "native option"
                if (native) assert.strictEqual(yield* page.locator("#selection").readValue, "a")
                // An option in a listbox select has no box of its own in stock WebKit, so check can't reach its click
                if (native && !listboxOptionsVisible[name]) return
                const failure = yield* target.check().pipe(Deadline.within("1 second"), Effect.flip)
                assert(Locator.isLocatorError(failure) && failure.reason._tag === "StateUnchanged", String(failure))
                assert.deepStrictEqual(yield* page.locator("body").readAttribute("data-events"), Option.some("1"))
                // The click selects a native option before check finds it still unchecked
                if (native) assert.strictEqual(yield* page.locator("#selection").readValue, "b")
              }))
            }),
          timeout
        )
      }

      for (
        const role of [
          "checkbox",
          "radio",
          "switch",
          "menuitemcheckbox",
          "menuitemradio",
          "option",
          "treeitem"
        ] as const
      ) {
        it.effect(
          `reads ${role} without a valid aria-checked as unchecked, and checks it`,
          () =>
            Effect.gen(function*() {
              const { url } = yield* fixture(() =>
                `<div id="target" role="${role}" onclick="this.setAttribute('aria-checked', this.getAttribute('aria-checked') === 'true' ? 'false' : 'true')">Item</div><div id="undefined" role="${role}" aria-checked="undefined">Undefined</div>`
              )
              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* newPage
                yield* page.goto(url, { waitUntil: "load" })
                const target = page.locator("#target")
                assert.isFalse(yield* target.isChecked)
                assert.isFalse(yield* page.locator("#undefined").isChecked)
                for (
                  const token of [
                    "",
                    "undefined",
                    "UNDEFINED",
                    "Undefined",
                    " ",
                    "\t\n",
                    " true ",
                    " false ",
                    " mixed ",
                    " undefined ",
                    "yes",
                    "bogus"
                  ]
                ) {
                  yield* page.evaluateInMainWorld(
                    (token) => document.getElementById("undefined")!.setAttribute("aria-checked", token),
                    token
                  )
                  assert.isFalse(yield* page.locator("#undefined").isChecked, token)
                  assert.strictEqual(yield* page.getByRole(role, { name: "Undefined", checked: false }).count, 1, token)
                  const snapshot = yield* page.snapshot()
                  assert.isFalse([...snapshot.refs.values()].some((node) => node.states.has("checked")), token)
                }
                yield* target.check()
                assert.isTrue(yield* target.isChecked)
                yield* target.uncheck()
                assert.isFalse(yield* target.isChecked)
              }))
            }),
          timeout
        )
      }

      it.effect(
        "preserves native checkbox and radio checked properties over ARIA states",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<input id="checkbox" type="checkbox" role="option" aria-checked="undefined"><input id="radio" type="radio" role="treeitem" aria-checked="false"><input id="checked" type="checkbox" checked aria-checked="false">`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url, { waitUntil: "load" })
              for (const id of ["checkbox", "radio"]) {
                const target = page.locator(`#${id}`)
                assert.isFalse(yield* target.isChecked)
                yield* target.check()
                assert.isTrue(yield* target.isChecked)
              }
              yield* page.locator("#checkbox").uncheck()
              assert.isFalse(yield* page.locator("#checkbox").isChecked)
              assert.isTrue(yield* page.locator("#checked").isChecked)
            }))
          }),
        timeout
      )

      for (const action of ["check", "uncheck"] as const) {
        it.effect(`chooses a reachable label fragment while performing ${action}`, () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<style>body{margin:0;font:16px/24px monospace}#wrap{position:absolute;left:20px;top:60px;width:240px}#cover{position:fixed;left:0;top:0;width:400px;height:84px}</style><input id="box" type="checkbox" ${
                action === "uncheck" ? "checked" : ""
              } onchange="out.textContent += event.isTrusted + ' '"><div id="wrap"><label id="label" for="box">${
                Array(6).fill("abcdefghij").join(" ")
              }</label></div><div id="cover"></div><output id="out" style="position:absolute;top:260px"></output>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url, { waitUntil: "load" })
              assert.isAbove(
                yield* page.evaluateInMainWorld(() => document.getElementById("label")!.getClientRects().length),
                1
              )
              yield* page.locator("#label")[action]().pipe(Deadline.within("2 seconds"))
              assert.strictEqual(yield* page.locator("#box").isChecked, action === "check")
              assert.strictEqual(yield* page.locator("#out").readText, "true")
            }))
          }), timeout)

        for (const stable of [false, 2, 4] as const) {
          it.effect(
            `offers immediate ${action} stability evidence with ${stable} frames`,
            () =>
              Effect.gen(function*() {
                const { url } = yield* fixture(() =>
                  `<input id="box" type="checkbox" ${
                    action === "uncheck" ? "checked" : ""
                  } onchange="out.textContent += event.isTrusted + ' '"><output id="out"></output>`
                )
                yield* Effect.scoped(Effect.gen(function*() {
                  const page = yield* newPage
                  yield* page.goto(url)
                  const box = page.locator("#box")
                  assert(box instanceof LocatorImpl)
                  const rounds = yield* observeChecks(box)
                  yield* box[action]({ checks: { stable: stable === false ? false : { frames: stable } } })
                  assert.strictEqual(rounds.length, 2)
                  assert.strictEqual(rounds[0]!.request.checks.stable, stable === false ? 0 : stable)
                  if (stable === false) {
                    assert.strictEqual(rounds[0]!.request.stability, undefined)
                    assert.strictEqual(rounds[1]!.request.stability, undefined)
                    assert.isAtLeast(rounds[1]!.frames, 1)
                  } else {
                    assert.strictEqual(rounds[0]!.request.stability, "capture")
                    const first = rounds[0]!.response
                    assert(first._tag === "Ready" && typeof first.stability === "string")
                    assert.strictEqual(rounds[1]!.request.stability, first.stability)
                    assert.strictEqual(rounds[0]!.frames, stable)
                  }
                  assert.strictEqual(yield* box.isChecked, action === "check")
                  assert.strictEqual(yield* page.locator("#out").readText, "true")
                }))
              }),
            timeout
          )
        }

        for (const trial of [false, true]) {
          it.effect(`keeps an already-correct ${action} a no-op with trial ${trial}`, () =>
            Effect.gen(function*() {
              const { url } = yield* fixture(() =>
                `<input id="box" type="checkbox" ${
                  action === "check" ? "checked" : ""
                } onclick="out.textContent += 'click '"><output id="out"></output>`
              )
              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* newPage
                yield* page.goto(url)
                const box = page.locator("#box")
                assert(box instanceof LocatorImpl)
                const rounds = yield* observeChecks(box)
                yield* box[action]({ trial })
                assert.strictEqual(rounds.length, 0)
                assert.strictEqual(yield* box.isChecked, action === "check")
                assert.strictEqual(yield* page.locator("#out").readText, "")
              }))
            }), timeout)
        }

        it.effect(`revalidates a trial ${action} without input or state changes`, () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<input id="box" type="checkbox" ${
                action === "uncheck" ? "checked" : ""
              } onclick="out.textContent += 'click '"><output id="out"></output>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url)
              const box = page.locator("#box")
              assert(box instanceof LocatorImpl)
              const rounds = yield* observeChecks(box)
              yield* box[action]({ trial: true })
              assert.strictEqual(rounds.length, 2)
              assert.strictEqual(rounds[0]!.request.sample, true)
              const first = rounds[0]!.response
              assert(first._tag === "Ready" && typeof first.stability === "string")
              assert.strictEqual(rounds[1]!.request.stability, first.stability)
              assert(rounds.every((round) => !round.request.apply))
              assert.strictEqual(yield* box.isChecked, action === "uncheck")
              assert.strictEqual(yield* page.locator("#out").readText, "")
              // A trial leaves no guard or held permit behind.
              yield* box[action]()
              assert.strictEqual(yield* box.isChecked, action === "check")
              assert.strictEqual(yield* page.locator("#out").readText, "click")
            }))
          }), timeout)

        it.effect(`resamples expired ${action} evidence under the immediate permit`, () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<input id="box" type="checkbox" ${
                action === "uncheck" ? "checked" : ""
              } onchange="out.textContent += event.isTrusted + ' '"><output id="out"></output>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url)
              const box = page.locator("#box")
              assert(box instanceof LocatorImpl)
              const rounds = yield* observeChecks(box)
              const input = box.owner.page.input
              const original = input.withPermitsIfAvailable
              const available = original.bind(input)
              yield* Effect.acquireRelease(
                Effect.sync(() => {
                  input.withPermitsIfAvailable = (permits) => (effect) =>
                    available(permits)(Effect.andThen(
                      page.evaluateInMainWorld(() =>
                        new Promise<void>((resolve) =>
                          requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
                        )
                      ).pipe(Effect.orDie),
                      effect
                    ))
                }),
                () =>
                  Effect.sync(() => {
                    input.withPermitsIfAvailable = original
                  })
              )
              yield* box[action]()
              assert.strictEqual(rounds.length, 2)
              assert.strictEqual(rounds[0]!.request.sample, true)
              assert.strictEqual(rounds[0]!.request.stability, "capture")
              assert.strictEqual(typeof rounds[1]!.request.stability, "string")
              assert.isAtLeast(rounds[1]!.frames, 2)
              assert.strictEqual(yield* box.isChecked, action === "check")
              assert.strictEqual(yield* page.locator("#out").readText, "true")
            }))
          }), timeout)

        it.effect(`serializes competing ${action} actions and confirms each state`, () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<input id="a" type="checkbox" ${
                action === "uncheck" ? "checked" : ""
              } onchange="out.textContent += this.id + ':' + event.isTrusted + ' '"><input id="b" type="checkbox" ${
                action === "uncheck" ? "checked" : ""
              } onchange="out.textContent += this.id + ':' + event.isTrusted + ' '"><output id="out"></output>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url)
              yield* Effect.all([page.locator("#a")[action](), page.locator("#b")[action]()], {
                concurrency: "unbounded"
              })
              assert.strictEqual(yield* page.locator("#a").isChecked, action === "check")
              assert.strictEqual(yield* page.locator("#b").isChecked, action === "check")
              assert.deepStrictEqual((yield* page.locator("#out").readText).trim().split(" ").sort(), [
                "a:true",
                "b:true"
              ])
            }))
          }), timeout)

        it.effect(`takes new evidence and acts once after the guard stops a ${action}`, () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<input id="box" type="checkbox" ${
                action === "uncheck" ? "checked" : ""
              } onclick="out.textContent += 'click '"><output id="out"></output>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url)
              const box = page.locator("#box")
              assert(box instanceof LocatorImpl)
              const rounds = yield* observeChecks(box)
              const adapter = box.owner.runtime.model.adapter
              const original = adapter.dispatchInput
              const toggleCover = (present: boolean) =>
                page.evaluateInMainWorld((present: boolean) => {
                  if (!present) return document.getElementById("cover")!.remove()
                  const cover = document.createElement("div")
                  cover.id = "cover"
                  cover.style.cssText = "position:fixed;inset:0;z-index:1"
                  document.body.append(cover)
                }, present).pipe(Effect.orDie)
              let dispatches = 0
              const dispatchInput: typeof original = (...args) =>
                ++dispatches === 1
                  // The cover arrives after the check under the permit, so only the armed guard can stop the gesture
                  ? toggleCover(true).pipe(
                    Effect.andThen(original(...args)),
                    Effect.tap(() => toggleCover(false))
                  )
                  : original(...args)
              yield* Effect.acquireRelease(
                Effect.sync(() => Object.assign(adapter, { dispatchInput })),
                () =>
                  Effect.sync(() => {
                    Object.assign(adapter, { dispatchInput: original })
                  })
              )
              yield* box[action]()
              assert.strictEqual(dispatches, 2)
              assert.strictEqual(yield* box.isChecked, action === "check")
              assert.strictEqual(yield* page.locator("#out").readText, "click")
              const tokens = rounds.flatMap((round) =>
                round.response._tag === "Ready" && round.response.stability !== undefined
                  ? [round.response.stability]
                  : []
              )
              assert.strictEqual(tokens.length, 2)
              assert.notStrictEqual(tokens[0], tokens[1])
              assert.deepStrictEqual(
                rounds.filter((round) => round.request.apply).map((round) => round.request.stability),
                tokens
              )
            }))
          }), timeout)

        it.effect(`reports prevented ${action} once without retrying input`, () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<input id="box" type="checkbox" ${
                action === "uncheck" ? "checked" : ""
              } onclick="event.preventDefault(); out.textContent += event.isTrusted + ' '"><output id="out"></output>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url)
              const box = page.locator("#box")
              const error = yield* box[action]().pipe(Effect.flip)
              assert(Locator.isLocatorError(error) && error.reason._tag === "StateUnchanged")
              assert.deepStrictEqual(error.diagnostics.dispatch, { _tag: "Acknowledged", result: "ok" })
              assert.strictEqual(yield* box.isChecked, action === "uncheck")
              assert.strictEqual(yield* page.locator("#out").readText, "true")
            }))
          }), timeout)
      }

      it.effect("preserves browser rejection in a public locator failure", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() => `<button id="button">Press</button>`)
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url)
            const button = page.locator("#button")
            assert(button instanceof LocatorImpl)
            const adapter = button.owner.runtime.model.adapter
            const original = adapter.dispatchInput
            const rejected = new Protocol.ProtocolError({
              reason: new Protocol.Rejected({
                method: "Input.dispatchMouseEvent",
                reason: "InvalidArgument",
                code: -32602,
                description: "refused"
              })
            })
            const fake = BoundedAdapter.make({
              dispatchInput: () =>
                Effect.fail(
                  new Adapter.AdapterError({
                    reason: { _tag: "Protocol", error: rejected }
                  })
                )
            } as unknown as Adapter.AdapterConnection)
            yield* Effect.acquireRelease(
              Effect.sync(() => Object.assign(adapter, { dispatchInput: fake.dispatchInput })),
              () => Effect.sync(() => Object.assign(adapter, { dispatchInput: original }))
            )
            const error = yield* button.click().pipe(Effect.flip)
            assert(Locator.isLocatorError(error) && error.reason._tag === "BackendFailure")
            assert.deepStrictEqual(error.diagnostics.dispatch, { _tag: "Acknowledged", result: "rejected" })
            assert.strictEqual(error.reason.cause, rejected)
          }))
        }), timeout)

      for (const action of ["fill", "focus"] as const) {
        it.effect(`records the engine's confirmed ${action} answer`, () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() => `<input id="field">`)
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url)
              const field = page.locator("#field")
              assert(field instanceof LocatorImpl)
              const adapter = field.owner.runtime.model.adapter
              const original = adapter.evaluate
              let reject = false
              const rejected = new Protocol.ProtocolError({
                reason: new Protocol.Rejected({
                  method: "Runtime.callFunctionOn",
                  reason: "InvalidArgument",
                  code: -32602,
                  description: "refused"
                })
              })
              let actionRecord: InternalOperation.Record | undefined
              yield* Effect.acquireRelease(
                Effect.sync(() =>
                  Object.assign(adapter, {
                    evaluate: (...args: Parameters<typeof original>) =>
                      Effect.flatMap(InternalOperation.current, (record) => {
                        if (Option.isSome(record)) actionRecord = record.value
                        const call = args[1]
                        const argument = call.arguments[0]
                        if (
                          reject && call.functionDeclaration === Engine.run && argument?._tag === "Value" &&
                          argument.value.type === "string"
                        ) {
                          const request = JSON.parse(argument.value.value) as Engine.Request
                          if (request.op === "act" && request.apply) {
                            return Effect.fail(
                              new Adapter.AdapterError({
                                reason: { _tag: "Protocol", error: rejected }
                              })
                            )
                          }
                        }
                        return original(...args)
                      })
                  })
                ),
                () => Effect.sync(() => Object.assign(adapter, { evaluate: original }))
              )
              const result = yield* Effect.gen(function*() {
                yield* (action === "fill" ? field.fill("value") : field.focus())
                assert.deepStrictEqual(actionRecord?.dispatch, { _tag: "Acknowledged", result: "ok" })
                const record = yield* InternalOperation.record
                return record.timeout(Option.none())
              }).pipe(Operation.named("engine action"))
              assert.deepStrictEqual(result.diagnostics.dispatch, { _tag: "Acknowledged", result: "ok" })
              reject = true
              const error = yield* (action === "fill" ? field.fill("other") : field.focus()).pipe(Effect.flip)
              assert(Locator.isLocatorError(error) && error.reason._tag === "BackendFailure")
              assert.deepStrictEqual(error.diagnostics.dispatch, { _tag: "Acknowledged", result: "rejected" })
              assert.strictEqual(error.reason.cause, rejected)
            }))
          }), timeout)
      }

      it.effect(
        "selectOption waits while the chosen option or its optgroup is disabled",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<select id="s"><option value="a">Ay</option><option value="off" disabled>Off</option><optgroup label="G" disabled><option value="grouped">Grouped</option></optgroup></select>`
            )
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            const select = page.locator("#s")
            for (const value of ["off", "grouped"]) {
              const error = yield* select.selectOption({ value }).pipe(
                Deadline.within("1 second"),
                Effect.flip
              )
              assert(Deadline.isTimeout(error), String(error))
              const hint = String(error.hint.pipe(Option.getOrUndefined))
              assert.include(hint, `value "${value}"`)
              assert.include(hint, "is disabled")
              assert.strictEqual(yield* select.readValue, "a")
            }
          })),
        timeout
      )

      it.effect(
        "selectOption chooses a disabled option once it is enabled, or when enabled isn't checked",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<select id="s" onchange="window.changes = (window.changes ?? []).concat(this.value)"><option value="a">Ay</option><option value="off" disabled>Off</option><optgroup id="g" label="G" disabled><option value="grouped">Grouped</option></optgroup><option value="forced" disabled>Forced</option></select>`
            )
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            const select = page.locator("#s")
            for (const [value, enable] of [["off", "#s [value=off]"], ["grouped", "#g"]] as const) {
              const pending = yield* select.selectOption({ value }).pipe(
                Deadline.within("5 seconds"),
                Effect.forkScoped
              )
              const early = yield* select.selectOption({ value }).pipe(Deadline.within("300 millis"), Effect.flip)
              assert(Deadline.isTimeout(early), String(early))
              yield* page.evaluateInMainWorld((selector: string) => {
                document.querySelector(selector)!.removeAttribute("disabled")
              }, enable)
              yield* Fiber.join(pending)
              assert.strictEqual(yield* select.readValue, value)
            }
            yield* select.selectOption({ value: "forced" }, { checks: { enabled: false } }).pipe(
              Deadline.within("2 seconds")
            )
            assert.strictEqual(yield* select.readValue, "forced")
            assert.deepStrictEqual(
              yield* page.evaluateInMainWorld(() => (window as unknown as { changes: Array<string> }).changes),
              ["off", "grouped", "forced"]
            )
          })),
        timeout
      )

      it.effect("chooses options, checks boxes and sets files", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() =>
            `<select id="s" onchange="${
              say("'chose ' + this.value")
            }"><option value="a">Ay</option><option value="b">Bee</option></select><select id="m" multiple><option value="x">Ex</option><option value="y">Why</option><option value="z">Zed</option></select><input id="c" type="checkbox"><input id="stuck" type="checkbox" onclick="event.preventDefault()"><input id="f" type="file" onchange="${
              say("this.files[0].name")
            }"><button id="go">Go</button><select id="redirected" onchange="this.value = 'a'"><option value="a">Ay</option><option value="b">Bee</option></select><select id="renamed" oninput="this.options[1].value = 'renamed'"><option value="a">Ay</option><option value="b">Bee</option></select><script>setTimeout(() => document.getElementById('s').add(new Option('Late', 'l')), 300)</script>${out}`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url)
            assert.deepStrictEqual(yield* page.locator("#s").selectOption({ value: "b" }, { trial: true }), [])
            assert.strictEqual(yield* page.locator("#s").readValue, "a")
            assert.strictEqual(yield* page.locator("#out").readText, "nothing yet")
            assert.deepStrictEqual(yield* page.locator("#s").selectOption({ label: "Bee" }), ["b"])
            yield* page.getByText("chose b").pipe(Expect.toBeVisible)
            // A select without multiple keeps the matching option that comes first in the document
            assert.deepStrictEqual(yield* page.locator("#s").selectOption([{ value: "b" }, { index: 0 }]), ["a"])
            assert.strictEqual(yield* page.locator("#s").readValue, "a")
            // An option that arrives later is waited for
            assert.deepStrictEqual(yield* page.locator("#s").selectOption({ value: "l" }), ["l"])
            assert.strictEqual(yield* page.locator("#s").readValue, "l")
            // No choices leave a select without multiple with nothing selected, not its first option
            assert.deepStrictEqual(yield* page.locator("#s").selectOption([]), [])
            assert.strictEqual(
              yield* page.evaluateInMainWorld(() => (document.getElementById("s") as HTMLSelectElement).selectedIndex),
              -1
            )
            assert.strictEqual(yield* page.locator("#s").readValue, "")
            // A multiple select gives every value chosen, in document order, and no choices deselect all
            assert.deepStrictEqual(
              yield* page.locator("#m").selectOption([{ value: "z" }, { label: "Ex" }]),
              ["x", "z"]
            )
            assert.deepStrictEqual(yield* page.locator("#m").selectOption([]), [])
            const notSelect = yield* page.locator("#go").selectOption({ index: 0 }).pipe(Effect.flip)
            assert(Locator.isLocatorError(notSelect) && notSelect.reason._tag === "WrongElement", String(notSelect))
            const box = page.locator("#c")
            yield* box.check()
            assert.isTrue(yield* box.isChecked)
            yield* box.check()
            assert.isTrue(yield* box.isChecked)
            yield* box.uncheck()
            assert.isFalse(yield* box.isChecked)
            const stuck = yield* page.locator("#stuck").check().pipe(Effect.flip)
            assert(Locator.isLocatorError(stuck) && stuck.reason._tag === "StateUnchanged", String(stuck))
            const notBox = yield* page.locator("#go").check().pipe(Effect.flip)
            assert(Locator.isLocatorError(notBox) && notBox.reason._tag === "WrongElement", String(notBox))
            yield* page.locator("#f").setInputFiles(FileInput.local(import.meta.filename))
            yield* page.getByText("interaction.ts").pipe(Expect.toBeVisible)
            const missing = yield* page.locator("#f").setInputFiles(FileInput.local("/nowhere/at/all.txt")).pipe(
              Effect.flip
            )
            assert(Locator.isLocatorError(missing) && missing.reason._tag === "FileUnreadable", String(missing))
            const notFile = yield* page.locator("#go").setInputFiles(FileInput.local(import.meta.filename)).pipe(
              Effect.flip
            )
            assert(Locator.isLocatorError(notFile) && notFile.reason._tag === "WrongElement", String(notFile))
            // Only chosen options still selected after the events contribute values.
            assert.deepStrictEqual(yield* page.locator("#redirected").selectOption({ value: "b" }), [])
            assert.strictEqual(yield* page.locator("#redirected").readValue, "a")
            // A chosen option remains chosen when an input handler changes its value.
            const renamed = yield* page.locator("#renamed").selectOption({ value: "b" })
            assert.strictEqual(yield* page.locator("#renamed").readValue, "renamed")
            assert.deepStrictEqual(renamed, ["renamed"])
          }))
        }), timeout)

      it.effect(
        "sets a local file with the type its name's extension gives",
        () =>
          Effect.gen(function*() {
            const folder = fs.mkdtempSync(path.join(os.tmpdir(), "strider-types-"))
            yield* Effect.addFinalizer(() => Effect.sync(() => fs.rmSync(folder, { recursive: true, force: true })))
            const names = ["a.txt", "b.png", "c.json"]
            for (const name of names) fs.writeFileSync(path.join(folder, name), "x")
            const { url } = yield* fixture(() => `<input id="f" type="file" multiple>`)
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url)
              yield* page.locator("#f").setInputFiles(names.map((name) => FileInput.local(path.join(folder, name))))
              assert.deepStrictEqual(
                yield* page.evaluateInMainWorld(() =>
                  [...(document.getElementById("f") as HTMLInputElement).files!].map((file) => [file.name, file.type])
                ),
                [["a.txt", "text/plain"], ["b.png", "image/png"], ["c.json", "application/json"]]
              )
            }))
          }).pipe(Effect.scoped),
        timeout
      )

      /** A folder holding `a.txt` and `sub/b.txt`, removed with the scope. */
      const folderOnDisk = Effect.gen(function*() {
        const folder = fs.mkdtempSync(path.join(os.tmpdir(), "strider-folder-"))
        yield* Effect.addFinalizer(() => Effect.sync(() => fs.rmSync(folder, { recursive: true, force: true })))
        fs.writeFileSync(path.join(folder, "a.txt"), "a")
        fs.mkdirSync(path.join(folder, "sub"))
        fs.writeFileSync(path.join(folder, "sub", "b.txt"), "bb")
        return folder
      })
      const chosenFiles = () =>
        [...(document.getElementById("d") as HTMLInputElement).files!]
          .map((file) => [file.webkitRelativePath, file.size] as const)
          .sort(([a], [b]) => a.localeCompare(b))

      it.effect(
        "sets a folder on a directory input: the files under it, with their paths from the folder",
        () =>
          Effect.gen(function*() {
            if (!(yield* supports("upload.folders"))) return
            const folder = yield* folderOnDisk
            const { url } = yield* fixture(() => `<input id="d" type="file" webkitdirectory>`)
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url)
              yield* page.locator("#d").setInputFiles(FileInput.local(folder))
              const name = path.basename(folder)
              assert.deepStrictEqual(yield* page.evaluateInMainWorld(chosenFiles), [
                [`${name}/a.txt`, 1],
                [`${name}/sub/b.txt`, 2]
              ])
            }))
          }),
        timeout
      )

      it.effect(
        "sets a folder when the page stops change events during capture",
        () =>
          Effect.gen(function*() {
            if (!(yield* supports("upload.folders"))) return
            const folder = yield* folderOnDisk
            const { url } = yield* fixture(() =>
              `<input id="d" type="file" webkitdirectory><script>
                document.addEventListener('change', event => event.stopImmediatePropagation(), true)
              </script>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url, { waitUntil: "load" })
              const result = yield* page.locator("#d").setInputFiles(FileInput.local(folder)).pipe(Effect.exit)
              const name = path.basename(folder)
              assert.deepStrictEqual(yield* page.evaluateInMainWorld(chosenFiles), [
                [`${name}/a.txt`, 1],
                [`${name}/sub/b.txt`, 2]
              ])
              assert.isTrue(Exit.isSuccess(result), "The input holds its files, but setting them failed")
            }))
          }),
        timeout
      )

      it.effect(
        "sets a folder when a shadow root stops change events during capture",
        () =>
          Effect.gen(function*() {
            if (!(yield* supports("upload.folders"))) return
            const folder = yield* folderOnDisk
            const { url } = yield* fixture(() =>
              `<div id="host"></div><script>
                const root = document.getElementById('host').attachShadow({mode: 'open'});
                root.innerHTML = '<input id="d" type="file" webkitdirectory>';
                root.addEventListener('change', event => {
                  window.changes = (window.changes ?? 0) + 1;
                  event.stopImmediatePropagation();
                }, true);
              </script>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url)
              const result = yield* page.locator("#d").setInputFiles(FileInput.local(folder)).pipe(Effect.exit)
              assert.strictEqual(
                yield* page.evaluateInMainWorld(() =>
                  (document.getElementById("host")!.shadowRoot!.querySelector("#d") as HTMLInputElement).files!.length
                ),
                2
              )
              assert.isTrue(Exit.isSuccess(result), "The shadow input holds its files, but setting them failed")
              // The call returns once the page's own `change` listener has run, though `input` settled the wait
              assert.strictEqual(yield* page.evaluateInMainWorld(() => (window as { changes?: number }).changes), 1)
            }))
          }),
        timeout
      )

      it.effect(
        "stops the press on what document.open put in the target's place before it",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<button id="target" style="position:fixed;left:0;top:0;width:200px;height:100px">old</button>`
            )
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            yield* page.evaluateInMainWorld(() => {
              const state = window as unknown as { overlayEvents: Array<string>; clicks: number }
              state.overlayEvents = []
              state.clicks = 0
              document.getElementById("target")!.addEventListener("mousemove", () => {
                const style = "position:fixed;left:0;top:0;width:200px;height:100px"
                document.open()
                document.write(
                  `<button id="target" style="${style}">new</button><div id="overlay" style="${style}"></div>`
                )
                document.close()
                const overlay = document.getElementById("overlay")!
                for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
                  overlay.addEventListener(type, () => state.overlayEvents.push(type))
                }
                document.getElementById("target")!.addEventListener("click", () => state.clicks++)
                setTimeout(() => overlay.remove(), 500)
              }, { once: true })
            })
            yield* page.locator("#target").click()
            assert.deepStrictEqual(
              yield* page.evaluateInMainWorld(() => {
                const state = window as unknown as { overlayEvents: Array<string>; clicks: number }
                return [state.overlayEvents, state.clicks]
              }),
              [[], 1]
            )
          })),
        timeout
      )

      it.effect(
        "stops the press on another frame that document.open rewrote and moved over the target",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<button id="target" style="position:fixed;left:0;top:0;width:200px;height:100px">target</button>` +
              `<iframe id="other" srcdoc="<p>other</p>" style="position:fixed;left:0;top:200px;width:200px;height:100px;border:0"></iframe>`
            )
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            yield* page.evaluateInMainWorld(() => {
              const state = window as unknown as { frameEvents: Array<string>; clicks: number }
              state.frameEvents = []
              state.clicks = 0
              const target = document.getElementById("target")!
              const frame = document.getElementById("other") as HTMLIFrameElement
              target.addEventListener("click", () => state.clicks++)
              target.addEventListener("mousemove", () => {
                const other = frame.contentDocument!
                other.open()
                other.write(`<div id="cover" style="position:fixed;inset:0">cover</div>`)
                other.close()
                for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
                  other.getElementById("cover")!.addEventListener(type, () => state.frameEvents.push(type))
                }
                frame.style.top = "0px"
                setTimeout(() => frame.style.top = "200px", 500)
              }, { once: true })
            })
            yield* page.locator("#target").click()
            assert.deepStrictEqual(
              yield* page.evaluateInMainWorld(() => {
                const state = window as unknown as { frameEvents: Array<string>; clicks: number }
                return [state.frameEvents, state.clicks]
              }),
              [[], 1]
            )
          })),
        timeout
      )

      it.effect(
        "does not replay a click whose pointerdown rewrites the document",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<button id="target" style="position:fixed;left:0;top:0;width:200px;height:100px">old</button>`
            )
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            yield* page.evaluateInMainWorld(() => {
              const state = window as unknown as { presses: number }
              state.presses = 0
              document.getElementById("target")!.addEventListener("pointerdown", () => {
                state.presses++
                document.open()
                document.write(
                  `<button id="target" style="position:fixed;left:0;top:0;width:200px;height:100px">new</button>`
                )
                document.close()
                document.getElementById("target")!.addEventListener("pointerdown", () => state.presses++)
              })
            })
            yield* page.locator("#target").click()
            assert.strictEqual(
              yield* page.evaluateInMainWorld(() => (window as unknown as { presses: number }).presses),
              1
            )
          })),
        timeout
      )

      it.effect(
        "completes a click whose events the page stops at the window before the guard",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<script>
              window.seen = []
              for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
                window.addEventListener(type, event => {
                  window.seen.push(type)
                  event.stopImmediatePropagation()
                }, true)
              }
              </script><button id="target">target</button>`
            )
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            yield* page.locator("#target").click()
            assert.deepStrictEqual(
              yield* page.evaluateInMainWorld(() => (window as unknown as { seen: Array<string> }).seen),
              ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]
            )
          })),
        timeout
      )

      it.effect(
        "sets a folder after document.open replaces the document",
        () =>
          Effect.gen(function*() {
            if (!(yield* supports("upload.folders"))) return
            const folder = yield* folderOnDisk
            const { url } = yield* fixture(() => `<p>before replacement</p>`)
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url, { waitUntil: "load" })
              yield* page.evaluateInMainWorld(() => {
                document.open()
                document.write("<input id=\"d\" type=\"file\" webkitdirectory>")
                document.close()
              })
              const result = yield* page.locator("#d").setInputFiles(FileInput.local(folder)).pipe(Effect.exit)
              const name = path.basename(folder)
              assert.deepStrictEqual(yield* page.evaluateInMainWorld(chosenFiles), [
                [`${name}/a.txt`, 1],
                [`${name}/sub/b.txt`, 2]
              ])
              assert.isTrue(Exit.isSuccess(result), "The replacement input holds its files, but setting them failed")
            }))
          }),
        timeout
      )

      it.effect(
        "keeps folder waits in one shadow root until each input finishes",
        () =>
          Effect.gen(function*() {
            if (!(yield* supports("upload.folders"))) return
            const folder = yield* folderOnDisk
            const { url } = yield* fixture(() =>
              `<div id="host"></div><script>
                host.attachShadow({mode: 'open'}).innerHTML =
                  '<input id="a" type="file" webkitdirectory><input id="b" type="file" webkitdirectory>';
                window.folderEvents = [];
                for (const type of ['input','change','cancel']) host.shadowRoot.addEventListener(type, event => folderEvents.push([event.type,event.target.id]));
              </script>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url)
              yield* page.locator("#a").setInputFiles(FileInput.local(folder))
              yield* page.locator("#b").setInputFiles(FileInput.local(folder))
              yield* page.evaluateInMainWorld(() => {
                Reflect.set(window, "folderEvents", [])
              })
              // Exercise the production watch with overlapping waits, independently of the locator input permit.
              // Completion still comes from Chromium's native events, not synthetic events or timers.
              yield* page.evaluate((source) => {
                // oxlint-disable-next-line eslint/no-eval -- installs the helper script under test in the page
                globalThis.eval(source)
                const watch = Reflect.get(globalThis, "__striderFolderWatch") as (input: Element) => Promise<void>
                const root = document.getElementById("host")!.shadowRoot!
                const state = { a: 0, b: 0, first: Promise.resolve(), second: Promise.resolve() }
                state.first = Promise.all([
                  watch(root.querySelector("#a")!).then(() => state.a++),
                  watch(root.querySelector("#a")!).then(() => state.a++)
                ]).then(() => {})
                state.second = watch(root.querySelector("#b")!).then(() => {
                  state.b++
                })
                Reflect.set(globalThis, "folderWaitReview", state)
              }, folderWatchScript)
              yield* page.locator("#a").setInputFiles(FileInput.local(folder))
              assert.deepStrictEqual(yield* page.evaluateInMainWorld(() => Reflect.get(window, "folderEvents")), [
                ["input", "a"],
                ["change", "a"]
              ])
              assert.deepStrictEqual(
                yield* page.evaluate(async () => {
                  const state = Reflect.get(globalThis, "folderWaitReview") as {
                    a: number
                    b: number
                    first: Promise<void>
                  }
                  await state.first
                  return [state.a, state.b]
                }),
                [2, 0]
              )
              yield* page.locator("#b").setInputFiles(FileInput.local(folder))
              assert.deepStrictEqual(
                yield* page.evaluate(async () => {
                  const state = Reflect.get(globalThis, "folderWaitReview") as {
                    a: number
                    b: number
                    second: Promise<void>
                  }
                  await state.second
                  return [state.a, state.b]
                }),
                [2, 1]
              )
              assert.deepStrictEqual(yield* page.evaluateInMainWorld(() => Reflect.get(window, "folderEvents")), [
                ["input", "a"],
                ["change", "a"],
                ["input", "b"],
                ["change", "b"]
              ])
            }))
          }),
        timeout
      )

      it.effect(
        "keeps folder waits independent beneath a closed shadow root",
        () =>
          Effect.gen(function*() {
            if (!(yield* supports("upload.folders")) || !(yield* supports("fileChooser"))) return
            const folder = yield* folderOnDisk
            const { url } = yield* fixture(() =>
              `<div id="host"></div><button id="a">A</button><button id="b">B</button>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url, { waitUntil: "load" })
              // The input's own root is open; its closed ancestor hides it from the window's event path.
              yield* page.evaluate((source) => {
                // oxlint-disable-next-line eslint/no-eval -- installs the helper script under test in the page
                globalThis.eval(source)
                const outer = document.getElementById("host")!.attachShadow({ mode: "closed" })
                const host = outer.appendChild(document.createElement("div"))
                const root = host.attachShadow({ mode: "open" })
                root.innerHTML =
                  "<input id=\"first\" type=\"file\" webkitdirectory><input id=\"second\" type=\"file\" webkitdirectory>"
                const a = root.querySelector<HTMLInputElement>("#first")!
                const b = root.querySelector<HTMLInputElement>("#second")!
                document.getElementById("a")!.addEventListener("click", () => a.click())
                document.getElementById("b")!.addEventListener("click", () => b.click())
                const watch = Reflect.get(globalThis, "__striderFolderWatch") as (input: Element) => Promise<void>
                const state = { a: 0, b: 0, first: Promise.resolve(), second: Promise.resolve(), inputs: [a, b] }
                state.first = Promise.all([watch(a).then(() => state.a++), watch(a).then(() => state.a++)]).then(
                  () => {}
                )
                state.second = watch(b).then(() => {
                  state.b++
                })
                Reflect.set(globalThis, "closedFolderWait", state)
              }, folderWatchScript)
              yield* FileChooser.handle(page, FileChooser.choose(FileInput.local(folder)))
              yield* page.locator("#a").click()
              assert.deepStrictEqual(
                yield* page.evaluate(async () => {
                  const state = Reflect.get(globalThis, "closedFolderWait")
                  await state.first
                  return [state.a, state.b, ...state.inputs.map((input: HTMLInputElement) => input.files!.length)]
                }),
                [2, 0, 2, 0]
              )
              yield* page.locator("#b").click()
              assert.deepStrictEqual(
                yield* page.evaluate(async () => {
                  const state = Reflect.get(globalThis, "closedFolderWait")
                  await state.second
                  return [state.a, state.b, ...state.inputs.map((input: HTMLInputElement) => input.files!.length)]
                }),
                [2, 1, 2, 2]
              )
            }))
          }),
        timeout
      )

      it.effect(
        "answers a folder chooser after its files are selected",
        () =>
          Effect.gen(function*() {
            if (!(yield* supports("upload.folders")) || !(yield* supports("fileChooser"))) return
            const folder = yield* folderOnDisk
            const { url } = yield* fixture(() =>
              `<input id="d" type="file" webkitdirectory onchange="out.textContent = this.files.length"><output id="out"></output>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url)
              const handler = yield* FileChooser.handle(page, FileChooser.choose(FileInput.local(folder)))
              yield* page.locator("#d").click()
              yield* page.locator("#out").pipe(Expect.toHaveText("2"))
              assert.strictEqual(yield* handler.handled, 1)
              const name = path.basename(folder)
              assert.deepStrictEqual(yield* page.evaluateInMainWorld(chosenFiles), [
                [`${name}/a.txt`, 1],
                [`${name}/sub/b.txt`, 2]
              ])
            }))
          }),
        timeout
      )

      it.effect(
        "holds every file of a large folder once setting it returns",
        () =>
          Effect.gen(function*() {
            if (!(yield* supports("upload.folders"))) return
            // Chromium lists a folder after it answers the command, so a folder this size is still being listed
            // when the reply comes
            const folder = fs.mkdtempSync(path.join(os.tmpdir(), "strider-folder-"))
            yield* Effect.addFinalizer(() => Effect.sync(() => fs.rmSync(folder, { recursive: true, force: true })))
            for (let i = 0; i < 500; i++) fs.writeFileSync(path.join(folder, `${i}.txt`), "")
            const { url } = yield* fixture(() => `<input id="d" type="file" webkitdirectory>`)
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url)
              yield* page.locator("#d").setInputFiles(FileInput.local(folder))
              assert.strictEqual(
                yield* page.evaluateInMainWorld(() => (document.getElementById("d") as HTMLInputElement).files!.length),
                500
              )
            }))
          }),
        timeout
      )

      it.effect(
        "refuses a folder where the browser can't take one, before the input changes",
        () =>
          Effect.gen(function*() {
            if (yield* supports("upload.folders")) return
            const folder = yield* folderOnDisk
            const { url } = yield* fixture(() => `<input id="d" type="file" webkitdirectory>`)
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url)
              const refused = yield* page.locator("#d").setInputFiles(FileInput.local(folder)).pipe(Effect.flip)
              assert(
                Locator.isLocatorError(refused) && refused.reason._tag === "Unsupported" &&
                  refused.reason.capability === "upload.folders",
                String(refused)
              )
              // Stock WebKit's Automation set a folder as one empty, unnamed file
              assert.deepStrictEqual(yield* page.evaluateInMainWorld(chosenFiles), [])
            }))
          }),
        timeout
      )

      it.effect(
        "refuses a browser-host folder before the input changes",
        () =>
          Effect.gen(function*() {
            if (yield* supports("upload.folders")) return
            const folder = yield* folderOnDisk
            const { url } = yield* fixture(() => `<input id="d" type="file" webkitdirectory>`)
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url)
              const result = yield* page.locator("#d").setInputFiles(FileInput.remote(FilePath.Remote.make(folder)))
                .pipe(Effect.exit)
              if (Exit.isSuccess(result)) {
                return assert.fail(
                  `Folder upload succeeded with ${JSON.stringify(yield* page.evaluateInMainWorld(chosenFiles))}`
                )
              }
              const refused = Option.getOrThrow(Cause.findErrorOption(result.cause))
              assert(
                Locator.isLocatorError(refused) && refused.reason._tag === "Unsupported" &&
                  refused.reason.capability === "upload.folders",
                String(refused)
              )
              // Stock WebKit's Automation set a folder as one empty, unnamed file
              assert.deepStrictEqual(yield* page.evaluateInMainWorld(chosenFiles), [])
            }))
          }),
        timeout
      )

      /** Whether a refusal is `InvalidInput`, or `Unsupported` folders where the backend takes no folder at all. */
      const refusesKind = Effect.fnUntraced(function*(error: unknown, folder: boolean) {
        const reason = Locator.isLocatorError(error) || FileChooser.isFileChooserError(error)
          ? error.reason
          : undefined
        if (folder && !(yield* supports("upload.folders"))) {
          return reason?._tag === "Unsupported" && reason.capability === "upload.folders"
        }
        return reason?._tag === "InvalidInput"
      })

      it.effect(
        "refuses a folder on an input without webkitdirectory, before the input changes",
        () =>
          Effect.gen(function*() {
            const folder = yield* folderOnDisk
            const { url } = yield* fixture(() => `<input id="d" type="file" multiple>`)
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url)
              const result = yield* page.locator("#d").setInputFiles(FileInput.local(folder)).pipe(Effect.exit)
              const chosen = yield* page.evaluateInMainWorld(chosenFiles)
              if (Exit.isSuccess(result)) return assert.fail(`Folder was set with ${JSON.stringify(chosen)}`)
              const refused = Option.getOrThrow(Cause.findErrorOption(result.cause))
              assert(yield* refusesKind(refused, true), String(refused))
              assert.deepStrictEqual(chosen, [])
            }))
          }),
        timeout
      )

      // Path.resolve removes the file/.. segment before native dispatch. A stat of the original spelling
      // fails because the intermediate component is a file.
      const relativeFile = `${path.relative(".", import.meta.filename)}/../${path.basename(import.meta.filename)}`
      // Launched uploads keep an absolute path verbatim rather than resolving it through Path, unlike
      // relative paths (resolved before native dispatch) and attached paths (always resolved through Path).
      const absoluteFile = `${import.meta.filename}/../${path.basename(import.meta.filename)}`

      it.effect(
        "refuses a file on a webkitdirectory input, before the input changes",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() => `<input id="d" type="file" webkitdirectory>`)
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url, { waitUntil: "load" })
              for (const given of [import.meta.filename, relativeFile]) {
                const result = yield* page.locator("#d").setInputFiles(FileInput.local(given)).pipe(
                  Effect.exit
                )
                const chosen = yield* page.evaluateInMainWorld(chosenFiles)
                if (Exit.isSuccess(result)) return assert.fail(`File was set with ${JSON.stringify(chosen)}`)
                const refused = Option.getOrThrow(Cause.findErrorOption(result.cause))
                assert(yield* refusesKind(refused, false), String(refused))
                assert.deepStrictEqual(chosen, [])
              }
              const absoluteResult = yield* page.locator("#d").setInputFiles(FileInput.local(absoluteFile)).pipe(
                Effect.exit
              )
              const chosen = yield* page.evaluateInMainWorld(chosenFiles)
              if (Exit.isSuccess(absoluteResult)) return assert.fail(`File was set with ${JSON.stringify(chosen)}`)
              const refused = Option.getOrThrow(Cause.findErrorOption(absoluteResult.cause))
              assert(
                Locator.isLocatorError(refused) && refused.reason._tag === "FileUnreadable" &&
                  refused.reason.path === absoluteFile,
                String(refused)
              )
              assert.deepStrictEqual(chosen, [])
            }))
          }),
        timeout
      )

      for (
        const [kind, markup] of [
          ["a folder for a chooser without webkitdirectory", `<input id="d" type="file" multiple>`],
          ["a file for a webkitdirectory chooser", `<input id="d" type="file" webkitdirectory>`]
        ] as const
      ) {
        it.effect(
          `fails a chooser's handler given ${kind}, leaving the input unchanged`,
          () =>
            Effect.gen(function*() {
              if (!(yield* supports("fileChooser"))) return
              const folder = yield* folderOnDisk
              const given = markup.includes("webkitdirectory") ? relativeFile : folder
              const { url } = yield* fixture(() => markup)
              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* newPage
                yield* page.goto(url)
                const decided = yield* Deferred.make<
                  Exit.Exit<FileChooser.Decision, Effect.Error<ReturnType<ReturnType<typeof FileChooser.choose>>>>
                >()
                yield* FileChooser.handle(page, (chooser) =>
                  FileChooser.choose(FileInput.local(given))(chooser).pipe(
                    Effect.exit,
                    Effect.tap((exit) => Deferred.succeed(decided, exit)),
                    Effect.flatten
                  ))
                yield* page.locator("#d").click()
                const result = yield* Deferred.await(decided)
                const chosen = yield* page.evaluateInMainWorld(chosenFiles)
                if (Exit.isSuccess(result)) return assert.fail(`The chooser was given ${JSON.stringify(chosen)}`)
                const refused = Option.getOrThrow(Cause.findErrorOption(result.cause))
                assert(yield* refusesKind(refused, given === folder), String(refused))
                assert.deepStrictEqual(chosen, [])
              }))
            }),
          timeout
        )
      }

      for (
        const [selector, checked, trial] of [["#radio", true, false], ["#label", false, false], [
          "#descendant",
          true,
          true
        ], ["#radio", false, true]] as const
      ) {
        it.effect(
          `native radio uncheck ${selector} initially checked ${checked} trial ${trial} delivers no input`,
          () =>
            Effect.gen(function*() {
              const { url } = yield* fixture(() =>
                `<input id="radio" type="radio" ${
                  checked ? "checked" : ""
                }><label id="label" for="radio"><span id="descendant">Choice</span></label><p id="clicks">0</p><script>["pointerdown", "mousedown", "mouseup", "click"].forEach(type => document.addEventListener(type, () => document.getElementById("clicks").textContent = String(Number(document.getElementById("clicks").textContent) + 1)))</script>`
              )
              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* newPage
                yield* page.goto(url, { waitUntil: "load" })
                const result = yield* page.locator(selector).uncheck({ trial }).pipe(Effect.exit)
                assert.strictEqual(yield* page.locator("#radio").isChecked, checked)
                assert.strictEqual(yield* page.locator("#clicks").readText, "0")
                if (checked) {
                  assert.strictEqual(result._tag, "Failure")
                  const error = result._tag === "Failure" ? Cause.findErrorOption(result.cause) : Option.none()
                  assert(
                    Option.isSome(error) && Locator.isLocatorError(error.value) &&
                      error.value.reason._tag === "WrongElement"
                  )
                  if (
                    Option.isSome(error) && Locator.isLocatorError(error.value) &&
                    error.value.reason._tag === "WrongElement"
                  ) {
                    assert.include(error.value.reason.hint, "another radio in the group")
                  }
                } else yield* result
              }))
            }),
          timeout
        )
      }

      for (const selector of ["#descendant"]) {
        it.effect(`native radio uncheck control preserves ${selector}'s own ARIA state`, () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<input id="radio" type="radio" checked><label id="label" for="radio" role="checkbox" aria-checked="false"><span id="descendant" role="checkbox" aria-checked="false">Choice</span></label>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url)
              yield* page.locator(selector).uncheck()
              yield* page.locator(selector).uncheck({ trial: true })
              assert.strictEqual(yield* page.locator(selector).isChecked, false)
              assert.strictEqual(yield* page.locator("#radio").isChecked, true)
            }))
          }), timeout)
      }

      it.effect(
        "native radio uncheck refusal is never reported as unsent after the click",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<input id="box" type="checkbox" checked onclick="this.type = 'radio'; this.checked = true; document.getElementById('clicks').textContent = '1'"><p id="clicks">0</p>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url)
              const result = yield* page.locator("#box").uncheck().pipe(Effect.exit)
              assert.strictEqual(yield* page.locator("#clicks").readText, "1")
              const error = result._tag === "Failure" ? Cause.findErrorOption(result.cause) : Option.none()
              assert(Option.isSome(error) && Locator.isLocatorError(error.value))
              if (Option.isSome(error) && Locator.isLocatorError(error.value)) {
                assert.deepStrictEqual(error.value.diagnostics.dispatch, { _tag: "Acknowledged", result: "ok" })
                assert.strictEqual(error.value.reason._tag, "StateUnchanged")
              }
            }))
          }),
        timeout
      )

      it.effect(
        "native radio uncheck control allows a page-managed ARIA radio to uncheck",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<div id="radio" role="radio" aria-checked="true" onclick="this.setAttribute('aria-checked', 'false'); document.getElementById('clicks').textContent = '1'">Choice</div><p id="clicks">0</p>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url)
              yield* page.locator("#radio").uncheck()
              assert.isFalse(yield* page.locator("#radio").isChecked)
              assert.strictEqual(yield* page.locator("#clicks").readText, "1")
            }))
          }),
        timeout
      )

      it.effect("label descendant geometry requires the parsed fixture", () =>
        Effect.scoped(Effect.gen(function*() {
          const { url, origin } = yield* fixture(() =>
            `<script src="/parser-gate.js"></script><label><input id="box" type="checkbox"><span id="target">Toggle</span></label>`
          )
          const page = yield* newPage
          const requested = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          yield* page.route(`${origin}/parser-gate.js`, () =>
            Effect.gen(function*() {
              yield* Deferred.succeed(requested, undefined)
              yield* Deferred.await(release)
              return yield* Route.fulfill(HttpServerResponse.text("", { contentType: "text/javascript" }))
            }))
          // Hold parsing at a real resource boundary, without a sleep or machine load.
          yield* Effect.gen(function*() {
            const navigation = yield* page.goto(url, { waitUntil: "domContentLoaded" }).pipe(Effect.forkScoped)
            yield* Deferred.await(requested)
            assert.isTrue(yield* page.evaluateInMainWorld(() => document.querySelector("#target") === null))
            yield* Deferred.succeed(release, undefined)
            yield* Fiber.join(navigation)
            const width = yield* page.evaluateInMainWorld(() =>
              document.querySelector("#target")!.getBoundingClientRect().width
            )
            assert.isAbove(width, 0)
            yield* page.locator("#target").check()
            assert.isTrue(yield* page.locator("#box").isChecked)
          }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)))
        })), timeout)

      // checkableForAction selects a target before the action direction is considered. Exercise each targeting rule
      // once, with ordinary labels retaining both associations and directions. Native state retains both
      // directions too; the other kinds sample the same targeting branch with check.
      // Wrapping missing/plain also exercise native label.control: a dangling or empty for attribute overrides a
      // nested checkbox, unlike an ordinary wrapping label with no for attribute.
      // `button` samples tag interactivity, and `video` interactivity an attribute alone gives, which no ARIA role
      // shares; `inert-link` is a link without one. Slot and DOM/composed-boundary rules have their own cases below.
      for (const association of ["explicit", "wrapping"] as const) {
        for (
          const kind of [
            "ordinary",
            "inert-link",
            "prevented",
            "own",
            "own-ancestor",
            "native",
            "nearest",
            "missing",
            "plain",
            "text",
            "button",
            "video",
            "role",
            "editable",
            "editable-false",
            "editable-ancestor",
            "ancestor"
          ] as const
        ) {
          if (association === "wrapping" && !["ordinary", "missing", "plain"].includes(kind)) continue
          const bothDirections = ["ordinary", "native"].includes(kind)
          for (const checked of bothDirections ? [true, false] : [true]) {
            it.effect(
              `label descendant ${association} ${kind} ${checked ? "check" : "uncheck"}`,
              () =>
                Effect.gen(function*() {
                  const ordinary = kind === "ordinary" || kind === "prevented" || kind === "inert-link"
                  const own = kind === "own" || kind === "own-ancestor" || kind === "native"
                  const attrs = kind === "video" ?
                    "controls" :
                    kind === "editable" ?
                    "contenteditable=\"true\"" :
                    kind === "role"
                    ? "role=\"button\""
                    : kind === "editable-false" ?
                    "contenteditable=\"false\""
                    : ""
                  const tag = kind === "button" || kind === "video" ? kind : "span"
                  const targetTag = kind === "inert-link"
                    ? "a"
                    : tag
                  const target = kind === "native" ?
                    `<input id="target" type="checkbox" ${checked ? "" : "checked"}>` :
                    `<${targetTag} id="target" ${attrs} ${
                      (kind === "own" || kind === "own-ancestor")
                        ? `role="checkbox" aria-checked="${!checked}" onclick="event.preventDefault();this.setAttribute('aria-checked', String(this.getAttribute('aria-checked') !== 'true'))"`
                        : ""
                    } style="display:inline-block;position:relative;left:0.4px;top:0.4px;width:100px;height:30px">Toggle</${targetTag}>`
                  const wrapped = kind === "ancestor" || kind === "own-ancestor" ?
                    `<button>${target}</button>` :
                    kind === "editable-ancestor" || kind === "editable-false"
                    ? `<div contenteditable="true">${target}</div>`
                    : target
                  const input = `<input id="box" type="${kind === "text" ? "text" : "checkbox"}" ${
                    checked ? "" : "checked"
                  }>`
                  const { url } = yield* fixture(() =>
                    `${association === "explicit" ? input : ""}<label for="${
                      kind === "missing" ? "absent" : kind === "plain" ? "" : "box"
                    }" ${
                      association === "wrapping" && kind !== "missing" && kind !== "plain" ? "id=\"wrapping\"" : ""
                    } ${kind === "prevented" ? "onclick=\"event.preventDefault()\"" : ""}>${
                      association === "wrapping" ? input : ""
                    }${wrapped}</label>${out}<script>
                  const label = document.querySelector('#wrapping'); if(label) label.removeAttribute('for');
                  ${
                      kind === "nearest"
                        ? "const target = document.querySelector('#target'); const inner = document.createElement('label'); inner.htmlFor = 'absent'; target.before(inner); inner.append(target);"
                        : ""
                    }
                  document.addEventListener('pointerdown', e => { const r=document.querySelector('#target').getBoundingClientRect(); ${
                      say("e.target.id + ':' + (e.clientX-r.left) + ':' + (e.clientY-r.top)")
                    } });
                  </script>`
                  )
                  yield* Effect.scoped(Effect.gen(function*() {
                    const page = yield* newPage
                    yield* page.goto(url, { waitUntil: "domContentLoaded" })
                    const target = page.locator("#target")
                    // CDP accepts fractional viewport input; BiDi and WebKit require integer coordinates.
                    const roundsInput = (yield* Browser.Browser).info.protocol !== "cdp"
                    const expectedPoint = yield* page.evaluateInMainWorld((roundsInput) => {
                      const element = document.querySelector("#target")!
                      const rect = element.getBoundingClientRect()
                      const style = getComputedStyle(element)
                      const viewportX = rect.left + parseFloat(style.borderLeftWidth) + 7
                      const viewportY = rect.top + parseFloat(style.borderTopWidth) + 9
                      const x = (roundsInput ? Math.round(viewportX) : viewportX) - rect.left
                      const y = (roundsInput ? Math.round(viewportY) : viewportY) - rect.top
                      return `target:${x}:${y}`
                    }, roundsInput)
                    const action = () =>
                      checked
                        ? target.check({ position: { x: 7, y: 9 } })
                        : target.uncheck({ position: { x: 7, y: 9 } })
                    if (ordinary || own) {
                      if (kind === "prevented") {
                        const error = yield* action().pipe(Effect.flip)
                        assert(Locator.isLocatorError(error) && error.reason._tag === "StateUnchanged", String(error))
                        assert.strictEqual(yield* page.locator("#box").isChecked, !checked)
                        assert.strictEqual(yield* page.locator("#out").readText, expectedPoint)
                      } else {
                        yield* action()
                        assert.strictEqual(yield* (own ? target : page.locator("#box")).isChecked, checked)
                        assert.strictEqual(yield* page.locator("#out").readText, expectedPoint)
                        yield* page.evaluateInMainWorld(() => {
                          document.querySelector("#out")!.textContent = "reset"
                        })
                        yield* action()
                        assert.strictEqual(yield* page.locator("#out").readText, "reset")
                      }
                      if (!own && kind === "inert-link") {
                        // A link stands for itself in reads, so it has no checked state to read
                        const error = yield* target.isChecked.pipe(Effect.flip)
                        assert(Locator.isLocatorError(error) && error.reason._tag === "WrongElement", String(error))
                      } else if (!own) {
                        // Other descendants stand for the label's control in reads too
                        const state = kind === "prevented" ? !checked : checked
                        assert.strictEqual(yield* target.isChecked, state)
                        yield* target.pipe(Expect.toBeChecked({ checked: state }), Deadline.within("1 second"))
                      } else assert.strictEqual(yield* page.locator("#box").isChecked, !checked)
                    } else {
                      for (const state of [false, true]) {
                        yield* page.evaluateInMainWorld((value: boolean) => {
                          ;(document.querySelector("#box") as HTMLInputElement).checked = value
                        }, state)
                        const error = yield* action().pipe(Effect.flip)
                        assert(Locator.isLocatorError(error) && error.reason._tag === "WrongElement", String(error))
                        assert.strictEqual(yield* page.locator("#out").readText, "nothing yet")
                      }
                    }
                  }))
                }),
              timeout
            )
          }
        }
      }

      it.effect("label descendant refuses ARIA widget ancestors before input", () =>
        Effect.gen(function*() {
          const roles = [
            "button",
            "checkbox",
            "combobox",
            "grid",
            "gridcell",
            "link",
            "listbox",
            "menu",
            "menubar",
            "menuitem",
            "menuitemcheckbox",
            "menuitemradio",
            "option",
            "radio",
            "radiogroup",
            "scrollbar",
            "searchbox",
            "separator",
            "slider",
            "spinbutton",
            "switch",
            "tab",
            "tablist",
            "textbox",
            "tree",
            "treegrid",
            "treeitem"
          ]
          const { url } = yield* fixture(() =>
            `<input id="box" type="checkbox">${
              roles.map((role) =>
                `<label for="box"><span role="${role}"><span id="${role}">Toggle</span></span></label>`
              ).join("")
            }${out}<script>document.addEventListener('pointerdown', () => { ${say("'pointer sent'")} })</script>`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            for (const role of roles) {
              const target = page.locator(`#${role}`)
              for (const action of [target.check(), target.uncheck()]) {
                const error = yield* action.pipe(Effect.flip)
                assert(Locator.isLocatorError(error) && error.reason._tag === "WrongElement", String(error))
              }
            }
            assert.strictEqual(yield* page.locator("#out").readText, "nothing yet")
            assert.strictEqual(yield* page.locator("#box").isChecked, false)
          }))
        }), timeout)

      // A slot places light DOM inside a shadow tree's control, and SVG links may carry only xlink:href; the pointer
      // reaches that control or link, so each is an interactive ancestor the parent chain alone doesn't show.
      const slotted = `<span id="host"><span id="target">Toggle</span></span>`
      const shadowed = (inner: string) =>
        `document.querySelector("#host").attachShadow({mode:"open"}).innerHTML=${JSON.stringify(inner)};`
      for (
        const [kind, content, script] of [
          ["slotted into a shadow button", slotted, shadowed("<button><slot></slot></button>")],
          ["slotted into a shadow link", slotted, shadowed(`<a href="#away"><slot></slot></a>`)],
          [
            "in an SVG xlink:href link with role=group",
            `<svg width="100" height="30" xmlns:xlink="http://www.w3.org/1999/xlink"><a xlink:href="#away" role="group"><rect id="target" width="100" height="30"/></a></svg>`,
            ""
          ]
        ] as const
      ) {
        it.effect(`label descendant refuses before input when ${kind}`, () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<input id="box" type="checkbox"><label for="box">${content}</label>${out}<script>${script}
              document.addEventListener('pointerdown', () => { ${say("'pointer sent'")} }, true)</script>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url, { waitUntil: "load" })
              const target = page.locator("#target")
              for (const state of [false, true]) {
                yield* page.evaluateInMainWorld((value: boolean) => {
                  ;(document.querySelector("#box") as HTMLInputElement).checked = value
                }, state)
                for (const action of [target.check(), target.uncheck()]) {
                  const error = yield* action.pipe(Effect.flip)
                  assert(Locator.isLocatorError(error) && error.reason._tag === "WrongElement", String(error))
                }
                assert.strictEqual(yield* page.locator("#box").isChecked, state)
              }
              assert.strictEqual(yield* page.locator("#out").readText, "nothing yet")
              assert.strictEqual(yield* page.evaluateInMainWorld(() => location.hash), "")
            }))
          }), timeout)
      }

      it.effect(
        "label descendant slotted into an ordinary shadow element follows the label",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<input id="box" type="checkbox"><label for="box">${slotted}</label><script>${
                shadowed("<b><slot></slot></b>")
              }</script>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url, { waitUntil: "load" })
              yield* page.locator("#target").check()
              assert.strictEqual(yield* page.locator("#box").isChecked, true)
            }))
          }),
        timeout
      )

      it.effect(
        "label descendant boundary follows the DOM label control rather than its ARIA state",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<input id="box" type="checkbox"><label for="box" role="checkbox" aria-checked="true"><span id="target">Toggle</span></label><label role="checkbox" aria-checked="true"><span id="orphan">Orphan</span></label>${out}<script>document.addEventListener('pointerdown', e => { ${
                say("'pointer ' + e.target.id")
              } }, true)</script>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url, { waitUntil: "load" })
              const target = page.locator("#target")
              for (const checked of [true, false]) {
                yield* page.evaluateInMainWorld((value: boolean) => {
                  document.querySelector("label[for=\"box\"]")!.setAttribute("aria-checked", String(value))
                  document.querySelector("#out")!.textContent = "reset"
                }, checked)
                yield* checked ? target.check() : target.uncheck()
                assert.strictEqual(yield* page.locator("#box").isChecked, checked)
                assert.strictEqual(yield* page.locator("#out").readText, "pointer target")
                yield* page.evaluateInMainWorld((value: boolean) => {
                  document.querySelector("label[for=\"box\"]")!.setAttribute("aria-checked", String(!value))
                  document.querySelector("#out")!.textContent = "reset"
                }, checked)
                yield* checked ? target.check() : target.uncheck()
                assert.strictEqual(yield* page.locator("#out").readText, "reset")
              }
              const orphan = page.locator("#orphan")
              for (const action of [orphan.check(), orphan.uncheck()]) {
                const error = yield* action.pipe(Effect.flip)
                assert(Locator.isLocatorError(error) && error.reason._tag === "WrongElement", String(error))
              }
              assert.strictEqual(yield* page.locator("#out").readText, "reset")
            }))
          }),
        timeout
      )

      for (const kind of ["shadow target", "DOM widget behind a shadow label"] as const) {
        it.effect(`label descendant boundary refuses ${kind} without input`, () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<input id="box" type="checkbox"><label for="box"><span id="host" ${
                kind === "shadow target" ? "" : "role=\"button\""
              }>${kind === "shadow target" ? "" : "<span id=\"target\">Toggle</span>"}</span></label>${out}<script>${
                shadowed(
                  kind === "shadow target" ? "<span id=\"target\">Toggle</span>" : "<label><slot></slot></label>"
                )
              }document.addEventListener('pointerdown', () => { ${say("'pointer sent'")} }, true)</script>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url, { waitUntil: "load" })
              const target = page.locator("#target")
              for (const state of [false, true]) {
                yield* page.evaluateInMainWorld((value: boolean) => {
                  ;(document.querySelector("#box") as HTMLInputElement).checked = value
                }, state)
                for (const action of [target.check(), target.uncheck()]) {
                  const error = yield* action.pipe(Effect.flip)
                  assert(Locator.isLocatorError(error) && error.reason._tag === "WrongElement", String(error))
                }
              }
              assert.strictEqual(yield* page.locator("#out").readText, "nothing yet")
              assert.strictEqual(yield* page.evaluateInMainWorld(() => location.hash), "")
            }))
          }), timeout)
      }

      for (const kind of ["DOM", "slot"] as const) {
        it.effect(
          `label descendant boundary excludes interactive ancestors above its ${kind} label`,
          () =>
            Effect.gen(function*() {
              const label = "<label for=\"box\"><span id=\"target\">Toggle</span></label>"
              const { url } = yield* fixture(() =>
                `<input id="box" type="checkbox">${
                  kind === "DOM" ? `<a href="#away">${label}</a>` : `<span id="host">${label}</span>`
                }${out}<script>${
                  kind === "slot" ? shadowed("<button><slot></slot></button>") : ""
                }document.addEventListener('pointerdown', e => { ${say("e.target.id")} }, true)</script>`
              )
              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* newPage
                yield* page.goto(url, { waitUntil: "load" })
                const target = page.locator("#target")
                yield* target.check()
                assert.strictEqual(yield* page.locator("#box").isChecked, true)
                yield* target.uncheck()
                assert.strictEqual(yield* page.locator("#box").isChecked, false)
                assert.strictEqual(yield* page.locator("#out").readText, "target")
                assert.strictEqual(yield* page.evaluateInMainWorld(() => location.hash), "")
              }))
            }),
          timeout
        )
      }

      it.effect(
        "label descendant boundary preserves own state when slotted into a button",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<input id="box" type="checkbox" checked><label for="box"><span id="host"><span id="target" role="checkbox" aria-checked="false" onclick="event.preventDefault();this.setAttribute('aria-checked', String(this.getAttribute('aria-checked') !== 'true'))">Toggle</span></span></label>${out}<script>${
                shadowed("<button><slot></slot></button>")
              }document.addEventListener('pointerdown', e => { ${say("e.target.id")} }, true)</script>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url, { waitUntil: "load" })
              const target = page.locator("#target")
              yield* target.check()
              assert.strictEqual(yield* target.isChecked, true)
              assert.strictEqual(yield* page.locator("#box").isChecked, true)
              assert.strictEqual(yield* page.locator("#out").readText, "target")
              yield* page.evaluateInMainWorld(() => {
                ;(document.querySelector("#box") as HTMLInputElement).checked = false
                document.querySelector("#out")!.textContent = "reset"
              })
              yield* target.check()
              assert.strictEqual(yield* page.locator("#out").readText, "reset")
              yield* target.uncheck()
              assert.strictEqual(yield* target.isChecked, false)
              assert.strictEqual(yield* page.locator("#box").isChecked, false)
              assert.strictEqual(yield* page.locator("#out").readText, "target")
            }))
          }),
        timeout
      )

      for (
        const [association, target, checked, mode] of [
          ["explicit", "label", true, "disabled-change"],
          ["wrapping", "span", false, "disabled-change"],
          ["explicit", "span", true, "disabled-correct"],
          ["wrapping", "label", false, "disabled-correct"],
          ["explicit", "span", false, "enabled-change"],
          ["wrapping", "label", true, "enabled-change"]
        ] as const
      ) {
        it.effect(
          `associated control enabled check ${association} ${target} ${checked ? "check" : "uncheck"} ${mode}`,
          () =>
            Effect.gen(function*() {
              const initial = mode === "disabled-correct" ? checked : !checked
              const input = `<input id="box" type="checkbox" ${initial ? "checked" : ""} ${
                mode === "enabled-change" ? "" : "disabled"
              }>`
              const { url } = yield* fixture(() =>
                `${
                  association === "explicit" ? input : ""
                }<label id="label" style="display:inline-block;padding:12px" ${
                  association === "explicit" ? "for=\"box\"" : ""
                }>${
                  association === "wrapping" ? input : ""
                }<span id="span">Toggle</span></label><p id="events"></p><script>
                      const events = [];
                      for (const type of ["pointerdown", "pointerup", "click"]) document.addEventListener(type, e => {
                        events.push({ type, target: e.target.id, trusted: e.isTrusted });
                        document.getElementById("events").textContent = JSON.stringify(events);
                      }, true);
                      </script>`
              )
              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* SharedContext.newPage
                yield* page.goto(url, { waitUntil: "load" })
                const selected = page.locator(`#${target}`)
                // An explicit label point keeps its nested span from becoming the hit target.
                const options = target === "label" ? { position: { x: 2, y: 2 } } : {}
                // Prepare the utility world and pointer geometry before observing disabled readiness.
                // Trial click deliberately ignores Enabled here and never sends input.
                yield* selected.click({ ...options, trial: true, checks: { enabled: false } })
                assert.strictEqual(yield* page.locator("#box").isChecked, initial)
                assert.strictEqual(yield* page.locator("#events").readText, "")
                const action = checked ? selected.check(options) : selected.uncheck(options)
                const error = mode === "disabled-change"
                  ? yield* observesDisabled(selected, action).pipe(Effect.as(undefined))
                  : yield* action.pipe(Effect.match({ onFailure: (error) => error, onSuccess: () => undefined }))
                const events = yield* page.locator("#events").readText
                const actual = yield* page.locator("#box").isChecked
                console.log(
                  "associated-control-evidence",
                  JSON.stringify({
                    association,
                    target,
                    checked,
                    mode,
                    actual,
                    events,
                    error: error === undefined ? null : {
                      tag: error._tag,
                      reason: "reason" in error ? error.reason : undefined,
                      diagnostics: error.diagnostics
                    }
                  })
                )
                if (mode === "disabled-change") {
                  assert.strictEqual(actual, initial)
                  // A disabled state source must block the checked gesture before page handlers see it.
                  assert.strictEqual(events, "")
                  assert.isUndefined(error)
                } else {
                  assert.isUndefined(error)
                  assert.strictEqual(actual, checked)
                  if (mode === "disabled-correct") assert.strictEqual(events, "")
                  else assert.include(events, "\"type\":\"pointerdown\"")
                }
              }))
            }),
          timeout
        )
      }

      for (const mode of ["fieldset", "legend", "aria", "target", "own", "override", "trial", "click"] as const) {
        it.effect(`associated control enabled semantics ${mode}`, () =>
          Effect.gen(function*() {
            const control = `<input id="box" type="checkbox" ${mode === "aria" ? "aria-disabled=\"true\"" : ""} ${
              ["own", "override", "trial", "click"].includes(mode) ? "disabled" : ""
            }>`
            const { url } = yield* fixture(() =>
              `${
                mode === "fieldset" || mode === "legend"
                  ? `<fieldset disabled>${mode === "legend" ? "<legend>" : ""}${control}${
                    mode === "legend" ? "</legend>" : ""
                  }</fieldset>`
                  : control
              }
              <label for="box"><span id="go" ${mode === "target" ? "role=\"group\" aria-disabled=\"true\"" : ""} ${
                mode === "own"
                  ? `role="checkbox" aria-checked="false" onclick="this.setAttribute('aria-checked', 'true')"`
                  : ""
              }>Toggle</span></label>
              <output id="out"></output><script>document.addEventListener("pointerdown", () => out.textContent = "sent", true)</script>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(url, { waitUntil: "load" })
              const go = page.locator("#go")
              // A completed trial establishes the engine and selected target's pointer readiness.
              yield* go.click({ trial: true, checks: { enabled: false } })
              assert.strictEqual(yield* page.locator("#box").isChecked, false)
              assert.strictEqual(yield* page.locator("#out").readText, "")
              // A click on a label waits for the control it stands for to be enabled, as check does
              const blocked = ["fieldset", "aria", "target", "trial", "click"].includes(mode)
              const action = mode === "click" ? go.click() : go.check({
                checks: mode === "override" ? { enabled: false } : {},
                trial: mode === "trial"
              })
              const error = blocked
                ? yield* observesDisabled(go, action).pipe(Effect.as(undefined))
                : yield* action.pipe(Effect.match({ onFailure: (error) => error, onSuccess: () => undefined }))
              if (blocked) {
                assert.isUndefined(error)
                assert.strictEqual(yield* page.locator("#out").readText, "")
              } else {
                assert.strictEqual(yield* page.locator("#out").readText, "sent")
                if (mode === "override") {
                  assert(error !== undefined && "reason" in error && error.reason._tag === "StateUnchanged")
                } else assert.isUndefined(error)
              }
            }))
          }), timeout)
      }

      for (const change of ["disabled", "association", "enabled"] as const) {
        it.effect(`associated control enabled dynamic ${change}`, () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<input id="box" type="checkbox" ${
                change === "enabled" ? "disabled" : ""
              }><input id="other" type="checkbox" disabled>
              <label id="label" for="box"><span id="go">Toggle</span></label>
              <output id="out"></output><script>document.addEventListener("pointerdown", () => out.textContent = "sent", true)</script>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(url, { waitUntil: "load" })
              const go = page.locator("#go")
              yield* go.click({ trial: true, checks: { enabled: false } })
              assert.strictEqual(yield* page.locator("#box").isChecked, false)
              assert.strictEqual(yield* page.locator("#out").readText, "")
              assert(go instanceof LocatorImpl)
              const input = go.owner.page.input
              const original = input.withPermit
              const waiting = yield* Deferred.make<void>()
              const observation = yield* checkedReadiness(go, change !== "enabled")
              yield* Effect.acquireRelease(
                Effect.sync(() => {
                  input.withPermit = (effect) => Effect.andThen(Deferred.succeed(waiting, undefined), original(effect))
                }),
                () =>
                  Effect.sync(() => {
                    input.withPermit = original
                  })
              )
              const running = yield* original(Effect.gen(function*() {
                const fiber = yield* go.check().pipe(Effect.forkScoped)
                if (change === "enabled") yield* awaitDisabled(fiber, observation)
                else yield* Deferred.await(waiting)
                assert.strictEqual(yield* page.locator("#out").readText, "")
                assert.strictEqual(yield* page.locator("#box").isChecked, false)
                yield* page.evaluateInMainWorld((change: string) => {
                  if (change === "association") (document.getElementById("label") as HTMLLabelElement).htmlFor = "other"
                  else (document.getElementById("box") as HTMLInputElement).disabled = change === "disabled"
                }, change)
                return fiber
              }))
              if (change === "enabled") {
                yield* Fiber.join(running)
                assert.strictEqual(yield* page.locator("#box").isChecked, true)
                assert.strictEqual(yield* page.locator("#out").readText, "sent")
              } else {
                const record = yield* awaitDisabled(running, observation)
                yield* Fiber.interrupt(running)
                assert.strictEqual(record.diagnostics().dispatch._tag, "NotSent")
                assert.strictEqual(yield* page.locator("#out").readText, "")
                assert.strictEqual(yield* page.locator("#box").isChecked, false)
                assert.strictEqual(yield* page.locator("#other").isChecked, false)
              }
            }))
          }), timeout)
      }

      // A button's disabled state covers what it contains, as the browser's delivery does.
      it.effect("reads a span inside a disabled button as disabled", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() =>
            `<button disabled><span id="own">Own</span></button><fieldset disabled><button><span id="fieldset">Fieldset</span></button></fieldset><button><span id="enabled">Enabled</span></button>`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            assert.isTrue(yield* page.locator("#enabled").isEnabled)
            yield* page.locator("#enabled").pipe(Expect.toBeEnabled)
            assert.isFalse(yield* page.locator("#own").isEnabled)
            yield* page.locator("#own").pipe(Expect.toBeDisabled, Deadline.within("2 seconds"))
            assert.isFalse(yield* page.locator("#fieldset").isEnabled)
            const error = yield* page.locator("#fieldset").pipe(
              Expect.toBeEnabled,
              Deadline.within("200 millis"),
              Effect.flip
            )
            assert(Deadline.isTimeout(error) || Expect.isExpectationFailed(error), String(error))
          }))
        }), timeout)

      it.effect(
        "click on a span inside a disabled button waits for Disabled, then lands",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<button id="b" disabled onclick="${say("'clicked'")}"><span id="go">Go</span></button>${out}`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url)
              const go = page.locator("#go")
              // A trial that skips Enabled prepares the engine and geometry without sending input.
              yield* go.click({ trial: true, checks: { enabled: false } })
              const observation = yield* checkedReadiness(go)
              const running = yield* go.click().pipe(Effect.forkScoped)
              yield* awaitDisabled(running, observation)
              assert.strictEqual(yield* page.locator("#out").readText, "nothing yet")
              yield* page.evaluateInMainWorld(() => {
                ;(document.getElementById("b") as HTMLButtonElement).disabled = false
              })
              yield* Fiber.join(running)
              assert.strictEqual(yield* page.locator("#out").readText, "clicked")
            }))
          }),
        timeout
      )

      it.effect(
        "reads a disabled option without borrowing an enclosing button's enabled state",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<div role="button" id="outer"><select><option id="go" disabled>Unavailable</option></select></div>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url, { waitUntil: "load" })
              assert.isTrue(yield* page.locator("#outer").isEnabled)
              assert.isFalse(yield* page.locator("#go").isEnabled)
              yield* page.locator("#go").pipe(Expect.toBeDisabled, Deadline.within("2 seconds"))
            }))
          }),
        timeout
      )

      for (const boundary of ["shadow root", "assigned slot"] as const) {
        it.effect(`reads the disabled enclosing button through ${boundary}`, () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              boundary === "shadow root"
                ? `<button id="b" disabled><span id="host"></span></button><script>
                    document.getElementById("host").attachShadow({mode: "open"}).innerHTML = '<span id="go">Go</span>'
                  </script>`
                : `<div id="host"><span id="go">Go</span></div><script>
                    document.getElementById("host").attachShadow({mode: "open"}).innerHTML = '<button id="b" disabled><slot></slot></button>'
                  </script>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url, { waitUntil: "load" })
              assert.isFalse(yield* page.locator("#b").isEnabled)
              assert.isFalse(yield* page.locator("#go").isEnabled)
              yield* page.locator("#go").pipe(Expect.toBeDisabled, Deadline.within("2 seconds"))
            }))
          }), timeout)
      }

      // State belongs to the control; pointer input still belongs to the label.
      for (const association of ["explicit", "wrapping"] as const) {
        for (const checked of [true, false]) {
          it.effect(
            `${checked ? "checks" : "unchecks"} a ${association} label beside its link`,
            () =>
              Effect.gen(function*() {
                const input = `<input id="box" type="checkbox" ${
                  checked ? "" : "checked"
                } style="position:absolute;left:10px;top:10px">`
                const { url } = yield* fixture(() =>
                  `${association === "explicit" ? input : ""}<label id="label" ${
                    association === "explicit" ? "for=\"box\"" : ""
                  } style="position:absolute;left:200px;top:100px;width:300px;height:40px" onpointerdown="${
                    say(
                      "event.target.id + ':' + (event.clientX - 200) + ':' + (event.clientY - 100) + ':' + event.isTrusted"
                    )
                  }">${
                    association === "wrapping" ? input : ""
                  }<a href="#wrong" style="display:inline-block;width:240px">A long link</a> Toggle</label>${out}`
                )
                yield* Effect.scoped(Effect.gen(function*() {
                  const page = yield* newPage
                  yield* page.goto(url)
                  const initialUrl = yield* page.url
                  const label = page.locator("#label")
                  const options = { position: { x: 280, y: 20 } }
                  yield* checked ? label.check(options) : label.uncheck(options)
                  assert.strictEqual(yield* page.locator("#box").isChecked, checked)
                  assert.strictEqual(yield* page.locator("#out").readText, "label:280:20:true")
                  // An already-correct state sends no pointer input, even over the embedded link.
                  yield* checked
                    ? label.check({ position: { x: 20, y: 20 } })
                    : label.uncheck({ position: { x: 20, y: 20 } })
                  assert.strictEqual(yield* page.locator("#box").isChecked, checked)
                  assert.strictEqual(yield* page.locator("#out").readText, "label:280:20:true")
                  yield* page.pipe(Expect.toHaveURL(initialUrl))
                }))
              }),
            timeout
          )
        }
      }

      for (const checked of [true, false]) {
        it.effect(
          `reports StateUnchanged when a label activation is prevented while ${checked ? "checking" : "unchecking"}`,
          () =>
            Effect.gen(function*() {
              const { url } = yield* fixture(() =>
                `<input id="box" type="checkbox" ${
                  checked ? "" : "checked"
                }><label id="label" for="box" onclick="event.preventDefault(); ${
                  say("'prevented ' + event.isTrusted")
                }">Toggle</label>${out}`
              )
              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* newPage
                yield* page.goto(url)
                const label = page.locator("#label")
                const error = yield* (checked ? label.check() : label.uncheck()).pipe(Effect.flip)
                assert(Locator.isLocatorError(error) && error.reason._tag === "StateUnchanged", String(error))
                if (Locator.isLocatorError(error) && error.reason._tag === "StateUnchanged") {
                  assert.strictEqual(error.reason.expected, checked ? "checked" : "unchecked")
                }
                assert.strictEqual(yield* page.locator("#box").isChecked, !checked)
                assert.strictEqual(yield* page.locator("#out").readText, "prevented true")
                assert.strictEqual(yield* label.isChecked, !checked)
              }))
            }),
          timeout
        )
      }

      it.effect("reads the state of the control a label stands for", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() =>
            `<label id="agree">Agree <input type="checkbox" checked></label><label id="name">Name <input value="Ada"></label>`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            assert.isTrue(yield* page.locator("#agree").isChecked)
            yield* page.locator("#name").pipe(Expect.toHaveValue("Ada"), Deadline.within("1 second"))
          }))
        }), timeout)

      it.effect("sets the files of the input a label stands for", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() =>
            `<label id="upload">Upload <input type="file" onchange="${say("this.files[0].name")}"></label>${out}`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url)
            yield* page.locator("#upload").setInputFiles(FileInput.local(import.meta.filename))
            yield* page.getByText(path.basename(import.meta.filename)).pipe(Expect.toBeVisible)
          }))
        }), timeout)

      it.effect("rejects labels without an associated checkable control", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() =>
            `<label id="missing" for="absent">Missing</label><label id="text" for="field">Text</label><input id="field"><label id="plain">Plain</label>${out}<script>document.addEventListener('pointerdown', () => { ${
              say("'pointer sent'")
            } })</script>`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            for (const id of ["missing", "text", "plain"]) {
              const label = page.locator(`#${id}`)
              for (const action of [label.check(), label.uncheck()]) {
                const error = yield* action.pipe(Effect.flip)
                assert(Locator.isLocatorError(error) && error.reason._tag === "WrongElement", String(error))
              }
            }
            assert.strictEqual(yield* page.locator("#out").readText, "nothing yet")
          }))
        }), timeout)

      // A label that is itself an ARIA checkable keeps its own state, as it did before labels were followed.
      it.effect("checks and unchecks a label that is itself an ARIA checkbox", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() =>
            `<label id="switch" role="checkbox" aria-checked="false" onclick="this.setAttribute('aria-checked', String(this.getAttribute('aria-checked') !== 'true'))">Toggle</label>`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url)
            const label = page.locator("#switch")
            yield* label.check()
            assert.strictEqual(yield* label.isChecked, true)
            yield* label.uncheck()
            assert.strictEqual(yield* label.isChecked, false)
          }))
        }), timeout)

      for (const checked of [true, false]) {
        it.effect(
          `prefers a label's own state over its conflicting control while ${checked ? "checking" : "unchecking"}`,
          () =>
            Effect.gen(function*() {
              const { url } = yield* fixture(() =>
                `<input id="box" type="checkbox" ${
                  checked ? "checked" : ""
                }><label id="label" for="box" role="checkbox" aria-checked="${!checked}" onclick="event.preventDefault(); const next = this.getAttribute('aria-checked') !== 'true'; this.setAttribute('aria-checked', String(next)); document.getElementById('box').checked = !next; ${
                  say("'clicked ' + event.isTrusted")
                }">Toggle</label>${out}`
              )
              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* newPage
                yield* page.goto(url)
                const label = page.locator("#label")
                // The associated control disagrees even when the requested state already holds.
                yield* checked ? label.uncheck() : label.check()
                assert.strictEqual(yield* page.locator("#out").readText, "nothing yet")
                yield* checked ? label.check() : label.uncheck()
                assert.strictEqual(yield* label.isChecked, checked)
                assert.strictEqual(yield* page.locator("#box").isChecked, !checked)
                assert.strictEqual(yield* page.locator("#out").readText, "clicked true")
                yield* checked ? label.check() : label.uncheck()
                assert.strictEqual(yield* label.isChecked, checked)
                assert.strictEqual(yield* page.locator("#box").isChecked, !checked)
                assert.strictEqual(yield* page.locator("#out").readText, "clicked true")
              }))
            }),
          timeout
        )
      }

      for (const action of ["check", "uncheck"] as const) {
        it.effect(
          `trial ${action} succeeds without changing checked state or dispatching a click`,
          () =>
            Effect.gen(function*() {
              const checked = action === "uncheck"
              const { url } = yield* fixture(() =>
                `<input id="c" type="checkbox" ${checked ? "checked" : ""} onclick="${say("'clicked'")}">${out}`
              )
              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* newPage
                yield* page.goto(url, { waitUntil: "load" })
                const box = page.locator("#c")
                assert.strictEqual(yield* box.isChecked, checked)
                const result = yield* box[action]({ trial: true }).pipe(Effect.exit)
                assert.strictEqual(yield* box.isChecked, checked)
                assert.strictEqual(yield* page.locator("#out").readText, "nothing yet")
                yield* result
              }))
            }),
          timeout
        )
      }

      for (const action of ["check", "uncheck"] as const) {
        it.effect(`trial ${action} rejects a disabled checkbox`, () =>
          Effect.gen(function*() {
            const checked = action === "uncheck"
            const { url } = yield* fixture(() =>
              `<input id="c" type="checkbox" disabled ${checked ? "checked" : ""} onclick="${say("'clicked'")}">${out}`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url)
              const box = page.locator("#c")
              const failure = yield* box[action]({ trial: true }).pipe(
                Deadline.within("300 millis"),
                Effect.flip
              )
              assert(Deadline.isTimeout(failure), String(failure))
              assert.strictEqual(yield* box.isChecked, checked)
              assert.strictEqual(yield* page.locator("#out").readText, "nothing yet")
            }))
          }), timeout)
      }

      it.effect("double-clicks, hovers, taps, and holds modifiers where the backend can", () =>
        Effect.gen(function*() {
          // The hover writes apart from the rest: a tap leaves the mouse on #h, and Chromium hovers it again a frame
          // later, which would overwrite the tap's text
          const { url } = yield* fixture(() =>
            `<button id="d" ondblclick="${
              say("'double'")
            }">Twice</button><div id="h" style="width:100px;height:40px" onmouseover="document.getElementById('over').textContent = 'hovered'">Hover</div><button id="t">Touch</button><script>document.getElementById('t').addEventListener('touchstart', (event) => { ${
              say("'touched'")
            } })</script><button id="m" onclick="${
              say("'shift ' + event.shiftKey")
            }">Modified</button>${out}<p id="over"></p>`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            yield* page.locator("#d").dblclick()
            yield* page.getByText("double").pipe(Expect.toBeVisible)
            yield* page.locator("#h").hover()
            yield* page.getByText("hovered").pipe(Expect.toBeVisible)
            const tapped = page.locator("#t").tap()
            if (yield* supports("input.touch")) {
              yield* tapped
              yield* page.getByText("touched").pipe(Expect.toBeVisible)
            } else {
              const error = yield* Effect.flip(tapped)
              assert(Locator.isLocatorError(error) && error.reason._tag === "Unsupported", String(error))
              assert.strictEqual(error.reason.capability, "input.touch")
            }
            const modified = page.locator("#m").click({ modifiers: ["Shift"] })
            if (!(yield* supports("input.pointerModifiers"))) {
              const error = yield* Effect.flip(modified)
              assert(Locator.isLocatorError(error) && error.reason._tag === "Unsupported", String(error))
              assert.strictEqual(error.reason.capability, "input.pointerModifiers")
            } else {
              yield* modified
              yield* page.getByText("shift true").pipe(Expect.toBeVisible)
            }
          }))
        }), timeout)

      it.effect(
        "taps a link whose navigation stays pending, sending its request and returning",
        () =>
          Effect.gen(function*() {
            if (!(yield* supports("input.touch"))) return
            const served = yield* site
            // The server doesn't answer the link until the case ends, so the navigation the tap starts stays pending
            const release = yield* served.hold("/never-answers")
            const page = yield* newPage
            if (yield* supports("emulation.touch")) yield* page.emulate({ touch: true })
            yield* page.goto(fixtureUrl(served.origin, `<a id="a" href="/never-answers">link</a>`), {
              waitUntil: "load"
            })
            const tapped = yield* Effect.forkChild(Effect.exit(page.locator("#a").tap()))
            const sent = yield* served.requested("/never-answers").pipe(Effect.timeoutOption("5 seconds"))
            const returned = yield* Fiber.join(tapped).pipe(Effect.timeoutOption("5 seconds"))
            assert(Option.isSome(sent), "the server never saw the link's request")
            assert(Option.isSome(returned), "the tap didn't return")
            yield* returned.value
            // Chromium answers nothing sent to the page until the navigation has its response, the shared context's
            // check of the page's storage among them
            yield* release
          }).pipe(Effect.scoped),
        timeout
      )

      it.effect("clicks again once a navigation a click started is cancelled", () =>
        Effect.gen(function*() {
          const served = yield* site
          const release = yield* served.hold("/204")
          const page = yield* newPage
          yield* page.goto(
            fixtureUrl(
              served.origin,
              `<a id="a" href="/204">link</a><button id="b" onclick="this.textContent = 'clicked'">button</button>`
            ),
            { waitUntil: "load" }
          )
          // The click returns while the navigation waits for its response; its guard's removal may still be on its way
          yield* page.locator("#a").click().pipe(
            Effect.timeoutOption("5 seconds"),
            Effect.flatMap((returned) => Effect.sync(() => assert(Option.isSome(returned), "the click didn't return")))
          )
          yield* served.requested("/204")
          // A 204 cancels the navigation: the page stays, and the removal arrives before the next click's guard
          yield* release
          yield* page.locator("#b").click()
          yield* page.locator("#b").pipe(Expect.toHaveText("clicked"))
        }).pipe(Effect.scoped), timeout)

      it.effect(
        "clicks with exactly the modifiers given while a modifier is held, then carries it again",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<button id="m" onclick="${say("'shift ' + event.shiftKey")}">Modified</button>${out}`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url, { waitUntil: "load" })
              yield* page.keyboard.hold("Shift")
              // An empty list lifts the held Shift for the click, on every backend
              yield* page.locator("#m").click({ modifiers: [] })
              yield* page.getByText("shift false").pipe(Expect.toBeVisible)
              const plain = page.locator("#m").click()
              if (!(yield* supports("input.pointerModifiers"))) {
                const error = yield* Effect.flip(plain)
                assert(Locator.isLocatorError(error) && error.reason._tag === "Unsupported", String(error))
                assert.strictEqual(error.reason.capability, "input.pointerModifiers")
              } else {
                yield* plain
                yield* page.getByText("shift true").pipe(Expect.toBeVisible)
              }
            }))
          }),
        timeout
      )

      it.effect(
        "delivers the next tap after interrupting a tap during touchstart",
        () =>
          Effect.scoped(Effect.gen(function*() {
            if (!(yield* supports("input.touch"))) return
            const { url } = yield* fixture(() =>
              `<button id="go">Go</button>${out}<script>
              let starts = 0
              addEventListener("touchstart", () => {
                starts++
                ${say("String(starts)")}
                if (starts === 1) alert("Wait")
              })
            </script>`
            )
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            const shown = yield* Deferred.make<void>()
            const decide = yield* Deferred.make<void>()
            yield* Dialog.handle(page, (dialog) =>
              Deferred.succeed(shown, undefined).pipe(
                Effect.andThen(Deferred.await(decide)),
                Effect.andThen(Dialog.dismissAll(dialog))
              ))
            const target = page.locator("#go")
            const first = yield* target.tap().pipe(Effect.forkScoped)
            yield* Deferred.await(shown).pipe(Effect.timeout("3 seconds"))
            yield* Fiber.interrupt(first).pipe(Effect.ensuring(Deferred.succeed(decide, undefined)))
            yield* page.status.waitFor((status) => status._tag === "Open" && Option.isNone(status.prompt))
              .pipe(Deadline.within("2 seconds"))
            yield* target.tap().pipe(Deadline.within("2 seconds"))
            assert.strictEqual(yield* page.locator("#out").readText, "2")
          })),
        timeout
      )

      it.effect(
        "taps with one identifier for a first touch, 0 where the backend names it",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<button id="t">Touch</button>${out}<script>const seen = []; const record = (event) => { const touch = event.type === 'touchstart' ? event.touches[0] : event.changedTouches[0]; seen.push({ type: event.type, identifier: touch.identifier }); ${
                say("JSON.stringify(seen)")
              } }; document.getElementById('t').addEventListener('touchstart', record); document.getElementById('t').addEventListener('touchend', record)</script>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url, { waitUntil: "load" })
              const tapped = page.locator("#t").tap()
              if (!(yield* supports("input.touch"))) {
                const error = yield* Effect.flip(tapped)
                assert(Locator.isLocatorError(error) && error.reason._tag === "Unsupported", String(error))
                assert.strictEqual(error.reason.capability, "input.touch")
                return
              }
              yield* tapped
              yield* page.locator("#out").pipe(Expect.toContainText("touchend"))
              const seen: ReadonlyArray<{ type: string; identifier: number }> = JSON
                .parse(yield* page.locator("#out").readText)
              // Over CDP the tap names its point's id, which Chromium reports as the identifier, so it names 0, as a
              // first touch is numbered; WebDriver BiDi's pointer actions name no id, so Firefox numbers the touch itself
              // and only the start and end agreeing is Strider's to keep.
              const identifier = name === "Chromium" ? 0 : seen[0]?.identifier
              assert.deepStrictEqual(seen.map(({ identifier, type }) => ({ type, identifier })), [
                { type: "touchstart", identifier },
                { type: "touchend", identifier }
              ])
            }))
          }),
        timeout
      )

      it.effect("selects a paragraph with a triple click", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() =>
            `<p id="p">First sentence here. Second sentence there.</p><p>Another paragraph.</p>`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url)
            yield* page.locator("#p").click({ clickCount: 3 })
            const selected = yield* page.evaluateInMainWorld(() => String(getSelection()).trim())
            assert.strictEqual(selected, "First sentence here. Second sentence there.")
          }))
        }), timeout)

      it.effect("clicks with the back and forward buttons where the backend can", () =>
        Effect.gen(function*() {
          // The page cancels mouseup, which keeps Chromium from going back or forward in its history
          const { url } = yield* fixture(() =>
            `<button id="b" style="width:100px;height:40px">Buttons</button><script>window.events = [];for (const type of ['mousedown', 'mouseup']) document.getElementById('b').addEventListener(type, (event) => { events.push(type + ' ' + event.button + ' ' + event.buttons); event.preventDefault() })</script>`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            const back = page.locator("#b").click({ button: "back" })
            if (!(yield* supports("input.sideButtons"))) {
              const error = yield* Effect.flip(back)
              assert(Locator.isLocatorError(error) && error.reason._tag === "Unsupported", String(error))
              assert.strictEqual(error.reason.capability, "input.sideButtons")
              const held = yield* Effect.flip(Effect.scoped(page.mouse.hold("forward")))
              assert(Mouse.isMouseError(held) && held.reason._tag === "Unsupported", String(held))
              return
            }
            yield* back
            yield* page.mouse.click({ x: 50, y: 20 }, { button: "forward" })
            const events = yield* page.evaluateInMainWorld(() =>
              (globalThis as unknown as { events: Array<string> }).events
            )
            assert.deepStrictEqual(events, ["mousedown 3 8", "mouseup 3 0", "mousedown 4 16", "mouseup 4 0"])
          }))
        }), timeout)

      it.effect("moves in steps before a click's press", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() =>
            `<div id="b" style="position:absolute;left:100px;top:100px;width:40px;height:40px">Steps</div><script>window.events = [];addEventListener('mousemove', (event) => events.push('move ' + event.clientX + ' ' + event.clientY));addEventListener('mousedown', (event) => events.push('down ' + event.clientX + ' ' + event.clientY))</script>`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            yield* page.mouse.move({ x: 0, y: 0 })
            yield* page.locator("#b").click({ position: { x: 20, y: 20 }, steps: 4 })
            const events = yield* page.evaluateInMainWorld(() =>
              (globalThis as unknown as { events: Array<string> }).events
            )
            assert.deepStrictEqual(events.slice(-5), [
              "move 30 30",
              "move 60 60",
              "move 90 90",
              "move 120 120",
              "down 120 120"
            ])
          }))
        }), timeout)

      // A mouse has no pressure sensor, so its pointer events report 0.5 while a button is held and 0 otherwise
      it.effect(
        "reports a mouse's pointer pressure: 0.5 while a button is held, 0 otherwise",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<script>window.events = [];for (const type of ['pointerdown', 'pointermove', 'pointerup']) addEventListener(type, (event) => events.push(type + ' ' + event.buttons + ' ' + event.pressure))</script>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url, { waitUntil: "load" })
              yield* page.mouse.move({ x: 10, y: 10 })
              yield* Effect.scoped(Effect.gen(function*() {
                yield* page.mouse.hold("left")
                yield* page.mouse.move({ x: 20, y: 20 })
              }))
              const events = yield* page.evaluateInMainWorld(() =>
                (globalThis as unknown as { events: Array<string> }).events
              )
              assert.deepStrictEqual(events, [
                "pointermove 0 0",
                "pointerdown 1 0.5",
                "pointermove 1 0.5",
                "pointerup 0 0"
              ])
            }))
          }),
        timeout
      )

      it.effect("drags with pointer events, and with HTML drag where the backend can", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() =>
            `<div id="knob" style="position:absolute;left:0;top:100px;width:40px;height:40px;background:red" onpointerdown="window.dragging = true" onpointerup="if (window.dragging) ${
              say("'dropped at ' + Math.round(event.clientX)")
            }">K</div><div id="end" style="position:absolute;left:300px;top:100px;width:40px;height:40px;background:blue">E</div><div id="card" draggable="true" style="position:absolute;left:0;top:200px;width:40px;height:40px;background:green">C</div><div id="bin" style="position:absolute;left:300px;top:200px;width:40px;height:40px;background:gray" ondragover="event.preventDefault()" ondrop="event.preventDefault(); ${
              say("'binned'")
            }">B</div>${out}`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url)
            // The knob's pointerup lands on the end box, which doesn't stop it: pointer events go where the pointer is
            yield* page.locator("#knob").dragTo(page.locator("#end"), { steps: 5, checks: { receivesPointer: false } })
            const html = page.locator("#card").dragTo(page.locator("#bin"), { steps: 5 })
            if (name === "Chromium") {
              yield* html
              yield* page.getByText("binned").pipe(Expect.toBeVisible)
            } else {
              const error = yield* Effect.flip(html)
              assert(Locator.isLocatorError(error) && error.reason._tag === "Unsupported", String(error))
              assert.strictEqual(error.reason.capability, "input.dragAndDrop")
              assert.include(error.reason.hint, `html: "synthetic"`)
            }
          }))
        }), timeout)

      it.effect(
        "types on its context's keyboard layout: the layout's keys, Shift, AltGr and dead keys",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<input id="field"><p id="log"></p><script>
              const log = []
              document.getElementById("field").addEventListener("keydown", (event) => {
                log.push(event.key + ":" + event.code + (event.shiftKey ? "+S" : ""))
                document.getElementById("log").textContent = log.join(" ")
              })
            </script>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const context = yield* Browser.newContext({ keyboardLayout: "de" })
              const page = yield* context.newPage
              yield* page.goto(url, { waitUntil: "load" })
              const field = page.locator("#field")
              if (!(yield* supports("input.keyboardLayout"))) {
                // A backend that types characters, not a layout's keys, refuses the keys only a layout has
                const error = yield* Effect.flip(field.pressSequentially("zY@ê"))
                assert(Locator.isLocatorError(error) && error.reason._tag === "Unsupported", String(error))
                assert.strictEqual(error.reason.capability, "input.keyboardLayout")
                return
              }
              yield* field.pressSequentially("zY@ê")
              yield* field.pipe(Expect.toHaveValue("zY@ê"))
              const log = yield* page.locator("#log").readText
              if (name === "Firefox") {
                // WebDriver BiDi sends each character as its value: Firefox gives it the code a US keyboard would
                // (input.keyboardLayout)
                assert.include(log, "z:KeyZ")
                assert.include(log, "ê:")
              } else {
                // WebKit's key events ignore the modifiers held, as its mouse events do (QUIRKS.md, Q188)
                const shift = name === "WebKit" ? "" : "+S"
                assert.strictEqual(
                  log,
                  `z:KeyY Shift:ShiftLeft${shift} Y:KeyZ${shift} AltGraph:AltRight @:KeyQ Dead:Backquote ê:KeyE`
                )
              }
              // A press is a character's strokes too
              yield* page.keyboard.press("@")
              yield* field.pipe(Expect.toHaveValue("zY@ê@"))
            }))
          }),
        timeout
      )

      it.effect(
        "finds test ids by its context's attribute, which a sibling context and relative locators keep apart",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<ul><li data-qa="row">QA <b data-qa="mark">q</b></li><li data-testid="row">Standard <b data-testid="mark">t</b></li></ul>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const configured = yield* (yield* Browser.newContext({ testIdAttribute: "data-qa" })).newPage
              const sibling = yield* newPage
              yield* configured.goto(url)
              yield* sibling.goto(url)
              yield* configured.getByTestId("row").pipe(Expect.toHaveText("QA q"))
              yield* sibling.getByTestId("row").pipe(Expect.toHaveText("Standard t"))
              // A relative locator reads the attribute of the context it is placed in
              const marked = { has: Locator.relative.getByTestId("mark") }
              yield* configured.locator("li").filter(marked).pipe(Expect.toHaveText("QA q"))
              yield* sibling.locator("li").filter(marked).pipe(Expect.toHaveText("Standard t"))
            }))
          }),
        timeout
      )

      it.effect("drags with HTML drag events the page dispatches, on every backend", () =>
        Effect.gen(function*() {
          const write = (id: string, text: string) => `document.getElementById('${id}').textContent = ${text}`
          const { url } = yield* fixture(() =>
            `<div id="card" draggable="true" ondragstart="event.dataTransfer.setData('text/plain', 'card-7'); event.dataTransfer.effectAllowed = 'move'" ondragend="${
              write("ended", "'ended ' + event.dataTransfer.dropEffect")
            }" style="position:absolute;left:0;top:100px;width:40px;height:40px;background:green">C</div><div id="bin" ondragenter="this.dataset.entered = 'yes'" ondragover="event.preventDefault(); event.dataTransfer.dropEffect = 'move'" ondrop="event.preventDefault(); ${
              write(
                "dropped",
                "'binned ' + event.dataTransfer.getData('text/plain') + ' ' + event.isTrusted + ' ' + this.dataset.entered + ' ' + event.shiftKey"
              )
            }" style="position:absolute;left:300px;top:100px;width:60px;height:60px;background:gray"><span>B</span></div><div id="wall" ondragleave="${
              write("dropped", "'refused'")
            }" style="position:absolute;left:300px;top:200px;width:40px;height:40px;background:black">W</div><p id="dropped">nothing yet</p><p id="ended">nothing yet</p>`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url)
            yield* page.locator("#card").dragTo(page.locator("#bin"), { html: "synthetic", modifiers: ["Shift"] })
            yield* page.locator("#dropped").pipe(Expect.toHaveText("binned card-7 false yes true"))
            // Chromium and WebKit ignore a dropEffect set on a DataTransfer a script made (QUIRKS.md, Q186)
            yield* page.locator("#ended").pipe(Expect.toHaveText(name === "Firefox" ? "ended move" : "ended none"))
            // A target whose dragover nothing cancels gets no drop
            yield* page.locator("#card").dragTo(page.locator("#wall"), { html: "synthetic" })
            yield* page.locator("#dropped").pipe(Expect.toHaveText("refused"))
            yield* page.locator("#ended").pipe(Expect.toHaveText("ended none"))
          }))
        }), timeout)

      it.effect(
        "refuses a drop and a synthetic drag with Unsupported when the native DragEvent constructor is missing",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<div id="card" draggable="true" ondragstart="this.textContent = 'started'">Card</div><div id="zone" ondragover="event.preventDefault()" style="width:100px;height:100px">Zone</div>`
            )
            const page = yield* newPage
            yield* page.goto(url)
            yield* page.locator("#zone").pipe(Expect.toBeVisible)
            const removeConstructor = () => {
              Object.defineProperty(globalThis, "DragEvent", { value: undefined, configurable: true })
            }
            if (yield* supports("isolatedWorlds")) yield* page.evaluate(removeConstructor)
            else yield* page.evaluateInMainWorld(removeConstructor)
            const error = yield* page.locator("#zone").drop({ data: { "text/plain": "hello" } }).pipe(Effect.flip)
            assert.strictEqual(error._tag, "LocatorError")
            if (error._tag === "LocatorError") assert.strictEqual(error.reason._tag, "Unsupported")
            // A synthetic drag needs the same constructors, and is refused before its dragstart
            const drag = yield* page.locator("#card").dragTo(page.locator("#zone"), { html: "synthetic" }).pipe(
              Effect.flip
            )
            assert(Locator.isLocatorError(drag) && drag.reason._tag === "Unsupported", String(drag))
            assert.strictEqual(yield* page.locator("#card").readText, "Card")
          })),
        timeout
      )

      it.effect("drops files and data onto an element, a local file read by the library", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() =>
            `<div id="zone" ondragenter="this.dataset.entered = 'yes'" ondragover="event.preventDefault()" ondrop="event.preventDefault(); const t = event.dataTransfer; const files = [...t.files]; Promise.all(files.map((f) => f.text())).then((texts) => document.getElementById('dropped').textContent = [this.dataset.entered, event.isTrusted, ...files.map((f, i) => f.name + ':' + f.type + ':' + (texts[i].includes('every request ends without an HTTP response') ? 'local' : texts[i])), t.getData('text/plain'), t.getData('text/uri-list')].join(' '))" style="width:100px;height:100px;background:gray"><span>Z</span></div><p id="dropped">nothing yet</p>`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url)
            yield* page.locator("#zone").drop({
              files: [
                FileInput.bytes("notes.txt", "text/plain", new TextEncoder().encode("hello")),
                FileInput.local(`${import.meta.dirname}/navigationFailure.ts`)
              ],
              data: { "text/plain": "card-7", "text/uri-list": "https://example.com/" }
            })
            yield* page.locator("#dropped").pipe(
              Expect.toHaveText(
                "yes false notes.txt:text/plain:hello navigationFailure.ts:video/mp2t:local card-7 https://example.com/"
              )
            )
          }))
        }), timeout)

      it.effect(
        "fails a drop the element refuses, after dragleave, and refuses input it can't drop",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<div id="wall" ondragenter="document.getElementById('log').textContent += 'enter '" ondragleave="document.getElementById('log').textContent += 'leave '" ondrop="document.getElementById('log').textContent += 'drop '" style="width:100px;height:100px;background:black"></div><p id="log"></p>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url)
              const wall = page.locator("#wall")
              // Neither is sent: the page sees no events
              const empty = yield* wall.drop({}).pipe(Effect.flip)
              assert(Locator.isLocatorError(empty) && empty.reason._tag === "InvalidInput", String(empty))
              const remote = yield* wall.drop({ files: FileInput.remote(FilePath.Remote.make("/srv/upload.txt")) })
                .pipe(Effect.flip)
              assert(Locator.isLocatorError(remote) && remote.reason._tag === "InvalidInput", String(remote))
              assert.strictEqual(yield* page.locator("#log").readText, "")
              const refused = yield* wall.drop({ data: { "text/plain": "x" } }).pipe(Effect.flip)
              assert(Locator.isLocatorError(refused) && refused.reason._tag === "DropRefused", String(refused))
              yield* page.locator("#log").pipe(Expect.toHaveText("enter leave"))
            }))
          }),
        timeout
      )

      it.effect(
        "retries a covered click when the pointer move also changes the history entry",
        () =>
          Effect.gen(function*() {
            // The overlay appears when the pointer moves over the button, after the checks passed
            const { url } = yield* fixture(() =>
              `<div style="position:relative"><button id="b" onclick="window.clicks = (window.clicks ?? 0) + 1; ${
                say("'clicked ' + window.clicks")
              }" onmousemove="if (!window.covered) { window.covered = true; history.pushState(null, '', '#saving'); const o = document.getElementById('o'); o.style.display = 'block'; setTimeout(() => o.style.display = 'none', 300) }">Pay</button><div id="o" onclick="${
                say("'overlay clicked'")
              }" style="display:none;position:absolute;inset:0;background:white">Saving</div></div>${out}`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url)
              yield* page.locator("#b").click()
              assert.strictEqual(yield* page.locator("#out").readText, "clicked 1")
              yield* page.getByText("clicked 1").pipe(Expect.toBeVisible)
            }))
          }),
        timeout
      )

      it.effect("releases held keys and buttons when their scope closes, failing or not", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() =>
            `<input id="i"><p id="ups"></p><script>const ups = document.getElementById('ups'); addEventListener('keyup', (e) => ups.textContent += e.key + ' '); addEventListener('mouseup', () => ups.textContent += 'mouse ')</script>`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            yield* page.locator("#i").focus()
            yield* Effect.scoped(Effect.gen(function*() {
              yield* page.keyboard.hold("Shift")
              yield* page.keyboard.press("a")
              return yield* Effect.fail("a failed step")
            })).pipe(Effect.ignore)
            yield* page.keyboard.press("b")
            assert.strictEqual(yield* page.locator("#i").readValue, "Ab")
            yield* Effect.scoped(Effect.gen(function*() {
              yield* page.mouse.move({ x: 5, y: 5 })
              const held = yield* page.mouse.hold("left")
              yield* held.release
              yield* held.release
            }))
            // Shift went up with the failed scope, and the button once, however often its release ran
            assert.strictEqual(yield* page.locator("#ups").readText, "A Shift b mouse")
            const unknown = yield* page.keyboard.press("NotAKey").pipe(Effect.flip)
            assert(Keyboard.isKeyboardError(unknown) && unknown.reason._tag === "InvalidInput", String(unknown))
          }))
        }), timeout)

      it.effect(
        "reports a modifier's location on its keydown: left for the named modifiers, right for AltGraph",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<input id="i"><p id="log"></p><script>const log = document.getElementById('log'); addEventListener('keydown', (e) => log.textContent += e.key + ':' + e.location + ' ')</script>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url, { waitUntil: "load" })
              yield* page.locator("#i").focus()
              for (const key of ["Shift", "Control", "Alt", "Meta"]) yield* page.keyboard.press(key)
              const altGraph = page.keyboard.press("AltGraph")
              if (!(yield* supports("input.keyboardLayout"))) {
                // A backend without a layout's keys, as stock WebKit's Automation, has no AltGraph key, and refuses it
                const error = yield* Effect.flip(altGraph)
                assert(Keyboard.isKeyboardError(error) && error.reason._tag === "Unsupported", String(error))
                assert.strictEqual(error.reason.capability, "input.keyboardLayout")
              } else {
                yield* altGraph
              }
              const expected = {
                Chromium: "Shift:1 Control:1 Alt:1 Meta:1 AltGraph:2",
                // WebDriver BiDi has no AltGraph key, so Firefox gets no event for it
                Firefox: "Shift:1 Control:1 Alt:1 Meta:1",
                // Stock WebKit names Meta's keydown neither by key nor by place, only its keyup
                WebKit: "Shift:1 Control:1 Alt:1 Unidentified:0"
              }[name]
              assert.strictEqual((yield* page.locator("#log").readText).trim(), expected)
            }))
          }),
        timeout
      )

      it.effect(
        "presses a key by its code: a right-hand modifier, the keypad with Num Lock on, and media keys where sent",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<input id="i"><p id="log"></p><script>const log = document.getElementById('log'); addEventListener('keydown', (e) => log.textContent += e.key + ':' + e.code + ':' + e.location + (e.shiftKey ? '+S' : '') + ' ')</script>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url, { waitUntil: "load" })
              const field = page.locator("#i")
              yield* field.focus()
              yield* page.keyboard.press("ControlRight")
              yield* page.keyboard.press("a")
              yield* Effect.scoped(Effect.gen(function*() {
                // A right-hand modifier held is Shift to the keys pressed under it
                yield* page.keyboard.hold("ShiftRight")
                yield* page.keyboard.press("b")
              }))
              for (const key of ["Numpad1", "NumpadAdd"]) yield* page.keyboard.press(key)
              const numpadEnter = page.keyboard.press("NumpadEnter")
              if (!(yield* supports("input.keyboardLayout"))) {
                // Stock WebKit's Automation has one Enter key, the main one
                const error = yield* Effect.flip(numpadEnter)
                assert(Keyboard.isKeyboardError(error) && error.reason._tag === "Unsupported", String(error))
                assert.strictEqual(error.reason.capability, "input.keyboardLayout")
              } else {
                yield* numpadEnter
              }
              yield* page.keyboard.press("Enter")
              yield* field.pipe(Expect.toHaveValue("aB1+"))
              const mute = page.keyboard.press("AudioVolumeMute")
              if (!(yield* supports("input.mediaKeys"))) {
                const error = yield* Effect.flip(mute)
                assert(Keyboard.isKeyboardError(error) && error.reason._tag === "Unsupported", String(error))
                assert.strictEqual(error.reason.capability, "input.mediaKeys")
              } else {
                yield* mute
              }
              const expected = {
                Chromium:
                  "Control:ControlRight:2 a:KeyA:0 Shift:ShiftRight:2+S B:KeyB:0+S 1:Numpad1:3 +:NumpadAdd:3 Enter:NumpadEnter:3 Enter:Enter:0 AudioVolumeMute:AudioVolumeMute:0",
                // WebDriver's own key table places its Enter, the keypad's, at the left (location 1)
                Firefox:
                  "Control:ControlRight:2 a:KeyA:0 Shift:ShiftRight:2+S B:KeyB:0+S 1:Numpad1:3 +:NumpadAdd:3 Enter:NumpadEnter:1 Enter:Enter:0",
                WebKit:
                  "Control:ControlRight:2 a:KeyA:0 Shift:ShiftRight:2+S B:KeyB:0+S 1:Numpad1:3 +:NumpadAdd:3 Enter:Enter:0"
              }[name]
              assert.strictEqual((yield* page.locator("#log").readText).trim(), expected)
            }))
          }),
        timeout
      )

      it.effect(
        "presses a letter's code on its context's layout as the key the layout puts there",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<input id="i"><p id="log"></p><script>const log = document.getElementById('log'); addEventListener('keydown', (e) => log.textContent += e.key + ':' + e.code + ' ')</script>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const context = yield* Browser.newContext({ keyboardLayout: "fr" })
              const page = yield* context.newPage
              yield* page.goto(url, { waitUntil: "load" })
              yield* page.locator("#i").focus()
              const pressed = page.keyboard.press("KeyW", { modifiers: ["Shift"] })
              if (!(yield* fullySupports("input.keyboardLayout"))) {
                // A backend that sends characters, not places, has no way to put Z on the French layout's KeyW
                const error = yield* Effect.flip(pressed)
                assert(Keyboard.isKeyboardError(error) && error.reason._tag === "Unsupported", String(error))
                assert.strictEqual(error.reason.capability, "input.keyboardLayout")
                // A code where a US keyboard types the same key is sent
                yield* page.keyboard.press("KeyE")
                yield* page.locator("#i").pipe(Expect.toHaveValue("e"))
                return
              }
              yield* pressed
              yield* page.locator("#i").pipe(Expect.toHaveValue("Z"))
              assert.strictEqual((yield* page.locator("#log").readText).trim(), "Shift:ShiftLeft Z:KeyW")
            }))
          }),
        timeout
      )

      it.effect("keeps a shifted physical code at its place or refuses it before input", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() =>
            `<input id="i"><p id="log"></p><script>addEventListener('keydown', e => document.getElementById('log').textContent += e.key + ':' + e.code + ' ')</script>`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const context = yield* Browser.newContext({ keyboardLayout: "de" })
            const page = yield* context.newPage
            yield* page.goto(url, { waitUntil: "load" })
            const field = page.locator("#i")
            yield* field.focus()
            const press = page.keyboard.press("Digit2", { modifiers: ["Shift"] })
            const located = field.press("Digit2", { modifiers: ["Shift"] })
            if (yield* fullySupports("input.keyboardLayout")) {
              yield* press
              yield* located
              assert.strictEqual(
                (yield* page.locator("#log").readText).trim(),
                "Shift:ShiftLeft \":Digit2 Shift:ShiftLeft \":Digit2"
              )
            } else {
              const results = [yield* Effect.result(press), yield* Effect.result(located)]
              const held = yield* Effect.scoped(Effect.gen(function*() {
                yield* page.keyboard.hold("ShiftRight")
                return yield* Effect.result(page.keyboard.hold("Digit2"))
              }))
              assert.deepStrictEqual(
                [...results, held].map((result) =>
                  result._tag === "Failure" &&
                  (Keyboard.isKeyboardError(result.failure) || Locator.isLocatorError(result.failure)) &&
                  result.failure.reason._tag === "Unsupported"
                ),
                [true, true, true],
                "press, Locator.press, and hold must refuse the shifted code"
              )
            }
          }))
        }), timeout)

      it.effect("holds a physical code with the same shifted key as press", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() =>
            `<input id="i"><p id="log"></p><script>for (const type of ['keydown', 'keyup']) addEventListener(type, e => { if(e.code === 'KeyA') document.getElementById('log').textContent += type + ':' + e.key + ':' + e.code + ' ' })</script>`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            yield* page.locator("#i").focus()
            yield* page.keyboard.hold("ShiftRight")
            yield* page.keyboard.press("KeyA")
            const held = yield* page.keyboard.hold("KeyA")
            yield* held.release
            assert.strictEqual(
              (yield* page.locator("#log").readText).trim(),
              "keydown:A:KeyA keyup:A:KeyA keydown:A:KeyA keyup:A:KeyA"
            )
          }))
        }), timeout)

      it.effect("keeps both modifier sides held until each side releases", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() =>
            `<input id="i"><p id="log"></p><script>for (const type of ['keydown', 'keyup']) addEventListener(type, e => { if(e.key === 'Shift') document.getElementById('log').textContent += type + ':' + e.code + ' ' })</script>`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            yield* page.locator("#i").focus()
            const left = yield* page.keyboard.hold("ShiftLeft")
            if (!(yield* supports("input.modifierSides"))) {
              // A backend that tracks a held key by its value refuses the other side before sending it
              const error = yield* Effect.flip(page.keyboard.hold("ShiftRight"))
              assert(Keyboard.isKeyboardError(error) && error.reason._tag === "Unsupported", String(error))
              assert.strictEqual(error.reason.capability, "input.modifierSides")
              yield* left.release
              assert.strictEqual((yield* page.locator("#log").readText).trim(), "keydown:ShiftLeft keyup:ShiftLeft")
              return
            }
            const right = yield* page.keyboard.hold("ShiftRight")
            yield* page.keyboard.press("KeyA")
            yield* right.release
            yield* left.release
            assert.strictEqual(
              (yield* page.locator("#log").readText).trim(),
              "keydown:ShiftLeft keydown:ShiftRight keyup:ShiftRight keyup:ShiftLeft"
            )
          }))
        }), timeout)

      it.effect("keeps a held right-hand modifier when the same key is pressed again", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() =>
            `<input id="i"><p id="log"></p><script>for (const type of ['keydown', 'keyup']) addEventListener(type, e => document.getElementById('log').textContent += type + ':' + e.key + ':' + e.code + ':' + e.location + ' ')</script>`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            yield* page.locator("#i").focus()
            const held = yield* page.keyboard.hold("ShiftRight")
            yield* page.keyboard.press("ShiftRight")
            yield* page.keyboard.press("KeyA")
            yield* held.release
            const events = (yield* page.locator("#log").readText).trim().split(" ")
            const shifts = events.filter((event) => event.includes(":Shift:"))
            assert.deepStrictEqual(
              shifts.filter((event) => event !== `${event.split(":")[0]}:Shift:ShiftRight:2`),
              [],
              events.join(" ")
            )
            assert.deepStrictEqual(
              [shifts[0], shifts.at(-1), events.filter((event) => event.includes(":KeyA:"))],
              ["keydown:Shift:ShiftRight:2", "keyup:Shift:ShiftRight:2", ["keydown:A:KeyA:0", "keyup:A:KeyA:0"]],
              events.join(" ")
            )
          }))
        }), timeout)

      it.effect(
        "checks both modifier sides introduced by one press before sending input",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<input id="i"><p id="log"></p><script>for (const type of ['keydown', 'keyup']) addEventListener(type, e => document.getElementById('log').textContent += type + ':' + e.code + ' ')</script>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url, { waitUntil: "load" })
              const field = page.locator("#i")
              yield* field.focus()
              const keyboard = yield* Effect.result(page.keyboard.press("ShiftRight", { modifiers: ["Shift"] }))
              const locator = yield* Effect.result(field.press("ShiftRight", { modifiers: ["Shift"] }))
              if (yield* supports("input.modifierSides")) {
                assert.strictEqual(keyboard._tag, "Success")
                assert.strictEqual(locator._tag, "Success")
                assert.strictEqual(
                  (yield* page.locator("#log").readText).trim(),
                  "keydown:ShiftLeft keydown:ShiftRight keyup:ShiftRight keyup:ShiftLeft " +
                    "keydown:ShiftLeft keydown:ShiftRight keyup:ShiftRight keyup:ShiftLeft"
                )
              } else {
                assert.deepStrictEqual(
                  [keyboard, locator].map((result) =>
                    result._tag === "Failure" &&
                    (Keyboard.isKeyboardError(result.failure) || Locator.isLocatorError(result.failure)) &&
                    result.failure.reason._tag === "Unsupported" &&
                    result.failure.reason.capability === "input.modifierSides"
                  ),
                  [true, true],
                  "both press APIs must refuse the sides introduced by modifiers"
                )
                assert.strictEqual(yield* page.locator("#log").readText, "")
              }
            }))
          }),
        timeout
      )

      it.effect("marks a keydown for a key already held as a repeat", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() =>
            `<input id="i"><p id="log"></p><script>const log = document.getElementById('log'); addEventListener('keydown', (e) => log.textContent += e.key + ':' + e.repeat + ' ')</script>`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            yield* page.locator("#i").focus()
            yield* Effect.scoped(Effect.gen(function*() {
              yield* page.keyboard.hold("a")
              yield* page.keyboard.press("a")
            }))
            yield* page.keyboard.press("a")
            // Stock WebKit's Automation sends the keys held, not strokes, so a key already down sends no keydown
            assert.strictEqual(
              (yield* page.locator("#log").readText).trim(),
              name === "WebKit" ? "a:false a:false" : "a:false a:true a:false"
            )
          }))
        }), timeout)

      it.effect(
        "gives a pressed modifier its own flag on its keydown and not its keyup, as a held one",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<input id="i"><p id="log"></p><script>const log = document.getElementById('log'); for (const type of ['keydown', 'keyup']) addEventListener(type, (e) => log.textContent += e.type + ':' + e.key + ':' + e.metaKey + ' ')</script>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url, { waitUntil: "load" })
              yield* page.locator("#i").focus()
              yield* page.keyboard.press("Meta")
              yield* Effect.scoped(Effect.gen(function*() {
                const meta = yield* page.keyboard.hold("Meta")
                yield* meta.release
              }))
              // Stock WebKit names Meta's keydown Unidentified (see the location case above)
              const meta = name === "WebKit" ? "Unidentified" : "Meta"
              assert.strictEqual(
                (yield* page.locator("#log").readText).trim(),
                `keydown:${meta}:true keyup:Meta:false keydown:${meta}:true keyup:Meta:false`
              )
            }))
          }),
        timeout
      )

      it.effect("reads isEditable using the action and expectation rules", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() =>
            `<input id="text"><input id="date" type="date"><textarea id="readonly" readonly></textarea>
             <fieldset disabled><input id="disabled"></fieldset>
             <div contenteditable><span id="inherited">edit</span><span id="off" contenteditable="false">off</span></div>
             <input id="aria" aria-readonly="true"><input id="case" aria-readonly="TRUE">
             <div aria-readonly="true"><input id="readonlyAncestor"></div>
             <div aria-disabled="true"><input id="ariaDisabled"></div>
             <input id="inert" inert><input id="hidden" hidden>
             <div id="inertEdit" contenteditable inert>edit</div><div id="hiddenEdit" contenteditable hidden>edit</div>
             <select id="select"></select><input id="checkbox" type="checkbox"><div id="role" role="textbox"></div>
             <input id="readonlyColor" type="color" readonly><input id="readonlyRange" type="range" readonly>
             <input id="readonlyText" readonly><input id="readonlyDate" type="date" readonly>
             <p class="two">a</p><p class="two">b</p>`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            // The readonly attribute applies only to text-like, date and time, and number inputs.
            for (
              const id of [
                "text",
                "date",
                "inherited",
                "case",
                "inert",
                "hidden",
                "readonlyAncestor",
                "readonlyColor",
                "readonlyRange"
              ]
            ) {
              assert.isTrue(yield* page.locator(`#${id}`).isEditable, id)
            }
            // The engine follows the native property: WebKit can suppress editability here.
            for (const id of ["inertEdit", "hiddenEdit"]) {
              const native = yield* page.evaluateInMainWorld((id) => document.getElementById(id)!.isContentEditable, id)
              assert.strictEqual(yield* page.locator(`#${id}`).isEditable, native, id)
            }
            for (
              const id of [
                "readonly",
                "readonlyText",
                "readonlyDate",
                "disabled",
                "off",
                "aria",
                "ariaDisabled",
                "select",
                "checkbox",
                "role"
              ]
            ) {
              assert.isFalse(yield* page.locator(`#${id}`).isEditable, id)
            }
            for (const [selector, tag] of [["#absent", "NoMatch"], [".two", "StrictViolation"]] as const) {
              const error = yield* page.locator(selector).isEditable.pipe(Effect.flip)
              assert(Locator.isLocatorError(error) && error.reason._tag === tag, String(error))
            }
            yield* page.evaluateInMainWorld(() => {
              document.querySelector<HTMLInputElement>("#text")!.readOnly = true
            })
            assert.isFalse(yield* page.locator("#text").isEditable)
          }))
        }), timeout)

      it.effect(
        "fills a readonly color or range input, and refuses a readonly text or date input",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<input id="color" type="color" value="#000000" readonly>
             <input id="range" type="range" value="10" readonly>
             <input id="text" value="old" readonly><input id="date" type="date" value="2020-01-01" readonly>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url, { waitUntil: "load" })
              yield* page.locator("#color").fill("#ff0000").pipe(Deadline.within("1 second"))
              assert.strictEqual(yield* page.locator("#color").readValue, "#ff0000")
              yield* page.locator("#range").fill("42").pipe(Deadline.within("1 second"))
              assert.strictEqual(yield* page.locator("#range").readValue, "42")
              yield* page.locator("#color").pipe(Expect.toBeEditable)
              for (const [id, value, old] of [["text", "new", "old"], ["date", "2021-02-03", "2020-01-01"]] as const) {
                const error = yield* page.locator(`#${id}`).fill(value).pipe(Deadline.within("1 second"), Effect.flip)
                assert(Deadline.isTimeout(error), String(error))
                assert(
                  error.history.some((entry) => (entry.value as { _tag: string })._tag === "ReadOnly"),
                  id
                )
                assert.strictEqual(yield* page.locator(`#${id}`).readValue, old)
              }
            }))
          }),
        timeout
      )

      it.effect("reads one match at once: text, value, html, attributes, states", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() =>
            `<p id="p" data-state="ready">Hello <b>there</b></p><input id="v" value="typed" disabled><input id="c" type="checkbox" checked><p class="two">a</p><p class="two">b</p>`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            const p = page.locator("#p")
            assert.strictEqual(yield* p.readText, "Hello there")
            assert.strictEqual(yield* p.readHtml, `<p id="p" data-state="ready">Hello <b>there</b></p>`)
            assert.deepStrictEqual(yield* p.readAttribute("data-state"), Option.some("ready"))
            assert.deepStrictEqual(yield* p.readAttribute("nope"), Option.none())
            assert.strictEqual(yield* page.locator("#v").readValue, "typed")
            assert.isFalse(yield* page.locator("#v").isEnabled)
            assert.isTrue(yield* page.locator("#c").isChecked)
            const none = yield* page.locator("#absent").readText.pipe(Effect.flip)
            assert(Locator.isLocatorError(none) && none.reason._tag === "NoMatch", String(none))
            const two = yield* page.locator(".two").readText.pipe(Effect.flip)
            assert(Locator.isLocatorError(two) && two.reason._tag === "StrictViolation", String(two))
            const wrong = yield* p.readValue.pipe(Effect.flip)
            assert(Locator.isLocatorError(wrong) && wrong.reason._tag === "WrongElement", String(wrong))
          }))
        }), timeout)

      it.effect(
        "starts fresh observations after timeout, interruption and document replacement",
        () =>
          Effect.gen(function*() {
            const { url, origin } = yield* fixture(() => `<p id="ready" hidden>Old</p>`)
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url)
              const expired = yield* page.locator("#ready").pipe(
                Expect.toBeVisible,
                Deadline.within("100 millis"),
                Effect.flip
              )
              assert(Expect.isExpectationFailed(expired), String(expired))
              const interrupted = yield* page.locator("#ready").pipe(Expect.toBeVisible, Effect.forkChild)
              yield* Fiber.interrupt(interrupted)
              yield* page.evaluateInMainWorld(() => {
                document.querySelector("#ready")!.outerHTML = "<p id=\"ready\">Replacement</p>"
              })
              yield* page.locator("#ready").pipe(Expect.toHaveText("Replacement"))
              yield* page.goto(fixtureUrl(origin, `<p id="ready">New document</p>`))
              yield* Effect.forEach(
                Array.from({ length: 20 }),
                () => page.locator("#ready").pipe(Expect.toHaveText("New document")),
                { concurrency: "unbounded" }
              )
            }))
          }),
        timeout
      )

      it.effect("expects exact computed roles and retries role mutations", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() =>
            `<button id="implicit" hidden>Save</button><div id="explicit" role="switch checkbox"></div><div id="later"></div><custom-control id="no-role"></custom-control><div id="ordinary"></div><span class="many"></span><span class="many"></span>`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url)
            yield* page.locator("#implicit").pipe(Expect.toHaveRole("button"))
            yield* Expect.toHaveRole(page.locator("#explicit"), "switch")
            yield* page.locator("#ordinary").pipe(Expect.toHaveRole("generic"))
            const waiting = yield* page.locator("#later").pipe(Expect.toHaveRole("button"), Effect.forkChild)
            yield* page.evaluateInMainWorld(() => {
              setTimeout(() => document.querySelector("#later")!.setAttribute("role", "button"), 100)
            })
            yield* Fiber.join(waiting)
            // Read-only expectations on a page nothing changes meanwhile wait out their deadlines together
            yield* Effect.forEach(
              [
                ["#explicit", "checkbox", "switch"],
                ["#implicit", "Button", "button"],
                ["#no-role", "button", ""],
                ["#absent", "button", { matches: 0 }],
                [".many", "button", { matches: 2 }]
              ] as const,
              ([selector, role, observed]) =>
                Effect.gen(function*() {
                  const error = yield* page.locator(selector).pipe(
                    Expect.toHaveRole(role),
                    Deadline.within("300 millis"),
                    Effect.flip
                  )
                  assert(Expect.isExpectationFailed(error), String(error))
                  assert.strictEqual(error.condition, `to have the role ${JSON.stringify(role)}`)
                  for (const entry of error.history) assert.deepStrictEqual(entry.value, observed)
                  assert.deepStrictEqual(error.last, Option.fromNullishOr(error.history.at(-1)))
                }),
              { concurrency: "unbounded", discard: true }
            )
          }))
        }), timeout)

      it.effect("computes roles with presentational conflict resolution and inheritance", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() =>
            `<p id="d">Details</p><h2 id="described" role="none" aria-describedby="d">Title</h2><button id="focusable" role="none switch">Go</button><ul role="none"><li id="owned">Item</li></ul><h3 id="decimal-tabindex" role="none" tabindex="0.5" data-tabindex-case>Decimal</h3>
            <h3 id="trailing-tabindex" role="none" tabindex="2abc" data-tabindex-case>Trailing</h3>
            <h3 id="ascii-tabindex" role="none" tabindex="&#9;&#10;&#12;&#13; +2abc" data-tabindex-case>ASCII</h3>
            <h3 id="negative-tabindex" role="none" tabindex="-2tail" data-tabindex-case>Negative</h3>
            <h3 id="nbsp-tabindex" role="none" tabindex="&#160;2" data-tabindex-case>NBSP</h3>
            <h3 id="empty-tabindex" role="none" tabindex="" data-tabindex-case>Empty</h3>
            <h3 id="blank-tabindex" role="none" tabindex="&#9; " data-tabindex-case>Blank</h3>
            <h3 id="sign-tabindex" role="none" tabindex="+" data-tabindex-case>Sign</h3>
            <h3 id="sign-space-tabindex" role="none" tabindex="- 2" data-tabindex-case>Sign space</h3>
            <h3 id="no-digits-tabindex" role="none" tabindex=".5" data-tabindex-case>No digits</h3>`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            // Native parsing and focus are checked independently of the role expectation.
            const focus = yield* page.evaluateInMainWorld(() =>
              Array.from(document.querySelectorAll<HTMLElement>("[data-tabindex-case]"), (element) => {
                element.focus()
                const focused = document.activeElement === element
                element.blur()
                return { id: element.id, tabIndex: element.tabIndex, focused }
              })
            )
            assert.deepStrictEqual(focus, [
              { id: "decimal-tabindex", tabIndex: 0, focused: true },
              { id: "trailing-tabindex", tabIndex: 2, focused: true },
              { id: "ascii-tabindex", tabIndex: 2, focused: true },
              { id: "negative-tabindex", tabIndex: -2, focused: true },
              ...["nbsp", "empty", "blank", "sign", "sign-space", "no-digits"].map((id) => ({
                id: `${id}-tabindex`,
                tabIndex: -1,
                focused: false
              }))
            ])
            for (const { id, focused } of focus) {
              yield* page.locator(`#${id}`).pipe(Expect.toHaveRole(focused ? "heading" : "none"))
            }
            // A global ARIA attribute or focusability overrides a presentational role with the implicit one, and
            // a list item in a presentational list inherits its role (ARIA 1.2, presentational roles).
            yield* page.locator("#described").pipe(Expect.toHaveRole("heading"))
            yield* page.locator("#focusable").pipe(Expect.toHaveRole("button"))
            yield* page.locator("#owned").pipe(Expect.toHaveRole("none"))
            yield* page.getByRole("heading", { name: "Title" }).pipe(Expect.toHaveCount(1))
            yield* page.getByRole("button", { name: "Go" }).pipe(Expect.toHaveCount(1))
            const snapshot = yield* page.locator("#described").snapshot()
            assert.deepStrictEqual(snapshot.root.role, { _tag: "Aria", role: "heading" })
          }))
        }), timeout)

      it.effect("shares presentation boundaries with role queries and snapshots", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() =>
            `<p id="description">Details</p>
            <ul role="presentation"><li id="plain">Flattened<button>Nested button</button><ul><li id="nested">Nested item</li></ul></li><li id="explicit" role="treeitem">Explicit</li><li id="focus" tabindex="-1">Focusable</li><li id="global" aria-describedby="description">Described</li><li id="local" aria-level="2">Local</li></ul>
            <ul role="presentation" aria-label="Named list"><li id="named">Named child</li></ul>
            <table role="none"><caption id="caption">Flat caption</caption><tbody><tr><td id="cell">Flat cell</td></tr></tbody></table>
            <h2 id="local-heading" role="presentation" aria-level="2">Flat heading</h2>
            <p id="prohibited" role="none" aria-label="Ignored">Paragraph</p>
            <h2 id="deprecated" role="none" aria-disabled="true">Deprecated global</h2>
            <button id="disabled" disabled tabindex="0" role="none">Disabled</button>
            <h2 id="invalid-tabindex" tabindex="invalid" role="none">Invalid tabindex</h2>
            <fieldset id="role-fieldset" disabled><legend><button id="legend-control" role="none" tabindex="0">Legend control</button></legend><button id="fieldset-control" role="none" tabindex="0">Fieldset control</button><x-role-control id="fieldset-custom" role="none" tabindex="0"></x-role-control></fieldset>
            <x-role-control id="custom-disabled" disabled role="none" tabindex="0"></x-role-control>
            <x-role-control id="custom-enabled" role="none" tabindex="0"></x-role-control>`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            yield* page.evaluateInMainWorld(() => {
              customElements.define(
                "x-role-control",
                class extends HTMLElement {
                  static formAssociated = true
                  constructor() {
                    super()
                    this.attachInternals()
                  }
                }
              )
            })
            const disabled = yield* page.evaluateInMainWorld(() =>
              ["legend-control", "fieldset-control", "fieldset-custom", "custom-disabled", "custom-enabled"].map((id) =>
                document.getElementById(id)!.matches(":disabled")
              )
            )
            assert.deepStrictEqual(disabled, [false, true, true, true, false])
            for (
              const [id, role] of [
                ["plain", "presentation"],
                ["nested", "listitem"],
                ["explicit", "treeitem"],
                ["focus", "listitem"],
                ["global", "listitem"],
                ["local", "presentation"],
                ["named", "listitem"],
                ["cell", "none"],
                ["caption", "none"],
                ["local-heading", "presentation"],
                ["prohibited", "none"],
                ["deprecated", "none"],
                ["disabled", "none"],
                ["invalid-tabindex", "none"],
                ["legend-control", "button"],
                ["fieldset-control", "none"],
                ["fieldset-custom", "none"],
                ["custom-disabled", "none"],
                ["custom-enabled", ""]
              ] as const
            ) {
              yield* page.locator(`#${id}`).pipe(Expect.toHaveRole(role), Deadline.within("1 second"))
            }
            yield* page.getByRole("listitem").pipe(Expect.toHaveCount(4))
            yield* page.getByRole("button", { name: "Nested button" }).pipe(Expect.toHaveCount(1))
            yield* page.getByRole("treeitem", { name: "Explicit" }).pipe(Expect.toHaveCount(1))
            const snapshot = yield* page.snapshot()
            const nodes = [...snapshot.refs.values()]
            assert.strictEqual(
              nodes.filter((node) => node.role._tag === "Aria" && node.role.role === "listitem").length,
              4
            )
            assert.isFalse(nodes.some((node) =>
              node.role._tag === "Aria" && ["cell", "row", "rowgroup", "table", "heading"].includes(node.role.role)
            ))
            yield* page.evaluateInMainWorld(() => {
              document.querySelector("#plain")!.parentElement!.setAttribute("aria-describedby", "description")
            })
            yield* page.locator("#plain").pipe(Expect.toHaveRole("listitem"))
            const changed = yield* page.locator("#plain").snapshot()
            assert.deepStrictEqual(changed.root.role, { _tag: "Aria", role: "listitem" })
            yield* page.evaluateInMainWorld(() => {
              document.querySelector<HTMLFieldSetElement>("#role-fieldset")!.disabled = false
              document.querySelector("#custom-enabled")!.setAttribute("disabled", "")
            })
            yield* page.locator("#fieldset-control").pipe(Expect.toHaveRole("button"))
            yield* page.locator("#fieldset-custom").pipe(Expect.toHaveRole(""))
            yield* page.locator("#custom-enabled").pipe(Expect.toHaveRole("none"))
          }))
        }), timeout)
      it.effect(
        "expects accessible names with normalized strings, regex flags and typed evidence",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<span id="label" hidden>  Save   changes </span><button id="named" aria-labelledby="label">Ignored</button><button id="hidden" hidden aria-label="Secret"></button><label for="field">Email address</label><input id="field"><button class="many">One</button><button class="many">Two</button>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url)
              const named = page.locator("#named")
              yield* named.pipe(Expect.toHaveAccessibleName("  Sa\u200bve\n cha\u00adnges  "))
              yield* Expect.toHaveAccessibleName(named, /save changes/, { ignoreCase: true })
              yield* named.pipe(Expect.toHaveAccessibleName(/SAVE CHANGES/i))
              yield* named.pipe(Expect.toHaveAccessibleName("SAVE CHANGES", { ignoreCase: true }))
              yield* page.locator("#hidden").pipe(Expect.toHaveAccessibleName(""))
              yield* page.getByRole("button", { name: "Secret", includeHidden: true }).pipe(
                Expect.toHaveAccessibleName("")
              )
              yield* page.locator("#field").pipe(Expect.toHaveAccessibleName("Email address"))
              // Wait for a real mismatching engine round before changing the label.
              const impl = named as LocatorImpl
              assert(impl instanceof LocatorImpl)
              const adapter = impl.owner.runtime.model.adapter
              const original = adapter.evaluate
              const initial = yield* Deferred.make<void>()
              const evaluate: typeof original = (realm, call) =>
                original(realm, call).pipe(
                  Effect.tap((result) => {
                    const arg = call.arguments[0]
                    if (
                      call.functionDeclaration !== Engine.run || arg?._tag !== "Value" || arg.value.type !== "string"
                    ) {
                      return Effect.void
                    }
                    const request = JSON.parse(arg.value.value) as Engine.Request
                    if (request.op !== "expect" || request.expectation._tag !== "AccessibleName") return Effect.void
                    assert(result._tag === "Value" && result.value.type === "string")
                    const response = JSON.parse(result.value.value) as Engine.Response
                    if (response._tag !== "Expected" || response.passed) return Effect.void
                    assert.strictEqual(response.observed, "Save changes")
                    return Deferred.succeed(initial, undefined)
                  })
                )
              yield* Effect.scoped(Effect.gen(function*() {
                yield* Effect.acquireRelease(
                  Effect.sync(() => Object.assign(adapter, { evaluate })),
                  () => Effect.sync(() => Object.assign(adapter, { evaluate: original }))
                )
                const pending = yield* named.pipe(Expect.toHaveAccessibleName("Updated"), Effect.forkChild)
                yield* Effect.raceFirst(
                  Deferred.await(initial),
                  Fiber.join(pending).pipe(
                    Effect.andThen(Effect.die(new Error("Name expectation passed before mutation")))
                  )
                )
                assert.strictEqual(pending.pollUnsafe(), undefined)
                yield* page.evaluateInMainWorld(() => {
                  document.querySelector("#label")!.textContent = "Updated"
                })
                yield* Fiber.join(pending)
              }))
              // Read-only expectations on a page nothing changes meanwhile wait out their deadlines together
              yield* Effect.forEach(
                [
                  [named, /updated/i, { ignoreCase: false }, "Updated"],
                  [named, "updated", undefined, "Updated"],
                  [named, /Updated  /, undefined, "Updated"],
                  [page.locator("#missing"), "", undefined, { matches: 0 }],
                  [page.locator(".many"), /One/, undefined, { matches: 2 }]
                ] as const,
                ([locator, expected, options, observed]) =>
                  Effect.gen(function*() {
                    const error = yield* locator.pipe(
                      Expect.toHaveAccessibleName(expected, options),
                      Deadline.within("300 millis"),
                      Effect.flip
                    )
                    assert(Expect.isExpectationFailed(error), String(error))
                    // A transport deadline can precede every response; immediate engine checks cover exact observations.
                    assert.deepStrictEqual(
                      error.history.map((entry) => entry.value),
                      error.history.length === 0 ? [] : [observed]
                    )
                    assert.deepStrictEqual(error.last, Option.fromNullishOr(error.history.at(-1)))
                  }),
                { concurrency: "unbounded", discard: true }
              )
            }))
          }),
        timeout
      )

      it.effect(
        "expects accessible descriptions from the first source that applies and isn't the name",
        () =>
          Effect.gen(function*() {
            // aria-describedby beats aria-description beats a title that isn't the name; a hidden reference counts.
            const { url } = yield* fixture(() =>
              `<span id="hint" hidden>Hidden  hint</span><span id="second">Second</span><button id="referenced" aria-describedby="hint second" aria-description="Ignored" title="Ignored">Save</button><button id="attribute" aria-description="From attribute" title="Ignored">Go</button><button id="titled" title="Tooltip">Act</button><button id="title-name" title="Only title"></button><button id="hidden" hidden aria-description="Secret"></button><div id="region" role="region" aria-label="Panel" aria-describedby="second"></div><button id="unresolved" aria-describedby="missing" aria-description="Fallback">X</button><input id="value-name" type="submit" value="Send" title="Tooltip"><input id="value-description" type="submit" aria-label="Send form" value="Send" title="Ignored"><span id="empty-hint"></span><button id="empty-describedby" aria-describedby="empty-hint" aria-description="Fallback">Save</button><button id="empty-description" aria-description="" title="Fallback">Save</button><table id="caption-table" aria-label="Revenue" title="Tooltip"><caption>Quarterly totals</caption><tr><td>42</td></tr></table><table id="empty-caption" aria-label="Costs" title="Tooltip"><caption></caption><tr><td>42</td></tr></table><table title="Table hint"><caption>Sales</caption><tr><td>42</td></tr></table><input type="submit" title="Submit hint"><input id="send" type="submit" aria-labelledby="send" value="Dispatch" title="Dispatch hint"><style>#owning::before { content: "Prefix " }</style><details open><summary id="owning" role="button" aria-owns="owned">Details</summary></details><div id="owned">Owned</div><details open><summary id="summary-hint" role="button" title="Summary hint">Details</summary></details><details><summary id="plain-summary">Shipping</summary>Free</details><details><summary id="titled-summary" title="Show shipping">Shipping</summary>Free</details><details><summary id="labelled-summary" aria-label="Toggle shipping">Shipping</summary>Free</details><span id="ref-other">Wrong</span><span id="ref-hint" aria-labelledby="ref-other" aria-describedby="ref-other">Hint</span><button id="reference" aria-describedby="ref-hint">Save</button><p id="prohibited" title="Paragraph hint">Text</p><button class="many" title="One">A</button><button class="many" title="Two">B</button>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url)
              const referenced = page.locator("#referenced")
              yield* referenced.pipe(Expect.toHaveAccessibleDescription("Hidden hint Second"))
              yield* Expect.toHaveAccessibleDescription(referenced, "hidden HINT second", { ignoreCase: true })
              yield* referenced.pipe(Expect.toHaveAccessibleDescription(/^hidden hint/, { ignoreCase: true }))
              yield* page.locator("#attribute").pipe(Expect.toHaveAccessibleDescription("From attribute"))
              yield* page.locator("#titled").pipe(Expect.toHaveAccessibleDescription("Tooltip"))
              yield* page.locator("#title-name").pipe(Expect.toHaveAccessibleName("Only title"))
              yield* page.locator("#title-name").pipe(Expect.toHaveAccessibleDescription(""))
              yield* page.locator("#hidden").pipe(Expect.toHaveAccessibleDescription(""))
              yield* page.locator("#region").pipe(Expect.toHaveAccessibleDescription("Second"))
              yield* page.locator("#unresolved").pipe(Expect.toHaveAccessibleDescription("Fallback"))
              // A button input's value is its description only when it isn't its name.
              yield* page.locator("#value-name").pipe(Expect.toHaveAccessibleDescription("Tooltip"))
              yield* page.locator("#value-description").pipe(Expect.toHaveAccessibleDescription("Send"))
              // The first source that applies wins even when it's empty.
              yield* page.locator("#empty-describedby").pipe(Expect.toHaveAccessibleDescription(""))
              yield* page.locator("#empty-description").pipe(Expect.toHaveAccessibleDescription(""))
              yield* page.getByRole("table", { name: "Revenue" }).pipe(
                Expect.toHaveAccessibleDescription("Quarterly totals")
              )
              yield* page.getByRole("table", { name: "Costs" }).pipe(Expect.toHaveAccessibleDescription(""))
              // A source that gave the name, directly or through a self reference, isn't also the description.
              yield* page.getByRole("table", { name: "Sales" }).pipe(Expect.toHaveAccessibleDescription("Table hint"))
              yield* page.getByRole("button", { name: "Submit" }).pipe(
                Expect.toHaveAccessibleDescription("Submit hint")
              )
              yield* page.getByRole("button", { name: "Dispatch" }).pipe(
                Expect.toHaveAccessibleDescription("Dispatch hint")
              )
              yield* page.locator("#summary-hint").pipe(Expect.toHaveAccessibleName("Details"))
              yield* page.locator("#summary-hint").pipe(Expect.toHaveAccessibleDescription("Summary hint"))
              // A summary without a role describes itself by its content only when aria-label or aria-labelledby named it.
              yield* page.locator("#plain-summary").pipe(Expect.toHaveAccessibleDescription(""))
              // A summary named by its content is described by its title.
              yield* page.locator("#titled-summary").pipe(Expect.toHaveAccessibleName("Shipping"))
              yield* page.locator("#titled-summary").pipe(Expect.toHaveAccessibleDescription("Show shipping"))
              yield* page.locator("#labelled-summary").pipe(Expect.toHaveAccessibleDescription("Shipping"))
              yield* page.getByRole("button", { name: "Only title" }).pipe(Expect.toHaveAccessibleDescription(""))
              yield* page.locator("#prohibited").pipe(Expect.toHaveAccessibleDescription("Paragraph hint"))
              // A referenced element's own aria-labelledby and aria-describedby aren't followed.
              yield* page.locator("#reference").pipe(Expect.toHaveAccessibleDescription("Hint"))
              // A summary's description reads its content as its name does.
              const owning = page.locator("#owning")
              yield* owning.pipe(Expect.toHaveAccessibleName("Prefix Details Owned"))
              yield* page.evaluateInMainWorld(() => {
                document.querySelector("#owning")!.setAttribute("aria-label", "Toggle")
              })
              yield* owning.pipe(Expect.toHaveAccessibleDescription("Prefix Details Owned"))
              yield* page.locator("#titled").pipe(Expect.toHaveAccessibleDescription("Other", { not: true }))
              yield* page.evaluateInMainWorld(() => {
                document.querySelector("#second")!.textContent = "Updated"
              })
              yield* referenced.pipe(Expect.toHaveAccessibleDescription("Hidden hint Updated"))
              // Read-only expectations on a page nothing changes meanwhile wait out their deadlines together
              yield* Effect.forEach(
                [
                  [page.locator("#titled"), "Other", undefined, "Tooltip"],
                  [page.locator("#titled"), /tooltip/i, { ignoreCase: false }, "Tooltip"],
                  [page.locator("#titled"), "Tooltip", { not: true }, "Tooltip"],
                  [page.locator("#missing"), "", { not: true }, { matches: 0 }],
                  [page.locator(".many"), "Three", { not: true }, { matches: 2 }]
                ] as const,
                ([locator, expected, options, observed]) =>
                  Effect.gen(function*() {
                    const error = yield* locator.pipe(
                      Expect.toHaveAccessibleDescription(expected, options),
                      Deadline.within("300 millis"),
                      Effect.flip
                    )
                    assert(Expect.isExpectationFailed(error), String(error))
                    assert.deepStrictEqual(
                      error.history.map((entry) => entry.value),
                      error.history.length === 0 ? [] : [observed]
                    )
                  }),
                { concurrency: "unbounded", discard: true }
              )
            }))
          }),
        timeout
      )

      it.effect(
        "matches roles by accessible description, with exact covering name and description",
        () =>
          Effect.gen(function*() {
            // aria-describedby (whitespace collapsed), aria-description, the title fallback, and a hidden element.
            const { url } = yield* fixture(() =>
              `<span id="hint">Removes   the\n draft</span><button aria-describedby="hint">Delete</button><button aria-description="Removes the file">Delete file</button><button title="Archives the draft">Archive</button><button hidden aria-description="Secret">Hidden</button><button>Plain</button>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url)
              const button = (options: Locator.RoleOptions) => page.getByRole("button", options)
              yield* button({ description: "the DRAFT" }).pipe(Expect.toHaveText(["Delete", "Archive"]))
              yield* button({ description: "removes  the draft" }).pipe(Expect.toHaveText(["Delete"]))
              yield* button({ description: "Removes the draft", exact: true }).pipe(Expect.toHaveText(["Delete"]))
              yield* button({ description: "removes the draft", exact: true }).pipe(Expect.toHaveCount(0))
              // exact covers the description even when the name is a RegExp, and the name when both are strings.
              yield* button({ name: /Delete/, description: "Removes", exact: true }).pipe(Expect.toHaveCount(0))
              yield* button({ name: "delete", description: "Removes the file", exact: true }).pipe(
                Expect.toHaveCount(0)
              )
              yield* button({ description: /^Removes the (draft|file)$/ }).pipe(
                Expect.toHaveText(["Delete", "Delete file"])
              )
              yield* button({ description: /removes/ }).pipe(Expect.toHaveCount(0))
              yield* button({ name: "Delete", description: "file" }).pipe(Expect.toHaveText(["Delete file"]))
              yield* button({ name: "Archive", description: "file" }).pipe(Expect.toHaveCount(0))
              yield* button({ description: "Secret" }).pipe(Expect.toHaveCount(0))
              yield* button({ description: "Secret", includeHidden: true }).pipe(Expect.toHaveText(["Hidden"]))
            }))
          }),
        timeout
      )

      it.effect(
        "keeps hidden accessible description fallbacks separate from the name",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<button hidden title="Tooltip"></button><table hidden><caption>Caption</caption></table>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url, { waitUntil: "load" })
              const counts = yield* Effect.all([
                page.getByRole("button", { name: "Tooltip", description: "Tooltip", includeHidden: true }).count,
                page.getByRole("table", { name: "Caption", description: "Caption", includeHidden: true }).count
              ], { concurrency: 1 })
              assert.deepStrictEqual(counts, [0, 0])
            }))
          }),
        timeout
      )

      it.effect(
        "keeps accessible description name sources separate across includeHidden modes",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() => `<button title="Tooltip"><span hidden>Hidden name</span></button>`)
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url, { waitUntil: "load" })
              const visibleName = page.getByRole("button", { name: "Tooltip", exact: true })
              const hiddenDescription = page.getByRole("button", {
                name: "Hidden name",
                description: "Tooltip",
                exact: true,
                includeHidden: true
              })
              const counts = yield* Effect.all([
                hiddenDescription.count,
                visibleName.and(hiddenDescription).count,
                hiddenDescription.and(visibleName).count
              ], { concurrency: 1 })
              assert.deepStrictEqual(counts, [1, 1, 1])
            }))
          }),
        timeout
      )

      it.effect(
        "expects accessible error messages only while the element is invalid",
        () =>
          Effect.gen(function*() {
            // aria-invalid other than absent, empty or false (any case), or failed native validation, reads
            // aria-errormessage's references, hidden ones included.
            const { url } = yield* fixture(() =>
              `<span id="required" hidden>Required</span><span id="field">field</span><input id="invalid" aria-invalid="true" aria-errormessage="required field"><input id="upper" aria-invalid="FALSE" aria-errormessage="required"><input id="blank" aria-invalid=" " aria-errormessage="required"><input id="spelling" aria-invalid="spelling" aria-errormessage="required"><input id="other" aria-invalid="yes" aria-errormessage="required"><input id="valid" aria-errormessage="required"><input id="native" type="email" aria-errormessage="field"><div id="group" role="radiogroup" aria-invalid="true" aria-errormessage="field"></div><input id="padded" aria-invalid=" false " aria-errormessage="required"><input id="native-false" required aria-invalid="false" aria-errormessage="required">`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url)
              const invalid = page.locator("#invalid")
              yield* invalid.pipe(Expect.toHaveAccessibleErrorMessage("Required field"))
              yield* Expect.toHaveAccessibleErrorMessage(invalid, "required FIELD", { ignoreCase: true })
              yield* invalid.pipe(Expect.toHaveAccessibleErrorMessage(/^Required/))
              for (const id of ["#upper", "#blank", "#valid", "#native"]) {
                yield* page.locator(id).pipe(Expect.toHaveAccessibleErrorMessage(""))
              }
              yield* page.locator("#spelling").pipe(Expect.toHaveAccessibleErrorMessage("Required"))
              yield* page.locator("#other").pipe(Expect.toHaveAccessibleErrorMessage("Required"))
              yield* page.locator("#group").pipe(Expect.toHaveAccessibleErrorMessage("field"))
              // Only an exact false, in any case, is false: a padded one is an unknown token, so invalid.
              yield* page.locator("#padded").pipe(Expect.toHaveAccessibleErrorMessage("Required"))
              yield* page.locator("#native-false").pipe(Expect.toHaveAccessibleErrorMessage("Required"))
              yield* page.locator("#valid").pipe(Expect.toHaveAccessibleErrorMessage("Required", { not: true }))
              yield* page.locator("#native").fill("not an address")
              yield* page.locator("#native").pipe(Expect.toHaveAccessibleErrorMessage("field"))
              // Read-only expectations on a page nothing changes meanwhile wait out their deadlines together
              yield* Effect.forEach(
                [
                  [page.locator("#upper"), "Required", undefined, ""],
                  [invalid, /required/, { ignoreCase: false }, "Required field"],
                  [invalid, "Required field", { not: true }, "Required field"],
                  [page.locator("input"), "", { not: true }, { matches: 9 }]
                ] as const,
                ([locator, expected, options, observed]) =>
                  Effect.gen(function*() {
                    const error = yield* locator.pipe(
                      Expect.toHaveAccessibleErrorMessage(expected, options),
                      Deadline.within("300 millis"),
                      Effect.flip
                    )
                    assert(Expect.isExpectationFailed(error), String(error))
                    assert.deepStrictEqual(
                      error.history.map((entry) => entry.value),
                      error.history.length === 0 ? [] : [observed]
                    )
                  }),
                { concurrency: "unbounded", discard: true }
              )
            }))
          }),
        timeout
      )

      it.effect(
        "expects no accessible name where the element's role prohibits naming",
        () =>
          Effect.gen(function*() {
            // Roles such as an explicit generic, paragraph and code cannot be named, so their author label is not
            // their name.
            const { url } = yield* fixture(() =>
              `<div id="generic" role="generic" aria-label="Region">Text</div><p id="paragraph" aria-labelledby="reference">Text</p><code id="code" title="Snippet">x</code><span id="reference" aria-label="Reference override">Reference text</span><p id="override" role="button" aria-label="Allowed">Ignored</p><button id="content"><strong>Confirm</strong><code>code</code></button><button id="referenced" aria-labelledby="reference">Ignored</button><label for="native"><span>Native label</span></label><input id="native">`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url)
              for (const id of ["#generic", "#paragraph", "#code"]) {
                yield* page.locator(id).pipe(Expect.toHaveAccessibleName(""))
              }
              yield* page.getByRole("generic", { name: "Region", exact: true }).pipe(Expect.toHaveCount(0))
              yield* page.getByRole("paragraph", { name: "Reference override", exact: true }).pipe(
                Expect.toHaveCount(0)
              )
              yield* page.getByRole("code", { name: "Snippet", exact: true }).pipe(Expect.toHaveCount(0))
              yield* page.getByRole("button", { name: "Allowed", exact: true }).pipe(Expect.toHaveCount(1))
              yield* page.locator("#override").pipe(Expect.toHaveAccessibleName("Allowed"))
              yield* page.getByRole("button", { name: "Confirmcode", exact: true }).pipe(Expect.toHaveCount(1))
              yield* page.locator("#content").pipe(Expect.toHaveAccessibleName("Confirmcode"))
              yield* page.getByRole("button", { name: "Reference override", exact: true }).pipe(Expect.toHaveCount(1))
              yield* page.locator("#referenced").pipe(Expect.toHaveAccessibleName("Reference override"))
              yield* page.getByRole("textbox", { name: "Native label", exact: true }).pipe(Expect.toHaveCount(1))
            }))
          }),
        timeout
      )

      it.effect(
        "expects computed CSS with exact strings, regex flags and pseudo-elements",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<style>#css { color: rgb(12, 34, 56); --label: Alpha  Beta } #css::before { content: "before" }</style><p id="css">CSS</p>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url)
              const target = page.locator("#css")
              yield* Expect.toHaveCSS(target, "color", "rgb(12, 34, 56)")
              yield* target.pipe(Expect.toHaveCSS("--label", "Alpha  Beta"))
              yield* target.pipe(Expect.toHaveCSS("--label", /^alpha  beta$/ig))
              yield* target.pipe(Expect.toHaveCSS("content", "\"before\"", { pseudo: "before" }))
              yield* target.pipe(Expect.toHaveCSS("--label", "Alpha Beta", { not: true }))
              yield* target.pipe(Expect.toHaveCSS("color", " rgb(12, 34, 56) ", { not: true }))
              const error = yield* target.pipe(
                Expect.toHaveCSS("color", "red"),
                Deadline.within("1500 millis"),
                Effect.flip
              )
              assert(Expect.isExpectationFailed(error), String(error))
              assert.deepStrictEqual(error.history.map((entry) => entry.value), ["rgb(12, 34, 56)"])
              assert.deepStrictEqual(error.last, Option.some(error.history[0]!))
            }))
          }),
        timeout
      )

      it.effect(
        "keeps the first observation of an expectation whose round's reply comes after the deadline",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() => `<p id="css" style="color: rgb(12, 34, 56)">CSS</p>`)
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url)
              const locator = page.locator("#css") as LocatorImpl
              const adapter = locator.owner.runtime.model.adapter
              const original = adapter.evaluate
              let instrumented = false
              yield* Effect.acquireRelease(
                Effect.sync(() => {
                  const evaluate: typeof original = (realm, call) => {
                    const argument = call.arguments[0]
                    if (
                      instrumented || call.functionDeclaration !== Engine.run ||
                      argument?._tag !== "Value" || argument.value.type !== "string" ||
                      (JSON.parse(argument.value.value) as Engine.Request).op !== "expect"
                    ) {
                      return original(realm, call)
                    }
                    instrumented = true
                    return original(realm, {
                      ...call,
                      functionDeclaration: `async function(request) {
                        const original = globalThis.getComputedStyle;
                        globalThis.getComputedStyle = function(...args) {
                          const result = original.apply(this, args);
                          globalThis.getComputedStyle = original;
                          setTimeout(() => {
                            const end = Date.now() + 2500;
                            while (Date.now() < end) {}
                            document.documentElement.dataset.stalled = "yes";
                          }, 50);
                          return result;
                        };
                        try { return await (${Engine.run})(request); }
                        finally { globalThis.getComputedStyle = original; }
                      }`
                    })
                  }
                  Object.assign(adapter, { evaluate })
                }),
                () =>
                  Effect.sync(() => {
                    Object.assign(adapter, { evaluate: original })
                  })
              )
              const error = yield* page.locator("#css").pipe(
                Expect.toHaveCSS("color", "red"),
                Deadline.within("1500 millis"),
                Effect.flip
              )
              assert(Expect.isExpectationFailed(error), String(error))
              assert.deepStrictEqual(error.history.map((entry) => entry.value), ["rgb(12, 34, 56)"])
              assert.strictEqual(instrumented, true)
              assert.deepStrictEqual(yield* page.locator("html").readAttribute("data-stalled"), Option.some("yes"))
            }))
          }),
        timeout
      )

      it.effect(
        "expects JavaScript properties in the page's own world with deep equality",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() => `<div id="js">JS</div><input type="checkbox" checked>`)
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url, { waitUntil: "load" })
              yield* page.evaluateInMainWorld(() => {
                Object.assign(document.getElementById("js")!, {
                  foo: { a: 1, when: new Date(0), list: [1, "two", null] },
                  empty: null,
                  keyed: new Map([[{ id: 1 }, "ready"]])
                })
              })
              const target = page.locator("#js")
              yield* target.pipe(
                Expect.toHaveJSProperty("foo", { a: 1, when: new Date(0), list: [1, "two", null] })
              )
              yield* Expect.toHaveJSProperty(target, "foo.when", new Date(0))
              yield* target.pipe(Expect.toHaveJSProperty("empty", null))
              yield* target.pipe(Expect.toHaveJSProperty("missing", undefined))
              yield* target.pipe(Expect.toHaveJSProperty("foo.a.deeper", undefined))
              yield* target.pipe(Expect.toHaveJSProperty("foo", { a: 1 }, { not: true }))
              yield* page.getByRole("checkbox").pipe(Expect.toHaveJSProperty("checked", true))
              yield* target.pipe(
                Expect.toHaveJSProperty("keyed", new Map([[{ id: 1 }, "ready"]])),
                Deadline.within("1 second")
              )
            }))
          }),
        timeout
      )

      it.effect(
        "Checks.mutation observes a DOM change made inside a JavaScript property getter",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() => `<div id="js">JS</div>`)
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url, { waitUntil: "load" })
              yield* page.evaluateInMainWorld(() => {
                const element = document.getElementById("js")!
                let reads = 0
                Object.defineProperty(element, "ready", {
                  get() {
                    if (++reads === 1) {
                      element.setAttribute("data-ready", "true")
                      return false
                    }
                    return true
                  }
                })
                Object.defineProperty(element, "reads", { get: () => reads })
              })
              yield* page.locator("#js").pipe(
                Expect.toHaveJSProperty("ready", true),
                Expect.withChecks(Expect.Checks.mutation(page)),
                Deadline.within("5 seconds")
              )
              assert.strictEqual(
                yield* page.evaluateInMainWorld(() =>
                  (document.getElementById("js") as unknown as { reads: number }).reads
                ),
                2
              )
            }))
          }),
        timeout
      )

      it.effect("retries a JavaScript property until a page timer sets it", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() =>
            `<div id="js">JS</div><script>setTimeout(() => { document.getElementById("js").ready = { at: new Date(5) } }, 300)</script>`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url)
            yield* page.locator("#js").pipe(Expect.toHaveJSProperty("ready", { at: new Date(5) }))
          }))
        }), timeout)

      it.effect(
        "fails a JavaScript property mismatch at the deadline with the received value or match count",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() => `<p id="one">One</p><p>Two</p>`)
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url, { waitUntil: "load" })
              yield* page.evaluateInMainWorld(() => {
                Object.assign(document.getElementById("one")!, { foo: { a: 1 } })
              })
              const [mismatch, negated] = yield* Effect.all([
                page.locator("#one").pipe(
                  Expect.toHaveJSProperty("foo", { a: 2 }),
                  Deadline.within("1 second"),
                  Effect.flip
                ),
                page.locator("#one").pipe(
                  Expect.toHaveJSProperty("foo", { a: 1 }, { not: true }),
                  Deadline.within("1 second"),
                  Effect.flip
                )
              ], { concurrency: "unbounded" })
              assert(Expect.isExpectationFailed(mismatch), String(mismatch))
              assert(mismatch.history.length > 0)
              for (const entry of mismatch.history) assert.deepStrictEqual(entry.value, { a: 1 })
              assert(Expect.isExpectationFailed(negated), String(negated))
              assert.deepStrictEqual(negated.last.pipe(Option.map((entry) => entry.value)), Option.some({ a: 1 }))
              // Read-only expectations on a page nothing changes meanwhile wait out their deadlines together
              yield* Effect.forEach(
                [["#missing", 0], ["p", 2]] as const,
                ([selector, matches]) =>
                  Effect.gen(function*() {
                    const error = yield* page.locator(selector).pipe(
                      Expect.toHaveJSProperty("foo", undefined, { not: true }),
                      Deadline.within("1 second"),
                      Effect.flip
                    )
                    assert(Expect.isExpectationFailed(error), String(error))
                    assert(error.history.length > 0)
                    for (const entry of error.history) assert.deepStrictEqual(entry.value, { matches })
                  }),
                { concurrency: "unbounded", discard: true }
              )
            }))
          }),
        timeout
      )

      it.effect("retries computed CSS after an initial mismatch, including negation", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() =>
            `<p id="css" style="color: red">CSS</p><button onclick="setTimeout(() => document.getElementById('css').style.color = 'blue', 300)">Change</button>`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url)
            yield* page.getByRole("button").click()
            yield* page.locator("#css").pipe(Expect.toHaveCSS("color", "rgb(255, 0, 0)", { not: true }))
            yield* page.reload()
            yield* page.getByRole("button").click()
            yield* page.locator("#css").pipe(Expect.toHaveCSS("color", "rgb(0, 0, 255)"))
          }))
        }), timeout)

      it.effect(
        "requires one CSS match even under negation and retains match-count evidence",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() => `<p>One</p><p>Two</p>`)
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url, { waitUntil: "load" })
              // Read-only expectations on a page nothing changes meanwhile wait out their deadlines together
              yield* Effect.forEach(
                [["#missing", 0], ["p", 2]] as const,
                ([selector, matches]) =>
                  Effect.gen(function*() {
                    const error = yield* page.locator(selector).pipe(
                      Expect.toHaveCSS("color", "red", { not: true }),
                      Deadline.within("1500 millis"),
                      Effect.flip
                    )
                    assert(Expect.isExpectationFailed(error), String(error))
                    for (const entry of error.history) assert.deepStrictEqual(entry.value, { matches })
                    assert.deepStrictEqual(error.last, Option.fromNullishOr(error.history.at(-1)))
                  }),
                { concurrency: "unbounded", discard: true }
              )
            }))
          }),
        timeout
      )

      it.effect(
        "expects raw classes, ordered class arrays and class changes with failure evidence",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<div id="raw" class=" foo  bar "></div><div id="ordered" class="foo bar"></div><div id="empty" class=""></div><div id="missing"></div><svg class="icon active"></svg><ul><li class="first"></li><li class="second"></li></ul>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url)
              yield* page.locator("#raw").pipe(Expect.toHaveClass(" foo  bar "))
              yield* Expect.toHaveClass(page.locator("#raw"), /^ foo  bar $/g)
              yield* page.locator("svg").pipe(Expect.toHaveClass(/icon/))
              yield* page.locator("#empty").pipe(Expect.toHaveClass(""))
              yield* page.locator("#missing").pipe(Expect.toHaveClass(""))
              yield* page.locator("li").pipe(Expect.toHaveClass(["first", /second/g]))
              yield* page.locator(".absent").pipe(Expect.toHaveClass([]))
              // Read-only expectations on a page nothing changes meanwhile wait out their deadlines together
              yield* Effect.forEach(
                [
                  ["#raw", "foo bar", " foo  bar "],
                  ["#ordered", "bar foo", "foo bar"],
                  [".absent", "", { matches: 0 }],
                  ["li", /first/, { matches: 2 }],
                  ["li", ["second", "first"], ["first", "second"]],
                  ["li", ["first"], ["first", "second"]]
                ] as const,
                ([selector, expected, observed]) =>
                  Effect.gen(function*() {
                    const error = yield* page.locator(selector).pipe(
                      Expect.toHaveClass(expected),
                      Deadline.within("500 millis"),
                      Effect.flip
                    )
                    assert(Expect.isExpectationFailed(error), String(error))
                    for (const entry of error.history) {
                      assert.deepStrictEqual(entry.value, observed)
                    }
                    assert.deepStrictEqual(error.last, Option.fromNullishOr(error.history.at(-1)))
                    assert(error.condition.startsWith("to have the class "))
                  }),
                { concurrency: "unbounded", discard: true }
              )
              yield* page.evaluateInMainWorld(() => {
                setTimeout(() => document.querySelector("#raw")!.setAttribute("class", "ready"), 100)
              })
              yield* page.locator("#raw").pipe(Expect.toHaveClass(/^ready$/g))
            }))
          }),
        timeout
      )

      it.effect(
        "expects contained classes in any order, ordered class lists and added classes with failure evidence",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<div id="raw" class=" foo  bar baz "></div><div id="missing"></div><div id="nbsp" class="foo\u00a0bar"></div><div id="ascii" class="foo bar"></div><svg class="icon active"></svg><ul><li class="first item"></li><li class="second item"></li></ul>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url)
              yield* page.locator("#raw").pipe(Expect.toContainClass("  baz\tfoo "))
              yield* Expect.toContainClass(page.locator("#missing"), "")
              yield* page.locator("svg").pipe(Expect.toContainClass("active icon"))
              // Class names split on ASCII whitespace only, as the class attribute does
              yield* page.locator("#nbsp").pipe(Expect.toContainClass("foo\u00a0bar"))
              yield* page.locator("li").pipe(Expect.toContainClass(["first", "item second"]))
              yield* page.locator(".absent").pipe(Expect.toContainClass([]))
              // Read-only expectations on a page nothing changes meanwhile wait out their deadlines together
              yield* Effect.forEach(
                [
                  ["#raw", "foo ba", " foo  bar baz "],
                  ["#nbsp", "foo", "foo\u00a0bar"],
                  ["#ascii", "foo\u00a0bar", "foo bar"],
                  ["li", "item", { matches: 2 }],
                  ["li", ["second", "first"], ["first item", "second item"]],
                  ["li", ["item"], ["first item", "second item"]]
                ] as const,
                ([selector, expected, observed]) =>
                  Effect.gen(function*() {
                    const error = yield* page.locator(selector).pipe(
                      Expect.toContainClass(expected),
                      Deadline.within("500 millis"),
                      Effect.flip
                    )
                    assert(Expect.isExpectationFailed(error), String(error))
                    for (const entry of error.history) {
                      assert.deepStrictEqual(entry.value, observed)
                    }
                    assert.deepStrictEqual(error.last, Option.fromNullishOr(error.history.at(-1)))
                    assert(error.condition.startsWith("to contain the class "))
                  }),
                { concurrency: "unbounded", discard: true }
              )
              yield* page.evaluateInMainWorld(() => {
                setTimeout(() => document.querySelector("#raw")!.classList.add("ready"), 100)
              })
              yield* page.locator("#raw").pipe(Expect.toContainClass("ready foo"))
            }))
          }),
        timeout
      )

      it.effect("expects empty values and trimmed text with typed failure evidence", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() =>
            `<input id="input"><textarea id="textarea">old text</textarea><div id="text"> \n <span> </span></div><div id="child"><img></div><div id="full"><span>content</span></div><input id="space" value=" "><div class="many"></div><div class="many"></div>`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            yield* page.evaluateInMainWorld(() => {
              document.querySelector<HTMLTextAreaElement>("#textarea")!.value = ""
            })
            for (const selector of ["#input", "#textarea", "#text", "#child"]) {
              yield* page.locator(selector).pipe(Expect.toBeEmpty)
            }
            // Read-only expectations on a page nothing changes meanwhile wait out their deadlines together
            yield* Effect.forEach(
              [
                ["#space", "not empty"],
                ["#full", "not empty"],
                [".absent", { matches: 0 }],
                [".many", { matches: 2 }]
              ] as const,
              ([selector, observed]) =>
                Effect.gen(function*() {
                  const error = yield* page.locator(selector).pipe(
                    Expect.toBeEmpty,
                    Deadline.within("500 millis"),
                    Effect.flip
                  )
                  assert(Expect.isExpectationFailed(error), String(error))
                  assert.strictEqual(error.condition, "to be empty")
                  assert.isAtLeast(error.checks.count, 1)
                  for (const entry of error.history) assert.deepStrictEqual(entry.value, observed)
                  assert.deepStrictEqual(error.last, Option.fromNullishOr(error.history.at(-1)))
                }),
              { concurrency: "unbounded", discard: true }
            )
            yield* page.evaluateInMainWorld(() => {
              setTimeout(() => {
                document.querySelector("#full")!.textContent = ""
              }, 100)
            })
            yield* page.locator("#full").pipe(Expect.toBeEmpty)
            yield* page.evaluateInMainWorld(() => {
              const input = document.querySelector<HTMLInputElement>("#space")!
              setTimeout(() => {
                input.value = ""
              }, 100)
            })
            yield* page.locator("#space").pipe(Expect.toBeEmpty)
          }))
        }), timeout)

      it.effect("expects ordered selected values with typed failure evidence", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() =>
            `<label for="colors"><span id="caption">Colors</span><button id="label-button">Other</button></label><select id="colors" multiple><option value=" R " selected>Red</option><option value="G" selected>Green</option></select><select id="empty" multiple></select><select id="single"><option>R</option></select><input id="input">`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url)
            yield* page.locator("#colors").pipe(Expect.toHaveValues([" R ", /^G$/g]))
            yield* Expect.toHaveValues(page.locator("label"), [/ R /g, "G"])
            yield* page.locator("#caption").pipe(Expect.toHaveValues([" R ", "G"]))
            yield* page.locator("#empty").pipe(Expect.toHaveValues([]))
            // Read-only expectations on a page nothing changes meanwhile wait out their deadlines together
            yield* Effect.forEach(
              [
                ["#colors", ["G", " R "], [" R ", "G"]],
                ["#colors", ["R", "G"], [" R ", "G"]],
                ["#colors", [" R "], [" R ", "G"]],
                [".absent", [], { matches: 0 }],
                ["select", [], { matches: 3 }],
                ["#single", [], "not a select element with a multiple attribute"],
                ["#input", [], "not a select element with a multiple attribute"],
                ["#label-button", [], "not a select element with a multiple attribute"]
              ] as const,
              ([selector, values, observed]) =>
                Effect.gen(function*() {
                  const error = yield* page.locator(selector).pipe(
                    Expect.toHaveValues(values),
                    Deadline.within("300 millis"),
                    Effect.flip
                  )
                  assert(Expect.isExpectationFailed(error), String(error))
                  assert.deepStrictEqual(error.last, Option.fromNullishOr(error.history.at(-1)))
                  for (const entry of error.history) assert.deepStrictEqual(entry.value, observed)
                }),
              { concurrency: "unbounded", discard: true }
            )
            yield* page.evaluateInMainWorld(() => {
              setTimeout(() => {
                const select = document.querySelector<HTMLSelectElement>("#colors")!
                for (const option of select.options) option.selected = false
              }, 100)
            })
            yield* page.locator("#colors").pipe(Expect.toHaveValues([]))
          }))
        }), timeout)

      it.effect("expects what changes later, in the page, and fails with what it saw", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() =>
            `<title>Waiting</title><p id="status">Working</p><button id="b" disabled>Go</button><input id="c" type="checkbox"><input id="v"><ul><li>a</li></ul><p id="tag">Tag</p><script>setTimeout(() => { document.getElementById('status').textContent = 'Done for now'; document.getElementById('b').disabled = false; document.getElementById('c').checked = true; document.getElementById('v').value = 'set by script'; document.getElementById('v').focus(); document.getElementById('tag').dataset.state = 'ready'; document.querySelector('ul').innerHTML = '<li>a</li><li>b</li><li>c</li>'; document.title = 'Finished' }, 300)</script>`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url)
            const status = page.locator("#status")
            yield* status.pipe(Expect.toHaveText("Done for now"))
            yield* Expect.toContainText(status, "for")
            yield* page.locator("#b").pipe(Expect.toBeEnabled)
            yield* page.locator("#c").pipe(Expect.toBeChecked)
            yield* page.locator("#v").pipe(Expect.toHaveValue("set by script"))
            yield* page.locator("#v").pipe(Expect.toBeFocused)
            yield* page.locator("#v").pipe(Expect.toBeEditable)
            yield* page.locator("#tag").pipe(Expect.toHaveAttribute("data-state", "ready"))
            yield* page.locator("#tag").pipe(Expect.toHaveAttribute("data-state"))
            yield* page.getByRole("listitem").pipe(Expect.toHaveCount(3))
            yield* page.getByRole("listitem").pipe(Expect.toHaveText(["a", "b", /c/]))
            yield* page.pipe(Expect.toHaveTitle("Finished"))
            yield* page.locator("#tag").pipe(Expect.toBeDisabled, Deadline.within("200 millis"), Effect.flip)
            const error = yield* status.pipe(Expect.toHaveText("Never"), Deadline.within("300 millis"), Effect.flip)
            assert(Expect.isExpectationFailed(error), String(error))
            assert.strictEqual(error.condition, `to have the text "Never"`)
            // A round may return after the deadline; every timely value must still be the settled text.
            assert(error.history.length <= 1)
            assert.deepStrictEqual(
              error.history.map((each) => each.value),
              error.history.length === 0 ? [] : ["Done for now"]
            )
            assert.deepStrictEqual(error.last, Option.fromNullishOr(error.history.at(-1)))
          }))
        }), timeout)

      it.effect("expects rendered text inside an iframe", () =>
        Effect.scoped(Effect.gen(function*() {
          const { url } = yield* fixture(() =>
            `<iframe srcdoc='<p>Hello <span hidden>secret </span>World</p>'></iframe>`
          )
          const page = yield* newPage
          yield* page.goto(url)
          const target = page.frame(page.locator("iframe")).locator("p")
          yield* Expect.toHaveText(target, "Hello World", { useInnerText: true })
          yield* target.pipe(Expect.toContainText(["o W"], { useInnerText: true }))
        })), timeout)

      it.effect(
        "tests a regular expression against the text as written, and a string against it collapsed",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<p id="poem">Line one\n  line   two</p><label for="field">First   name</label>` +
              `<input id="field" placeholder="Your   name"><pre id="code">a   b</pre>`
            )
            const page = yield* newPage
            yield* page.goto(url)
            const one = Expect.toHaveCount(1)
            // Queries and filters: a pattern sees line breaks and repeated spaces, a string matches across them
            yield* page.getByText(/one\n {2}line {3}two/).pipe(one)
            yield* page.getByText("one line two").pipe(one)
            yield* page.locator("p").filter({ hasText: /line {3}two/ }).pipe(one)
            yield* page.locator("p").filter({ hasNotText: /line two/ }).pipe(one)
            yield* page.getByLabel(/First {3}name/).pipe(one)
            yield* page.getByLabel("First name").pipe(one)
            yield* page.getByPlaceholder(/Your {3}name/).pipe(one)
            yield* page.getByPlaceholder("Your name", { exact: true }).pipe(one)
            // Expectations, on the text content and on the rendered text
            const poem = page.locator("#poem")
            yield* poem.pipe(Expect.toHaveText(/^Line one\n {2}line {3}two$/))
            yield* poem.pipe(Expect.toContainText(/line {3}two/))
            yield* poem.pipe(Expect.toHaveText("Line one line two"))
            yield* poem.pipe(Expect.toContainText(["one line"]))
            const code = page.locator("#code")
            yield* code.pipe(Expect.toHaveText(/^a {3}b$/, { useInnerText: true }))
            yield* code.pipe(Expect.toHaveText("a b", { useInnerText: true }))
          })),
        timeout
      )

      it.effect(
        "expects text, attributes and URLs ignoring case, rendered text, and contained lists",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<p id="greeting" data-state="Ready">Hello <span hidden>secret </span>World</p><ul><li>Apple pie</li><li>Banana</li><li>Cherry tart</li></ul>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url)
              const greeting = page.locator("#greeting")
              // Keeps the engine's install out of the timed expectations
              yield* greeting.pipe(Expect.toHaveText("Hello secret World"))
              const fails = <E>(effect: Effect.Effect<void, E>) =>
                effect.pipe(
                  Deadline.within("200 millis"),
                  Effect.flip,
                  Effect.map((error) => {
                    assert(Expect.isExpectationFailed(error), String(error))
                    return error
                  })
                )
              // Read-only expectations on a page nothing changes meanwhile wait out their deadlines together
              // A list is contained in a subsequence of the matches, in order
              const items = page.getByRole("listitem")
              const [cleared, cased, content, upper, order] = yield* Effect.all([
                fails(greeting.pipe(Expect.toHaveText(/^hello/i, { ignoreCase: false }))),
                fails(greeting.pipe(Expect.toHaveText("hello secret world"))),
                fails(greeting.pipe(Expect.toHaveText("Hello World"))),
                fails(page.pipe(Expect.toHaveURL(url.toUpperCase()))),
                fails(items.pipe(Expect.toContainText(["Cherry", "Apple"]))),
                fails(greeting.pipe(Expect.toHaveAttribute("data-state", "ready"))),
                fails(items.pipe(Expect.toContainText(["Apple", "Apple"]))),
                fails(items.pipe(Expect.toContainText([])))
              ], { concurrency: "unbounded" })
              // A string compares without case; the option sets or clears a regular expression's i flag
              yield* greeting.pipe(Expect.toHaveText("hello secret world", { ignoreCase: true }))
              yield* greeting.pipe(Expect.toHaveText(/^HELLO/, { ignoreCase: true }))
              yield* greeting.pipe(Expect.toContainText("SECRET", { ignoreCase: true }))
              assert.strictEqual(cleared.condition, "to have the text /^hello/i matching case")
              assert.strictEqual(cased.condition, `to have the text "hello secret world"`)
              // The rendered text leaves out the hidden child that the text content keeps
              yield* greeting.pipe(Expect.toHaveText("Hello World", { useInnerText: true }))
              yield* greeting.pipe(Expect.toContainText(["o W"], { useInnerText: true }))
              assert.deepStrictEqual(
                content.last.pipe(Option.map((each) => each.value)),
                Option.some("Hello secret World")
              )
              // Attribute values and URLs
              yield* greeting.pipe(Expect.toHaveAttribute("data-state", "ready", { ignoreCase: true }))
              yield* page.pipe(Expect.toHaveURL(url.toUpperCase(), { ignoreCase: true }))
              yield* Expect.toHaveURL(page, /^HTTPS?:\/\//, { ignoreCase: true })
              assert.strictEqual(upper.condition, `to have the URL ${JSON.stringify(url.toUpperCase())}`)
              yield* items.pipe(Expect.toContainText(["Apple", /tart$/]))
              yield* items.pipe(Expect.toContainText(["apple", "banana", "cherry"], { ignoreCase: true }))
              assert.strictEqual(order.condition, `to contain the text ["Cherry", "Apple"]`)
              assert.deepStrictEqual(
                order.last.pipe(Option.map((each) => each.value)),
                Option.some(["Apple pie", "Banana", "Cherry tart"])
              )
              yield* page.locator("#none").pipe(Expect.toContainText([]))
            }))
          }),
        timeout
      )

      it.effect(
        "expects a page's URL across a navigation, and anything with Expect.that",
        () =>
          Effect.gen(function*() {
            const { origin, url } = yield* fixture(() => `<a href="/orders">Orders</a>`)
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              yield* page.goto(url)
              yield* page.getByRole("link", { name: "Orders" }).click()
              yield* page.pipe(Expect.toHaveURL(`${origin}/orders`))
              yield* Expect.that(
                page.status,
                Condition.make(
                  "complete",
                  (status) => status._tag === "Open" && status.document.readiness === "complete"
                )
              )
              yield* Expect.that(
                page.getByText("/orders").count,
                Condition.make("one match", (count) => count === 1)
              )
              const error = yield* Expect.that(
                page.getByText("/orders").count,
                Condition.because(Condition.make("two matches", (count: number) => count === 2), "there are two")
              ).pipe(Deadline.within("250 millis"), Effect.flip)
              // However slow a check is, the deadline ends the expectation, not the subject
              assert(Expect.isExpectationFailed(error), String(error))
              assert.strictEqual(error.condition, "two matches, because there are two")
              assert.isAtLeast(error.checks.count, 1)
              const hung = yield* Expect.that(
                Effect.as(Effect.sleep("1 hour"), 1),
                Condition.make("one", (value: number) => value === 1)
              ).pipe(Deadline.within("100 millis"), Effect.flip)
              assert(Expect.isExpectationFailed(hung), String(hung))
              assert.deepStrictEqual(hung.history.map((each) => each.value), [{
                error: "a check was still running at the deadline"
              }])
            }))
          }),
        timeout
      )

      it.effect("types, clicks and scrolls with the keyboard and the mouse", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() =>
            `<input id="a"><input id="b"><button id="spot" style="position:absolute;left:0;top:200px;width:100px;height:50px" onclick="${
              say("'spot ' + event.detail")
            }">Spot</button><div style="height:3000px"></div>${out}<script>addEventListener('scroll', () => document.getElementById('scrolled').textContent = 'scrolled', { once: true })</script><p id="scrolled" style="position:fixed;top:0">not scrolled</p>`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            yield* page.locator("#a").focus()
            yield* page.keyboard.insertText("inserted")
            yield* page.keyboard.press("Tab")
            yield* page.keyboard.pressSequentially("typed")
            assert.strictEqual(yield* page.locator("#a").readValue, "inserted")
            assert.strictEqual(yield* page.locator("#b").readValue, "typed")
            yield* page.mouse.click({ x: 50, y: 225 }, { clickCount: 2 })
            yield* page.getByText("spot 2").pipe(Expect.toBeVisible)
            assert.deepStrictEqual(yield* page.mouse.position, { x: 50, y: 225 })
            yield* page.mouse.wheel({ x: 0, y: 500 })
            yield* page.locator("#scrolled").pipe(Expect.toHaveText("scrolled"))
            const modified = page.mouse.click({ x: 50, y: 225 }, { modifiers: ["Shift"] })
            if (!(yield* supports("input.pointerModifiers"))) {
              const error = yield* Effect.flip(modified)
              assert(Mouse.isMouseError(error) && error.reason._tag === "Unsupported", String(error))
            } else {
              yield* modified
            }
          }))
        }), timeout)

      describe("insertText", () => {
        /** Records each keyboard and input event the document sees into `window.events`, in order. */
        const logsEvents =
          `<script>window.events=[];for(const type of ["keydown","keypress","keyup","beforeinput","input"])document.addEventListener(type,e=>events.push(e.type+(e.inputType===undefined?"":":"+e.inputType+":"+e.data)),true)</script>`
        const events = (page: Page.Page) => page.evaluateInMainWorld(() => (window as any).events as Array<string>)

        it.effect(
          "inserts text with beforeinput and input and no key events",
          () =>
            Effect.scoped(Effect.gen(function*() {
              const { url } = yield* fixture(() => `<input id="field">${logsEvents}`)
              const page = yield* newPage
              yield* page.goto(url, { waitUntil: "load" })
              yield* page.locator("#field").focus()
              yield* page.keyboard.insertText("héllo 嗨")
              assert.strictEqual(yield* page.locator("#field").readValue, "héllo 嗨")
              assert.deepStrictEqual(yield* events(page), [
                "beforeinput:insertText:héllo 嗨",
                "input:insertText:héllo 嗨"
              ])
            })),
          timeout
        )

        it.effect("inserts nothing when the page cancels beforeinput", () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<input id="field"><script>document.addEventListener("beforeinput",e=>e.preventDefault())</script>`
            )
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            yield* page.locator("#field").focus()
            yield* page.keyboard.insertText("x")
            assert.strictEqual(yield* page.locator("#field").readValue, "")
          })), timeout)

        it.effect("inserts after the page cancels every keydown", () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<input id="field"><script>document.addEventListener("keydown",e=>e.preventDefault())</script>`
            )
            const page = yield* newPage
            yield* page.goto(url, { waitUntil: "load" })
            yield* page.locator("#field").focus()
            yield* page.keyboard.insertText("嗨")
            yield* page.keyboard.insertText("a")
            assert.strictEqual(yield* page.locator("#field").readValue, "嗨a")
          })), timeout)

        it.effect(
          "fills an editor that cancels beforeinput and writes the text itself",
          () =>
            Effect.scoped(Effect.gen(function*() {
              const { url } = yield* fixture(() =>
                `<div id="editor" contenteditable></div><script>document.getElementById("editor").addEventListener("beforeinput",e=>{e.preventDefault();if(e.inputType==="insertText")e.target.textContent=e.data})</script>`
              )
              const page = yield* newPage
              yield* page.goto(url, { waitUntil: "load" })
              yield* page.locator("#editor").fill("Playwright")
              assert.strictEqual(yield* page.locator("#editor").readText, "Playwright")
            })),
          timeout
        )

        for (const where of ["same-site", "cross-site"] as const) {
          it.effect(`inserts into a focused field in a ${where} frame`, () =>
            Effect.scoped(Effect.gen(function*() {
              const { crossSite, origin } = yield* site
              const inner =
                `<input id="field"><output id="keys">0</output><script>for(const type of ["keydown","keypress","keyup"])document.addEventListener(type,()=>document.getElementById("keys").textContent++,true)</script>`
              const page = yield* newPage
              yield* page.goto(
                fixtureUrl(
                  origin,
                  `<iframe src="${fixtureUrl(where === "same-site" ? origin : crossSite, inner)}"></iframe>`
                ),
                { waitUntil: "load" }
              )
              const frame = page.frame(page.locator("iframe"))
              yield* frame.locator("#field").click()
              yield* page.keyboard.insertText("嗨")
              assert.strictEqual(yield* frame.locator("#field").readValue, "嗨")
              assert.strictEqual(yield* frame.locator("#keys").readText, "0")
            })), timeout)
        }

        it.effect(
          "does not replay insertion into the parent when beforeinput removes the focused frame",
          () =>
            Effect.scoped(Effect.gen(function*() {
              const { origin } = yield* site
              const child = fixtureUrl(
                origin,
                `<input id="field"><script>
              document.addEventListener("beforeinput", () => {
                const parentDocument = parent.document;
                frameElement.remove();
                parentDocument.getElementById("other").focus();
              });
            </script>`
              )
              const page = yield* newPage
              yield* page.goto(fixtureUrl(origin, `<input id="other" value="safe"><iframe src="${child}"></iframe>`), {
                waitUntil: "load"
              })
              yield* page.frame(page.locator("iframe")).locator("#field").click()
              yield* page.keyboard.insertText("x").pipe(Deadline.within("2 seconds"), Effect.exit)
              assert.strictEqual(yield* page.locator("#other").readValue, "safe")
            })),
          timeout
        )

        it.effect(
          "finds a focused frame inside a shadow root after another frame",
          () =>
            Effect.scoped(Effect.gen(function*() {
              const { origin } = yield* site
              const child = fixtureUrl(origin, `<input id="field">`)
              const page = yield* newPage
              yield* page.goto(
                fixtureUrl(
                  origin,
                  `<iframe></iframe><div id="host"></div>
              <script>document.getElementById("host").attachShadow({mode:"open"}).innerHTML =
                ${JSON.stringify(`<iframe id="chosen" src="${child}"></iframe>`)}</script>`
                ),
                { waitUntil: "load" }
              )
              yield* page.evaluateInMainWorld(async () => {
                const frame = document.getElementById("host")!.shadowRoot!.querySelector("iframe")!
                if (!frame.contentDocument?.getElementById("field")) {
                  await new Promise<void>((resolve) => frame.addEventListener("load", () => resolve(), { once: true }))
                }
                ;(frame.contentDocument!.getElementById("field") as HTMLInputElement).focus()
              })
              yield* page.keyboard.insertText("shadow")
              assert.strictEqual(
                yield* page.evaluateInMainWorld(() => {
                  const frame = document.getElementById("host")!.shadowRoot!.querySelector("iframe")!
                  return (frame.contentDocument!.getElementById("field") as HTMLInputElement).value
                }),
                "shadow"
              )
            })),
          timeout
        )

        it.effect(
          "reaches a frame inside a declarative shadow root through a frame locator",
          () =>
            Effect.scoped(Effect.gen(function*() {
              const { origin } = yield* site
              const page = yield* newPage
              yield* page.goto(fixtureUrl(
                origin,
                `<section><template shadowrootmode="open"><iframe src="${
                  fixtureUrl(origin, "<div>hello from iframe</div>")
                }"></iframe></template></section>`
              ))
              yield* page.frame(page.locator("iframe")).locator("div").pipe(Expect.toHaveText("hello from iframe"))
            })),
          timeout
        )

        it.effect("inserts a newline as a line break and submits no form", () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<textarea id="area"></textarea><form onsubmit="event.preventDefault();document.getElementById('out').textContent='submitted'"><input id="field"></form>${out}`
            )
            const page = yield* newPage
            yield* page.goto(url)
            yield* page.locator("#area").focus()
            yield* page.keyboard.insertText("a\nb")
            assert.strictEqual(yield* page.locator("#area").readValue, "a\nb")
            yield* page.locator("#field").focus()
            yield* page.keyboard.insertText("a\nb")
            yield* page.locator("#field").fill("c\nd")
            assert.strictEqual(yield* page.locator("#out").readText, "nothing yet")
          })), timeout)

        /** A form with one input holding `old`, which says when it submits and records what `beforeinput` carried. */
        const lineBreakForm = (type: string) =>
          `<form onsubmit="event.preventDefault(); out.textContent = 'submitted'"><input id="field" type="${type}" value="old"></form>${out}<script>
            window.data = []
            document.addEventListener("beforeinput", (event) => window.data.push(event.data), true)
          </script>${logsEvents}`

        it.effect(
          "a single line break empties an input and submits no form",
          () =>
            Effect.scoped(Effect.gen(function*() {
              const page = yield* newPage
              const wrong: Array<string> = []
              for (const type of ["text", "email"]) {
                for (const action of ["fill", "insertText"] as const) {
                  const { url } = yield* fixture(() => lineBreakForm(type))
                  yield* page.goto(url, { waitUntil: "load" })
                  const field = page.locator("#field")
                  if (action === "fill") yield* field.fill("\n")
                  else {
                    yield* field.selectText()
                    yield* page.keyboard.insertText("\n")
                  }
                  const value = yield* field.readValue
                  const said = yield* page.locator("#out").readText
                  const seen = yield* events(page)
                  if (value !== "") wrong.push(`${type} ${action}: left ${value}`)
                  if (said !== "nothing yet") wrong.push(`${type} ${action}: ${said}`)
                  if (seen.some((event) => event.startsWith("key"))) wrong.push(`${type} ${action}: ${seen.join()}`)
                }
              }
              assert.deepStrictEqual(wrong, [])
            })),
          timeout
        )

        it.effect(
          "a single line break empties an input in an object or embed document and submits no form",
          (context) =>
            Effect.scoped(Effect.gen(function*() {
              if (name !== "Chromium") context.skip("Only Chromium asks what has the focus")
              const { origin } = yield* site
              const page = yield* newPage
              const source = fixtureUrl("", lineBreakForm("text"))
              const results = []
              for (const tag of ["object", "embed"]) {
                const html = tag === "object"
                  ? `<object type="text/html" data="${source}"></object>`
                  : `<embed type="text/html" src="${source}">`
                yield* page.goto(fixtureUrl(origin, html), { waitUntil: "load" })
                yield* page.evaluateInMainWorld(() => {
                  const field = frames[0]!.document.querySelector<HTMLInputElement>("#field")!
                  field.focus()
                  field.select()
                })
                yield* page.keyboard.insertText("\n")
                results.push(
                  yield* page.evaluateInMainWorld(() => {
                    const child = frames[0]!.document
                    return {
                      tag: document.activeElement?.localName,
                      value: child.querySelector<HTMLInputElement>("#field")!.value,
                      status: child.querySelector("#out")!.textContent
                    }
                  })
                )
              }
              assert.deepStrictEqual(results, [
                { tag: "object", value: "", status: "nothing yet" },
                { tag: "embed", value: "", status: "nothing yet" }
              ])
            })),
          timeout
        )

        for (const where of ["same-site", "cross-site"] as const) {
          it.effect(
            `a single line break empties an input in a ${where} frame and submits no form`,
            (context) =>
              Effect.scoped(Effect.gen(function*() {
                if (name !== "Chromium") context.skip("Only Chromium asks what has the focus")
                const { crossSite, origin } = yield* site
                const page = yield* newPage
                yield* page.goto(
                  fixtureUrl(
                    origin,
                    `<iframe src="${
                      fixtureUrl(where === "same-site" ? origin : crossSite, lineBreakForm("text"))
                    }"></iframe>`
                  ),
                  { waitUntil: "load" }
                )
                const frame = page.frame(page.locator("iframe"))
                const field = frame.locator("#field")
                yield* field.selectText()
                yield* page.keyboard.insertText("\n")
                assert.strictEqual(yield* field.readValue, "")
                assert.strictEqual(yield* frame.locator("#out").readText, "nothing yet")
              })),
            timeout
          )
        }

        for (
          const mode of ["plain", "contenteditable", "designMode", "EditContext", "plaintextOnly", "closedInClosed"]
        ) {
          it.effect(
            `a single line break submits no form from an input in a closed shadow root (${mode})`,
            (context) =>
              Effect.scoped(Effect.gen(function*() {
                if (name !== "Chromium") context.skip("Only Chromium asks what has the focus")
                const { url } = yield* fixture(() =>
                  `<div id="host"></div>${out}<script>
                if ("${mode}" === "EditContext") host.editContext = new EditContext()
                if ("${mode}" === "contenteditable") host.contentEditable = "true"
                if ("${mode}" === "designMode") document.designMode = "on"
                if ("${mode}" === "plaintextOnly") host.contentEditable = "plaintext-only"
                let root = host.attachShadow({ mode: "closed" })
                if ("${mode}" === "closedInClosed") {
                  const inner = root.appendChild(document.createElement("div"))
                  root = inner.attachShadow({ mode: "closed" })
                }
                root.innerHTML = '<form><input value="old"></form>'
                root.querySelector("form").addEventListener("submit", (event) => {
                  event.preventDefault()
                  ${say("'submitted'")}
                })
                const input = root.querySelector("input")
                input.focus()
                input.select()
                window.value = () => input.value
              </script>`
                )
                const page = yield* newPage
                yield* page.goto(url, { waitUntil: "load" })
                yield* page.keyboard.insertText("\n")
                const value = yield* page.evaluateInMainWorld(() => (window as any).value() as string)
                const status = yield* page.locator("#out").readText
                assert.deepStrictEqual({ value, status }, { value: "", status: "nothing yet" })
              })),
            timeout
          )
        }

        it.effect(
          "a textarea and editable content take a single line break as itself",
          () =>
            Effect.scoped(Effect.gen(function*() {
              const fields = {
                textarea: `<textarea id="field">old</textarea>`,
                contenteditable: `<div id="field" contenteditable>old</div>`,
                plaintextOnly: `<div id="field" contenteditable="plaintext-only">old</div>`,
                designMode: `<p id="field" tabindex="0">old</p><script>document.designMode = "on"</script>`
              }
              const page = yield* newPage
              const wrong: Array<string> = []
              for (const [kind, html] of Object.entries(fields)) {
                // Both decide by one rule, so `fill` is sampled
                const filled = kind === "textarea" || kind === "contenteditable"
                for (const action of filled ? ["fill", "insertText"] as const : ["insertText"] as const) {
                  // Firefox cannot focus an element in a top-level design-mode document
                  if (kind === "designMode" && name === "Firefox") continue
                  const { url } = yield* fixture(() =>
                    `${html}<script>
                    window.data = []
                    document.addEventListener("beforeinput", (event) => window.data.push(event.data), true)
                  </script>`
                  )
                  yield* page.goto(url, { waitUntil: "load" })
                  const field = page.locator("#field")
                  if (action === "fill") yield* field.fill("\n")
                  else {
                    yield* field.selectText()
                    yield* page.keyboard.insertText("\n")
                  }
                  const left = yield* page.evaluateInMainWorld(() => {
                    const element = document.getElementById("field")!
                    return {
                      text: element instanceof HTMLTextAreaElement ? element.value : element.innerHTML,
                      data: (window as any).data as Array<string | null>
                    }
                  })
                  if (left.text.includes("old") || !/\n|<br>/.test(left.text)) {
                    wrong.push(`${kind} ${action}: left ${JSON.stringify(left.text)}`)
                  }
                  if (name === "Chromium" && left.data[0] !== "\n") {
                    wrong.push(`${kind} ${action}: data ${JSON.stringify(left.data)}`)
                  }
                }
              }
              assert.deepStrictEqual(wrong, [])
            })),
          timeout
        )

        it.effect(
          "a caret in a plaintext-only span of a rich editor takes a single line break as itself",
          (context) =>
            Effect.scoped(Effect.gen(function*() {
              if (name !== "Chromium") context.skip("Only Chromium asks what has the focus")
              const { url } = yield* fixture(() =>
                `<div id="editor" contenteditable><span contenteditable="plaintext-only">old</span></div><script>
                window.data = []
                editor.addEventListener("beforeinput", (event) => window.data.push(event.data))
                editor.focus()
                getSelection().collapse(editor.firstChild.firstChild, 1)
              </script>`
              )
              const page = yield* newPage
              yield* page.goto(url, { waitUntil: "load" })
              yield* page.keyboard.insertText("\n")
              assert.deepStrictEqual(yield* page.evaluateInMainWorld(() => (window as any).data), ["\n"])
            })),
          timeout
        )

        it.effect(
          "editable content in an open shadow root takes a single line break as itself",
          (context) =>
            Effect.scoped(Effect.gen(function*() {
              if (name !== "Chromium") context.skip("Only Chromium asks what has the focus")
              const { url } = yield* fixture(() =>
                `<div id="host"></div><script>
                window.data = []
                const root = host.attachShadow({ mode: "open" })
                root.innerHTML = "<div contenteditable>old</div>"
                const editor = root.firstChild
                editor.addEventListener("beforeinput", (event) => window.data.push(event.data))
                editor.focus()
              </script>`
              )
              const page = yield* newPage
              yield* page.goto(url, { waitUntil: "load" })
              yield* page.keyboard.insertText("\n")
              assert.deepStrictEqual(yield* page.evaluateInMainWorld(() => (window as any).data), ["\n"])
            })),
          timeout
        )

        it.effect(
          "an element with an EditContext takes a single line break as itself",
          (context) =>
            Effect.scoped(Effect.gen(function*() {
              if (name !== "Chromium") context.skip("Only Chromium has EditContext")
              const { url } = yield* fixture(() =>
                `<div id="field" tabindex="0">old</div><script>
                window.data = []
                const editContext = new EditContext()
                field.editContext = editContext
                editContext.addEventListener("textupdate", (event) => window.data.push(event.text))
                field.focus()
              </script>`
              )
              const page = yield* newPage
              yield* page.goto(url, { waitUntil: "load" })
              yield* page.keyboard.insertText("\n")
              assert.deepStrictEqual(yield* page.evaluateInMainWorld(() => (window as any).data), ["\n"])
            })),
          timeout
        )

        it.effect(
          "fill with a line break judges an input's insertion as any other",
          (context) =>
            Effect.scoped(Effect.gen(function*() {
              if (name !== "Chromium") context.skip("Only Chromium is sent other text for it")
              const page = yield* newPage
              const locked = yield* fixture(() => `<input id="field" value="old" onbeforeinput="this.readOnly = true">`)
              yield* page.goto(locked.url, { waitUntil: "load" })
              const field = page.locator("#field")
              const failure = yield* field.fill("\n").pipe(Effect.flip)
              assert(isUninserted(failure), String(failure))
              assert.strictEqual(yield* field.readValue, "old")

              const canceled = yield* fixture(() =>
                `<input id="field" value="old" onbeforeinput="event.preventDefault(); this.readOnly = true">`
              )
              yield* page.goto(canceled.url, { waitUntil: "load" })
              yield* field.fill("\n")
              assert.strictEqual(yield* field.readValue, "old")
            })),
          timeout
        )

        it.effect(
          "inserts the same when the page replaces document.execCommand",
          () =>
            Effect.scoped(Effect.gen(function*() {
              const { url } = yield* fixture(() =>
                `<input id="field"><script>document.execCommand=function(){document.getElementById("field").value="replaced";return true}</script>`
              )
              const page = yield* newPage
              yield* page.goto(url, { waitUntil: "load" })
              yield* page.locator("#field").focus()
              yield* page.keyboard.insertText("x")
              assert.strictEqual(yield* page.locator("#field").readValue, "x")
            })),
          timeout
        )
      })

      it.effect("acts on a page after another opens in its context", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() => `<button onclick="${say("'clicked'")}">Click me</button>${out}`)
          yield* Effect.scoped(Effect.gen(function*() {
            const first = yield* newPage
            yield* first.goto(url)
            const second = yield* first.context.newPage
            yield* second.goto(url)
            // Each page is a window of its own, which keeps rendering behind another: a tab behind another
            // rendered about once a second in Firefox (QUIRKS.md, Q71)
            yield* first.getByRole("button", { name: "Click me" }).click().pipe(Deadline.within("5 seconds"))
            yield* first.getByText("clicked", { exact: true }).pipe(Expect.toBeVisible)
          }))
        }), timeout)

      it.effect(
        "a key press whose dispatch fails records the key's release, and the next gesture sends it first",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() => `<input id="field">`)
            const page = yield* newPage
            yield* page.goto(url)
            const target = page.locator("#field")
            assert(target instanceof LocatorImpl)
            const adapter = target.owner.runtime.model.adapter
            const original = adapter.dispatchInput
            const sent: Array<ReadonlyArray<string>> = []
            let failed = false
            const dispatchInput: typeof original = Effect.fnUntraced(function*(...args: Parameters<typeof original>) {
              sent.push(args[1].map((event) => event._tag === "Key" ? event.type : event._tag))
              if (!failed && args[1].some((event) => event._tag === "Key")) {
                failed = true
                // The keydown alone reaches the page, so its release is owed
                const [page, events, ...rest] = args
                yield* original(page, [events[0]!], ...rest)
                return yield* Effect.fail(
                  new Adapter.AdapterError({
                    reason: new Reason.BackendFailure({ kind: "Rejected", method: "input", hint: "test rejection" })
                  })
                )
              }
              yield* original(...args)
            })
            yield* Effect.acquireUseRelease(
              Effect.sync(() => Object.assign(adapter, { dispatchInput })),
              () =>
                page.keyboard.press("a").pipe(Effect.exit, Effect.map((exit) => assert.isTrue(Exit.isFailure(exit)))),
              () => Effect.sync(() => Object.assign(adapter, { dispatchInput: original }))
            )
            const state = target.owner.page.inputState
            assert.strictEqual(state.keys.length, 0)
            assert.isTrue(Option.isSome(state.broken))
            const before = sent.length
            yield* Effect.acquireUseRelease(
              Effect.sync(() => Object.assign(adapter, { dispatchInput })),
              () => page.keyboard.press("b"),
              () => Effect.sync(() => Object.assign(adapter, { dispatchInput: original }))
            )
            assert.deepStrictEqual(sent.slice(before)[0], ["up"])
            assert.deepStrictEqual(sent.slice(before)[1], ["down", "up"])
            assert.isTrue(Option.isNone(state.broken))
          })),
        timeout
      )

      for (const gesture of ["locator click", "coordinate click"] as const) {
        it.effect(
          `an interrupted ${gesture} records the press before allowing another gesture`,
          () =>
            Effect.scoped(Effect.gen(function*() {
              const { url } = yield* fixture(() => `<button id="go" style="margin:40px">Go</button>`)
              const page = yield* newPage
              yield* page.goto(url, { waitUntil: "load" })
              const target = page.locator("#go")
              assert(target instanceof LocatorImpl)
              const adapter = target.owner.runtime.model.adapter
              const original = adapter.dispatchInput
              const pressed = yield* Deferred.make<void>()
              const sent: Array<ReadonlyArray<string>> = []
              let first = true
              const dispatchInput: typeof original = Effect.fnUntraced(function*(...args: Parameters<typeof original>) {
                sent.push(args[1].map((event) => event._tag === "Mouse" ? event.type : event._tag))
                if (!first) return yield* original(...args)
                first = false
                const down = args[1].findIndex((event) => event._tag === "Mouse" && event.type === "down")
                yield* original(args[0], args[1].slice(0, down + 1), args[2])
                yield* Deferred.succeed(pressed, undefined)
                return yield* Effect.never
              })
              const box = Option.getOrThrow(yield* target.boundingBox)
              const click = gesture === "locator click"
                ? target.click()
                : page.mouse.click({ x: box.x + 5, y: box.y + 5 })
              yield* Effect.acquireUseRelease(
                Effect.sync(() => Object.assign(adapter, { dispatchInput })),
                () =>
                  Effect.gen(function*() {
                    const fiber = yield* click.pipe(Effect.forkScoped)
                    yield* Deferred.await(pressed).pipe(Effect.timeout("5 seconds"))
                    yield* Fiber.interrupt(fiber)
                    const state = target.owner.page.inputState
                    assert.isTrue(
                      Option.isSome(state.broken),
                      "an interrupted dispatch must retain its uncertain release"
                    )
                    yield* page.mouse.click({ x: 5, y: 5 })
                    assert.deepStrictEqual(sent[1], ["up"])
                    assert.deepStrictEqual(sent[2], ["move", "down", "up"])
                  }),
                () => Effect.sync(() => Object.assign(adapter, { dispatchInput: original }))
              )
            })),
          timeout
        )
      }

      for (const gesture of ["locator click", "coordinate click"] as const) {
        it.effect(
          `a ${gesture} whose release fails records the release as uncertain, and the next gesture sends it first`,
          () =>
            Effect.gen(function*() {
              const { url } = yield* fixture(() =>
                `<button id="go" style="margin:40px">Go</button>${out}${recordsClick}`
              )
              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* newPage
                yield* page.goto(url)
                const target = page.locator("#go")
                assert(target instanceof LocatorImpl)
                const adapter = target.owner.runtime.model.adapter
                const original = adapter.dispatchInput
                const sent: Array<ReadonlyArray<string>> = []
                let failed = false
                let recoveryOperation: InternalOperation.Record | undefined
                const dispatchInput: typeof original = Effect.fnUntraced(
                  function*(...args: Parameters<typeof original>) {
                    const events = args[1]
                    if (events.length === 1 && events[0]?._tag === "Mouse" && events[0].type === "up") {
                      recoveryOperation = yield* InternalOperation.record
                    }
                    sent.push(events.map((event) => event._tag === "Mouse" ? event.type : event._tag))
                    yield* original(...args)
                    // The release reaches the browser, but its reply is rejected: Strider can't know it landed
                    if (!failed && events.some((event) => event._tag === "Mouse" && event.type === "up")) {
                      failed = true
                      return yield* Effect.fail(
                        new Adapter.AdapterError({
                          reason: new Reason.BackendFailure({
                            kind: "Rejected",
                            method: "input",
                            hint: "test rejection of the release's reply"
                          })
                        })
                      )
                    }
                  }
                )
                const click = gesture === "locator click"
                  ? target.click()
                  : Effect.flatMap(
                    target.boundingBox,
                    (box) => page.mouse.click({ x: Option.getOrThrow(box).x + 5, y: Option.getOrThrow(box).y + 5 })
                  )
                yield* Effect.acquireUseRelease(
                  Effect.sync(() => Object.assign(adapter, { dispatchInput })),
                  () => click.pipe(Effect.exit, Effect.map((exit) => assert.isTrue(Exit.isFailure(exit)))),
                  () => Effect.sync(() => Object.assign(adapter, { dispatchInput: original }))
                )
                assert.isTrue(failed)
                const state = target.owner.page.inputState
                // The release is uncertain, which is not a button observed held
                assert.strictEqual(state.buttons.size, 0)
                assert.isTrue(Option.isSome(state.broken), "the failed release is recorded in inputState.broken")
                const before = sent.length
                yield* Effect.acquireUseRelease(
                  Effect.sync(() => Object.assign(adapter, { dispatchInput })),
                  () => page.mouse.click({ x: 5, y: 5 }),
                  () => Effect.sync(() => Object.assign(adapter, { dispatchInput: original }))
                )
                const next = sent.slice(before)
                assert.deepStrictEqual(next[0], ["up"], "the recovery release is sent before the next gesture")
                assert.deepStrictEqual(next[1], ["move", "down", "up"])
                assert.isDefined(recoveryOperation)
                assert.strictEqual(recoveryOperation!.name, "Mouse.click")
                assert.strictEqual(recoveryOperation!.diagnostics().cleanup._tag, "Completed")
                assert.isTrue(Option.isNone(state.broken))
              }))
            }),
          timeout
        )
      }

      // Firefox and stock WebKit refuse a pointer move to a point outside the viewport; Chromium takes it
      const recordsInput =
        `<script>window.events = [];for (const type of ['mousedown', 'mouseup', 'click', 'keydown']) ` +
        `addEventListener(type, (event) => events.push(type === 'keydown' ? type + ' ' + event.key : type + ' ' + event.target.id), true)</script>`
      const inputEvents = (page: Page.Page) =>
        page.evaluateInMainWorld(() => (globalThis as unknown as { events: Array<string> }).events)
      const clickEvents = ["mousedown go", "mouseup go", "click go"]

      it.effect(
        "preserves modifier sides after a double click outside the viewport lifts a held Shift",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<script>window.events = [];for (const type of ['keydown', 'keyup']) ` +
              `addEventListener(type, event => events.push(type + ' ' + event.code))</script>`
            )
            const page = yield* newPage
            yield* page.emulate({ viewport: { width: 500, height: 500 } })
            yield* page.goto(url, { waitUntil: "load" })
            const left = yield* page.keyboard.hold("ShiftLeft")
            yield* page.mouse.click({ x: 800, y: 800 }, { clickCount: 2, modifiers: [] }).pipe(Effect.result)
            yield* left.release
            yield* Effect.scoped(page.keyboard.hold("ShiftRight"))
            assert.deepStrictEqual(yield* inputEvents(page), [
              "keydown ShiftLeft",
              "keyup ShiftLeft",
              "keydown ShiftLeft",
              "keyup ShiftLeft",
              "keydown ShiftRight",
              "keyup ShiftRight"
            ])
          })),
        timeout
      )

      if (name === "WebKit") {
        it.effect(
          "closing a hold outside the viewport survives the page serializing arrays as objects",
          () =>
            Effect.scoped(Effect.gen(function*() {
              const { url } = yield* fixture(() =>
                recordsInput +
                `<script>addEventListener("serialize", () => { Array.prototype.toJSON = function() { return {...this} } })</script>`
              )
              const page = yield* newPage
              yield* page.emulate({ viewport: { width: 700, height: 700 } })
              yield* page.goto(url, { waitUntil: "load" })
              yield* page.mouse.move({ x: 600, y: 600 })
              // Keep the smaller viewport in force until after the button's scope closes.
              const outer = yield* Effect.scope
              yield* Effect.scoped(Effect.gen(function*() {
                yield* page.mouse.hold("left")
                yield* page.emulate({ viewport: { width: 500, height: 500 } }).pipe(Scope.provide(outer))
                yield* page.evaluateInMainWorld(() => {
                  window.dispatchEvent(new Event("serialize"))
                })
              }))
              yield* page.evaluateInMainWorld(() => {
                Reflect.deleteProperty(Array.prototype, "toJSON")
              })
              yield* page.keyboard.press("a")
              assert.deepStrictEqual(
                (yield* inputEvents(page)).map((event) => event.split(" ")[0]).filter((type) => type !== "click"),
                ["mousedown", "mouseup", "keydown"]
              )
            })),
          timeout
        )

        it.effect(
          "bounds a held button's release while a dialog waits for its decision",
          () =>
            Effect.scoped(Effect.gen(function*() {
              const { url } = yield* fixture(() => recordsInput)
              const page = yield* newPage
              yield* page.goto(url, { waitUntil: "load" })
              yield* page.mouse.move({ x: 100, y: 100 })
              const held = yield* page.mouse.hold("left")
              const shown = yield* Deferred.make<void>()
              const decide = yield* Deferred.make<void>()
              yield* Dialog.handle(page, (dialog) =>
                Deferred.succeed(shown, undefined).pipe(
                  Effect.andThen(Deferred.await(decide)),
                  Effect.andThen(Dialog.dismissAll(dialog))
                ))
              const alerting = yield* page.evaluateInMainWorld(() => alert("Wait")).pipe(Effect.forkScoped)
              yield* Deferred.await(shown)
              const release = yield* held.release.pipe(
                Protocol.withCommandTimeout("300 millis"),
                Deadline.withDefaultBudget("300 millis"),
                Effect.forkScoped
              )
              const completed = yield* Fiber.join(release).pipe(
                BrowserClock.timeoutOption(1200),
                Effect.ensuring(Deferred.succeed(decide, undefined))
              )
              yield* Fiber.join(alerting)
              yield* Fiber.join(release)
              yield* page.keyboard.press("a")
              // The browser drops the mouseup sent under the dialog, and Strider, which it accepted it from, sends no
              // other
              assert.deepStrictEqual(
                (yield* inputEvents(page)).map((event) => event.split(" ")[0]).filter((type) => type !== "click"),
                ["mousedown", "keydown"]
              )
              assert.isTrue(Option.isSome(completed), "the release waited for the dialog handler beyond its budget")
            })),
          timeout
        )

        it.effect(
          "bounds a release outside the viewport while a dialog waits for its decision",
          () =>
            Effect.scoped(Effect.gen(function*() {
              const { url } = yield* fixture(() => recordsInput)
              const page = yield* newPage
              yield* page.emulate({ viewport: { width: 700, height: 700 } })
              yield* page.goto(url, { waitUntil: "load" })
              yield* page.mouse.move({ x: 600, y: 600 })
              const held = yield* page.mouse.hold("left")
              yield* page.emulate({ viewport: { width: 500, height: 500 } })
              const shown = yield* Deferred.make<void>()
              const decide = yield* Deferred.make<void>()
              yield* Dialog.handle(page, (dialog) =>
                Deferred.succeed(shown, undefined).pipe(
                  Effect.andThen(Deferred.await(decide)),
                  Effect.andThen(Dialog.dismissAll(dialog))
                ))
              const alerting = yield* page.evaluateInMainWorld(() => alert("Wait")).pipe(Effect.forkScoped)
              yield* Deferred.await(shown)
              const release = yield* held.release.pipe(
                Protocol.withCommandTimeout("300 millis"),
                Deadline.withDefaultBudget("300 millis"),
                Effect.forkScoped
              )
              const completed = yield* Fiber.join(release).pipe(
                BrowserClock.timeoutOption(1200),
                Effect.ensuring(Deferred.succeed(decide, undefined))
              )
              yield* Fiber.join(alerting)
              yield* Fiber.join(release)
              yield* page.keyboard.press("a")
              assert.deepStrictEqual(
                (yield* inputEvents(page)).map((event) => event.split(" ")[0]).filter((type) => type !== "click"),
                ["mousedown", "mouseup", "keydown"]
              )
              assert.isTrue(Option.isSome(completed), "the release waited for the dialog handler beyond its budget")
            })),
          timeout
        )
      }

      // Chromium takes the gesture and the page's root receives it, which is forgotten here; a refused one leaves
      // the record as it is, so whatever it or its release sends the page shows up below
      const outsideViewport = <E>(page: Page.Page, gesture: Effect.Effect<void, E>) =>
        gesture.pipe(
          Effect.exit,
          Effect.tap((exit) =>
            Exit.isSuccess(exit)
              ? page.evaluateInMainWorld(() => {
                ;(globalThis as unknown as { events: Array<string> }).events.length = 0
              })
              : Effect.void
          )
        )

      it.effect(
        "clicks and types after a locator click refused outside the viewport",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<button id="go" style="position:absolute;top:1500px">Go</button>${recordsInput}`
            )
            const page = yield* newPage
            yield* page.emulate({ viewport: { width: 500, height: 500 } })
            yield* page.goto(url, { waitUntil: "load" })
            const button = page.locator("#go")
            const unchecked = {
              visible: false,
              stable: false,
              enabled: false,
              notInert: false,
              receivesPointer: false,
              rendered: false
            }
            yield* outsideViewport(
              page,
              button.click({ position: { x: 3, y: 3 }, checks: { ...unchecked, inViewport: false } })
            )
            yield* button.click({ checks: unchecked })
            yield* page.keyboard.press("a")
            assert.deepStrictEqual(yield* inputEvents(page), [...clickEvents, "keydown a"])
          })),
        timeout
      )

      it.effect(
        "types and clicks after a coordinate click refused outside the viewport",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() => `<button id="go" style="margin:40px">Go</button>${recordsInput}`)
            const page = yield* newPage
            yield* page.emulate({ viewport: { width: 500, height: 500 } })
            yield* page.goto(url, { waitUntil: "load" })
            yield* outsideViewport(page, page.mouse.click({ x: 600, y: 600 }))
            yield* page.keyboard.press("a")
            yield* page.locator("#go").click()
            assert.deepStrictEqual(yield* inputEvents(page), ["keydown a", ...clickEvents])
          })),
        timeout
      )

      // A page that overflows has scrollbars at the edge of its viewport, and the release must still reach the page
      for (
        const [when, overflow] of [["", ""], [
          " of a page that overflows",
          `<div style="width:2000px;height:2000px"></div>`
        ]]
      ) {
        it.effect(
          `releases a button held while the viewport shrinks past the pointer, outside the viewport${when}`,
          () =>
            Effect.scoped(Effect.gen(function*() {
              const { url } = yield* fixture(() =>
                `<button id="go" style="margin:40px">Go</button>${overflow}${recordsInput}`
              )
              const page = yield* newPage
              yield* page.emulate({ viewport: { width: 700, height: 700 } })
              yield* page.goto(url, { waitUntil: "load" })
              yield* page.mouse.move({ x: 600, y: 600 })
              const held = yield* page.mouse.hold("left")
              yield* page.emulate({ viewport: { width: 500, height: 500 } })
              yield* held.release
              const released = yield* inputEvents(page)
              assert.deepStrictEqual(
                released.map((event) => event.split(" ")[0]).filter((type) => type !== "click"),
                ["mousedown", "mouseup"],
                String(released)
              )
              yield* page.locator("#go").click()
              yield* page.keyboard.press("a")
              const events = yield* inputEvents(page)
              assert.deepStrictEqual(events.slice(released.length), [...clickEvents, "keydown a"], String(events))
            })),
          timeout
        )
      }

      it.effect(
        "scrolls by the next wheel alone after one refused outside the viewport",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<p id="wheeled"></p><script>window.events = [];addEventListener('wheel', event => {` +
              `events.push('wheel ' + event.deltaY); wheeled.textContent = events.join() })</script>`
            )
            const page = yield* newPage
            yield* page.emulate({ viewport: { width: 700, height: 700 } })
            yield* page.goto(url, { waitUntil: "load" })
            yield* page.mouse.move({ x: 600, y: 600 })
            yield* page.emulate({ viewport: { width: 500, height: 500 } })
            yield* outsideViewport(page, page.mouse.wheel({ x: 0, y: 300 }))
            yield* page.mouse.move({ x: 100, y: 100 })
            yield* page.mouse.wheel({ x: 0, y: 100 })
            // A wheel event may reach the page after its input returns
            yield* page.locator("#wheeled").pipe(Expect.toHaveText(/^wheel/))
            assert.deepStrictEqual(yield* inputEvents(page), ["wheel 100"])
          })),
        timeout
      )

      it.effect(
        "releases a page's held button at that page's pointer after another page moves",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<script>window.events = [];addEventListener('mouseup', event => ` +
              `events.push('mouseup ' + event.clientX + ',' + event.clientY))</script>`
            )
            const first = yield* newPage
            yield* first.goto(url, { waitUntil: "load" })
            const second = yield* newPage
            yield* second.goto(url, { waitUntil: "load" })
            yield* first.mouse.move({ x: 100, y: 100 })
            yield* Effect.scoped(Effect.gen(function*() {
              yield* first.mouse.hold("left")
              yield* second.mouse.move({ x: 300, y: 250 })
            }))
            yield* Effect.scoped(second.mouse.hold("left"))
            assert.deepStrictEqual(yield* inputEvents(first), ["mouseup 100,100"])
            assert.deepStrictEqual(yield* inputEvents(second), ["mouseup 300,250"])
          })),
        timeout
      )

      // Stock WebKit's pages in one context are one browser process's, but each page's wheel is its own.
      if (name === "WebKit") {
        it.effect(
          "keeps another page's wheel distances when a concurrent wheel is refused outside the viewport",
          () =>
            Effect.scoped(Effect.gen(function*() {
              const { url } = yield* fixture(() =>
                `<p id="wheeled"></p><script>window.events = [];addEventListener('wheel', event => {` +
                `events.push('wheel ' + event.deltaY); wheeled.textContent = events.join() })</script>`
              )
              const first = yield* newPage
              yield* first.emulate({ viewport: { width: 700, height: 700 } })
              yield* first.goto(url, { waitUntil: "load" })
              yield* first.mouse.move({ x: 600, y: 600 })
              yield* first.emulate({ viewport: { width: 500, height: 500 } })
              const second = yield* newPage
              yield* second.goto(url, { waitUntil: "load" })
              yield* second.mouse.move({ x: 100, y: 100 })
              const [refused] = yield* Effect.all([
                first.mouse.wheel({ x: 0, y: 300 }).pipe(Effect.flip),
                second.mouse.wheel({ x: 0, y: 100 })
              ], { concurrency: 2 })
              assert.include(refused.message, "TargetOutOfBounds")
              const wheeled = second.locator("#wheeled")
              yield* wheeled.pipe(Expect.toHaveText(/^wheel/))
              yield* second.mouse.wheel({ x: 0, y: 50 })
              yield* wheeled.pipe(Expect.toHaveText(/,/))
              assert.deepStrictEqual(yield* inputEvents(second), ["wheel 100", "wheel 50"])
            })),
          timeout
        )
      }

      it.effect(
        "clicks after a hold refused because the viewport shrank past the pointer, outside the viewport",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() => `<button id="go" style="margin:40px">Go</button>${recordsInput}`)
            const page = yield* newPage
            yield* page.emulate({ viewport: { width: 700, height: 700 } })
            yield* page.goto(url, { waitUntil: "load" })
            yield* page.mouse.move({ x: 600, y: 600 })
            yield* page.emulate({ viewport: { width: 500, height: 500 } })
            yield* outsideViewport(page, Effect.scoped(page.mouse.hold("left")))
            yield* page.locator("#go").click()
            yield* page.keyboard.press("a")
            assert.deepStrictEqual(yield* inputEvents(page), [...clickEvents, "keydown a"])
          })),
        timeout
      )
    })
  })
