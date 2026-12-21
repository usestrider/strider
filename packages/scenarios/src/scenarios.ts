/**
 * The scenarios, each written twice: with Strider and with Playwright, doing the same work against the same stock
 * browser, so the two can be compared. Most run on the local site (`site.ts`); the ones that visit a public demo
 * site (The Internet, SauceDemo, Books to Scrape, TodoMVC) set up their own replay of its recording, so a run sends
 * nothing to anyone.
 *
 * Each implementation sits between `#region <scenario>/<library>` markers, which the report copies into
 * RESULTS.md side by side. Each returns what it read, which the report compares.
 */
import {
  Browser,
  Dialog,
  Expect,
  FileInput,
  Har,
  NetworkResponse,
  PageNavigation,
  Popup,
  Route
} from "@usestrider/browser"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage"
import * as Option from "effect/Option"
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import * as Schema from "effect/Schema"
import type * as Scope from "effect/Scope"
import type * as Playwright from "playwright-core"

/** What a Strider scenario needs: the browser, a scope for its pages, a file system for HARs, and processes. */
export type StriderNeeds =
  | Browser.Browser
  | Scope.Scope
  | FileSystem.FileSystem
  | ChildProcessSpawner.ChildProcessSpawner

export type Scenario =
  & {
    readonly name: string
    readonly title: string
    /** What the Strider program shows, above its code in the report. */
    readonly description: string
    /** The value both implementations must return. */
    readonly expected: string
    /** What writing it found, shown under its code. */
    readonly note?: string
    /** Why the scenario is left out of a Firefox run, where it can't run */
    readonly chromiumOnly?: string
    /** The Strider program: given the local site's address and where the files are */
    readonly strider: (origin: string, files: Files) => Effect.Effect<string, unknown, StriderNeeds>
    /** Its twin, doing the same work with Playwright */
    readonly playwright: (browser: Playwright.Browser, origin: string, files: Files) => Promise<string>
  }
  & (
    | { readonly recording?: undefined; readonly requiredPages?: undefined }
    | {
      /** A public demo site, replayed from `.data/scenarios/<recording>.har`. */
      readonly recording: keyof typeof recordings
      /** Exact GET page URLs needed by this scenario, including navigation destinations. */
      readonly requiredPages: ReadonlyArray<string>
    }
  )

/** Where a program may write a file, and where the recordings are. */
export interface Files {
  readonly temporary: (name: string) => string
  readonly recording: (name: string) => string
}

// #region readme/strider
const readmeStrider = Effect.fn("readme")(function*(origin: string) {
  const page = yield* Browser.newPage()
  yield* page.goto(`${origin}/`)
  yield* page.getByRole("button", { name: "Add to cart" }).click()
  yield* page.getByText("Added to cart").pipe(Expect.toBeVisible)
  return yield* page.locator("#out").readText
})
// #endregion

// #region readme/playwright
const readmePlaywright = async (browser: Playwright.Browser, origin: string) => {
  const page = await browser.newPage()
  try {
    await page.goto(`${origin}/`)
    await page.getByRole("button", { name: "Add to cart" }).click()
    await page.getByText("Added to cart").waitFor()
    return (await page.locator("#out").textContent()) ?? ""
  } finally {
    await page.close()
  }
}
// #endregion

// #region login/strider
const loginStrider = Effect.fn("login")(function*(origin: string) {
  const state = yield* Effect.scoped(Effect.gen(function*() {
    const page = yield* Browser.newPage()
    yield* page.goto(`${origin}/login`)
    yield* page.getByLabel("Email").fill("me@example.com")
    yield* page.getByLabel("Password").fill("hunter2")
    yield* page.getByRole("button", { name: "Sign in" }).click()
    yield* page.getByText("Welcome").pipe(Expect.toBeVisible)
    return yield* page.context.exportStorageState
  }))
  const page = yield* Browser.newPage({ storageState: state })
  yield* page.goto(`${origin}/account`)
  yield* page.getByText("theme: dark").pipe(Expect.toBeVisible)
  return yield* page.getByRole("heading").readText
})
// #endregion

// #region login/playwright
const loginPlaywright = async (browser: Playwright.Browser, origin: string) => {
  const first = await browser.newContext()
  let state: Awaited<ReturnType<Playwright.BrowserContext["storageState"]>>
  try {
    const page = await first.newPage()
    await page.goto(`${origin}/login`)
    await page.getByLabel("Email").fill("me@example.com")
    await page.getByLabel("Password").fill("hunter2")
    await page.getByRole("button", { name: "Sign in" }).click()
    await page.getByText("Welcome").waitFor()
    state = await first.storageState()
  } finally {
    await first.close()
  }
  const context = await browser.newContext({ storageState: state })
  try {
    const page = await context.newPage()
    await page.goto(`${origin}/account`)
    await page.getByText("theme: dark").waitFor()
    return (await page.getByRole("heading").textContent()) ?? ""
  } finally {
    await context.close()
  }
}
// #endregion

// #region popup/strider
const popupStrider = Effect.fn("popup")(function*(origin: string) {
  const page = yield* Browser.newPage()
  yield* page.goto(`${origin}/connect`)
  const popups = yield* Popup.next(page)
  yield* page.getByText("Connect account").click()
  const popup = yield* popups
  yield* Dialog.handle(popup, Dialog.acceptAll)
  yield* popup.getByRole("button", { name: "Allow" }).click()
  yield* popup.getByText("Allowed").pipe(Expect.toBeVisible)
  return yield* popup.locator("#out").readText
})
// #endregion

// #region popup/playwright
const popupPlaywright = async (browser: Playwright.Browser, origin: string) => {
  const page = await browser.newPage()
  try {
    await page.goto(`${origin}/connect`)
    const popupOpened = page.waitForEvent("popup")
    await page.getByText("Connect account").click()
    const popup = await popupOpened
    popup.on("dialog", (dialog) => dialog.accept())
    await popup.getByRole("button", { name: "Allow" }).click()
    await popup.getByText("Allowed").waitFor()
    return (await popup.locator("#out").textContent()) ?? ""
  } finally {
    await page.close()
  }
}
// #endregion

// #region block/strider
const blockStrider = Effect.fn("block")(function*(origin: string) {
  const page = yield* Browser.newPage()
  yield* page.route(`${origin}/analytics/**`, () => Route.abort())
  yield* page.goto(`${origin}/tracked`)
  yield* page.getByText("analytics blocked").pipe(Expect.toBeVisible)
  return yield* page.locator("#out").readText
})
// #endregion

// #region block/playwright
const blockPlaywright = async (browser: Playwright.Browser, origin: string) => {
  const page = await browser.newPage()
  try {
    await page.route(`${origin}/analytics/**`, (route) => route.abort())
    await page.goto(`${origin}/tracked`)
    await page.getByText("analytics blocked").waitFor()
    return (await page.locator("#out").textContent()) ?? ""
  } finally {
    await page.close()
  }
}
// #endregion

