import {
  Browser,
  ConsoleMessage,
  type Declaration,
  Expect,
  type Locator,
  NetworkResponse,
  type Page,
  Route
} from "@usestrider/browser"
import * as Effect from "effect/Effect"
import type * as Scope from "effect/Scope"
import * as assert from "node:assert/strict"
import { inflateSync } from "node:zlib"
import type * as Playwright from "playwright-core"
import { responseBody } from "../site.ts"

export const viewport = { width: 1280, height: 720 }

export interface Case {
  readonly name: string
  readonly description: string
  readonly fixture?: string
  readonly strider: (page: Page.Page, origin: string) => Effect.Effect<unknown, unknown, Scope.Scope>
  readonly playwright: (page: Playwright.Page, origin: string) => Promise<unknown>
  readonly prepareStrider?: (page: Page.Page) => Effect.Effect<unknown, unknown, Scope.Scope | Browser.Browser>
  readonly preparePlaywright?: (page: Playwright.Page) => Promise<unknown>
  readonly cleanupPlaywright?: (page: Playwright.Page) => Promise<void>
  readonly verify: (value: unknown) => void
}

const equals = (expected: unknown) => (value: unknown) => assert.deepEqual(value, expected)

const verifyBodyBytes = (expected: Buffer, label = "Response body") => (value: unknown) => {
  assert.ok(value instanceof Uint8Array, `${label} must be a Uint8Array`)
  assert.ok(
    Buffer.from(value.buffer, value.byteOffset, value.byteLength).equals(expected),
    `${label} bytes or length differ`
  )
}

const bodyCase = (name: string, size: number): Case => {
  const expected = responseBody(size)
  return ({
    name,
    description:
      `Collect an uncached ${size}-byte binary fetch, including subscription readiness and transfer; exact verification excluded`,
    strider: (page, origin) =>
      Effect.scoped(Effect.gen(function*() {
        const url = `${origin}/benchmark/body?size=${size}`
        const next = yield* NetworkResponse.next(page, { url, body: (message) => message.arrayBuffer })
        yield* page.evaluateInMainWorld((url: string) => {
          void fetch(url).then((r) => r.arrayBuffer())
        }, url)
        const response = yield* next
        return new Uint8Array(response.body)
      })),
    playwright: async (page, origin) => {
      const url = `${origin}/benchmark/body?size=${size}`
      const next = page.waitForResponse(url)
      await page.evaluate((url) => {
        void fetch(url).then((r) => r.arrayBuffer())
      }, url)
      return (await next).body()
    },
    verify: verifyBodyBytes(expected)
  })
}

const largeBodySize = 4 * 1024 * 1024
const expectedLargeBody = responseBody(largeBodySize, 0)
const concurrentSeeds = [0, 1, 2, 3] as const
const expectedConcurrentBodies = concurrentSeeds.map((seed) => responseBody(largeBodySize, seed))

