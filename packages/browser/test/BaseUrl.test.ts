/** A context's `baseURL`: how relative URLs and URL patterns resolve against it. */
import { assert, describe, it } from "@effect/vitest"
import { Browser } from "@usestrider/browser"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as BaseUrl from "../src/internal/baseUrl.ts"
import * as BrowserImpl from "../src/internal/browser.ts"
import * as Fake from "../src/internal/fake.ts"
import * as Filters from "../src/internal/filters.ts"
import * as Handles from "../src/internal/handles.ts"
import * as Routes from "../src/internal/routes.ts"
import * as UrlPattern from "../src/internal/urlPattern.ts"

const base = "http://127.0.0.1:8080/app/index.html"

describe("A relative URL to navigate to", () => {
  it("resolves against the base as a link does", () => {
    // A path from the root replaces the base's path; one without a slash replaces its last segment
    assert.strictEqual(BaseUrl.url("/a", base)?.href, "http://127.0.0.1:8080/a")
    assert.strictEqual(BaseUrl.url("a", base)?.href, "http://127.0.0.1:8080/app/a")
    assert.strictEqual(BaseUrl.url("?q=1", base)?.href, "http://127.0.0.1:8080/app/index.html?q=1")
  })

  it("is used as given when it's absolute", () => {
    assert.strictEqual(BaseUrl.url("https://example.com/x", base)?.href, "https://example.com/x")
    assert.strictEqual(BaseUrl.url("about:blank", base)?.href, "about:blank")
  })

  it("doesn't parse without a base", () => {
    assert.isUndefined(BaseUrl.url("/a", undefined))
    assert.strictEqual(BaseUrl.url("https://example.com/", undefined)?.href, "https://example.com/")
  })
})