// #region upload/strider
const uploadStrider = Effect.fn("upload")(function*(origin: string) {
  const page = yield* Browser.newPage()
  yield* page.goto(`${origin}/upload`)
  yield* page.getByLabel("Receipt").setInputFiles([
    FileInput.bytes("receipt.txt", "text/plain", new TextEncoder().encode("paid"))
  ])
  yield* page.getByText("receipt.txt:4").pipe(Expect.toBeVisible)
  return yield* page.locator("#out").readText
})
// #endregion

// #region upload/playwright
const uploadPlaywright = async (browser: Playwright.Browser, origin: string) => {
  const page = await browser.newPage()
  try {
    await page.goto(`${origin}/upload`)
    await page.getByLabel("Receipt").setInputFiles({
      name: "receipt.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("paid")
    })
    await page.getByText("receipt.txt:4").waitFor()
    return (await page.locator("#out").textContent()) ?? ""
  } finally {
    await page.close()
  }
}
// #endregion

// #region response/strider
const Cart = Schema.Struct({
  items: Schema.Array(Schema.Struct({ sku: Schema.String, quantity: Schema.Number }))
})

const responseStrider = Effect.fn("response")(function*(origin: string) {
  const page = yield* Browser.newPage()
  yield* page.goto(`${origin}/cart`)
  const added = yield* NetworkResponse.next(page, {
    url: `${origin}/api/cart`,
    method: "POST",
    body: HttpIncomingMessage.schemaBodyJson(Cart)
  })
  yield* page.getByRole("button", { name: "Add to cart" }).click()
  const { body } = yield* added
  return body.items.map((item) => `${item.sku} × ${item.quantity}`).join(", ")
})
// #endregion

// #region response/playwright
const responsePlaywright = async (browser: Playwright.Browser, origin: string) => {
  const page = await browser.newPage()
  try {
    await page.goto(`${origin}/cart`)
    const added = page.waitForResponse((response) =>
      response.url() === `${origin}/api/cart` && response.request().method() === "POST"
    )
    await page.getByRole("button", { name: "Add to cart" }).click()
    const response = await added
    const cart = (await response.json()) as { items: ReadonlyArray<{ sku: string; quantity: number }> }
    return cart.items.map((item) => `${item.sku} × ${item.quantity}`).join(", ")
  } finally {
    await page.close()
  }
}
// #endregion

// #region navigation/strider
const navigationStrider = Effect.fn("navigation")(function*(origin: string) {
  const page = yield* Browser.newPage()
  yield* page.goto(`${origin}/home`)
  const orders = yield* PageNavigation.next(page, { url: `${origin}/orders` })
  yield* page.getByRole("link", { name: "Orders" }).click()
  yield* orders
  return yield* page.getByRole("heading").readText
})
// #endregion

// #region navigation/playwright
const navigationPlaywright = async (browser: Playwright.Browser, origin: string) => {
  const page = await browser.newPage()
  try {
    await page.goto(`${origin}/home`)
    await page.getByRole("link", { name: "Orders" }).click()
    await page.waitForURL(`${origin}/orders`)
    return (await page.getByRole("heading").textContent()) ?? ""
  } finally {
    await page.close()
  }
}
// #endregion

// #region har/strider
const harStrider = Effect.fn("har")(function*(origin: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* fs.makeTempFileScoped({ suffix: ".har" })
  yield* Effect.scoped(Effect.gen(function*() {
    const page = yield* Browser.newPage()
    const har = yield* Har.record(page, { content: "embed" })
    yield* page.goto(`${origin}/report`)
    yield* page.getByText("42 sold").pipe(Expect.toBeVisible)
    yield* har.entries.waitFor((count) => count >= 2)
    yield* har.exportHar(path)
  }))
  const page = yield* Browser.newPage()
  yield* page.route("**/*", yield* Route.fromHar(path))
  yield* page.goto(`${origin}/report`)
  yield* page.getByText("42 sold").pipe(Expect.toBeVisible)
  return yield* page.locator("#out").readText
})
// #endregion

// #region har/playwright
const harPlaywright = async (browser: Playwright.Browser, origin: string, files: Files) => {
  const path = files.temporary("report-playwright.har")
  const recording = await browser.newContext({ recordHar: { path, content: "embed" } })
  try {
    const page = await recording.newPage()
    await page.goto(`${origin}/report`)
    await page.getByText("42 sold").waitFor()
  } finally {
    await recording.close()
  }
  const context = await browser.newContext()
  try {
    await context.routeFromHAR(path, { notFound: "abort" })
    const page = await context.newPage()
    await page.goto(`${origin}/report`)
    await page.getByText("42 sold").waitFor()
    return (await page.locator("#out").textContent()) ?? ""
  } finally {
    await context.close()
  }
}
// #endregion

// #region the-internet/strider
const theInternet = "https://the-internet.herokuapp.com"

const theInternetStrider = Effect.fn("the-internet")(function*(_: string, files: Files) {
  const context = yield* Browser.newContext()
  yield* context.route("**/*", yield* Route.fromHar(files.recording("the-internet")))
  const page = yield* context.newPage
  yield* page.goto(`${theInternet}/login`)
  yield* page.getByLabel("Username").fill("tomsmith")
  yield* page.getByLabel("Password").fill("SuperSecretPassword!")
  yield* page.getByRole("button", { name: "Login" }).click()
  yield* page.getByText("You logged into a secure area!").pipe(Expect.toBeVisible)
  return yield* page.getByRole("heading", { level: 2 }).readText
})
// #endregion

// #region the-internet/playwright
const theInternetPlaywright = async (browser: Playwright.Browser, _: string, files: Files) => {
  const context = await browser.newContext()
  try {
    await context.routeFromHAR(files.recording("the-internet"), { notFound: "abort" })
    const page = await context.newPage()
    await page.goto(`${theInternet}/login`)
    await page.getByLabel("Username").fill("tomsmith")
    await page.getByLabel("Password").fill("SuperSecretPassword!")
    await page.getByRole("button", { name: "Login" }).click()
    await page.getByText("You logged into a secure area!").waitFor()
    return (await page.getByRole("heading", { level: 2 }).textContent()) ?? ""
  } finally {
    await context.close()
  }
}
// #endregion

// #region controls/strider
const controls = "https://the-internet.herokuapp.com/dynamic_controls"

const controlsStrider = Effect.fn("controls")(function*(_: string, files: Files) {
  const context = yield* Browser.newContext()
  yield* context.route("**/*", yield* Route.fromHar(files.recording("the-internet")))
  const page = yield* context.newPage
  yield* page.goto(controls)
  yield* page.getByRole("button", { name: "Enable" }).click()
  // A script enables the box three seconds later: fill waits for it
  const input = page.getByRole("textbox")
  yield* input.fill("Strider")
  yield* page.getByText("It's enabled!").pipe(Expect.toBeVisible)
  return yield* input.readValue
})
// #endregion

