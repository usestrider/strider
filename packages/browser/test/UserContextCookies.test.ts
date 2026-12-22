import { assert, describe, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import { Browser, CookieJar, Reason, StorageState, Url, UserContext } from "../src/index.ts"
import * as Protocol from "../src/protocol/Protocol.ts"

const origin = "https://app.example.com"
const response = (request: HttpClientRequest.HttpClientRequest, cookies: ReadonlyArray<string>, status = 200) =>
  HttpClientResponse.fromWeb(
    request,
    new Response(null, {
      status,
      headers: [...cookies.map((value) => ["set-cookie", value] as [string, string]), [
        "location",
        `${origin}/app/next`
      ]]
    })
  )

const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.scoped, Effect.provide(Browser.layerTest("")))

describe("UserContext.withCookies", () => {
  it.effect("adds URL-filtered httpOnly cookies alongside explicit cookies, preserving repeated names", () =>
    run(Effect.gen(function*() {
      const context = yield* Browser.newContext()
      for (
        const [name, value, path, secure] of [["session", "root", "/", false], ["session", "app", "/app", false], [
          "elsewhere",
          "no",
          "/other",
          false
        ], ["tls", "no", "/", true]] as const
      ) {
        yield* context.cookies.set({
          name,
          value,
          scope: { domain: "app.example.com", path },
          httpOnly: true,
          secure
        })
      }
      const seen: Array<string | undefined> = []
      const client = HttpClient.make((request) => {
        seen.push(request.headers.cookie)
        return Effect.succeed(response(request, []))
      })
      yield* client.get(`${origin}/app/page`)
      assert.deepStrictEqual(seen, [undefined])
      yield* UserContext.withCookies(client, context).execute(
        HttpClientRequest.get("http://app.example.com/app/page").pipe(
          HttpClientRequest.setHeader("cookie", "explicit=yes")
        )
      )
      const sent = seen[1]!.split("; ").sort()
      assert.deepStrictEqual(sent, ["explicit=yes", "session=app", "session=root"])
      const other = yield* Browser.newContext()
      yield* client.pipe(UserContext.withCookies(other)).get(`${origin}/app/page`)
      assert.isUndefined(seen[2])
    })))

  it.effect("stores every response cookie before returning, applies defaults and Max-Age precedence", () =>
    run(Effect.gen(function*() {
      const context = yield* Browser.newContext()
      yield* context.cookies.set({ name: "deleted", value: "old", scope: { domain: "app.example.com", path: "/" } })
      yield* context.cookies.set({ name: "deleted", value: "keep", scope: { domain: "app.example.com", path: "/app" } })
      const client = UserContext.withCookies(
        HttpClient.make((request) =>
          Effect.succeed(response(request, [
            "same=root; Path=/; HttpOnly",
            "same=app; Path=/app",
            "default=value",
            "deleted=no; Path=/; Max-Age=0; Expires=Wed, 01 Jan 2099 00:00:00 GMT",
            "past=no; Expires=Thu, 01 Jan 1970 00:00:01 GMT",
            "alive=yes; Max-Age=3600; Expires=Thu, 01 Jan 1970 00:00:01 GMT"
          ]))
        ),
        context
      )
      yield* client.get(`${origin}/app/login`)
      const cookies = yield* context.cookies.listFor(`${origin}/app/page`)
      assert.deepStrictEqual(cookies.map((c) => [c.name, Redacted.value(c.value), c.domain, c.path]).sort(), [
        ["alive", "yes", "app.example.com", "/app"],
        ["default", "value", "app.example.com", "/app"],
        ["deleted", "keep", "app.example.com", "/app"],
        ["same", "app", "app.example.com", "/app"],
        ["same", "root", "app.example.com", "/"]
      ])
    })))

  it.effect("keeps cookie failures typed and skips transport after a failed read", () =>
    run(Effect.gen(function*() {
      const context = yield* Browser.newContext()
      const original = yield* context.cookies.listFor("invalid").pipe(Effect.flip)
      let calls = 0
      const client = HttpClient.make((request) => {
        calls++
        return Effect.succeed(response(request, ["saved=yes"]))
      })
      const readFailure = { ...context, cookies: { ...context.cookies, listFor: () => Effect.fail(original) } }
      assert.strictEqual(yield* UserContext.withCookies(client, readFailure).get(origin).pipe(Effect.flip), original)
      assert.strictEqual(calls, 0)
      const connectionLost = new Protocol.ProtocolError({
        reason: new Protocol.SessionEnded({ why: "connectionLost" })
      })
      const writeError = new CookieJar.CookieJarError({
        operation: "CookieJar.set",
        reason: new Reason.BackendFailure({
          kind: "Rejected",
          method: "Storage.setCookies",
          hint: connectionLost.message,
          cause: connectionLost
        }),
        diagnostics: original.diagnostics
      })
      const writeFailure = { ...context, cookies: { ...context.cookies, set: () => Effect.fail(writeError) } }
      assert.strictEqual(yield* UserContext.withCookies(client, writeFailure).get(origin).pipe(Effect.flip), writeError)
      assert.strictEqual(calls, 1)
    })))

  it.effect("does no cookie work until execution and leaves other contexts untouched", () =>
    run(Effect.gen(function*() {
      const context = yield* Browser.newContext()
      let reads = 0
      let writes = 0
      const selected = {
        ...context,
        cookies: {
          ...context.cookies,
          listFor: (url: string) =>
            Effect.suspend(() => {
              reads++
              return context.cookies.listFor(url)
            }),
          set: (cookie: Parameters<typeof context.cookies.set>[0]) =>
            Effect.suspend(() => {
              writes++
              return context.cookies.set(cookie)
            })
        }
      }
      const base = HttpClient.make((request) =>
        Effect.succeed(response(request, ["value=hello%20world; Path=/", "foreign=no; Domain=other.example.com"]))
      )
      const wrapped = base.pipe(UserContext.withCookies(selected))
      assert.strictEqual(reads, 0)
      assert.strictEqual(writes, 0)
      yield* base.get(origin)
      assert.strictEqual(reads, 0)
      assert.strictEqual(writes, 0)
      yield* wrapped.get(origin)
      assert.strictEqual(reads, 1)
      assert.strictEqual(writes, 1)
      const cookies = yield* context.cookies.listFor(origin)
      assert.strictEqual(Redacted.value(cookies[0]!.value), "hello%20world")
    })))

  it.effect("only accepts response domains the server can set", () =>
    run(Effect.gen(function*() {
      const context = yield* Browser.newContext()
      const client = HttpClient.make((request) =>
        Effect.succeed(response(request, [
          "ordinary=yes; Domain=example.co.uk; Path=/",
          "suffix=no; Domain=co.uk; Path=/",
          "foreign=no; Domain=elsewhere.co.uk; Path=/",
          "partitioned=no; Secure; Partitioned; Path=/"
        ]))
      ).pipe(UserContext.withCookies(context))
      yield* client.get("https://api.example.co.uk/login")
      const cookies = yield* context.cookies.list
      assert.deepStrictEqual(cookies.map(({ name, domain }) => [name, domain]), [["ordinary", ".example.co.uk"]])
    })))

  it.effect("keeps the transport's response body and request scope", () =>
    run(Effect.gen(function*() {
      const context = yield* Browser.newContext()
      const source = new Response("body", { headers: { "set-cookie": "session=yes; Path=/" } })
      let signal: AbortSignal | undefined
      const base = HttpClient.make((request, _url, abort) => {
        signal = abort
        return Effect.succeed(HttpClientResponse.fromWeb(request, source))
      })
      const client = base.pipe(UserContext.withCookies(context), HttpClient.withScope)
      yield* Effect.scoped(Effect.gen(function*() {
        const response = yield* client.get(origin)
        assert.isFalse(source.bodyUsed)
        assert.isFalse(signal?.aborted)
        assert.strictEqual(yield* response.text, "body")
        assert.lengthOf(yield* context.cookies.listFor(origin), 1)
      }))
      assert.isTrue(signal?.aborted)
    })))

  it.effect("stores redirect cookies before sending the next hop", () =>
    run(Effect.gen(function*() {
      const context = yield* Browser.newContext()
      let calls = 0
      const client = HttpClient.make((request) => {
        calls++
        if (calls === 1) return Effect.succeed(response(request, ["login=yes; Path=/"], 302))
        assert.strictEqual(request.headers.cookie, "login=yes")
        return Effect.succeed(response(request, []))
      }).pipe(
        UserContext.withCookies(context),
        HttpClient.mapRequest(HttpClientRequest.prependUrl(origin)),
        HttpClient.followRedirects()
      )
      yield* client.get("/login")
      assert.strictEqual(calls, 2)
    })))

  it.effect("returns the response when it sets a cookie that browsers ignore", () =>
    run(Effect.gen(function*() {
      const context = yield* Browser.newContext()
      const refused = yield* context.cookies.set({
        name: "ignored",
        value: "yes",
        scope: { url: origin },
        sameSite: "none",
        secure: false
      }).pipe(Effect.flip)
      assert.isTrue(CookieJar.isCookieJarError(refused) && refused.reason._tag === "InvalidInput")
      const client = HttpClient.make((request) =>
        Effect.succeed(response(request, [
          "before=yes; Path=/",
          "ignored=yes; Path=/; SameSite=None",
          "after=yes; Path=/"
        ], 201))
      ).pipe(UserContext.withCookies(context))
      const created = yield* client.post(`${origin}/api/orders`)
      assert.strictEqual(created.status, 201)
      const names = (yield* context.cookies.listFor(origin)).map((cookie) => cookie.name).sort()
      assert.deepStrictEqual(names, ["after", "before"])
    })))
})

