/** `Url.Pattern`'s exact URLs, compared as the browser writes a URL. */
import { assert, describe, it } from "@effect/vitest"
import * as vm from "node:vm"
import * as UrlPattern from "../src/internal/urlPattern.ts"

describe("An exact URL pattern", () => {
  it("matches the URL as the browser writes it", () => {
    for (
      const [pattern, url] of [
        ["ws://h", "ws://h/"],
        ["http://h", "http://h/"],
        ["HTTP://H:80/", "http://h/"],
        ["http://h/a b", "http://h/a%20b"]
      ] as const
    ) assert.isTrue(UrlPattern.compile(pattern)(url), `${pattern} against ${url}`)
  })

  it("still matches itself", () => {
    for (const url of ["http://h/", "ws://h:8080/socket?x=1"]) assert.isTrue(UrlPattern.compile(url)(url), url)
  })

  it("compares a pattern that isn't an absolute URL as it is written", () => {
    assert.isTrue(UrlPattern.compile("not a url")("not a url"))
    assert.isFalse(UrlPattern.compile("not a url")("not%20a%20url"))
  })
})

describe("A regular expression filter", () => {
  it("is tested against the whole URL", () => {
    const matches = UrlPattern.compile(/\/api\/items$/)
    assert.isTrue(matches("https://shop.example/api/items"))
    assert.isFalse(matches("https://shop.example/api/items/1"))
  })

  it("matches every request alike with the g or y flag", () => {
    for (const regex of [/api/g, /https/y, /api/gy]) {
      const matches = UrlPattern.compile(regex)
      for (let i = 0; i < 4; i++) assert.isTrue(matches("https://shop.example/api"), `${regex} on try ${i}`)
      assert.strictEqual(regex.lastIndex, 0)
    }
  })

  it("is recognized from another realm", () => {
    const regex = vm.runInNewContext("/API/i") as RegExp
    assert.isFalse(regex instanceof RegExp)
    assert.isTrue(UrlPattern.compile(regex)("https://shop.example/api"))
    assert.strictEqual(UrlPattern.describe(regex), "/API/i")
  })
})

describe("A URLPattern filter", () => {
  it("keeps its ignoreCase", () => {
    const matches = UrlPattern.compile(new URLPattern("https://shop.example/API/:id", { ignoreCase: true }))
    assert.isTrue(matches("https://shop.example/api/42"))
    assert.isFalse(UrlPattern.compile(new URLPattern("https://shop.example/API/:id"))("https://shop.example/api/42"))
  })

  it("is recognized without its tag, as Node before 24.22 makes one", () => {
    const pattern = new URLPattern({ pathname: "/api/*" })
    Object.defineProperty(pattern, Symbol.toStringTag, { value: undefined })
    assert.strictEqual(Object.prototype.toString.call(pattern), "[object Object]")
    assert.isTrue(UrlPattern.compile(pattern)("https://shop.example/api/items"))
  })

  it("is described as no string pattern is", () => {
    assert.strictEqual(
      UrlPattern.describe(new URLPattern({ pathname: "/api/*" })),
      `URLPattern { pathname: "/api/*" }`
    )
  })
})