// #region controls/playwright
const controlsPlaywright = async (browser: Playwright.Browser, _: string, files: Files) => {
  const context = await browser.newContext()
  try {
    await context.routeFromHAR(files.recording("the-internet"), { notFound: "abort" })
    const page = await context.newPage()
    await page.goto(controls)
    await page.getByRole("button", { name: "Enable" }).click()
    const input = page.getByRole("textbox")
    await input.fill("Strider")
    await page.getByText("It's enabled!").waitFor()
    return await input.inputValue()
  } finally {
    await context.close()
  }
}
// #endregion

const saucedemo = "https://www.saucedemo.com/"

// #region saucedemo/strider
const saucedemoStrider = Effect.fn("saucedemo")(function*(_: string, files: Files) {
  const context = yield* Browser.newContext()
  yield* context.route("**/*", yield* Route.fromHar(files.recording("saucedemo")))
  const page = yield* context.newPage
  yield* page.goto(saucedemo)
  yield* page.getByPlaceholder("Username").fill("standard_user")
  yield* page.getByPlaceholder("Password").fill("secret_sauce")
  yield* page.getByRole("button", { name: "Login" }).click()
  yield* page.locator(".inventory_item").first.pipe(Expect.toBeVisible)
  yield* page.locator("[data-test='product-sort-container']").selectOption({ value: "lohi" })
  for (let i = 0; i < 3; i++) {
    yield* page.locator(".inventory_item").nth(i).getByRole("button", { name: "Add to cart" }).click()
  }
  yield* page.locator(".shopping_cart_link").click()
  yield* page.locator(".cart_item").first.pipe(Expect.toBeVisible)
  yield* page.locator(".cart_item").first.getByRole("button", { name: "Remove" }).click()
  yield* page.getByRole("button", { name: "Checkout" }).click()
  yield* page.getByPlaceholder("First Name").fill("Ada")
  yield* page.getByPlaceholder("Last Name").fill("Lovelace")
  yield* page.getByPlaceholder("Zip/Postal Code").fill("90210")
  yield* page.getByRole("button", { name: "Continue" }).click()
  yield* page.locator(".summary_total_label").pipe(Expect.toBeVisible)
  const itemCount = yield* page.locator(".cart_item").count
  const total = yield* page.locator(".summary_total_label").readText
  yield* page.getByRole("button", { name: "Finish" }).click()
  yield* page.locator(".complete-header").pipe(Expect.toBeVisible)
  const heading = yield* page.locator(".complete-header").readText
  return `${itemCount} | ${total} | ${heading}`
})
// #endregion

// #region saucedemo/playwright
const saucedemoPlaywright = async (browser: Playwright.Browser, _: string, files: Files) => {
  const context = await browser.newContext()
  try {
    await context.routeFromHAR(files.recording("saucedemo"), { notFound: "abort" })
    const page = await context.newPage()
    await page.goto(saucedemo)
    await page.getByPlaceholder("Username").fill("standard_user")
    await page.getByPlaceholder("Password").fill("secret_sauce")
    await page.getByRole("button", { name: "Login" }).click()
    await page.locator(".inventory_item").first().waitFor()
    await page.locator("[data-test='product-sort-container']").selectOption("lohi")
    for (let i = 0; i < 3; i++) {
      await page.locator(".inventory_item").nth(i).getByRole("button", { name: "Add to cart" }).click()
    }
    await page.locator(".shopping_cart_link").click()
    await page.locator(".cart_item").first().waitFor()
    await page.locator(".cart_item").first().getByRole("button", { name: "Remove" }).click()
    await page.getByRole("button", { name: "Checkout" }).click()
    await page.getByPlaceholder("First Name").fill("Ada")
    await page.getByPlaceholder("Last Name").fill("Lovelace")
    await page.getByPlaceholder("Zip/Postal Code").fill("90210")
    await page.getByRole("button", { name: "Continue" }).click()
    await page.locator(".summary_total_label").waitFor()
    const itemCount = await page.locator(".cart_item").count()
    const total = (await page.locator(".summary_total_label").textContent()) ?? ""
    await page.getByRole("button", { name: "Finish" }).click()
    await page.locator(".complete-header").waitFor()
    const heading = (await page.locator(".complete-header").textContent()) ?? ""
    return `${itemCount} | ${total} | ${heading}`
  } finally {
    await context.close()
  }
}
// #endregion

const booksHome = "https://books.toscrape.com/"
const booksCategories = [
  {
    name: "Mystery",
    page1: "https://books.toscrape.com/catalogue/category/books/mystery_3/index.html",
    page2: "https://books.toscrape.com/catalogue/category/books/mystery_3/page-2.html"
  },
  {
    name: "Historical Fiction",
    page1: "https://books.toscrape.com/catalogue/category/books/historical-fiction_4/index.html",
    page2: "https://books.toscrape.com/catalogue/category/books/historical-fiction_4/page-2.html"
  }
] as const

const parsePence = (price: string): number => {
  const match = /£(\d+)\.(\d{2})/.exec(price)
  if (match === null) throw new Error(`Unexpected price: ${price}`)
  return Number(match[1]) * 100 + Number(match[2])
}

// #region books-toscrape/strider
const booksToscrapeStrider = Effect.fn("books-toscrape")(function*(_: string, files: Files) {
  const context = yield* Browser.newContext()
  yield* context.route("**/*", yield* Route.fromHar(files.recording("books-toscrape")))
  const page = yield* context.newPage
  yield* page.goto(booksHome)
  const titles: Array<string> = []
  let totalPence = 0
  const collectPage = Effect.gen(function*() {
    for (const card of yield* page.locator("article.product_pod").all) {
      titles.push(Option.getOrElse(yield* card.locator("h3 a").readAttribute("title"), () => ""))
      totalPence += parsePence(yield* card.locator(".price_color").readText)
    }
  })
  for (const category of booksCategories) {
    const nav1 = yield* PageNavigation.next(page, { url: category.page1 })
    yield* page.getByRole("link", { name: category.name }).click()
    yield* nav1
    yield* page.getByText("Page 1 of 2").pipe(Expect.toBeVisible)
    yield* collectPage
    const nav2 = yield* PageNavigation.next(page, { url: category.page2 })
    yield* page.getByRole("link", { name: "next" }).click()
    yield* nav2
    yield* page.getByText("Page 2 of 2").pipe(Expect.toBeVisible)
    yield* collectPage
  }
  return `${titles.length} books | £${(totalPence / 100).toFixed(2)} | ${titles[0]} .. ${titles.at(-1)}`
})
// #endregion

