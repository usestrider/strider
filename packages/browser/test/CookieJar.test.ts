/** Which cookies `CookieJar.listFor` says a request to a URL sends, and which `CookieJar.remove` removes. */
import { assert, describe, it } from "@effect/vitest"
import { Browser, CookieJar, Diagnostics, Url } from "@usestrider/browser"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Result from "effect/Result"

const sentOver = (host: string) =>
  Effect.scoped(Effect.gen(function*() {
    const context = yield* Browser.newContext()
    const jar = context.cookies
    yield* jar.set({ name: "secure", value: "1", scope: { url: `https://${host}/` }, secure: true })
    yield* jar.set({ name: "plain", value: "1", scope: { url: `https://${host}/` }, secure: false })
    const sent = yield* jar.listFor(`http://${host}:8080/`)
    return sent.map((cookie) => cookie.name).sort()
  })).pipe(Effect.provide(Browser.layerTest("")))

describe("CookieJar.listFor", () => {
  // Browsers treat these hosts as secure contexts, and send Secure cookies to them over http
  for (
    const host of ["localhost", "app.localhost", "localhost.", "app.localhost.", "127.0.0.1", "127.1.2.3", "[::1]"]
  ) {
    it.effect(`includes a Secure cookie over http on ${host}`, () =>
      Effect.gen(function*() {
        assert.deepStrictEqual(yield* sentOver(host), ["plain", "secure"])
      }))
  }

  for (const host of ["example.com", "localhost.example.com", "128.0.0.1"]) {
    it.effect(`leaves out a Secure cookie over http on ${host}`, () =>
      Effect.gen(function*() {
        assert.deepStrictEqual(yield* sentOver(host), ["plain"])
      }))
  }
})