const partitioned = {
  _tag: "Partitioned",
  topLevelSite: Url.Site.make("https://example.com"),
  crossSiteAncestor: Option.none()
} as const

/** Cookies a browser refuses for their name prefix or partition, each with the rule its hint names. */
const refusedInputs: ReadonlyArray<readonly [CookieJar.Input, string]> = [
  [{ name: "__Secure-plain", value: "1", scope: { url: origin }, secure: false }, "__Secure- cookie needs Secure"],
  [{ name: "__secure-lower", value: "1", scope: { url: origin }, secure: false }, "__Secure- cookie needs Secure"],
  [{ name: "__Host-plain", value: "1", scope: { url: origin }, secure: false }, "__Host- cookie needs Secure"],
  [{ name: "__HOST-upper", value: "1", scope: { url: origin }, secure: false }, "__Host- cookie needs Secure"],
  [
    { name: "__Host-wide", value: "1", scope: { domain: ".app.example.com", path: "/" }, secure: true },
    "no leading-dot domain"
  ],
  [{ name: "__Host-deep", value: "1", scope: { domain: "app.example.com", path: "/sub" }, secure: true }, "path /"],
  // A URL scope's default path is the URL's directory, here /sub
  [{ name: "__Host-dir", value: "1", scope: { url: `${origin}/sub/page` } }, "path /"],
  [
    { name: "chip", value: "1", scope: { url: origin }, secure: false, sameSite: "lax", partitionKey: partitioned },
    "partitioned cookie needs Secure"
  ]
]