// #region books-toscrape/playwright
const booksToscrapePlaywright = async (browser: Playwright.Browser, _: string, files: Files) => {
  const context = await browser.newContext()
  try {
    await context.routeFromHAR(files.recording("books-toscrape"), { notFound: "abort" })
    const page = await context.newPage()
    await page.goto(booksHome)
    const titles: Array<string> = []
    let totalPence = 0
    const collectPage = async () => {
      for (const card of await page.locator("article.product_pod").all()) {
        titles.push((await card.locator("h3 a").getAttribute("title")) ?? "")
        totalPence += parsePence((await card.locator(".price_color").textContent()) ?? "")
      }
    }
    for (const category of booksCategories) {
      await page.getByRole("link", { name: category.name }).click()
      await page.waitForURL(category.page1, { waitUntil: "commit" })
      await page.getByText("Page 1 of 2").waitFor()
      await collectPage()
      await page.getByRole("link", { name: "next" }).click()
      await page.waitForURL(category.page2, { waitUntil: "commit" })
      await page.getByText("Page 2 of 2").waitFor()
      await collectPage()
    }
    return `${titles.length} books | £${(totalPence / 100).toFixed(2)} | ${titles[0]} .. ${titles.at(-1)}`
  } finally {
    await context.close()
  }
}
// #endregion

const todomvc = "https://todomvc.com/examples/react/dist/"

// #region todomvc/strider
const todomvcStrider = Effect.fn("todomvc")(function*(_: string, files: Files) {
  const context = yield* Browser.newContext()
  yield* context.route("**/*", yield* Route.fromHar(files.recording("todomvc")))
  const page = yield* context.newPage
  yield* page.goto(todomvc)
  const input = page.getByPlaceholder("What needs to be done?")
  for (let i = 1; i <= 25; i++) {
    yield* input.fill(`Item ${i}`)
    yield* input.press("Enter")
  }
  const items = page.locator(".todo-list li")
  for (const index of [0, 5, 10, 15, 20]) {
    const item = items.nth(index)
    yield* item.locator("label").dblclick()
    const edit = item.locator("input.edit")
    yield* edit.fill(`Edited ${index + 1}`)
    yield* edit.press("Enter")
  }
  for (let i = 0; i < 12; i++) {
    yield* items.nth(i).locator("input.toggle").check()
  }
  yield* page.getByRole("link", { name: "Active" }).click()
  yield* page.locator(".filters a.selected").getByText("Active").pipe(Expect.toBeVisible)
  const activeCount = yield* items.count
  yield* page.getByRole("link", { name: "Completed" }).click()
  yield* page.locator(".filters a.selected").getByText("Completed").pipe(Expect.toBeVisible)
  const completedCount = yield* items.count
  yield* page.getByRole("button", { name: "Clear completed" }).click()
  yield* page.getByRole("link", { name: "All" }).click()
  yield* page.locator(".filters a.selected").getByText("All").pipe(Expect.toBeVisible)
  const remainingCount = yield* items.count
  const counter = (yield* page.locator(".todo-count").readText).trim()
  const edited = yield* items.nth(3).locator("label").readText
  return `active=${activeCount} completed=${completedCount} remaining=${remainingCount} counter=${counter} sample=${edited}`
})
// #endregion

// #region todomvc/playwright
const todomvcPlaywright = async (browser: Playwright.Browser, _: string, files: Files) => {
  const context = await browser.newContext()
  try {
    await context.routeFromHAR(files.recording("todomvc"), { notFound: "abort" })
    const page = await context.newPage()
    await page.goto(todomvc)
    const input = page.getByPlaceholder("What needs to be done?")
    for (let i = 1; i <= 25; i++) {
      await input.fill(`Item ${i}`)
      await input.press("Enter")
    }
    const items = page.locator(".todo-list li")
    for (const index of [0, 5, 10, 15, 20]) {
      const item = items.nth(index)
      await item.locator("label").dblclick()
      const edit = item.locator("input.edit")
      await edit.fill(`Edited ${index + 1}`)
      await edit.press("Enter")
    }
    for (let i = 0; i < 12; i++) {
      await items.nth(i).locator("input.toggle").check()
    }
    await page.getByRole("link", { name: "Active" }).click()
    await page.locator(".filters a.selected").getByText("Active").waitFor()
    const activeCount = await items.count()
    await page.getByRole("link", { name: "Completed" }).click()
    await page.locator(".filters a.selected").getByText("Completed").waitFor()
    const completedCount = await items.count()
    await page.getByRole("button", { name: "Clear completed" }).click()
    await page.getByRole("link", { name: "All" }).click()
    await page.locator(".filters a.selected").getByText("All").waitFor()
    const remainingCount = await items.count()
    const counter = ((await page.locator(".todo-count").textContent()) ?? "").trim()
    const edited = (await items.nth(3).locator("label").textContent()) ?? ""
    return `active=${activeCount} completed=${completedCount} remaining=${remainingCount} counter=${counter} sample=${edited}`
  } finally {
    await context.close()
  }
}
// #endregion

const theInternetIframe = `${theInternet}/iframe`

// #region the-internet-iframe/strider
const theInternetIframeStrider = Effect.fn("the-internet-iframe")(function*(_: string, files: Files) {
  const context = yield* Browser.newContext()
  yield* context.route("**/*", yield* Route.fromHar(files.recording("the-internet-workflows")))
  const page = yield* context.newPage
  yield* page.goto(theInternetIframe)
  const frame = page.frame(page.locator("iframe#mce_0_ifr"))
  const editor = frame.locator("#tinymce")
  yield* editor.pipe(Expect.toBeVisible)
  yield* editor.click()
  yield* editor.fill("Strider inside TinyMCE")
  yield* editor.selectText()
  const bold = page.getByRole("button", { name: "Bold", exact: true })
  yield* bold.click()
  const strong = frame.locator("#tinymce strong")
  yield* strong.pipe(Expect.toBeVisible)
  const text = (yield* editor.readText).trim()
  const strongText = (yield* strong.readText).trim()
  const pressed = Option.getOrElse(yield* bold.readAttribute("aria-pressed"), () => "")
  return `${text} | strong:${strongText} | bold:${pressed}`
})
// #endregion

// #region the-internet-iframe/playwright
const theInternetIframePlaywright = async (browser: Playwright.Browser, _: string, files: Files) => {
  const context = await browser.newContext()
  try {
    await context.routeFromHAR(files.recording("the-internet-workflows"), { notFound: "abort" })
    const page = await context.newPage()
    await page.goto(theInternetIframe)
    const frame = page.frameLocator("iframe#mce_0_ifr")
    const editor = frame.locator("#tinymce")
    await editor.waitFor()
    await editor.click()
    await editor.fill("Strider inside TinyMCE")
    await editor.selectText()
    const bold = page.getByRole("button", { name: "Bold", exact: true })
    await bold.click()
    const strong = frame.locator("#tinymce strong")
    await strong.waitFor()
    const text = ((await editor.textContent()) ?? "").trim()
    const strongText = ((await strong.textContent()) ?? "").trim()
    const pressed = (await bold.getAttribute("aria-pressed")) ?? ""
    return `${text} | strong:${strongText} | bold:${pressed}`
  } finally {
    await context.close()
  }
}
// #endregion