describe("CookieJar.set", () => {
  it.effect("omits credentials from a rejected scope URL in the error message", () =>
    Effect.scoped(Effect.gen(function*() {
      const { cookies } = yield* Browser.newContext()
      const url = Url.Url.make("ftp://reader:example-password@example.test/app")
      const error = yield* Effect.flip(cookies.set({ name: "session", value: "1", scope: { url } }))
      assert.isTrue(CookieJar.isCookieJarError(error))
      assert.notInclude(error.message, "example-password")
    })).pipe(Effect.provide(Browser.layerTest(""))))

  it.effect("makes a cookie scoped by an https URL Secure when it doesn't say", () =>
    Effect.scoped(Effect.gen(function*() {
      const { cookies } = yield* Browser.newContext()
      yield* cookies.set({ name: "session", value: "1", scope: { url: "https://example.test/" } })
      const [cookie] = yield* cookies.list
      assert.isDefined(cookie)
      assert.isTrue(cookie.secure)
    })).pipe(Effect.provide(Browser.layerTest(""))))

  for (
    const { expectedHint, omitted, url } of [
      { url: "about:blank", expectedHint: `"about:blank" isn't one` },
      { url: "about:srcdoc", expectedHint: `"about:srcdoc" isn't one` },
      { url: "data:,Hello%2C%20World!", expectedHint: `"data:REDACTED" isn't one`, omitted: "Hello" },
      { url: "data:///,", expectedHint: `"data:REDACTED" isn't one` },
      { url: "file:///tmp/page.html", expectedHint: `"file:///tmp/page.html" isn't one` },
      { url: "file://localhost/tmp/page.html", expectedHint: `"file:///tmp/page.html" isn't one` },
      { url: "ftp://example.test/", expectedHint: `"ftp://example.test/" isn't one` },
      { url: "ws://example.test/", expectedHint: `"ws://example.test/" isn't one` },
      { url: "wss://example.test/", expectedHint: `"wss://example.test/" isn't one` },
      { url: "/relative", expectedHint: "the URL doesn't parse", omitted: "/relative" }
    ]
  ) {
    it.effect(`refuses a non-HTTP(S) or invalid scope URL (${url}) as InvalidInput`, () =>
      Effect.scoped(Effect.gen(function*() {
        const { cookies } = yield* Browser.newContext()
        const set = yield* Effect.result(cookies.set({ name: "session", value: "1", scope: { url } }))
        assert.isTrue(Result.isFailure(set), `expected ${url} to fail`)
        if (Result.isSuccess(set)) return
        assert.isTrue(CookieJar.isCookieJarError(set.failure), String(set.failure))
        if (!CookieJar.isCookieJarError(set.failure)) return
        assert.strictEqual(set.failure.reason._tag, "InvalidInput")
        if (set.failure.reason._tag !== "InvalidInput") return
        assert.strictEqual(set.failure.reason.input, "scope")
        assert.strictEqual(set.failure.reason.hint, expectedHint)
        assert.include(set.failure.reason.message, expectedHint)
        if (omitted !== undefined) assert.notInclude(set.failure.message, omitted)
        assert.deepStrictEqual(yield* cookies.list, [])
      })).pipe(Effect.provide(Browser.layerTest(""))))
  }

  for (
    const { label, localHint, omitted, strictHint, url } of [
      {
        label: "authority URL with credentials, query, and fragment",
        url: "ftp://reader:example-password@example.test/app?token=secret-token#frag-secret",
        strictHint: `"ftp://example.test/app?token=REDACTED" isn't one`,
        localHint: `${
          JSON.stringify("ftp://reader:example-password@example.test/app?token=secret-token#frag-secret")
        } isn't one`,
        omitted: ["reader", "example-password", "secret-token", "frag-secret"]
      },
      {
        label: "unparseable credentialed URL",
        url: "http://reader:example-password@example.test:badport/app?token=secret-token",
        strictHint: "the URL doesn't parse",
        localHint: `${
          JSON.stringify("http://reader:example-password@example.test:badport/app?token=secret-token")
        } doesn't parse`,
        omitted: ["reader", "example-password", "secret-token", "example.test", "badport"]
      },
      {
        label: "schemeless credentials",
        url: "user:example-password@example.test/app",
        strictHint: "the URL isn't one",
        localHint: `${JSON.stringify("user:example-password@example.test/app")} isn't one`,
        omitted: ["user", "example-password", "example.test"]
      },
      {
        label: "data URL payload",
        url: "data:text/plain,example-password",
        strictHint: `"data:REDACTED" isn't one`,
        localHint: `${JSON.stringify("data:text/plain,example-password")} isn't one`,
        omitted: ["text/plain", "example-password"]
      },
      {
        label: "authority-form data URL payload",
        url: "data:///,example-password",
        strictHint: `"data:REDACTED" isn't one`,
        localHint: `${JSON.stringify("data:///,example-password")} isn't one`,
        omitted: ["example-password"]
      },
      {
        label: "authority-form javascript URL",
        url: "javascript://%0aalert('example-password')",
        strictHint: "the URL isn't one",
        localHint: `${JSON.stringify("javascript://%0aalert('example-password')")} isn't one`,
        omitted: ["alert", "example-password"]
      },
      {
        label: "authority-form about URL",
        url: "about://blank/example-password",
        strictHint: "the URL isn't one",
        localHint: `${JSON.stringify("about://blank/example-password")} isn't one`,
        omitted: ["blank", "example-password"]
      },
      {
        label: "non-authority wrapped URL",
        url: "blob:https://reader:example-password@example.test/uuid",
        strictHint: "the URL isn't one",
        localHint: `${JSON.stringify("blob:https://reader:example-password@example.test/uuid")} isn't one`,
        omitted: ["reader", "example-password", "example.test", "uuid"]
      }
    ]
  ) {
    it.effect(`redacts ${label} under strict preset and shows raw URL under local preset`, () =>
      Effect.scoped(Effect.gen(function*() {
        const { cookies } = yield* Browser.newContext()
        const strictError = yield* Effect.flip(cookies.set({ name: "session", value: "1", scope: { url } }))
        assert.isTrue(CookieJar.isCookieJarError(strictError), String(strictError))
        if (!CookieJar.isCookieJarError(strictError)) return
        assert.strictEqual(strictError.reason._tag, "InvalidInput")
        if (strictError.reason._tag !== "InvalidInput") return
        assert.strictEqual(strictError.reason.input, "scope")
        assert.strictEqual(strictError.reason.hint, strictHint)
        for (const secret of omitted) assert.notInclude(strictError.message, secret)

        const localError = yield* Effect.flip(
          cookies.set({ name: "session", value: "1", scope: { url } }).pipe(Diagnostics.withPreset("local"))
        )
        assert.isTrue(CookieJar.isCookieJarError(localError), String(localError))
        if (!CookieJar.isCookieJarError(localError)) return
        assert.strictEqual(localError.reason._tag, "InvalidInput")
        if (localError.reason._tag !== "InvalidInput") return
        assert.strictEqual(localError.reason.input, "scope")
        assert.strictEqual(localError.reason.hint, localHint)
        assert.include(localError.message, url)
      })).pipe(Effect.provide(Browser.layerTest(""))))
  }

  for (
    const { expectedSecure, url } of [
      { url: "http://example.test/app/page", expectedSecure: false },
      { url: "https://example.test/app/page", expectedSecure: true },
      { url: "HTTPS://EXAMPLE.TEST/app/page", expectedSecure: true }
    ]
  ) {
    it.effect(`accepts an HTTP(S) scope URL (${url}) with its host, default path, and secure default`, () =>
      Effect.scoped(Effect.gen(function*() {
        const { cookies } = yield* Browser.newContext()
        yield* cookies.set({ name: "session", value: "1", scope: { url } })
        const [cookie] = yield* cookies.list
        assert.isDefined(cookie)
        assert.strictEqual(cookie.domain, "example.test")
        assert.strictEqual(cookie.path, "/app")
        assert.strictEqual(cookie.secure, expectedSecure)
      })).pipe(Effect.provide(Browser.layerTest(""))))
  }
})