const transferExtraCases: ReadonlyArray<Case> = [
  {
    name: "response-body-gzip",
    description:
      `Collect an uncached gzip-compressed ${largeBodySize}-byte binary fetch (decompressed payload), including subscription readiness and transfer; exact verification excluded`,
    strider: (page, origin) =>
      Effect.scoped(Effect.gen(function*() {
        const url = `${origin}/benchmark/body-gzip?size=${largeBodySize}`
        const next = yield* NetworkResponse.next(page, { url, body: (message) => message.arrayBuffer })
        yield* page.evaluateInMainWorld((url: string) => {
          void fetch(url).then((r) => r.arrayBuffer())
        }, url)
        const response = yield* next
        return new Uint8Array(response.body)
      })),
    playwright: async (page, origin) => {
      const url = `${origin}/benchmark/body-gzip?size=${largeBodySize}`
      const next = page.waitForResponse(url)
      await page.evaluate((url) => {
        void fetch(url).then((r) => r.arrayBuffer())
      }, url)
      return (await next).body()
    },
    verify: verifyBodyBytes(expectedLargeBody, "Gzip response body")
  },
  {
    name: "response-body-redirect",
    description:
      `Collect an uncached 302-redirected ${largeBodySize}-byte binary fetch at its final 200 response, including subscription readiness and transfer; exact verification excluded`,
    strider: (page, origin) =>
      Effect.scoped(Effect.gen(function*() {
        const requestUrl = `${origin}/benchmark/body-redirect?size=${largeBodySize}`
        const responseUrl = `${origin}/benchmark/body?size=${largeBodySize}`
        const next = yield* NetworkResponse.next(page, { url: responseUrl, body: (message) => message.arrayBuffer })
        yield* page.evaluateInMainWorld((url: string) => {
          void fetch(url).then((r) => r.arrayBuffer())
        }, requestUrl)
        const response = yield* next
        return new Uint8Array(response.body)
      })),
    playwright: async (page, origin) => {
      const requestUrl = `${origin}/benchmark/body-redirect?size=${largeBodySize}`
      const responseUrl = `${origin}/benchmark/body?size=${largeBodySize}`
      const next = page.waitForResponse(responseUrl)
      await page.evaluate((url) => {
        void fetch(url).then((r) => r.arrayBuffer())
      }, requestUrl)
      return (await next).body()
    },
    verify: verifyBodyBytes(expectedLargeBody, "Redirected response body")
  },
  {
    name: "response-body-concurrent",
    description:
      `Collect four concurrent distinct-seed ${largeBodySize}-byte binary fetches (16 MiB total) in one scoped batch on one page; exact verification excluded`,
    strider: (page, origin) =>
      Effect.scoped(Effect.gen(function*() {
        const urls = concurrentSeeds.map((seed) => `${origin}/benchmark/body?size=${largeBodySize}&seed=${seed}`)
        const waits = yield* Effect.forEach(
          urls,
          (url) => NetworkResponse.next(page, { url, body: (message) => message.arrayBuffer })
        )
        yield* page.evaluateInMainWorld((urls: ReadonlyArray<string>) => {
          for (const url of urls) void fetch(url).then((r) => r.arrayBuffer())
        }, urls)
        return yield* Effect.forEach(
          waits,
          (wait) => wait.pipe(Effect.map((response) => new Uint8Array(response.body))),
          { concurrency: "unbounded" }
        )
      })),
    playwright: async (page, origin) => {
      const urls = concurrentSeeds.map((seed) => `${origin}/benchmark/body?size=${largeBodySize}&seed=${seed}`)
      const waits = urls.map((url) => page.waitForResponse(url))
      await page.evaluate((urls) => {
        for (const url of urls) void fetch(url).then((r) => r.arrayBuffer())
      }, urls)
      return Promise.all(waits.map(async (wait) => (await wait).body()))
    },
    verify: (value) => {
      assert.ok(Array.isArray(value), "Concurrent response bodies must be an array")
      assert.equal(value.length, expectedConcurrentBodies.length, "Concurrent response body count differs")
      for (let i = 0; i < expectedConcurrentBodies.length; i++) {
        verifyBodyBytes(expectedConcurrentBodies[i]!, `Concurrent response body ${i}`)(value[i])
      }
    }
  }
]

// One synchronous page-side turn: fields in a row share an observation moment.
const snapshot = () =>
  Array.from(document.querySelectorAll("input"), (input) => ({
    id: input.id,
    value: input.value,
    disabled: input.disabled,
    label: input.getAttribute("aria-label")
  }))

const presentationHeadings = () => {
  document.body.innerHTML = Array.from(
    { length: 100 },
    (_, index) => `<h3 role="none" tabindex="0.5">Item ${index}</h3>`
  ).join("")
}

const snapshots: ReadonlyArray<Case> = [100, 1000].map((size) => ({
  name: `read-snapshot-${size}`,
  description:
    `One coherent main-world snapshot of ${size} inputs and four properties; includes query, serialization and decoding`,
  fixture: `/benchmark-reads?n=${size}`,
  strider: (page) => page.evaluateInMainWorld(snapshot),
  playwright: (page) => page.evaluate(snapshot),
  verify: equals(Array.from({ length: size }, (_, i) => ({
    id: `field-${i}`,
    value: `Value ${i} café`,
    disabled: i % 2 === 0,
    label: i % 3 === 0 ? null : `Field ${i}`
  })))
}))