const theInternetDrag = `${theInternet}/drag_and_drop`

// #region the-internet-drag/strider
const theInternetDragStrider = Effect.fn("the-internet-drag")(function*(_: string, files: Files) {
  const context = yield* Browser.newContext()
  yield* context.route("**/*", yield* Route.fromHar(files.recording("the-internet-workflows")))
  const page = yield* context.newPage
  yield* page.goto(theInternetDrag)
  const columnA = page.locator("#column-a")
  const columnB = page.locator("#column-b")
  const states: Array<string> = []
  for (let i = 0; i < 3; i++) {
    yield* columnA.dragTo(columnB)
    states.push(`${yield* columnA.locator("header").readText}-${yield* columnB.locator("header").readText}`)
  }
  return states.join(",")
})
// #endregion

// #region the-internet-drag/playwright
const theInternetDragPlaywright = async (browser: Playwright.Browser, _: string, files: Files) => {
  const context = await browser.newContext()
  try {
    await context.routeFromHAR(files.recording("the-internet-workflows"), { notFound: "abort" })
    const page = await context.newPage()
    await page.goto(theInternetDrag)
    const columnA = page.locator("#column-a")
    const columnB = page.locator("#column-b")
    const states: Array<string> = []
    for (let i = 0; i < 3; i++) {
      await columnA.dragTo(columnB)
      states.push(
        `${(await columnA.locator("header").textContent()) ?? ""}-${
          (await columnB.locator("header").textContent()) ?? ""
        }`
      )
    }
    return states.join(",")
  } finally {
    await context.close()
  }
}
// #endregion

const theInternetScroll = `${theInternet}/infinite_scroll`
const scrollViewport = { width: 1280, height: 720 } as const
const openingWords = (text: string) => text.trim().split(/\s+/).slice(0, 4).join(" ")

// #region the-internet-scroll/strider
const theInternetScrollStrider = Effect.fn("the-internet-scroll")(function*(_: string, files: Files) {
  const context = yield* Browser.newContext({ emulation: { viewport: scrollViewport } })
  yield* context.route("**/*", yield* Route.fromHar(files.recording("the-internet-workflows")))
  const page = yield* context.newPage
  yield* page.goto(theInternetScroll)
  const chunks = page.locator(".jscroll-added")
  const loading = page.locator(".jscroll-loading")
  yield* chunks.nth(0).pipe(Expect.toBeVisible)
  yield* loading.pipe(Expect.toBeDetached)
  for (let target = 2; target <= 5; target++) {
    if ((yield* chunks.count) >= target) continue
    yield* page.mouse.wheel({ x: 0, y: 2500 })
    yield* chunks.nth(target - 1).pipe(Expect.toBeVisible)
    yield* loading.pipe(Expect.toBeDetached)
  }
  const count = yield* chunks.count
  const first = openingWords(yield* chunks.nth(0).readText)
  const fifth = openingWords(yield* chunks.nth(4).readText)
  return `${count} | ${first} | ${fifth}`
})
// #endregion

// #region the-internet-scroll/playwright
const theInternetScrollPlaywright = async (browser: Playwright.Browser, _: string, files: Files) => {
  const context = await browser.newContext({ viewport: scrollViewport })
  try {
    await context.routeFromHAR(files.recording("the-internet-workflows"), { notFound: "abort" })
    const page = await context.newPage()
    await page.goto(theInternetScroll)
    const chunks = page.locator(".jscroll-added")
    const loading = page.locator(".jscroll-loading")
    await chunks.nth(0).waitFor()
    await loading.waitFor({ state: "detached" })
    for (let target = 2; target <= 5; target++) {
      if ((await chunks.count()) >= target) continue
      await page.mouse.wheel(0, 2500)
      await chunks.nth(target - 1).waitFor()
      await loading.waitFor({ state: "detached" })
    }
    const count = await chunks.count()
    const first = openingWords((await chunks.nth(0).textContent()) ?? "")
    const fifth = openingWords((await chunks.nth(4).textContent()) ?? "")
    return `${count} | ${first} | ${fifth}`
  } finally {
    await context.close()
  }
}
// #endregion

const theInternetTables = `${theInternet}/tables`

// #region the-internet-tables/strider
const theInternetTablesStrider = Effect.fn("the-internet-tables")(function*(_: string, files: Files) {
  const context = yield* Browser.newContext()
  yield* context.route("**/*", yield* Route.fromHar(files.recording("the-internet-workflows")))
  const page = yield* context.newPage
  yield* page.goto(theInternetTables)
  const readAll = Effect.fnUntraced(function*(selector: string) {
    const values: Array<string> = []
    for (const cell of yield* page.locator(selector).all) values.push((yield* cell.readText).trim())
    return values.join(",")
  })
  const lastName = page.locator("#table1 th").filter({ hasText: "Last Name" })
  yield* lastName.click()
  yield* page.locator("#table1 th.headerSortDown").filter({ hasText: "Last Name" }).pipe(Expect.toBeVisible)
  const lastAsc = yield* readAll("#table1 tbody tr td:nth-child(1)")
  yield* lastName.click()
  yield* page.locator("#table1 th.headerSortUp").filter({ hasText: "Last Name" }).pipe(Expect.toBeVisible)
  const lastDesc = yield* readAll("#table1 tbody tr td:nth-child(1)")
  yield* page.locator("#table1 th").filter({ hasText: "Due" }).click()
  yield* page.locator("#table1 th.headerSortDown").filter({ hasText: "Due" }).pipe(Expect.toBeVisible)
  const dueAsc = yield* readAll("#table1 tbody tr td:nth-child(4)")
  yield* page.locator("#table2 th").filter({ hasText: "First Name" }).click()
  yield* page.locator("#table2 th.headerSortDown").filter({ hasText: "First Name" }).pipe(Expect.toBeVisible)
  const firstAsc = yield* readAll("#table2 tbody td.first-name")
  return `asc=${lastAsc} | desc=${lastDesc} | due=${dueAsc} | t2=${firstAsc}`
})
// #endregion