/** The names left after `remove(match)`, from a jar of cookies on two hosts, two paths and two partitions. */
const leftAfter = (match: CookieJar.Match) =>
  Effect.scoped(Effect.gen(function*() {
    const context = yield* Browser.newContext()
    const jar = context.cookies
    yield* jar.set({ name: "session", value: "1", scope: { url: "https://app.example.com/" } })
    yield* jar.set({ name: "session_id", value: "1", scope: { domain: ".example.com", path: "/" } })
    yield* jar.set({ name: "theme", value: "1", scope: { url: "https://app.example.com/admin/x" } })
    yield* jar.set({ name: "other", value: "1", scope: { url: "https://other.test/" } })
    yield* jar.set({
      name: "chip",
      value: "1",
      scope: { url: "https://widget.test/" },
      partitionKey: {
        _tag: "Partitioned",
        topLevelSite: Url.Site.make("https://news.test"),
        crossSiteAncestor: Option.none()
      }
    })
    yield* jar.set({ name: "chip", value: "2", scope: { url: "https://widget.test/" } })
    yield* jar.remove(match)
    return (yield* jar.list).map((cookie) => `${cookie.name}@${cookie.partitionKey._tag}`).sort()
  })).pipe(Effect.provide(Browser.layerTest("")))

const everyCookie = [
  "chip@Partitioned",
  "chip@Unpartitioned",
  "other@Unpartitioned",
  "session@Unpartitioned",
  "session_id@Unpartitioned",
  "theme@Unpartitioned"
]
const without = (...removed: ReadonlyArray<string>) => everyCookie.filter((each) => !removed.includes(each))

describe("CookieJar.remove", () => {
  it.effect("removes the cookies an exact name names, in every partition", () =>
    Effect.gen(function*() {
      assert.deepStrictEqual(yield* leftAfter({ name: "chip" }), without("chip@Partitioned", "chip@Unpartitioned"))
    }))

  it.effect("removes the cookies whose name a pattern matches", () =>
    Effect.gen(function*() {
      assert.deepStrictEqual(
        yield* leftAfter({ name: /^session/ }),
        without("session@Unpartitioned", "session_id@Unpartitioned")
      )
    }))

  it.effect("matches every cookie with a global pattern, which keeps no state between cookies", () =>
    Effect.gen(function*() {
      assert.deepStrictEqual(
        yield* leftAfter({ name: /e/g }),
        without(
          "other@Unpartitioned",
          "session@Unpartitioned",
          "session_id@Unpartitioned",
          "theme@Unpartitioned"
        )
      )
      assert.deepStrictEqual(yield* leftAfter({ name: /e/y }), [...everyCookie])
    }))

  it.effect("removes a domain's cookies, whatever their name, by string or pattern", () =>
    Effect.gen(function*() {
      // A string names the domain with or without its leading dot
      assert.deepStrictEqual(yield* leftAfter({ domain: "example.com" }), without("session_id@Unpartitioned"))
      assert.deepStrictEqual(
        yield* leftAfter({ domain: "app.example.com" }),
        without("session@Unpartitioned", "theme@Unpartitioned")
      )
      // A pattern is tested against the domain as stored
      assert.deepStrictEqual(
        yield* leftAfter({ domain: /example\.com$/ }),
        without(
          "session@Unpartitioned",
          "session_id@Unpartitioned",
          "theme@Unpartitioned"
        )
      )
    }))

  it.effect("removes a path's cookies, by string or pattern", () =>
    Effect.gen(function*() {
      assert.deepStrictEqual(yield* leftAfter({ path: "/admin" }), without("theme@Unpartitioned"))
      assert.deepStrictEqual(yield* leftAfter({ path: /^\/$/ }), ["theme@Unpartitioned"])
    }))

  it.effect("removes only the cookies in a partition when given its key", () =>
    Effect.gen(function*() {
      assert.deepStrictEqual(
        yield* leftAfter({
          name: "chip",
          partitionKey: {
            _tag: "Partitioned",
            topLevelSite: Url.Site.make("https://news.test"),
            crossSiteAncestor: Option.none()
          }
        }),
        without("chip@Partitioned")
      )
      assert.deepStrictEqual(
        yield* leftAfter({
          partitionKey: {
            _tag: "Partitioned",
            topLevelSite: Url.Site.make("https://elsewhere.test"),
            crossSiteAncestor: Option.none()
          }
        }),
        [...everyCookie]
      )
      assert.deepStrictEqual(
        yield* leftAfter({ name: "chip", partitionKey: { _tag: "Unpartitioned" } }),
        without(
          "chip@Unpartitioned"
        )
      )
    }))

  it.effect("removes every cookie when the match names nothing", () =>
    Effect.gen(function*() {
      assert.deepStrictEqual(yield* leftAfter({}), [])
    }))
})

