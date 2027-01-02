/** Host bindings through the public API, one case per rule, on every backend. */
import { assert, describe, layer } from "@effect/vitest"
import type { Page } from "@usestrider/browser"
import {
  Binding,
  Browser,
  Dialog,
  Expect,
  NetworkRequestEnd,
  PageNavigation,
  Popup,
  Reason,
  Route
} from "@usestrider/browser"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import type * as Layer from "effect/Layer"
import * as Logger from "effect/Logger"
import * as Option from "effect/Option"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import * as Scope from "effect/Scope"
import * as Protocol from "../../../src/protocol/Protocol.ts"
import { site } from "../adapter/harness.ts"
import { fullySupports, supports } from "./capabilities.ts"
import { framed } from "./framed.ts"
import { leaveFromPage } from "./leaveFromPage.ts"
import * as SharedContext from "./sharedContext.ts"
import { newPage } from "./sharedContext.ts"

const fixtureUrl = (origin: string, html: string) => `${origin}/fixture?html=${encodeURIComponent(html)}`
const numbers = { arguments: Schema.Tuple([Schema.Number, Schema.Number]), result: Schema.Number }
/** A document that calls `name` as it parses and shows what it got in `#out`. */
const calling = (name: string) =>
  `<pre id="out">pending</pre><script>document.getElementById("out").textContent = typeof window.${name}; ` +
  `window.${name}?.(2, 3).then((v) => { document.getElementById("out").textContent = "resolved " + v }, ` +
  `(e) => { document.getElementById("out").textContent = "rejected " + e.message })</script>`
/** What a call settles as, read in the page. */
const outcome = (page: Page.Page, name: string, args: ReadonlyArray<unknown>) =>
  page.evaluateInMainWorld(
    ([name, args]) =>
      (window as any)[name](...args).then(
        (value: unknown) => `resolved ${JSON.stringify(value)}`,
        (error: unknown) => error instanceof Error ? `rejected ${error.message}` : "rejected without an Error"
      ) as Promise<string>,
    [name, args] as const
  )
const timeout = 60_000