// #region the-internet-tables/playwright
const theInternetTablesPlaywright = async (browser: Playwright.Browser, _: string, files: Files) => {
  const context = await browser.newContext()
  try {
    await context.routeFromHAR(files.recording("the-internet-workflows"), { notFound: "abort" })
    const page = await context.newPage()
    await page.goto(theInternetTables)
    const readAll = async (selector: string) => {
      const values: Array<string> = []
      for (const cell of await page.locator(selector).all()) values.push(((await cell.textContent()) ?? "").trim())
      return values.join(",")
    }
    const lastName = page.locator("#table1 th").filter({ hasText: "Last Name" })
    await lastName.click()
    await page.locator("#table1 th.headerSortDown").filter({ hasText: "Last Name" }).waitFor()
    const lastAsc = await readAll("#table1 tbody tr td:nth-child(1)")
    await lastName.click()
    await page.locator("#table1 th.headerSortUp").filter({ hasText: "Last Name" }).waitFor()
    const lastDesc = await readAll("#table1 tbody tr td:nth-child(1)")
    await page.locator("#table1 th").filter({ hasText: "Due" }).click()
    await page.locator("#table1 th.headerSortDown").filter({ hasText: "Due" }).waitFor()
    const dueAsc = await readAll("#table1 tbody tr td:nth-child(4)")
    await page.locator("#table2 th").filter({ hasText: "First Name" }).click()
    await page.locator("#table2 th.headerSortDown").filter({ hasText: "First Name" }).waitFor()
    const firstAsc = await readAll("#table2 tbody td.first-name")
    return `asc=${lastAsc} | desc=${lastDesc} | due=${dueAsc} | t2=${firstAsc}`
  } finally {
    await context.close()
  }
}
// #endregion

// The twenty pages again, in a context that emulates focus, where Chromium opens pages as tabs
// #region many-pages-emulated/strider
const manyPagesEmulatedStrider = Effect.fn("many pages emulated")(function*(origin: string) {
  const context = yield* Browser.newContext({ focus: "emulated" })
  const pages = []
  for (let i = 0; i < 20; i++) {
    const page = yield* context.newPage
    yield* page.goto(`${origin}/benchmark`)
    yield* page.getByRole("button", { name: "Increment" }).click()
    pages.push(page)
  }
  const values = []
  for (const page of pages) values.push(yield* page.locator("#count").readText)
  return values.join(",")
})
// #endregion

// #region many-pages-emulated/playwright
const manyPagesEmulatedPlaywright = async (browser: Playwright.Browser, origin: string) => {
  const context = await browser.newContext()
  try {
    const pages = []
    for (let i = 0; i < 20; i++) {
      const page = await context.newPage()
      await page.goto(`${origin}/benchmark`)
      await page.getByRole("button", { name: "Increment" }).click()
      pages.push(page)
    }
    const values = []
    for (const page of pages) values.push(await page.locator("#count").textContent())
    return values.join(",")
  } finally {
    await context.close()
  }
}
// #endregion

// #region many-pages/strider
const manyPagesStrider = Effect.fn("many pages")(function*(origin: string) {
  const context = yield* Browser.newContext()
  const pages = []
  for (let i = 0; i < 20; i++) {
    const page = yield* context.newPage
    yield* page.goto(`${origin}/benchmark`)
    yield* page.getByRole("button", { name: "Increment" }).click()
    pages.push(page)
  }
  const values = []
  for (const page of pages) values.push(yield* page.locator("#count").readText)
  return values.join(",")
})
// #endregion

// #region many-pages/playwright
const manyPagesPlaywright = async (browser: Playwright.Browser, origin: string) => {
  const context = await browser.newContext()
  try {
    const pages = []
    for (let i = 0; i < 20; i++) {
      const page = await context.newPage()
      await page.goto(`${origin}/benchmark`)
      await page.getByRole("button", { name: "Increment" }).click()
      pages.push(page)
    }
    const values = []
    for (const page of pages) values.push(await page.locator("#count").textContent())
    return values.join(",")
  } finally {
    await context.close()
  }
}
// #endregion

// #region long-session/strider
const longSessionStrider = Effect.fn("long session")(function*(origin: string) {
  const page = yield* Browser.newPage()
  yield* page.goto(`${origin}/benchmark`)
  for (let i = 0; i < 150; i++) {
    yield* page.getByRole("textbox", { name: "Name" }).fill(`value-${i}`)
    yield* page.getByRole("button", { name: "Increment" }).click()
  }
  return `${yield* page.locator("#count").readText}:${yield* page.getByRole("textbox", { name: "Name" }).readValue}`
})
// #endregion

// #region long-session/playwright
const longSessionPlaywright = async (browser: Playwright.Browser, origin: string) => {
  const page = await browser.newPage()
  try {
    await page.goto(`${origin}/benchmark`)
    for (let i = 0; i < 150; i++) {
      await page.getByRole("textbox", { name: "Name" }).fill(`value-${i}`)
      await page.getByRole("button", { name: "Increment" }).click()
    }
    return `${await page.locator("#count").textContent()}:${await page.getByRole("textbox", { name: "Name" })
      .inputValue()}`
  } finally {
    await page.close()
  }
}
// #endregion

// #region parallel-tests/strider
const parallelTestsStrider = (origin: string) =>
  Effect.forEach(
    Array.from({ length: 4 }),
    () =>
      Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        yield* page.goto(`${origin}/benchmark`)
        for (let i = 0; i < 25; i++) {
          yield* page.getByRole("textbox", { name: "Name" }).fill(`value-${i}`)
          yield* page.getByRole("button", { name: "Increment" }).click()
        }
        return `${yield* page.locator("#count").readText}:${yield* page.getByRole("textbox", { name: "Name" })
          .readValue}`
      })),
    { concurrency: 4 }
  ).pipe(Effect.map((values) => values.join(",")))
// #endregion

// #region parallel-tests/playwright
const parallelTestsPlaywright = async (browser: Playwright.Browser, origin: string) =>
  (await Promise.all(Array.from({ length: 4 }, async () => {
    const page = await browser.newPage()
    try {
      await page.goto(`${origin}/benchmark`)
      for (let i = 0; i < 25; i++) {
        await page.getByRole("textbox", { name: "Name" }).fill(`value-${i}`)
        await page.getByRole("button", { name: "Increment" }).click()
      }
      return `${await page.locator("#count").textContent()}:${await page.getByRole("textbox", { name: "Name" })
        .inputValue()}`
    } finally {
      await page.close()
    }
  }))).join(",")
// #endregion