describe("CookieJar filter isolation", () => {
  it.effect("removes cookies at the default test clock time", () =>
    Effect.scoped(Effect.gen(function*() {
      const { cookies } = yield* Browser.newContext()
      yield* cookies.set({ name: "session", value: "1", scope: { url: "https://example.test/" } })
      assert.strictEqual((yield* cookies.list).length, 1)
      yield* cookies.remove({ name: "session" })
      assert.deepStrictEqual(yield* cookies.list, [])
    })).pipe(Effect.provide(Browser.layerTest(""))))

  it.effect("preserves the caller's pattern position", () =>
    Effect.gen(function*() {
      const pattern = /session/g
      pattern.lastIndex = 3
      yield* leftAfter({ name: pattern })
      assert.strictEqual(pattern.lastIndex, 3)
    }))

  it.effect("keeps cookies in partitions with different ancestor bits", () =>
    Effect.scoped(Effect.gen(function*() {
      const { cookies } = yield* Browser.newContext()
      for (const ancestor of [false, true]) {
        yield* cookies.set({
          name: "chip",
          value: "1",
          scope: { url: "https://widget.test/" },
          partitionKey: {
            _tag: "Partitioned",
            topLevelSite: Url.Site.make("https://news.test"),
            crossSiteAncestor: Option.some(ancestor)
          }
        })
      }
      assert.strictEqual((yield* cookies.list).length, 2)
      yield* cookies.remove({
        partitionKey: {
          _tag: "Partitioned",
          topLevelSite: Url.Site.make("https://news.test"),
          crossSiteAncestor: Option.some(false)
        }
      })
      assert.strictEqual((yield* cookies.list).length, 1)
    })).pipe(Effect.provide(Browser.layerTest(""))))

  it.effect("uses the same absent ancestor bit for setting and removing a partition", () =>
    Effect.scoped(Effect.gen(function*() {
      const { cookies } = yield* Browser.newContext()
      yield* cookies.set({
        name: "cross_site",
        value: "1",
        scope: { url: "https://widget.test/" },
        partitionKey: {
          _tag: "Partitioned",
          topLevelSite: Url.Site.make("https://news.test"),
          crossSiteAncestor: Option.some(true)
        }
      })
      yield* cookies.remove({
        partitionKey: {
          _tag: "Partitioned",
          topLevelSite: Url.Site.make("https://news.test"),
          crossSiteAncestor: Option.none()
        }
      })
      assert.strictEqual((yield* cookies.list).length, 1)
    })).pipe(Effect.provide(Browser.layerTest(""))))

  it.effect("uses the test clock for cookie expiry", () =>
    Effect.scoped(Effect.gen(function*() {
      const { cookies } = yield* Browser.newContext()
      const now = yield* Clock.currentTimeMillis
      yield* cookies.set({
        name: "future",
        value: "1",
        scope: { url: "https://example.test/" },
        expires: new Date(now + 60_000)
      })
      assert.strictEqual((yield* cookies.list).length, 1)
    })).pipe(Effect.provide(Browser.layerTest(""))))
})