describe("CookieJar.set and a browser's cookie rules", () => {
  it.effect("refuses a cookie that breaks a name prefix or partition rule as InvalidInput naming the rule", () =>
    run(Effect.gen(function*() {
      const context = yield* Browser.newContext()
      for (const [input, rule] of refusedInputs) {
        const error = yield* context.cookies.set(input).pipe(Effect.flip)
        assert(CookieJar.isCookieJarError(error) && error.reason._tag === "InvalidInput", `${input.name}: ${error}`)
        assert.include(String(error.reason.hint), rule, input.name)
      }
      assert.deepStrictEqual(yield* context.cookies.list, [])
    })))

  it.effect("keeps a cookie that follows the rules, a __Host- one with a host-only domain without a dot among them", () =>
    run(Effect.gen(function*() {
      const context = yield* Browser.newContext()
      yield* context.cookies.set({ name: "__Secure-ok", value: "1", scope: { url: origin } })
      yield* context.cookies.set({ name: "__Host-url", value: "1", scope: { url: `${origin}/page` } })
      yield* context.cookies.set({
        name: "__Host-domain",
        value: "1",
        scope: { domain: "app.example.com", path: "/" },
        secure: true
      })
      // A name that only contains a prefix, or a prefix without its dash, isn't held to the prefix's rule
      yield* context.cookies.set({ name: "x__Host-", value: "1", scope: { url: origin }, secure: false })
      yield* context.cookies.set({ name: "__Hostname", value: "1", scope: { url: origin }, secure: false })
      const names = (yield* context.cookies.list).map((cookie) => cookie.name).sort()
      assert.deepStrictEqual(names, ["__Host-domain", "__Host-url", "__Hostname", "__Secure-ok", "x__Host-"])
    })))

  it.effect("skips a response's prefixed cookie that breaks its rule in withCookies, as a browser does", () =>
    run(Effect.gen(function*() {
      const context = yield* Browser.newContext()
      const client = HttpClient.make((request) =>
        Effect.succeed(
          response(request, [
            "__Secure-plain=1; Path=/",
            "__Host-wide=1; Path=/; Secure; Domain=app.example.com",
            "kept=yes; Path=/"
          ])
        )
      ).pipe(UserContext.withCookies(context))
      yield* client.get(`${origin}/api`)
      const names = (yield* context.cookies.listFor(origin)).map((cookie) => cookie.name).sort()
      assert.deepStrictEqual(names, ["kept"])
    })))
})