// The driver overlays this identical harness onto both refs. Older refs omit optional handler setup only.
const unusedPages = (mode: "never" | "other" | "removed"): Case => {
  const actions = new WeakMap<Page.Page, Effect.Effect<string, unknown>>()
  const extraContexts = new WeakMap<Playwright.Page, Playwright.BrowserContext>()
  return {
    name: `unused-handlers-${mode}`,
    description:
      `Fill and assert through a previously created locator with extra pages/contexts; handler setup ${mode}, excluded`,
    prepareStrider: Effect.fnUntraced(function*(page) {
      const locator = page.getByLabel("Name")
      actions.set(
        page,
        Effect.gen(function*() {
          yield* locator.fill("untouched")
          yield* Expect.toBeVisible(locator)
          return yield* locator.readValue
        })
      )
      const sameContext = yield* page.context.newPage
      const context = yield* Browser.newContext()
      const elsewhere = yield* context.newPage
      if (mode !== "never") {
        const targets = mode === "other" ? [sameContext, elsewhere] : [page]
        for (const target of targets) {
          const optional = target as Page.Page & {
            readonly addLocatorHandler?: (
              locator: Locator.Locator,
              handler: () => Effect.Effect<void>,
              options: { readonly noWaitAfter: boolean }
            ) => Effect.Effect<Declaration.Registration, unknown, Scope.Scope>
          }
          if (typeof optional.addLocatorHandler === "function") {
            const registration = yield* optional.addLocatorHandler(
              target.locator("body"),
              () => Effect.die("An unused-page handler was invoked"),
              { noWaitAfter: true }
            )
            if (mode === "removed") yield* registration.remove
          }
        }
      }
      yield* page.activate
    }),
    preparePlaywright: async (page) => {
      const sameContext = await page.context().newPage()
      const context = await page.context().browser()!.newContext()
      extraContexts.set(page, context)
      const elsewhere = await context.newPage()
      if (mode !== "never") {
        for (const target of mode === "other" ? [sameContext, elsewhere] : [page]) {
          const locator = target.locator("body")
          await target.addLocatorHandler(locator, () => {
            throw new Error("An unused-page handler was invoked")
          }, { noWaitAfter: true })
          if (mode === "removed") await target.removeLocatorHandler(locator)
        }
      }
      await page.bringToFront()
    },
    cleanupPlaywright: async (page) => {
      await extraContexts.get(page)?.close()
      extraContexts.delete(page)
    },
    strider: (page) => actions.get(page)!,
    playwright: async (page) => {
      const locator = page.getByLabel("Name")
      await locator.fill("untouched")
      await locator.waitFor({ state: "visible" })
      return locator.inputValue()
    },
    verify: equals("untouched")
  }
}

// Native intersection control: playwright-core has no assertion package. Its locator evaluation
// retains the normal protocol/tracing path and bounds the native observer by the usual case timeout.
const waitForViewport = (element: Element) =>
  new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      observer.disconnect()
      reject(new Error("Viewport intersection did not become positive"))
    }, 30_000)
    const observer = new IntersectionObserver((entries) => {
      if (entries[0]!.intersectionRatio <= 0) return
      observer.disconnect()
      clearTimeout(timer)
      resolve()
    })
    observer.observe(element)
  })

const moveIntoViewport = () => {
  const target = document.querySelector<HTMLElement>("#viewport-target")!
  target.style.position = "fixed"
  target.style.top = "2000px"
  target.style.left = "0px"
  target.style.width = "100px"
  target.style.height = "100px"
  setTimeout(() => {
    target.style.top = "0px"
  }, 100)
}

export const viewportCases: ReadonlyArray<Case> = [
  ...[false, true].map((retry): Case => ({
    name: retry ? "viewport-retry" : "viewport-ready",
    description: retry
      ? "Warm-engine viewport assertion after arming a 100ms offscreen-to-onscreen transition; timer setup and wait included"
      : "Warm-engine viewport assertion on an intersecting heading; setup excluded",
    prepareStrider: (page) => page.getByRole("heading").readText,
    preparePlaywright: (page) => page.getByRole("heading").textContent(),
    strider: Effect.fnUntraced(function*(page) {
      if (retry) yield* page.evaluateInMainWorld(moveIntoViewport)
      yield* page.locator(retry ? "#viewport-target" : "h1").pipe(Expect.toBeInViewport())
    }),
    playwright: async (page) => {
      if (retry) await page.evaluate(moveIntoViewport)
      await page.locator(retry ? "#viewport-target" : "h1").evaluate(waitForViewport)
    },
    fixture: retry ? "/benchmark-viewport" : "/benchmark",
    verify: equals(undefined)
  })),
  {
    name: "cold-locator-read",
    description:
      "First locator read in a fresh document, including engine installation; page/navigation setup excluded",
    strider: (page) => page.getByRole("heading").readText,
    playwright: (page) => page.getByRole("heading").textContent(),
    verify: equals("Benchmark")
  }
]

export const queryMeasurementNames = [
  "evaluate",
  "evaluate-warm",
  "locator-read",
  "locator-values",
  "read-snapshot-100",
  "read-snapshot-1000"
]
export const viewportMeasurementNames = [
  "viewport-ready",
  "viewport-retry",
  "cold-locator-read"
]
export const handlerMeasurementNames = [
  ...viewportMeasurementNames,
  "unused-handlers-never",
  "unused-handlers-other",
  "unused-handlers-removed",
  "click",
  "visible"
]

export const transferMeasurementNames = [
  "response-body-small",
  "response-body-large",
  "response-body-gzip",
  "response-body-redirect",
  "response-body-concurrent"
]

