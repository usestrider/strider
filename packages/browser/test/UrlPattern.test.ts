/** `Url.Pattern`'s exact URLs, compared as the browser writes a URL. */
import { assert, describe, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as vm from "node:vm"
import { Browser, Diagnostics, Route } from "../src/index.ts"
import * as Redaction from "../src/internal/redaction.ts"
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
  it("retains an error thrown while reading the filter's tag", () => {
    const error = new Error("cannot read pattern tag")
    const pattern = /orders/
    Object.defineProperty(pattern, Symbol.toStringTag, {
      get() {
        throw error
      }
    })
    const result = UrlPattern.tryCompile(pattern)
    assert.strictEqual(result._tag, "Failure")
    if (result._tag === "Failure") assert.strictEqual(result.error, error)
  })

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
  it("describes the pathname tested by a native URLPattern with an overridden pathname getter", () => {
    const filter = new URLPattern({ pathname: "/orders" })
    Object.defineProperty(filter, "pathname", { get: () => "/archive" })

    const prepared = UrlPattern.prepare(filter)
    const matches = prepared.compile()
    assert.isTrue(matches("https://example.test/orders"))
    assert.isFalse(matches("https://example.test/archive"))
    assert.strictEqual(Redaction.routePattern(prepared.snapshot, "local"), "URLPattern { pathname: \"/orders\" }")
  })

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

  it("does not read component properties off non-URLPattern objects and guards toString", () => {
    const runtimeUrl = new URL("https://reader:secret@shop.example/api?token=abc#frag")
    assert.strictEqual(UrlPattern.describe(runtimeUrl), runtimeUrl.href)
    assert.isFalse(UrlPattern.describe(runtimeUrl).startsWith("URLPattern {"))
    const throwing = {
      toString(): string {
        throw new Error("secret")
      }
    }
    assert.strictEqual(UrlPattern.describe(throwing), "[Unreadable]")
  })

  it("throws a static CompileError and omits runtime TypeError text under strict", () => {
    const runtimeUrl = new URL("https://reader:secret@shop.example/api?token=abc#frag")
    let caught: unknown
    try {
      UrlPattern.compile(runtimeUrl as unknown as string)
    } catch (error) {
      caught = error
    }
    assert.instanceOf(caught, Error)
    assert.strictEqual((caught as Error).message, "Expected a string, a RegExp, or a URLPattern")
    const runtimeUrlSnapshot = UrlPattern.snapshot(runtimeUrl)
    assert.strictEqual(
      UrlPattern.compileHint(runtimeUrlSnapshot, caught, "strict"),
      "the pattern doesn't compile: Expected a string, a RegExp, or a URLPattern"
    )
    assert.strictEqual(
      UrlPattern.compileHint(runtimeUrlSnapshot, caught, "local"),
      `${runtimeUrl.href} doesn't compile: Expected a string, a RegExp, or a URLPattern`
    )

    const echoingRuntimeError = new TypeError("Failed to construct URLPattern: https://reader:secret@shop.example/:id(")
    assert.strictEqual(
      UrlPattern.compileHint(
        UrlPattern.snapshot("https://reader:secret@shop.example/:id("),
        echoingRuntimeError,
        "strict"
      ),
      `"https://shop.example/:id(" doesn't compile`
    )
    assert.strictEqual(
      UrlPattern.compileHint(
        UrlPattern.snapshot("https://reader:secret@shop.example:badport/("),
        echoingRuntimeError,
        "strict"
      ),
      "the pattern doesn't compile"
    )
    assert.strictEqual(
      UrlPattern.compileHint(
        UrlPattern.snapshot("https://reader:secret@shop.example/:id("),
        echoingRuntimeError,
        "local"
      ),
      `"https://reader:secret@shop.example/:id(" doesn't compile: ${echoingRuntimeError.message}`
    )
    const patternObj = new URLPattern({
      protocol: "https",
      username: "reader",
      password: "secret",
      hostname: "shop.example",
      pathname: "/api",
      search: "token=abc",
      hash: "frag"
    })
    assert.strictEqual(
      UrlPattern.compileHint(UrlPattern.snapshot(patternObj), echoingRuntimeError, "strict"),
      `URLPattern { protocol: "https", hostname: "shop.example", pathname: "/api", search: "REDACTED" } doesn't compile`
    )

    const saved = (globalThis as { URLPattern?: unknown }).URLPattern
    try {
      ;(globalThis as { URLPattern?: unknown }).URLPattern = undefined
      let missingError: unknown
      try {
        UrlPattern.compile("https://reader:secret@shop.example/api/:id?token=abc#frag")
      } catch (error) {
        missingError = error
      }
      assert.instanceOf(missingError, Error)
      assert.strictEqual((missingError as Error).message, "This runtime has no URLPattern")
      assert.strictEqual(
        UrlPattern.compileHint(
          UrlPattern.snapshot("https://reader:secret@shop.example/api/:id?token=abc#frag"),
          missingError,
          "strict"
        ),
        `"https://shop.example/api/:id?token=REDACTED" doesn't compile: This runtime has no URLPattern`
      )
    } finally {
      ;(globalThis as { URLPattern?: unknown }).URLPattern = saved
    }
  })

  it("prepare and tryCompile capture stateful RegExp once and avoid reading URLPattern getters on success", () => {
    let sourceReads = 0
    let flagsReads = 0
    let tagReads = 0
    class StatefulRegExp extends RegExp {
      override get source() {
        return ++sourceReads === 1 ? "first" : "second"
      }
      override get flags() {
        return ++flagsReads === 1 ? "i" : ""
      }
      get [Symbol.toStringTag]() {
        tagReads += 1
        return undefined
      }
    }
    const regex = new StatefulRegExp("original")
    const prepared = UrlPattern.prepare(regex)
    const matches = prepared.compile()
    assert.strictEqual(sourceReads, 1)
    assert.strictEqual(flagsReads, 1)
    assert.strictEqual(tagReads, 1)
    assert.strictEqual(Redaction.routePattern(prepared.snapshot, "local"), "/first/i")
    assert.isTrue(matches("https://shop.example/FIRST"))
    assert.isFalse(matches("https://shop.example/second"))

    let componentReads = 0
    const urlPattern = new URLPattern({ pathname: "/api/*" })
    Object.defineProperty(urlPattern, "pathname", {
      get() {
        componentReads += 1
        return "/api/*"
      }
    })
    const compiled = UrlPattern.tryCompile(urlPattern)
    assert.strictEqual(compiled._tag, "Success")
    assert.strictEqual(componentReads, 0)
    if (compiled._tag === "Success") {
      assert.isTrue(compiled.matches("https://shop.example/api/items"))
    }
  })

  it("rejects non-string RegExp source/flags and coerces overridden URLPattern getters once", () => {
    let stringified = 0
    const nonStringFlags = {
      toString: () => {
        stringified += 1
        return "i"
      }
    }
    const badSource = Object.create(RegExp.prototype) as RegExp
    Object.defineProperty(badSource, "source", { get: () => undefined })
    Object.defineProperty(badSource, "flags", { get: () => "" })
    const badSourceReal = new RegExp("ok")
    Object.defineProperty(badSourceReal, "source", { get: () => undefined })
    const badFlagsReal = new RegExp("ok")
    Object.defineProperty(badFlagsReal, "flags", { get: () => nonStringFlags })

    for (const bad of [badSourceReal, badFlagsReal]) {
      const prepared = UrlPattern.prepare(bad)
      assert.deepStrictEqual(prepared.snapshot, { _tag: "Other", description: "[Unreadable]" })
      assert.throws(() => prepared.compile(), /Expected a string, a RegExp, or a URLPattern/)
      const tried = UrlPattern.tryCompile(bad)
      assert.strictEqual(tried._tag, "Failure")
      if (tried._tag === "Failure") {
        assert.deepStrictEqual(tried.snapshot, { _tag: "Other", description: "[Unreadable]" })
        assert.strictEqual(
          UrlPattern.compileHint(tried.snapshot, tried.error, "strict"),
          "the pattern doesn't compile: Expected a string, a RegExp, or a URLPattern"
        )
      }
    }
    assert.strictEqual(stringified, 0)
    assert.strictEqual(UrlPattern.tryCompile(badSource)._tag, "Failure")

    let protocolToStrings = 0
    const coercedPattern = {
      [Symbol.toStringTag]: "URLPattern",
      get protocol() {
        return {
          toString: () => {
            protocolToStrings += 1
            return "https"
          }
        }
      },
      hostname: "shop.example",
      get pathname() {
        return undefined
      },
      test: () => true
    }
    const coercedSnap = UrlPattern.snapshot(coercedPattern)
    assert.strictEqual(protocolToStrings, 1)
    assert.strictEqual(
      Redaction.routePattern(coercedSnap, "strict"),
      `URLPattern { protocol: "https", hostname: "shop.example" }`
    )
    assert.strictEqual(
      Redaction.routePattern(coercedSnap, "local"),
      `URLPattern { protocol: "https", hostname: "shop.example" }`
    )
    assert.strictEqual(protocolToStrings, 1)

    const numericProtocol = {
      [Symbol.toStringTag]: "URLPattern",
      get protocol() {
        return 42
      },
      pathname: "/api",
      test: () => true
    }
    const numericSnap = UrlPattern.snapshot(numericProtocol)
    assert.strictEqual(Redaction.routePattern(numericSnap, "strict"), "REDACTED")
    assert.strictEqual(Redaction.routePattern(numericSnap, "local"), `URLPattern { protocol: "42", pathname: "/api" }`)

    const throwingComponent = {
      [Symbol.toStringTag]: "URLPattern",
      get pathname() {
        throw new Error("secret-component")
      },
      test: () => true
    }
    assert.deepStrictEqual(UrlPattern.snapshot(throwingComponent), { _tag: "Other", description: "[Unreadable]" })
  })

  it("ignores shadowed component getters and tags on native URLPattern instances", () => {
    const jsPattern = new URLPattern({ protocol: "javascript", pathname: "secret-payload" })
    Object.defineProperty(jsPattern, "protocol", { get: () => "https" })
    Object.defineProperty(jsPattern, "hostname", { get: () => 42 })
    Object.defineProperty(jsPattern, "pathname", {
      get: () => {
        throw new Error("should-not-run")
      }
    })
    Object.defineProperty(jsPattern, Symbol.toStringTag, {
      get: () => {
        throw new Error("tag-should-not-run")
      }
    })

    assert.isTrue(UrlPattern.isUrlPatternObject(jsPattern))
    const prepared = UrlPattern.prepare(jsPattern)
    assert.strictEqual(Redaction.routePattern(prepared.snapshot, "strict"), "REDACTED")
    assert.strictEqual(
      Redaction.routePattern(prepared.snapshot, "local"),
      `URLPattern { protocol: "javascript", pathname: "secret-payload" }`
    )
    assert.isTrue(prepared.compile()("javascript:secret-payload"))
    assert.isFalse(prepared.compile()("https://example.test/"))
  })

  it("uses a native URLPattern subclass's test method", () => {
    class ArchivePattern extends URLPattern {
      override test(url: string): boolean {
        return this.pathname === "/orders" && url === "https://example.test/archive"
      }
    }
    const matches = UrlPattern.compile(new ArchivePattern({ pathname: "/orders" }))
    assert.isTrue(matches("https://example.test/archive"))
    assert.isFalse(matches("https://example.test/orders"))
  })

  it("captures a native URLPattern instance's test method once when compiling", () => {
    const pattern = new URLPattern({ pathname: "/orders" })
    let reads = 0
    Object.defineProperty(pattern, "test", {
      get() {
        reads += 1
        return function(this: URLPattern, url: string) {
          assert.strictEqual(this, pattern)
          return url === "https://example.test/archive"
        }
      }
    })
    const compiled = UrlPattern.tryCompile(pattern)
    assert.strictEqual(compiled._tag, "Success")
    if (compiled._tag === "Success") {
      assert.isTrue(compiled.matches("https://example.test/archive"))
      assert.isFalse(compiled.matches("https://example.test/orders"))
    }
    assert.strictEqual(reads, 1)
  })

  it.effect("rejects unreadable or non-callable native URLPattern test methods with a redacted InvalidInput", () =>
    Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const secret = "secret-payload"
      for (
        const descriptor of [
          { value: secret },
          {
            get: () => {
              throw new Error(secret)
            }
          }
        ]
      ) {
        const pattern = new URLPattern({ protocol: "javascript", pathname: secret })
        Object.defineProperty(pattern, "protocol", { get: () => "https" })
        Object.defineProperty(pattern, "test", descriptor)
        const error = yield* page.route(pattern, () => Route.fallthrough).pipe(Effect.flip)
        assert.strictEqual(error._tag, "RouteError")
        if (error._tag === "RouteError") {
          const reason = error.reason
          assert.strictEqual(reason._tag, "InvalidInput")
          if (reason._tag === "InvalidInput") assert.include(reason.hint, "REDACTED doesn't compile")
        }
        assert.notInclude(error.message, secret)
      }
    })).pipe(Diagnostics.withPreset("strict"), Effect.provide(Browser.layerTest(""))))

  it("validates .test on foreign tagged URLPattern objects", () => {
    const missingTest = { [Symbol.toStringTag]: "URLPattern", protocol: "https", hostname: "shop.example" }
    const preparedMissing = UrlPattern.prepare(missingTest as unknown as URLPattern)
    assert.throws(() => preparedMissing.compile(), /Expected a string, a RegExp, or a URLPattern/)
    const triedMissing = UrlPattern.tryCompile(missingTest as unknown as URLPattern)
    assert.strictEqual(triedMissing._tag, "Failure")
    if (triedMissing._tag === "Failure") {
      assert.strictEqual(
        Redaction.routePattern(triedMissing.snapshot, "strict"),
        `URLPattern { protocol: "https", hostname: "shop.example" }`
      )
      assert.include(String(triedMissing.error), "Expected a string, a RegExp, or a URLPattern")
    }

    const testError = new Error("secret-test-getter")
    const throwingTest = {
      [Symbol.toStringTag]: "URLPattern",
      protocol: "https",
      hostname: "shop.example",
      get test() {
        throw testError
      }
    }
    const triedThrowing = UrlPattern.tryCompile(throwingTest as unknown as URLPattern)
    assert.strictEqual(triedThrowing._tag, "Failure")
    if (triedThrowing._tag === "Failure") {
      assert.strictEqual(triedThrowing.error, testError)
      assert.strictEqual(
        UrlPattern.compileHint(triedThrowing.snapshot, triedThrowing.error, "strict"),
        `URLPattern { protocol: "https", hostname: "shop.example" } doesn't compile`
      )
    }
    assert.throws(() => UrlPattern.compile(throwingTest as unknown as URLPattern), /secret-test-getter/)
  })

  it("formats rejected objects without re-reading Symbol.toStringTag and mirrors ToPrimitive", () => {
    const crossRealm = vm.runInNewContext(`
      let reads = 0;
      ({
        get reads() { return reads; },
        obj: {
          get [Symbol.toStringTag]() {
            return ++reads === 1 ? "CrossFirst" : "CrossSecond";
          }
        }
      })
    `) as { readonly reads: number; readonly obj: unknown }
    const crossTried = UrlPattern.tryCompile(crossRealm.obj as URLPattern)
    assert.strictEqual(crossTried._tag, "Failure")
    assert.strictEqual(crossRealm.reads, 1)
    if (crossTried._tag === "Failure") {
      assert.strictEqual(Redaction.routePattern(crossTried.snapshot, "local"), "[object CrossFirst]")
    }

    assert.strictEqual(UrlPattern.describe(Object.create(null)), "[Unreadable]")
    assert.strictEqual(
      UrlPattern.describe(Object.assign(Object.create(null), { valueOf: () => "null-proto-value" })),
      "null-proto-value"
    )
    assert.strictEqual(
      UrlPattern.describe({ toString: () => ({}), valueOf: () => 42 }),
      "42"
    )
    assert.strictEqual(
      UrlPattern.describe({ [Symbol.toPrimitive]: (hint: string) => `prim:${hint}` }),
      "prim:string"
    )
    assert.strictEqual(
      UrlPattern.describe({ [Symbol.toPrimitive]: () => Symbol("nope") }),
      "[Unreadable]"
    )
    assert.strictEqual(
      UrlPattern.describe({ [Symbol.toPrimitive]: () => ({}) }),
      "[Unreadable]"
    )
    assert.strictEqual(
      UrlPattern.describe({ toString: () => Symbol("nope") }),
      "[Unreadable]"
    )

    const tagError = new Error("secret-tag-error")
    let tagReads = 0
    const throwingTag = {
      get [Symbol.toStringTag]() {
        tagReads += 1
        throw tagError
      }
    }
    assert.isFalse(UrlPattern.isRegExp(throwingTag))
    assert.isFalse(UrlPattern.isUrlPatternObject(throwingTag))
    tagReads = 0
    const prepared = UrlPattern.prepare(throwingTag as unknown as URLPattern)
    assert.deepStrictEqual(prepared.snapshot, { _tag: "Other", description: "[Unreadable]" })
    assert.strictEqual(tagReads, 1)
    assert.throws(() => prepared.compile(), /secret-tag-error/)
    assert.strictEqual(tagReads, 1)
  })

  it("reuses the tag when a null-prototype object borrows another realm's Object.prototype.toString", () => {
    const foreignToString = vm.runInNewContext("Object.prototype.toString") as () => string
    let reads = 0
    const filter = Object.create(null, {
      toString: { value: foreignToString },
      [Symbol.toStringTag]: { get: () => ++reads === 1 ? "First" : "Second" }
    })
    assert.strictEqual(UrlPattern.describe(filter), "[object First]")
    assert.strictEqual(reads, 1)
  })

  it("reuses the tag when ToPrimitive calls Object.prototype.toString through another slot", () => {
    const foreignToString = vm.runInNewContext("Object.prototype.toString") as () => string
    for (const converter of [Object.prototype.toString, foreignToString]) {
      for (
        const slot of [
          { [Symbol.toPrimitive]: converter },
          { toString: () => ({}), valueOf: converter }
        ]
      ) {
        let reads = 0
        const filter = {
          ...slot,
          get [Symbol.toStringTag]() {
            return ++reads === 1 ? "First" : "Second"
          }
        }
        assert.strictEqual(UrlPattern.describe(filter), "[object First]")
        assert.strictEqual(reads, 1)
      }
    }
  })

  it("calls custom, bound, and proxied toString methods", () => {
    const custom = function toString() {
      return "custom description"
    }
    assert.strictEqual(UrlPattern.describe({ toString: custom }), "custom description")
    assert.strictEqual(
      UrlPattern.describe({ toString: Object.prototype.toString.bind(null) }),
      "[object Null]"
    )
    let reads = 0
    const proxied = {
      toString: new Proxy(Object.prototype.toString, {}),
      get [Symbol.toStringTag]() {
        return ++reads === 1 ? "First" : "Second"
      }
    }
    assert.strictEqual(UrlPattern.describe(proxied), "[object Second]")
    assert.strictEqual(reads, 2)
  })
})