const savedCookie = (name: string, fields: Partial<ConstructorParameters<typeof CookieJar.Cookie>[0]> = {}) =>
  new CookieJar.Cookie({
    name: CookieJar.Name.make(name),
    value: Redacted.make("1"),
    domain: CookieJar.Domain.make("app.example.com"),
    path: "/",
    expires: Option.none(),
    httpOnly: false,
    secure: false,
    sameSite: Option.none(),
    partitionKey: { _tag: "Unpartitioned" },
    priority: Option.none(),
    ...fields
  })

/** Saved cookies a browser refuses, one per rule. */
const refusedSaved = [
  savedCookie("__secure-lower"),
  savedCookie("__Host-plain"),
  savedCookie("__Host-wide", { secure: true, domain: CookieJar.Domain.make(".app.example.com") }),
  savedCookie("__Host-deep", { secure: true, path: "/sub" }),
  savedCookie("chip", { partitionKey: partitioned })
]

describe("A storage state with a cookie that breaks a browser's cookie rule", () => {
  it.effect("refuses the saved cookie before checking proxy capabilities", () =>
    run(Effect.gen(function*() {
      const error = yield* Browser.newContext({
        storageState: new StorageState.StorageState({ cookies: [savedCookie("__Secure-plain")], origins: [] }),
        proxy: { server: "ftp://proxy.test" }
      }).pipe(Effect.flip)
      assert(UserContext.isUserContextError(error))
      assert.strictEqual(error.reason._tag, "InvalidInput")
      assert.include(String(error.reason.hint), "__Secure- cookie needs Secure")
    })))

  it.effect("fails newContext and setStorageState as InvalidInput naming the cookie and its rule", () =>
    run(Effect.gen(function*() {
      for (const cookie of refusedSaved) {
        const state = new StorageState.StorageState({ cookies: [savedCookie("fine"), cookie], origins: [] })
        const created = yield* Browser.newContext({ storageState: state }).pipe(Effect.flip)
        assert(
          UserContext.isUserContextError(created) && created.reason._tag === "InvalidInput",
          `${cookie.name}: ${created}`
        )
        assert.include(String(created.reason.hint), `${cookie.name} at ${cookie.domain}${cookie.path} (`)
        const context = yield* Browser.newContext({ storageStateTracking: true })
        yield* context.cookies.set({ name: "kept", value: "1", scope: { url: origin } })
        const replaced = yield* context.setStorageState(state).pipe(Effect.flip)
        assert.isTrue(UserContext.isUserContextError(replaced) && replaced.reason._tag === "InvalidInput", cookie.name)
        assert.deepStrictEqual((yield* context.cookies.list).map((each) => each.name), ["kept"])
      }
    })))

  it.effect("restores a secure __Host- cookie with a host-only domain and path /", () =>
    run(Effect.gen(function*() {
      const state = new StorageState.StorageState({
        cookies: [savedCookie("__Host-ok", { secure: true })],
        origins: []
      })
      const context = yield* Browser.newContext({ storageState: state })
      assert.deepStrictEqual((yield* context.cookies.list).map((each) => each.name), ["__Host-ok"])
    })))
})