export const cases: ReadonlyArray<Case> = [
  ...viewportCases,
  unusedPages("never"),
  unusedPages("other"),
  unusedPages("removed"),
  bodyCase("response-body-small", 4096),
  bodyCase("response-body-large", largeBodySize),
  ...transferExtraCases,
  {
    name: "navigate",
    description: "Navigate to a local document, wait for load, then read its title",
    strider: Effect.fnUntraced(function*(page, origin) {
      yield* page.goto(`${origin}/`, { waitUntil: "load" })
      return yield* page.title
    }),
    playwright: async (page, origin) => {
      await page.goto(`${origin}/`, { waitUntil: "load" })
      return page.title()
    },
    verify: equals("Shop")
  },
  {
    name: "navigate-title-locator",
    description: "Navigate through load, read the title, then resolve and read a heading",
    strider: Effect.fnUntraced(function*(page, origin) {
      yield* page.goto(`${origin}/`, { waitUntil: "load" })
      return [yield* page.title, yield* page.getByRole("heading").readText]
    }),
    playwright: async (page, origin) => {
      await page.goto(`${origin}/`, { waitUntil: "load" })
      return [await page.title(), await page.getByRole("heading").textContent()]
    },
    verify: equals(["Shop", "Shop"])
  },
  {
    name: "resources",
    description: "Navigate to a document with 100 uncached images, wait for load, then count loaded images",
    strider: Effect.fnUntraced(function*(page, origin) {
      yield* page.goto(`${origin}/many?n=100`, { waitUntil: "load" })
      return yield* page.evaluateInMainWorld(() => [...document.images].filter((img) => img.naturalWidth > 0).length)
    }),
    playwright: async (page, origin) => {
      await page.goto(`${origin}/many?n=100`, { waitUntil: "load" })
      return page.evaluate(() => [...document.images].filter((img) => img.naturalWidth > 0).length)
    },
    verify: equals(100)
  },
  {
    name: "routed-scripts",
    description: "With a route the page's requests don't match, navigate to a document with 100 scripts through load",
    prepareStrider: (page) => page.route("**/never-requested", () => Route.abort()),
    preparePlaywright: (page) => page.route("**/never-requested", (route) => route.abort()),
    strider: Effect.fnUntraced(function*(page, origin) {
      yield* page.goto(`${origin}/scripts?n=100`, { waitUntil: "load" })
      return yield* page.evaluateInMainWorld(() => Reflect.get(window, "loaded"))
    }),
    playwright: async (page, origin) => {
      await page.goto(`${origin}/scripts?n=100`, { waitUntil: "load" })
      return page.evaluate(() => Reflect.get(window, "loaded"))
    },
    verify: equals(100)
  },
  {
    name: "routed-workers",
    description:
      "With a route the page's requests don't match, navigate to a document that starts 20 dedicated workers, " +
      "then wait until each has answered",
    prepareStrider: (page) => page.route("**/never-requested", () => Route.abort()),
    preparePlaywright: (page) => page.route("**/never-requested", (route) => route.abort()),
    strider: Effect.fnUntraced(function*(page, origin) {
      yield* page.goto(`${origin}/workers?n=20`, { waitUntil: "load" })
      return yield* page.evaluateInMainWorld(() => Reflect.get(window, "started") as Promise<number>)
    }),
    playwright: async (page, origin) => {
      await page.goto(`${origin}/workers?n=20`, { waitUntil: "load" })
      return page.evaluate(() => Reflect.get(window, "started") as Promise<number>)
    },
    verify: equals(20)
  },
  {
    name: "evaluate",
    description: "20 sequential main-world evaluations returning a small object (ms per batch)",
    strider: (page) =>
      Effect.forEach(Array.from({ length: 20 }), () => page.evaluateInMainWorld(() => ({ answer: 42 }))),
    playwright: async (page) => {
      const values = []
      for (let i = 0; i < 20; i++) values.push(await page.evaluate(() => ({ answer: 42 })))
      return values
    },
    verify: equals(Array.from({ length: 20 }, () => ({ answer: 42 })))
  },
  {
    name: "evaluate-warm",
    description:
      "20 sequential main-world evaluations returning a small object after one untimed no-op warmup (ms per batch)",
    prepareStrider: (page) => page.evaluateInMainWorld(() => 0),
    preparePlaywright: (page) => page.evaluate(() => 0),
    strider: (page) =>
      Effect.forEach(Array.from({ length: 20 }), () => page.evaluateInMainWorld(() => ({ answer: 42 }))),
    playwright: async (page) => {
      const values = []
      for (let i = 0; i < 20; i++) values.push(await page.evaluate(() => ({ answer: 42 })))
      return values
    },
    verify: equals(Array.from({ length: 20 }, () => ({ answer: 42 })))
  },
  {
    name: "locator-read",
    description: "20 sequential role locator text reads (ms per batch)",
    strider: (page) => Effect.forEach(Array.from({ length: 20 }), () => page.getByRole("heading").readText),
    playwright: async (page) => {
      const values = []
      for (let i = 0; i < 20; i++) values.push(await page.getByRole("heading").textContent())
      return values
    },
    verify: equals(Array.from({ length: 20 }, () => "Benchmark"))
  },
  {
    name: "role-presentation",
    description: "20 role counts over 100 presentational headings with focusable decimal tabindex (ms per batch)",
    prepareStrider: (page) => page.evaluateInMainWorld(presentationHeadings),
    preparePlaywright: (page) => page.evaluate(presentationHeadings),
    strider: (page) => Effect.forEach(Array.from({ length: 20 }), () => page.getByRole("heading").count),
    playwright: async (page) => {
      const counts = []
      for (let i = 0; i < 20; i++) counts.push(await page.getByRole("heading").count())
      return counts
    },
    verify: equals(Array.from({ length: 20 }, () => 100))
  },
  {
    name: "locator-values",
    description: "20 sequential independent input value reads across distinct elements (ms per batch)",
    fixture: "/benchmark-reads?n=20",
    strider: (page) =>
      Effect.forEach(Array.from({ length: 20 }, (_, i) => i), (i) => page.locator(`#field-${i}`).readValue),
    playwright: async (page) => {
      const values = []
      for (let i = 0; i < 20; i++) values.push(await page.locator(`#field-${i}`).inputValue())
      return values
    },
    verify: equals(Array.from({ length: 20 }, (_, i) => `Value ${i} café`))
  },
  ...snapshots,
  {
    name: "click-scroll-layout",
    description:
      "Click a reachable button inside an overflowing scroller with default actionability, then read its counter",
    fixture: "/benchmark-scroll-layout",
    strider: Effect.fnUntraced(function*(page) {
      yield* page.getByRole("button", { name: "Increment" }).click()
      return yield* page.locator("#count").readText
    }),
    playwright: async (page) => {
      await page.getByRole("button", { name: "Increment" }).click()
      return page.locator("#count").textContent()
    },
    verify: equals("1")
  },
  {
    name: "click",
    description: "Click a button with default actionability, then read its counter",
    strider: Effect.fnUntraced(function*(page) {
      yield* page.getByRole("button", { name: "Increment" }).click()
      return yield* page.locator("#count").readText
    }),
    playwright: async (page) => {
      await page.getByRole("button", { name: "Increment" }).click()
      return page.locator("#count").textContent()
    },
    verify: equals("1")
  },
  ...[false, true].map((cross): Case => ({
    name: cross ? "click-in-cross-site-frame" : "click-in-frame",
    description: `Click a button in a still ${
      cross ? "cross-site" : "same-origin"
    } iframe with default actionability, then read the frame's counter`,
    fixture: cross ? "/benchmark-frame-click?cross" : "/benchmark-frame-click",
    strider: Effect.fnUntraced(function*(page) {
      const frame = page.frame(page.locator("#frame"))
      yield* frame.getByRole("button", { name: "Increment" }).click()
      return yield* frame.locator("#count").readText
    }),
    playwright: async (page) => {
      const frame = page.frameLocator("#frame")
      await frame.getByRole("button", { name: "Increment" }).click()
      return frame.locator("#count").textContent()
    },
    verify: equals("1")
  })),
  ...[false, true].map((frame): Case => ({
    name: frame ? "mouse-click-cross-site-frame" : "mouse-click",
    description: frame
      ? "Click a button by its coordinates on a page with a cross-site frame, then read its counter"
      : "Click a button by its coordinates, then read its counter",
    fixture: frame ? "/benchmark-mouse?frame" : "/benchmark-mouse",
    strider: Effect.fnUntraced(function*(page) {
      yield* page.mouse.click({ x: 60, y: 25 })
      return yield* page.locator("#count").readText
    }),
    playwright: async (page) => {
      await page.mouse.click(60, 25)
      return page.locator("#count").textContent()
    },
    verify: equals("1")
  })),
  {
    name: "mouse-click-in-cross-site-frame",
    description: "Click a button by its coordinates inside a cross-site frame, then read the frame's counter",
    fixture: "/benchmark-mouse?frame=drawn",
    // A click into a cross-site frame on the page's session reaches the page's iframe element until the browser's
    // hit-test data includes the frame, which two animation frames in it don't guarantee. So the timed click waits
    // until the frame has drawn and has received the pointer: Playwright's page-session moves reach it only then
    prepareStrider: Effect.fnUntraced(function*(page) {
      yield* page.locator("#drawn").pipe(Expect.toHaveText("drawn"))
      yield* page.mouse.move({ x: 150, y: 100 })
      yield* page.mouse.move({ x: 260, y: 100 })
      yield* page.locator("#routed").pipe(Expect.toHaveText("routed"))
    }),
    preparePlaywright: async (page) => {
      await page.locator("#drawn").filter({ hasText: "drawn" }).waitFor()
      const deadline = Date.now() + 5000
      while (await page.locator("#routed").textContent() !== "routed") {
        if (Date.now() > deadline) throw new Error("The cross-site frame never received the pointer")
        await page.mouse.move(150, 100)
        await page.mouse.move(260, 100)
      }
    },
    strider: Effect.fnUntraced(function*(page) {
      yield* page.mouse.click({ x: 260, y: 25 })
      return yield* page.frame(page.locator("#frame")).locator("#count").readText
    }),
    playwright: async (page) => {
      await page.mouse.click(260, 25)
      return page.frameLocator("#frame").locator("#count").textContent()
    },
    verify: equals("1")
  },
  {
    name: "mouse-move-cross-site-frame",
    description:
      "Move the pointer in 20 steps across a page and through a cross-site frame, then read the page's counter",
    fixture: "/benchmark-mouse?frame=drawn",
    // The moves start once the frame has run two animation frames, which it reports itself, with no input
    prepareStrider: (page) => page.locator("#drawn").pipe(Expect.toHaveText("drawn")),
    preparePlaywright: (page) => page.locator("#drawn").filter({ hasText: "drawn" }).waitFor(),
    strider: Effect.fnUntraced(function*(page) {
      yield* page.mouse.move({ x: 150, y: 100 })
      yield* page.mouse.move({ x: 700, y: 100 }, { steps: 20 })
      return yield* page.locator("#count").readText
    }),
    playwright: async (page) => {
      await page.mouse.move(150, 100)
      await page.mouse.move(700, 100, { steps: 20 })
      return page.locator("#count").textContent()
    },
    verify: equals("0")
  },
  {
    name: "fill",
    description: "Fill a labeled input with default actionability, then read its value",
    strider: Effect.fnUntraced(function*(page) {
      yield* page.getByLabel("Name").fill("Strider benchmark")
      return yield* page.getByLabel("Name").readValue
    }),
    playwright: async (page) => {
      await page.getByLabel("Name").fill("Strider benchmark")
      return page.getByLabel("Name").inputValue()
    },
    verify: equals("Strider benchmark")
  },
  {
    name: "visible",
    description: "Wait for an already visible heading using each library's visibility wait",
    strider: (page) => page.getByRole("heading").pipe(Expect.toBeVisible, Effect.as(undefined)),
    playwright: (page) => page.getByRole("heading").waitFor({ state: "visible" }),
    verify: equals(undefined)
  },
  ...[1, 20].map((count): Case => ({
    name: count === 1 ? "visible-delayed" : "visible-many",
    description: `Arm a 100ms DOM update, then await ${count} concurrent visibility waits (ms per batch)`,
    strider: Effect.fnUntraced(function*(page) {
      yield* page.evaluateInMainWorld(() => {
        setTimeout(() => {
          const element = document.createElement("p")
          element.id = "ready"
          element.textContent = "Ready"
          document.body.append(element)
        }, 100)
      })
      return yield* Effect.forEach(
        Array.from({ length: count }),
        () => page.locator("#ready").pipe(Expect.toBeVisible, Effect.as("Ready")),
        { concurrency: "unbounded" }
      )
    }),
    playwright: async (page) => {
      await page.evaluate(() => {
        setTimeout(() => {
          const element = document.createElement("p")
          element.id = "ready"
          element.textContent = "Ready"
          document.body.append(element)
        }, 100)
      })
      return Promise.all(Array.from({ length: count }, async () => {
        await page.locator("#ready").waitFor({ state: "visible" })
        return "Ready"
      }))
    },
    verify: equals(Array.from({ length: count }, () => "Ready"))
  })),
  {
    name: "console-many",
    description: "Register 20 one-shot console subscriptions, emit one event, await all and release subscriptions",
    strider: (page) =>
      Effect.scoped(Effect.gen(function*() {
        const waits = yield* Effect.forEach(
          Array.from({ length: 20 }),
          () => ConsoleMessage.next(page, { text: "observation-ready" })
        )
        yield* page.evaluateInMainWorld(() => console.log("observation-ready"))
        return yield* Effect.forEach(waits, (wait) => wait.pipe(Effect.map((message) => message.text)))
      })),
    playwright: async (page) => {
      const waits = Array.from(
        { length: 20 },
        () => page.waitForEvent("console", { predicate: (message) => message.text() === "observation-ready" })
      )
      await page.evaluate(() => console.log("observation-ready"))
      return Promise.all(waits.map(async (wait) => (await wait).text()))
    },
    verify: equals(Array.from({ length: 20 }, () => "observation-ready"))
  },
  {
    name: "screenshot",
    description: "Capture a 1280 by 720 viewport as PNG at device scale 1",
    strider: (page) => page.screenshot(),
    playwright: (page) => page.screenshot({ type: "png" }),
    prepareStrider: (page) => page.evaluateInMainWorld(prepareViewportCapture),
    preparePlaywright: (page) => page.evaluate(prepareViewportCapture),
    verify: (value) => verifyViewportPng(value)
  }
]

