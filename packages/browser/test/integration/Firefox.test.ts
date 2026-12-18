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
            // A browsingContext.getTree sent on the adapter's own connection, whose reply the adapter never sees
            const treeId = 2_000_000_000
            const tree = yield* Deferred.make<ReadonlyArray<{ userContext: string; url: string }>>()
            let send!: (message: string) => Effect.Effect<void, unknown>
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
                    Effect.gen(function*() {
                      const wire = JSON.parse(message)
                      if (wire.id === treeId) yield* Deferred.succeed(tree, wire.result.contexts)
                      else if (wire.method === "browsingContext.contextCreated" && wire.params.parent == null) {
                        created.push(wire.params)
                      }
                    })
                  ),
                  Stream.filter((message) => JSON.parse(message).id !== treeId)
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
              // Firefox preloads about:newtab into a browser of each visible window, outside its tabs, 0.1 to 2 s
              // after the window appears; getTree lists only the tabs
              yield* Effect.sleep("4 seconds")
              yield* send(JSON.stringify({ id: treeId, method: "browsingContext.getTree", params: { maxDepth: 0 } }))
              const tabs = (yield* Deferred.await(tree)).filter((each) => each.userContext === "default")
                .map((each) => each.url).sort()
              const pages = yield* Effect.forEach(yield* browser.defaultContext.pages, (each) => each.url)
              const announced = JSON.stringify(created, null, 2)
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
            const replies = new Map<number, Deferred.Deferred<any>>()
            let nextId = 2_000_000_000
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
                      if (reply !== undefined) return Deferred.succeed(reply, wire.result ?? wire)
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
                  Stream.filter((message) => !replies.has(JSON.parse(message).id))
                )
              }, { sink, ownership: "launched", allowSystemAccess: true })
            }))
            yield* Effect.gen(function*() {
              const browser = yield* StriderBrowser.Browser
              const context = yield* browser.defaultContext.control
              yield* context.newPage
              // The preload of the new tab's window
              yield* Effect.sleep("4 seconds")
              const tab = created.at(-2)
              const preload = created.at(-1)
              // Announced at about:newtab, or at about:blank when its navigation started first
              assert(tab !== undefined && preload !== undefined, JSON.stringify(created))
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
              yield* Effect.sleep("2 seconds")
              const tree = (yield* call("browsingContext.getTree", { maxDepth: 0 })).contexts
              const swap = JSON.stringify({ swapAt, opened, tree, events }, null, 2)
              // The tab keeps the preload's context, which Firefox announces nothing more of
              assert(opened.type === "success", swap)
              const { before, selected } = JSON.parse(opened.result.value)
              assert.strictEqual(selected, before, swap)
              assert.strictEqual(before, preload.context, swap)
              const tabs = tree.filter((each: { userContext: string }) => each.userContext === "default")
                .map((each: { url: string }) => each.url).sort()
              assert.include(tabs, "about:newtab", swap)
              const pages = yield* Effect.forEach(yield* browser.defaultContext.pages, (each) => each.url)
              assert.deepStrictEqual(pages.map(String).sort(), tabs, swap)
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
    }
  )
})
