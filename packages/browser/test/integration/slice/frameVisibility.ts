/**
 * Visibility and inertness inside a frame: an element is hidden when the iframe that embeds its document is, whatever
 * the element's own document computes, and inert to an action when that iframe is inert or outside the topmost modal
 * dialog, same-origin or cross-site.
 */
import { assert } from "@effect/vitest"
import { AriaPattern, Deadline, Expect, Locator } from "@usestrider/browser"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import * as BrowserClock from "../../../src/internal/browserClock.ts"
import * as Engine from "../../../src/internal/engine.ts"
import { LocatorImpl } from "../../../src/internal/locator.ts"
import { site } from "../adapter/harness.ts"
import { focusesInInertFrame } from "./capabilities.ts"
import type * as SharedContext from "./sharedContext.ts"
import { newPage } from "./sharedContext.ts"

/** The last reason an action that timed out saw, as its history records it. */
const lastReason = (error: unknown) => {
  assert(Deadline.isTimeout(error), String(error))
  const reason = error.history.at(-1)?.value as { _tag: string; by?: string; dialog?: string } | undefined
  assert(reason !== undefined, "the history holds no reason")
  return reason
}

const fixtureUrl = (origin: string, html: string) => `${origin}/fixture?html=${encodeURIComponent(html)}`

/** A button that counts its clicks into `#count`. */
const counter = (label: string) =>
  `<h1>${label}</h1><button onclick="count.textContent = String(Number(count.textContent) + 1)">Add</button><span id="count">0</span>`

