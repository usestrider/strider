/**
 * L0 against a real Firefox over WebDriver BiDi: the launcher, the raw connection, the error table, and the
 * corrections the BiDi model carries.
 *
 * It runs against the pinned Firefox (`browsers.ts`), in the Nix environment `pnpm test:integration` enters;
 * another version fails it.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { assert, describe, layer } from "@effect/vitest"
import { Browser as StriderBrowser } from "@usestrider/browser"
import * as BidiBrowser from "@usestrider/browser/bidi-protocol/Browser"
import * as BrowsingContext from "@usestrider/browser/bidi-protocol/BrowsingContext"
import * as Input from "@usestrider/browser/bidi-protocol/Input"
import * as Script from "@usestrider/browser/bidi-protocol/Script"
import * as Session from "@usestrider/browser/bidi-protocol/Session"
import * as Storage from "@usestrider/browser/bidi-protocol/Storage"
import { Firefox } from "@usestrider/browser/firefox"
import { BidiConnection, Protocol } from "@usestrider/browser/protocol"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as Stream from "effect/Stream"
import * as Tracer from "effect/Tracer"
import * as path from "node:path"
import * as Adapter from "../../src/internal/adapter.ts"
import * as BidiAdapter from "../../src/internal/bidiAdapter.ts"
import * as BidiWire from "../../src/internal/bidiWire.ts"
import * as BrowserImpl from "../../src/internal/browser.ts"
import * as FirefoxLauncher from "../../src/internal/firefoxLauncher.ts"
import * as ProtocolClient from "../../src/internal/protocolClient.ts"
import * as Runtime from "../../src/internal/runtime.ts"
import { assertPinned, firefox } from "./browsers.ts"
import { freePort, heldPort, listening } from "./ports.ts"
import { fixtures, record } from "./record.ts"
import { useXvfb } from "./stockWebKit.ts"

const executable = firefox.executable
const timeout = 60_000

describe("Firefox over WebDriver BiDi", () => {
  layer(Layer.mergeAll(NodeServices.layer, NodeSocket.layerWebSocketConstructor), { excludeTestServices: true })(
    (it) => {
      it.effect(
        "drives a tab through the generated commands, from a launch whose span records its pointer",
        () =>
          Effect.gen(function*() {
            const spans: Array<Tracer.NativeSpan> = []
            const tracer = Tracer.make({
              span(options) {
                const span = new Tracer.NativeSpan(options)
                spans.push(span)
                return span
              }
            })
            const { transport: launched } = yield* FirefoxLauncher.launch({ executablePath: executable }).pipe(
              Effect.withTracer(tracer)
            )
            // The headless pointer preferences, which give a page a fine pointer with hover
            const launch = spans.find((span) => span.name === "Firefox.launch")
            assert(launch !== undefined)
            const attributes = JSON.stringify(Object.fromEntries(launch.attributes))
            assert.include(attributes, "ui.primaryPointerCapabilities")
            assert.include(attributes, "ui.allPointerCapabilities")
            const transport = record(launched, BidiWire.wire, fixtures.bidi)
            const bidi = yield* BidiConnection.make(transport)
            const on = Protocol.on(bidi.session)
            const session = yield* Session.new_({ capabilities: {} }).pipe(on)
            assert.strictEqual(session.capabilities.browserName, "firefox")
            assertPinned("Firefox", String(session.capabilities.browserVersion), firefox.version)
            yield* Session.subscribe({ events: ["browsingContext"] }).pipe(on)
            // The first correction: Firefox's contextCreated has no hasPlannedNavigation
            const created = yield* bidi.session.subscribe(BrowsingContext.contextCreated)
            const { context } = yield* BrowsingContext.create({ type: "tab" }).pipe(on)
            const event = yield* Stream.runHead(created)
            assert(event._tag === "Some")
            assert.strictEqual(event.value.context, context)
            yield* BrowsingContext.navigate({ context, url: "data:text/html,<title>Strider</title>", wait: "complete" })
              .pipe(on)
            const title = yield* Script.evaluate({
              expression: "document.title",
              target: { context },
              awaitPromise: false
            }).pipe(on)
            assert(title.type === "success")
            assert.deepStrictEqual(title.result, { type: "string", value: "Strider" })
          }),
        timeout
      )

      it.effect(
        "reports no default-context top-level context in the window of a page opened in a visible window",
        () =>
          Effect.gen(function*() {
            yield* useXvfb()
            const created: Array<
              { at: number; context: string; userContext: string; clientWindow: string; url: string }
            > = []
            const started = Date.now()
            const backend = BrowserImpl.layer(Effect.fnUntraced(function*(sink) {
              const { transport } = yield* FirefoxLauncher.launch({ executablePath: executable, headless: false })
              return yield* BidiAdapter.connect({
                ...transport,
                messages: transport.messages.pipe(Stream.tap((message) =>
                  Effect.sync(() => {
                    const wire = JSON.parse(message)
                    if (wire.method === "browsingContext.contextCreated" && wire.params.parent == null) {
                      created.push({ at: Date.now() - started, ...wire.params })
                    }
                  })
                ))
              }, { sink, ownership: "launched" })
            }))
            yield* Effect.gen(function*() {
              const page = yield* StriderBrowser.newPage()
              yield* page.goto("data:text/html,<title>page</title>")
              // Firefox preloads about:newtab into a browser of a visible window; it was announced 0.1 s after the
              // page's window on Linux, and 0.1 to 2 s after it on macOS
              yield* Effect.sleep("4 seconds")
              const mine = created.find((info) => info.userContext !== "default")
              assert(mine !== undefined)
              assert.deepStrictEqual(
                created.filter((info) => info.userContext === "default" && info.clientWindow === mine.clientWindow)
                  .map((info) => info.url),
                []
              )
            }).pipe(Effect.provide(backend))
          }),
        timeout
      )

      it.effect(
        "lists only a stock profile's real default-context tabs as its pages, not the hidden new-tab preload",
        () =>
          Effect.gen(function*() {
            yield* useXvfb()
            const created: Array<{ context: string; userContext: string; clientWindow: string; url: string }> = []
            const added: Array<{ context: string; url: string }> = []
            // Commands sent on the adapter's own connection, whose replies the adapter never sees
            const baseId = 2_000_000_000
            const replies = new Map<number, Deferred.Deferred<any>>()
            let nextId = baseId
            let send!: (message: string) => Effect.Effect<void, unknown>
            const call = Effect.fnUntraced(function*(method: string, params: object) {
              const id = nextId++
              const reply = yield* Deferred.make<any>()
              replies.set(id, reply)
              yield* send(JSON.stringify({ id, method, params }))
              return yield* Deferred.await(reply)
            })
            const backend = BrowserImpl.layer(Effect.fnUntraced(function*(sink) {
              const { transport } = yield* FirefoxLauncher.launch({
                executablePath: executable,
                headless: false,
                profile: "stock"
              })
              send = transport.send
              return yield* BidiAdapter.connect({
                ...transport,
                messages: transport.messages.pipe(
                  Stream.tap((message) =>
                    Effect.suspend(() => {
                      const wire = JSON.parse(message)
                      const reply = replies.get(wire.id)
                      if (reply !== undefined) {
                        replies.delete(wire.id)
                        return Deferred.succeed(reply, wire.result ?? wire)
                      }
                      if (wire.method === "browsingContext.contextCreated" && wire.params.parent == null) {
                        created.push(wire.params)
                      }
                      return Effect.void
                    })
                  ),
                  Stream.filter((message) => {
                    const id = JSON.parse(message).id
                    return typeof id !== "number" || id < baseId
                  })
                )
              }, {
                sink: (fact) =>
                  Effect.suspend(() => {
                    if (fact._tag === "PageAdded") added.push({ context: fact.context, url: fact.url })
                    return sink(fact)
                  }),
                ownership: "launched"
              })
            }))
            yield* Effect.gen(function*() {
              const browser = yield* StriderBrowser.Browser
              const page = yield* StriderBrowser.newPage()
              yield* page.goto("data:text/html,<title>page</title>")
              // A real tab of the default context, which opens in a window of its own. It can't be taken to the URL
              // the preload loads: Firefox refuses browsingContext.navigate to about:newtab ("not allowed in this
              // context")
              const context = yield* browser.defaultContext.control
              yield* context.newPage
              // Wait with a bounded deadline until Firefox positively announces at least one top-level default-context
              // hidden preload that browsingContext.getTree omits
              const deadline = Date.now() + 10_000
              let treeContexts: ReadonlyArray<{ context: string; userContext: string; url: string }> = []
              let hiddenPreloads: ReadonlyArray<{ context: string; userContext: string; url: string }> = []
              while (Date.now() < deadline) {
                treeContexts = (yield* call("browsingContext.getTree", { maxDepth: 0 })).contexts
                const listed = new Set(treeContexts.map((each) => each.context))
                hiddenPreloads = created.filter((each) => each.userContext === "default" && !listed.has(each.context))
                if (hiddenPreloads.length > 0) break
                yield* Effect.sleep("100 millis")
              }
              const announced = JSON.stringify({ created, treeContexts }, null, 2)
              assert.isAbove(
                hiddenPreloads.length,
                0,
                `Firefox did not announce a hidden default-context preload within 10 s: ${announced}`
              )
              const tabs = treeContexts.filter((each) => each.userContext === "default")
                .map((each) => each.url).sort()
              const pages = yield* Effect.forEach(yield* browser.defaultContext.pages, (each) => each.url)
              assert.deepStrictEqual(
                pages.map(String).sort(),
                tabs,
                `the default context's pages; announced ${announced}`
              )
              assert.deepStrictEqual(
                added.filter((each) => each.context === browser.defaultContext.id).map((each) => String(each.url))
                  .sort(),
                tabs,
                "the default context's PageAdded facts"
              )
            }).pipe(Effect.provide(backend))
          }),
        timeout
      )

      for (
        const [ending, leave, endEvents] of [
          [
            "is removed",
            "parent.document.querySelector('iframe').remove()",
            ["browsingContext.contextDestroyed", "script.realmDestroyed"]
          ],
          [
            "navigates",
            "location.href = 'about:blank?next'",
            ["browsingContext.navigationStarted", "script.realmDestroyed"]
          ]
        ] as const
      ) {
        for (const witness of [true, false]) {
          it.effect(
            `delivers a stray ${
              witness ? "witness's" : "guard's"
            } report before the events saying its iframe ${ending} on the press`,
            () =>
              Effect.gen(function*() {
                const { transport: launched } = yield* FirefoxLauncher.launch({ executablePath: executable })
                // Every event, in the order the browser sent them
                const events: Array<{ readonly method: string; readonly params: any }> = []
                const bidi = yield* BidiConnection.make({
                  ...launched,
                  messages: launched.messages.pipe(Stream.tap((text) =>
                    Effect.sync(() => {
                      const message = JSON.parse(text)
                      if (message.type === "event") events.push(message)
                    })
                  ))
                })
                const on = Protocol.on(bidi.session)
                yield* Session.new_({ capabilities: {} }).pipe(on)
                yield* Session.subscribe({ events: ["browsingContext", "script"] }).pipe(on)
                const { context } = yield* BrowsingContext.create({ type: "tab" }).pipe(on)
                yield* BrowsingContext.navigate({
                  context,
                  url: "data:text/html,<iframe srcdoc='<body>frame</body>'></iframe>",
                  wait: "complete"
                }).pipe(on)
                const tree = yield* BrowsingContext.getTree({ root: context }).pipe(on)
                const child = tree.contexts[0]!.children![0]!.context
                // A guard stops the press it reports, so the page's own listener must be ahead of it to run, and leaves once
                // the press is dispatched. A witness stops nothing, so the page leaves from the press itself
                const listen = Script.evaluate({
                  expression: witness
                    ? `document.addEventListener("pointerdown", () => { ${leave} })`
                    : `window.addEventListener("pointerdown", () => { setTimeout(() => { ${leave} }) }, true)`,
                  target: { context: child },
                  awaitPromise: false
                }).pipe(on)
                if (!witness) yield* listen
                const armed = yield* Script.callFunction({
                  functionDeclaration: Runtime.strayPointerGuardArm,
                  target: { context: child, sandbox: "strider-guard" },
                  arguments: [
                    { type: "string", value: "scope" },
                    { type: "number", value: 1 },
                    { type: "boolean", value: witness },
                    { type: "channel", value: { channel: "strider.strayGuard" as Script.Channel } }
                  ],
                  awaitPromise: false
                }).pipe(on)
                assert.strictEqual(armed.type, "success")
                if (witness) yield* listen
                const destroyed = yield* bidi.session.subscribe(Script.realmDestroyed)
                events.length = 0
                // The press alone, as the document ends on it
                yield* Input.performActions({
                  context: child,
                  actions: [{
                    type: "pointer",
                    id: "mouse",
                    actions: [{ type: "pointerMove", x: 20, y: 20 }, { type: "pointerDown", button: 0 }]
                  }]
                }).pipe(on, Effect.ignore)
                yield* Stream.runHead(destroyed)
                const message = events.findIndex((event) => event.method === "script.message")
                assert.isAtLeast(message, 0, JSON.stringify(events.map((event) => event.method)))
                assert.strictEqual(
                  events[message]!.params.data.value,
                  witness ? "scope 1 !" : "scope 1 +body (in another document)"
                )
                for (const method of endEvents) {
                  const end = events.findIndex((event) => event.method === method)
                  assert.isAbove(end, message, JSON.stringify(events.map((event) => event.method)))
                }
              }),
            timeout
          )
        }
      }

      it.effect(
        "delivers a stray guard's report of each press of a double-click before the input's answer",
        () =>
          Effect.gen(function*() {
            const { transport: launched } = yield* FirefoxLauncher.launch({ executablePath: executable })
            // Every message, events and answers alike, in the order the browser sent them
            const messages: Array<any> = []
            const bidi = yield* BidiConnection.make({
              ...launched,
              messages: launched.messages.pipe(Stream.tap((text) => Effect.sync(() => messages.push(JSON.parse(text)))))
            })
            const on = Protocol.on(bidi.session)
            yield* Session.new_({ capabilities: {} }).pipe(on)
            yield* Session.subscribe({ events: ["script.message"] }).pipe(on)
            const { context } = yield* BrowsingContext.create({ type: "tab" }).pipe(on)
            yield* BrowsingContext.navigate({ context, url: "data:text/html,<body>page</body>", wait: "complete" })
              .pipe(on)
            const armed = yield* Script.callFunction({
              functionDeclaration: Runtime.strayPointerGuardArm,
              target: { context, sandbox: "strider-guard" },
              arguments: [
                { type: "string", value: "scope" },
                { type: "number", value: 1 },
                { type: "boolean", value: false },
                { type: "channel", value: { channel: "strider.strayGuard" as Script.Channel } }
              ],
              awaitPromise: false
            }).pipe(on)
            assert.strictEqual(armed.type, "success")
            messages.length = 0
            const press = [{ type: "pointerDown", button: 0 }, { type: "pointerUp", button: 0 }] as const
            yield* Input.performActions({
              context,
              actions: [{
                type: "pointer",
                id: "mouse",
                actions: [{ type: "pointerMove", x: 20, y: 20 }, ...press, ...press]
              }]
            }).pipe(on)
            const answer = messages.findIndex((message) => message.type === "success")
            assert.deepStrictEqual(
              messages.slice(0, answer).map((message) => message.params?.data?.value),
              ["scope 1 +body (in another document)", "scope 1 +body (in another document)"]
            )
          }),
        timeout
      )

      it.effect("listens on the debugging port the caller's args set", () =>
        Effect.gen(function*() {
          const port = yield* freePort
          yield* Layer.build(
            Firefox.layer({ executablePath: executable, args: [`--remote-debugging-port=${port}`] })
          )
          assert.isTrue(yield* listening(port), `nothing listens on ${port}`)
        }), timeout)

      it.effect(
        "fails naming the debugging port the caller's args set when another process listens there",
        () =>
          Effect.gen(function*() {
            const port = yield* heldPort
            const error = yield* Layer.build(
              Firefox.layer({ executablePath: executable, args: [`--remote-debugging-port=${port}`] })
            ).pipe(Effect.flip)
            assert(error._tag === "BrowserError" && error.reason._tag === "ProcessExited", String(error))
            assert.include(error.reason.hint, `port ${port}`)
          }),
        timeout
      )

      it.effect(
        "lists a stock profile's hidden new-tab preload as a default-context page once Firefox makes it a tab",
        () =>
          Effect.gen(function*() {
            yield* useXvfb()
            const started = Date.now()
            const events: Array<{ at: number; method: string; context: string; userContext?: string; url?: string }> =
              []
            const created: Array<{ context: string; userContext: string; clientWindow: string; url: string }> = []
            // Commands sent on the adapter's own connection, whose replies the adapter never sees
            const baseId = 2_000_000_000
            const replies = new Map<number, Deferred.Deferred<any>>()
            let nextId = baseId
            let send!: (message: string) => Effect.Effect<void, unknown>
            const call = Effect.fnUntraced(function*(method: string, params: object) {
              const id = nextId++
              const reply = yield* Deferred.make<any>()
              replies.set(id, reply)
              yield* send(JSON.stringify({ id, method, params }))
              return yield* Deferred.await(reply)
            })
            const backend = BrowserImpl.layer(Effect.fnUntraced(function*(sink) {
              const { transport } = yield* FirefoxLauncher.launch({
                executablePath: executable,
                headless: false,
                profile: "stock",
                allowSystemAccess: true
              })
              send = transport.send
              return yield* BidiAdapter.connect({
                ...transport,
                messages: transport.messages.pipe(
                  Stream.tap((message) =>
                    Effect.suspend(() => {
                      const wire = JSON.parse(message)
                      const reply = replies.get(wire.id)
                      if (reply !== undefined) {
                        replies.delete(wire.id)
                        return Deferred.succeed(reply, wire.result ?? wire)
                      }
                      if (typeof wire.method === "string" && wire.method.startsWith("browsingContext.")) {
                        const { context, userContext, url, parent } = wire.params
                        if (parent == null) {
                          events.push({ at: Date.now() - started, method: wire.method, context, userContext, url })
                        }
                        if (wire.method === "browsingContext.contextCreated" && parent == null) {
                          created.push(wire.params)
                        }
                      }
                      return Effect.void
                    })
                  ),
                  Stream.filter((message) => {
                    const id = JSON.parse(message).id
                    return typeof id !== "number" || id < baseId
                  })
                )
              }, { sink, ownership: "launched", allowSystemAccess: true })
            }))
            yield* Effect.gen(function*() {
              const browser = yield* StriderBrowser.Browser
              const context = yield* browser.defaultContext.control
              yield* context.newPage
              // Wait with a bounded deadline until Firefox positively announces a hidden default-context preload
              // omitted from browsingContext.getTree
              const preloadDeadline = Date.now() + 10_000
              let preload: { context: string; userContext: string; clientWindow: string; url: string } | undefined
              while (Date.now() < preloadDeadline) {
                const current = (yield* call("browsingContext.getTree", { maxDepth: 0 })).contexts as ReadonlyArray<
                  { context: string }
                >
                const listed = new Set(current.map((each) => each.context))
                preload = created.findLast((each) => each.userContext === "default" && !listed.has(each.context))
                if (preload !== undefined) break
                yield* Effect.sleep("100 millis")
              }
              // Announced at about:newtab, or at about:blank when its navigation started first
              assert(preload !== undefined, `no hidden default-context preload observed: ${JSON.stringify(created)}`)
              const chrome = (yield* call("browsingContext.getTree", { "moz:scope": "chrome", maxDepth: 0 })).contexts
                .find((each: { url: string }) => each.url.startsWith("chrome://browser/"))
              const swapAt = Date.now() - started
              // Firefox's own new-tab command, which takes the window's preloaded browser for the tab it opens
              const opened = yield* call("script.evaluate", {
                expression: `(() => {
                  const navigables = ChromeUtils.importESModule("chrome://remote/content/shared/NavigableManager.sys.mjs").NavigableManager
                  const windows = [...Services.wm.getEnumerator("navigator:browser")]
                  const window = windows.find((each) => each.gBrowser.preloadedBrowser
                    && navigables.getIdForBrowser(each.gBrowser.preloadedBrowser) === ${
                  JSON.stringify(preload.context)
                })
                  if (!window) return JSON.stringify(windows.map((each) => each.gBrowser.preloadedBrowser
                    && navigables.getIdForBrowser(each.gBrowser.preloadedBrowser)))
                  const before = navigables.getIdForBrowser(window.gBrowser.preloadedBrowser)
                  window.BrowserCommands.openTab()
                  const selected = window.gBrowser.selectedBrowser
                  return JSON.stringify({ before, selected: navigables.getIdForBrowser(selected), url: selected.currentURI.spec })
                })()`,
                target: { context: chrome.context },
                awaitPromise: false
              })
              // Wait with a bounded deadline for the adopted preload to appear in browser.defaultContext.pages
              const adoptDeadline = Date.now() + 10_000
              let tree: ReadonlyArray<{ userContext: string; url: string }> = []
              let tabs: Array<string> = []
              let pages: Array<string> = []
              while (Date.now() < adoptDeadline) {
                tree = (yield* call("browsingContext.getTree", { maxDepth: 0 })).contexts
                tabs = tree.filter((each) => each.userContext === "default").map((each) => each.url).sort()
                pages = (yield* Effect.forEach(yield* browser.defaultContext.pages, (each) => each.url)).map(String)
                  .sort()
                if (tabs.includes("about:newtab") && pages.length === tabs.length && pages.includes("about:newtab")) {
                  break
                }
                yield* Effect.sleep("50 millis")
              }
              const swap = JSON.stringify({ swapAt, opened, tree, events }, null, 2)
              // The tab keeps the preload's context, which Firefox announces nothing more of
              assert(opened.type === "success", swap)
              const { before, selected } = JSON.parse(opened.result.value)
              assert.strictEqual(selected, before, swap)
              assert.strictEqual(before, preload.context, swap)
              assert.include(tabs, "about:newtab", swap)
              assert.deepStrictEqual(pages, tabs, swap)
              const adopted = (yield* Effect.filter(yield* browser.defaultContext.pages, (each) =>
                Effect.map(each.url, (url) =>
                  String(url) === "about:newtab")))[0]!
              const page = yield* adopted.control
              assert.strictEqual(
                yield* page.evaluate(() =>
                  1 + 1
                ),
                2
              )
              assert.strictEqual(yield* page.locator("body").count, 1)
              assert.strictEqual(yield* page.evaluateInMainWorld(() => 2), 2)
              yield* page.goto("data:text/html,<title>Adopted</title><button>Ready</button>", { waitUntil: "load" })
              assert.strictEqual(yield* page.evaluate(() => document.title), "Adopted")
              assert.strictEqual(yield* page.getByRole("button", { name: "Ready" }).count, 1)
              yield* page.close()
              assert.isFalse((yield* browser.defaultContext.pages).some((each) => each.id === page.id))
            }).pipe(Effect.provide(backend))
          }),
        timeout
      )

      it.effect("names the busy debugging port when its argument has a leading plus", () =>
        Effect.gen(function*() {
          const port = yield* heldPort
          const error = yield* Layer.build(
            Firefox.layer({ executablePath: executable, args: [`--remote-debugging-port=+${port}`] })
          ).pipe(Effect.flip)
          assert(error._tag === "BrowserError" && error.reason._tag === "ProcessExited", String(error))
          assert.include(error.reason.hint, `port ${port}`)
        }), timeout)

      it.effect("keeps the preferences a profile directory of the caller's sets", () =>
        Effect.gen(function*() {
          const fs = yield* FileSystem.FileSystem
          const profile = yield* fs.makeTempDirectoryScoped({ prefix: "strider-firefox-own-" })
          const mine = `user_pref("browser.startup.homepage", "https://example.com");\n`
          yield* fs.writeFileString(`${profile}/user.js`, mine)
          const { transport } = yield* FirefoxLauncher.launch({ executablePath: executable, userDataDir: profile })
          const bidi = yield* BidiConnection.make(transport)
          yield* Session.new_({ capabilities: {} }).pipe(Protocol.on(bidi.session))
          const written = yield* fs.readFileString(`${profile}/user.js`)
          // The launch defaults come before the caller's lines, which a line of theirs overrides, and the launch
          // profile's block after them
          const defaults = `// End of Strider's launch defaults\n`
          assert.isTrue(written.startsWith(`// Strider's launch defaults`), written)
          assert.include(
            written.slice(0, written.indexOf(defaults)),
            `user_pref("accessibility.tagged_pdf_output.enabled", false);`
          )
          assert.strictEqual(written.indexOf(mine), written.indexOf(defaults) + defaults.length, written)
          assert.strictEqual(written.indexOf(mine), written.lastIndexOf(mine), written)
          assert.isTrue(
            written.slice(written.indexOf(mine) + mine.length).startsWith(`// Strider's launch profile`),
            written
          )
          assert.include(written, `user_pref("app.update.disabledForTesting", true);`)
        }).pipe(Effect.scoped), timeout)

      it.effect(
        "restores saved pointer preferences for a headed launch after a headless launch",
        () =>
          Effect.gen(function*() {
            yield* useXvfb()
            const fs = yield* FileSystem.FileSystem
            const profile = yield* fs.makeTempDirectoryScoped({ prefix: "strider-firefox-pointer-" })
            yield* fs.writeFileString(
              `${profile}/prefs.js`,
              FirefoxLauncher.userJs({
                "ui.primaryPointerCapabilities": 0,
                "ui.allPointerCapabilities": 0
              })
            )
            const read = (headless: boolean) =>
              Effect.scoped(Effect.gen(function*() {
                const { launched, transport } = yield* FirefoxLauncher.launch({
                  executablePath: executable,
                  userDataDir: profile,
                  headless
                })
                const bidi = yield* BidiConnection.make(transport)
                const on = Protocol.on(bidi.session)
                yield* Session.new_({ capabilities: {} }).pipe(on)
                const { context } = yield* BrowsingContext.create({ type: "tab" }).pipe(on)
                const result = yield* Script.evaluate({
                  expression:
                    "['(hover: hover)', '(any-hover: hover)', '(pointer: fine)', '(any-pointer: fine)'].map(q => matchMedia(q).matches).join(',')",
                  target: { context },
                  awaitPromise: false
                }).pipe(on)
                yield* BidiBrowser.close().pipe(on)
                yield* launched.handle.exitCode
                assert(result.type === "success")
                return result.result
              }))
            assert.deepStrictEqual(yield* read(false), { type: "string", value: "false,false,false,false" })
            assert.deepStrictEqual(yield* read(true), { type: "string", value: "true,true,true,true" })
            assert.deepStrictEqual(yield* read(false), { type: "string", value: "false,false,false,false" })
          }).pipe(Effect.scoped),
        timeout
      )

      it.effect(
        "takes back a launch's preferences as it closes, or at the next launch, and keeps what the session saved",
        () =>
          Effect.gen(function*() {
            const fs = yield* FileSystem.FileSystem
            const root = yield* fs.makeTempDirectoryScoped({ prefix: "strider-firefox-restored-" })
            const profile = path.join(root, "profile")
            const killed = path.join(root, "killed")
            yield* fs.makeDirectory(profile)
            yield* fs.writeFileString(
              path.join(profile, "prefs.js"),
              // -1.0 is Firefox's default for the second, which it never saves
              FirefoxLauncher.userJs({ "strider.overridden": "é \"one\"", "layout.css.devPixelsPerPx": "2.0" })
            )
            const open = Effect.fnUntraced(
              function*(userDataDir: string, options: Partial<FirefoxLauncher.Options>) {
                const { launched, transport } = yield* FirefoxLauncher.launch({
                  executablePath: executable,
                  userDataDir,
                  ...options
                })
                const bidi = yield* BidiConnection.make(transport)
                const on = Protocol.on(bidi.session)
                yield* Session.new_({ capabilities: {} }).pipe(on)
                return { on, quit: BidiBrowser.close().pipe(on, Effect.andThen(launched.handle.exitCode)) }
              }
            )
            const check = Effect.fnUntraced(function*(directory: string) {
              const saved = yield* fs.readFileString(path.join(directory, "prefs.js"))
              assert.include(saved, `user_pref("strider.overridden", "é \\"one\\"");\n`)
              assert.include(saved, `user_pref("layout.css.devPixelsPerPx", "2.0");\n`)
              assert.include(saved, `user_pref("strider.session", 3);\n`)
              for (
                const name of [
                  "strider.unset",
                  "ui.primaryPointerCapabilities",
                  "dom.testing.testutils.enabled",
                  "network.proxy.allow_hijacking_localhost",
                  "app.update.disabledForTesting"
                ]
              ) assert.notInclude(saved, name)
              assert.isFalse(yield* fs.exists(path.join(directory, "user.js")))
            })

            yield* Effect.scoped(Effect.gen(function*() {
              const { on, quit } = yield* open(profile, {
                allowSystemAccess: true,
                prefs: {
                  "strider.overridden": "two",
                  "strider.unset": true,
                  "strider.session": 1,
                  "layout.css.devPixelsPerPx": "-1.0"
                }
              })
              const { contexts } = yield* BrowsingContext.getTree({ "moz:scope": "chrome", maxDepth: 0 }).pipe(on)
              const changed = yield* Script.evaluate({
                expression: `Services.prefs.setIntPref("strider.session", 3)`,
                target: { context: contexts.find(({ url }) => url.startsWith("chrome://browser/"))!.context },
                awaitPromise: false
              }).pipe(on)
              assert.strictEqual(changed.type, "success")
              yield* Storage.setCookie({
                cookie: {
                  name: "kept",
                  value: Redacted.make({ type: "string", value: "yes" }),
                  domain: "example.com",
                  expiry: Math.floor(Date.now() / 1000) + 86_400
                }
              }).pipe(on)
              yield* quit
              // The folder as it is when the program is killed once Firefox has quit, before the launch's scope closes
              yield* fs.copy(profile, killed)
            }))
            yield* check(profile)

            assert.include(yield* fs.readFileString(path.join(killed, "prefs.js")), `"strider.unset", true`)
            yield* Effect.scoped(Effect.gen(function*() {
              const { on, quit } = yield* open(killed, {})
              const { cookies } = yield* Storage.getCookies({ filter: { name: "kept" } }).pipe(on)
              assert.deepStrictEqual(cookies.map(({ value }) => Redacted.value(value)), [{
                type: "string",
                value: "yes"
              }])
              yield* quit
            }))
            yield* check(killed)
          }).pipe(Effect.scoped),
        timeout
      )

      it.effect(
        "keeps Firefox's screenshot width refusal distinct from a missing command",
        () =>
          Effect.gen(function*() {
            const { transport } = yield* FirefoxLauncher.launch({ executablePath: executable })
            const bidi = yield* BidiConnection.make(transport)
            const on = Protocol.on(bidi.session)
            yield* Session.new_({ capabilities: {} }).pipe(on)
            const { context } = yield* BrowsingContext.create({ type: "tab" }).pipe(on)
            yield* BrowsingContext.navigate({
              context,
              url: "data:text/html,<!DOCTYPE html><body style='margin:0'><div style='width:70000px;height:1px'></div>",
              wait: "complete"
            }).pipe(on)
            const error = yield* BrowsingContext.captureScreenshot({
              context,
              origin: "document",
              clip: { type: "box", x: 0, y: 0, width: 70000, height: 1 }
            }).pipe(on, Effect.flip)
            assert.include(JSON.stringify(error.reason), "exceeds the maximum allowed screenshot width")
            assert.notStrictEqual(Adapter.protocolError(error).reason._tag, "Unsupported", JSON.stringify(error.reason))
          }),
        timeout
      )

      it.effect("keeps a rejected screenshot encoding option as a protocol failure", () =>
        Effect.gen(function*() {
          const { transport } = yield* FirefoxLauncher.launch({ executablePath: executable })
          const bidi = yield* BidiConnection.make(transport)
          const on = Protocol.on(bidi.session)
          yield* Session.new_({ capabilities: {} }).pipe(on)
          const { context } = yield* BrowsingContext.create({ type: "tab" }).pipe(on)
          // A malformed wire option is not evidence that the caller's capture area is too large.
          const error = yield* BrowsingContext.captureScreenshot({
            context,
            origin: "viewport",
            format: { type: "image/jpeg", quality: 2 }
          }).pipe(on, Effect.flip)
          assert.strictEqual(error.reason._tag, "Rejected")
          assert.strictEqual(Adapter.protocolError(error).reason._tag, "Protocol", error.message)
        }), timeout)

      it.effect(
        "creates a missing profile directory, nested and relative to the working directory",
        () =>
          Effect.gen(function*() {
            const fs = yield* FileSystem.FileSystem
            const parent = yield* fs.makeTempDirectoryScoped({ prefix: "strider-firefox-missing-" })
            const profile = path.relative(process.cwd(), path.join(parent, "one", "two"))
            const { transport } = yield* FirefoxLauncher.launch({ executablePath: executable, userDataDir: profile })
            const bidi = yield* BidiConnection.make(transport)
            yield* Session.new_({ capabilities: {} }).pipe(Protocol.on(bidi.session))
            assert.isTrue(yield* fs.exists(path.join(parent, "one", "two", "user.js")))
          }).pipe(Effect.scoped),
        timeout
      )

      it.effect("classifies Firefox's error replies with every row of BiDi's table", () =>
        Effect.gen(function*() {
          const { transport: launched } = yield* FirefoxLauncher.launch({ executablePath: executable })
          const transport = record(launched, BidiWire.wire, fixtures.bidi)
          const replies = new Map<number, Deferred.Deferred<Record<string, any>>>()
          yield* transport.messages.pipe(
            Stream.runForEach((text) => {
              const message = JSON.parse(text)
              const reply = replies.get(message.id)
              return reply === undefined ? Effect.void : Deferred.succeed(reply, message)
            }),
            Effect.forkScoped
          )
          let nextId = 1
          const call = Effect.fnUntraced(function*(method: string, params: object) {
            const id = nextId++
            const reply = yield* Deferred.make<Record<string, any>>()
            replies.set(id, reply)
            yield* transport.send(JSON.stringify({ id, method, params }))
            return yield* Deferred.await(reply)
          })
          yield* call("session.new", { capabilities: {} })
          const tree = yield* call("browsingContext.getTree", {})
          const context = tree["result"].contexts[0].context
          // A page taller than Firefox can capture whole
          yield* call("browsingContext.navigate", {
            context,
            url: "data:text/html,<!DOCTYPE html><body style='margin:0'><div style='height:70000px'></div>",
            wait: "complete"
          })
          const cases: ReadonlyArray<readonly [string, object]> = [
            ["Nope.nothing", {}],
            ["browsingContext.reload", { context, ignoreCache: true }],
            ["browsingContext.navigate", { context, url: "nosuchscheme:x" }],
            ["browsingContext.captureScreenshot", { context, origin: "document" }],
            ["browsingContext.navigate", { context }],
            ["browsingContext.navigate", { context: "nope", url: "about:blank" }],
            ["script.callFunction", {
              functionDeclaration: "(x) => x",
              target: { context },
              awaitPromise: false,
              arguments: [{ sharedId: "nope" }]
            }]
          ]
          const rows: Array<ProtocolClient.ErrorMatcher | undefined> = []
          for (const [method, params] of cases) {
            const reply = yield* call(method, params)
            assert.strictEqual(reply["type"], "error", `${method} should fail`)
            rows.push(ProtocolClient.match(BidiWire.errors, { code: reply["error"], message: reply["message"] }))
          }
          // Each case matches its own row, in table order, so every row is still produced by this browser
          assert.deepStrictEqual(rows, [...BidiWire.errors])
        }), timeout)

      it.effect("decodes a navigationStarted without a url (the second correction)", () =>
        Effect.gen(function*() {
          const fs = yield* FileSystem.FileSystem
          const directory = yield* fs.makeTempDirectoryScoped({ prefix: "strider-test-" })
          yield* fs.writeFileString(
            `${directory}/page.html`,
            `<title>leave</title><script>addEventListener("beforeunload", (e) => { e.preventDefault(); e.returnValue = "" })</script>`
          )
          const { transport: launched } = yield* FirefoxLauncher.launch({ executablePath: executable })
          const transport = record(launched, BidiWire.wire, fixtures.bidi)
          const bidi = yield* BidiConnection.make(transport)
          const on = Protocol.on(bidi.session)
          yield* Session.new_({ capabilities: { alwaysMatch: { unhandledPromptBehavior: { default: "ignore" } } } })
            .pipe(on)
          yield* Session.subscribe({ events: ["browsingContext"] }).pipe(on)
          const { context } = yield* BrowsingContext.create({ type: "tab" }).pipe(on)
          yield* BrowsingContext.navigate({ context, url: `file://${directory}/page.html`, wait: "complete" }).pipe(on)
          yield* Script.evaluate({ expression: "1", target: { context }, awaitPromise: false, userActivation: true })
            .pipe(on)
          const started = yield* bidi.session.subscribe(BrowsingContext.navigationStarted)
          const opened = yield* bidi.session.subscribe(BrowsingContext.userPromptOpened)
          yield* BrowsingContext.close({ context, promptUnload: true }).pipe(on, Effect.forkScoped)
          const prompt = yield* Stream.runHead(opened)
          if (prompt._tag === "None") return
          yield* BrowsingContext.handleUserPrompt({ context, accept: false }).pipe(on)
          // Whether or not it carries a url, it decodes
          const event = yield* started.pipe(Stream.take(1), Stream.runCollect, Effect.timeoutOption("2 seconds"))
          if (event._tag === "Some") assert.strictEqual(event.value[0]?.context, context)
        }), timeout)

      it.effect(
        "renders WebGL/WebGL2 with Mesa llvmpipe in headless Firefox under Xvfb and matches a green div screenshot",
        () =>
          Effect.gen(function*() {
            yield* useXvfb()
            yield* Effect.gen(function*() {
              const page = yield* StriderBrowser.newPage()
              yield* page.goto(
                `data:text/html,${
                  encodeURIComponent(
                    `<!DOCTYPE html><body style="margin:0"><canvas id="gl" width="64" height="64" style="display:block"></canvas><canvas id="gl2" width="64" height="64" style="display:block"></canvas><div id="ref" style="width:64px;height:64px;background:rgb(0,255,0)"></div></body>`
                  )
                }`,
                { waitUntil: "load" }
              )
              const info = yield* page.evaluate(() => {
                const c1 = document.getElementById("gl") as HTMLCanvasElement
                const c2 = document.getElementById("gl2") as HTMLCanvasElement
                const gl = c1.getContext("webgl", { preserveDrawingBuffer: true })
                const gl2 = c2.getContext("webgl2", { preserveDrawingBuffer: true })
                if (gl !== null) {
                  gl.clearColor(0, 1, 0, 1)
                  gl.clear(gl.COLOR_BUFFER_BIT)
                }
                if (gl2 !== null) {
                  gl2.clearColor(0, 1, 0, 1)
                  gl2.clear(gl2.COLOR_BUFFER_BIT)
                }
                const debug1 = gl?.getExtension("WEBGL_debug_renderer_info")
                const debug2 = gl2?.getExtension("WEBGL_debug_renderer_info")
                return {
                  hasWebGL: gl !== null,
                  hasWebGL2: gl2 !== null,
                  renderer1: gl !== null && debug1 != null
                    ? String(gl.getParameter(debug1.UNMASKED_RENDERER_WEBGL))
                    : gl === null
                    ? null
                    : String(gl.getParameter(gl.RENDERER)),
                  vendor1: gl !== null && debug1 != null
                    ? String(gl.getParameter(debug1.UNMASKED_VENDOR_WEBGL))
                    : gl === null
                    ? null
                    : String(gl.getParameter(gl.VENDOR)),
                  renderer2: gl2 !== null && debug2 != null
                    ? String(gl2.getParameter(debug2.UNMASKED_RENDERER_WEBGL))
                    : gl2 === null
                    ? null
                    : String(gl2.getParameter(gl2.RENDERER)),
                  vendor2: gl2 !== null && debug2 != null
                    ? String(gl2.getParameter(debug2.UNMASKED_VENDOR_WEBGL))
                    : gl2 === null
                    ? null
                    : String(gl2.getParameter(gl2.VENDOR))
                }
              })
              assert.isTrue(info.hasWebGL, `WebGL unavailable: ${JSON.stringify(info)}`)
              assert.isTrue(info.hasWebGL2, `WebGL2 unavailable: ${JSON.stringify(info)}`)
              assert.match(info.renderer1 ?? "", /llvmpipe/i, JSON.stringify(info))
              assert.match(info.vendor1 ?? "", /Mesa/i, JSON.stringify(info))
              assert.match(info.renderer2 ?? "", /llvmpipe/i, JSON.stringify(info))
              assert.match(info.vendor2 ?? "", /Mesa/i, JSON.stringify(info))
              const canvasPng = yield* page.screenshot({ area: { element: page.locator("#gl") } })
              const divPng = yield* page.screenshot({ area: { element: page.locator("#ref") } })
              assert.deepStrictEqual([...canvasPng.subarray(1, 4)], [0x50, 0x4e, 0x47])
              assert.isTrue(
                Buffer.from(canvasPng).equals(Buffer.from(divPng)),
                "WebGL canvas screenshot should match green div"
              )
            }).pipe(Effect.provide(Firefox.layer({ executablePath: executable })))
          }).pipe(Effect.scoped),
        timeout
      )
    }
  )
})
