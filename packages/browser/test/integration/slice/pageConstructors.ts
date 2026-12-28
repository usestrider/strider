/**
 * What the engine does once the page removes or replaces a constructor the engine uses. Where the backend makes no
 * world of its own, the engine shares the page's globals, so each case changes them in the page's world.
 */
import { assert, describe } from "@effect/vitest"
import { Deadline, Expect, type Page } from "@usestrider/browser"
import * as Effect from "effect/Effect"
import { site } from "../adapter/harness.ts"
import * as SharedContext from "./sharedContext.ts"

const timeout = 60_000

const fixtureUrl = (origin: string, html: string) => `${origin}/fixture?html=${encodeURIComponent(html)}`

export const pageConstructors = <R>(
  name: "Chromium" | "Firefox" | "WebKit",
  it: ReturnType<typeof SharedContext.guard<R>>
) => {
  describe("after the page takes away a constructor the engine uses", () => {
    const removeObserver = () => {
      Reflect.deleteProperty(globalThis, "MutationObserver")
    }
    // Each wait starts before what it waits for, which the page adds half a second later
    const addLater = () => {
      setTimeout(() => {
        document.body.insertAdjacentHTML("beforeend", `<p id="later">Later</p>`)
      }, 500)
    }
    const waitsForLater = Effect.fnUntraced(function*(page: Page.Page) {
      assert.strictEqual(
        yield* page.evaluateInMainWorld(() => typeof MutationObserver),
        "undefined"
      )
      yield* page.evaluateInMainWorld(addLater)
      yield* page.locator("#later").pipe(Expect.toHaveText("Later"), Deadline.within("5 seconds"))
    })

    it.effect("waits when MutationObserver goes after the engine's first answer", () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const page = yield* SharedContext.newPage
        yield* page.goto(fixtureUrl(origin, `<p id="seen">Seen</p>`), { waitUntil: "load" })
        assert.strictEqual(yield* page.locator("#seen").count, 1)
        yield* page.evaluateInMainWorld(removeObserver)
        yield* waitsForLater(page)
      }), timeout)

    it.effect(
      "counts an element when the page temporarily hides Date during helper installation",
      () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          const page = yield* SharedContext.newPage
          yield* page.goto(
            fixtureUrl(
              origin,
              `<script>
            const original = Object.getOwnPropertyDescriptor(globalThis, "Date")
            let reads = 0
            Object.defineProperty(globalThis, "Date", {
              configurable: true,
              get() {
                if (++reads === 2) Object.defineProperty(globalThis, "Date", original)
                return undefined
              }
            })
          </script><p>Seen</p>`
            ),
            { waitUntil: "load" }
          )
          assert.strictEqual(yield* page.locator("p").count.pipe(Deadline.within("5 seconds")), 1)
        }),
      timeout
    )

    it.effect("counts an element when the page's own script removes Date as it loads", () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const page = yield* SharedContext.newPage
        yield* page.goto(fixtureUrl(origin, "<script>delete globalThis.Date</script><p>Seen</p>"), {
          waitUntil: "load"
        })
        assert.strictEqual(yield* page.locator("p").count.pipe(Deadline.within("5 seconds")), 1)
      }), timeout)

    it.effect("fails at once with what threw when the realm can't be prepared", (context) =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const page = yield* SharedContext.newPage
        // Only stock WebKit's helper is installed in the page's world, where the page's globals reach it
        if (name !== "WebKit") context.skip("Its own world has its own globals")
        yield* page.goto(fixtureUrl(origin, "<script>delete globalThis.Reflect</script><p>Seen</p>"), {
          waitUntil: "load"
        })
        const counted = yield* page.locator("p").count.pipe(Deadline.within("5 seconds"), Effect.result)
        assert(counted._tag === "Failure", "a realm that can't be prepared counted")
        assert(counted.failure._tag === "LocatorError", String(counted.failure))
        assert.strictEqual(counted.failure.reason._tag, "BackendFailure")
        assert.include(String(counted.failure), "Reflect")
        // The shared context's storage check can't read a document whose realm can't be prepared
        yield* page.close()
      }), timeout)

    it.effect("counts an element when the page's own script removes Map as it loads", () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const page = yield* SharedContext.newPage
        yield* page.goto(
          fixtureUrl(origin, `<script>delete globalThis.Map</script><p>Seen</p>`),
          { waitUntil: "load" }
        )
        assert.strictEqual(yield* page.locator("p").count.pipe(Deadline.within("5 seconds")), 1)
      }), timeout)

    it.effect("matches text when the page's own script removes RegExp as it loads", () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const page = yield* SharedContext.newPage
        yield* page.goto(
          fixtureUrl(origin, `<script>delete globalThis.RegExp</script><p>Seen</p>`),
          { waitUntil: "load" }
        )
        yield* page.locator("p").pipe(Expect.toHaveText(/^Seen$/), Deadline.within("5 seconds"))
      }), timeout)

    it.effect("waits when the page's own script removes MutationObserver as it loads", () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const page = yield* SharedContext.newPage
        yield* page.goto(
          fixtureUrl(origin, `<script>delete globalThis.MutationObserver</script><p>Seen</p>`),
          { waitUntil: "load" }
        )
        yield* waitsForLater(page)
      }), timeout)

    it.effect(
      "waits when MutationObserver goes from a new page's first document before any request",
      () =>
        Effect.gen(function*() {
          const page = yield* SharedContext.newPage
          yield* page.evaluateInMainWorld(removeObserver)
          yield* waitsForLater(page)
        }),
      timeout
    )

    // With a locator handler registered, expectations wait in the cooperative engine, which has an observer of its own
    it.effect("waits with a locator handler registered when MutationObserver goes", () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const page = yield* SharedContext.newPage
        yield* page.goto(fixtureUrl(origin, `<p id="seen">Seen</p>`), { waitUntil: "load" })
        const registration = yield* page.addLocatorHandler(page.locator("#absent-overlay"), () => Effect.void)
        yield* page.locator("#seen").pipe(Expect.toHaveText("Seen"), Deadline.within("5 seconds"))
        yield* page.evaluateInMainWorld(removeObserver)
        yield* waitsForLater(page)
        yield* registration.remove
      }).pipe(Effect.scoped), timeout)

    it.effect("selects an option after the page replaces Event", () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const page = yield* SharedContext.newPage
        yield* page.goto(
          fixtureUrl(
            origin,
            `<select><option>One</option><option>Two</option></select><output></output><script>` +
              `for (const type of ["input", "change"]) document.querySelector("select").addEventListener(type, ` +
              `() => { document.querySelector("output").textContent += type + " " })</script>`
          ),
          { waitUntil: "load" }
        )
        const select = page.locator("select")
        assert.strictEqual(yield* select.readValue, "One")
        yield* page.evaluateInMainWorld(() => {
          Object.defineProperty(globalThis, "Event", {
            // oxlint-disable-next-line typescript/no-extraneous-class -- replaces Event with a throwing constructor
            value: class {
              constructor() {
                throw new Error("page event replacement")
              }
            },
            configurable: true
          })
        })
        yield* select.selectOption({ label: "Two" }).pipe(Deadline.within("5 seconds"))
        assert.strictEqual(yield* select.readValue, "Two")
        assert.strictEqual(yield* page.locator("output").readText, "input change")
      }), timeout)

    it.effect(
      "captures a screenshot with animations disabled after the page removes NodeFilter",
      () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          const page = yield* SharedContext.newPage
          yield* page.goto(fixtureUrl(origin, `<p>Seen</p>`), { waitUntil: "load" })
          yield* page.evaluateInMainWorld(() => {
            Reflect.deleteProperty(globalThis, "NodeFilter")
          })
          yield* page.screenshot({ animations: "disabled" }).pipe(Deadline.within("5 seconds"))
        }),
      timeout
    )

    it.effect("reads a shadow host's text after the page replaces NodeList iteration", () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const page = yield* SharedContext.newPage
        yield* page.goto(fixtureUrl(origin, `<div id="host"></div>`), { waitUntil: "load" })
        yield* page.evaluateInMainWorld(() => {
          const root = document.querySelector("#host")!.attachShadow({ mode: "open" })
          root.innerHTML = "<span>Inside</span>"
        })
        // The engine installs with the first query, before the page replaces the iterator
        assert.strictEqual(yield* page.locator("#host").count, 1)
        yield* Effect.addFinalizer(() =>
          page.evaluateInMainWorld(() => {
            const saved = Symbol.for("strider-test/NodeList-iterator")
            const original = (globalThis as any)[saved]
            if (original !== undefined) NodeList.prototype[Symbol.iterator] = original
          }).pipe(Effect.ignore)
        )
        yield* page.evaluateInMainWorld(() => {
          ;(globalThis as any)[Symbol.for("strider-test/NodeList-iterator")] = NodeList.prototype[Symbol.iterator]
          NodeList.prototype[Symbol.iterator] = function() {
            throw new Error("page iterator replacement")
          }
        })
        assert.strictEqual(yield* page.locator("#host").readText.pipe(Deadline.within("5 seconds")), "Inside")
      }), timeout)

    it.effect("names a fieldset after the page replaces children collection iteration", () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const page = yield* SharedContext.newPage
        yield* page.goto(fixtureUrl(origin, "<fieldset><legend>Billing</legend></fieldset>"), { waitUntil: "load" })
        const fieldset = page.getByRole("group", { name: "Billing" })
        assert.strictEqual(yield* fieldset.count, 1)
        yield* page.evaluateInMainWorld(() => {
          Object.defineProperty(HTMLCollection.prototype, Symbol.iterator, {
            value() {
              throw new Error("page children iterator")
            },
            configurable: true
          })
        })
        assert.strictEqual(yield* fieldset.count, 1)
      }), timeout)

    it.effect("selects an option after the page replaces options collection iteration", () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const page = yield* SharedContext.newPage
        yield* page.goto(fixtureUrl(origin, "<select><option>One</option><option>Two</option></select>"), {
          waitUntil: "load"
        })
        const select = page.locator("select")
        assert.strictEqual(yield* select.readValue, "One")
        yield* page.evaluateInMainWorld(() => {
          Object.defineProperty(HTMLOptionsCollection.prototype, Symbol.iterator, {
            value() {
              throw new Error("page collection iterator")
            },
            configurable: true
          })
        })
        yield* select.selectOption({ label: "Two" })
        assert.strictEqual(yield* select.readValue, "Two")
      }), timeout)

    it.effect("fills an input after the page replaces Element and HTMLInputElement", () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const page = yield* SharedContext.newPage
        yield* page.goto(fixtureUrl(origin, `<input id="name" value="old">`), { waitUntil: "load" })
        yield* page.evaluateInMainWorld(() => {
          // oxlint-disable-next-line typescript/no-extraneous-class -- replaces window.Element with a plain class
          Object.defineProperty(window, "Element", { value: class {}, configurable: true, writable: true })
          // oxlint-disable-next-line typescript/no-extraneous-class -- replaces window.HTMLInputElement with a plain class
          Object.defineProperty(window, "HTMLInputElement", { value: class {}, configurable: true, writable: true })
        })
        const input = page.locator("#name")
        assert.strictEqual(yield* input.count.pipe(Deadline.within("5 seconds")), 1)
        yield* input.fill("new").pipe(Deadline.within("5 seconds"))
        assert.strictEqual(yield* input.readValue, "new")
      }), timeout)

    it.effect("clicks in frames after the page takes away HTMLElement and DOMMatrix", () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const page = yield* SharedContext.newPage
        const child = fixtureUrl(origin, `<button onclick="this.textContent='Clicked'">Add</button>`)
        // The inline box around them and the turn of one are what make Strider ask what kind an element is, and
        // whether its transform moves anything
        yield* page.goto(
          fixtureUrl(
            origin,
            `<body style="margin:100px"><span><iframe id="moved" src="${child}"></iframe><iframe id="turned" style="transform:rotate(20deg)" src="${child}"></iframe></span>`
          ),
          { waitUntil: "load" }
        )
        yield* page.evaluateInMainWorld(() => {
          Reflect.deleteProperty(globalThis, "HTMLElement")
          Reflect.deleteProperty(globalThis, "DOMMatrix")
          Reflect.deleteProperty(globalThis, "DOMMatrixReadOnly")
        })
        for (const id of ["#moved", "#turned"]) {
          const button = page.frame(page.locator(id)).locator("button")
          yield* button.click().pipe(Deadline.within("5 seconds"))
          yield* button.pipe(Expect.toHaveText("Clicked"), Deadline.within("5 seconds"))
        }
      }), timeout)
  })
}