describe("CookieJar.set sameSite", () => {
  it.effect("leaves SameSite unset when sameSite is omitted, and sets what it names", () =>
    Effect.scoped(Effect.gen(function*() {
      const { cookies } = yield* Browser.newContext()
      yield* cookies.set({ name: "unset", value: "1", scope: { url: "https://example.test/" } })
      yield* cookies.set({ name: "lax", value: "1", scope: { url: "https://example.test/" }, sameSite: "lax" })
      const listed = (yield* cookies.list).map((cookie) =>
        `${cookie.name}: ${Option.getOrElse(cookie.sameSite, () => "unset")}`
      ).sort()
      assert.deepStrictEqual(listed, ["lax: lax", "unset: unset"])
    })).pipe(Effect.provide(Browser.layerTest(""))))
})

describe("CookieJar nameless cookies", () => {
  it.effect("sets, lists and removes a cookie with an empty name, leaving a named one", () =>
    Effect.scoped(Effect.gen(function*() {
      const { cookies } = yield* Browser.newContext()
      yield* cookies.set({ name: "", value: "unnamed", scope: { url: "https://example.test/" } })
      yield* cookies.set({ name: "named", value: "1", scope: { url: "https://example.test/" } })
      const listed = yield* cookies.list
      assert.deepStrictEqual(listed.map((cookie) => cookie.name).sort(), ["", "named"])
      yield* cookies.remove({ name: "" })
      assert.deepStrictEqual((yield* cookies.list).map((cookie) => cookie.name), ["named"])
    })).pipe(Effect.provide(Browser.layerTest(""))))

  it.effect("refuses a cookie whose name and value are both empty", () =>
    Effect.scoped(Effect.gen(function*() {
      const { cookies } = yield* Browser.newContext()
      const error = yield* Effect.flip(cookies.set({ name: "", value: "", scope: { url: "https://example.test/" } }))
      if (error._tag !== "CookieJarError") return yield* Effect.die(error)
      assert.strictEqual(error.reason._tag, "InvalidInput")
      assert.deepStrictEqual(yield* cookies.list, [])
    })).pipe(Effect.provide(Browser.layerTest(""))))
})

describe("CookieJar SameSite=None", () => {
  it.effect("refuses a SameSite=None cookie that isn't Secure, which no browser stores", () =>
    Effect.scoped(Effect.gen(function*() {
      const { cookies } = yield* Browser.newContext()
      const set = yield* Effect.result(
        cookies.set({
          name: "cross",
          value: "1",
          scope: { url: "https://example.test/" },
          sameSite: "none",
          secure: false
        })
      )
      assert(Result.isFailure(set), "set succeeded")
      const error = set.failure
      assert(error._tag === "CookieJarError" && error.reason._tag === "InvalidInput", String(error))
      assert.include(["sameSite", "secure"], error.reason.input)
      assert.deepStrictEqual(yield* cookies.list, [])
    })).pipe(Effect.provide(Browser.layerTest(""))))
})

/** What `toCookie` makes of the cookie the jar lists after setting `name`. */
const converted = (name: string) =>
  Effect.scoped(Effect.gen(function*() {
    const { cookies } = yield* Browser.newContext()
    yield* cookies.set({ name, value: "v", scope: { url: "https://example.test/" } })
    const listed = yield* cookies.listFor("https://example.test/")
    assert.strictEqual(listed.length, 1)
    return CookieJar.toCookie(listed[0]!)
  })).pipe(Effect.provide(Browser.layerTest("")))

describe("CookieJar.toCookie", () => {
  it.effect("converts an ordinary cookie, its value unredacted", () =>
    Effect.gen(function*() {
      const result = yield* converted("session")
      assert.isTrue(Result.isSuccess(result))
      if (Result.isFailure(result)) return
      assert.strictEqual(result.success.name, "session")
      assert.strictEqual(result.success.value, "v")
    }))

  // Browsers store names outside the HTTP token grammar, which effect/http's Cookie requires
  for (const name of ["", "cart[item]"]) {
    it.effect(`fails InvalidCookieName for a listed cookie named ${JSON.stringify(name)}`, () =>
      Effect.gen(function*() {
        const result = yield* converted(name)
        assert.isTrue(Result.isFailure(result))
        if (Result.isSuccess(result)) return
        assert.strictEqual(result.failure.reason._tag, "InvalidCookieName")
      }))
  }
})