export const frameVisibility = <R>(
  backend: keyof typeof focusesInInertFrame,
  it: ReturnType<typeof SharedContext.guard<R>>
) => {
  it.effect("treats a hidden iframe's content as hidden, cross-site too, unless the iframe is visible again", () =>
    Effect.gen(function*() {
      const { crossSite, origin } = yield* site
      const page = yield* newPage
      yield* page.goto(
        fixtureUrl(
          origin,
          `<iframe id="same" style="visibility:hidden" src="${fixtureUrl(origin, counter("Same"))}"></iframe>
<iframe id="cross" style="visibility:hidden" src="${fixtureUrl(crossSite, counter("Cross"))}"></iframe>
<div style="visibility:hidden"><iframe id="shown" style="visibility:visible" src="${
            fixtureUrl(origin, counter("Shown"))
          }"></iframe></div>`
        ),
        { waitUntil: "load" }
      )
      for (const id of ["same", "cross"]) {
        const add = page.frame(page.locator(`#${id}`)).getByRole("button", { name: "Add" })
        assert.isFalse(yield* add.isVisible, id)
        yield* add.pipe(Expect.toBeHidden, Deadline.within("1 second"))
      }
      // The iframe's own visibility:visible overrides the hidden it inherits
      const shown = page.frame(page.locator("#shown")).getByRole("button", { name: "Add" })
      assert.isTrue(yield* shown.isVisible)
      yield* shown.pipe(Expect.toBeVisible, Deadline.within("1 second"))
    }).pipe(Effect.scoped))

  it.effect("hides a boxless iframe's content from role queries and aria snapshots, cross-site too", () =>
    Effect.gen(function*() {
      const { crossSite, origin } = yield* site
      const page = yield* newPage
      const button = `<button aria-describedby="d">b</button><p id="d">d</p>
<input aria-invalid="true" aria-errormessage="error"><p id="error">Required <span hidden>field</span></p>`
      const iframe = (id: string, attributes: string, src: string) =>
        `<iframe id="${id}" ${attributes} src="${src}"></iframe>`
      yield* page.goto(
        fixtureUrl(
          origin,
          [
            iframe("same", `style="display:none"`, fixtureUrl(origin, button)),
            iframe("cross", `style="display:none"`, fixtureUrl(crossSite, button)),
            iframe(
              "outer",
              `style="display:none"`,
              fixtureUrl(origin, iframe("inner", "", fixtureUrl(origin, button)))
            ),
            iframe("invisible", `style="visibility:hidden"`, fixtureUrl(crossSite, button)),
            iframe("aria", `aria-hidden="true"`, fixtureUrl(crossSite, button)),
            iframe("inert", "inert", fixtureUrl(crossSite, button))
          ].join("")
        ),
        { waitUntil: "load" }
      )
      const framed = (id: string) => page.frame(page.locator(`#${id}`))
      // A CSS locator finds the button either way, and reads no name or description from a boxless frame
      const read = Effect.fnUntraced(function*(frame: ReturnType<typeof framed>, boxless = false) {
        // Waits for the document by a query that judges no accessibility
        yield* frame.locator("button").pipe(Expect.toHaveCount(1), Deadline.within("1 second"))
        yield* frame.locator("button").pipe(
          Expect.toHaveAccessibleName(boxless ? "" : "b"),
          Deadline.within("1 second")
        )
        yield* frame.locator("button").pipe(
          Expect.toHaveAccessibleDescription(boxless ? "" : "d"),
          Deadline.within("1 second")
        )
        // A hidden error reference contributes even its hidden descendants.
        yield* frame.locator("input").pipe(
          Expect.toHaveAccessibleErrorMessage(boxless ? "Required field" : "Required"),
          Deadline.within("1 second")
        )
        const body = yield* frame.locator("body").snapshot({ sources: "aria" })
        return {
          exposed: yield* frame.getByRole("button").count,
          all: yield* frame.getByRole("button", { name: "b", includeHidden: true }).count,
          snapshot: body.text.includes("button")
        }
      })
      const hidden = { exposed: 0, all: 1, snapshot: false }
      const shown = { exposed: 1, all: 1, snapshot: true }
      assert.deepStrictEqual(
        {
          same: yield* read(framed("same"), true),
          cross: yield* read(framed("cross"), true),
          nested: yield* read(framed("outer").frame(framed("outer").locator("#inner")), true),
          invisible: yield* read(framed("invisible")),
          aria: yield* read(framed("aria")),
          inert: yield* read(framed("inert"))
        },
        { same: hidden, cross: hidden, nested: hidden, invisible: shown, aria: shown, inert: shown }
      )
      // A snapshot of the iframe element itself stitches in the frame's tree, which holds nothing
      for (const iframe of [page.locator("#same"), page.locator("#cross"), framed("outer").locator("#inner")]) {
        const snapshot = yield* iframe.snapshot({ sources: "aria" })
        assert.notInclude(snapshot.text, "button")
      }
    }).pipe(Effect.scoped))

  it.effect("refuses to click a button in a hidden iframe as not visible", () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      const page = yield* newPage
      yield* page.goto(
        fixtureUrl(
          origin,
          `<iframe id="hidden" style="visibility:hidden" src="${fixtureUrl(origin, counter("Hidden"))}"></iframe>`
        ),
        { waitUntil: "load" }
      )
      const frame = page.frame(page.locator("#hidden"))
      const error = yield* frame.getByRole("button", { name: "Add" }).click().pipe(
        Deadline.within("1 second"),
        Effect.flip
      )
      assert(Deadline.isTimeout(error), String(error))
      assert(
        error.history.some((entry) => (entry.value as { _tag: string })._tag === "NotVisible"),
        JSON.stringify(error.history)
      )
      assert.strictEqual(yield* frame.locator("#count").readText, "0")
    }).pipe(Effect.scoped))

  it.effect("reports NotVisible when clicking inside an empty iframe", () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      const page = yield* newPage
      yield* page.goto(
        fixtureUrl(
          origin,
          `<iframe style="width:0;height:0;border:0" src="${fixtureUrl(origin, counter("Empty"))}"></iframe>`
        ),
        { waitUntil: "load" }
      )
      const frame = page.frame(page.locator("iframe"))
      const button = frame.locator("button")
      assert.isFalse(yield* button.isVisible)
      const error = yield* button.click().pipe(Deadline.within("1 second"), Effect.flip)
      assert(Deadline.isTimeout(error), String(error))
      assert(
        error.history.some((entry) => (entry.value as { _tag: string })._tag === "NotVisible"),
        JSON.stringify(error.history)
      )
      assert.strictEqual(yield* frame.locator("#count").readText, "0")
    }).pipe(Effect.scoped))

  it.effect("reports NotVisible when clicking inside a display:none iframe with the visible check off", () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      const page = yield* newPage
      yield* page.goto(
        fixtureUrl(
          origin,
          `<iframe id="none" style="display:none" src="${fixtureUrl(origin, counter("Hidden"))}"></iframe>`
        ),
        { waitUntil: "load" }
      )
      const frame = page.frame(page.locator("#none"))
      const error = yield* frame.locator("button").click({ checks: { visible: false } }).pipe(
        Deadline.within("1 second"),
        Effect.flip
      )
      assert(Deadline.isTimeout(error), String(error))
      assert.strictEqual(
        Option.match(error.last, {
          onNone: () => undefined,
          onSome: ({ value }) => (value as { _tag?: string })._tag
        }),
        "NotVisible",
        `${JSON.stringify(error.history)} (${error.message})`
      )
      assert.strictEqual(yield* frame.locator("#count").readText, "0")
    }).pipe(Effect.scoped))

  it.effect("excludes a visible-filtered inner iframe when its outer iframe is hidden", () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      const page = yield* newPage
      const inner = fixtureUrl(origin, counter("Inner"))
      const outer = fixtureUrl(origin, `<iframe src="${inner}"></iframe>`)
      yield* page.goto(fixtureUrl(origin, `<iframe id="outer" style="visibility:hidden" src="${outer}"></iframe>`), {
        waitUntil: "load"
      })
      const frame = page.frame(page.locator("#outer"))
      const nested = page.frame(frame.locator("iframe").filter({ visible: true }))
      assert.strictEqual(yield* nested.locator("button").count, 0)
    }).pipe(Effect.scoped))

  it.effect("refreshes a visible-filtered inner iframe after its outer iframe is shown", () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      const page = yield* newPage
      const inner = fixtureUrl(origin, counter("Inner"))
      const outer = fixtureUrl(origin, `<iframe src="${inner}"></iframe>`)
      yield* page.goto(fixtureUrl(origin, `<iframe id="outer" style="visibility:hidden" src="${outer}"></iframe>`), {
        waitUntil: "load"
      })
      const frame = page.frame(page.locator("#outer"))
      assert.isFalse(yield* frame.locator("iframe").isVisible)
      yield* page.evaluateInMainWorld(() => {
        document.getElementById("outer")!.style.visibility = "visible"
      })
      const nested = page.frame(frame.locator("iframe").filter({ visible: true }))
      assert.strictEqual(yield* nested.locator("button").count, 1)
    }).pipe(Effect.scoped))

  it.effect("excludes visible-filtered any-frame matches inside a hidden outer iframe", () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      const page = yield* newPage
      const inner = fixtureUrl(origin, counter("Inner"))
      const outer = fixtureUrl(origin, `<button>Outer</button><iframe src="${inner}"></iframe>`)
      yield* page.goto(fixtureUrl(origin, `<iframe id="outer" style="visibility:hidden" src="${outer}"></iframe>`), {
        waitUntil: "load"
      })
      const frame = page.frame(page.locator("#outer"))
      assert.strictEqual(yield* frame.anyFrame.locator("button").filter({ visible: true }).count, 0)
    }).pipe(Effect.scoped))

  it.effect("refreshes nested iframe visibility for snapshot refs and waits", () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      const page = yield* newPage
      const inner = fixtureUrl(origin, counter("Inner"))
      const outer = fixtureUrl(origin, `<iframe src="${inner}"></iframe>`)
      yield* page.goto(fixtureUrl(origin, `<iframe id="outer" src="${outer}"></iframe>`), { waitUntil: "load" })
      const snapshot = yield* page.snapshot()
      const [ref] = [...snapshot.refs].find(([, node]) => node.role.role === "button")!
      const button = snapshot.ref(ref)
      assert.isTrue(yield* button.isVisible)
      yield* page.evaluateInMainWorld(() => {
        document.getElementById("outer")!.style.visibility = "hidden"
      })
      yield* button.pipe(Expect.toBeHidden, Deadline.within("1 second"))
      assert.isFalse(yield* page.anyFrame.locator("button").isVisible)
      yield* page.evaluateInMainWorld(() => {
        document.getElementById("outer")!.style.visibility = "visible"
      })
      yield* button.pipe(Expect.toBeVisible, Deadline.within("1 second"))
    }).pipe(Effect.scoped))
  it.effect("clicks through a visible-filtered nested iframe", () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      const page = yield* newPage
      const inner = fixtureUrl(origin, counter("Inner"))
      const outer = fixtureUrl(origin, `<iframe src="${inner}"></iframe>`)
      yield* page.goto(fixtureUrl(origin, `<iframe src="${outer}"></iframe>`), { waitUntil: "load" })
      const frame = page.frame(page.locator("iframe"))
      const nested = page.frame(frame.locator("iframe").filter({ visible: true }))
      const button = nested.locator("button")
      yield* button.click()
      assert.strictEqual(yield* nested.locator("#count").readText, "1")
    }).pipe(Deadline.within("5 seconds"), Effect.scoped))

  it.effect("normalizes through a visible-filtered nested iframe", () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      const page = yield* newPage
      const inner = fixtureUrl(origin, counter("Inner"))
      const outer = fixtureUrl(origin, `<iframe src="${inner}"></iframe>`)
      yield* page.goto(fixtureUrl(origin, `<iframe src="${outer}"></iframe>`), { waitUntil: "load" })
      const frame = page.frame(page.locator("iframe"))
      const nested = page.frame(frame.locator("iframe").filter({ visible: true }))
      const button = nested.locator("button")
      const normalized = yield* button.normalize
      assert.strictEqual(yield* normalized.readText, "Add")
    }).pipe(Deadline.within("5 seconds"), Effect.scoped))

  it.effect("captures through a visible-filtered nested iframe", () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      const page = yield* newPage
      const inner = fixtureUrl(origin, counter("Inner"))
      const outer = fixtureUrl(origin, `<iframe src="${inner}"></iframe>`)
      yield* page.goto(fixtureUrl(origin, `<iframe src="${outer}"></iframe>`), { waitUntil: "load" })
      const frame = page.frame(page.locator("iframe"))
      const nested = page.frame(frame.locator("iframe").filter({ visible: true }))
      const button = nested.locator("button")
      const image = yield* page.screenshot({ area: { element: button } })
      assert.isAbove(image.length, 0)
    }).pipe(Deadline.within("5 seconds"), Effect.scoped))

  it.effect("observes the viewport of a visible-filtered element in a frame", () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      const page = yield* newPage
      const inner = fixtureUrl(origin, `<button>Add</button>`)
      yield* page.goto(fixtureUrl(origin, `<iframe src="${inner}"></iframe>`), { waitUntil: "load" })
      const target = page.frame(page.locator("iframe")).locator("button").filter({ visible: true })
      yield* target.pipe(Expect.toBeInViewport())
    }).pipe(Deadline.within("5 seconds"), Effect.scoped))

  it.effect("fills a visible-filtered design-mode element in a frame", () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      const page = yield* newPage
      const inner = fixtureUrl(origin, `<script>document.designMode = "on"</script><div>old</div>`)
      yield* page.goto(fixtureUrl(origin, `<iframe src="${inner}"></iframe>`), { waitUntil: "load" })
      const target = page.frame(page.locator("iframe")).locator("div").filter({ visible: true })
      yield* target.fill("filled")
      assert.strictEqual(yield* target.readText, "filled")
    }).pipe(Deadline.within("5 seconds"), Effect.scoped))

  it.effect("clicks a visible-filtered element in a frame after clipping observation", () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      const page = yield* newPage
      const inner = fixtureUrl(
        origin,
        `<div style="height:30px;overflow:auto"><div style="height:60px"></div><button>Add</button></div>`
      )
      yield* page.goto(fixtureUrl(origin, `<iframe src="${inner}"></iframe>`), { waitUntil: "load" })
      const target = page.frame(page.locator("iframe")).locator("button").filter({ visible: true })
      yield* target.click()
    }).pipe(Deadline.within("5 seconds"), Effect.scoped))

  it.effect("wakes hidden and visibility-filtered expectations when an outer iframe hides during a child round", () =>
    Effect.gen(function*() {
      const { crossSite, origin } = yield* site
      const page = yield* newPage
      const inner = fixtureUrl(crossSite, "<button>Add</button>")
      const outer = fixtureUrl(origin, `<iframe src="${inner}"></iframe>`)
      yield* page.goto(
        fixtureUrl(
          origin,
          `<iframe id="outer" src="${outer}"></iframe>
<script>
  addEventListener("message", ({ data }) => {
    if (data?.type !== "waiting-for-iframe-hide") return;
    const outer = document.getElementById("outer");
    outer.style.visibility = "hidden";
    outer.dataset.hideTime = String(performance.now());
    outer.dataset.cap = String(data.cap);
  });
</script>`
        ),
        { waitUntil: "load" }
      )
      const embedding = page.locator("#outer")
      const frame = page.frame(embedding)
      const button = page.frame(frame.locator("iframe")).locator("button")
      assert.isTrue(yield* button.isVisible)
      assert(embedding instanceof LocatorImpl)
      const adapter = embedding.owner.runtime.model.adapter
      const evaluate = adapter.evaluate
      let rounds = 0
      const evaluateAndHide: typeof evaluate = (realm, call) => {
        const argument = call.arguments[0]
        const request = call.functionDeclaration === Engine.run && argument?._tag === "Value" &&
            argument.value.type === "string"
          ? JSON.parse(argument.value.value) as Engine.Request
          : undefined
        if (request?.op !== "expect" || ++rounds !== 2) {
          return evaluate(realm, call)
        }
        // Signal the outer page after the child samples visibility and starts its first wait.
        return evaluate(realm, {
          ...call,
          functionDeclaration: `function(request) {
            const pending = (${Engine.run})(request);
            top.postMessage({
              type: "waiting-for-iframe-hide",
              cap: JSON.parse(request).cap
            }, ${JSON.stringify(origin)});
            return pending;
          }`
        })
      }
      yield* Effect.acquireRelease(
        Effect.sync(() => Object.assign(adapter, { evaluate: evaluateAndHide })),
        () => Effect.sync(() => Object.assign(adapter, { evaluate }))
      )
      for (
        const expectation of [
          button.pipe(Expect.toBeHidden),
          button.filter({ visible: true }).pipe(Expect.toHaveCount(0))
        ]
      ) {
        yield* page.evaluateInMainWorld(() => {
          const outer = document.getElementById("outer")!
          outer.style.visibility = "visible"
          delete outer.dataset.hideTime
          delete outer.dataset.cap
        })
        rounds = 0
        yield* expectation.pipe(Deadline.within("3 seconds"))
        const timing = yield* page.evaluateInMainWorld(() => {
          const { cap, hideTime } = document.getElementById("outer")!.dataset
          return { cap: Number(cap), afterHide: performance.now() - Number(hideTime) }
        })
        assert.isAbove(timing.cap, 500, "the parent must hide the iframe during a waiting child round")
        assert.isBelow(
          timing.afterHide,
          500,
          `assertion completed and timing was read ${timing.afterHide} ms after the iframe hid during a ${timing.cap} ms child round`
        )
      }
    }).pipe(Effect.scoped))

  it.effect("keeps a visible expectation pending when its cross-site iframe hides before the target shows", () =>
    Effect.gen(function*() {
      const { crossSite, origin } = yield* site
      const page = yield* newPage
      const child = fixtureUrl(
        crossSite,
        `<button hidden>Add</button>
<script>
  addEventListener("message", ({ data }) => {
    if (data !== "show-button") return;
    const button = document.querySelector("button");
    button.hidden = false;
    button.dataset.shown = "true";
  });
</script>`
      )
      yield* page.goto(
        fixtureUrl(
          origin,
          `<iframe src="${child}"></iframe>
<script>
  addEventListener("message", ({ data, source }) => {
    if (data !== "waiting-for-visible") return;
    document.querySelector("iframe").style.visibility = "hidden";
    source.postMessage("show-button", ${JSON.stringify(crossSite)});
  });
</script>`
        ),
        { waitUntil: "load" }
      )

      const iframe = page.locator("iframe")
      const button = page.frame(iframe).locator("button")
      assert(iframe instanceof LocatorImpl)
      const adapter = iframe.owner.runtime.model.adapter
      const evaluate = adapter.evaluate
      const blocked = yield* Deferred.make<void>()
      let started = false
      const evaluateDuringWait: typeof evaluate = (realm, call) => {
        const argument = call.arguments[0]
        const request = call.functionDeclaration === Engine.run && argument?._tag === "Value" &&
            argument.value.type === "string"
          ? JSON.parse(argument.value.value) as Engine.Request
          : undefined
        if (request?.op === "frameVisibility" && request.current === "hidden") {
          return Deferred.succeed(blocked, undefined).pipe(Effect.andThen(evaluate(realm, call)))
        }
        if (started || request?.op !== "expect" || request.expectation._tag !== "Visible" || request.cap <= 0) {
          return evaluate(realm, call)
        }
        started = true
        return evaluate(realm, {
          ...call,
          functionDeclaration: `function(request) {
            const pending = (${Engine.run})(request);
            top.postMessage("waiting-for-visible", ${JSON.stringify(origin)});
            return pending;
          }`
        })
      }
      yield* Effect.acquireRelease(
        Effect.sync(() => Object.assign(adapter, { evaluate: evaluateDuringWait })),
        () => Effect.sync(() => Object.assign(adapter, { evaluate }))
      )

      const visible = yield* button.pipe(Expect.toBeVisible, Deadline.within("3 seconds"), Effect.forkChild)
      yield* Effect.raceFirst(
        Deferred.await(blocked),
        Fiber.join(visible).pipe(Effect.map(() => assert.fail("toBeVisible passed while its iframe was hidden")))
      )
      yield* button.pipe(Expect.toHaveAttribute("data-shown", "true"), Deadline.within("1 second"))
      assert.isUndefined(visible.pollUnsafe())
      yield* page.evaluateInMainWorld(() => document.querySelector("iframe")!.removeAttribute("style"))
      yield* Fiber.join(visible)
    }).pipe(Effect.scoped))

  it.effect("keeps a visible expectation pending when one task hides its same-origin iframe and shows the target", () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      const page = yield* newPage
      const child = fixtureUrl(origin, `<button hidden>Add</button>`)
      yield* page.goto(
        fixtureUrl(
          origin,
          `<iframe src="${child}"></iframe>
<script>
  addEventListener("message", ({ data }) => {
    if (data !== "waiting-for-visible") return;
    const iframe = document.querySelector("iframe");
    iframe.style.visibility = "hidden";
    const button = iframe.contentDocument.querySelector("button");
    button.hidden = false;
    button.dataset.shown = "true";
  });
</script>`
        ),
        { waitUntil: "load" }
      )

      const iframe = page.locator("iframe")
      const button = page.frame(iframe).locator("button")
      assert(iframe instanceof LocatorImpl)
      const adapter = iframe.owner.runtime.model.adapter
      const evaluate = adapter.evaluate
      const blocked = yield* Deferred.make<void>()
      let started = false
      const evaluateDuringWait: typeof evaluate = (realm, call) => {
        const argument = call.arguments[0]
        const request = call.functionDeclaration === Engine.run && argument?._tag === "Value" &&
            argument.value.type === "string"
          ? JSON.parse(argument.value.value) as Engine.Request
          : undefined
        if (request?.op === "frameVisibility" && request.current === "hidden") {
          return Deferred.succeed(blocked, undefined).pipe(Effect.andThen(evaluate(realm, call)))
        }
        if (started || request?.op !== "expect" || request.expectation._tag !== "Visible" || request.cap <= 0) {
          return evaluate(realm, call)
        }
        started = true
        return evaluate(realm, {
          ...call,
          functionDeclaration: `function(request) {
            const pending = (${Engine.run})(request);
            top.postMessage("waiting-for-visible", ${JSON.stringify(origin)});
            return pending;
          }`
        })
      }
      yield* Effect.acquireRelease(
        Effect.sync(() => Object.assign(adapter, { evaluate: evaluateDuringWait })),
        () => Effect.sync(() => Object.assign(adapter, { evaluate }))
      )

      const visible = yield* button.pipe(Expect.toBeVisible, Deadline.within("3 seconds"), Effect.forkChild)
      yield* Effect.raceFirst(
        Deferred.await(blocked),
        Fiber.join(visible).pipe(Effect.map(() => assert.fail("toBeVisible passed while its iframe was hidden")))
      )
      yield* button.pipe(Expect.toHaveAttribute("data-shown", "true"), Deadline.within("1 second"))
      assert.isUndefined(visible.pollUnsafe())
      yield* page.evaluateInMainWorld(() => document.querySelector("iframe")!.removeAttribute("style"))
      yield* Fiber.join(visible)
    }).pipe(Effect.scoped))

  it.effect("wakes waiting toBeVisible and click promptly when an outer document unhides an iframe", () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      const page = yield* newPage
      yield* page.goto(
        fixtureUrl(
          origin,
          `<iframe id="hidden-wait" style="visibility:hidden" src="${fixtureUrl(origin, counter("Hidden"))}"></iframe>
<iframe id="transparent-wait" style="opacity:0" src="${fixtureUrl(origin, counter("Transparent"))}"></iframe>
<iframe id="hidden-click" style="visibility:hidden" src="${fixtureUrl(origin, counter("Click"))}"></iframe>
<iframe id="boxless-click" style="display:none" src="${fixtureUrl(origin, counter("Boxless"))}"></iframe>
<iframe id="boxless-count" style="display:none" src="${fixtureUrl(origin, counter("Count"))}"></iframe>
<iframe id="boxless-aria" style="display:none" src="${fixtureUrl(origin, counter("Aria"))}"></iframe>
<iframe id="boxless-has" style="display:none" src="${fixtureUrl(origin, counter("Has"))}"></iframe>`
        ),
        { waitUntil: "load" }
      )
      const locator = page.locator("iframe")
      assert(locator instanceof LocatorImpl)
      const adapter = locator.owner.runtime.model.adapter
      const evaluate = adapter.evaluate
      let started: ReturnType<typeof BrowserClock.now> | undefined
      const evaluateAndReveal: typeof evaluate = (realm, call) => {
        const argument = call.arguments[0]
        const request = call.functionDeclaration === Engine.run && argument?._tag === "Value" &&
            argument.value.type === "string"
          ? JSON.parse(argument.value.value) as Engine.Request
          : undefined
        if (request?.op !== "frameVisibility") return evaluate(realm, call)
        const step = request.steps[0]
        assert(step?._tag === "Css")
        assert.strictEqual(request.cap, 1000)
        started = BrowserClock.now()
        // Reveal only once the real watch has taken its initial sample and installed its observers.
        // Scheduling in the parent realm keeps the reveal independent of protocol latency.
        return evaluate(realm, {
          ...call,
          functionDeclaration: `function(request) {
            const pending = (${Engine.run})(request);
            queueMicrotask(() => document.querySelector(${JSON.stringify(step.selector)}).removeAttribute("style"));
            return pending;
          }`
        })
      }
      yield* Effect.acquireRelease(
        Effect.sync(() => Object.assign(adapter, { evaluate: evaluateAndReveal })),
        () => Effect.sync(() => Object.assign(adapter, { evaluate }))
      )
      for (
        const id of [
          "hidden-wait",
          "transparent-wait",
          "hidden-click",
          "boxless-click",
          "boxless-count",
          "boxless-aria",
          "boxless-has"
        ]
      ) {
        const frame = page.frame(page.locator(`#${id}`))
        const button = frame.getByRole("button", { name: "Add" })
        started = undefined
        const within = Deadline.within("3 seconds")
        if (id === "hidden-click") yield* within(button.click())
        else if (id === "boxless-click") yield* within(button.click({ checks: { visible: false } }))
        else if (id === "boxless-count") yield* within(Expect.toHaveCount(button, 1))
        else if (id === "boxless-aria") {
          yield* within(
            Expect.toMatchAria(frame.locator("button"), AriaPattern.node("button", "Add", AriaPattern.unchecked))
          )
        } else if (id === "boxless-has") {
          const holding = frame.locator("body").filter({ has: Locator.relative.getByRole("button", { name: "Add" }) })
          yield* within(Expect.toHaveCount(holding, 1))
        } else yield* within(Expect.toBeVisible(button))
        assert(started !== undefined, `${id} must watch the blocked iframe`)
        assert.isBelow((BrowserClock.now() - started) / 1e6, 1000, `${id} must wake before the round cap`)
      }
      for (const id of ["hidden-click", "boxless-click"]) {
        const clickFrame = page.frame(page.locator(`#${id}`))
        assert.strictEqual(yield* clickFrame.locator("#count").readText, "1")
      }
    }).pipe(Effect.scoped))

  it.effect("refuses actions inside an inert iframe as inert, cross-site and nested too", () =>
    Effect.gen(function*() {
      const { crossSite, origin } = yield* site
      const page = yield* newPage
      yield* page.goto(
        fixtureUrl(
          origin,
          [
            // Inert in its own document too: the iframe's reason is the one reported
            `<iframe id="same" inert src="${fixtureUrl(origin, "<div inert><input></div>")}"></iframe>`,
            `<div id="wrapper" inert><iframe id="cross" src="${fixtureUrl(crossSite, "<input>")}"></iframe></div>`,
            `<iframe id="outer" inert src="${
              fixtureUrl(origin, `<iframe id="inner" src="${fixtureUrl(crossSite, "<input>")}"></iframe>`)
            }"></iframe>`,
            `<iframe id="modal" inert src="${
              fixtureUrl(origin, `<dialog id="d"><input></dialog><script>d.showModal()</script>`)
            }"></iframe>`,
            `<div id="source" draggable="true">drag</div>`,
            `<iframe id="actions" inert src="${
              fixtureUrl(origin, `${counter("Inert")}<div id="target">drop</div>`)
            }"></iframe>`
          ].join("")
        ),
        { waitUntil: "load" }
      )
      const framed = (id: string) => page.frame(page.locator(`#${id}`))
      const fills = [
        ["same", framed("same"), "iframe#same"],
        ["cross", framed("cross"), "div#wrapper"],
        ["nested", framed("outer").frame(framed("outer").locator("#inner")), "iframe#outer"],
        ["modal", framed("modal"), "iframe#modal"]
      ] as const
      const actions = framed("actions")
      // The engine is loaded into a document the first time it is asked something, so each frame is read first: a
      // deadline shouldn't pay for that
      for (const [, frame] of fills) yield* frame.locator("input").readValue
      yield* actions.locator("#count").readText
      // Each waits out its deadline, so they wait it out together
      yield* Effect.all([
        Effect.forEach(fills, ([name, frame, by]) =>
          Effect.gen(function*() {
            const input = frame.locator("input")
            const error = yield* input.fill("typed").pipe(Deadline.within("1 second"), Effect.flip)
            const reason = lastReason(error)
            assert.strictEqual(reason._tag, "Inert", `${name}: ${JSON.stringify(reason)}`)
            assert.include(reason.by, by, name)
            assert.strictEqual(yield* input.readValue, "", name)
          }), { concurrency: "unbounded", discard: true }),
        Effect.forEach([actions.locator("button"), page.anyFrame.locator("button")], (button) =>
          Effect.gen(function*() {
            const error = yield* button.click().pipe(Deadline.within("1 second"), Effect.flip)
            assert.strictEqual(lastReason(error)._tag, "Inert", String(error))
          }), { concurrency: "unbounded", discard: true }),
        Effect.gen(function*() {
          const error = yield* page.locator("#source").dragTo(actions.locator("#target"), { html: "synthetic" }).pipe(
            Deadline.within("1 second"),
            Effect.flip
          )
          assert.strictEqual(lastReason(error)._tag, "Inert", String(error))
        })
      ], { concurrency: "unbounded", discard: true })
      assert.strictEqual(yield* actions.locator("#count").readText, "0")
    }).pipe(Effect.scoped))

  it.effect("leaves focus to the browser for a fill with notInert off inside an inert iframe", () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      const page = yield* newPage
      yield* page.goto(fixtureUrl(origin, `<iframe inert src="${fixtureUrl(origin, "<input>")}"></iframe>`), {
        waitUntil: "load"
      })
      const input = page.frame(page.locator("iframe")).locator("input")
      const fill = input.fill("typed", { checks: { notInert: false } }).pipe(Deadline.within("2 seconds"))
      if (focusesInInertFrame[backend]) {
        yield* fill
        assert.strictEqual(yield* input.readValue, "typed")
      } else {
        const error = yield* Effect.flip(fill)
        assert(Locator.isLocatorError(error) && error.reason._tag === "WrongElement", String(error))
        assert.include(error.message, "the focus on the element")
        assert.strictEqual(yield* input.readValue, "")
      }
    }).pipe(Effect.scoped))

  it.effect("refuses a fill in an iframe outside the topmost modal dialog, and fills one inside it", () =>
    Effect.gen(function*() {
      const { crossSite, origin } = yield* site
      const page = yield* newPage
      yield* page.goto(
        fixtureUrl(
          origin,
          `<iframe id="outside" src="${fixtureUrl(crossSite, "<input>")}"></iframe>
<dialog id="pay"><p>Pay</p><iframe id="inside" src="${fixtureUrl(crossSite, "<input>")}"></iframe></dialog>
<script>pay.showModal()</script>`
        ),
        { waitUntil: "load" }
      )
      const outside = page.frame(page.locator("#outside")).locator("input")
      const error = yield* outside.fill("typed").pipe(Deadline.within("1 second"), Effect.flip)
      const reason = lastReason(error)
      assert.strictEqual(reason._tag, "BlockedByModal", JSON.stringify(reason))
      assert.include(reason.dialog, "dialog#pay")
      assert.strictEqual(yield* outside.readValue, "")
      const inside = page.frame(page.locator("#inside")).locator("input")
      yield* inside.fill("typed").pipe(Deadline.within("3 seconds"))
      assert.strictEqual(yield* inside.readValue, "typed")
    }).pipe(Effect.scoped))

  it.effect("wakes a waiting fill promptly once the embedding page stops making the iframe inert", () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      const page = yield* newPage
      yield* page.goto(fixtureUrl(origin, `<iframe id="f" src="${fixtureUrl(origin, "<input>")}"></iframe>`), {
        waitUntil: "load"
      })
      const locator = page.locator("iframe")
      assert(locator instanceof LocatorImpl)
      const adapter = locator.owner.runtime.model.adapter
      const evaluate = adapter.evaluate
      let release = ""
      let started: ReturnType<typeof BrowserClock.now> | undefined
      const evaluateAndRelease: typeof evaluate = (realm, call) => {
        const argument = call.arguments[0]
        const request = call.functionDeclaration === Engine.run && argument?._tag === "Value" &&
            argument.value.type === "string"
          ? JSON.parse(argument.value.value) as Engine.Request
          : undefined
        if (request?.op !== "frameVisibility") return evaluate(realm, call)
        started = BrowserClock.now()
        // Release only once the watch has taken its first sample and installed its observers
        return evaluate(realm, {
          ...call,
          functionDeclaration: `function(request) {
            const pending = (${Engine.run})(request);
            queueMicrotask(() => { ${release} });
            return pending;
          }`
        })
      }
      yield* Effect.acquireRelease(
        Effect.sync(() => Object.assign(adapter, { evaluate: evaluateAndRelease })),
        () => Effect.sync(() => Object.assign(adapter, { evaluate }))
      )
      const frame = page.frame(page.locator("#f"))
      const releases = [
        [
          "inert",
          () => {
            document.querySelector("iframe")!.inert = true
          },
          `document.querySelector("iframe").inert = false`
        ],
        [
          "modal",
          () => {
            document.body.appendChild(document.createElement("dialog")).showModal()
          },
          `document.querySelector("dialog").close()`
        ]
      ] as const
      for (const [name, block, unblock] of releases) {
        yield* page.evaluateInMainWorld(block)
        release = unblock
        started = undefined
        yield* frame.locator("input").fill(name).pipe(Deadline.within("3 seconds"))
        assert(started !== undefined, `${name} must watch the iframe`)
        assert.isBelow((BrowserClock.now() - started) / 1e6, 1000, `${name} must wake before the round cap`)
        assert.strictEqual(yield* frame.locator("input").readValue, name)
      }
    }).pipe(Effect.scoped))

  it.effect("reports a click as inert, not covered, when its iframe turns inert after the check", () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      const page = yield* newPage
      yield* page.goto(fixtureUrl(origin, `<iframe id="f" src="${fixtureUrl(origin, counter("Add"))}"></iframe>`), {
        waitUntil: "load"
      })
      const locator = page.locator("iframe")
      assert(locator instanceof LocatorImpl)
      const adapter = locator.owner.runtime.model.adapter
      const evaluate = adapter.evaluate
      // Inert just as the point is taken out through the iframe
      const evaluateInert: typeof evaluate = (realm, call) => {
        const argument = call.arguments[0]
        const request = call.functionDeclaration === Engine.run && argument?._tag === "Value" &&
            argument.value.type === "string"
          ? JSON.parse(argument.value.value) as Engine.Request
          : undefined
        if (request?.op !== "frame" || request.point === null) return evaluate(realm, call)
        return evaluate(realm, {
          ...call,
          functionDeclaration: `function(request) {
            document.querySelector("#f").inert = true;
            return (${Engine.run})(request);
          }`
        })
      }
      yield* Effect.acquireRelease(
        Effect.sync(() => Object.assign(adapter, { evaluate: evaluateInert })),
        () => Effect.sync(() => Object.assign(adapter, { evaluate }))
      )
      const frame = page.frame(page.locator("#f"))
      const error = yield* frame.locator("button").click().pipe(Deadline.within("1 second"), Effect.flip)
      assert(Deadline.isTimeout(error), String(error))
      const tags = error.history.map((entry) => (entry.value as { _tag: string })._tag)
      assert.include(tags, "Inert", JSON.stringify(error.history))
      assert.notInclude(tags, "Covered", JSON.stringify(error.history))
      assert.strictEqual(yield* frame.locator("#count").readText, "0")
    }).pipe(Effect.scoped))

  it.effect("does not type into a frame's input enabled in the task that opens a modal dialog", () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      const page = yield* newPage
      yield* page.goto(
        fixtureUrl(
          origin,
          `<iframe src="${fixtureUrl(origin, "<input disabled>")}"></iframe><dialog>x</dialog>`
        ),
        { waitUntil: "load" }
      )
      const locator = page.locator("iframe")
      assert(locator instanceof LocatorImpl)
      const adapter = locator.owner.runtime.model.adapter
      const evaluate = adapter.evaluate
      let changed = false
      // Both changes in one task, while the fill's round waits in the frame on the disabled input
      const evaluateAndBlock: typeof evaluate = (realm, call) => {
        const argument = call.arguments[0]
        const request = call.functionDeclaration === Engine.run && argument?._tag === "Value" &&
            argument.value.type === "string"
          ? JSON.parse(argument.value.value) as Engine.Request
          : undefined
        if (changed || request?.op !== "act" || request.sample === true) return evaluate(realm, call)
        changed = true
        return evaluate(realm, {
          ...call,
          functionDeclaration: `function(request) {
            const pending = (${Engine.run})(request);
            setTimeout(() => {
              parent.document.querySelector("dialog").showModal();
              document.querySelector("input").disabled = false;
            }, 30);
            return pending;
          }`
        })
      }
      yield* Effect.acquireRelease(
        Effect.sync(() => Object.assign(adapter, { evaluate: evaluateAndBlock })),
        () => Effect.sync(() => Object.assign(adapter, { evaluate }))
      )
      const input = page.frame(page.locator("iframe")).locator("input")
      const error = yield* input.fill("typed").pipe(Deadline.within("1 second"), Effect.flip)
      assert(changed, "the fill's round must have waited")
      assert.strictEqual(lastReason(error)._tag, "BlockedByModal", String(error))
      assert.isTrue(yield* input.isEnabled)
      assert.strictEqual(yield* input.readValue, "")
    }).pipe(Effect.scoped))

  it.effect("fills a design-mode paragraph in a frame whose input has the focus", () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      const page = yield* newPage
      const child =
        `<input><p>old</p><script>document.designMode = "on"; document.querySelector("input").focus()</script>`
      yield* page.goto(fixtureUrl(origin, `<iframe src="${fixtureUrl(origin, child)}"></iframe>`), {
        waitUntil: "load"
      })
      const paragraph = page.frame(page.locator("iframe")).locator("p")
      // The applying call blurs the input and returns, and the next check routes into the frame again
      yield* paragraph.fill("new").pipe(Deadline.within("3 seconds"))
      assert.strictEqual(yield* paragraph.readText, "new")
    }).pipe(Effect.scoped))

  it.effect("rechecks the iframe when a focus handler delays applying a fill until a modal opens", () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      const page = yield* newPage
      const field = `<input type="date"><script>
        const input = document.querySelector("input")
        input.addEventListener("focus", () => {
          input.disabled = true
          setTimeout(() => {
            parent.document.querySelector("dialog").showModal()
            input.disabled = false
          }, 100)
        }, { once: true })
      </script>`
      yield* page.goto(fixtureUrl(origin, `<iframe src="${fixtureUrl(origin, field)}"></iframe><dialog>Pay</dialog>`), {
        waitUntil: "load"
      })
      const input = page.frame(page.locator("iframe")).locator("input")
      const result = yield* input.fill("2026-12-25").pipe(Deadline.within("2 seconds"), Effect.result)
      assert.isTrue(yield* page.locator("dialog").isVisible)
      assert.isTrue(yield* input.isEnabled)
      assert.strictEqual(yield* input.readValue, "")
      assert(result._tag === "Failure")
      assert.strictEqual(lastReason(result.failure)._tag, "BlockedByModal", String(result.failure))
    }).pipe(Effect.scoped))

  it.effect("does not blame a different inert iframe for a missed click", () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      const page = yield* newPage
      yield* page.goto(
        fixtureUrl(
          origin,
          `<iframe id="f" src="${fixtureUrl(origin, counter("Add"))}"></iframe>
        <iframe id="other" inert src="${fixtureUrl(origin, "<p>No button</p>")}"></iframe>
        <div style="position:fixed;inset:0">Cover</div>`
        ),
        { waitUntil: "load" }
      )
      const locator = page.locator("#f")
      assert(locator instanceof LocatorImpl)
      const adapter = locator.owner.runtime.model.adapter
      const evaluate = adapter.evaluate
      let changed = false
      const evaluateAndSwap: typeof evaluate = (realm, call) => {
        const argument = call.arguments[0]
        const request = call.functionDeclaration === Engine.run && argument?._tag === "Value" &&
            argument.value.type === "string"
          ? JSON.parse(argument.value.value) as Engine.Request
          : undefined
        if (changed || request?.op !== "frame" || request.point === null) return evaluate(realm, call)
        changed = true
        return evaluate(realm, {
          ...call,
          functionDeclaration: `function(request) {
            const answer = (${Engine.run})(request);
            document.querySelector("#f").id = "original";
            document.querySelector("#other").id = "f";
            return answer;
          }`
        })
      }
      yield* Effect.acquireRelease(
        Effect.sync(() => Object.assign(adapter, { evaluate: evaluateAndSwap })),
        () => Effect.sync(() => Object.assign(adapter, { evaluate }))
      )
      const error = yield* page.frame(locator).locator("button").click().pipe(Deadline.within("1 second"), Effect.flip)
      assert(changed)
      assert(Deadline.isTimeout(error), String(error))
      const tags = error.history.map((entry) => (entry.value as { _tag: string })._tag)
      assert.include(tags, "NoMatch", JSON.stringify(error.history))
      assert.notInclude(tags, "Inert", JSON.stringify(error.history))
    }).pipe(Effect.scoped))
}