export const scenarios: ReadonlyArray<Scenario> = [
  {
    name: "many-pages",
    title: "20 pages in one context",
    description:
      "Keeps 20 pages open, navigating and clicking once on each, then checks every counter before closing the context.",
    expected: "1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1",
    strider: manyPagesStrider,
    playwright: manyPagesPlaywright
  },
  {
    name: "many-pages-emulated",
    title: "20 pages in one context, emulating focus",
    description:
      "As 20 pages in one context, with Strider's context emulating focus, where Chromium opens its pages as tabs; Playwright is unchanged, as it always emulates focus.",
    expected: "1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1",
    chromiumOnly: "focus emulation is unsupported on Firefox",
    strider: manyPagesEmulatedStrider,
    playwright: manyPagesEmulatedPlaywright
  },
  {
    name: "long-session",
    title: "300 actions in one session",
    description: "Runs 150 fill/click pairs in one page and context, then verifies the counter and final input value.",
    expected: "150:value-149",
    strider: longSessionStrider,
    playwright: longSessionPlaywright
  },
  {
    name: "parallel-tests",
    title: "4 parallel tests sharing one browser",
    description:
      "Runs four isolated contexts concurrently, with 25 fill/click pairs in each, then verifies all four counters and input values.",
    expected: "25:value-24,25:value-24,25:value-24,25:value-24",
    strider: parallelTestsStrider,
    playwright: parallelTestsPlaywright
  },
  {
    name: "readme",
    title: "The README's program",
    description: "Opens a page, clicks a button, waits for what it shows, and reads it: the README's first program.",
    expected: "Added to cart",
    strider: readmeStrider,
    playwright: readmePlaywright
  },
  {
    name: "login",
    title: "A login reused through storage state",
    description:
      "Signs in once, keeps the context's storage state, and opens a later page in a new context already signed in.",
    expected: "Signed in",
    strider: loginStrider,
    playwright: loginPlaywright
  },
  {
    name: "popup",
    title: "A popup with a dialog inside it",
    description: "Waits for the popup a click opens, accepts every dialog in it, and acts in it.",
    expected: "Allowed",
    strider: popupStrider,
    playwright: popupPlaywright
  },
  {
    name: "block",
    title: "A route that blocks analytics",
    description: "Aborts every request to the page's analytics with a route, declared before the page loads.",
    expected: "analytics blocked",
    strider: blockStrider,
    playwright: blockPlaywright
  },
  {
    name: "upload",
    title: "A file upload, from bytes",
    description: "Sets a file input from bytes the program makes, with no file on disk.",
    expected: "receipt.txt:4",
    strider: uploadStrider,
    playwright: uploadPlaywright
  },
  {
    name: "response",
    title: "A response's body, from a click",
    description:
      "Subscribes to the response a click causes, before the click, and decodes its JSON body with a schema.",
    expected: "tea × 1",
    strider: responseStrider,
    playwright: responsePlaywright
  },
  {
    name: "navigation",
    title: "Waiting for the navigation a click causes",
    description: "Subscribes to the navigation a click causes, before the click, then waits for it.",
    expected: "Orders",
    strider: navigationStrider,
    playwright: navigationPlaywright
  },
  {
    name: "har",
    title: "A HAR recorded, then replayed",
    description: "Records a page's traffic to a HAR, then serves a new page entirely from the recording.",
    expected: "42 sold",
    strider: harStrider,
    playwright: harPlaywright
  },
  {
    name: "the-internet",
    title: "The Internet's login",
    description: "Logs in on The Internet's demo login page.",
    expected: "Secure Area",
    recording: "the-internet",
    requiredPages: [`${theInternet}/login`, `${theInternet}/secure`],
    strider: theInternetStrider,
    playwright: theInternetPlaywright
  },
  {
    name: "controls",
    title: "The Internet's dynamic controls",
    description: "Enables a text box that a script enables three seconds later, and fills it as soon as it can.",
    expected: "Strider",
    recording: "the-internet",
    requiredPages: [controls],
    strider: controlsStrider,
    playwright: controlsPlaywright
  },
  {
    name: "saucedemo",
    title: "SauceDemo checkout workflow",
    description:
      "Logs in to SauceDemo, sorts by price low to high, adds three items, removes one in the cart, completes checkout, and checks the total and confirmation.",
    expected: "2 | Total: $28.06 | Thank you for your order!",
    recording: "saucedemo",
    requiredPages: [saucedemo],
    strider: saucedemoStrider,
    playwright: saucedemoPlaywright
  },
  {
    name: "books-toscrape",
    title: "Books to Scrape paginated catalog",
    description:
      "Navigates through two paginated categories on Books to Scrape, reading every book's title attribute and price across four pages.",
    expected: "58 books | £1889.76 | Sharp Objects .. A Spy's Devotion (The Regency Spies of London #1)",
    recording: "books-toscrape",
    requiredPages: [
      booksHome,
      booksCategories[0].page1,
      booksCategories[0].page2,
      booksCategories[1].page1,
      booksCategories[1].page2
    ],
    strider: booksToscrapeStrider,
    playwright: booksToscrapePlaywright
  },
  {
    name: "todomvc",
    title: "TodoMVC React session",
    description:
      "Adds 25 todos, double-clicks and edits 5, marks 12 completed, checks the Active and Completed filters, clears completed items, and reads back the remaining state.",
    expected: "active=13 completed=12 remaining=13 counter=13 items left! sample=Edited 16",
    recording: "todomvc",
    requiredPages: [todomvc],
    strider: todomvcStrider,
    playwright: todomvcPlaywright
  },
  {
    name: "the-internet-iframe",
    title: "The Internet's TinyMCE iframe editor",
    description:
      "Replaces the text inside TinyMCE's iframe editor, selects it, toggles Bold from the outer toolbar, and reads back the formatted content.",
    expected: "Strider inside TinyMCE | strong:Strider inside TinyMCE | bold:true",
    recording: "the-internet-workflows",
    requiredPages: [theInternetIframe],
    strider: theInternetIframeStrider,
    playwright: theInternetIframePlaywright
  },
  {
    name: "the-internet-drag",
    title: "The Internet's HTML drag and drop",
    description: "Swaps the two draggable columns three times with default dragTo and verifies the headers each time.",
    expected: "B-A,A-B,B-A",
    chromiumOnly: "Strider's Firefox backend does not support native HTML drag and drop (input.dragAndDrop)",
    recording: "the-internet-workflows",
    requiredPages: [theInternetDrag],
    strider: theInternetDragStrider,
    playwright: theInternetDragPlaywright
  },
  {
    name: "the-internet-scroll",
    title: "The Internet's infinite scroll",
    description:
      "Scrolls with the mouse wheel in a fixed 1280×720 viewport until five chunks are loaded and checks the count and opening words of chunks 1 and 5.",
    expected: "5 | Quis illo sed natus | In rerum itaque aliquam",
    recording: "the-internet-workflows",
    requiredPages: [
      theInternetScroll,
      `${theInternetScroll}/1`,
      `${theInternetScroll}/2`,
      `${theInternetScroll}/3`,
      `${theInternetScroll}/4`,
      `${theInternetScroll}/5`
    ],
    strider: theInternetScrollStrider,
    playwright: theInternetScrollPlaywright
  },
  {
    name: "the-internet-tables",
    title: "The Internet's sortable data tables",
    description:
      "Sorts Example 1 by Last Name ascending, descending, and Due ascending, then Example 2 by First Name ascending, verifying the sorted cells.",
    expected:
      "asc=Bach,Conway,Doe,Smith | desc=Smith,Doe,Conway,Bach | due=$50.00,$50.00,$51.00,$100.00 | t2=Frank,Jason,John,Tim",
    recording: "the-internet-workflows",
    requiredPages: [theInternetTables],
    strider: theInternetTablesStrider,
    playwright: theInternetTablesPlaywright
  }
]