describe("A relative URL pattern", () => {
  it("resolves against the base, keeping its globs", () => {
    const pattern = BaseUrl.pattern("/api/**", base)
    assert.strictEqual(pattern, "http://127.0.0.1:8080/api/**")
    assert.isTrue(UrlPattern.compile(pattern)("http://127.0.0.1:8080/api/v1/items"))
    assert.strictEqual(BaseUrl.pattern("*.png", base), "*.png")
    assert.strictEqual(BaseUrl.pattern("img/*.png", base), "http://127.0.0.1:8080/app/img/*.png")
  })

  it("resolves a :name pattern into a URLPattern", () => {
    const pattern = BaseUrl.pattern("/products/:id", base)
    assert.strictEqual(pattern, "http://127.0.0.1:8080/products/:id")
    assert.isTrue(UrlPattern.compile(pattern)("http://127.0.0.1:8080/products/42"))
    assert.isFalse(UrlPattern.compile(pattern)("http://127.0.0.1:8080/products/42/reviews"))
    // URLPattern's own syntax survives resolution unencoded
    assert.strictEqual(BaseUrl.pattern("/files/:name{.txt}?", base), "http://127.0.0.1:8080/files/:name{.txt}?")
  })

  it("is used as given when it starts with * or a scheme", () => {
    for (const pattern of ["**/api/**", "*://example.com/", "https://example.com/products/:id", "ws://h/socket"]) {
      assert.strictEqual(BaseUrl.pattern(pattern, base), pattern)
    }
  })

  it("keeps literal marker text inherited from the base", () => {
    assert.strictEqual(
      BaseUrl.pattern("/api/**", "http://zq0zq.example/"),
      "http://zq0zq.example/api/**"
    )
  })

  it("keeps literal marker text after a hostname is lowercased", () => {
    assert.strictEqual(
      BaseUrl.pattern("//ZQ0ZQ.example/**", base),
      "http://zq0zq.example/**"
    )
  })

  it("keeps literal marker text after a hostname is percent-decoded", () => {
    assert.strictEqual(BaseUrl.pattern("/api/**", "http://%7Aq0zq.example/"), "http://zq0zq.example/api/**")
    assert.strictEqual(BaseUrl.pattern("//%7Aq0zq.example/*", base), "http://zq0zq.example/*")
  })

  it("does not turn a percent-encoded literal host into a wildcard", () => {
    const input = "//%2A.example/a"
    const other = "http://other.example/a"
    assert.isFalse(UrlPattern.compile(`http:${input}`)(other))
    assert.isFalse(UrlPattern.compile(BaseUrl.pattern(input, base))(other))
  })

  it("does not turn a Unicode literal host into a wildcard", () => {
    const input = "//＊.example/a"
    const other = "http://other.example/a"
    assert.isFalse(UrlPattern.compile(`http:${input}`)(other))
    assert.isFalse(UrlPattern.compile(BaseUrl.pattern(input, base))(other))
  })

  it("keeps a host as written when decoding it would add a `+`", () => {
    const shop = "https://shop.example/app/"
    const url = "https://a+b.example/items/7"
    const encoded = BaseUrl.resolve("//a%2Bb.example/items/:id", shop)
    assert.strictEqual(encoded.text, "https://a%2Bb.example/items/:id")
    assert.isTrue(UrlPattern.compileMatcher(encoded.matcher)(url))
    const fullWidth = BaseUrl.resolve("//a＋b.example/items/:id", shop)
    assert.isTrue(UrlPattern.compileMatcher(fullWidth.matcher)(url))
    assert.strictEqual(BaseUrl.pattern("//a%2Bb.example/**", shop), "https://a%2Bb.example/**")
  })

  it("keeps userinfo when normalising a relative pattern's host", () => {
    const input = "//user@EXAMPLE.com/a"
    const other = "http://example.com/a"
    assert.isFalse(UrlPattern.compile(`http:${input}`)(other))
    const pattern = BaseUrl.pattern(input, base)
    assert.isFalse(UrlPattern.compile(pattern)(other))
    assert.strictEqual(pattern, "http://user@example.com/a")
    assert.isTrue(UrlPattern.compile(pattern)("http://user@example.com/a"))
  })

  it("keeps userinfo when normalising a relative WebSocket pattern's host", () => {
    const input = "//user@EXAMPLE.com/a"
    const other = "wss://example.com/a"
    assert.isFalse(UrlPattern.compile(`wss:${input}`)(other))
    const pattern = BaseUrl.webSocketPattern(input, "https://base.example/").text
    assert.isFalse(UrlPattern.compile(pattern)(other))
    assert.strictEqual(pattern, "wss://user@example.com/a")
    assert.isTrue(UrlPattern.compile(pattern)("wss://user@example.com/a"))
  })

  it("keeps parent segments within the path and leaves backslashes as pattern text", () => {
    assert.strictEqual(BaseUrl.pattern("//other.example/../../a/**", base), "http://other.example/a/**")
    assert.strictEqual(BaseUrl.pattern("/a/../../**", base), "http://127.0.0.1:8080/**")
    assert.strictEqual(BaseUrl.pattern("a\\b/**", base), "http://127.0.0.1:8080/app/a\\b/**")
  })

  it("joins patterns to a file base's scheme, empty host and path", () => {
    const file = "file:///tmp/app/index.html?q=1#f"
    assert.strictEqual(BaseUrl.pattern("/assets/**", file), "file:///assets/**")
    assert.strictEqual(BaseUrl.pattern("../assets/**", file), "file:///tmp/assets/**")
    assert.strictEqual(BaseUrl.pattern("../../../assets/**", file), "file:///assets/**")
    assert.strictEqual(BaseUrl.pattern("", file), "file:///tmp/app/index.html?q=1")
  })

  it("joins each form of relative pattern to the part of the base it replaces", () => {
    const withQuery = "http://127.0.0.1:8080/app/index.html?x=1#f"
    for (
      const [pattern, resolved] of [
        ["./x", "http://127.0.0.1:8080/app/x"],
        ["../../../x/**", "http://127.0.0.1:8080/x/**"],
        ["?q=*", "http://127.0.0.1:8080/app/index.html?q=*"],
        ["#f*", "http://127.0.0.1:8080/app/index.html?x=1#f*"],
        ["", "http://127.0.0.1:8080/app/index.html?x=1"],
        ["//*.example/**", "http://*.example/**"]
      ] as const
    ) assert.strictEqual(BaseUrl.pattern(pattern, withQuery), resolved, pattern)
  })

  it("removes a wildcard segment followed by a parent segment", () => {
    assert.strictEqual(BaseUrl.pattern("/a/*/../b", base), "http://127.0.0.1:8080/a/b")
  })

  it("keeps a percent-encoded uppercase host when a parent segment removes the wildcard", () => {
    const pattern = BaseUrl.pattern("//%5A%51%30%5A%51.example/*/../a", base)
    assert.strictEqual(pattern, "http://zq0zq.example/a")
    assert.isFalse(UrlPattern.compile(pattern)("http://other.example/a"))
  })

  it("keeps a Unicode host when a parent segment removes the wildcard", () => {
    const pattern = BaseUrl.pattern("//ｚｑ０ｚｑ.example/*/../a", base)
    assert.strictEqual(pattern, "http://zq0zq.example/a")
    assert.isFalse(UrlPattern.compile(pattern)("http://other.example/a"))
  })

  it("keeps a host with stripped tabs when a parent segment removes the wildcard", () => {
    const pattern = BaseUrl.pattern("//z\tq0z\tq.example/*/../a", base)
    assert.strictEqual(pattern, "http://zq0zq.example/a")
    assert.isFalse(UrlPattern.compile(pattern)("http://other.example/a"))
  })

  it("preserves marker text in the input and query and fragment delimiters in globs", () => {
    assert.strictEqual(BaseUrl.pattern("/zq0zq/**", base), "http://127.0.0.1:8080/zq0zq/**")
    const pattern = BaseUrl.pattern("/a*?q=*#x*", base)
    assert.strictEqual(pattern, "http://127.0.0.1:8080/a*?q=*#x*")
    assert.isTrue(UrlPattern.compile(pattern)("http://127.0.0.1:8080/abc?q=one#xyz"))
    assert.strictEqual(BaseUrl.pattern("//HOST/**", base), "http://host/**")
    // A colon after a scheme-shaped name is a scheme under the stated resolution rule.
    assert.strictEqual(BaseUrl.pattern("host:8080/path", base), "host:8080/path")
  })

  it("is unchanged without a base", () => {
    for (const pattern of ["/api/**", "/products/:id", "a"]) {
      assert.strictEqual(BaseUrl.pattern(pattern, undefined), pattern)
    }
  })

  it("takes a WebSocket scheme from the base's for a WebSocket route", () => {
    assert.strictEqual(BaseUrl.webSocketPattern("/ws", base).text, "ws://127.0.0.1:8080/ws")
    assert.strictEqual(BaseUrl.webSocketPattern("/ws/**", "https://example.com/").text, "wss://example.com/ws/**")
    assert.strictEqual(BaseUrl.webSocketPattern("wss://other/ws", base).text, "wss://other/ws")
  })
})