export const bindings = (name: string, backend: Layer.Layer<Browser.Browser, unknown>) =>
  describe(`${name} bindings`, () => {
    layer(SharedContext.layer(backend), { excludeTestServices: true, timeout })((suite) => {
      const it = SharedContext.guard(suite)

      it.effect("bindings named Math, Symbol, and crypto leave a later binding available in new documents", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          const page = yield* newPage
          yield* page.exposeBinding("Math", numbers, ([a, b]) => Effect.succeed(a * b))
          // WebKit's script that prepares a realm for evaluating reads `Symbol` by name
          if (name !== "WebKit") yield* page.exposeBinding("Symbol", numbers, ([a, b]) => Effect.succeed(a * b))
          yield* page.exposeBinding("crypto", numbers, ([a, b]) => Effect.succeed(a * b))
          const sum = yield* page.exposeBinding("sum", numbers, ([a, b]) => Effect.succeed(a + b))
          yield* page.goto(fixtureUrl(origin, "<p>new</p>"), { waitUntil: "load" })
          assert.strictEqual(yield* outcome(page, "sum", [2, 3]), "resolved 5")
          // Where Symbol is a binding, the answer above was still delivered, and the page still loses the function
          yield* sum.remove
          assert.strictEqual(yield* page.evaluateInMainWorld(() => typeof (window as any).sum), "undefined")
        }).pipe(Effect.scoped))

      it.effect("reads a date without calling the page's replacement toISOString", () =>
        Effect.gen(function*() {
          const page = yield* newPage
          yield* page.evaluateInMainWorld(() => {
            const prototype = Date.prototype
            const original = prototype.toISOString
            prototype.toISOString = function() {
              return original.call(new Date(this.getTime() + 3600000))
            }
          })
          yield* page.exposeBinding("timestamp", {
            arguments: Schema.Tuple([Schema.Date]),
            result: Schema.Number
          }, ([date]) => Effect.succeed(date.getTime()))
          const time = yield* page.evaluateInMainWorld(() => (window as any).timestamp(new Date(0)) as Promise<number>)
          assert.strictEqual(time, 0)
        }).pipe(Effect.scoped))

      it.effect("reads an enumerable window field in a dictionary only once", () =>
        Effect.gen(function*() {
          const page = yield* newPage
          yield* page.exposeBinding("readValue", {
            arguments: Schema.Tuple([Schema.Unknown]),
            result: Schema.Unknown
          }, ([value]) => Effect.succeed(value))
          const result = yield* page.evaluateInMainWorld(() => {
            let reads = 0
            const data = Object.defineProperty(Object.create(null), "window", {
              enumerable: true,
              get: () => ++reads
            })
            return (window as any).readValue(data) as Promise<{ window: number }>
          })
          assert.deepStrictEqual(result, { window: 1 })
        }).pipe(Effect.scoped))

      it.effect("accepts numbers when the page has replaced built-ins before exposure", () =>
        Effect.gen(function*() {
          const page = yield* newPage
          yield* page.evaluateInMainWorld(() => {
            for (const name of ["Map", "Set", "Date", "Error", "WeakMap", "ArrayBuffer", "Node"]) {
              ;(window as any)[name] = class {
                own = true
              }
            }
          })
          yield* page.exposeBinding("sum", numbers, ([a, b]) => Effect.succeed(a + b))
          assert.strictEqual(yield* outcome(page, "sum", [2, 3]), "resolved 5")
        }).pipe(Effect.scoped))

      it.effect("refuses another origin's window", () =>
        Effect.gen(function*() {
          const page = yield* newPage
          const { crossSite, origin } = yield* site
          yield* page.exposeBinding("readValue", {
            arguments: Schema.Tuple([Schema.Unknown]),
            result: Schema.Unknown
          }, ([value]) => Effect.succeed(value))
          yield* framed(page, origin, crossSite)
          const result = yield* page.evaluateInMainWorld(() =>
            (window as any).readValue(document.querySelector<HTMLIFrameElement>("#cross")!.contentWindow).then(
              () => "resolved",
              (error: Error) => error.message
            ) as Promise<string>
          )
          assert.include(result, "args[0]")
          assert.include(result, "A window doesn't cross by value")
        }).pipe(Effect.scoped))

      /** Exposes `told`, which records what it is given; `heard` waits for that many calls. */
      const listening = Effect.fnUntraced(function*(page: Page.Page) {
        const told: Array<string> = []
        yield* page.exposeBinding(
          "told",
          { arguments: Schema.Tuple([Schema.String]), result: Schema.Undefined },
          ([text]) =>
            Effect.sync(() => {
              told.push(text)
              return undefined
            })
        )
        const heard = (count: number) =>
          Effect.suspend(() => told.length >= count ? Effect.void : Effect.fail("not yet")).pipe(
            Effect.retry(Schedule.spaced("20 millis")),
            Effect.timeout("5 seconds"),
            Effect.ignore,
            Effect.map(() => [...told].sort())
          )
        return heard
      })
      it.effect("does not call a binding named String while reading its arguments", () =>
        Effect.gen(function*() {
          const page = yield* newPage
          const calls: Array<unknown> = []
          // A binding takes its name from the built-in the next one's page side would read
          yield* page.exposeBinding("Date", {
            arguments: Schema.Tuple([Schema.Unknown]),
            result: Schema.Undefined
          }, () => Effect.succeed(undefined))
          yield* page.exposeBinding("String", {
            arguments: Schema.Tuple([Schema.Unknown]),
            result: Schema.Undefined
          }, ([value]) =>
            Effect.sync(() => {
              calls.push(value)
              return undefined
            }))
          yield* page.evaluateInMainWorld(() => (window as any).String(new Map([[1, 2]])) as Promise<void>)
          assert.deepStrictEqual(calls, [new Map([[1, 2]])])
        }).pipe(Effect.scoped))

      it.effect("carries built-ins and objects tagged as one by their own properties, losing no other call", () =>
        Effect.gen(function*() {
          const page = yield* newPage
          yield* page.exposeBinding("readValue", {
            arguments: Schema.Tuple([Schema.Unknown]),
            result: Schema.Unknown
          }, ([value]) => Effect.succeed(value))
          const values = yield* page.evaluateInMainWorld(() =>
            Promise.all(
              [
                Object("ab"),
                Object(1),
                Object(true),
                new Intl.NumberFormat(),
                new DataView(new ArrayBuffer(1)),
                Object.create(Array.prototype),
                ...["Map", "Set", "Date", "Error"].map((tag) => ({ [Symbol.toStringTag]: tag, tag })),
                // A tag that can't be read is none
                {
                  a: 1,
                  get [Symbol.toStringTag](): string {
                    throw new Error("no tag")
                  }
                }
              ].map((value) => (window as any).readValue(value).catch((error: Error) => error.message))
            )
          )
          // A proxy of one of these holds none of its contents, so it is refused
          const proxied = yield* page.evaluateInMainWorld(() =>
            Promise.all(
              [new Proxy(new Map([[1, 2]]), {}), { at: new Proxy(new Date(0), {}) }]
                .map((value) => (window as any).readValue(value).catch((error: Error) => error.message))
            )
          )
          assert.include(proxied[0] as string, "args[0]")
          assert.include(proxied[0] as string, "A proxy doesn't cross by value")
          assert.include(proxied[1] as string, "args[0].at")
          assert.include(proxied[1] as string, "A proxy doesn't cross by value")
          assert.deepStrictEqual(values, [
            { 0: "a", 1: "b" },
            {},
            {},
            {},
            {},
            {},
            { tag: "Map" },
            { tag: "Set" },
            { tag: "Date" },
            { tag: "Error" },
            { a: 1 }
          ])
          // Explicit resource management is available in Chromium and Firefox.
          if (name !== "WebKit") {
            const resources = yield* page.evaluateInMainWorld((firefox) => {
              const global = window as any
              const items = [new global.DisposableStack(), new global.AsyncDisposableStack()]
              if (firefox) items.push(new global.SuppressedError(1, 2))
              return Promise.all(items.map((item) => global.readValue(item).catch((error: Error) => error.message)))
            }, name === "Firefox")
            assert.deepStrictEqual(resources.slice(0, 2), [{}, {}])
            if (name === "Firefox") assert.include(resources[2] as string, "args[0]")
          }
          // One tagged as a RegExp has no pattern, and the call made beside it still arrives
          const heard = yield* listening(page)
          yield* page.evaluateInMainWorld(() => {
            const global = window as any
            global.told({ [Symbol.toStringTag]: "RegExp" }).catch(() => {})
            global.told("second")
          })
          assert.deepStrictEqual(yield* heard(1), ["second"])
        }).pipe(Effect.scoped))

      it.effect("logs a handler failure after the calling frame has gone", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          const page = yield* newPage
          const started = yield* Deferred.make<void>()
          const removed = yield* Deferred.make<void>()
          const reported = yield* Deferred.make<void>()
          const loggers = new Set(yield* Logger.CurrentLoggers)
          loggers.add(Logger.make((entry) => {
            if (String(entry.cause).includes("refused by the host")) Deferred.doneUnsafe(reported, Effect.void)
          }))
          yield* page.exposeBinding("refuse", numbers, () =>
            Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Deferred.await(removed)),
              Effect.andThen(
                Effect.fail(
                  new Reason.InvalidInput({
                    input: "add",
                    expected: "a request the host accepts",
                    hint: "refused by the host"
                  })
                )
              )
            )).pipe(Effect.provideService(Logger.CurrentLoggers, loggers))
          const frame = fixtureUrl(origin, calling("refuse"))
          yield* page.goto(fixtureUrl(origin, `<iframe src="${frame}"></iframe>`), { waitUntil: "load" })
          yield* Deferred.await(started)
          yield* page.evaluateInMainWorld(() => document.querySelector("iframe")!.remove())
          yield* Deferred.succeed(removed, undefined)
          yield* Deferred.await(reported).pipe(Effect.timeout("5 seconds"))
        }).pipe(Effect.scoped))

      it.effect("decodes a page's arguments, encodes the result and names the calling page and frame", () =>
        Effect.gen(function*() {
          const served = yield* site
          const page = yield* newPage
          const sources: Array<Binding.Source> = []
          yield* page.exposeBinding("add", numbers, ([a, b], source) =>
            Effect.sync(() => {
              sources.push(source)
              return a + b
            }))
          yield* page.goto(fixtureUrl(served.origin, "<p>ready</p>"))
          assert.strictEqual(yield* outcome(page, "add", [2, 3]), "resolved 5")
          assert.deepStrictEqual(sources, [{ page: page.id, frame: page.id }])
        }).pipe(Effect.scoped))

      it.effect("rejects with an Error carrying the decoding failure's or the handler failure's message", () =>
        Effect.gen(function*() {
          const served = yield* site
          const page = yield* newPage
          yield* page.exposeBinding("add", numbers, ([a, b]) => Effect.succeed(a + b))
          yield* page.exposeBinding(
            "refuse",
            numbers,
            () =>
              Effect.fail(
                new Reason.InvalidInput({
                  input: "add",
                  expected: "a request the host accepts",
                  hint: "refused by the host"
                })
              )
          )
          yield* page.goto(fixtureUrl(served.origin, "<p>ready</p>"))
          const undecoded = yield* outcome(page, "add", ["two", 3])
          assert.match(undecoded, /^rejected .*Expected number/)
          assert.strictEqual(
            yield* outcome(page, "refuse", [2, 3]),
            "rejected Invalid add: expected a request the host accepts (refused by the host)"
          )
        }).pipe(Effect.scoped))

      it.effect("carries NaN, -0, and undefined both ways and rejects a value that can't cross", () =>
        Effect.gen(function*() {
          const served = yield* site
          const page = yield* newPage
          const values = Schema.Tuple([Schema.Number, Schema.Number, Schema.Undefined])
          const received: Array<ReadonlyArray<unknown>> = []
          yield* page.exposeBinding("echo", { arguments: values, result: values }, (args) =>
            Effect.sync(() => {
              received.push(args)
              return [NaN, -0, undefined] as const
            }))
          const kept: Array<unknown> = []
          yield* page.exposeBinding(
            "keep",
            { arguments: Schema.Tuple([Schema.Unknown]), result: Schema.Undefined },
            ([value]) =>
              Effect.sync(() => {
                kept.push(value)
                return undefined
              })
          )
          yield* page.goto(fixtureUrl(served.origin, "<p>ready</p>"), { waitUntil: "load" })
          yield* page.evaluateInMainWorld(() =>
            (window as any).keep(JSON.parse(`{"__proto__": {"isAdmin": true}}`)) as Promise<void>
          )
          // An own `__proto__` key arrives as data, and the object inherits nothing of it
          const parsed = kept[0] as Record<string, unknown>
          assert.deepStrictEqual(Object.keys(parsed), ["__proto__"])
          assert.strictEqual(Object.getPrototypeOf(parsed), Object.prototype)
          assert.isUndefined(parsed["isAdmin"])
          const back = yield* page.evaluateInMainWorld(() =>
            (window as any).echo(NaN, -0, undefined).then((result: ReadonlyArray<unknown>) => [
              Number.isNaN(result[0]),
              Object.is(result[1], -0),
              result.length === 3 && result[2] === undefined
            ]) as Promise<ReadonlyArray<boolean>>
          )
          assert.deepStrictEqual(back, [true, true, true])
          assert.strictEqual(received.length, 1)
          assert.isTrue(Number.isNaN(received[0]![0]))
          assert.isTrue(Object.is(received[0]![1], -0))
          assert.strictEqual(received[0]!.length, 3)
          assert.strictEqual(received[0]![2], undefined)
          const refused = yield* page.evaluateInMainWorld(() =>
            (window as any).echo(() => 1).then(
              () => "resolved",
              (error: Error) => `rejected ${error.message}`
            ) as Promise<string>
          )
          assert.match(refused, /^rejected Not serializable at args\[0\] \(/)
          assert.strictEqual(received.length, 1)
          yield* page.exposeBinding(
            "invalidDate",
            { arguments: Schema.Tuple([]), result: Schema.Unknown },
            () => Effect.succeed({ when: new Date(NaN) })
          )
          assert.match(
            yield* page.evaluateInMainWorld(() =>
              (window as any).invalidDate().then(
                () => "resolved",
                (error: Error) => `rejected ${error.message}`
              ) as Promise<string>
            ),
            /^rejected Not serializable at result\.when \(/
          )
          yield* page.exposeBinding(
            "prototypeKeys",
            { arguments: Schema.Tuple([]), result: Schema.Unknown },
            () => Effect.succeed(JSON.parse(`{"constructor":1,"__proto__":2}`))
          )
          assert.strictEqual(
            yield* page.evaluateInMainWorld(() =>
              (window as any).prototypeKeys().then((result: object) => Object.keys(result).join()) as Promise<string>
            ),
            "constructor,__proto__"
          )
        }).pipe(Effect.scoped))

      it.effect("carries a sparse array argument as undefined entries", () =>
        Effect.gen(function*() {
          const page = yield* newPage
          assert.deepStrictEqual(yield* page.evaluateInMainWorld(() => new Array(1)), [undefined])
          assert.deepStrictEqual(
            yield* page.evaluateInMainWorld(
              (items: ReadonlyArray<undefined>) => [items.length, items[0], items[1], items[2]],
              new Array<undefined>(3)
            ),
            [3, undefined, undefined, undefined]
          )
          yield* page.exposeBinding(
            "sparse",
            { arguments: Schema.Tuple([Schema.Array(Schema.Undefined)]), result: Schema.Number },
            ([items]) => Effect.succeed(items.length)
          )
          assert.strictEqual(
            yield* page.evaluateInMainWorld(() => (window as any).sparse(new Array(1)) as Promise<number>),
            1
          )
        }).pipe(Effect.scoped))

      it.effect("omits function-valued object properties of what the page passes, which an evaluation argument refuses", () =>
        Effect.gen(function*() {
          const page = yield* newPage
          const refused = yield* Effect.flip(
            page.evaluateInMainWorld((value) => Object.keys(value), { kept: 1, omitted: () => 1 })
          )
          assert.deepInclude((refused as Page.PageError).reason, { _tag: "NotSerializable", path: "args[0].omitted" })
          const invalid = yield* Effect.flip(page.evaluateInMainWorld((date: Date) => String(date), new Date(NaN)))
          assert.deepInclude((invalid as Page.PageError).reason, { _tag: "NotSerializable", path: "args[0]" })
          // An argument, and a handler's answer, cross nested 296 levels, however each is sent, and no deeper
          const nested = (levels: number, leaf: unknown) => {
            let value = leaf
            for (let i = 0; i < levels; i++) value = { a: value }
            return value
          }
          const levels = (value: unknown) => {
            let count = 0
            for (; typeof value === "object" && value !== null && "a" in value; count++) value = value.a
            return count
          }
          const handle = yield* page.evaluateHandleInMainWorld(() => ({}))
          for (
            const deep of [
              nested(296, 0),
              nested(295, { a: 0, b: undefined }),
              nested(295, { a: 0, constructor: 1 }),
              nested(296, handle)
            ]
          ) assert.strictEqual(yield* page.evaluateInMainWorld(levels, deep), 296)
          const deeper = yield* Effect.flip(page.evaluateInMainWorld(levels, nested(297, 0)))
          assert.deepInclude((deeper as Page.PageError).reason, {
            _tag: "NotSerializable",
            path: `args[0]${".a".repeat(296)}`
          })
          yield* page.exposeBinding(
            "deep",
            { arguments: Schema.Tuple([Schema.Number]), result: Schema.Unknown },
            ([count]) => Effect.succeed(nested(count, 0))
          )
          assert.strictEqual(
            yield* page.evaluateInMainWorld(() =>
              (window as any).deep(296).then((value: any) => {
                let count = 0
                for (; typeof value === "object"; count++) value = value.a
                return count
              }) as Promise<number>
            ),
            296
          )
          assert.match(
            yield* page.evaluateInMainWorld(() =>
              (window as any).deep(297).then(
                () => "resolved",
                (error: Error) => `rejected ${error.message}`
              ) as Promise<string>
            ),
            /^rejected Not serializable at result(\.a){296} \(/
          )
          yield* page.exposeBinding(
            "keysOf",
            { arguments: Schema.Tuple([Schema.Unknown]), result: Schema.Array(Schema.String) },
            ([value]) => Effect.succeed(Object.keys(value as object))
          )
          assert.deepStrictEqual(
            yield* page.evaluateInMainWorld(() =>
              (window as any).keysOf({ kept: 1, omitted: () => 1 }) as Promise<Array<string>>
            ),
            ["kept"]
          )
          // One object in two places of an argument is one object to the handler
          yield* page.exposeBinding(
            "isOne",
            { arguments: Schema.Tuple([Schema.Unknown, Schema.Unknown]), result: Schema.Boolean },
            ([held, other]) => Effect.succeed((held as { readonly x: unknown }).x === other)
          )
          assert.isTrue(
            yield* page.evaluateInMainWorld(() => {
              const object = { a: 1 }
              return (window as any).isOne({ x: object }, object) as Promise<boolean>
            })
          )
        }).pipe(Effect.scoped))

      it.effect("rejects with a fixed message when invoking the handler throws", () =>
        Effect.gen(function*() {
          const page = yield* newPage
          yield* page.exposeBinding("throws", numbers, (): Effect.Effect<number> => {
            throw new Error("a secret the page must not see")
          })
          assert.strictEqual(yield* outcome(page, "throws", [2, 3]), "rejected Binding \"throws\" handler failed")
        }).pipe(Effect.scoped))

      it.effect("rejects with a fixed message when the handler interrupts itself", () =>
        Effect.gen(function*() {
          const page = yield* newPage
          yield* page.exposeBinding("interrupts", numbers, () => Effect.interrupt)
          assert.strictEqual(
            yield* outcome(page, "interrupts", [2, 3]),
            "rejected Binding \"interrupts\" handler failed"
          )
        }).pipe(Effect.scoped))

      it.effect("rejects only the call whose argument getter throws", () =>
        Effect.gen(function*() {
          const page = yield* newPage
          yield* page.exposeBinding(
            "readArgument",
            { arguments: Schema.Tuple([Schema.Unknown]), result: Schema.Number },
            () => Effect.succeed(1)
          )
          const settled = yield* page.evaluateInMainWorld(() => {
            const bad = {
              get value(): number {
                throw new Error("argument getter failed")
              }
            }
            // A node whose description has a part that can't be written down for the host
            const unwritable = document.createElement("p")
            Object.defineProperty(unwritable, "localName", { value: () => "p" })
            return Promise.allSettled([
              (window as any).readArgument(unwritable),
              (window as any).readArgument(bad),
              (window as any).readArgument({ value: 1 })
            ]).then((results) => results.map((result) => result.status))
          })
          // Only the call whose argument can't be read is rejected
          assert.deepStrictEqual(settled, ["rejected", "rejected", "fulfilled"])
          assert.strictEqual(yield* outcome(page, "readArgument", [{ value: 2 }]), "resolved 1")
        }).pipe(Effect.scoped))

      it.effect("rejects a call past the 4096 a document may have waiting", () =>
        Effect.gen(function*() {
          const served = yield* site
          const page = yield* newPage
          const gate = yield* Deferred.make<void>()
          yield* page.exposeBinding("wait", numbers, () => Deferred.await(gate).pipe(Effect.as(0)))
          yield* page.goto(fixtureUrl(served.origin, "<p>ready</p>"), { waitUntil: "load" })
          const next = yield* page.evaluateInMainWorld(() => {
            for (let i = 0; i < 4096; i++) (window as any).wait(1, 2).catch(() => {})
            return (window as any).wait(1, 2).then(
              () => "resolved",
              (error: Error) => `rejected ${error.message}`
            ) as Promise<string>
          })
          assert.strictEqual(
            next,
            "rejected Binding \"wait\" has 4096 calls waiting for their answer; await some first"
          )
        }).pipe(Effect.scoped))

      it.effect("rejects with a fixed message when the handler dies", () =>
        Effect.gen(function*() {
          const served = yield* site
          const page = yield* newPage
          yield* page.exposeBinding("crash", numbers, () => Effect.die("a secret the page must not see"))
          yield* page.goto(fixtureUrl(served.origin, "<p>ready</p>"))
          assert.strictEqual(yield* outcome(page, "crash", [2, 3]), "rejected Binding \"crash\" handler failed")
        }).pipe(Effect.scoped))

      it.effect("covers a page's frames and survives navigation", () =>
        Effect.gen(function*() {
          const served = yield* site
          const page = yield* newPage
          const frames: Array<string> = []
          yield* page.exposeBinding("add", numbers, ([a, b], source) =>
            Effect.sync(() => {
              frames.push(source.frame)
              return a + b
            }))
          yield* page.goto(fixtureUrl(served.origin, "<p>first</p>"))
          yield* page.goto(
            fixtureUrl(served.origin, `<iframe src="${fixtureUrl(served.origin, calling("add"))}"></iframe>`)
          )
          yield* Expect.toHaveText(page.frame(page.locator("iframe")).locator("#out"), "resolved 5")
          assert.strictEqual(frames.length, 1)
          assert.notStrictEqual(frames[0], page.id)
          assert.strictEqual(yield* outcome(page, "add", [1, 1]), "resolved 2")
        }).pipe(Effect.scoped))

      // Firefox also restores the page, but leaves the iframe's requests in `pageshow` unrouted and loses its binding
      // calls. WebKit refuses `page.back()`.
      if (name === "Chromium") {
        it.effect("serves what a restored page's cross-site iframes do as they show", () =>
          Effect.gen(function*() {
            const { crossSite, origin } = yield* site
            const page = yield* newPage
            yield* page.exposeBinding("add", numbers, ([a, b]) => Effect.succeed(a + b))
            yield* page.route(
              "**/routed",
              (route) => Route.fulfill(HttpServerResponse.text(`fulfilled ${route.request.headers["x-probe"]}`))
            )
            yield* page.emulate({ extraHTTPHeaders: { "x-probe": "header" } })
            const shows = (frame: string) => `<script>
                const tell = (text) => top.postMessage("${frame} " + text, "*")
                addEventListener("pageshow", (event) => {
                  if (!event.persisted) return
                  add(2, 3).then((sum) => tell("add " + sum))
                  fetch("/routed").then(async (response) => tell(await response.text()))
                })</script>`
            // The inner iframe is cross-site to the outer one, which holds it
            const inner = fixtureUrl(origin, shows("inner"))
            const outer = fixtureUrl(crossSite, `${shows("outer")}<iframe src="${inner}"></iframe>`)
            yield* page.goto(
              fixtureUrl(
                origin,
                `<script>onmessage = (e) => document.body.append(Object.assign(document.createElement("li"), { textContent: e.data }))</script><iframe src="${outer}"></iframe>`
              ),
              { waitUntil: "load" }
            )
            const body = page.locator("body")
            const round = ["inner add 5", "inner fulfilled header", "outer add 5", "outer fulfilled header"]
            for (const times of [1, 2]) {
              yield* page.goto(fixtureUrl(origin, "other"), { waitUntil: "load" })
              assert.strictEqual(Option.getOrThrow(yield* page.back())._tag, "Restored")
              yield* Expect.toSatisfy(
                body,
                (body, count: number) => body.querySelectorAll("li").length >= count,
                round.length * times
              )
              assert.deepStrictEqual(
                yield* page.evaluate(() => Array.from(document.querySelectorAll("li"), (li) => li.textContent).sort()),
                round.flatMap((each) => Array.from({ length: times }, () => each))
              )
            }
            // A restored iframe that moves to the page's own site is routed from its first request on
            const moved = fixtureUrl(
              origin,
              `<script>
                const ask = async (n) => top.postMessage(n + " " + await (await fetch("/routed")).text(), "*")
                ask("first")
                setTimeout(() => ask("later"), 500)</script>`
            )
            yield* page.evaluate((url) => {
              document.querySelector("iframe")!.src = url
            }, moved)
            yield* Expect.toSatisfy(
              body,
              (body, count: number) => body.querySelectorAll("li").length >= count,
              round.length * 2 + 2
            )
            assert.deepStrictEqual(
              yield* page.evaluate(() =>
                Array.from(document.querySelectorAll("li"), (li) => li.textContent).slice(8).sort()
              ),
              ["first fulfilled header", "later fulfilled header"]
            )
          }).pipe(Effect.scoped))

        it.effect("routes what a cross-site iframe does once a restore of it was cut short", () =>
          Effect.gen(function*() {
            const { crossSite, origin } = yield* site
            const page = yield* newPage
            const child = fixtureUrl(
              crossSite,
              `<script>
                let shown = 0
                addEventListener("pageshow", (event) => {
                  if (!event.persisted) return
                  const n = ++shown
                  fetch("/routed").then(async (response) => top.postMessage(n + " " + await response.text(), "*"))
                })</script>`
            )
            const left = fixtureUrl(origin, "left")
            yield* page.goto(
              fixtureUrl(
                origin,
                `<script>
                  onmessage = (e) => document.body.append(Object.assign(document.createElement("li"), { textContent: e.data }))
                  let once = true
                  onpageshow = (e) => { if (e.persisted && once) { once = false; location.href = ${
                    JSON.stringify(left)
                  } } }
                </script><iframe src="${child}"></iframe>`
              ),
              { waitUntil: "load" }
            )
            yield* page.goto(fixtureUrl(origin, "other"), { waitUntil: "load" })
            // The restored page leaves again as it shows
            yield* page.evaluateInMainWorld(() => history.back())
            yield* Expect.toHaveURL(page, left)
            yield* page.route("**/routed", () => Route.fulfill(HttpServerResponse.text("fulfilled")))
            assert.strictEqual(Option.getOrThrow(yield* page.back())._tag, "Restored")
            // The first restore's request, unrouted, may have been answered before the page left
            yield* Expect.toHaveText(page.locator("li").filter({ hasText: /^2 / }), "2 fulfilled")
          }).pipe(Effect.scoped))
      }

      it.effect("reaches a document that was already open", () =>
        Effect.gen(function*() {
          const served = yield* site
          const page = yield* newPage
          yield* page.goto(fixtureUrl(served.origin, "<p>ready</p>"))
          yield* page.exposeBinding("add", numbers, ([a, b]) => Effect.succeed(a + b))
          assert.strictEqual(yield* outcome(page, "add", [4, 5]), "resolved 9")
        }).pipe(Effect.scoped))

      if (name !== "WebKit") {
        it.effect("a restored page still hides a WebSocket route's channel", () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* newPage
            const route = yield* page.routeWebSocket("**/ws", () => Effect.never, {
              implementation: "script",
              timing: "bestEffort"
            })
            yield* page.goto(fixtureUrl(origin, "one"), { waitUntil: "load" })
            const channels = page.evaluateInMainWorld(() =>
              Object.getOwnPropertyNames(window).filter((key) => key.startsWith("__strider_ws_")).length
            )
            assert.strictEqual(yield* channels, 0)
            yield* leaveFromPage(page, fixtureUrl(origin, "other"))
            assert.strictEqual(Option.getOrThrow(yield* page.back())._tag, "Restored")
            const restored = yield* channels
            yield* route.remove
            assert.deepStrictEqual([restored, yield* channels], [0, 0])
          }).pipe(Effect.scoped))
      }

      it.effect("closing a binding's scope during installation leaves no function on the page", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          const page = yield* newPage
          yield* page.goto(fixtureUrl(origin, "one"), { waitUntil: "load" })
          const scope = yield* Scope.make()
          const installing = yield* page.exposeBinding("late", numbers, ([a, b]) => Effect.succeed(a + b)).pipe(
            Scope.provide(scope),
            Effect.exit,
            Effect.forkChild({ startImmediately: true })
          )
          yield* Scope.close(scope, Exit.void)
          yield* Fiber.join(installing)
          assert.strictEqual(yield* page.evaluateInMainWorld(() => typeof (window as any).late), "undefined")
          // Nor does a later document get it
          yield* page.goto(fixtureUrl(origin, "two"), { waitUntil: "load" })
          assert.strictEqual(yield* page.evaluateInMainWorld(() => typeof (window as any).late), "undefined")
        }).pipe(Effect.scoped))

      it.effect("an iframe opened while a binding's scope closes loses the binding", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          const page = yield* newPage
          yield* page.goto(fixtureUrl(origin, "one"), { waitUntil: "load" })
          const scope = yield* Scope.make()
          const started = yield* Deferred.make<void>()
          yield* page.exposeBinding(
            "late",
            numbers,
            () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never))
          ).pipe(Scope.provide(scope))
          yield* page.evaluateInMainWorld(() => {
            // Removal rejects the waiting call, so its catch opens the frame during cleanup.
            ;(window as any).late(1, 2).catch(() => {
              document.body.appendChild(document.createElement("iframe"))
            })
          })
          yield* Deferred.await(started)
          yield* Scope.close(scope, Exit.void)
          assert.strictEqual(
            yield* page.evaluateInMainWorld(() => typeof (window.frames[0] as any).late),
            "undefined"
          )
        }).pipe(Effect.scoped))

      // WebKit refuses `page.back()`.
      if (name !== "WebKit") {
        it.effect("a restored page that replaced Symbol gets a kept answer, and a running call its own, once", () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* newPage
            const started = yield* Deferred.make<void>()
            const go = yield* Deferred.make<void>()
            const answered = yield* Deferred.make<void>()
            const late = yield* Deferred.make<void>()
            let calls = 0
            // The first call is answered while the page is cached, the second still runs through both restores
            yield* page.exposeBinding(
              "slow",
              numbers,
              ([a, b]) =>
                Effect.suspend(() => ++calls === 2 ? Deferred.succeed(started, undefined) : Effect.void).pipe(
                  Effect.andThen(Deferred.await(a === 2 ? go : late)),
                  Effect.andThen(a === 2 ? Deferred.succeed(answered, undefined) : Effect.void),
                  Effect.as(a + b)
                )
            )
            yield* page.goto(fixtureUrl(origin, "<p>one</p>"), { waitUntil: "load" })
            yield* page.evaluateInMainWorld(() => {
              const original = Symbol
              ;(window as any).waiting = (window as any).slow(2, 3).then(String, String)
              ;(window as any).running = (window as any).slow(4, 5).then(String, String)
              addEventListener("pageshow", () => {
                ;(window as any).Symbol = class {
                  own = true
                }
              }, { once: true })
              ;(window as any).reset = () => {
                window.Symbol = original
              }
            })
            yield* Deferred.await(started)
            yield* leaveFromPage(page, fixtureUrl(origin, "other"))
            yield* Deferred.succeed(go, undefined)
            yield* Deferred.await(answered)
            assert.strictEqual(Option.getOrThrow(yield* page.back())._tag, "Restored")
            yield* page.evaluateInMainWorld(() => (window as any).reset())
            yield* leaveFromPage(page, fixtureUrl(origin, "other"))
            assert.strictEqual(Option.getOrThrow(yield* page.back())._tag, "Restored")
            yield* Deferred.succeed(late, undefined)
            const got = yield* page.evaluateInMainWorld(() =>
              Promise.all(
                [(window as any).waiting, (window as any).running].map((result: Promise<string>) =>
                  Promise.race([
                    result,
                    new Promise<string>((resolve) => setTimeout(resolve, 2000, "still waiting"))
                  ])
                )
              )
            )
            assert.deepStrictEqual([got, calls], [["5", "9"], 2])
          }).pipe(Effect.scoped))

        it.effect("delivers a restored page's pageshow call after setContent", () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* newPage
            yield* page.goto(fixtureUrl(origin, "one"), { waitUntil: "load" })
            const heard = yield* listening(page)
            yield* page.setContent(`<script>addEventListener("pageshow", event => {
              if (event.persisted) window.told("shown")
            })</script>`)
            yield* leaveFromPage(page, fixtureUrl(origin, "other"))
            assert.strictEqual(Option.getOrThrow(yield* page.back())._tag, "Restored")
            assert.deepStrictEqual(yield* heard(1), ["shown"])
          }).pipe(Effect.scoped))

        it.effect("runs the handler once for each call around a restore", () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* newPage
            const told: Array<string> = []
            // A capturing listener of the page's own, there before the binding is
            const script = `<script>addEventListener("pageshow", event => {
              if (event.persisted) window.told("captured")
            }, true)</script>`
            yield* page.goto(fixtureUrl(origin, script), { waitUntil: "load" })
            // Added before the binding, so ahead of anything the binding adds to this open document
            yield* page.evaluateInMainWorld(() => {
              const global = window as any
              addEventListener("pageshow", () => {
                global.shown = global.told("shown").then(() => "answered")
              })
            })
            yield* page.exposeBinding(
              "told",
              { arguments: Schema.Tuple([Schema.String]), result: Schema.Undefined },
              ([text]) =>
                Effect.suspend(() => {
                  told.push(text)
                  // Still unanswered when the page leaves, and when it comes back
                  return text === "waiting" ? Effect.never : Effect.succeed(undefined)
                })
            )
            yield* page.evaluateInMainWorld(() => {
              ;(window as any).told("waiting")
            })
            yield* leaveFromPage(page, fixtureUrl(origin, "other"))
            assert.strictEqual(Option.getOrThrow(yield* page.back())._tag, "Restored")
            assert.strictEqual(
              yield* page.evaluateInMainWorld(() => (window as any).shown as Promise<string>),
              "answered"
            )
            yield* page.evaluateInMainWorld(() => (window as any).told("after") as Promise<void>)
            assert.deepStrictEqual(told, ["waiting", "captured", "shown", "after"])
          }).pipe(Effect.scoped))

        it.effect("a restored page and its iframes get the answers given while cached and after the restore", () =>
          Effect.gen(function*() {
            const { crossSite, origin } = yield* site
            const page = yield* newPage
            const keys = ["ok-cached", "no-cached", "ok-after", "no-after"]
            // The page, its same-site iframe and its cross-site iframe
            const documents = 3
            const cached = yield* Deferred.make<void>()
            const after = yield* Deferred.make<void>()
            const started = yield* Deferred.make<void>()
            const answered = yield* Deferred.make<void>()
            const reported = yield* Deferred.make<void>()
            const ran: Array<string> = []
            let done = 0
            const logged: Array<string> = []
            const loggers = new Set(yield* Logger.CurrentLoggers)
            loggers.add(Logger.make((entry) => {
              if (!String(entry.message).includes(`Binding "answer"`)) return
              logged.push(String(entry.cause))
              if (logged.length === documents) Deferred.doneUnsafe(reported, Effect.void)
            }))
            yield* page.exposeBinding(
              "answer",
              { arguments: Schema.Tuple([Schema.String]), result: Schema.String },
              ([key]) =>
                Effect.suspend(() => {
                  ran.push(key)
                  return ran.length === keys.length * documents
                    ? Deferred.succeed(started, undefined)
                    : Effect.void
                }).pipe(
                  Effect.andThen(Deferred.await(key.endsWith("cached") ? cached : after)),
                  Effect.andThen(Effect.suspend(() =>
                    // The two given while cached, in each document
                    key.endsWith("cached") && ++done === 2 * documents
                      ? Deferred.succeed(answered, undefined)
                      : Effect.void
                  )),
                  Effect.andThen(
                    Effect.suspend(() =>
                      key.startsWith("no") ? Effect.fail(`refused ${key}`) : Effect.succeed(`did ${key}`)
                    )
                  )
                )
            ).pipe(Effect.provideService(Logger.CurrentLoggers, loggers))
            const inEach = yield* framed(page, origin, crossSite)
            yield* inEach(() => {
              ;(window as any).results = ["ok-cached", "no-cached", "ok-after", "no-after"].map((key) =>
                (window as any).answer(key).then(
                  (value: string) => `resolved ${value}`,
                  (error: Error) => `rejected ${error.message}`
                )
              )
              return "called"
            })
            yield* Deferred.await(started)
            yield* leaveFromPage(page, fixtureUrl(origin, "other"))
            yield* Deferred.succeed(cached, undefined)
            yield* Deferred.await(answered)
            // Each failure has found no document to reject
            yield* Deferred.await(reported).pipe(Effect.timeout("5 seconds"))
            assert.strictEqual(Option.getOrThrow(yield* page.back())._tag, "Restored")
            yield* Deferred.succeed(after, undefined)
            const got = yield* inEach(() =>
              Promise.all(
                ((window as any).results as Array<Promise<string>>).map((result) =>
                  Promise.race([
                    result,
                    new Promise<string>((resolve) => setTimeout(resolve, 5000, "still waiting"))
                  ])
                )
              ).then((results) => results.join(", "))
            )
            const each = "resolved did ok-cached, rejected refused no-cached, " +
              "resolved did ok-after, rejected refused no-after"
            assert.deepStrictEqual(got, [each, each, each])
            assert.deepStrictEqual([...ran].sort(), keys.flatMap((key) => [key, key, key]).sort())
            // Only the failures no document could be told of when they happened
            assert.deepStrictEqual(logged.filter((cause) => !cause.includes("refused no-cached")), [])
          }).pipe(Effect.scoped))

        it.effect("a restored page and its iframes get a binding added while the page was cached", () =>
          Effect.gen(function*() {
            const { crossSite, origin } = yield* site
            const page = yield* newPage
            yield* page.exposeBinding("kept", numbers, ([a, b]) => Effect.succeed(a * b))
            const inEach = yield* framed(page, origin, crossSite)
            yield* page.evaluateInMainWorld(() => {
              addEventListener("pageshow", () => {
                const global = window as any
                global.seen = typeof global.add
                global.early = global.kept(3, 4)
              })
            })
            yield* leaveFromPage(page, fixtureUrl(origin, "other"))
            yield* page.exposeBinding("add", numbers, ([a, b]) => Effect.succeed(a + b))
            assert.strictEqual(Option.getOrThrow(yield* page.back())._tag, "Restored")
            // The page's own `pageshow` runs before the added binding arrives, and its call of the kept one is answered
            assert.deepStrictEqual(
              yield* page.evaluateInMainWorld(async () => [(window as any).seen, await (window as any).early]),
              ["undefined", 12]
            )
            assert.deepStrictEqual(
              yield* inEach(() => (window as any).kept(2, 3).then(String) as Promise<string>),
              ["6", "6", "6"]
            )
            const got = yield* inEach(() => {
              const add = (window as any).add
              return add === undefined ? "undefined" : add(2, 3).then((sum: number) => `resolved ${sum}`) as string
            })
            // The page, its same-site iframe and its cross-site iframe
            assert.deepStrictEqual(got, ["resolved 5", "resolved 5", "resolved 5"])
          }).pipe(Effect.scoped))

        it.effect("a restored page and its iframes lose a binding removed while the page was cached", () =>
          Effect.gen(function*() {
            const { crossSite, origin } = yield* site
            const page = yield* newPage
            const started = yield* Deferred.make<void>()
            let calls = 0
            const registration = yield* page.exposeBinding(
              "wait",
              numbers,
              () =>
                Effect.suspend(() => ++calls === 3 ? Deferred.succeed(started, undefined) : Effect.void).pipe(
                  Effect.andThen(Effect.never)
                )
            )
            const inEach = yield* framed(page, origin, crossSite)
            yield* inEach(() => {
              ;(window as any).waiting = (window as any).wait(1, 2).then(
                () => "resolved",
                (error: Error) => `rejected ${error.message}`
              )
              return "called"
            })
            yield* Deferred.await(started)
            // The page's Number is itself a binding when the restored document drops its old bindings.
            const number = yield* page.exposeBinding("Number", numbers, ([a]) => Effect.succeed(a))
            yield* leaveFromPage(page, fixtureUrl(origin, "other"))
            yield* registration.remove
            yield* number.remove
            // One that came and went while the page was cached leaves nothing in it
            const passing = yield* page.exposeBinding("passing", numbers, ([a]) => Effect.succeed(a))
            yield* passing.remove
            assert.strictEqual(Option.getOrThrow(yield* page.back())._tag, "Restored")
            const got = yield* inEach(() =>
              Promise.race([
                (window as any).waiting as Promise<string>,
                new Promise<string>((resolve) => setTimeout(resolve, 1000, "still waiting"))
              ]).then((call) => {
                const held = Object.getOwnPropertySymbols(window).filter((key) =>
                  Symbol.keyFor(key)?.startsWith("strider.binding.")
                )
                return `${typeof (window as any).wait}, call ${call}, ${held.length} held`
              })
            )
            // No document holds anything of a binding removed
            const removed = `undefined, call rejected Binding "wait" was removed, 0 held`
            // The page, its same-site iframe and its cross-site iframe
            assert.deepStrictEqual(got, [removed, removed, removed])
          }).pipe(Effect.scoped))

        it.effect("a page global that cannot be replaced leaves other bindings available on restore", () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* newPage
            const html = "<script>Object.defineProperty(window, \"existing\", { value: 42 })</script>"
            yield* page.goto(fixtureUrl(origin, html), { waitUntil: "load" })
            yield* leaveFromPage(page, fixtureUrl(origin, "other"))
            yield* page.exposeBinding("existing", numbers, ([a]) => Effect.succeed(a))
            yield* page.exposeBinding("add", numbers, ([a, b]) => Effect.succeed(a + b))
            assert.strictEqual(Option.getOrThrow(yield* page.back())._tag, "Restored")
            assert.strictEqual(yield* page.evaluateInMainWorld(() => typeof (window as any).add), "function")
            assert.strictEqual(yield* outcome(page, "add", [2, 3]), "resolved 5")
          }).pipe(Effect.scoped))

        it.effect("a restored page gets a context's binding exposed again under its name while cached", () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const context = yield* Browser.newContext()
            const page = yield* context.newPage
            const first = yield* context.exposeBinding("combine", numbers, ([a, b]) => Effect.succeed(a + b))
            yield* page.goto(fixtureUrl(origin, "<p>one</p>"), { waitUntil: "load" })
            yield* page.evaluateInMainWorld(() => {
              ;(window as any).before = (window as any).combine
            })
            yield* leaveFromPage(page, fixtureUrl(origin, "other"))
            yield* first.remove
            yield* context.exposeBinding("combine", numbers, ([a, b]) => Effect.succeed(a * b))
            // A restore the page starts itself. Firefox 158 reports none that Strider can follow.
            if (name === "Chromium") {
              const restored = yield* PageNavigation.next(page, { url: "**" })
              yield* page.evaluateInMainWorld(() => history.back())
              assert.strictEqual((yield* restored)._tag, "Restored")
            } else {
              assert.strictEqual(Option.getOrThrow(yield* page.back())._tag, "Restored")
            }
            // Nothing waits for a restore the page started, so the page waits for its new function
            const got = yield* page.evaluateInMainWorld(async () => {
              const global = window as any
              while (global.combine === global.before) await new Promise((resolve) => setTimeout(resolve, 10))
              return await global.combine(2, 3)
            })
            assert.strictEqual(got, 6)
          }).pipe(Effect.scoped))
      }

      const telling = (text: string) =>
        `<script>addEventListener("pagehide", () => { window.told("${text}") })</script>`

      it.effect("delivers a pagehide call when a rewritten iframe is removed", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          const page = yield* newPage
          const heard = yield* listening(page)
          const frame = fixtureUrl(origin, "frame")
          yield* page.goto(fixtureUrl(origin, `<iframe src="${frame}"></iframe>`), { waitUntil: "load" })
          const called = yield* page.evaluateInMainWorld(() => {
            const frame = document.querySelector("iframe")!
            const doc = frame.contentDocument!
            doc.open()
            doc.write(`<script>addEventListener("pagehide", () => {
              window.told("frame")
              window.told("second")
              parent.called = true
            })</script>`)
            doc.close()
            frame.remove()
            return (window as any).called === true
          })
          assert.isTrue(called)
          assert.deepStrictEqual(yield* heard(2), ["frame", "second"])
        }).pipe(Effect.scoped))

      it.effect("runs the handler for a call made as its iframe is removed", () =>
        Effect.gen(function*() {
          const { crossSite, origin } = yield* site
          const page = yield* newPage
          const heard = yield* listening(page)
          const same = fixtureUrl(origin, telling("same"))
          const cross = fixtureUrl(crossSite, telling("cross"))
          yield* page.goto(fixtureUrl(origin, `<iframe src="${same}"></iframe><iframe src="${cross}"></iframe>`), {
            waitUntil: "load"
          })
          yield* page.evaluateInMainWorld(() => {
            for (const frame of document.querySelectorAll("iframe")) frame.remove()
          })
          // Firefox delivers nothing a cross-site iframe sends from the `pagehide` of its removal
          const expected = name === "Firefox" ? ["same"] : ["cross", "same"]
          assert.deepStrictEqual(yield* heard(expected.length), expected)
        }).pipe(Effect.scoped))

      it.effect("runs the handler for a call made just before the page navigates", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          const page = yield* newPage
          const heard = yield* listening(page)
          yield* page.goto(fixtureUrl(origin, "<p>one</p>"), { waitUntil: "load" })
          // Several leaves, as the call could win a race with a navigation
          for (let i = 0; i < 5; i++) {
            const loaded = yield* PageNavigation.next(page, { url: "**", waitUntil: "load" })
            yield* page.evaluateInMainWorld(([text, url]) => {
              ;(window as any).told(text)
              location.href = url
            }, [`call ${i}`, fixtureUrl(origin, `<p>${i}</p>`)] as const)
            yield* loaded
          }
          assert.deepStrictEqual(yield* heard(5), ["call 0", "call 1", "call 2", "call 3", "call 4"])
        }).pipe(Effect.scoped))

      if (name !== "Chromium") {
        // Chromium sends nothing a page's own `pagehide` sends as it navigates
        it.effect("runs the handler for a call made from `pagehide` as the page navigates", () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* newPage
            const heard = yield* listening(page)
            yield* page.goto(fixtureUrl(origin, telling("left")), { waitUntil: "load" })
            yield* page.goto(fixtureUrl(origin, "<p>other</p>"), { waitUntil: "load" })
            assert.deepStrictEqual(yield* heard(1), ["left"])
          }).pipe(Effect.scoped))
      }

      it.effect("lives in the main world only, not in workers", () =>
        Effect.gen(function*() {
          const served = yield* site
          const page = yield* newPage
          yield* page.exposeBinding("add", numbers, ([a, b]) => Effect.succeed(a + b))
          yield* page.goto(fixtureUrl(served.origin, "<p>ready</p>"), { waitUntil: "load" })
          const inWorker = yield* page.evaluateInMainWorld(() =>
            new Promise<string>((resolve) => {
              const worker = new Worker(
                URL.createObjectURL(new Blob(["postMessage(typeof self.add)"], { type: "text/javascript" }))
              )
              worker.onmessage = (event) => {
                worker.terminate()
                resolve(String(event.data))
              }
            })
          )
          assert.strictEqual(inWorker, "undefined")
        }).pipe(Effect.scoped))

      it.effect("remove deletes it from open documents and rejects the calls still waiting", () =>
        Effect.gen(function*() {
          const served = yield* site
          const page = yield* newPage
          const started = yield* Deferred.make<void>()
          const registration = yield* page.exposeBinding(
            "wait",
            numbers,
            () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never))
          )
          yield* page.goto(fixtureUrl(served.origin, "<p>ready</p>"))
          const waiting = yield* outcome(page, "wait", [1, 2]).pipe(Effect.forkScoped)
          yield* Deferred.await(started)
          yield* registration.remove
          assert.strictEqual(yield* Fiber.join(waiting), "rejected Binding \"wait\" was removed")
          assert.strictEqual(yield* page.evaluateInMainWorld(() => typeof (window as any).wait), "undefined")
          yield* registration.remove
        }).pipe(Effect.scoped))

      it.effect(
        "carries a header change to the redirect of a keepalive fetch whose document is replaced",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { hold, origin, requested, served } = yield* site
            const page = yield* (yield* Browser.newContext()).newPage
            yield* page.route(
              "**/redirect?kept",
              () => Route.continueWith(HttpClientRequest.setHeader("x-changed", "yes"))
            )
            const release = yield* hold("/redirect?kept")
            const first = `<script>fetch("/redirect?kept", { keepalive: true })</script>`
            yield* page.goto(
              fixtureUrl(
                origin,
                `<iframe src="${fixtureUrl(origin, first).replaceAll("&", "&amp;")}"></iframe>`
              ),
              { waitUntil: "load" }
            )
            yield* requested("/redirect?kept")
            const failed = yield* NetworkRequestEnd.next(page, { url: `${origin}/redirect?kept`, end: "failed" })
            yield* page.evaluateInMainWorld((url) =>
              new Promise<void>((resolve) => {
                const frame = (window as any).document.querySelector("iframe")
                frame.onload = () => resolve()
                frame.src = url
              }), fixtureUrl(origin, "<p>second</p>"))
            // Chromium reports the fetch failed as its document goes, and goes on with it
            if (name === "Chromium") yield* failed
            yield* release
            yield* requested("/landed")
            const seen = served.filter((r) => r.path === "/redirect?kept" || r.path === "/landed")
              .map((r) => [r.path, r.headers["x-changed"] ?? null])
            // A backend that pauses only a redirect's first hop is held to that one
            if (yield* fullySupports("interception.redirects")) {
              assert.deepStrictEqual(seen, [["/redirect?kept", "yes"], ["/landed", "yes"]])
            } else {
              assert.deepStrictEqual(seen[0], ["/redirect?kept", "yes"])
            }
          })),
        timeout
      )

      it.effect("routes a cross-site iframe's requests from the first once it moves to the page's own site", () =>
        Effect.scoped(Effect.gen(function*() {
          const { crossSite, origin, served } = yield* site
          const page = yield* newPage
          if (yield* supports("emulation.extraHTTPHeaders")) {
            yield* page.emulate({ extraHTTPHeaders: { "x-moved": "page" } })
          }
          if (yield* supports("emulation.userAgent")) yield* page.emulate({ userAgent: "moved-ua" })
          yield* page.exposeBinding("add", numbers, ([a, b]) => Effect.succeed(a + b))
          yield* page.route("**/moved-routed*", () =>
            Route.fulfill(HttpServerResponse.text(
              `<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>`,
              { contentType: "image/svg+xml" }
            )))
          // Redirected to a URL no route matches, where the header is carried all the same
          yield* page.route(
            "**/redirect?carried",
            () => Route.continueWith(HttpClientRequest.setHeader("x-carried", "moved"))
          )
          const document = `<script>
            const say = (kind, value) => top.postMessage({ host: location.hostname, kind, value }, "*")
            const routed = (kind) => fetch("/moved-routed?" + kind).then((r) => r.text())
              .then((t) => say(kind, t.startsWith("<svg")))
            routed("first")
            setTimeout(() => routed("later"), 500)
            fetch("/redirect?carried").then(() => say("redirected", true))
            fetch("/headers").then((r) => r.json())
              .then((h) => say("headers", [h["x-moved"] ?? null, h["user-agent"] === "moved-ua"]))
            window.add?.(2, 3).then((v) => say("binding", v))
          </script><img src="/moved-routed?img" onload="say('img', true)" onerror="say('img', false)">`
          /** What the iframe's document on `host` said, once it has said all six things. */
          const said = (host: string) =>
            page.evaluateInMainWorld(
              (host) =>
                new Promise<Record<string, unknown>>((resolve) => {
                  const check = () => {
                    const got = (window as any).got.filter((message: any) => message.host === host)
                    if (got.length < 6) return void setTimeout(check, 20)
                    resolve(Object.fromEntries(got.map((message: any) => [message.kind, message.value])))
                  }
                  check()
                }),
              host
            )
          const expected = {
            first: true,
            later: true,
            img: true,
            binding: 5,
            redirected: true,
            headers: [
              (yield* supports("emulation.extraHTTPHeaders")) ? "page" : null,
              yield* supports("emulation.userAgent")
            ]
          }
          yield* page.goto(
            fixtureUrl(
              origin,
              `<script>window.got = []; onmessage = (e) => got.push(e.data)</script>` +
                `<iframe src="${fixtureUrl(crossSite, document)}"></iframe>`
            ),
            { waitUntil: "load" }
          )
          assert.deepStrictEqual(yield* said(new URL(crossSite).hostname), expected)
          yield* page.evaluateInMainWorld((url) => {
            ;(window as any).document.querySelector("iframe").src = url
          }, fixtureUrl(origin, document))
          assert.deepStrictEqual(yield* said(new URL(origin).hostname), expected)
          // Both documents' redirects reached the server with the route's header
          assert.strictEqual(
            served.filter((request) => request.path === "/landed" && request.headers["x-carried"] === "moved").length,
            2
          )
        })))

      it.effect("runs a continuing route once per request while an iframe moves to the page's own site", () =>
        Effect.scoped(Effect.gen(function*() {
          const { crossSite, hold, origin, served } = yield* site
          const handled: Array<string> = []
          const count = (intercepted: Route.Intercepted<"request">) => {
            const url = new URL(intercepted.request.url)
            handled.push(url.pathname + url.search)
            return Route.continue
          }
          const page = yield* newPage
          yield* page.route("**/moved-continued*", count)
          yield* page.route("**/landed", count)
          const other = yield* (yield* Browser.newContext()).newPage
          yield* other.route("**/moved-continued*", count)
          yield* other.goto(fixtureUrl(origin, "<p>other</p>"), { waitUntil: "load" })
          const fetching = (tag: string) => `fetch("/moved-continued?${tag}").then((r) => r.text())`
          // The moved document also asks for a URL no route matches, which redirects to one a route does
          const redirected = `fetch("/redirect?moved").then(() => top.postMessage("landed", "*"))`
          const document = (tag: string) =>
            `<script>${fetching(tag)}.then(() => top.postMessage("${tag}", "*"));` +
            `${tag === "home" ? redirected : ""}</script>` +
            `<img src="/moved-continued?${tag}-img">`
          yield* page.goto(
            fixtureUrl(
              origin,
              `<script>window.got = []; onmessage = (e) => got.push(e.data)</script>` +
                `<iframe src="${fixtureUrl(crossSite, document("away"))}"></iframe>`
            ),
            { waitUntil: "load" }
          )
          const redirect = yield* hold("/redirect?moved")
          yield* page.evaluateInMainWorld((url) => {
            ;(window as any).document.querySelector("iframe").src = url
          }, fixtureUrl(origin, document("home")))
          yield* other.evaluateInMainWorld(() => fetch("/moved-continued?during").then((r) => r.text()))
          const heard = (message: string) =>
            page.evaluateInMainWorld(
              (message) =>
                new Promise<void>((resolve) => {
                  const check = () => (window as any).got.includes(message) ? resolve() : void setTimeout(check, 20)
                  check()
                }),
              message
            )
          yield* heard("home")
          // Redirected only once the iframe's document has loaded under the page's own interception
          yield* page.evaluateInMainWorld(() => new Promise<void>((resolve) => setTimeout(resolve, 500)))
          yield* redirect
          yield* heard("landed")
          // Well after the move, when only the page's own session intercepts, the iframe's requests are routed still
          yield* page.evaluateInMainWorld(() =>
            new Promise<void>((resolve) =>
              setTimeout(() => {
                const frame = (window as any).document.querySelector("iframe").contentWindow as Window
                resolve(frame.fetch("/moved-continued?after").then(() => {}))
              }, 500)
            )
          )
          yield* other.evaluateInMainWorld(() => fetch("/moved-continued?other-after").then((r) => r.text()))
          const paths = ["away", "away-img", "home", "home-img", "during", "after", "other-after"]
            .map((tag) => `/moved-continued?${tag}`).sort()
          // Where only a redirect's first hop pauses, no route sees the one the moved document is redirected to
          const landed = (yield* fullySupports("interception.redirects")) ? ["/landed"] : []
          assert.deepStrictEqual(handled.slice().sort(), [...landed, ...paths])
          assert.deepStrictEqual(
            served.map((request) => request.path).filter((path) => path.startsWith("/moved-continued")).sort(),
            paths
          )
        })))
    })

    layer(backend, { excludeTestServices: true, timeout })((it) => {
      it.effect("removes page and context bindings when their control grant ends", () =>
        Effect.scoped(Effect.gen(function*() {
          const browser = yield* Browser.Browser
          const first = (yield* browser.defaultContext.pages)[0]!
          const grantScope = yield* Scope.fork(yield* Effect.scope)
          const page = yield* first.control.pipe(Scope.provide(grantScope))
          const context = yield* browser.defaultContext.control.pipe(Scope.provide(grantScope))
          // The registration scope deliberately outlives the access grant.
          yield* page.exposeBinding("pageOwned", numbers, ([a, b]) => Effect.succeed(a + b))
          yield* context.exposeBinding("contextOwned", numbers, ([a, b]) => Effect.succeed(a + b))
          assert.strictEqual(yield* outcome(page, "pageOwned", [1, 2]), "resolved 3")
          assert.strictEqual(yield* outcome(page, "contextOwned", [1, 2]), "resolved 3")
          yield* Scope.close(grantScope, Exit.void)
          const again = yield* first.control
          assert.deepStrictEqual(
            yield* again.evaluateInMainWorld(
              () => [typeof (window as any).pageOwned, typeof (window as any).contextOwned]
            ),
            ["undefined", "undefined"]
          )
        })))

      it.effect("a cross-site iframe navigating as a binding is removed loses the binding", () =>
        Effect.gen(function*() {
          const { crossSite, origin } = yield* site
          const context = yield* Browser.newContext()
          const page = yield* context.newPage
          yield* page.goto(fixtureUrl(origin, "one"), { waitUntil: "load" })
          const registration = yield* context.exposeBinding("late", numbers, ([a, b]) => Effect.succeed(a + b))
          const opening = yield* context.newPage.pipe(Effect.forkScoped)
          yield* page.evaluateInMainWorld((url) => {
            const frame = document.createElement("iframe")
            frame.src = url
            document.body.append(frame)
          }, fixtureUrl(crossSite, "<p>loaded</p>"))
          yield* registration.remove
          const other = yield* Fiber.join(opening)
          assert.strictEqual(yield* other.evaluateInMainWorld(() => typeof (window as any).late), "undefined")
          const frame = page.frame(page.locator("iframe"))
          yield* Expect.toHaveText(frame.locator("p"), "loaded")
          assert.strictEqual(
            yield* (yield* frame.resolve).evaluateInMainWorld(() => typeof (window as any).late),
            "undefined"
          )
        }).pipe(Effect.scoped))

      it.effect("removing a context binding waits once for a page with a dialog and takes it from the other pages", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          const context = yield* Browser.newContext()
          const page = yield* context.newPage
          const other = yield* context.newPage
          yield* page.goto(`${origin}/fixture`, { waitUntil: "load" })
          yield* page.evaluateInMainWorld(() =>
            new Promise<void>((resolve) => {
              const frame = document.createElement("iframe")
              frame.onload = () => resolve()
              frame.src = "/fixture"
              document.body.append(frame)
            })
          )
          const binding = yield* context.exposeBinding("sum", numbers, ([a, b]) => Effect.succeed(a + b))
          yield* context.exposeBinding("kept", numbers, ([a, b]) => Effect.succeed(a + b))
          const shown = yield* Deferred.make<void>()
          const decide = yield* Deferred.make<void>()
          yield* Dialog.handle(page, (dialog) =>
            Deferred.succeed(shown, undefined).pipe(
              Effect.andThen(Deferred.await(decide)),
              Effect.andThen(Dialog.dismissAll(dialog))
            ))
          const alerting = yield* page.evaluateInMainWorld(() => alert("Wait")).pipe(Effect.forkScoped)
          yield* Deferred.await(shown)
          const start = performance.now()
          yield* binding.remove
          const elapsed = performance.now() - start
          yield* Deferred.succeed(decide, undefined)
          yield* Fiber.join(alerting)
          const remaining = yield* other.evaluateInMainWorld(() => typeof (window as any).sum)
          // The page with the dialog and its iframe take what was sent them once it has closed
          const blocked = yield* page.evaluateInMainWorld(() =>
            new Promise<Array<string>>((resolve) => {
              const frame = document.querySelector("iframe")!.contentWindow as any
              const end = Date.now() + 3000
              const check = () => {
                const found = [typeof (window as any).sum, typeof frame.sum]
                if (found.every((each) => each === "undefined") || Date.now() > end) resolve(found)
                else setTimeout(check, 5)
              }
              check()
            })
          )
          // One command timeout in all, whatever the number of commands the page holds
          assert.isBelow(elapsed, 2000, `other page still has ${remaining}`)
          assert.strictEqual(remaining, "undefined")
          assert.deepStrictEqual(blocked, ["undefined", "undefined"])
          yield* page.reload({ waitUntil: "load" })
          assert.strictEqual(yield* page.evaluateInMainWorld(() => typeof (window as any).sum), "undefined")
          assert.strictEqual(yield* outcome(page, "kept", [2, 3]), "resolved 5")
        }).pipe(Effect.scoped, Protocol.withCommandTimeout("1 second")))

      it.effect("a context binding is there before the page's scripts, in popups and in cross-site frames", () =>
        Effect.scoped(Effect.gen(function*() {
          const { crossSite, origin } = yield* site
          const context = yield* Browser.newContext()
          yield* context.exposeBinding("add", numbers, ([a, b]) => Effect.succeed(a + b))
          const page = yield* context.newPage
          yield* page.goto(fixtureUrl(
            origin,
            `${calling("add")}<a target="_blank" href="${fixtureUrl(origin, calling("add"))}">Open popup</a>` +
              `<iframe src="${fixtureUrl(crossSite, calling("add"))}"></iframe>`
          ))
          yield* Expect.toHaveText(page.locator("#out"), "resolved 5")
          yield* Expect.toHaveText(page.frame(page.locator("iframe")).locator("#out"), "resolved 5")
          // Stock WebKit reports a popup as the browser's page, not its opener's, so there is no popup to read.
          if (!(yield* supports("popups.opener"))) return
          const opened = yield* Popup.next(page)
          yield* page.getByRole("link", { name: "Open popup" }).click()
          const popup = yield* opened
          yield* Expect.toHaveText(popup.locator("#out"), "resolved 5")
        })))

      it.effect("a context binding answers in a window.open() popup, its opener and a later page", () =>
        Effect.scoped(Effect.gen(function*() {
          // Stock WebKit blocks the popup.
          if (!(yield* supports("popups.opener"))) return
          const { origin } = yield* site
          const context = yield* Browser.newContext()
          yield* context.exposeBinding("add", numbers, ([a, b]) => Effect.succeed(a + b))
          // A route's channel speaks as each document starts, a popup's before Firefox has announced the popup
          yield* context.routeWebSocket("**/socket", (connection) => connection.open({}), { implementation: "script" })
          const page = yield* context.newPage
          yield* page.goto(fixtureUrl(origin, "<p>ready</p>"), { waitUntil: "load" })
          // A key press, so that the popup isn't blocked
          yield* page.keyboard.press("a")
          // The popup calls in the task that opens it
          assert.strictEqual(
            yield* page.evaluateInMainWorld(() => (window.open() as any).add(2, 3) as Promise<number>),
            5
          )
          assert.strictEqual(yield* outcome(page, "add", [2, 3]), "resolved 5")
          const later = yield* context.newPage
          yield* later.goto(fixtureUrl(origin, "<p>later</p>"), { waitUntil: "load" })
          assert.strictEqual(yield* outcome(later, "add", [2, 3]), "resolved 5")
        })))

      it.effect("a new page's first document has what its context added by script, and its emulation", () =>
        Effect.scoped(Effect.gen(function*() {
          const { origin } = yield* site
          const userAgent = yield* supports("emulation.userAgent")
          const locale = yield* supports("emulation.locale")
          const timezone = yield* supports("emulation.timezone")
          const context = yield* Browser.newContext({
            emulation: {
              viewport: { width: 641, height: 479 },
              ...(userAgent ? { userAgent: "strider-first-document" } : {}),
              ...(locale ? { locale: "fr-FR" } : {}),
              ...(timezone ? { timezone: "Asia/Tokyo" } : {})
            }
          })
          yield* context.exposeBinding("add", numbers, ([a, b]) => Effect.succeed(a + b))
          yield* context.clock.install({ mode: "fixed", at: "2027-01-01T08:00:00Z" })
          // Stock WebKit arms a script route before a page's first script only with `bestEffort`
          yield* context.routeWebSocket("**/socket", (connection) => connection.open({}), {
            implementation: "script",
            ...(name === "WebKit" ? { timing: "bestEffort" } : {})
          })
          // Kept on the document: a window can outlive its initial empty one
          yield* context.addInitScript(() => {
            const seen = {
              width: innerWidth,
              height: innerHeight,
              userAgent: navigator.userAgent,
              locale: new Intl.NumberFormat().resolvedOptions().locale,
              offset: new Date().getTimezoneOffset()
            }
            Object.assign(document, { ran: ["first"], seen })
          })
          yield* context.addInitScript(() => {
            ;((document as any).ran ??= []).push("second")
            // An absolute URL, in a document that may have no URL of its own yet
            try {
              const socket = new WebSocket("ws://strider.invalid/socket")
              Object.assign(document, { made: socket.url })
            } catch (error) {
              Object.assign(document, { made: String(error) })
            }
          })
          const html = `<script>window.report = (async () => ({
            sum: typeof window.add === "function" ? await window.add(2, 3) : "no binding",
            socket: await new Promise((resolve) => {
              const socket = new WebSocket("ws://strider.invalid/socket")
              socket.onopen = () => resolve("open")
              socket.onerror = () => resolve("error")
            }),
            date: new Date().toISOString(),
            ran: document.ran ?? [],
            seen: document.seen ?? null,
            made: document.made ?? null
          }))()</script>`
          const page = yield* context.newPage
          const report = page.evaluateInMainWorld(() => (window as any).report as Promise<Record<string, any>>)
          const check = (got: Record<string, any>, viewport: boolean) => {
            const { seen, ...rest } = got
            assert.deepStrictEqual(rest, {
              sum: 5,
              socket: "open",
              date: "2027-01-01T08:00:00.000Z",
              ran: ["first", "second"],
              made: "ws://strider.invalid/socket"
            })
            assert.deepStrictEqual(
              [
                viewport ? seen.width : null,
                viewport ? seen.height : null,
                userAgent ? seen.userAgent : null,
                locale ? seen.locale : null,
                timezone ? seen.offset : null
              ],
              [
                viewport ? 641 : null,
                viewport ? 479 : null,
                userAgent ? "strider-first-document" : null,
                locale ? "fr-FR" : null,
                timezone ? -540 : null
              ]
            )
          }
          yield* page.setContent(html)
          // As their scripts start, a new page's first document is not yet laid out on Firefox, and has the window's own
          // size on stock WebKit. Both have the viewport by the time it has been filled
          check(yield* report, name === "Chromium")
          assert.deepStrictEqual(yield* page.evaluateInMainWorld(() => [innerWidth, innerHeight]), [641, 479])
          yield* page.goto(fixtureUrl(origin, html), { waitUntil: "load" })
          check(yield* report, true)
        })))

      it.effect("runs a context's init script once in a window.open() popup of a same-origin URL", () =>
        Effect.scoped(Effect.gen(function*() {
          // Stock WebKit blocks the popup.
          if (!(yield* supports("popups.opener"))) return
          const { origin } = yield* site
          const context = yield* Browser.newContext()
          // On the window, which Chromium and Firefox keep from the popup's initial empty document
          yield* context.addInitScript(() => {
            ;((window as any).ran ??= []).push("once")
          })
          const page = yield* context.newPage
          yield* page.goto(fixtureUrl(origin, "<p>ready</p>"), { waitUntil: "load" })
          // A key press, so that the popup isn't blocked
          yield* page.keyboard.press("a")
          const ran = yield* page.evaluateInMainWorld(
            (url) =>
              new Promise((resolve) => {
                addEventListener("message", (event) => resolve(event.data), { once: true })
                window.open(url)
              }),
            fixtureUrl(origin, "<script>opener.postMessage(window.ran, '*')</script>")
          )
          assert.deepStrictEqual(ran, ["once"])
        })))

      it.effect("refuses a name the page or its context already exposes", () =>
        Effect.scoped(Effect.gen(function*() {
          const context = yield* Browser.newContext()
          const page = yield* context.newPage
          yield* context.exposeBinding("shared", numbers, ([a, b]) => Effect.succeed(a + b))
          yield* page.exposeBinding("own", numbers, ([a, b]) => Effect.succeed(a + b))
          const byContext = yield* page.exposeBinding("shared", numbers, ([a]) => Effect.succeed(a)).pipe(Effect.flip)
          assert(Binding.isBindingError(byContext) && byContext.reason._tag === "NameTaken")
          assert.strictEqual(byContext.reason.by, "context")
          const byPage = yield* page.exposeBinding("own", numbers, ([a]) => Effect.succeed(a)).pipe(Effect.flip)
          assert(Binding.isBindingError(byPage) && byPage.reason._tag === "NameTaken")
          assert.strictEqual(byPage.reason.by, "page")
          const fromContext = yield* context.exposeBinding("own", numbers, ([a]) => Effect.succeed(a)).pipe(
            Effect.flip
          )
          assert(Binding.isBindingError(fromContext) && fromContext.reason._tag === "NameTaken")
        })))

      it.effect("a context without bindings gets no binding in its pages", () =>
        Effect.scoped(Effect.gen(function*() {
          const { origin } = yield* site
          const exposing = yield* Browser.newContext()
          yield* exposing.exposeBinding("add", numbers, ([a, b]) => Effect.succeed(a + b))
          const plain = yield* Browser.newContext()
          const page = yield* plain.newPage
          yield* page.goto(fixtureUrl(origin, calling("add")))
          yield* Expect.toHaveText(page.locator("#out"), "undefined")
          const globals = yield* page.evaluateInMainWorld(() =>
            Object.getOwnPropertyNames(window).filter((key) => key.startsWith("__strider"))
          )
          assert.deepStrictEqual(globals, [])
        })))
    })
  })