/** The public demo sites' recordings: each visited once, live, by `pnpm scenarios --record`. */
export const recordings = {
  "the-internet": Effect.fn("record the-internet")(function*(path: string) {
    const page = yield* Browser.newPage()
    const har = yield* Har.record(page, { content: "embed" })
    yield* page.goto(`${theInternet}/login`)
    yield* page.getByLabel("Username").fill("tomsmith")
    yield* page.getByLabel("Password").fill("SuperSecretPassword!")
    yield* page.getByRole("button", { name: "Login" }).click()
    yield* page.getByText("You logged into a secure area!").pipe(Expect.toBeVisible)
    yield* page.goto(controls)
    yield* page.getByRole("button", { name: "Enable" }).click()
    yield* page.getByText("It's enabled!").pipe(Expect.toBeVisible)
    yield* har.exportHar(path, { include: ["cookies", "requestBodies"] })
  }),
  saucedemo: Effect.fn("record saucedemo")(function*(path: string) {
    const page = yield* Browser.newPage()
    const har = yield* Har.record(page, { content: "embed" })
    yield* page.goto(saucedemo, { waitUntil: "load" })
    yield* page.getByPlaceholder("Username").fill("standard_user")
    yield* page.getByPlaceholder("Password").fill("secret_sauce")
    yield* page.getByRole("button", { name: "Login" }).click()
    yield* page.locator(".inventory_item").first.pipe(Expect.toBeVisible)
    // Wait for all product images on the SPA inventory view to finish loading before moving on
    yield* Effect.sleep("1 second")
    yield* page.locator("[data-test='product-sort-container']").selectOption({ value: "lohi" })
    for (let i = 0; i < 3; i++) {
      yield* page.locator(".inventory_item").nth(i).getByRole("button", { name: "Add to cart" }).click()
    }
    yield* page.locator(".shopping_cart_link").click()
    yield* page.locator(".cart_item").first.pipe(Expect.toBeVisible)
    yield* page.locator(".cart_item").first.getByRole("button", { name: "Remove" }).click()
    yield* page.getByRole("button", { name: "Checkout" }).click()
    yield* page.getByPlaceholder("First Name").fill("Ada")
    yield* page.getByPlaceholder("Last Name").fill("Lovelace")
    yield* page.getByPlaceholder("Zip/Postal Code").fill("90210")
    yield* page.getByRole("button", { name: "Continue" }).click()
    yield* page.locator(".summary_total_label").pipe(Expect.toBeVisible)
    yield* page.getByRole("button", { name: "Finish" }).click()
    yield* page.locator(".complete-header").pipe(Expect.toBeVisible)
    yield* Effect.sleep("500 millis")
    yield* har.exportHar(path, { include: ["cookies", "requestBodies"] })
  }),
  "books-toscrape": Effect.fn("record books-toscrape")(function*(path: string) {
    const page = yield* Browser.newPage()
    const har = yield* Har.record(page, { content: "embed" })
    yield* page.goto(booksHome, { waitUntil: "load" })
    for (const category of booksCategories) {
      yield* page.goto(category.page1, { waitUntil: "load" })
      yield* page.getByText("Page 1 of 2").pipe(Expect.toBeVisible)
      yield* page.goto(category.page2, { waitUntil: "load" })
      yield* page.getByText("Page 2 of 2").pipe(Expect.toBeVisible)
    }
    yield* har.exportHar(path, { include: ["cookies", "requestBodies"] })
  }),
  todomvc: Effect.fn("record todomvc")(function*(path: string) {
    const page = yield* Browser.newPage()
    const har = yield* Har.record(page, { content: "embed" })
    yield* page.goto(todomvc, { waitUntil: "load" })
    const input = page.getByPlaceholder("What needs to be done?")
    yield* input.pipe(Expect.toBeVisible)
    yield* input.fill("Item 1")
    yield* input.press("Enter")
    yield* page.locator(".todo-list li").first.locator("input.toggle").check()
    yield* page.getByRole("button", { name: "Clear completed" }).click()
    yield* har.exportHar(path, { include: ["cookies", "requestBodies"] })
  }),
  "the-internet-workflows": Effect.fn("record the-internet-workflows")(function*(path: string) {
    const context = yield* Browser.newContext({ emulation: { viewport: scrollViewport } })
    const page = yield* context.newPage
    const har = yield* Har.record(page, { content: "embed" })
    yield* page.goto(theInternetIframe, { waitUntil: "load" })
    const frame = page.frame(page.locator("iframe#mce_0_ifr"))
    const editor = frame.locator("#tinymce")
    yield* editor.pipe(Expect.toBeVisible)
    yield* editor.click()
    yield* editor.fill("Strider inside TinyMCE")
    yield* editor.selectText()
    yield* page.getByRole("button", { name: "Bold", exact: true }).click()
    yield* frame.locator("#tinymce strong").pipe(Expect.toBeVisible)
    yield* page.goto(theInternetDrag, { waitUntil: "load" })
    yield* page.locator("#column-a").dragTo(page.locator("#column-b"))
    yield* page.goto(theInternetScroll, { waitUntil: "load" })
    const chunks = page.locator(".jscroll-added")
    const loading = page.locator(".jscroll-loading")
    yield* chunks.nth(0).pipe(Expect.toBeVisible)
    yield* loading.pipe(Expect.toBeDetached)
    for (let target = 2; target <= 8; target++) {
      if ((yield* chunks.count) >= target) continue
      yield* page.mouse.wheel({ x: 0, y: 2500 })
      yield* chunks.nth(target - 1).pipe(Expect.toBeVisible)
      yield* loading.pipe(Expect.toBeDetached)
    }
    yield* page.goto(theInternetTables, { waitUntil: "load" })
    const lastName = page.locator("#table1 th").filter({ hasText: "Last Name" })
    yield* lastName.click()
    yield* page.locator("#table1 th.headerSortDown").filter({ hasText: "Last Name" }).pipe(Expect.toBeVisible)
    yield* lastName.click()
    yield* page.locator("#table1 th.headerSortUp").filter({ hasText: "Last Name" }).pipe(Expect.toBeVisible)
    yield* page.locator("#table1 th").filter({ hasText: "Due" }).click()
    yield* page.locator("#table1 th.headerSortDown").filter({ hasText: "Due" }).pipe(Expect.toBeVisible)
    yield* page.locator("#table2 th").filter({ hasText: "First Name" }).click()
    yield* page.locator("#table2 th.headerSortDown").filter({ hasText: "First Name" }).pipe(Expect.toBeVisible)
    yield* Effect.sleep("500 millis")
    yield* har.exportHar(path, { include: ["cookies", "requestBodies"] })
  })
} as const