/** Whether a pattern, resolved against a base as an event filter's is, matches each URL. */
const matching = (pattern: string, base: string, urls: ReadonlyArray<string>): ReadonlyArray<boolean> => {
  const matches = Option.getOrThrow(Effect.runSync(Filters.url("test", pattern, base)))
  return urls.map((url) => matches(url))
}

describe("A base URL's own text, joined to a relative pattern", () => {
  it("matches only as literal text when the base holds a :name", () => {
    const named = "https://en.wikipedia.org/wiki/Special:Random"
    // Exact
    assert.deepStrictEqual(
      matching("", named, [named, "https://en.wikipedia.org/wiki/Special:Other", `${named}?x=1`]),
      [true, false, false]
    )
    assert.deepStrictEqual(matching("?a=1", named, [`${named}?a=1`, `${named}a=1`]), [true, false])
    // A glob of its own
    assert.deepStrictEqual(
      matching("?a=*", named, [`${named}?a=1`, "https://en.wikipedia.org/wiki/Special:Other?a=1"]),
      [true, false]
    )
    // A URLPattern of its own
    const inPath = "https://h.example/a:b/index.html"
    assert.deepStrictEqual(
      matching(":id", inPath, ["https://h.example/a:b/42", "https://h.example/aZ/42", "https://h.example/a:b/4/2"]),
      [true, false, false]
    )
    assert.deepStrictEqual(
      matching("?q=:v", named, [`${named}?q=1`, "https://en.wikipedia.org/wiki/Special:Other?q=1"]),
      [true, false]
    )
  })

  it("matches only as literal text when the base holds a *", () => {
    const starred = "http://h.example/files/a*b/index.html"
    // Exact
    assert.deepStrictEqual(
      matching("?q=1", starred, [`${starred}?q=1`, "http://h.example/files/aXXb/index.html?q=1"]),
      [true, false]
    )
    // A glob of its own
    assert.deepStrictEqual(
      matching("img/*.png", starred, ["http://h.example/files/a*b/img/x.png", "http://h.example/files/ab/img/x.png"]),
      [true, false]
    )
    // A URLPattern of its own
    assert.deepStrictEqual(
      matching(":id", starred, ["http://h.example/files/a*b/42", "http://h.example/files/aXXb/42"]),
      [true, false]
    )
  })

  it("keeps the IPv6 host and port literal in a named pattern", () => {
    assert.deepStrictEqual(
      matching("items/:id", "http://[2001:db8::1]:8080/", [
        "http://[2001:db8::1]:8080/items/42",
        "http://[2001:db8::2]:8080/items/42",
        "http://[2001:db8::1]:8081/items/42"
      ]),
      [true, false, false]
    )
  })

  it("leaves a base's username and password out of an exact pattern and its intercept", () => {
    const credentialed = "http://user:pw@h.example/app/index.html"
    for (const [pattern, url] of [["/api", "http://h.example/api"], ["api", "http://h.example/app/api"]] as const) {
      const resolved = BaseUrl.resolve(pattern, credentialed)
      assert.deepStrictEqual(resolved.matcher, { form: "exact", url }, pattern)
      assert.strictEqual(Routes.covering(resolved), url, pattern)
      assert.deepStrictEqual(matching(pattern, credentialed, [url]), [true], pattern)
    }
  })

  it("preserves an empty query inherited from the base", () => {
    const withQuery = "https://example.com/a*b?"
    assert.deepStrictEqual(matching("", withQuery, [withQuery, "https://example.com/a*b"]), [true, false])
  })

  it("keeps the base directory's slash when the first named segment is optional", () => {
    const path = "https://example.com/a*b"
    assert.deepStrictEqual(matching(":id?", `${path}/index.html`, [`${path}/42`, `${path}/`, path]), [
      true,
      true,
      false
    ])
  })

  it("is left out of the literal part once a parent segment removes it", () => {
    const starred = "http://h.example/files/a*b/index.html"
    assert.deepStrictEqual(
      matching("../*.png", starred, ["http://h.example/files/x.png", "http://h.example/files/a*b/x.png"]),
      [true, false]
    )
  })
})