const prepareCapture = () => {
  document.body.style.cssText = "margin:0;width:1280px;height:2880px;background:rgb(12,34,56)"
  document.body.innerHTML =
    "<div id=\"capture\" style=\"position:absolute;left:20px;top:30px;width:320px;height:180px;background:rgb(200,100,50)\"></div>"
}
const prepareDenseCapture = () => {
  document.body.style.cssText = "margin:0;width:1280px;height:2880px"
  document.body.innerHTML = "<canvas width=\"1280\" height=\"2880\" style=\"display:block\"></canvas>"
  const context = document.querySelector("canvas")!.getContext("2d")!
  const image = context.createImageData(1280, 2880)
  let seed = 42
  for (let at = 0; at < image.data.length; at += 4) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    image.data[at] = seed & 255
    image.data[at + 1] = (seed >>> 8) & 255
    image.data[at + 2] = (seed >>> 16) & 255
    image.data[at + 3] = 255
  }
  image.data.set([12, 34, 56, 255], 0)
  context.putImageData(image, 0, 0)
}
const verifyPng = (width: number, height: number, rgb?: ReadonlyArray<number>) => (value: unknown) => {
  assert.ok(value instanceof Uint8Array)
  const bytes = Buffer.from(value)
  assert.equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a")
  assert.equal(bytes.readUInt32BE(16), width)
  assert.equal(bytes.readUInt32BE(20), height)
  if (rgb !== undefined) {
    assert.equal(bytes[24], 8, "8-bit PNG")
    assert.ok(bytes[25] === 2 || bytes[25] === 6, "RGB or RGBA PNG")
    const chunks = []
    for (let at = 8; at < bytes.length;) {
      const length = bytes.readUInt32BE(at)
      if (bytes.toString("ascii", at + 4, at + 8) === "IDAT") chunks.push(bytes.subarray(at + 8, at + 8 + length))
      at += length + 12
    }
    // At the first pixel all PNG filter predictors are zero.
    const raw = inflateSync(Buffer.concat(chunks))
    assert.deepEqual([...raw.subarray(1, 4)], rgb)
  }
}
// Reconstruct every PNG row and compare every dense-fixture pixel, outside the timer. Chromium may
// choose RGB or RGBA and any of the five PNG row filters; compressed bytes themselves are not stable.
const verifyPngRows = (
  value: unknown,
  width: number,
  height: number,
  visit: (row: Uint8Array, y: number, channels: number) => void
) => {
  verifyPng(width, height)(value)
  const bytes = Buffer.from(value as Uint8Array)
  assert.equal(bytes[28], 0, "non-interlaced PNG")
  assert.equal(bytes[24], 8, "8-bit PNG")
  assert.ok(bytes[25] === 2 || bytes[25] === 6, "RGB or RGBA PNG")
  const channels = bytes[25] === 6 ? 4 : 3
  const chunks = []
  for (let at = 8; at < bytes.length;) {
    const length = bytes.readUInt32BE(at)
    if (bytes.toString("ascii", at + 4, at + 8) === "IDAT") chunks.push(bytes.subarray(at + 8, at + 8 + length))
    at += length + 12
  }
  const raw = inflateSync(Buffer.concat(chunks))
  const stride = width * channels
  assert.equal(raw.length, (stride + 1) * height)
  let previous = new Uint8Array(stride)
  let row = new Uint8Array(stride)
  for (let y = 0; y < height; y++) {
    const offset = y * (stride + 1)
    const filter = raw[offset]!
    assert.ok(filter <= 4, "valid PNG filter")
    for (let x = 0; x < stride; x++) {
      const left = x < channels ? 0 : row[x - channels]!
      const up = previous[x]!
      const upperLeft = x < channels ? 0 : previous[x - channels]!
      let predictor = 0
      if (filter === 1) predictor = left
      else if (filter === 2) predictor = up
      else if (filter === 3) predictor = Math.floor((left + up) / 2)
      else if (filter === 4) {
        const p = left + up - upperLeft
        const a = Math.abs(p - left)
        const b = Math.abs(p - up)
        const c = Math.abs(p - upperLeft)
        predictor = a <= b && a <= c ? left : b <= c ? up : upperLeft
      }
      row[x] = (raw[offset + 1 + x]! + predictor) & 255
    }
    visit(row, y, channels)
    const swap = previous
    previous = row
    row = swap
  }
}
const verifyDensePng = (value: unknown) => {
  let seed = 42
  verifyPngRows(value, 1280, 2880, (row, y, channels) => {
    for (let x = 0; x < 1280; x++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      const at = x * channels
      const first = x === 0 && y === 0
      // Avoid millions of assertion allocations; report the first differing coordinate.
      if (
        row[at] !== (first ? 12 : seed & 255) || row[at + 1] !== (first ? 34 : (seed >>> 8) & 255) ||
        row[at + 2] !== (first ? 56 : (seed >>> 16) & 255) || (channels === 4 && row[at + 3] !== 255)
      ) {
        assert.fail(`Dense PNG differs at ${x},${y}`)
      }
    }
  })
}

