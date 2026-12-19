import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { afterEach, expect, it } from "vitest"
import * as Replay from "../src/recordings.ts"
import { scenarios } from "../src/scenarios.ts"

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-recordings-"))
afterEach(() => fs.rmSync(directory, { recursive: true, force: true }))

it("rejects a login-only recording before replaying dynamic controls", () => {
  fs.mkdirSync(directory, { recursive: true })
  const file = path.join(directory, "the-internet.har")
  fs.writeFileSync(
    file,
    JSON.stringify({
      log: { entries: [{ request: { method: "GET", url: "https://the-internet.herokuapp.com/login" } }] }
    })
  )
  const controls = scenarios.filter((scenario) => scenario.name === "controls")
  expect(Replay.recordingProblems(controls, () => file)).toEqual([
    `Recording ${file} is missing required page URLs: https://the-internet.herokuapp.com/dynamic_controls`
  ])
  expect(Replay.recordingProblems(scenarios.filter((scenario) => scenario.name === "readme"), () => file)).toEqual([])
})

it("accepts a complete GET recording and checks only selected pages", () => {
  fs.mkdirSync(directory, { recursive: true })
  const file = path.join(directory, "the-internet.har")
  const chosen = scenarios.filter((scenario) => scenario.name === "controls")
  const url = "https://the-internet.herokuapp.com/dynamic_controls"
  fs.writeFileSync(file, JSON.stringify({ log: { entries: [{ request: { method: "POST", url } }] } }))
  expect(Replay.recordingProblems(chosen, () => file)[0]).toContain(url)
  fs.writeFileSync(file, JSON.stringify({ log: { entries: [{ request: { method: "GET", url } }] } }))
  expect(Replay.recordingProblems(chosen, () => file)).toEqual([])
  expect(Replay.recordingProblems(scenarios, () => file)[0]).toContain("/login")
})

it("identifies missing and unreadable recording files", () => {
  const file = path.join(directory, "the-internet.har")
  const chosen = scenarios.filter((scenario) => scenario.name === "controls")
  expect(Replay.recordingProblems(chosen, () => file)[0]).toContain(`No recording at ${file}`)
  fs.mkdirSync(directory, { recursive: true })
  fs.writeFileSync(file, "not a HAR")
  expect(Replay.recordingProblems(chosen, () => file)[0]).toContain(`Cannot read recording ${file}`)
  fs.writeFileSync(file, "{}")
  expect(Replay.recordingProblems(chosen, () => file)[0]).toContain(`Cannot read recording ${file}`)
})

it("checks required pages for the real-site workflow recordings", () => {
  fs.mkdirSync(directory, { recursive: true })
  const writeHar = (name: string, urls: ReadonlyArray<string>) => {
    const file = path.join(directory, `${name}.har`)
    fs.writeFileSync(
      file,
      JSON.stringify({ log: { entries: urls.map((url) => ({ request: { method: "GET", url } })) } })
    )
    return file
  }
  const fileOf = (name: string) => path.join(directory, `${name}.har`)

  // Partial books-toscrape recording missing page-2 URLs fails preflight
  writeHar("books-toscrape", [
    "https://books.toscrape.com/",
    "https://books.toscrape.com/catalogue/category/books/mystery_3/index.html"
  ])
  const books = scenarios.filter((scenario) => scenario.name === "books-toscrape")
  expect(Replay.recordingProblems(books, fileOf)[0]).toContain("mystery_3/page-2.html")

  // Partial the-internet-workflows recording missing chunk 5 fails preflight for scroll, passes for iframe
  writeHar("the-internet-workflows", [
    "https://the-internet.herokuapp.com/iframe",
    "https://the-internet.herokuapp.com/infinite_scroll",
    "https://the-internet.herokuapp.com/infinite_scroll/1"
  ])
  expect(Replay.recordingProblems(scenarios.filter((s) => s.name === "the-internet-iframe"), fileOf)).toEqual([])
  expect(Replay.recordingProblems(scenarios.filter((s) => s.name === "the-internet-scroll"), fileOf)[0]).toContain(
    "/infinite_scroll/5"
  )

  // Complete recordings satisfy all seven new workflows
  writeHar("saucedemo", ["https://www.saucedemo.com/"])
  writeHar("books-toscrape", [
    "https://books.toscrape.com/",
    "https://books.toscrape.com/catalogue/category/books/mystery_3/index.html",
    "https://books.toscrape.com/catalogue/category/books/mystery_3/page-2.html",
    "https://books.toscrape.com/catalogue/category/books/historical-fiction_4/index.html",
    "https://books.toscrape.com/catalogue/category/books/historical-fiction_4/page-2.html"
  ])
  writeHar("todomvc", ["https://todomvc.com/examples/react/dist/"])
  writeHar("the-internet-workflows", [
    "https://the-internet.herokuapp.com/iframe",
    "https://the-internet.herokuapp.com/drag_and_drop",
    "https://the-internet.herokuapp.com/infinite_scroll",
    "https://the-internet.herokuapp.com/infinite_scroll/1",
    "https://the-internet.herokuapp.com/infinite_scroll/2",
    "https://the-internet.herokuapp.com/infinite_scroll/3",
    "https://the-internet.herokuapp.com/infinite_scroll/4",
    "https://the-internet.herokuapp.com/infinite_scroll/5",
    "https://the-internet.herokuapp.com/tables"
  ])
  const newWorkflows = scenarios.filter((scenario) =>
    [
      "saucedemo",
      "books-toscrape",
      "todomvc",
      "the-internet-iframe",
      "the-internet-drag",
      "the-internet-scroll",
      "the-internet-tables"
    ].includes(scenario.name)
  )
  expect(newWorkflows).toHaveLength(7)
  expect(Replay.recordingProblems(newWorkflows, fileOf)).toEqual([])
})