describe("A relative pattern's percent-encoded dot segments", () => {
  it("resolve as . and .. do", () => {
    assert.strictEqual(BaseUrl.pattern("%2e%2e/img/*.png", base), "http://127.0.0.1:8080/img/*.png")
    assert.strictEqual(BaseUrl.pattern(".%2E/img/*.png", base), "http://127.0.0.1:8080/img/*.png")
    assert.strictEqual(BaseUrl.pattern("%2E./img/*.png", base), "http://127.0.0.1:8080/img/*.png")
    assert.strictEqual(BaseUrl.pattern("%2e/img/*.png", base), "http://127.0.0.1:8080/app/img/*.png")
    // The URL a link with the same text resolves to
    assert.deepStrictEqual(matching("%2e%2e/img/x.png", base, [BaseUrl.url("%2e%2e/img/x.png", base)!.href]), [true])
  })
})

describe("An exact URL pattern resolved like a navigation", () => {
  it("uses a URL that parses on its own before applying the base", () => {
    const input = " https:/catalog.example/items"
    const base = "https://shop.example/app/"
    const target = BaseUrl.url(input, base)!.href
    assert.strictEqual(target, "https://catalog.example/items")
    assert.deepStrictEqual(matching(input, base, [target, "https://shop.example/catalog.example/items"]), [true, false])
  })

  it("does not match a manufactured URL when the base cannot resolve a relative path", () => {
    assert.isUndefined(BaseUrl.url("api", "about:blank"))
    const filter = Effect.runSync(Filters.url("test", "api", "about:blank").pipe(Effect.option))
    assert.isFalse(Option.exists(Option.flatten(filter), (matches) => matches("about://api")))
  })
})

describe("A relative exact pattern with a backslash", () => {
  it("resolves a parent after a backslash-separated path as goto does", () => {
    const input = "one\\two/%2e%2e/file"
    assert.deepStrictEqual(matching(input, base, [new URL(input, base).href]), [true])
  })

  it("matches the URL goto goes to with the same text", () => {
    assert.deepStrictEqual(matching("a\\b", base, [BaseUrl.url("a\\b", base)!.href]), [true])
  })
})

describe("A launched default context's base URL", () => {
  it.effect("outlives a control scope and is restored when the launch scope closes", () =>
    Effect.gen(function*() {
      const entry = yield* Effect.gen(function*() {
        const browser = yield* Browser.Browser
        const entry = Handles.target(browser.defaultContext).behind.entry
        assert.strictEqual(BaseUrl.of(entry), base)
        yield* Effect.scoped(Effect.gen(function*() {
          const controlled = yield* browser.defaultContext.control
          assert.strictEqual(BaseUrl.of(Handles.target(controlled).behind.entry), base)
        }))
        assert.strictEqual(BaseUrl.of(entry), base)
        return entry
      }).pipe(Effect.provide(BrowserImpl.layerLaunched(
        "fake",
        { baseURL: base },
        () => undefined,
        Fake.connect([], {
          info: new Browser.Info(Fake.info),
          capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
        })
      )))
      assert.isUndefined(BaseUrl.of(entry))
    }))
})