// Static marker preparation is outside timing; no frames, waits or additional capture calls are added.
const prepareViewportCapture = () => {
  for (const [left, color] of [[0, "rgb(200,40,60)"], [600, "rgb(30,170,90)"], [1216, "rgb(50,80,220)"]] as const) {
    const marker = document.createElement("div")
    marker.style.cssText =
      `position:fixed;left:${left}px;top:650px;width:64px;height:64px;background:${color};z-index:2147483647;pointer-events:none`
    document.body.append(marker)
  }
}
const verifyViewportPng = (value: unknown) =>
  verifyPngRows(value, 1280, 720, (row, y, channels) => {
    if (y < 650 || y >= 714) return
    for (const [left, rgb] of [[0, [200, 40, 60]], [600, [30, 170, 90]], [1216, [50, 80, 220]]] as const) {
      for (let x = left; x < left + 64; x++) {
        const at = x * channels
        if (
          row[at] !== rgb[0] || row[at + 1] !== rgb[1] || row[at + 2] !== rgb[2] ||
          (channels === 4 && row[at + 3] !== 255)
        ) assert.fail(`Viewport PNG differs at ${x},${y}`)
      }
    }
  })
export const captureCases: ReadonlyArray<Case> = [
  {
    name: "screenshot-dense",
    description: "Capture a seeded dense 1280 by 2880 canvas full page as PNG; setup excluded",
    prepareStrider: (page) => page.evaluateInMainWorld(prepareDenseCapture),
    preparePlaywright: (page) => page.evaluate(prepareDenseCapture),
    strider: (page) => page.screenshot({ area: "fullPage" }),
    playwright: (page) => page.screenshot({ type: "png", fullPage: true }),
    verify: verifyDensePng
  },
  {
    name: "screenshot-repeated",
    prepareStrider: (page) => page.evaluateInMainWorld(prepareViewportCapture),
    preparePlaywright: (page) => page.evaluate(prepareViewportCapture),
    description: "Five sequential viewport PNG captures on one prepared page (ms per batch)",
    strider: (page) => Effect.forEach(Array.from({ length: 5 }), () => page.screenshot()),
    playwright: async (page) => {
      const images = []
      for (let i = 0; i < 5; i++) images.push(await page.screenshot({ type: "png" }))
      return images
    },
    verify: (value) => {
      assert.ok(Array.isArray(value))
      assert.equal(value.length, 5)
      value.forEach(verifyViewportPng)
    }
  },
  {
    name: "screenshot-large",
    description: "Capture a prepared 1280 by 2880 full page as PNG; fixture setup excluded",
    prepareStrider: (page) => page.evaluateInMainWorld(prepareCapture),
    preparePlaywright: (page) => page.evaluate(prepareCapture),
    strider: (page) => page.screenshot({ area: "fullPage" }),
    playwright: (page) => page.screenshot({ type: "png", fullPage: true }),
    verify: verifyPng(1280, 2880, [12, 34, 56])
  },
  {
    name: "screenshot-element",
    description: "Capture a prepared visible 320 by 180 element as PNG; fixture setup excluded",
    prepareStrider: (page) => page.evaluateInMainWorld(prepareCapture),
    preparePlaywright: (page) => page.evaluate(prepareCapture),
    strider: (page) => page.screenshot({ area: { element: page.locator("#capture") } }),
    playwright: (page) => page.locator("#capture").screenshot({ type: "png" }),
    verify: verifyPng(320, 180, [200, 100, 50])
  }
]
