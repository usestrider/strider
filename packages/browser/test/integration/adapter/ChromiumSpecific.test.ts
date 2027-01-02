/**
 * What only the CDP adapter and the Chromium launcher do: crashes, attaching to a browser someone else owns,
 * and the launcher's failures.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { assert, describe, layer } from "@effect/vitest"
import {
  Browser,
  BrowserWorker,
  ConsoleMessage,
  Deadline,
  Dialog,
  Expect,
  Har,
  Ledger,
  Popup,
  Route,
  Trace,
  UncaughtException
} from "@usestrider/browser"
import * as BrowserCdp from "@usestrider/browser/cdp/Browser"
import * as Debugger from "@usestrider/browser/cdp/Debugger"
import * as Page from "@usestrider/browser/cdp/Page"
import * as Runtime from "@usestrider/browser/cdp/Runtime"
import * as Target from "@usestrider/browser/cdp/Target"
import { Chromium } from "@usestrider/browser/chromium"
import { CdpConnection, Protocol, Transport } from "@usestrider/browser/protocol"
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Queue from "effect/Queue"
import * as Schedule from "effect/Schedule"
import * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import * as SubscriptionRef from "effect/SubscriptionRef"
import type * as Adapter from "../../../src/internal/adapter.ts"
import * as BrowserImpl from "../../../src/internal/browser.ts"
import * as BrowserClock from "../../../src/internal/browserClock.ts"
import * as CdpAdapter from "../../../src/internal/cdpAdapter.ts"
import * as ChromiumLauncher from "../../../src/internal/chromiumLauncher.ts"
import * as DevToolsActivePort from "../../../src/internal/devToolsActivePort.ts"
import type * as Launch from "../../../src/internal/launch.ts"
import { LocatorImpl } from "../../../src/internal/locator.ts"
import * as L1Target from "../../../src/Target.ts"
import { assertPinned, chromium } from "../browsers.ts"
import { useXvfb } from "../stockWebKit.ts"
import { json, makeRecorder, site } from "./harness.ts"

const executable = chromium.executable
const timeout = 60_000
// Blink requires the button to be held for 150 ms before moving selected text on macOS.
const holdForSelectedTextDrag = process.platform === "darwin" ? BrowserClock.sleep(200) : Effect.void

describe("Chromium adapter, CDP only", () => {
  layer(Layer.mergeAll(NodeServices.layer, NodeSocket.layerWebSocketConstructor), { excludeTestServices: true })(
    (it) => {
      it.effect(
        "reads an outer first-letter transform through a plain heading in forced colors",
        () =>
          Effect.gen(function*() {
            const page = yield* Browser.newPage()
            yield* page.setContent(
              "<style>div::first-letter { text-transform: uppercase }</style><div><h2>hello</h2></div>"
            )
            assert.strictEqual(yield* page.getByRole("heading", { name: "Hello", exact: true }).count, 1)
          }).pipe(
            Effect.provide(Chromium.layer({ executablePath: executable, args: ["--force-high-contrast"] }))
          ),
        timeout
      )

      it.effect("resumes a noopener popup while its context records response bodies", () =>
        Effect.gen(function*() {
          const { crossSite, origin } = yield* site
          const page = yield* Browser.newPage()
          const url = `${crossSite}/coop`
          const html = `<button onclick="window.open('${url}', '_blank', 'noopener')">Open</button>`
          yield* page.goto(`${origin}/fixture?html=${encodeURIComponent(html)}`)
          yield* Har.record(page.context, { content: "embed" })
          const next = yield* Popup.next(page)
          yield* page.getByText("Open").click()
          const popup = yield* next
          yield* popup.url.waitFor((current) => current === url)
        }).pipe(Deadline.within("5 seconds"), Effect.provide(Chromium.layer({ executablePath: executable }))), timeout)

      it.effect("captures a page with an open alert in a cross-site frame", () =>
        Effect.gen(function*() {
          const { crossSite, origin } = yield* site
          const fixtureUrl = (origin: string, html: string) => `${origin}/fixture?html=${encodeURIComponent(html)}`
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* Browser.newPage({ dialogs: "leaveOpen" })
            yield* page.goto(
              fixtureUrl(origin, `<iframe id="frame" src="${fixtureUrl(crossSite, "<p>inner</p>")}"></iframe>`),
              { waitUntil: "load" }
            )
            const release = yield* Deferred.make<void>()
            yield* Dialog.handle(
              page,
              (dialog) => Deferred.await(release).pipe(Effect.andThen(Dialog.dismissAll(dialog)))
            )
            const frame = yield* page.frame(page.locator("#frame")).resolve
            const next = yield* Dialog.next(page)
            yield* frame.evaluateInMainWorld(() => alert("capture")).pipe(Effect.exit, Effect.forkScoped)
            yield* next
            const png = yield* page.screenshot({ caret: "initial" }).pipe(
              Deadline.within("5 seconds"),
              Effect.ensuring(Deferred.succeed(release, undefined))
            )
            assert.isAbove(png.length, 0)
          }))
        }).pipe(Effect.provide(Chromium.layer({ executablePath: executable }))), timeout)

      it.effect("captures while a cross-site frame navigates during the capture", () =>
        Effect.gen(function*() {
          const served = yield* site
          const capturing = yield* Deferred.make<void>()
          const backend = BrowserImpl.layer(Effect.fnUntraced(function*(sink) {
            const { transport } = yield* ChromiumLauncher.launch({ startupWindow: true, executablePath: executable })
            return yield* CdpAdapter.connect(
              {
                ...transport,
                send: Effect.fnUntraced(function*(message: string) {
                  const wire = JSON.parse(message)
                  yield* transport.send(message)
                  if (wire.method === "Page.captureScreenshot") {
                    yield* Deferred.succeed(capturing, undefined)
                  }
                })
              },
              { sink, ownership: "launched" }
            )
          }))
          yield* Effect.gen(function*() {
            const page = yield* Browser.newPage()
            const fixture = (origin: string, html: string) => `${origin}/fixture?html=${encodeURIComponent(html)}`
            yield* page.goto(
              fixture(served.origin, `<iframe src="${fixture(served.crossSite, "<p>before</p>")}"></iframe>`),
              { waitUntil: "load" }
            )
            const capture = yield* page.screenshot({ caret: "initial" }).pipe(
              Deadline.within("5 seconds"),
              Effect.forkScoped
            )
            yield* Deferred.await(capturing)
            yield* page.evaluateInMainWorld((url: string) => {
              document.querySelector("iframe")!.src = url
            }, fixture(served.crossSite, "<p>after</p>"))
            const png = yield* Fiber.join(capture)
            assert.isAbove(png.length, 0)
          }).pipe(Effect.provide(backend))
        }), timeout)

      it.effect(
        "refuses an already-running profile without attaching to its endpoint",
        () =>
          Effect.gen(function*() {
            const fs = yield* FileSystem.FileSystem
            const directory = yield* fs.makeTempDirectoryScoped({ prefix: "strider-locked-profile-" })
            yield* fs.writeFileString(`${directory}/caller-owned`, "keep")
            const { transport } = yield* ChromiumLauncher.launchWithPort({
              startupWindow: true,
              executablePath: executable,
              userDataDir: directory
            })
            const cdp = yield* CdpConnection.make(transport)
            const previous = yield* fs.readFileString(`${directory}/DevToolsActivePort`)
            const failure = yield* ChromiumLauncher.launchWithPort({
              startupWindow: true,
              executablePath: executable,
              userDataDir: directory,
              timeout: "3 seconds"
            }).pipe(Effect.scoped, Effect.flip)
            assert(!Deadline.isTimeout(failure) && failure.reason._tag === "ProcessExited", String(failure))
            assert.strictEqual(yield* fs.readFileString(`${directory}/DevToolsActivePort`), previous)
            assert.strictEqual(yield* fs.readFileString(`${directory}/caller-owned`), "keep")
            const version = yield* BrowserCdp.getVersion().pipe(Protocol.on(cdp.browser))
            assertPinned("Chromium", version.product.split("/")[1]!, chromium.version)
          }),
        timeout
      )

      it.effect(
        "reports ProcessExited with stderr when Chromium exits before the pipe handshake",
        () =>
          Effect.gen(function*() {
            const fs = yield* FileSystem.FileSystem
            // 1. An immediately-exiting executable
            const badDir = yield* fs.makeTempDirectoryScoped({ prefix: "strider-bad-chromium-" })
            const badExecutable = `${badDir}/chromium`
            yield* fs.writeFileString(badExecutable, "#!/bin/sh\necho \"bad chromium executable\" >&2\nexit 17\n")
            yield* fs.chmod(badExecutable, 0o755)
            const bad = yield* Layer.build(Chromium.layer({ executablePath: badExecutable })).pipe(
              Effect.scoped,
              Effect.flip
            )

            // 2. Real Chromium launched on a locked userDataDir
            const lockedDir = yield* fs.makeTempDirectoryScoped({ prefix: "strider-locked-profile-pipe-" })
            const locked = yield* Effect.scoped(
              Effect.gen(function*() {
                const browser = yield* Browser.Browser
                assertPinned("Chromium", browser.info.version, chromium.version)
                return yield* Layer.build(
                  Chromium.layer({ executablePath: executable, userDataDir: lockedDir })
                ).pipe(Effect.scoped, Effect.flip)
              }).pipe(Effect.provide(Chromium.layer({ executablePath: executable, userDataDir: lockedDir })))
            )

            // 3. Real Chromium launched on a read-only userDataDir
            const readOnlyDir = yield* fs.makeTempDirectoryScoped({ prefix: "strider-readonly-profile-" })
            yield* fs.chmod(readOnlyDir, 0o555)
            const readOnly = yield* Layer.build(
              Chromium.layer({ executablePath: executable, userDataDir: readOnlyDir })
            ).pipe(
              Effect.scoped,
              Effect.flip,
              Effect.ensuring(fs.chmod(readOnlyDir, 0o755).pipe(Effect.ignore))
            )

            const summary = [
              `bad: ${String(bad)}`,
              `locked: ${String(locked)}`,
              `readOnly: ${String(readOnly)}`
            ].join("\n")
            assert(bad._tag === "BrowserError" && bad.reason._tag === "ProcessExited", summary)
            assert.deepStrictEqual(bad.reason.code, Option.some(17))
            assert.include(bad.reason.stderrTail, "bad chromium executable")
            assert(locked._tag === "BrowserError" && locked.reason._tag === "ProcessExited", summary)
            assert(Option.isSome(locked.reason.code))
            assert.notStrictEqual(locked.reason.code.value, 0)
            assert.isAbove(locked.reason.stderrTail.trim().length, 0)
            assert(readOnly._tag === "BrowserError" && readOnly.reason._tag === "ProcessExited", summary)
            assert(Option.isSome(readOnly.reason.code))
            assert.notStrictEqual(readOnly.reason.code.value, 0)
            assert.isAbove(readOnly.reason.stderrTail.trim().length, 0)
          }),
        timeout
      )

      it.effect(
        "relaunches a caller-owned profile repeatedly over the debugging port",
        () =>
          Effect.gen(function*() {
            const fs = yield* FileSystem.FileSystem
            const directory = yield* fs.makeTempDirectoryScoped({ prefix: "strider-port-relaunch-" })
            yield* fs.writeFileString(`${directory}/caller-owned`, "keep")
            const failures: Array<unknown> = []
            for (let round = 0; round < 10; round++) {
              const result = yield* Effect.scoped(Effect.gen(function*() {
                const { transport } = yield* ChromiumLauncher.launchWithPort({
                  startupWindow: true,
                  executablePath: executable,
                  userDataDir: directory
                })
                const cdp = yield* CdpConnection.make(transport)
                const version = yield* BrowserCdp.getVersion().pipe(Protocol.on(cdp.browser))
                assertPinned("Chromium", version.product.split("/")[1]!, chromium.version)
              })).pipe(Effect.exit)
              assert.strictEqual(yield* fs.readFileString(`${directory}/caller-owned`), "keep")
              if (result._tag === "Failure") {
                failures.push(result.cause)
                yield* Effect.log(`port relaunch round ${round}`, result.cause)
              }
            }
            yield* Effect.log(`port relaunch failures: ${failures.length}/10; caller marker survived 10/10`)
            assert.deepStrictEqual(failures, [])
          }),
        timeout
      )

      it.effect(
        "evaluates: a by-value argument keeps an own __proto__ key as data at every depth",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const facts = makeRecorder()
            const { transport } = yield* ChromiumLauncher.launch({ startupWindow: true, executablePath: executable })
            const adapter = yield* CdpAdapter.connect(transport, { sink: facts.sink, ownership: "launched" })
            assertPinned("Chromium", adapter.info.version, chromium.version)
            const page = yield* adapter.createPage(adapter.defaultContext)
            const navigation = yield* adapter.navigate(page, `${served.origin}/form`, {
              referrer: Option.none(),
              referrerPolicy: Option.none()
            })
            const ended = yield* facts.when("NavigationEnded", (fact) => fact.navigation === navigation)
            assert(ended.outcome._tag === "Committed")
            const realm = yield* adapter.realm(ended.outcome.document, { _tag: "Main" })
            const data: Adapter.RemoteValue = {
              type: "object",
              value: [["__proto__", { type: "object", value: [["polluted", { type: "boolean", value: true }]] }]]
            }
            // CDP parses value arguments as literals: this JSON key requires reconstruction even without tagged values.
            for (
              const [value, select] of [
                [data, "value"],
                [{ type: "object", value: [["nested", data]] }, "value.nested"],
                [{ type: "array", value: [{ type: "object", value: [["nested", data]] }] }, "value[0].nested"]
              ] as const
            ) {
              const result = yield* adapter.evaluate(realm, {
                functionDeclaration:
                  `(value) => { const data = ${select}; return [Object.prototype.hasOwnProperty.call(data, '__proto__'), Object.getPrototypeOf(data) === Object.prototype, 'polluted' in data] }`,
                arguments: [{ _tag: "Value", value }],
                awaitPromise: false,
                result: "value",
                userActivation: false
              })
              assert(result._tag === "Value", `evaluation threw: ${result._tag === "Exception" ? result.text : ""}`)
              assert.deepStrictEqual(json(result.value), [true, true, false])
            }
          }),
        timeout
      )

      it.effect(
        "connects Chromium with no startup page",
        () =>
          Effect.gen(function*() {
            const { transport } = yield* ChromiumLauncher.launch({
              startupWindow: false,
              executablePath: executable
            })
            const cdp = yield* CdpConnection.make(transport)
            const { targetInfos } = yield* Target.getTargets({}).pipe(Protocol.on(cdp.browser))
            assert.deepStrictEqual(targetInfos.filter((target) => target.type === "page"), [])
          }),
        timeout
      )

      for (const debugging of ["pipe", "port"] as const) {
        for (const headless of [true, false]) {
          for (const createPage of [false, true]) {
            it.effect(
              `cleans up windowless ${debugging} Chromium ${headless ? "headless" : "headed"} ${
                createPage ? "after the last page" : "before any page"
              }`,
              () =>
                Effect.gen(function*() {
                  if (!headless && process.platform === "linux") yield* useXvfb()
                  const fs = yield* FileSystem.FileSystem
                  const items = new Set<string>()
                  const result = yield* Effect.scoped(
                    Effect.gen(function*() {
                      const launched =
                        yield* (debugging === "pipe" ? ChromiumLauncher.launch : ChromiumLauncher.launchWithPort)({
                          startupWindow: false,
                          executablePath: executable,
                          headless
                        })
                      const cdp = yield* CdpConnection.make(launched.transport)
                      const version = yield* BrowserCdp.getVersion().pipe(Protocol.on(cdp.browser))
                      assertPinned("Chromium", version.product.split("/")[1]!, chromium.version)
                      const targets = () =>
                        Target.getTargets({}).pipe(
                          Protocol.on(cdp.browser),
                          Effect.map((reply) => reply.targetInfos.filter((target) => target.type === "page"))
                        )
                      assert.deepStrictEqual(yield* targets(), [])
                      if (createPage) {
                        const { targetId } = yield* Target.createTarget({ url: "about:blank", newWindow: true }).pipe(
                          Protocol.on(cdp.browser)
                        )
                        assert.lengthOf(yield* targets(), 1)
                        yield* Target.setDiscoverTargets({ discover: true }).pipe(Protocol.on(cdp.browser))
                        const destroyed = yield* cdp.browser.subscribe(Target.targetDestroyed)
                        const ended = yield* destroyed.pipe(
                          Stream.filter((event) => event.targetId === targetId),
                          Stream.runHead,
                          Effect.forkChild
                        )
                        yield* Target.closeTarget({ targetId }).pipe(Protocol.on(cdp.browser))
                        yield* Fiber.join(ended)
                        assert.deepStrictEqual(yield* targets(), [])
                      }
                      assert.isTrue(yield* launched.launched.handle.isRunning)
                      assert.isTrue(yield* fs.exists(launched.launched.userDataDir))
                      assert.include(launched.launched.args, "--no-startup-window")
                      return launched
                    }).pipe(Effect.provideService(Ledger.CurrentLedger, {
                      add: (item) =>
                        Effect.sync(() => {
                          items.add(JSON.stringify(item))
                        }),
                      remove: (item) =>
                        Effect.sync(() => {
                          items.delete(JSON.stringify(item))
                        })
                    }))
                  )
                  assert.isFalse(yield* result.launched.handle.isRunning)
                  assert.isFalse(yield* fs.exists(result.launched.userDataDir))
                  yield* result.transport.closed
                  assert.strictEqual(items.size, 0)
                }),
              timeout
            )
          }
        }
      }

      for (const debugging of ["pipe", "port"] as const) {
        it.effect(
          `configures the first isolated page with a windowless ${debugging} browser`,
          () =>
            Effect.gen(function*() {
              const served = yield* site
              const backend = BrowserImpl.layer(Effect.fnUntraced(function*(sink) {
                const { transport } =
                  yield* (debugging === "pipe" ? ChromiumLauncher.launch : ChromiumLauncher.launchWithPort)({
                    startupWindow: false,
                    executablePath: executable
                  })
                return yield* CdpAdapter.connect(transport, { sink, ownership: "launched" })
              }))
              yield* Effect.gen(function*() {
                const browser = yield* Browser.Browser
                assert.deepStrictEqual(yield* browser.defaultContext.pages, [])
                assert.deepStrictEqual(yield* browser.pages, [])
                yield* Effect.scoped(Effect.gen(function*() {
                  const page = yield* Browser.newPage({ emulation: { viewport: { width: 640, height: 480 } } })
                  assert.deepStrictEqual(
                    yield* page.evaluateInMainWorld(() => [document.URL, innerWidth, innerHeight, devicePixelRatio]),
                    ["about:blank", 640, 480, 1]
                  )
                  assert.deepStrictEqual(yield* browser.defaultContext.pages, [])
                }))
                yield* Effect.scoped(Effect.gen(function*() {
                  const context = yield* browser.newContext()
                  yield* context.addInitScript(() => {
                    Object.defineProperty(globalThis, "fromInit", { value: "ready" })
                  })
                  const page = yield* context.newPage
                  yield* page.goto(`${served.origin}/init`, { waitUntil: "load" })
                  assert.strictEqual(
                    yield* page.evaluateInMainWorld(() => Reflect.get(globalThis, "seenByAuthor")),
                    "string"
                  )
                }))
                assert.deepStrictEqual(yield* browser.pages, [])
              }).pipe(Effect.provide(backend))
            }),
          timeout
        )
      }

      it.effect(
        "persists immediate localStorage writes in a supplied profile when the browser layer closes before the page scope",
        () =>
          Effect.gen(function*() {
            const fs = yield* FileSystem.FileSystem
            const served = yield* site
            const directory = yield* fs.makeTempDirectoryScoped({ prefix: "strider-profile-storage-test-" })
            // Keep the page alive until the browser layer shuts down; closing it first can flush storage.
            for (const round of [0, 1]) {
              yield* Effect.scoped(
                Effect.gen(function*() {
                  const browser = yield* Browser.Browser
                  assertPinned("Chromium", browser.info.version, chromium.version)
                  const context = yield* browser.defaultContext.control
                  const page = yield* context.newPage
                  yield* page.goto(`${served.origin}/hello`, { waitUntil: "load" })
                  if (round === 0) {
                    yield* page.evaluateInMainWorld(() => localStorage.setItem("scope-shutdown", "kept"))
                  } else {
                    assert.strictEqual(
                      yield* page.evaluateInMainWorld(() => localStorage.getItem("scope-shutdown")),
                      "kept"
                    )
                  }
                }).pipe(Effect.provide(Chromium.layer({ executablePath: executable, userDataDir: directory })))
              )
              assert.isTrue(yield* fs.exists(directory))
            }
          }),
        timeout
      )

      for (const candidate of [false, true]) {
        it.effect(
          `reads persisted storage and preserves a supplied profile on ${candidate ? "windowless" : "ordinary"} launch`,
          () =>
            Effect.gen(function*() {
              const fs = yield* FileSystem.FileSystem
              const served = yield* site
              const directory = yield* fs.makeTempDirectoryScoped({ prefix: "strider-persistent-test-" })
              yield* fs.writeFileString(`${directory}/caller-owned`, "keep")
              for (const round of [0, 1]) {
                let gracefulClose: Effect.Effect<unknown, unknown> = Effect.void
                let child: Launch.Launched | undefined
                const backend = BrowserImpl.layer(Effect.fnUntraced(function*(sink) {
                  const { launched, transport } =
                    yield* (round === 0 ? ChromiumLauncher.launchWithPort : ChromiumLauncher.launch)({
                      startupWindow: !candidate,
                      executablePath: executable,
                      userDataDir: directory
                    })
                  child = launched
                  if (round === 0) {
                    const { port, browserPath } = yield* DevToolsActivePort.read(directory)
                    const peer = yield* CdpConnection.make(
                      yield* Transport.webSocket(`ws://127.0.0.1:${port}${browserPath}`)
                    )
                    gracefulClose = BrowserCdp.close().pipe(Protocol.on(peer.browser), Effect.ignore)
                  }
                  return yield* CdpAdapter.connect(transport, { sink, ownership: "launched" })
                }))
                yield* Effect.scoped(
                  Effect.gen(function*() {
                    const browser = yield* Browser.Browser
                    assert.lengthOf(yield* browser.defaultContext.pages, candidate ? 0 : 1)
                    const context = yield* browser.defaultContext.control
                    const page = yield* context.newPage
                    yield* page.goto(`${served.origin}/hello`, { waitUntil: "load" })
                    if (round === 0) {
                      yield* page.evaluateInMainWorld(() => localStorage.setItem("windowless", "kept"))
                      // These raw-launcher controls seed with explicit graceful close; unlike Chromium.layer,
                      // raw launcher scope release still terminates by signal on either launch mode.
                      yield* gracefulClose
                      yield* child!.handle.exitCode
                    } else {
                      assert.strictEqual(
                        yield* page.evaluateInMainWorld(() => localStorage.getItem("windowless")),
                        "kept"
                      )
                    }
                  }).pipe(Effect.provide(backend))
                )
                assert.isDefined(child)
                assert.isFalse(yield* child!.handle.isRunning)
                assert.strictEqual(yield* fs.readFileString(`${directory}/caller-owned`), "keep")
              }
            }),
          timeout
        )
      }

      it.effect(
        "keeps a supplied profile's session cookie when the default context's last opened page closes",
        () =>
          Effect.gen(function*() {
            const fs = yield* FileSystem.FileSystem
            const served = yield* site
            const directory = yield* fs.makeTempDirectoryScoped({ prefix: "strider-session-cookie-test-" })
            const backend = BrowserImpl.layer(Effect.fnUntraced(function*(sink) {
              const { transport } = yield* ChromiumLauncher.launch({
                startupWindow: true,
                executablePath: executable,
                userDataDir: directory
              })
              return yield* CdpAdapter.connect(transport, { sink, ownership: "launched" })
            }))
            yield* Effect.scoped(
              Effect.gen(function*() {
                const browser = yield* Browser.Browser
                const context = yield* browser.defaultContext.control
                yield* context.cookies.set({
                  name: "session",
                  value: "1",
                  scope: { url: served.origin }
                })
                const opened = yield* context.newPage
                yield* opened.close()
                const page = yield* context.newPage
                yield* page.goto(`${served.origin}/hello`, { waitUntil: "load" })
                assert.strictEqual(yield* page.evaluateInMainWorld(() => document.cookie), "session=1")
              }).pipe(Effect.provide(backend))
            )
          }),
        timeout
      )

      it.effect(
        "attributes a route-fulfilled redirect to the route and its final response to the network",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const facts = makeRecorder()
            const { transport } = yield* ChromiumLauncher.launch({ startupWindow: true, executablePath: executable })
            const adapter = yield* CdpAdapter.connect(transport, { sink: facts.sink, ownership: "launched" })
            assertPinned("Chromium", adapter.info.version, chromium.version)
            const page = yield* adapter.createPage(adapter.defaultContext)
            const navigation = yield* adapter.navigate(page, `${served.origin}/hello`, {
              referrer: Option.none(),
              referrerPolicy: Option.none()
            })
            const ended = yield* facts.when("NavigationEnded", (fact) => fact.navigation === navigation)
            assert(ended.outcome._tag === "Committed")
            const realm = yield* adapter.realm(ended.outcome.document, { _tag: "Main" })
            const start = `${served.origin}/r-start`
            const end = `${served.origin}/json`
            yield* adapter.declare(
              { _tag: "UserContext", context: adapter.defaultContext },
              { _tag: "Intercept", patterns: [start], phases: ["request"] }
            )
            const fetched = yield* adapter.evaluate(realm, {
              functionDeclaration: "() => fetch('/r-start').then((response) => response.text())",
              arguments: [],
              awaitPromise: true,
              result: "value",
              userActivation: false
            }).pipe(Effect.forkChild)
            const paused = yield* facts.when(
              "ObligationOpened",
              (fact) => fact.subject._tag === "PausedRequest" && fact.subject.request.url === start
            )
            yield* adapter.resolve(paused.obligation, {
              _tag: "Fulfill",
              status: 302,
              headers: { location: end },
              body: new Uint8Array()
            })
            const redirected = yield* facts.when("ResponseReceived", (fact) => fact.response.url === start)
            const landed = yield* facts.when("ResponseReceived", (fact) => fact.response.url === end)
            assert.deepStrictEqual(
              [redirected, landed].map(({ response }) => [response.url, response.status, response.servedBy]),
              [[start, 302, "route"], [end, 200, "network"]]
            )
            assert.notStrictEqual(redirected.response.hop, landed.response.hop)
            const result = yield* Fiber.join(fetched)
            assert(result._tag === "Value")
            assert.deepStrictEqual(result.value, { type: "string", value: "{\"hello\":\"world\"}" })
            assert.isFalse(served.served.some((request) => request.path === "/r-start"))
            assert.isTrue(served.served.some((request) => request.path === "/json"))
          }),
        timeout
      )

      // A Chromium layer that logs, in order, each message sent and received with its session.
      const loggedBackend = (log: Array<{ readonly sent: boolean; readonly wire: any }>) =>
        BrowserImpl.layer(Effect.fnUntraced(function*(sink) {
          const { transport } = yield* ChromiumLauncher.launch({ startupWindow: true, executablePath: executable })
          return yield* CdpAdapter.connect(
            {
              ...transport,
              send: (message: string) =>
                Effect.suspend(() => {
                  log.push({ sent: true, wire: JSON.parse(message) })
                  return transport.send(message)
                }),
              messages: transport.messages.pipe(Stream.map((message) => {
                log.push({ sent: false, wire: JSON.parse(message) })
                return message
              }))
            },
            { sink, ownership: "launched" }
          )
        }))

      for (const mode of ["debugger", "busy loop"] as const) {
        it.effect(
          `delivers an uncaught exception while the page is stopped by a ${mode}`,
          () =>
            Effect.gen(function*() {
              const served = yield* site
              const facts = makeRecorder()
              const { launched, transport } = yield* ChromiumLauncher.launchWithPort({
                startupWindow: true,
                executablePath: executable
              })
              const adapter = yield* CdpAdapter.connect(transport, { sink: facts.sink, ownership: "launched" })
              const { port, browserPath } = yield* DevToolsActivePort.read(launched.userDataDir)
              const other = yield* CdpConnection.make(
                yield* Transport.webSocket(`ws://127.0.0.1:${port}${browserPath}`)
              )
              const before = new Set(
                (yield* Target.getTargets({}).pipe(Protocol.on(other.browser))).targetInfos.map((t) => t.targetId)
              )
              const page = yield* adapter.createPage(adapter.defaultContext)
              const target = (yield* Target.getTargets({}).pipe(Protocol.on(other.browser))).targetInfos.find((t) =>
                t.type === "page" && !before.has(t.targetId)
              )!
              const { sessionId } = yield* Target.attachToTarget({ targetId: target.targetId, flatten: true }).pipe(
                Protocol.on(other.browser)
              )
              const session = yield* other.session(sessionId)
              const stopped = yield* Deferred.make<void>()
              if (mode === "debugger") {
                const events = yield* session.subscribe(Debugger.paused)
                yield* Stream.runForEach(events, () => Deferred.succeed(stopped, undefined)).pipe(Effect.forkScoped)
                yield* Debugger.enable({}).pipe(Protocol.on(session))
              } else {
                const events = yield* session.subscribe(Runtime.consoleAPICalled)
                yield* Stream.runForEach(events, () => Deferred.succeed(stopped, undefined)).pipe(Effect.forkScoped)
                yield* Runtime.enable().pipe(Protocol.on(session))
              }
              const stop = mode === "debugger"
                ? "debugger"
                : "const end = Date.now() + 2500; while (Date.now() < end) {}"
              const html =
                `<script>throw new Error("before-stop")</script><script>console.log("after-stop-error"); ${stop}</script>`
              yield* adapter.navigate(page, `${served.origin}/fixture?html=${encodeURIComponent(html)}`, {
                referrer: Option.none(),
                referrerPolicy: Option.none()
              }).pipe(Effect.forkScoped)
              yield* Deferred.await(stopped).pipe(Effect.timeout("5 seconds"))
              const results = yield* Effect.all([
                facts.when("UncaughtException").pipe(Effect.timeout("1 second"), Effect.exit),
                facts.when("ConsoleMessage", (f) => f.message.text === "after-stop-error").pipe(
                  Effect.timeout("1 second"),
                  Effect.exit
                )
              ], { concurrency: "unbounded" }).pipe(Effect.ensuring(
                mode === "debugger"
                  ? Debugger.resume({}).pipe(Protocol.on(session), Effect.orDie, Effect.asVoid)
                  : Effect.void
              ))
              assert.deepStrictEqual(
                results.map((r) => r._tag),
                ["Success", "Success"],
                "the exception and console message must arrive before the page continues"
              )
            }),
          timeout
        )
      }

      it.effect("reads an uncaught exception without running code in the page", () =>
        Effect.gen(function*() {
          const served = yield* site
          const log: Array<{ readonly sent: boolean; readonly wire: any }> = []
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* Browser.newPage()
            const thrown = yield* UncaughtException.next(page)
            const html = `<script>const e = new Error("unread"); e.name = "Unread"; throw e</script>`
            yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent(html)}`, { waitUntil: "load" })
            const error = yield* thrown
            assert.deepStrictEqual([error.name, error.message], ["Unread", "unread"])
            const event = log.find(({ sent, wire }) =>
              !sent && wire.method === "Runtime.exceptionThrown" && wire.params.exceptionDetails.exception?.objectId
            )
            assert.isDefined(event)
            const objectId = event!.wire.params.exceptionDetails.exception.objectId
            assert.isFalse(
              log.some(({ sent, wire }) =>
                sent && wire.method === "Runtime.callFunctionOn" && wire.params.objectId === objectId
              ),
              "no code runs on the thrown error"
            )
          })).pipe(Effect.provide(loggedBackend(log)))
        }), timeout)

      it.effect(
        "reads an uncaught exception's name, message and stack across description edge cases",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const longName = `A: B${"N".repeat(200)}`
            const repeatedSuffix = `${"a".repeat(60)}${"b".repeat(49)}\n    at fake\n${"b".repeat(49)}`
            const longFrameMessage = `${"a".repeat(60)}\n    at fake\n${"b".repeat(60)}`
            const longInheritedMessage = `${"a".repeat(60)}\n    at fake\nlast`
            const stackLocation = `https://example.test/${"scripts/".repeat(10)}app.js:1:2`
            const wrappedMessage = `wrapped:\n    at ${stackLocation}`
            const longWrappedMessage = `${"a".repeat(60)}\n    at ${stackLocation}`
            // A 99-character or 100-character non-ellipsis first line cannot produce a shortened CDP message preview.
            const firstLine = "a".repeat(50) + stackLocation.slice(-49)
            const messageWithShortCandidate = `${firstLine}\n    at ${stackLocation}`
            const firstLine100 = `${"a".repeat(50)}X${stackLocation.slice(-49)}`
            const messageWithNonEllipsisCandidate = `${firstLine100}\n    at ${stackLocation}`
            const literal100Ellipsis = `${"a".repeat(50)}…${"b".repeat(49)}`
            const firstLine101 = `${"a".repeat(50)}XX${stackLocation.slice(-49)}`
            const messageWithAmbiguousCandidate = `${firstLine101}\n    at ${stackLocation}`
            const prefixEvalUrl = `https://example.test/${"scripts/".repeat(10)}prefix.js`
            const prefixTopFrame = `    at f (${prefixEvalUrl}:1:26)`
            const prefixDupMessage = `${"a".repeat(52)}${prefixTopFrame.slice(-49)}\n${prefixTopFrame}`
            const prefixTrailPad = "z".repeat(49)
            const prefixTrailMessage = `${"a".repeat(52)}${prefixTrailPad}\n${prefixTopFrame}\n${prefixTrailPad}`
            const cases: ReadonlyArray<readonly [string, string, string, boolean]> = [
              // Wire-ambiguous shortened copied-stack cases: with no own `message` preview and unmatched `callFrames`,
              // a repeated V8 location-frame line is byte-for-byte identical on the wire to a copied recursive stack,
              // so CDP splits at the first frame line.
              [
                `class E extends Error {}; E.prototype.message = ${
                  JSON.stringify(wrappedMessage)
                }; const e = new E(); e.stack = new Error(e.message).stack; throw e`,
                "E",
                "wrapped:",
                true
              ],
              [
                `class E extends Error {}; E.prototype.message = ${
                  JSON.stringify(longWrappedMessage)
                }; const e = new E(); e.stack = new Error(e.message).stack; throw e`,
                "E",
                "a".repeat(60),
                true
              ],
              [
                `class E extends Error {}; E.prototype.message = ${
                  JSON.stringify(wrappedMessage)
                }; const e = new E(); const tmp = new Error(e.message); tmp.name = ""; e.stack = tmp.stack; throw e`,
                "E",
                "wrapped:",
                true
              ],
              [
                `const e = new Error(${JSON.stringify(wrappedMessage)}); e.stack = new Error(e.message).stack; throw e`,
                "Error",
                wrappedMessage,
                true
              ],
              [
                `const e = new Error(${
                  JSON.stringify(longWrappedMessage)
                }); e.stack = new Error(e.message).stack; throw e`,
                "Error",
                longWrappedMessage,
                true
              ],
              [
                `const e = new Error(${
                  JSON.stringify(messageWithShortCandidate)
                }); e.stack = new Error(e.message).stack; throw e`,
                "Error",
                messageWithShortCandidate,
                true
              ],
              [
                `const e = new Error(${
                  JSON.stringify(messageWithNonEllipsisCandidate)
                }); e.stack = new Error(e.message).stack; throw e`,
                "Error",
                messageWithNonEllipsisCandidate,
                true
              ],
              [
                `throw new Error(${JSON.stringify(literal100Ellipsis)})`,
                "Error",
                literal100Ellipsis,
                true
              ],
              [
                `const e = new Error(${
                  JSON.stringify(messageWithAmbiguousCandidate)
                }); e.stack = new Error(e.message).stack; throw e`,
                "Error",
                firstLine101,
                true
              ],
              [
                `throw new DOMException(${JSON.stringify(wrappedMessage)}, "AbortError")`,
                "AbortError",
                wrappedMessage,
                false
              ],
              [
                `class E extends Error {}; E.prototype.message = ${JSON.stringify(wrappedMessage)}; throw new E()`,
                "E",
                wrappedMessage,
                true
              ],
              [
                `class E extends Error {}; E.prototype.message = "boom"; function leaf() { const e = new E(); const tmp = new Error("boom"); Error.captureStackTrace(tmp, leaf); e.stack = tmp.stack; throw e } function rec(n) { (n ? rec : leaf)(n - 1) } rec(1)`,
                "E",
                "boom",
                true
              ],
              [
                `class E extends Error {}
                 E.prototype.message = "boom";
                 function capture() {
                   const tmp = new Error("boom");
                   Error.captureStackTrace(tmp, capture);
                   return tmp.stack;
                 }
                 function rec(n) { return (n ? rec : capture)(n - 1) }
                 const e = new E();
                 e.stack = rec(1);
                 throw e`,
                "E",
                "boom",
                true
              ],
              [
                `const location = ${
                  JSON.stringify(stackLocation)
                }; const e = new Error("failed to load " + location); e.stack = "Error\\n    at " + location; throw e`,
                "Error",
                "failed to load " + stackLocation,
                true
              ],
              [
                `const location = ${
                  JSON.stringify(stackLocation)
                }; const e = new Error("failed to load " + location); e.stack = "Error: " + "x".repeat(60) + "\\n    at " + location; throw e`,
                "Error",
                "failed to load " + stackLocation,
                true
              ],
              [
                `const location = ${
                  JSON.stringify(stackLocation)
                }; const e = new Error("failed to load " + location); delete e.stack; e.a = 1; e.b = 2; e.c = 3; e.d = 4; e.e = 5; e.stack = "Error\\n    at " + location; throw e`,
                "Error",
                "failed to load " + stackLocation,
                true
              ],
              [
                `const e = new Error("a".repeat(60) + "\\n    at fake\\n" + "b".repeat(60)); e.stack = "Custom: trace"; throw e`,
                "Error",
                longFrameMessage,
                false
              ],
              [
                `const e = new Error("a".repeat(60) + "\\n    at fake\\n" + "b".repeat(60)); e.stack = "Error\\n    at real (a.js:1:1)"; throw e`,
                "Error",
                longFrameMessage,
                true
              ],
              [
                `class E extends Error {}; E.prototype.message = "first\\n    at fake\\nlast"; throw new E()`,
                "E",
                "first\n    at fake\nlast",
                true
              ],
              [
                `class E extends Error {}; E.prototype.message = "a".repeat(60) + "\\n    at fake\\nlast"; throw new E()`,
                "E",
                longInheritedMessage,
                true
              ],
              [
                `class E extends Error {}; E.prototype.message = "first\\n    at fake\\nlast"; const e = new E(); e.stack = "E\\n    at real (a.js:1:1)"; throw e`,
                "E",
                "first\n    at fake\nlast",
                true
              ],
              [
                `class E extends Error {}; E.prototype.message = "first\\n    at fake\\nlast"; const e = new E(); e.stack = "Custom: trace"; throw e`,
                "E",
                "first\n    at fake\nlast",
                false
              ],
              [
                `throw new DOMException("first\\n    at fake\\nlast", "AbortError")`,
                "AbortError",
                "first\n    at fake\nlast",
                false
              ],
              [
                `const e = new DOMException("first\\n    at fake\\nlast", "AbortError"); Error.captureStackTrace(e); throw e`,
                "AbortError",
                "first\n    at fake\nlast",
                true
              ],
              [
                `const e = new Error("first\\n    at fake\\nlast"); const stack = e.stack; delete e.message; delete e.stack; e.a = 1; e.b = 2; e.c = 3; e.d = 4; e.e = 5; e.message = "first\\n    at fake\\nlast"; e.stack = stack; throw e`,
                "Error",
                "first\n    at fake\nlast",
                true
              ],
              [
                `class E extends Error {}; E.prototype.message = "boom"; function leaf() { const e = new E(); Error.captureStackTrace(e, leaf); throw e } function rec(n) { (n ? rec : leaf)(n - 1) } rec(1)`,
                "E",
                "boom",
                true
              ],
              [
                `class E extends Error {}; E.prototype.message = "boom"; function leaf() { const e = new E(); Error.captureStackTrace(e, leaf); throw e } function a(n) { return (n ? b : leaf)(n) } function b(n) { return a(n - 1) } b(2)`,
                "E",
                "boom",
                true
              ],
              [
                `class E extends Error {}; E.prototype.message = "boom"; function leaf() { const e = new E(); delete e.stack; e.a = 1; e.b = 2; e.c = 3; e.d = 4; e.e = 5; Error.captureStackTrace(e, leaf); throw e } function rec(n) { (n ? rec : leaf)(n - 1) } rec(1)`,
                "E",
                "boom",
                true
              ],
              [
                `class E extends Error {}; E.prototype.message = "first\\n    at fake\\nlast"; const e = new E(); e.stack = {}; throw e`,
                "E",
                "first\n    at fake\nlast",
                false
              ],
              [
                `class E extends Error {}; E.prototype.message = "first\\n    at fake\\nlast"; const e = new E(); e.stack = null; throw e`,
                "E",
                "first\n    at fake\nlast",
                false
              ],
              [
                `class E extends Error {}; E.prototype.message = "first\\n    at fake\\nlast"; const e = new E(); e.stack = () => {}; throw e`,
                "E",
                "first\n    at fake\nlast",
                false
              ],
              [
                `class E extends Error {}; E.prototype.message = "first\\n    at fake\\nlast"; const e = new E(); Object.defineProperty(e, "stack", { get() { return "Error\\n    at getter (a.js:1:1)" } }); throw e`,
                "E",
                "first\n    at fake\nlast",
                false
              ],
              [
                `const location = ${
                  JSON.stringify(stackLocation)
                }; const e = new Error("failed to load " + location); e.stack = "Error: " + "x".repeat(60) + "\\n    at " + location + "\\n    at " + location + "\\n    at outer (a.js:1:1)"; throw e`,
                "Error",
                "failed to load " + stackLocation,
                true
              ],
              [
                `const e = new Error("wrapped:\\n    at foo (a.js:1:1)"); const stack = e.stack; delete e.message; delete e.stack; e.a = 1; e.b = 2; e.c = 3; e.d = 4; e.e = 5; e.message = "wrapped:\\n    at foo (a.js:1:1)"; e.stack = stack; throw e`,
                "Error",
                "wrapped:\n    at foo (a.js:1:1)",
                true
              ],
              [
                `class E extends Error {}; E.prototype.message = "boom"; const rec = (n) => n > 0 ? rec(n - 1) : (() => { throw new E() })(); rec(5)`,
                "E",
                "boom",
                true
              ],
              [`const e = new Error(""); e.name = "a: b"; throw e`, "a: b", "", true],
              [`const e = new Error(); e.name = "a: b"; throw e`, "a: b", "", true],
              [`const e = new Error(""); e.name = "A: B" + "N".repeat(200); throw e`, longName, "", true],
              [`class E extends Error {}; E.prototype.name = "a: b"; throw new E("")`, "a: b", "", true],
              [`const e = new Error("msg"); e.name = "a: msg"; throw e`, "a: msg", "msg", true],
              [`class E extends Error {}; E.prototype.name = "a: msg"; throw new E("msg")`, "a: msg", "msg", true],
              [`const e = new Error("x"); e.message = 123; throw e`, "Error", "123", true],
              [
                `throw new Error("a".repeat(60) + "b".repeat(49) + "\\n    at fake\\n" + "b".repeat(49))`,
                "Error",
                repeatedSuffix,
                true
              ],
              [
                `eval(${
                  JSON.stringify(
                    `function f() { const e = new Error(); const top = e.stack.split("\\n")[1]; e.message = "a".repeat(52) + top.slice(-49) + "\\n" + top; throw e } f()\n//# sourceURL=${prefixEvalUrl}`
                  )
                })`,
                "Error",
                prefixDupMessage,
                true
              ],
              [
                `eval(${
                  JSON.stringify(
                    `function f() { const e = new Error(); const top = e.stack.split("\\n")[1]; const z = "z".repeat(49); e.message = "a".repeat(52) + z + "\\n" + top + "\\n" + z; throw e } f()\n//# sourceURL=${prefixEvalUrl}`
                  )
                })`,
                "Error",
                prefixTrailMessage,
                true
              ],
              // The stack preview's last 49 characters contain both frame lines. The throw site matches only the last.
              [
                `setTimeout(eval(${
                  JSON.stringify(`(function f() {
                    class E extends Error {}
                    E.prototype.message = "x".repeat(100)
                    const e = new E()
                    const top = e.stack.split("\\n")[1]
                    e.stack = "x".repeat(100) + "\\n    at extra\\n" + top
                    throw e
                  })\n//# sourceURL=x`)
                }))`,
                "E",
                "x".repeat(100),
                true
              ],
              // Shortened own message repeating "\n    at a" with an extra "\n    at a" visible in the stack preview's suffix.
              [
                `setTimeout(eval(${
                  JSON.stringify(`(function f() {
                    const e = new Error("z".repeat(60) + "\\n    at a".repeat(6))
                    const top = e.stack.split("\\n")[7]
                    e.stack = "z".repeat(60) + "    at a\\n    at a\\n" + top
                    throw e
                  })\n//# sourceURL=https://example.test`)
                }))`,
                "Error",
                "z".repeat(60) + "\n    at a".repeat(6),
                true
              ]
            ]
            const html = `<script>globalThis.throws = [${
              cases.map(([source]) => `() => { ${source} }`).join(", ")
            }]</script>`
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* Browser.newPage()
              yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent(html)}`, { waitUntil: "load" })
              const reported: Array<readonly [string, string, string, boolean]> = []
              for (const [index, [source]] of cases.entries()) {
                const thrown = yield* UncaughtException.next(page)
                yield* page.evaluateInMainWorld((index: number) => {
                  setTimeout((globalThis as unknown as { throws: Array<() => void> }).throws[index]!)
                }, index)
                const error = yield* thrown
                reported.push([source, error.name, error.message, Option.isSome(error.stack)])
              }
              assert.deepStrictEqual(reported, cases)
            })).pipe(Effect.provide(Chromium.layer({ executablePath: executable })))
          }),
        timeout
      )

      it.effect("reads and releases an uncaught exception in a dedicated worker", () =>
        Effect.gen(function*() {
          const log: Array<{ readonly sent: boolean; readonly wire: any }> = []
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* Browser.newPage()
            const started = yield* BrowserWorker.next(page)
            yield* page.evaluateInMainWorld(() => {
              const url = URL.createObjectURL(
                new Blob([
                  "onmessage = () => { const e = new Error(\"worker-error\"); e.name = \"WorkerError\"; throw e }"
                ], { type: "text/javascript" })
              )
              ;(globalThis as any).worker = new Worker(url)
              URL.revokeObjectURL(url)
            })
            yield* started
            const thrown = yield* UncaughtException.next(page.context)
            yield* page.evaluateInMainWorld(() => (globalThis as any).worker.postMessage("throw"))
            const error = yield* thrown
            assert.deepStrictEqual(
              [error.name, error.message, error.origin._tag],
              ["WorkerError", "worker-error", "Worker"]
            )
            const event = log.find(({ sent, wire }) =>
              !sent && wire.method === "Runtime.exceptionThrown" && wire.params.exceptionDetails.exception?.objectId
            )
            assert.isDefined(event)
            assert.isTrue(
              log.some(({ sent, wire }) =>
                sent && wire.method === "Runtime.releaseObject" && wire.sessionId === event!.wire.sessionId &&
                wire.params.objectId === event!.wire.params.exceptionDetails.exception.objectId
              )
            )
          })).pipe(Effect.provide(loggedBackend(log)))
        }), timeout)

      const workerPage = (served: { readonly origin: string }, script = "/slow-worker.js") =>
        `${served.origin}/fixture?html=${
          encodeURIComponent(
            `<button id="start" onclick="window.w = new Worker('${script}')">Start</button>` +
              `<button id="stop" onclick="window.w.terminate()">Stop</button>`
          )
        }`

      it.effect(
        "evaluates in a dedicated worker only once its script has loaded",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const log: Array<{ readonly sent: boolean; readonly wire: any }> = []
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* Browser.newPage()
              yield* page.goto(workerPage(served))
              const started = yield* BrowserWorker.next(page)
              yield* page.locator("#start").click()
              const worker = yield* started
              const value = yield* worker.evaluate((n: number) => [self.location.pathname, n * 2], 21).pipe(
                Deadline.within("10 seconds")
              )
              assert.deepStrictEqual(value, ["/slow-worker.js", 42])
            })).pipe(Effect.provide(loggedBackend(log)))
            const attached = log.find(({ sent, wire }) =>
              !sent && wire.method === "Target.attachedToTarget" && wire.params.targetInfo.type === "worker"
            )
            assert.isDefined(attached)
            const session = attached!.wire.params.sessionId
            const loaded = log.findIndex(({ sent, wire }) =>
              !sent && wire.sessionId === session && wire.method === "Inspector.workerScriptLoaded"
            )
            const evaluated = log.findIndex(({ sent, wire }) =>
              sent && wire.sessionId === session && wire.method === "Runtime.callFunctionOn"
            )
            assert.notStrictEqual(loaded, -1, "the worker's script never reported loaded")
            assert.notStrictEqual(evaluated, -1, "no evaluation went to the worker")
            assert.isAbove(evaluated, loaded, "the evaluation went to the worker before its script loaded")
          }),
        timeout
      )

      it.effect(
        "evaluates in a dedicated worker with init scripts once they have run and the worker resumed",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const log: Array<{ readonly sent: boolean; readonly wire: any }> = []
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* Browser.newPage()
              yield* page.addInitScript({ source: "self.__marked = 'yes'" }, { workers: true })
              yield* page.goto(workerPage(served))
              const started = yield* BrowserWorker.next(page)
              yield* page.locator("#start").click()
              const worker = yield* started
              const value = yield* worker.evaluate(() => (self as any).__marked).pipe(Deadline.within("10 seconds"))
              assert.strictEqual(value, "yes")
            })).pipe(Effect.provide(loggedBackend(log)))
            const attached = log.find(({ sent, wire }) =>
              !sent && wire.method === "Target.attachedToTarget" && wire.params.targetInfo.type === "worker"
            )
            assert.isDefined(attached)
            const session = attached!.wire.params.sessionId
            const paused = log.findIndex(({ sent, wire }) =>
              !sent && wire.sessionId === session && wire.method === "Debugger.paused" &&
              wire.params.reason === "instrumentation"
            )
            const disabled = log.findIndex(({ sent, wire }) =>
              sent && wire.sessionId === session && wire.method === "Debugger.disable"
            )
            const evaluated = log.findIndex(({ sent, wire }) =>
              sent && wire.sessionId === session && wire.method === "Runtime.callFunctionOn"
            )
            assert.notStrictEqual(paused, -1, "the worker never paused for its init scripts")
            assert.isAbove(disabled, paused, "the worker never exited its instrumentation pause with Debugger.disable")
            assert.isFalse(
              log.some(({ sent, wire }) => sent && wire.sessionId === session && wire.method === "Debugger.resume"),
              "Debugger.resume was sent on the dedicated worker session"
            )
            assert.isAbove(evaluated, disabled, "the evaluation went to the worker before Debugger.disable")
          }),
        timeout
      )

      it.effect(
        "exits statementless worker instrumentation pauses with Debugger.disable alone",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const log: Array<{ readonly sent: boolean; readonly wire: any }> = []
            const script = `/script?js=${encodeURIComponent("var a; function b() {}")}`
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* Browser.newPage()
              yield* page.addInitScript({ source: "self.__fromInit = 'ok'" }, { workers: true })
              yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent("<title>workers</title>")}`, {
                waitUntil: "load"
              })
              const workerStarted = yield* BrowserWorker.next(page)
              yield* page.evaluateInMainWorld((url: string) => {
                ;(globalThis as any).w = new Worker(url)
              }, script)
              const worker = yield* workerStarted
              const marked = yield* worker.evaluate(() => (self as any).__fromInit).pipe(
                Deadline.within("10 seconds")
              )
              assert.strictEqual(marked, "ok")

              const swStarted = yield* BrowserWorker.next(page.context, { kind: "service" })
              const unregistered = yield* page.evaluateInMainWorld(async (url: string) => {
                const registration = await navigator.serviceWorker.register(url)
                await navigator.serviceWorker.ready
                return await registration.unregister()
              }, script)
              assert.isTrue(unregistered)
              const sw = yield* swStarted
              const ended = yield* sw.closed.pipe(Effect.timeoutOption("5 seconds"))
              assert(Option.isSome(ended), "the unregistered statementless service worker is still running")
              assert.strictEqual(yield* page.evaluateInMainWorld(() => document.title), "workers")
            })).pipe(Effect.provide(loggedBackend(log)))
            assert.isFalse(
              log.some(({ sent, wire }) => !sent && wire.method === "Target.targetCrashed"),
              "a target crashed while running statementless workers"
            )
            for (const type of ["worker", "service_worker"] as const) {
              const attached = log.find(({ sent, wire }) =>
                !sent && wire.method === "Target.attachedToTarget" && wire.params.targetInfo.type === type
              )
              assert.isDefined(attached, `no ${type} attached`)
              const session = attached!.wire.params.sessionId
              const paused = log.findIndex(({ sent, wire }) =>
                !sent && wire.sessionId === session && wire.method === "Debugger.paused" &&
                wire.params.reason === "instrumentation"
              )
              assert.notStrictEqual(paused, -1, `${type} never paused at beforeScriptExecution`)
              assert.isDefined(
                log[paused]!.wire.params.callFrames?.[0]?.returnValue,
                `${type} did not pause at its implicit return`
              )
              const disabled = log.findIndex(({ sent, wire }) =>
                sent && wire.sessionId === session && wire.method === "Debugger.disable"
              )
              assert.isAbove(disabled, paused, `${type} never sent Debugger.disable after pausing`)
              assert.isFalse(
                log.some(({ sent, wire }) => sent && wire.sessionId === session && wire.method === "Debugger.resume"),
                `${type} sent Debugger.resume while disabling`
              )
            }
          }),
        timeout
      )

      it.effect(
        "ends an evaluation held for a worker's script when the worker ends first",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const log: Array<{ readonly sent: boolean; readonly wire: any }> = []
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* Browser.newPage()
              yield* page.goto(workerPage(served, "/stalled-worker.js"))
              const started = yield* BrowserWorker.next(page)
              yield* page.locator("#start").click()
              const worker = yield* started
              const pending = yield* worker.evaluate(() => 1).pipe(
                Deadline.within("20 seconds"),
                Effect.match({ onFailure: (error) => error, onSuccess: () => undefined }),
                Effect.forkScoped
              )
              // A call for a handle is held the same way, and ends with the worker too
              const held = yield* worker.evaluateHandle(() => self).pipe(
                Deadline.within("20 seconds"),
                Effect.match({ onFailure: (error) => error, onSuccess: () => undefined }),
                Effect.forkScoped
              )
              const begun = Date.now()
              // The server stalls the script's body, so the worker ends before its script loads.
              yield* page.locator("#stop").click()
              const error = yield* Fiber.join(pending)
              assert.isDefined(error, "the evaluation ran before the worker's script loaded")
              assert.isFalse(Deadline.isTimeout(error), String(error))
              const unheld = yield* Fiber.join(held)
              assert.strictEqual(unheld?._tag, "TargetGone", String(unheld))
              assert.isBelow(Date.now() - begun, 5_000)
            })).pipe(Effect.provide(loggedBackend(log)))
            const attached = log.find(({ sent, wire }) =>
              !sent && wire.method === "Target.attachedToTarget" && wire.params.targetInfo.type === "worker"
            )
            const session = attached?.wire.params.sessionId
            assert.isFalse(
              log.some(({ sent, wire }) =>
                !sent && wire.sessionId === session && wire.method === "Inspector.workerScriptLoaded"
              ),
              "the worker's script loaded before it ended"
            )
          }),
        timeout
      )

      it.effect(
        "finishes a click when release delivery overlaps a mousedown dialog",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const opened = yield* Deferred.make<void>()
            const released = yield* Deferred.make<void>()
            let pressCompleted = false
            let pressId: number | undefined
            let releaseQueued = false
            let releaseId: number | undefined
            const backend = BrowserImpl.layer(Effect.fnUntraced(function*(sink) {
              const { transport } = yield* ChromiumLauncher.launch({ startupWindow: true, executablePath: executable })
              return yield* CdpAdapter.connect(
                {
                  ...transport,
                  send: Effect.fnUntraced(function*(message: string) {
                    const wire = JSON.parse(message)
                    if (wire.method === "Input.dispatchMouseEvent") {
                      if (wire.params.type === "mousePressed") pressId = wire.id
                      if (wire.params.type === "mouseReleased" && !pressCompleted) {
                        // Deliver an overlapping release only once the press handler is suspended in its dialog.
                        releaseQueued = true
                        releaseId = wire.id
                        yield* Deferred.await(opened)
                        yield* transport.send(message)
                        return
                      }
                    }
                    if (wire.method === "Page.handleJavaScriptDialog" && releaseQueued) {
                      yield* Deferred.await(released)
                    }
                    yield* transport.send(message)
                  }),
                  messages: transport.messages.pipe(Stream.mapEffect((message) => {
                    const wire = JSON.parse(message)
                    if (wire.id === pressId && pressId !== undefined) pressCompleted = true
                    if (wire.id === releaseId && releaseId !== undefined) {
                      return Effect.as(Deferred.succeed(released, undefined), message)
                    }
                    return wire.method === "Page.javascriptDialogOpening"
                      ? Effect.as(Deferred.succeed(opened, undefined), message)
                      : Effect.succeed(message)
                  }))
                },
                { sink, ownership: "launched" }
              )
            }))
            yield* Effect.gen(function*() {
              const page = yield* Browser.newPage()
              const html =
                `<button id="go" onmousedown="confirm('Go?');out.textContent+='down '" onmouseup="out.textContent+='up '" onclick="out.textContent+='click'">Go</button><output id="out"></output>`
              yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent(html)}`)
              yield* page.locator("#go").click().pipe(Deadline.within("5 seconds"))
              assert.strictEqual(yield* page.locator("#out").readText, "down up click")
              assert.isFalse(releaseQueued)
            }).pipe(Effect.provide(backend))
          }),
        timeout
      )

      it.effect(
        "click sends stay ordered across a suspended transport and release waits for press acknowledgment",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const entered = yield* Deferred.make<void>()
            const proceed = yield* Deferred.make<void>()
            const allSent = yield* Deferred.make<void>()
            const sent: Array<string> = []
            const ids = new Set<number>()
            let pressId: number | undefined
            let pressAcknowledged = false
            const backend = BrowserImpl.layer(Effect.fnUntraced(function*(sink) {
              const { transport } = yield* ChromiumLauncher.launch({ startupWindow: true, executablePath: executable })
              return yield* CdpAdapter.connect(
                {
                  ...transport,
                  send: Effect.fnUntraced(function*(message: string) {
                    const wire = JSON.parse(message)
                    if (wire.method === "Input.dispatchMouseEvent") {
                      if (sent.length === 0) {
                        yield* Deferred.succeed(entered, undefined)
                        yield* Deferred.await(proceed)
                      }
                      if (wire.params.type === "mousePressed") pressId = wire.id
                      if (wire.params.type === "mouseReleased") assert.isTrue(pressAcknowledged)
                      ids.add(wire.id)
                      sent.push(wire.params.type)
                    }
                    yield* transport.send(message)
                    if (sent.length === 2) yield* Deferred.succeed(allSent, undefined)
                  }),
                  messages: transport.messages.pipe(Stream.mapEffect(Effect.fnUntraced(function*(message) {
                    const wire = JSON.parse(message)
                    if (ids.has(wire.id)) yield* Deferred.await(allSent)
                    if (wire.id === pressId && pressId !== undefined) pressAcknowledged = true
                    return message
                  })))
                },
                { sink, ownership: "launched" }
              )
            }))
            yield* Effect.gen(function*() {
              const page = yield* Browser.newPage()
              const html =
                `<button id="go">Go</button><script>window.log=[];for(const type of ['mousemove','mousedown','mouseup','click'])document.getElementById('go').addEventListener(type,e=>log.push([e.type,e.isTrusted,e.buttons]));</script>`
              yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent(html)}`, { waitUntil: "load" })
              const click = yield* page.locator("#go").click().pipe(Deadline.within("5 seconds"), Effect.forkChild)
              yield* Deferred.await(entered)
              assert.deepStrictEqual(sent, [])
              yield* Deferred.succeed(proceed, undefined)
              yield* Fiber.join(click)
              assert.deepStrictEqual(sent, ["mouseMoved", "mousePressed", "mouseReleased"])
              assert.deepStrictEqual(yield* page.evaluateInMainWorld(() => (window as any).log), [
                ["mousemove", true, 0],
                ["mousedown", true, 1],
                ["mouseup", true, 0],
                ["click", true, 0]
              ])
            }).pipe(Effect.provide(backend))
          }),
        timeout
      )

      it.effect(
        "keeps click acknowledgments sequential after enabling HTML drag interception",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const pending = new Set<number>()
            let interceptionEnabled = false
            let check = false
            const backend = BrowserImpl.layer(Effect.fnUntraced(function*(sink) {
              const { transport } = yield* ChromiumLauncher.launch({ startupWindow: true, executablePath: executable })
              return yield* CdpAdapter.connect(
                {
                  ...transport,
                  send: (message) =>
                    Effect.suspend(() => {
                      const wire = JSON.parse(message)
                      if (wire.method === "Input.setInterceptDrags") interceptionEnabled = wire.params.enabled
                      if (check && wire.method === "Input.dispatchMouseEvent") {
                        assert.strictEqual(pending.size, 0)
                        pending.add(wire.id)
                      }
                      return transport.send(message)
                    }),
                  messages: transport.messages.pipe(Stream.map((message) => {
                    pending.delete(JSON.parse(message).id)
                    return message
                  }))
                },
                { sink, ownership: "launched" }
              )
            }))
            yield* Effect.gen(function*() {
              const page = yield* Browser.newPage()
              const html =
                `<button id="go" onclick="this.textContent='Clicked'">Go</button><div id="card" draggable="true" style="position:absolute;left:0;top:100px;width:40px;height:40px">Card</div><div id="bin" style="position:absolute;left:300px;top:100px;width:40px;height:40px" ondragover="event.preventDefault()" ondrop="event.preventDefault()">Bin</div>`
              yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent(html)}`)
              yield* page.locator("#card").dragTo(page.locator("#bin"), { steps: 5 })
              assert.isTrue(interceptionEnabled)
              check = true
              yield* page.locator("#go").click()
              assert.strictEqual(yield* page.locator("#go").readText, "Clicked")
              assert.strictEqual(pending.size, 0)
            }).pipe(Effect.provide(backend))
          }),
        timeout
      )

      it.effect(
        "clicks into a cross-site frame that paints nothing",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const sent: Array<string> = []
            const backend = BrowserImpl.layer(Effect.fnUntraced(function*(sink) {
              const { transport } = yield* ChromiumLauncher.launch({ startupWindow: true, executablePath: executable })
              return yield* CdpAdapter.connect(
                {
                  ...transport,
                  send: (message) =>
                    Effect.suspend(() => {
                      const wire = JSON.parse(message)
                      if (wire.method === "Input.dispatchMouseEvent") sent.push(wire.params.type)
                      return transport.send(message)
                    })
                },
                { sink, ownership: "launched" }
              )
            }))
            yield* Effect.gen(function*() {
              const page = yield* Browser.newPage()
              const child =
                `<body style="margin:0"><div id="target" style="width:100px;height:100px"></div><script>document.addEventListener('mouseup',()=>top.postMessage('child up','*'))</script>`
              const childUrl = `${served.crossSite}/fixture?html=${encodeURIComponent(child)}`
              const parent =
                `<body style="margin:0"><script>window.events=[];addEventListener('message',e=>events.push(e.data))</script><iframe style="border:0;width:200px;height:150px" src="${childUrl}"></iframe><button id="next" onmouseup="events.push('parent up')">Next</button>`
              yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent(parent)}`, { waitUntil: "load" })
              const frame = page.frame(page.locator("iframe"))
              // A frame that paints nothing isn't in the page's hit-test data, but input on its own session reaches it
              yield* frame.locator("#target").click().pipe(Deadline.within("5 seconds"))
              yield* Effect.gen(function*() {
                const events = yield* page.evaluateInMainWorld(() => (window as any).events)
                if (!events.includes("child up")) return yield* Effect.fail("the child's mouseup was not received")
              }).pipe(Effect.retry({ times: 30, schedule: Schedule.spaced("100 millis") }))
              assert.deepStrictEqual(sent, ["mouseMoved", "mousePressed", "mouseReleased"])
            }).pipe(Effect.provide(backend))
          }),
        timeout
      )

      it.effect(
        "clicks a same-site child inside a cross-site frame",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const backend = BrowserImpl.layer(Effect.fnUntraced(function*(sink) {
              const { transport } = yield* ChromiumLauncher.launch({ startupWindow: true, executablePath: executable })
              return yield* CdpAdapter.connect(transport, { sink, ownership: "launched" })
            }))
            yield* Effect.gen(function*() {
              const page = yield* Browser.newPage()
              const fixture = (origin: string, html: string) => `${origin}/fixture?html=${encodeURIComponent(html)}`
              const child = fixture(served.crossSite, "<button onclick=\"this.textContent='Clicked'\">Go</button>")
              const wrapper = fixture(served.crossSite, `<iframe src="${child}"></iframe>`)
              yield* page.goto(fixture(served.origin, `<iframe src="${wrapper}"></iframe>`))
              const outer = page.frame(page.locator("iframe"))
              const inner = outer.frame(outer.locator("iframe"))
              yield* inner.getByRole("button").click().pipe(Deadline.within("3 seconds"))
              yield* inner.getByRole("button").pipe(Expect.toHaveText("Clicked"))
            }).pipe(Effect.provide(backend))
          }),
        timeout
      )

      it.effect(
        "recovers a rejected release in a cross-site frame that paints nothing",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            let rejected = false
            const backend = BrowserImpl.layer(Effect.fnUntraced(function*(sink) {
              const { transport } = yield* ChromiumLauncher.launch({ startupWindow: true, executablePath: executable })
              return yield* CdpAdapter.connect(
                {
                  ...transport,
                  send: Effect.fnUntraced(function*(message: string) {
                    const wire = JSON.parse(message)
                    if (
                      !rejected && wire.method === "Input.dispatchMouseEvent" && wire.params.type === "mouseReleased"
                    ) {
                      rejected = true
                      wire.params.type = "invalid-release-type"
                      return yield* transport.send(JSON.stringify(wire))
                    }
                    yield* transport.send(message)
                  })
                },
                { sink, ownership: "launched" }
              )
            }))
            yield* Effect.gen(function*() {
              const page = yield* Browser.newPage()
              const fixture = (origin: string, html: string) => `${origin}/fixture?html=${encodeURIComponent(html)}`
              const child = fixture(
                served.crossSite,
                `<body style="margin:0"><div id="target" style="width:100px;height:100px"></div><script>for(const type of ['mousedown','mouseup'])addEventListener(type, e=>top.postMessage(e.type,'*'))</script>`
              )
              yield* page.goto(
                fixture(
                  served.origin,
                  `<body style="margin:0"><script>window.events=[];addEventListener('message',e=>events.push(e.data))</script><iframe style="border:0;width:200px;height:150px" src="${child}"></iframe><button id="next">Next</button>`
                ),
                { waitUntil: "load" }
              )
              const frame = page.frame(page.locator("iframe"))
              const error = yield* frame.locator("#target").click().pipe(Effect.flip)
              assert.strictEqual(error._tag, "LocatorError")
              yield* page.locator("#next").click()
              yield* Effect.gen(function*() {
                const events = yield* page.evaluateInMainWorld(() => (window as any).events)
                if (JSON.stringify(events) !== JSON.stringify(["mousedown", "mouseup"])) {
                  return yield* Effect.fail(`Expected mousedown, mouseup; received ${JSON.stringify(events)}`)
                }
              }).pipe(Effect.retry({ times: 10, schedule: Schedule.spaced("100 millis") }))
            }).pipe(Effect.provide(backend))
          }),
        timeout
      )

      it.effect(
        "finishes an intercepted HTML drag inside a cross-site frame",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const backend = BrowserImpl.layer(Effect.fnUntraced(function*(sink) {
              const { transport } = yield* ChromiumLauncher.launch({ startupWindow: true, executablePath: executable })
              return yield* CdpAdapter.connect(transport, { sink, ownership: "launched" })
            }))
            yield* Effect.gen(function*() {
              const page = yield* Browser.newPage()
              const fixture = (origin: string, html: string) => `${origin}/fixture?html=${encodeURIComponent(html)}`
              const child = fixture(
                served.crossSite,
                `<div id="card" draggable="true" style="position:absolute;left:10px;top:10px;width:40px;height:40px;background:red">Card</div><div id="bin" style="position:absolute;left:200px;top:10px;width:60px;height:60px;background:gray" ondragover="event.preventDefault()" ondrop="event.preventDefault();this.textContent='Dropped'">Bin</div>`
              )
              yield* page.goto(
                fixture(served.origin, `<iframe style="margin:30px;width:400px;height:200px" src="${child}"></iframe>`)
              )
              const frame = page.frame(page.locator("iframe"))
              yield* frame.locator("#card").dragTo(frame.locator("#bin"), { steps: 5 })
              yield* frame.locator("#bin").pipe(Expect.toHaveText("Dropped"))
            }).pipe(Effect.provide(backend))
          }),
        timeout
      )

      // Records the order of input commands sent and drag interceptions received, to show where each falls
      const recordingDrags = (order: Array<string>) =>
        BrowserImpl.layer(Effect.fnUntraced(function*(sink) {
          const { transport } = yield* ChromiumLauncher.launch({ startupWindow: true, executablePath: executable })
          return yield* CdpAdapter.connect(
            {
              ...transport,
              send: (message) =>
                Effect.suspend(() => {
                  const wire = JSON.parse(message)
                  if (wire.method === "Input.dispatchMouseEvent") order.push(`mouse ${wire.params.type}`)
                  else if (wire.method === "Input.dispatchDragEvent") order.push(`drag ${wire.params.type}`)
                  else if (wire.method === "Input.setInterceptDrags") {
                    order.push(`setInterceptDrags ${wire.params.enabled}`)
                  }
                  return transport.send(message)
                }),
              messages: transport.messages.pipe(Stream.map((message) => {
                if (message.includes("\"Input.dragIntercepted\"")) {
                  order.push("dragIntercepted")
                }
                return message
              }))
            },
            { sink, ownership: "launched" }
          )
        }))
      const dragFixture =
        `<script>window.log=''</script><div id="source" draggable="true" ondragstart="log+='1'" style="position:absolute;left:10px;top:10px;width:60px;height:60px;background:red">Source</div><div id="target" ondragenter="log+='2'" ondragover="event.preventDefault();log+='3'" ondrop="event.preventDefault();log+='4'" style="position:absolute;left:300px;top:10px;width:60px;height:60px;background:gray">Target</div>`

      it.effect(
        "returns the drag deadline while its source object cleanup reply is outstanding",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            let resolveCommandId: number | undefined
            let resolveObject: string | undefined
            let describeObject: string | undefined
            const releasedObjects = new Set<string>()
            const droppedReleaseIds = new Set<number>()
            const textDragFixture =
              `<script>window.log=''</script><span id="source" style="position:absolute;left:10px;top:10px;font:20px sans-serif">Source</span><script>const source=document.getElementById('source');source.addEventListener('dragstart',()=>log+='1');const range=document.createRange();range.selectNodeContents(source);const sel=getSelection();sel.removeAllRanges();sel.addRange(range)</script><div id="target" ondragenter="log+='2'" ondragover="event.preventDefault();log+='3'" ondrop="event.preventDefault();log+='4'" style="position:absolute;left:300px;top:10px;width:60px;height:60px;background:gray">Target</div>`
            const backend = BrowserImpl.layer(Effect.fnUntraced(function*(sink) {
              const { transport } = yield* ChromiumLauncher.launch({ startupWindow: true, executablePath: executable })
              return yield* CdpAdapter.connect(
                {
                  ...transport,
                  send: Effect.fnUntraced(function*(message: string) {
                    const wire = JSON.parse(message)
                    if (wire.method === "DOM.resolveNode") {
                      resolveCommandId = wire.id
                    }
                    if (wire.method === "DOM.describeNode" && wire.params.pierce === true) {
                      describeObject = wire.params.objectId
                    }
                    if (
                      wire.method === "Runtime.releaseObject" &&
                      (wire.params.objectId === resolveObject || wire.params.objectId === describeObject)
                    ) {
                      droppedReleaseIds.add(wire.id)
                      releasedObjects.add(wire.params.objectId)
                    }
                    // Keep the native dragTo gesture inside its existing deadline.
                    if (
                      wire.method === "Input.dispatchMouseEvent" &&
                      wire.params.type === "mouseMoved" && wire.params.buttons === 1
                    ) {
                      yield* holdForSelectedTextDrag
                    }
                    yield* transport.send(message)
                  }),
                  messages: transport.messages.pipe(
                    Stream.tap((message) =>
                      Effect.sync(() => {
                        const wire = JSON.parse(message)
                        if (
                          resolveCommandId !== undefined && wire.id === resolveCommandId &&
                          wire.result?.object?.objectId !== undefined
                        ) {
                          resolveObject = wire.result.object.objectId
                        }
                      })
                    ),
                    Stream.filter((message) => {
                      const wire = JSON.parse(message)
                      return !droppedReleaseIds.has(wire.id)
                    })
                  )
                },
                { sink, ownership: "launched" }
              )
            }))
            yield* Effect.gen(function*() {
              const page = yield* Browser.newPage()
              yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent(textDragFixture)}`, {
                waitUntil: "load"
              })
              const started = Date.now()
              const result = yield* page.locator("#source").dragTo(page.locator("#target")).pipe(
                Deadline.within("1 second"),
                Protocol.withCommandTimeout("3 seconds"),
                Effect.result
              )
              const elapsed = Date.now() - started
              assert.isBelow(elapsed, 2000, "the drag deadline must not wait for the source object release timeout")
              if (result._tag === "Failure") assert.isTrue(Deadline.isTimeout(result.failure))
              assert.isDefined(resolveObject, "expected DOM.resolveNode to produce an objectId")
              assert.isDefined(describeObject, "expected DOM.describeNode to inspect the dragged text node")
              assert.isTrue(releasedObjects.has(resolveObject!), "expected Runtime.releaseObject for DOM.resolveNode")
              assert.isTrue(releasedObjects.has(describeObject!), "expected Runtime.releaseObject for DOM.describeNode")
            }).pipe(Effect.provide(backend))
          }),
        timeout
      )

      it.effect(
        "drops an HTML drag made by hovering, pressing, hovering the target and releasing",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const order: Array<string> = []
            yield* Effect.gen(function*() {
              const page = yield* Browser.newPage()
              yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent(dragFixture)}`)
              yield* page.locator("#source").hover()
              yield* Effect.scoped(Effect.gen(function*() {
                const held = yield* page.mouse.hold("left")
                yield* page.locator("#target").hover()
                yield* held.release
              }))
              const log = yield* page.evaluateInMainWorld(() => (window as any).log)
              assert.strictEqual(log, "1234", order.join(", "))
            }).pipe(Effect.provide(recordingDrags(order)))
          }),
        timeout
      )

      it.effect(
        "watches documents added while the mouse button is held",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const order: Array<string> = []
            yield* Effect.gen(function*() {
              const page = yield* Browser.newPage()
              yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent(dragFixture)}`)
              yield* page.locator("#source").hover()
              yield* Effect.scoped(Effect.gen(function*() {
                const held = yield* page.mouse.hold("left")
                yield* page.evaluateInMainWorld(() =>
                  new Promise<void>((resolve) => {
                    const iframe = document.createElement("iframe")
                    iframe.style.cssText = "position:absolute;top:200px"
                    iframe.onload = () => resolve()
                    iframe.srcdoc = "<p>New document</p>"
                    document.body.appendChild(iframe)
                  })
                )
                yield* page.mouse.move({ x: 330, y: 40 })
                yield* held.release
              }))
              const log = yield* page.evaluateInMainWorld(() => (window as any).log)
              assert.strictEqual(log, "1234", order.join(", "))
            }).pipe(Effect.provide(recordingDrags(order)))
          }),
        timeout
      )

      it.effect(
        "enters the target on a new HTML drag after Escape canceled the previous drag",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const order: Array<string> = []
            yield* Effect.gen(function*() {
              const page = yield* Browser.newPage()
              yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent(dragFixture)}`)
              yield* page.locator("#source").hover()
              yield* Effect.scoped(Effect.gen(function*() {
                const held = yield* page.mouse.hold("left")
                yield* page.locator("#target").hover()
                yield* page.keyboard.press("Escape")
                yield* held.release
              }))
              yield* page.evaluateInMainWorld(() => {
                ;(window as any).log = ""
              })
              yield* page.locator("#source").dragTo(page.locator("#target"))
              const log = yield* page.evaluateInMainWorld(() => (window as any).log)
              assert.strictEqual(log, "1234", order.join(", "))
            }).pipe(Effect.provide(recordingDrags(order)))
          }),
        timeout
      )

      it.effect(
        "fires a dragover for each hover of the same target, as Chromium's own drag does",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const order: Array<string> = []
            yield* Effect.gen(function*() {
              const page = yield* Browser.newPage()
              yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent(dragFixture)}`)
              yield* page.locator("#source").hover()
              yield* Effect.scoped(Effect.gen(function*() {
                const held = yield* page.mouse.hold("left")
                yield* page.locator("#target").hover()
                yield* page.locator("#target").hover()
                yield* held.release
              }))
              const log = yield* page.evaluateInMainWorld(() => (window as any).log)
              // Chromium's own drag fires a dragover for every move, even one to the same point
              assert.strictEqual(log, "12334", order.join(", "))
            }).pipe(Effect.provide(recordingDrags(order)))
          }),
        timeout
      )

      it.effect(
        "enters the target while the button is held, leaving its dragover to the drop",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const order: Array<string> = []
            yield* Effect.gen(function*() {
              const page = yield* Browser.newPage()
              yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent(dragFixture)}`)
              yield* page.locator("#source").hover()
              yield* Effect.scoped(Effect.gen(function*() {
                const held = yield* page.mouse.hold("left")
                yield* page.locator("#target").hover()
                const log = yield* page.evaluateInMainWorld(() => (window as any).log)
                // Chromium's drop command fires a dragover before the drop, so the move that starts the drag only
                // enters it, and the whole drag fires dragenter, dragover and drop once each
                assert.strictEqual(log, "12", order.join(", "))
                yield* held.release
              }))
            }).pipe(Effect.provide(recordingDrags(order)))
          }),
        timeout
      )

      it.effect(
        "cancels an HTML drag on Escape, and releases the button with a mouse release",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const order: Array<string> = []
            const fixture =
              `<script>window.log=[];for(const t of ['dragstart','dragenter','drop','dragend','keydown','keyup','mouseup'])addEventListener(t,(e)=>log.push(t),true)</script><div id="source" draggable="true" style="position:absolute;left:10px;top:10px;width:60px;height:60px;background:red">Source</div><div id="target" ondragover="event.preventDefault()" style="position:absolute;left:300px;top:10px;width:60px;height:60px;background:gray">Target</div>`
            yield* Effect.gen(function*() {
              const page = yield* Browser.newPage()
              yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent(fixture)}`)
              yield* page.locator("#source").hover()
              yield* Effect.scoped(Effect.gen(function*() {
                const held = yield* page.mouse.hold("left")
                yield* page.locator("#target").hover()
                yield* page.keyboard.press("Escape")
                yield* held.release
              }))
              const log = yield* page.evaluateInMainWorld(() => (window as any).log.join(" "))
              assert.strictEqual(log, "dragstart dragenter dragend mouseup", order.join(", "))
            }).pipe(Effect.provide(recordingDrags(order)))
          }),
        timeout
      )

      it.effect(
        "drops the data an HTML drag's dragstart set",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const order: Array<string> = []
            const fixture =
              `<script>window.log=''</script><div id="source" draggable="true" ondragstart="event.dataTransfer.setData('text/x-strider','payload')" style="position:absolute;left:10px;top:10px;width:60px;height:60px;background:red">Source</div><div id="target" ondragover="event.preventDefault()" ondrop="event.preventDefault();log=event.dataTransfer.getData('text/x-strider')" style="position:absolute;left:300px;top:10px;width:60px;height:60px;background:gray">Target</div>`
            yield* Effect.gen(function*() {
              const page = yield* Browser.newPage()
              yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent(fixture)}`)
              yield* page.locator("#source").dragTo(page.locator("#target"))
              const log = yield* page.evaluateInMainWorld(() => (window as any).log)
              assert.strictEqual(log, "payload", order.join(", "))
            }).pipe(Effect.provide(recordingDrags(order)))
          }),
        timeout
      )

      it.effect(
        "drops an HTML drag made by dragTo",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const order: Array<string> = []
            yield* Effect.gen(function*() {
              const page = yield* Browser.newPage()
              yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent(dragFixture)}`)
              yield* page.locator("#source").dragTo(page.locator("#target"))
              const log = yield* page.evaluateInMainWorld(() => (window as any).log)
              assert.strictEqual(log, "1234", order.join(", "))
            }).pipe(Effect.provide(recordingDrags(order)))
          }),
        timeout
      )

      it.effect(
        "enters an HTML drag when dragstart turns off draggability",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const order: Array<string> = []
            yield* Effect.gen(function*() {
              const page = yield* Browser.newPage()
              yield* page.goto(
                `${served.origin}/fixture?html=${
                  encodeURIComponent(dragFixture.replace("log+='1'", "log+='1';this.draggable=false"))
                }`
              )
              yield* page.locator("#source").hover()
              yield* Effect.scoped(Effect.gen(function*() {
                const held = yield* page.mouse.hold("left")
                yield* page.locator("#target").hover()
                assert.strictEqual(yield* page.evaluateInMainWorld(() => (window as any).log), "12", order.join(", "))
                yield* held.release
              }))
              const log = yield* page.evaluateInMainWorld(() => (window as any).log)
              assert.strictEqual(log, "1234", order.join(", "))
            }).pipe(Effect.provide(recordingDrags(order)))
          }),
        timeout
      )

      it.effect("keeps Escape cancellation separate from the next gesture", () =>
        Effect.gen(function*() {
          const served = yield* site
          const order: Array<string> = []
          yield* Effect.gen(function*() {
            const page = yield* Browser.newPage()
            yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent(dragFixture)}`, { waitUntil: "load" })
            yield* page.evaluateInMainWorld(() => {
              ;(window as any).keys = []
              for (const type of ["keydown", "keyup"]) addEventListener(type, () => (window as any).keys.push(type))
            })
            yield* page.keyboard.press("Escape")
            assert.deepStrictEqual(yield* page.evaluateInMainWorld(() => (window as any).keys), ["keydown", "keyup"])
            yield* page.locator("#source").hover()
            yield* Effect.scoped(Effect.gen(function*() {
              const mouse = yield* page.mouse.hold("left")
              yield* page.locator("#target").hover()
              const escape = yield* page.keyboard.hold("Escape")
              yield* mouse.release
              yield* page.locator("#source").dragTo(page.locator("#target"))
              yield* escape.release
            }))
            assert.deepStrictEqual(yield* page.evaluateInMainWorld(() => (window as any).keys), ["keydown", "keyup"])
            yield* page.keyboard.press("Escape")
            assert.deepStrictEqual(yield* page.evaluateInMainWorld(() => (window as any).keys), [
              "keydown",
              "keyup",
              "keydown",
              "keyup"
            ])
          }).pipe(Effect.provide(recordingDrags(order)))
        }), timeout)

      it.effect(
        "ends a drag announced after release in a cross-site iframe before the next key",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const backend = BrowserImpl.layer(Effect.fnUntraced(function*(sink) {
              const { transport } = yield* ChromiumLauncher.launch({ startupWindow: true, executablePath: executable })
              let announcement: string | undefined
              let released = false
              // Deliver Chromium's real announcement only once the release is written.
              return yield* CdpAdapter.connect(
                {
                  ...transport,
                  send: (message) =>
                    Effect.suspend(() => {
                      const wire = JSON.parse(message)
                      if (wire.method === "Input.dispatchMouseEvent" && wire.params.type === "mouseReleased") {
                        released = true
                      }
                      return transport.send(message)
                    }),
                  messages: transport.messages.pipe(Stream.flatMap((message) => {
                    if (!released && JSON.parse(message).method === "Input.dragIntercepted") {
                      announcement = message
                      return Stream.empty
                    }
                    if (released && announcement !== undefined) {
                      const late = announcement
                      announcement = undefined
                      return Stream.make(late, message)
                    }
                    return Stream.succeed(message)
                  }))
                },
                { sink, ownership: "launched" }
              )
            }))
            yield* Effect.gen(function*() {
              const page = yield* Browser.newPage()
              const fixture = (origin: string, html: string) => `${origin}/fixture?html=${encodeURIComponent(html)}`
              // This listener precedes the adapter's watcher, so it cannot confirm the drag before the release.
              const child = fixture(
                served.crossSite,
                "<script>addEventListener('dragstart',e=>{e.dataTransfer.setData('text/plain','x');" +
                  "e.stopImmediatePropagation()},true);ondragend=()=>document.title+='end';" +
                  "onkeyup=e=>document.title+=e.code</script>" +
                  "<div id='source' draggable='true' style='position:absolute;left:10px;top:10px;width:40px;height:40px'>Source</div>"
              )
              yield* page.goto(
                fixture(
                  served.origin,
                  `<iframe style="margin:30px;width:300px;height:200px" src="${child}"></iframe>` +
                    "<div id='target' style='position:absolute;left:500px;top:50px;width:80px;height:80px'>Target</div>"
                ),
                { waitUntil: "load" }
              )
              const frame = page.frame(page.locator("iframe"))
              yield* frame.locator("#source").dragTo(page.locator("#target"), { steps: 1 })
              yield* page.keyboard.press("x")
              assert.strictEqual(yield* (yield* frame.resolve).evaluateInMainWorld(() => document.title), "endKeyX")
            }).pipe(Effect.provide(backend))
          }),
        timeout
      )

      it.effect("ends a drag whose Escape was cut short during dragleave", () =>
        Effect.gen(function*() {
          const served = yield* site
          const order: Array<string> = []
          yield* Effect.gen(function*() {
            const page = yield* Browser.newPage()
            // The handler stays busy, so that the Escape waiting for its answer is cut short during it
            const fixture = dragFixture +
              "<script>window.order=[];for(const t of ['keydown','keyup','mouseup','dragend'])" +
              "addEventListener(t,(e)=>order.push(t+(e.code||'')),true);" +
              "target.addEventListener('dragleave',()=>{order.push('dragleave');console.log('busy');" +
              "const end=performance.now()+700;while(performance.now()<end){}},{once:true})</script>"
            yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent(fixture)}`, { waitUntil: "load" })
            yield* page.locator("#source").hover()
            yield* Effect.scoped(Effect.gen(function*() {
              const mouse = yield* page.mouse.hold("left")
              yield* page.locator("#target").hover()
              const escape = yield* Effect.forkChild(page.keyboard.press("Escape"))
              yield* ConsoleMessage.history(page).pipe(
                Effect.repeat({ until: (log) => log.entries.some((message) => message.text === "busy") })
              )
              yield* Fiber.interrupt(escape)
              yield* mouse.release
            }))
            yield* page.keyboard.press("x")
            assert.deepStrictEqual(
              yield* page.evaluateInMainWorld(() => (window as any).order),
              ["dragleave", "dragend", "mouseup", "keydownKeyX", "keyupKeyX"],
              order.join(", ")
            )
          }).pipe(Effect.provide(recordingDrags(order)))
        }), timeout)

      it.effect("finishes a held move when dragstart removes a shadow-tree source", () =>
        Effect.gen(function*() {
          const served = yield* site
          const order: Array<string> = []
          yield* Effect.gen(function*() {
            const page = yield* Browser.newPage()
            const fixture =
              `<script>window.log='';addEventListener('dragstart',e=>console.log('drag source',e.target.id,e.composedPath()[0].id),true)</script><div id="host"></div><script>host.attachShadow({mode:'open'}).innerHTML=\`<div id="source" draggable="true" ondragend="console.log('source dragend')" ondragstart="window.log+='1';this.remove()" style="position:absolute;left:10px;top:10px;width:60px;height:60px;background:red">Source</div>\`</script><div id="target" style="position:absolute;left:300px;top:10px;width:60px;height:60px">Target</div>`
            yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent(fixture)}`)
            yield* page.locator("#source").hover()
            yield* Effect.scoped(Effect.gen(function*() {
              const held = yield* page.mouse.hold("left")
              yield* page.locator("#target").hover().pipe(Deadline.within("3 seconds"))
              yield* held.release
            }))
            assert.strictEqual(yield* page.evaluateInMainWorld(() => (window as any).log), "1", order.join(", "))
          }).pipe(Effect.provide(recordingDrags(order)))
        }), timeout)

      it.effect(
        "finishes a held move when dragstart removes a closed-shadow-tree source",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const order: Array<string> = []
            yield* Effect.gen(function*() {
              const page = yield* Browser.newPage()
              const fixture =
                `<script>window.log='';addEventListener('dragstart',e=>console.log('drag source',e.target.id,e.composedPath()[0].id),true)</script><div id="host"></div><script>host.attachShadow({mode:'closed'}).innerHTML=\`<div id="source" draggable="true" ondragend="console.log('source dragend')" ondragstart="window.log+='1';this.remove()" style="position:absolute;left:10px;top:10px;width:60px;height:60px;background:red">Source</div>\`</script><div id="target" style="position:absolute;left:300px;top:10px;width:60px;height:60px">Target</div>`
              yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent(fixture)}`, { waitUntil: "load" })
              yield* page.mouse.move({ x: 40, y: 40 })
              yield* Effect.scoped(Effect.gen(function*() {
                const held = yield* page.mouse.hold("left")
                yield* page.locator("#target").hover().pipe(Deadline.within("3 seconds"))
                yield* held.release
              }))
              assert.strictEqual(yield* page.evaluateInMainWorld(() => (window as any).log), "1", order.join(", "))
            }).pipe(Effect.provide(recordingDrags(order)))
          }),
        timeout
      )

      it.effect(
        "finishes a held move when dragstart removes a closed-shadow-tree source inside a draggable host",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const order: Array<string> = []
            yield* Effect.gen(function*() {
              const page = yield* Browser.newPage()
              const fixture =
                `<script>window.log='';addEventListener('dragstart',e=>console.log('drag source',e.target.id,e.composedPath()[0].id),true)</script><div id="host" draggable="true"></div><script>host.attachShadow({mode:'closed'}).innerHTML=\`<div id="source" draggable="true" ondragend="console.log('source dragend')" ondragstart="window.log+='1';this.remove()" style="position:absolute;left:10px;top:10px;width:60px;height:60px;background:red">Source</div>\`</script><div id="target" style="position:absolute;left:300px;top:10px;width:60px;height:60px">Target</div>`
              yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent(fixture)}`, { waitUntil: "load" })
              yield* page.mouse.move({ x: 40, y: 40 })
              yield* Effect.scoped(Effect.gen(function*() {
                const held = yield* page.mouse.hold("left")
                yield* page.locator("#target").hover().pipe(Deadline.within("3 seconds"))
                yield* held.release
              }))
              assert.strictEqual(yield* page.evaluateInMainWorld(() => (window as any).log), "1", order.join(", "))
            }).pipe(Effect.provide(recordingDrags(order)))
          }),
        timeout
      )

      const heldClosedShadowOrder: Array<string> = []
      it.layer(recordingDrags(heldClosedShadowOrder), { timeout })((it) => {
        for (
          const [kind, fixture] of [
            [
              "a draggable inside a closed shadow root",
              `<script>window.log=''</script><div id="host" style="position:absolute;left:10px;top:10px;width:60px;height:60px"></div><script>host.attachShadow({mode:'closed'}).innerHTML=\`<div id="source" draggable="true" ondragstart="window.log+='1'" style="width:60px;height:60px;background:red">Source</div>\`;window.dragPoint={x:40,y:40}</script><div id="target" ondragenter="log+='2'" ondragover="event.preventDefault();log+='3'" ondrop="event.preventDefault();log+='4'" style="position:absolute;left:300px;top:10px;width:60px;height:60px;background:gray">Target</div>`
            ],
            [
              "a draggable host with a closed shadow root",
              `<script>window.log=''</script><div id="host" draggable="true" ondragstart="window.log+='1'" style="position:absolute;left:10px;top:10px;width:60px;height:60px"></div><script>host.attachShadow({mode:'closed'}).innerHTML=\`<div id="inner" style="width:60px;height:60px;background:red">Host</div>\`;window.dragPoint={x:40,y:40}</script><div id="target" ondragenter="log+='2'" ondragover="event.preventDefault();log+='3'" ondrop="event.preventDefault();log+='4'" style="position:absolute;left:300px;top:10px;width:60px;height:60px;background:gray">Target</div>`
            ],
            [
              "a text selection inside a closed shadow root",
              `<script>window.log=''</script><div id="host" style="position:absolute;left:10px;top:10px;width:160px;height:40px"></div><script>const root=host.attachShadow({mode:'closed'});root.innerHTML=\`<span id="source" style="font:20px sans-serif">Drag text</span>\`;const source=root.getElementById('source');source.addEventListener('dragstart',()=>{window.log+='1'});const range=document.createRange();range.selectNodeContents(source);const sel=getSelection();sel.removeAllRanges();sel.addRange(range);const rect=range.getBoundingClientRect();window.dragPoint={x:rect.left+rect.width/2,y:rect.top+rect.height/2}</script><div id="target" ondragenter="log+='2'" ondragover="event.preventDefault();log+='3'" ondrop="event.preventDefault();log+='4'" style="position:absolute;left:300px;top:10px;width:60px;height:60px;background:gray">Target</div>`
            ]
          ] as const
        ) {
          it.effect(
            `enters the target while held and drops a drag from ${kind}`,
            () =>
              Effect.gen(function*() {
                const served = yield* site
                heldClosedShadowOrder.length = 0
                yield* Effect.scoped(Effect.gen(function*() {
                  const page = yield* Browser.newPage()
                  yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent(fixture)}`, {
                    waitUntil: "load"
                  })
                  const point = yield* page.evaluateInMainWorld(() =>
                    (window as unknown as { dragPoint: { x: number; y: number } }).dragPoint
                  )
                  yield* page.mouse.move(point)
                  yield* Effect.scoped(Effect.gen(function*() {
                    const held = yield* page.mouse.hold("left")
                    if (kind === "a text selection inside a closed shadow root") {
                      yield* holdForSelectedTextDrag
                    }
                    yield* page.locator("#target").hover()
                    const whileHeld = yield* page.evaluateInMainWorld(() => (window as any).log)
                    assert.strictEqual(whileHeld, "12", heldClosedShadowOrder.join(", "))
                    yield* held.release
                  }))
                  const after = yield* page.evaluateInMainWorld(() => (window as any).log)
                  assert.strictEqual(after, "1234", heldClosedShadowOrder.join(", "))
                }))
              }),
            timeout
          )
        }
      })

      it.effect(
        "drops a dragTo from inside a closed shadow root when dragIntercepted arrives after the held move",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const order: Array<string> = []
            const backend = BrowserImpl.layer(Effect.fnUntraced(function*(sink) {
              const { transport } = yield* ChromiumLauncher.launch({ startupWindow: true, executablePath: executable })
              const releaseDrag = yield* Deferred.make<void>()
              const inbox = yield* Queue.unbounded<string, Transport.TransportError | Cause.Done>()
              yield* transport.messages.pipe(
                Stream.runForEach((message) => {
                  if (!message.includes("\"Input.dragIntercepted\"")) {
                    return Queue.offer(inbox, message).pipe(Effect.asVoid)
                  }
                  return Deferred.await(releaseDrag).pipe(
                    Effect.timeoutOption("150 millis"),
                    Effect.andThen(Effect.sync(() => {
                      order.push("dragIntercepted")
                    })),
                    Effect.andThen(Queue.offer(inbox, message)),
                    Effect.asVoid,
                    Effect.forkScoped
                  )
                }),
                Effect.matchCauseEffect({
                  onFailure: (cause) => Queue.failCause(inbox, cause),
                  onSuccess: () => Queue.end(inbox)
                }),
                Effect.forkScoped
              )
              return yield* CdpAdapter.connect(
                {
                  ...transport,
                  send: (message) =>
                    Effect.suspend(() => {
                      const wire = JSON.parse(message)
                      if (wire.method === "Input.dispatchMouseEvent") {
                        order.push(`mouse ${wire.params.type}`)
                        if (wire.params.type === "mouseReleased") {
                          return transport.send(message).pipe(
                            Effect.tap(() => Deferred.succeed(releaseDrag, undefined))
                          )
                        }
                      } else if (wire.method === "Input.dispatchDragEvent") order.push(`drag ${wire.params.type}`)
                      else if (wire.method === "Input.setInterceptDrags") {
                        order.push(`setInterceptDrags ${wire.params.enabled}`)
                      }
                      return transport.send(message)
                    }),
                  messages: Stream.fromQueue(inbox)
                },
                { sink, ownership: "launched" }
              )
            }))
            const fixture =
              `<script>window.log=''</script><div id="host" style="position:absolute;left:10px;top:10px;width:60px;height:60px"></div><script>host.attachShadow({mode:'closed'}).innerHTML=\`<div id="source" draggable="true" ondragstart="window.log+='1'" style="width:60px;height:60px;background:red">Source</div>\`</script><div id="target" ondragenter="log+='2'" ondragover="event.preventDefault();log+='3'" ondrop="event.preventDefault();log+='4'" style="position:absolute;left:300px;top:10px;width:60px;height:60px;background:gray">Target</div>`
            yield* Effect.gen(function*() {
              const page = yield* Browser.newPage()
              yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent(fixture)}`, { waitUntil: "load" })
              yield* page.locator("#host").dragTo(page.locator("#target"))
              const log = yield* page.evaluateInMainWorld(() => (window as any).log)
              assert.strictEqual(log, "1234", order.join(", "))

              // The pressed node is a light-DOM child distributed into the draggable host.
              order.length = 0
              const slotted = `<div id="host" draggable="true" style="width:80px;height:80px">
                <span style="display:block;width:80px;height:80px">Source</span></div>
                <script>host.attachShadow({mode:"closed"}).innerHTML="<slot></slot>"</script>
                <div id="target" style="width:80px;height:80px" ondragover="event.preventDefault()"
                  ondrop="this.textContent='Dropped'">Target</div>`
              yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent(slotted)}`, { waitUntil: "load" })
              yield* page.locator("#host").dragTo(page.locator("#target"))
              assert.strictEqual(
                yield* page.locator("#target").evaluate((el) => el.textContent),
                "Dropped",
                order.join(", ")
              )

              // The host starts the drag. A document bubble listener sees it and stops further propagation.
              order.length = 0
              const stopped = `<div id="host" draggable="true" style="width:80px;height:80px"></div>
                <script>
                  host.attachShadow({mode:"closed"}).innerHTML='<div style="width:80px;height:80px">Source</div>';
                  document.addEventListener("dragstart", event => event.stopPropagation());
                </script>
                <div id="target" style="width:80px;height:80px" ondragover="event.preventDefault()"
                  ondrop="this.textContent='Dropped'">Target</div>`
              yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent(stopped)}`, { waitUntil: "load" })
              yield* page.locator("#host").dragTo(page.locator("#target"))
              assert.strictEqual(
                yield* page.locator("#target").evaluate((el) => el.textContent),
                "Dropped",
                order.join(", ")
              )
            }).pipe(Effect.provide(backend))
          }),
        timeout
      )

      it.layer(Chromium.layer({ executablePath: executable }), { timeout })("closed shadow root drags", (it) => {
        it.effect(
          "enters while held and drops a drag from nested closed shadow roots on a scrolled page",
          () =>
            Effect.gen(function*() {
              const served = yield* site
              const fixture =
                `<body style="margin:0"><script>window.log=''</script><div style="height:1000px"></div><div id="outer" style="position:relative;left:10px;width:60px;height:60px"></div><div id="target" ondragenter="log+='2'" ondragover="event.preventDefault();log+='3'" ondrop="event.preventDefault();log+='4'" style="position:relative;left:300px;top:-60px;width:60px;height:60px;background:gray">Target</div><div style="height:1000px"></div><script>const r1=outer.attachShadow({mode:'closed'});r1.innerHTML='<div id="inner" style="width:60px;height:60px"></div>';const r2=r1.getElementById('inner').attachShadow({mode:'closed'});r2.innerHTML='<div id="source" draggable="true" ondragstart="window.log+=\\'1\\'" style="width:60px;height:60px;background:red">Source</div>';window.scrollTo(0,950);const rect=r2.getElementById('source').getBoundingClientRect();window.dragPoint={x:rect.left+rect.width/2,y:rect.top+rect.height/2}</script></body>`
              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* Browser.newPage()
                yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent(fixture)}`, { waitUntil: "load" })
                const point = yield* page.evaluateInMainWorld(() =>
                  (window as unknown as { dragPoint: { x: number; y: number } }).dragPoint
                )
                yield* page.mouse.move(point)
                yield* Effect.scoped(Effect.gen(function*() {
                  const held = yield* page.mouse.hold("left")
                  yield* page.locator("#target").hover()
                  assert.strictEqual(yield* page.evaluateInMainWorld(() => (window as any).log), "12")
                  yield* held.release
                }))
                assert.strictEqual(yield* page.evaluateInMainWorld(() => (window as any).log), "1234")
              }))
            }),
          timeout
        )

        it.effect(
          "enters while held and drops a drag from a closed shadow root inside a cross-site iframe",
          () =>
            Effect.gen(function*() {
              const served = yield* site
              const child =
                `<body style="margin:0"><script>window.log=''</script><div style="height:300px"></div><div id="host" style="position:relative;left:10px;width:60px;height:60px"></div><div id="target" ondragenter="log+='2'" ondragover="event.preventDefault();log+='3'" ondrop="event.preventDefault();log+='4'" style="position:relative;left:220px;top:-60px;width:60px;height:60px;background:gray">Target</div><div style="height:400px"></div><script>host.attachShadow({mode:'closed'}).innerHTML='<div id="source" draggable="true" ondragstart="window.log+=\\'1\\'" style="width:60px;height:60px;background:red">Source</div>';window.scrollTo(0,260)</script></body>`
              const childUrl = `${served.crossSite}/fixture?html=${encodeURIComponent(child)}`
              const fixture =
                `<body style="margin:0"><iframe style="position:absolute;left:100px;top:80px;width:400px;height:220px;border:0" src="${childUrl}"></iframe></body>`
              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* Browser.newPage()
                yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent(fixture)}`, { waitUntil: "load" })
                const frame = page.frame(page.locator("iframe"))
                const resolved = yield* frame.resolve
                yield* frame.locator("#host").hover()
                yield* Effect.scoped(Effect.gen(function*() {
                  const held = yield* page.mouse.hold("left")
                  yield* frame.locator("#target").hover()
                  assert.strictEqual(yield* resolved.evaluateInMainWorld(() => (window as any).log), "12")
                  yield* held.release
                }))
                assert.strictEqual(yield* resolved.evaluateInMainWorld(() => (window as any).log), "1234")
              }))
            }),
          timeout
        )

        it.effect(
          "observes an abandoned drag in a closed root reused after document.open()",
          () =>
            Effect.gen(function*() {
              const served = yield* site
              const fixture = `<div id="host"></div><script>
                const root = host.attachShadow({mode:"closed"});
                root.innerHTML = '<div draggable="true" style="width:80px;height:80px">Source</div>';
                window.replaceDocument = () => {
                  const saved = host;
                  document.open();
                  document.write("<body></body>");
                  document.close();
                  document.body.append(saved);
                  root.firstChild.ondragstart = event => event.target.remove();
                };
              </script>`
              const page = yield* Browser.newPage()
              yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent(fixture)}`, { waitUntil: "load" })
              yield* page.mouse.move({ x: 30, y: 30 })
              const first = yield* page.mouse.hold("left")
              yield* page.mouse.move({ x: 31, y: 30 })
              yield* first.release
              yield* page.evaluateInMainWorld(() =>
                (window as unknown as { replaceDocument(): void }).replaceDocument()
              )
              const second = yield* page.mouse.hold("left")
              yield* page.mouse.move({ x: 200, y: 30 }).pipe(Deadline.within("3 seconds"))
              yield* second.release
              assert.isTrue(yield* page.evaluateInMainWorld(() => document.querySelector("#host")!.clientHeight === 0))
            }),
          timeout
        )

        it.effect(
          "finishes a held move when a closed-root capture listener removes the source and stops dragstart",
          () =>
            Effect.gen(function*() {
              const served = yield* site
              const fixture = `<div id="host"></div><script>
                const root = host.attachShadow({mode:"closed"});
                root.innerHTML = '<div draggable="true" style="width:80px;height:80px">Source</div>';
                root.addEventListener("dragstart", event => {
                  event.stopImmediatePropagation();
                  event.target.remove();
                }, true);
              </script>`
              const page = yield* Browser.newPage()
              yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent(fixture)}`, { waitUntil: "load" })
              yield* page.mouse.move({ x: 30, y: 30 })
              const held = yield* page.mouse.hold("left")
              yield* page.mouse.move({ x: 200, y: 30 }).pipe(Deadline.within("3 seconds"))
              yield* held.release
              assert.isTrue(yield* page.evaluateInMainWorld(() => document.querySelector("#host")!.clientHeight === 0))
            }),
          timeout
        )

        it.effect(
          "finishes a held move when dragstart hides a closed-shadow-tree source with display: none",
          () =>
            Effect.gen(function*() {
              const served = yield* site
              const fixture =
                `<script>window.log=''</script><div id="host" style="position:absolute;left:10px;top:10px;width:60px;height:60px"></div><script>host.attachShadow({mode:'closed'}).innerHTML=\`<div id="source" draggable="true" ondragstart="window.log+='1';this.style.display='none'" style="width:60px;height:60px;background:red">Source</div>\`</script><div id="target" style="position:absolute;left:300px;top:10px;width:60px;height:60px">Target</div>`
              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* Browser.newPage()
                yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent(fixture)}`, { waitUntil: "load" })
                yield* page.mouse.move({ x: 40, y: 40 })
                yield* Effect.scoped(Effect.gen(function*() {
                  const held = yield* page.mouse.hold("left")
                  yield* page.locator("#target").hover().pipe(Deadline.within("3 seconds"))
                  yield* held.release
                }))
                assert.strictEqual(yield* page.evaluateInMainWorld(() => (window as any).log), "1")
              }))
            }),
          timeout
        )
      })

      it.effect("leaves a cross-site frame's drag target on Escape", () =>
        Effect.gen(function*() {
          const served = yield* site
          const order: Array<string> = []
          yield* Effect.gen(function*() {
            const page = yield* Browser.newPage()
            const child =
              `<body data-log=""><script>for(const t of ['dragenter','dragleave','dragend'])addEventListener(t,e=>document.body.dataset.log+=t+'@'+e.target.id+' ',true)</script><div id="source" draggable="true" style="position:absolute;left:10px;top:10px;width:60px;height:60px;background:red">Source</div><div id="target" ondragover="event.preventDefault()" style="position:absolute;left:200px;top:10px;width:60px;height:60px;background:gray">Target</div></body>`
            const childUrl = `${served.crossSite}/fixture?html=${encodeURIComponent(child)}`
            const fixture =
              `<script>window.parentEnters=0;addEventListener('dragenter',()=>parentEnters++)</script><div style="position:absolute;left:0;top:0;width:100px;height:100px">Edge</div><iframe style="position:absolute;left:100px;top:100px;width:400px;height:200px;border:0" src="${childUrl}"></iframe>`
            yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent(fixture)}`)
            const frame = page.frame(page.locator("iframe"))
            yield* frame.locator("#source").hover()
            yield* Effect.scoped(Effect.gen(function*() {
              const held = yield* page.mouse.hold("left")
              yield* frame.locator("#target").hover()
              yield* page.keyboard.press("Escape")
              yield* held.release
            }))
            const log = yield* frame.locator("body").evaluate((el) => el.getAttribute("data-log"))
            assert.include(log!, "dragleave@target", order.join(", "))
            assert.strictEqual(yield* page.evaluateInMainWorld(() => (window as any).parentEnters), 0)
          }).pipe(Effect.provide(recordingDrags(order)))
        }), timeout)

      it.effect("finishes a held move when dragstart removes the source", () =>
        Effect.gen(function*() {
          const served = yield* site
          const order: Array<string> = []
          yield* Effect.gen(function*() {
            const page = yield* Browser.newPage()
            const fixture = dragFixture.replace("log+='1'", "log+='1';this.remove()")
            yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent(fixture)}`)
            yield* page.locator("#source").hover()
            yield* Effect.scoped(Effect.gen(function*() {
              const held = yield* page.mouse.hold("left")
              yield* page.locator("#target").hover().pipe(Deadline.within("3 seconds"))
              yield* held.release
            }))
            assert.strictEqual(yield* page.evaluateInMainWorld(() => (window as any).log), "1", order.join(", "))
          }).pipe(Effect.provide(recordingDrags(order)))
        }), timeout)

      it.effect("finishes a held move when dragstart replaces the document", () =>
        Effect.gen(function*() {
          const served = yield* site
          const order: Array<string> = []
          yield* Effect.gen(function*() {
            const page = yield* Browser.newPage()
            const fixture = dragFixture.replace(
              "log+='1'",
              "log+='1';document.open();document.write('Replaced');document.close()"
            )
            yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent(fixture)}`)
            yield* page.locator("#source").hover()
            yield* Effect.scoped(Effect.gen(function*() {
              const held = yield* page.mouse.hold("left")
              yield* page.locator("#target").hover().pipe(Deadline.within("3 seconds"))
              yield* held.release
            }))
            assert.strictEqual(yield* page.evaluateInMainWorld(() => (window as any).log), "1", order.join(", "))
          }).pipe(Effect.provide(recordingDrags(order)))
        }), timeout)

      for (const replacement of ["navigation", "setContent"] as const) {
        it.effect(`watches dragstart after ${replacement}`, () =>
          Effect.gen(function*() {
            const served = yield* site
            const order: Array<string> = []
            yield* Effect.gen(function*() {
              const page = yield* Browser.newPage()
              const url = `${served.origin}/fixture?html=${encodeURIComponent(dragFixture)}`
              yield* page.goto(url)
              yield* page.locator("#source").dragTo(page.locator("#target"))
              if (replacement === "navigation") yield* page.goto(url + "&again=1")
              else yield* page.setContent(dragFixture)
              yield* page.locator("#source").hover()
              yield* Effect.scoped(Effect.gen(function*() {
                const held = yield* page.mouse.hold("left")
                yield* page.locator("#target").hover()
                assert.strictEqual(yield* page.evaluateInMainWorld(() => (window as any).log), "12", order.join(", "))
                yield* held.release
              }))
            }).pipe(Effect.provide(recordingDrags(order)))
          }), timeout)
      }

      for (
        const [kind, source] of [
          ["cleared data", `<div draggable="true" ondragstart="event.dataTransfer.clearData()">Source</div>`],
          ["default link", `<a href="/destination">Source</a>`],
          [
            "default image",
            `<img src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='60' height='60'%3E%3Crect width='60' height='60' fill='red'/%3E%3C/svg%3E">`
          ]
        ]
      ) {
        it.effect(`drops an HTML drag with ${kind}`, () =>
          Effect.gen(function*() {
            const served = yield* site
            const order: Array<string> = []
            yield* Effect.gen(function*() {
              const page = yield* Browser.newPage()
              const fixture =
                `<style>#source>*{display:block;width:60px;height:60px}#source{position:absolute;left:10px;top:10px}</style><script>window.log=''</script><div id="source">${source}</div><div id="target" ondragover="event.preventDefault()" ondrop="event.preventDefault();log='drop'" style="position:absolute;left:300px;top:10px;width:60px;height:60px">Target</div>`
              yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent(fixture)}`)
              yield* page.locator("#source > *").dragTo(page.locator("#target")).pipe(Deadline.within("3 seconds"))
              assert.strictEqual(yield* page.evaluateInMainWorld(() => (window as any).log), "drop", order.join(", "))
            }).pipe(Effect.provide(recordingDrags(order)))
          }), timeout)
      }

      it.effect(
        "drops an HTML drag from a cross-site frame onto its parent",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const order: Array<string> = []
            yield* Effect.gen(function*() {
              const page = yield* Browser.newPage()
              const fixture = (origin: string, html: string) => `${origin}/fixture?html=${encodeURIComponent(html)}`
              const child = fixture(
                served.crossSite,
                `<div id="source" draggable="true" style="position:absolute;left:10px;top:10px;width:40px;height:40px;background:red">Source</div>`
              )
              yield* page.goto(
                fixture(
                  served.origin,
                  `<script>window.log=''</script><iframe style="margin:30px;width:300px;height:200px" src="${child}"></iframe><div id="target" ondragenter="log+='2'" ondragover="event.preventDefault();log+='3'" ondrop="event.preventDefault();log+='4'" style="position:absolute;left:500px;top:50px;width:80px;height:80px;background:gray">Target</div>`
                )
              )
              const frame = page.frame(page.locator("iframe"))
              yield* frame.locator("#source").dragTo(page.locator("#target")).pipe(Deadline.within("10 seconds"))
              const log = yield* page.evaluateInMainWorld(() => (window as any).log)
              assert.strictEqual(log, "234", order.join(", "))
            }).pipe(Effect.provide(recordingDrags(order)))
          }),
        timeout
      )

      it.effect(
        "releases cross-site mouse capture after an HTML drop",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const order: Array<string> = []
            yield* Effect.gen(function*() {
              const page = yield* Browser.newPage()
              const fixture = (origin: string, html: string) => `${origin}/fixture?html=${encodeURIComponent(html)}`
              const child = fixture(
                served.crossSite,
                `<div id="source" draggable="true" style="position:absolute;left:10px;top:10px;width:40px;height:40px;background:red">Source</div>`
              )
              yield* page.goto(
                fixture(
                  served.origin,
                  `<script>window.log=''</script><iframe style="margin:30px;width:300px;height:200px" src="${child}"></iframe><div id="target" ondragenter="log+='2'" ondragover="event.preventDefault();log+='3'" ondrop="event.preventDefault();log+='4'" style="position:absolute;left:500px;top:50px;width:80px;height:80px;background:gray">Target</div>`
                )
              )
              const frame = page.frame(page.locator("iframe"))
              yield* frame.locator("#source").dragTo(page.locator("#target")).pipe(Deadline.within("10 seconds"))
              const log = yield* page.evaluateInMainWorld(() => (window as any).log)
              assert.strictEqual(log, "234", order.join(", "))
              yield* page.evaluateInMainWorld(() => {
                ;(window as any).moved = false
                document.querySelector("#target")!.addEventListener("mousemove", () => {
                  ;(window as any).moved = true
                })
              })
              yield* page.locator("#target").hover()
              assert.strictEqual(yield* page.evaluateInMainWorld(() => (window as any).moved), true, order.join(", "))
            }).pipe(Effect.provide(recordingDrags(order)))
          }),
        timeout
      )

      it.effect(
        "clicks a cross-site child nested inside another cross-site frame",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const backend = BrowserImpl.layer(Effect.fnUntraced(function*(sink) {
              const { transport } = yield* ChromiumLauncher.launch({ startupWindow: true, executablePath: executable })
              return yield* CdpAdapter.connect(transport, { sink, ownership: "launched" })
            }))
            yield* Effect.gen(function*() {
              const page = yield* Browser.newPage()
              const fixture = (origin: string, html: string) => `${origin}/fixture?html=${encodeURIComponent(html)}`
              const child = fixture(
                served.origin,
                `<button style="margin:17px" onclick="this.textContent='Clicked'">Go</button>`
              )
              const wrapper = fixture(served.crossSite, `<iframe style="margin:23px" src="${child}"></iframe>`)
              yield* page.goto(
                fixture(
                  served.origin,
                  `<iframe style="margin:31px;width:500px;height:350px" src="${wrapper}"></iframe>`
                )
              )
              const outer = page.frame(page.locator("iframe"))
              const inner = outer.frame(outer.locator("iframe"))
              yield* inner.getByRole("button").click().pipe(Deadline.within("3 seconds"))
              yield* inner.getByRole("button").pipe(Expect.toHaveText("Clicked"))
            }).pipe(Effect.provide(backend))
          }),
        timeout
      )

      for (const crossSite of [false, true]) {
        it.effect(
          `keeps click acknowledgments sequential on a page with a ${crossSite ? "cross-site" : "same-site"} frame`,
          () =>
            Effect.gen(function*() {
              const served = yield* site
              const pending = new Set<number>()
              const sent: Array<string> = []
              const backend = BrowserImpl.layer(Effect.fnUntraced(function*(sink) {
                const { transport } = yield* ChromiumLauncher.launch({
                  startupWindow: true,
                  executablePath: executable
                })
                return yield* CdpAdapter.connect(
                  {
                    ...transport,
                    send: (message) =>
                      Effect.suspend(() => {
                        const wire = JSON.parse(message)
                        if (wire.method === "Input.dispatchMouseEvent") {
                          assert.strictEqual(
                            pending.size,
                            0,
                            "the preceding input must be acknowledged before the next send"
                          )
                          pending.add(wire.id)
                          sent.push(wire.params.type)
                        }
                        return transport.send(message)
                      }),
                    messages: transport.messages.pipe(Stream.map((message) => {
                      pending.delete(JSON.parse(message).id)
                      return message
                    }))
                  },
                  { sink, ownership: "launched" }
                )
              }))
              yield* Effect.gen(function*() {
                const page = yield* Browser.newPage()
                const child =
                  `<body style="margin:0"><button style="width:100px;height:100px" onclick="this.textContent=String(Number(this.textContent)+1)">0</button><script>for(const type of ['mousemove','mousedown','mouseup','click'])document.addEventListener(type,e=>document.body.setAttribute('data-events',(document.body.getAttribute('data-events')||'')+e.type+','),true)</script>`
                const childUrl = `${crossSite ? served.crossSite : served.origin}/fixture?html=${
                  encodeURIComponent(child)
                }`
                const parent = `<body style="margin:0"><iframe style="border:0" src="${childUrl}"></iframe>`
                yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent(parent)}`, { waitUntil: "load" })
                const frame = page.frame(page.locator("iframe"))
                yield* frame.getByRole("button").pipe(Expect.toHaveText("0"))
                const snapshot = yield* page.snapshot()
                const button = [...snapshot.refs].find(([ref, node]) =>
                  ref.startsWith("f1") && node.role.role === "button"
                )!
                yield* snapshot.ref(button[0]).click()
                yield* frame.getByRole("button").pipe(Expect.toHaveText("1"))
                // Coordinate input has no frame argument: the page's frame tree must protect it too.
                yield* page.mouse.click({ x: 50, y: 50 })
                yield* frame.getByRole("button").pipe(Expect.toHaveText("2"))
                assert.strictEqual(
                  yield* frame.locator("body").evaluate((el) => el.getAttribute("data-events")),
                  "mousemove,mousedown,mouseup,click,mousemove,mousedown,mouseup,click,"
                )
                assert.deepStrictEqual(sent, [
                  "mouseMoved",
                  "mousePressed",
                  "mouseReleased",
                  "mouseMoved",
                  "mousePressed",
                  "mouseReleased"
                ])
                assert.strictEqual(pending.size, 0)
              }).pipe(Effect.provide(backend))
            }),
          timeout
        )
      }

      it.effect(
        "returns the click deadline while a cleanup reply is outstanding, then resends that unconfirmed release before the next click",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const cleanupSent = yield* Deferred.make<void>()
            let pressId: number | undefined
            let cleanupId: number | undefined
            const sent: Array<string> = []
            const backend = BrowserImpl.layer(Effect.fnUntraced(function*(sink) {
              const { transport } = yield* ChromiumLauncher.launch({ startupWindow: true, executablePath: executable })
              return yield* CdpAdapter.connect(
                {
                  ...transport,
                  send: Effect.fnUntraced(function*(message: string) {
                    const wire = JSON.parse(message)
                    if (wire.method === "Input.dispatchMouseEvent") {
                      sent.push(wire.params.type)
                      if (wire.params.type === "mousePressed" && pressId === undefined) pressId = wire.id
                      if (wire.params.type === "mouseReleased" && cleanupId === undefined) cleanupId = wire.id
                    }
                    yield* transport.send(message)
                  }),
                  messages: transport.messages.pipe(
                    Stream.tap((message) => {
                      const wire = JSON.parse(message)
                      return wire.id === cleanupId && cleanupId !== undefined
                        ? Deferred.succeed(cleanupSent, undefined)
                        : Effect.void
                    }),
                    Stream.filter((message) => {
                      const wire = JSON.parse(message)
                      return (pressId === undefined || wire.id !== pressId) &&
                        (cleanupId === undefined || wire.id !== cleanupId)
                    })
                  )
                },
                { sink, ownership: "launched" }
              )
            }))
            yield* Effect.gen(function*() {
              const page = yield* Browser.newPage()
              yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent("<button id=\"go\">Go</button>")}`)
              const target = page.locator("#go")
              const click = yield* target.click().pipe(
                Deadline.within("1 second"),
                Protocol.withCommandTimeout("3 seconds"),
                Effect.forkChild
              )
              yield* Deferred.await(cleanupSent).pipe(Effect.timeout("5 seconds"))
              const finished = yield* Fiber.await(click).pipe(Effect.timeoutOption("500 millis"))
              assert.isTrue(
                Option.isSome(finished),
                "the operation deadline must not wait for the cleanup reply timeout"
              )
              const error = yield* Fiber.join(click).pipe(Effect.flip)
              assert.isTrue(Deadline.isTimeout(error))
              yield* target.click()
              assert.deepStrictEqual(sent, [
                "mouseMoved",
                "mousePressed",
                "mouseReleased",
                "mouseReleased",
                "mouseMoved",
                "mousePressed",
                "mouseReleased"
              ])
            }).pipe(Effect.provide(backend))
          }),
        timeout
      )

      for (const failure of ["cleanup", "normal", "unanswered cleanup", "page closed"] as const) {
        it.effect(
          failure === "page closed"
            ? "ends an unanswered cleanup with its page after the next gesture deadline expires"
            : `records a rejected ${failure} release before the next click`,
          () =>
            Effect.gen(function*() {
              const served = yield* site
              const rejected = yield* Deferred.make<void>()
              let pressId: number | undefined
              let cleanupId: number | undefined
              let cleanupRejected = false
              const sent: Array<string> = []
              const backend = BrowserImpl.layer(Effect.fnUntraced(function*(sink) {
                const { transport } = yield* ChromiumLauncher.launch({
                  startupWindow: true,
                  executablePath: executable
                })
                return yield* CdpAdapter.connect(
                  {
                    ...transport,
                    send: Effect.fnUntraced(function*(message: string) {
                      const wire = JSON.parse(message)
                      if (wire.method === "Input.dispatchMouseEvent") {
                        sent.push(wire.params.type)
                        if (wire.params.type === "mousePressed" && pressId === undefined) pressId = wire.id
                        if (wire.params.type === "mouseReleased" && cleanupId === undefined) {
                          cleanupId = wire.id
                          // Chromium rejects this command without delivering the mouse release.
                          wire.params.type = "invalid-release-type"
                          return yield* transport.send(JSON.stringify(wire))
                        }
                      }
                      yield* transport.send(message)
                    }),
                    messages: transport.messages.pipe(
                      Stream.map((message) => {
                        const wire = JSON.parse(message)
                        if (wire.id === cleanupId && cleanupId !== undefined) cleanupRejected = wire.error !== undefined
                        // The press reached the page, but its acknowledgment is replaced with a rejection.
                        return failure !== "normal" && wire.id === pressId && pressId !== undefined
                          ? JSON.stringify({
                            id: wire.id,
                            sessionId: wire.sessionId,
                            error: { code: -32000, message: "test rejection after press" }
                          })
                          : message
                      }),
                      Stream.tap((message) => {
                        const wire = JSON.parse(message)
                        return wire.id === cleanupId && cleanupId !== undefined
                          ? Deferred.succeed(rejected, undefined)
                          : Effect.void
                      }),
                      Stream.filter((message) =>
                        (failure !== "unanswered cleanup" && failure !== "page closed") || cleanupId === undefined ||
                        JSON.parse(message).id !== cleanupId
                      )
                    )
                  },
                  { sink, ownership: "launched" }
                )
              }))
              yield* Effect.gen(function*() {
                const page = yield* Browser.newPage()
                const html =
                  `<button id="go">Go</button><script>window.inputLog=[];for(const type of ["mousedown","mouseup"])document.addEventListener(type,e=>inputLog.push(e.type))</script>`
                yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent(html)}`, { waitUntil: "load" })
                const target = page.locator("#go")
                assert(target instanceof LocatorImpl)
                // Only the unanswered cleanup needs a short command bound, to end the release whose reply is dropped.
                // The click's work detached from it inherits the bound too, as the engine's install does, so the
                // engine is installed first: under the bound, a renderer slow to create its world would fail the
                // click before the press.
                if (failure === "unanswered cleanup") assert.strictEqual(yield* target.count, 1)
                const error = yield* (failure === "unanswered cleanup"
                  ? target.click().pipe(Protocol.withCommandTimeout("300 millis"))
                  : failure === "page closed"
                  ? target.click().pipe(Protocol.withCommandTimeout(Infinity))
                  : target.click()).pipe(Effect.flip)
                assert(
                  error._tag === "LocatorError" && error.reason._tag === "BackendFailure" &&
                    error.reason.method === "Input.dispatchMouseEvent",
                  `the click must fail at the input the case rejects, not at ${error.message}`
                )
                yield* Deferred.await(rejected).pipe(Effect.timeout("5 seconds"))
                assert.isTrue(cleanupRejected, "the browser rejected the cleanup release")
                assert.deepStrictEqual(yield* page.evaluateInMainWorld(() => (window as any).inputLog), ["mousedown"])
                if (failure === "page closed") {
                  const cleanup = target.owner.page.inputState.cleanups[0]!
                  assert.isDefined(cleanup)
                  const blocked = yield* target.click().pipe(Deadline.within("200 millis"), Effect.flip)
                  assert.isTrue(Deadline.isTimeout(blocked))
                  assert.strictEqual(sent.length, 3, "the next gesture must not overtake the cleanup")
                  yield* page.close()
                  yield* Deferred.await(cleanup.done).pipe(Effect.timeout("2 seconds"))
                  assert.isTrue(cleanup.finished)
                  return
                }
                if (failure !== "unanswered cleanup") {
                  assert.isTrue(
                    Option.isSome(target.owner.page.inputState.broken),
                    "failed adapter cleanup must retain the uncertain release"
                  )
                }
                yield* target.click()
                assert.deepStrictEqual(sent, [
                  "mouseMoved",
                  "mousePressed",
                  "mouseReleased",
                  "mouseReleased",
                  "mouseMoved",
                  "mousePressed",
                  "mouseReleased"
                ])
                assert.isTrue(Option.isNone(target.owner.page.inputState.broken))
              }).pipe(Effect.provide(backend))
            }),
          timeout
        )
      }

      for (
        const stop of [
          "interrupted",
          "mouse interrupted",
          "rejected",
          "deadline",
          "release interrupted",
          "release deadline"
        ] as const
      ) {
        it.effect(
          stop.startsWith("release")
            ? `a click ${stop} with its release reply outstanding resends that unconfirmed release before the next gesture`
            : `a click ${stop} with its press reply outstanding releases once, and the next gesture works`,
          () =>
            Effect.gen(function*() {
              const served = yield* site
              const blocked = yield* Deferred.make<void>()
              let pendingId: number | undefined
              const sent: Array<string> = []
              const backend = BrowserImpl.layer(Effect.fnUntraced(function*(sink) {
                const { transport } = yield* ChromiumLauncher.launch({
                  startupWindow: true,
                  executablePath: executable
                })
                return yield* CdpAdapter.connect(
                  {
                    ...transport,
                    send: Effect.fnUntraced(function*(message: string) {
                      const wire = JSON.parse(message)
                      if (wire.method === "Input.dispatchMouseEvent") {
                        if (
                          wire.params.type === (stop.startsWith("release") ? "mouseReleased" : "mousePressed") &&
                          pendingId === undefined
                        ) pendingId = wire.id
                        sent.push(wire.params.type)
                      }
                      yield* transport.send(message)
                    }),
                    // Observe that Chromium answered before withholding the selected reply. In the release cases,
                    // the page has already received mouseup; cancellation must not dispatch another one.
                    messages: transport.messages.pipe(
                      Stream.tap((message) =>
                        pendingId !== undefined && JSON.parse(message).id === pendingId
                          ? Deferred.succeed(blocked, undefined)
                          : Effect.void
                      ),
                      Stream.filter((message) =>
                        stop === "rejected" || pendingId === undefined || JSON.parse(message).id !== pendingId
                      ),
                      Stream.map((message) => {
                        const wire = JSON.parse(message)
                        return wire.id === pendingId && pendingId !== undefined
                          ? JSON.stringify({
                            id: wire.id,
                            sessionId: wire.sessionId,
                            error: { code: -32000, message: "test rejection after press" }
                          })
                          : message
                      })
                    )
                  },
                  { sink, ownership: "launched" }
                )
              }))
              yield* Effect.gen(function*() {
                const page = yield* Browser.newPage()
                const html =
                  `<button id="go">Go</button><script>window.log=[];window.trusted=true;for(const type of ['mousedown','mouseup','click'])document.getElementById('go').addEventListener(type,e=>{log.push(e.type);window.trusted&&=e.isTrusted});</script>`
                yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent(html)}`, { waitUntil: "load" })
                // A click at a point has no checks of its own, and input before the page has rendered is lost,
                // though the browser answers it; the test's raw click starts after two rendering updates
                yield* page.evaluateInMainWorld(() =>
                  new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
                )
                const target = page.locator("#go")
                assert(target instanceof LocatorImpl)
                const click = yield* Effect.gen(function*() {
                  if (stop === "mouse interrupted") yield* page.mouse.click({ x: 20, y: 20 })
                  else yield* target.click()
                }).pipe(
                  Deadline.within(stop.endsWith("deadline") ? "2 seconds" : "10 seconds"),
                  Effect.forkChild
                )
                yield* Deferred.await(blocked)
                if (stop.endsWith("interrupted")) {
                  yield* Fiber.interrupt(click)
                } else {
                  const error = yield* Fiber.join(click).pipe(Effect.flip)
                  if (stop.endsWith("deadline")) assert.isTrue(Deadline.isTimeout(error), String(error))
                  else assert.strictEqual(error._tag, "LocatorError")
                }
                // A release written whose reply never came is unconfirmed, and is sent again first; a press's
                // cleanup release the browser accepted is not
                const resent = stop.startsWith("release")
                assert.strictEqual(Option.isSome(target.owner.page.inputState.broken), resent)
                yield* target.click()
                assert.deepStrictEqual(sent, [
                  "mouseMoved",
                  "mousePressed",
                  "mouseReleased",
                  ...(resent ? ["mouseReleased"] : []),
                  "mouseMoved",
                  "mousePressed",
                  "mouseReleased"
                ])
                assert.isTrue(Option.isNone(target.owner.page.inputState.broken))
                assert.isTrue(yield* page.evaluateInMainWorld(() => (window as any).trusted))
                assert.deepStrictEqual(yield* page.evaluateInMainWorld(() => (window as any).log), [
                  "mousedown",
                  "mouseup",
                  "click",
                  ...(resent ? ["mouseup"] : []),
                  "mousedown",
                  "mouseup",
                  "click"
                ])
              }).pipe(Effect.provide(backend))
            }),
          timeout
        )
      }

      it.effect(
        "ends a crashed page with PageCrashed; a second client on the same browser crashes it",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const facts = makeRecorder()
            const { launched, transport } = yield* ChromiumLauncher.launchWithPort({
              startupWindow: true,
              executablePath: executable
            })
            const adapter = yield* CdpAdapter.connect(transport, { sink: facts.sink, ownership: "launched" })
            assertPinned("Chromium", adapter.info.version, chromium.version)
            // Probe 25: CDP takes several clients at once. Capture creation identity before navigation.
            const { port, browserPath } = yield* DevToolsActivePort.read(launched.userDataDir)
            const other = yield* CdpConnection.make(yield* Transport.webSocket(`ws://127.0.0.1:${port}${browserPath}`))
            const targets = Target.getTargets({}).pipe(
              Protocol.on(other.browser),
              Effect.map(({ targetInfos }) => targetInfos.map((info) => ({ ...info, url: "", title: "about:blank" })))
            )
            const before = new Set((yield* targets).map((info) => info.targetId))
            const page = yield* adapter.createPage(adapter.defaultContext)
            const created = (yield* targets).filter((info) => info.type === "page" && !before.has(info.targetId))
            assert.lengthOf(created, 1)
            const target = created[0]!
            const url = `${served.origin}/crash-me`
            const navigation = yield* adapter.navigate(page, url, {
              referrer: Option.none(),
              referrerPolicy: Option.none()
            })
            yield* facts.when("NavigationEnded", (fact) => fact.navigation === navigation)
            assert.isTrue((yield* targets).some((info) => info.targetId === target.targetId))
            const { sessionId } = yield* Target.attachToTarget({ targetId: target.targetId, flatten: true }).pipe(
              Protocol.on(other.browser)
            )
            // Page.crash can remain pending until cleanup, so observe its outcome without waiting for a reply.
            yield* Page.crash().pipe(
              Protocol.on(yield* other.session(sessionId)),
              Effect.exit,
              Effect.flatMap((exit) => Effect.log("Page.crash outcome", exit)),
              Effect.forkChild
            )
            const removed = yield* facts.when("NavigableRemoved", (fact) => fact.navigable === page)
            assert.deepStrictEqual(removed.reason, new L1Target.PageCrashed({}))
          }),
        timeout
      )

      it.effect(
        "connects to a browser with a crashed tab and lists its live pages",
        () =>
          Effect.gen(function*() {
            const { launched } = yield* ChromiumLauncher.launchWithPort({
              startupWindow: true,
              executablePath: executable
            })
            const { port, browserPath } = yield* DevToolsActivePort.read(launched.userDataDir)
            const other = yield* CdpConnection.make(yield* Transport.webSocket(`ws://127.0.0.1:${port}${browserPath}`))
            const crashed = yield* other.browser.subscribe(Target.targetCrashed)
            yield* Target.setDiscoverTargets({ discover: true }).pipe(Protocol.on(other.browser))
            const { targetId } = yield* Target.createTarget({ url: "about:blank" }).pipe(Protocol.on(other.browser))
            const { sessionId } = yield* Target.attachToTarget({ targetId, flatten: true }).pipe(
              Protocol.on(other.browser)
            )
            // Page.crash can remain pending until cleanup, so wait for the crash rather than its reply. Chromium
            // refuses it while the page has a navigation pending, so the tab stays on about:blank.
            yield* Page.crash().pipe(Protocol.on(yield* other.session(sessionId)), Effect.exit, Effect.forkChild)
            yield* crashed.pipe(Stream.filter((event) => event.targetId === targetId), Stream.runHead)
            const { targetInfos } = yield* Target.getTargets({}).pipe(Protocol.on(other.browser))
            // The launched tab, and the crashed one, which the browser still lists
            assert.lengthOf(targetInfos.filter((info) => info.type === "page"), 2)
            // The second connection lists only the launched tab, and reads it
            const urls = yield* Effect.gen(function*() {
              const browser = yield* Browser.Browser
              return yield* Effect.forEach(yield* browser.pages, (page) => page.url)
            }).pipe(
              Effect.provide(Chromium.layerConnect(`http://127.0.0.1:${port}`)),
              Effect.timeoutOption("10 seconds")
            )
            assert(Option.isSome(urls), "the connection didn't list and read its pages within 10 seconds")
            assert.deepStrictEqual(urls.value, ["about:blank"])
          }),
        timeout
      )

      it.effect(
        "does not stall page declarations or frame navigation after connecting with a crashed cross-site frame",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const { launched } = yield* ChromiumLauncher.launchWithPort({
              startupWindow: false,
              executablePath: executable
            })
            const { port, browserPath } = yield* DevToolsActivePort.read(launched.userDataDir)
            const other = yield* CdpConnection.make(yield* Transport.webSocket(`ws://127.0.0.1:${port}${browserPath}`))
            yield* Target.setDiscoverTargets({ discover: true }).pipe(Protocol.on(other.browser))
            yield* Effect.gen(function*() {
              const page = yield* Browser.newPage()
              const child = `${served.crossSite}/fixture?html=${encodeURIComponent("<p>child</p>")}`
              const url = `${served.origin}/fixture?html=${encodeURIComponent(`<iframe src="${child}"></iframe>`)}`
              yield* page.goto(url, { waitUntil: "load" })
              const before = yield* Target.getTargets({}).pipe(Protocol.on(other.browser))
              const iframe = before.targetInfos.find((info) => info.type === "iframe")
              assert.isDefined(iframe)
              const crashed = yield* other.browser.subscribe(Target.targetCrashed)
              const { sessionId } = yield* Target.attachToTarget({ targetId: iframe!.targetId, flatten: true }).pipe(
                Protocol.on(other.browser)
              )
              yield* Page.crash().pipe(Protocol.on(yield* other.session(sessionId)), Effect.exit, Effect.forkChild)
              yield* crashed.pipe(Stream.filter((event) => event.targetId === iframe!.targetId), Stream.runHead)
              // The frame's crash leaves its page live
              assert.strictEqual(yield* page.title, "")
              // Chromium retains the iframe target even though its renderer is gone. A new client auto-attaches it.
              const after = yield* Target.getTargets({}).pipe(Protocol.on(other.browser))
              assert.isTrue(
                after.targetInfos.some((info) => info.targetId === iframe!.targetId && info.type === "iframe")
              )
              yield* Effect.gen(function*() {
                const browser = yield* Browser.Browser
                const pages = yield* browser.pages
                const urls = yield* Effect.forEach(pages, (page) => page.url)
                const observed = pages[urls.findIndex((candidate) => candidate === url)]
                assert.isDefined(observed)
                const controlled = yield* observed!.control
                // The parent is live. Its declaration must not wait for the crashed child's renderer.
                yield* controlled.emulate({ extraHTTPHeaders: { "x-adopted": "yes" } }).pipe(
                  Deadline.within("5 seconds")
                )
                const tree = yield* controlled.frames.waitFor((tree) => tree.children.length === 1)
                const frame = yield* controlled.frameById(tree.children[0]!.id)
                // The crashed renderer has no document coming. Navigation can report the crash immediately.
                const result = yield* frame.goto(child, { waitUntil: "load" }).pipe(
                  Deadline.within("5 seconds"),
                  Effect.result
                )
                if (result._tag === "Failure") assert.match(String(result.failure), /crashed/i)
                else assert.strictEqual(result.success._tag, "Committed")
                // Nothing is waiting for the frame's setup, so no call blames a dialog
                const evaluated = yield* frame.evaluate(() => 1).pipe(Deadline.within("1 second"), Effect.result)
                assert.notMatch(String(evaluated._tag === "Failure" ? evaluated.failure : ""), /dialog/i)
              }).pipe(Effect.provide(Chromium.layerConnect(`http://127.0.0.1:${port}`)))
            }).pipe(Effect.provide(Chromium.layerConnect(`http://127.0.0.1:${port}`)))
          }),
        timeout
      )

      it.effect(
        "reloads a crashed cross-site frame without stranding its intercepted navigation",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const { launched } = yield* ChromiumLauncher.launchWithPort({
              startupWindow: false,
              executablePath: executable
            })
            const { port, browserPath } = yield* DevToolsActivePort.read(launched.userDataDir)
            const other = yield* CdpConnection.make(yield* Transport.webSocket(`ws://127.0.0.1:${port}${browserPath}`))
            yield* Target.setDiscoverTargets({ discover: true }).pipe(Protocol.on(other.browser))
            yield* Effect.gen(function*() {
              const page = yield* Browser.newPage()
              const child = `${served.crossSite}/fixture?html=${encodeURIComponent("<p>child</p>")}`
              const url = `${served.origin}/fixture?html=${encodeURIComponent(`<iframe src="${child}"></iframe>`)}`
              yield* page.goto(url, { waitUntil: "load" })
              const childFrame = yield* page.frame(page.locator("iframe")).resolve
              yield* childFrame.evaluateInMainWorld(() => {
                document.addEventListener("mousedown", () => {
                  document.title = "pressed"
                })
              })
              yield* page.mouse.move({ x: 40, y: 40 })
              const held = yield* page.mouse.hold("left")
              assert.strictEqual(yield* childFrame.evaluateInMainWorld(() => document.title), "pressed")
              const before = yield* Target.getTargets({}).pipe(Protocol.on(other.browser))
              const iframe = before.targetInfos.find((info) => info.type === "iframe")
              assert.isDefined(iframe)
              const crashed = yield* other.browser.subscribe(Target.targetCrashed)
              const { sessionId } = yield* Target.attachToTarget({ targetId: iframe!.targetId, flatten: true }).pipe(
                Protocol.on(other.browser)
              )
              yield* Page.crash().pipe(Protocol.on(yield* other.session(sessionId)), Effect.exit, Effect.forkChild)
              yield* crashed.pipe(Stream.filter((event) => event.targetId === iframe!.targetId), Stream.runHead)
              // The frame's crash leaves its page live
              assert.strictEqual(yield* page.title, "")
              yield* page.evaluateInMainWorld((url: string) =>
                new Promise<void>((resolve) => {
                  const iframe = document.querySelector("iframe")!
                  iframe.style.marginLeft = "200px"
                  document.addEventListener("mouseup", () => {
                    document.title = "released"
                  })
                  iframe.onload = () => resolve()
                  iframe.src = url
                }), `${served.crossSite}/fixture?html=${encodeURIComponent("<p>recovered</p>")}`).pipe(
                  Deadline.within("5 seconds")
                )
              // The press belonged to the renderer that crashed. Its point now lies on the parent page.
              yield* held.release
              assert.strictEqual(yield* page.title, "released")
              assert.strictEqual(
                yield* page.frame(page.locator("iframe")).locator("p").readText.pipe(Deadline.within("5 seconds")),
                "recovered"
              )
            }).pipe(Effect.provide(Chromium.layerConnect(`http://127.0.0.1:${port}`)))
          }),
        timeout
      )

      it.effect(
        "handles Escape on the live page after the iframe holding an HTML drag crashes",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const { launched } = yield* ChromiumLauncher.launchWithPort({
              startupWindow: false,
              executablePath: executable
            })
            const { port, browserPath } = yield* DevToolsActivePort.read(launched.userDataDir)
            const other = yield* CdpConnection.make(yield* Transport.webSocket(`ws://127.0.0.1:${port}${browserPath}`))
            yield* Target.setDiscoverTargets({ discover: true }).pipe(Protocol.on(other.browser))
            yield* Effect.gen(function*() {
              const page = yield* Browser.newPage()
              const fixture = (origin: string, html: string) => `${origin}/fixture?html=${encodeURIComponent(html)}`
              const child = fixture(
                served.crossSite,
                `<div draggable="true" ondragstart="document.title='dragging'">Source</div><p>Target</p>`
              )
              yield* page.goto(fixture(served.origin, `<iframe src="${child}"></iframe>`), { waitUntil: "load" })
              const frame = page.frame(page.locator("iframe"))
              yield* frame.locator("div").hover()
              const held = yield* page.mouse.hold("left")
              yield* frame.locator("p").hover()
              assert.strictEqual(yield* frame.locator("p").evaluate(() => document.title), "dragging")

              const { targetInfos } = yield* Target.getTargets({}).pipe(Protocol.on(other.browser))
              const iframe = targetInfos.find((info) => info.type === "iframe")
              assert.isDefined(iframe)
              const crashed = yield* other.browser.subscribe(Target.targetCrashed)
              const { sessionId } = yield* Target.attachToTarget({ targetId: iframe!.targetId, flatten: true }).pipe(
                Protocol.on(other.browser)
              )
              yield* Page.crash().pipe(Protocol.on(yield* other.session(sessionId)), Effect.exit, Effect.forkChild)
              yield* crashed.pipe(Stream.filter((event) => event.targetId === iframe!.targetId), Stream.runHead)
              assert.strictEqual(yield* page.title, "")
              yield* page.keyboard.press("Escape")
              yield* held.release
            }).pipe(Effect.provide(Chromium.layerConnect(`http://127.0.0.1:${port}`)))
          }),
        timeout
      )

      it.effect(
        "applies headers declared while a cross-site frame is crashed after it reloads",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const { launched } = yield* ChromiumLauncher.launchWithPort({
              startupWindow: false,
              executablePath: executable
            })
            const { port, browserPath } = yield* DevToolsActivePort.read(launched.userDataDir)
            const other = yield* CdpConnection.make(yield* Transport.webSocket(`ws://127.0.0.1:${port}${browserPath}`))
            yield* Target.setDiscoverTargets({ discover: true }).pipe(Protocol.on(other.browser))
            yield* Effect.gen(function*() {
              const page = yield* Browser.newPage()
              const child = `${served.crossSite}/fixture?html=${encodeURIComponent("<p>child</p>")}`
              const url = `${served.origin}/fixture?html=${encodeURIComponent(`<iframe src="${child}"></iframe>`)}`
              yield* page.goto(url, { waitUntil: "load" })
              const before = yield* Target.getTargets({}).pipe(Protocol.on(other.browser))
              const iframe = before.targetInfos.find((info) => info.type === "iframe")
              assert.isDefined(iframe)
              const crashed = yield* other.browser.subscribe(Target.targetCrashed)
              const { sessionId } = yield* Target.attachToTarget({ targetId: iframe!.targetId, flatten: true }).pipe(
                Protocol.on(other.browser)
              )
              yield* Page.crash().pipe(Protocol.on(yield* other.session(sessionId)), Effect.exit, Effect.forkChild)
              yield* crashed.pipe(Stream.filter((event) => event.targetId === iframe!.targetId), Stream.runHead)
              // The frame's crash leaves its page live
              assert.strictEqual(yield* page.title, "")
              yield* page.emulate({ extraHTTPHeaders: { "x-after-crash": "present" } }).pipe(
                Deadline.within("5 seconds")
              )
              yield* page.evaluateInMainWorld((url: string) =>
                new Promise<void>((resolve) => {
                  const iframe = document.querySelector("iframe")!
                  iframe.onload = () => resolve()
                  iframe.src = url
                }), `${served.crossSite}/fixture?html=${encodeURIComponent("<p>recovered</p>")}`).pipe(
                  Deadline.within("5 seconds")
                )
              assert.strictEqual(
                yield* page.frame(page.locator("iframe")).locator("p").readText.pipe(Deadline.within("5 seconds")),
                "recovered"
              )
              const frame = yield* page.frame(page.locator("iframe")).resolve
              const headers = yield* frame.evaluateInMainWorld(() =>
                fetch("/headers").then((response) => response.json())
              ).pipe(Deadline.within("5 seconds"))
              assert.strictEqual(headers["x-after-crash"], "present")
            }).pipe(Effect.provide(Chromium.layerConnect(`http://127.0.0.1:${port}`)))
          }),
        timeout
      )

      it.effect(
        "reconciles routes, init scripts, and released headers after a crashed cross-site frame reloads",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const { launched } = yield* ChromiumLauncher.launchWithPort({
              startupWindow: false,
              executablePath: executable
            })
            const { port, browserPath } = yield* DevToolsActivePort.read(launched.userDataDir)
            const other = yield* CdpConnection.make(yield* Transport.webSocket(`ws://127.0.0.1:${port}${browserPath}`))
            yield* Target.setDiscoverTargets({ discover: true }).pipe(Protocol.on(other.browser))
            yield* Effect.gen(function*() {
              const page = yield* Browser.newPage()
              const preCrashRouted: Array<string> = []
              const preCrashRouteScope = yield* Scope.make()
              yield* Effect.addFinalizer(() => Scope.close(preCrashRouteScope, Exit.void))
              yield* page.route(`${served.crossSite}/fixture**`, ({ request }) =>
                Effect.sync(() => {
                  preCrashRouted.push(request.url)
                }).pipe(Effect.andThen(Route.continue))).pipe(Scope.provide(preCrashRouteScope))
              yield* page.addInitScript({ source: "window.__runs = (window.__runs ?? 0) + 1; window.__s1 = true" })
              const headerScope = yield* Scope.make()
              yield* Effect.addFinalizer(() => Scope.close(headerScope, Exit.void))
              yield* page.emulate({ extraHTTPHeaders: { "x-before-crash": "present" } }).pipe(
                Scope.provide(headerScope)
              )
              const child = `${served.crossSite}/fixture?html=${encodeURIComponent("<p>child</p>")}`
              const url = `${served.origin}/fixture?html=${encodeURIComponent(`<iframe src="${child}"></iframe>`)}`
              yield* page.goto(url, { waitUntil: "load" })
              assert.isTrue(preCrashRouted.some((candidate) => candidate.includes("child")))
              const before = yield* Target.getTargets({}).pipe(Protocol.on(other.browser))
              const iframe = before.targetInfos.find((info) => info.type === "iframe")
              assert.isDefined(iframe)
              const crashed = yield* other.browser.subscribe(Target.targetCrashed)
              const { sessionId } = yield* Target.attachToTarget({ targetId: iframe!.targetId, flatten: true }).pipe(
                Protocol.on(other.browser)
              )
              yield* Page.crash().pipe(Protocol.on(yield* other.session(sessionId)), Effect.exit, Effect.forkChild)
              yield* crashed.pipe(Stream.filter((event) => event.targetId === iframe!.targetId), Stream.runHead)
              assert.strictEqual(yield* page.title, "")
              // Remove the pre-crash route, add a new route for a distinct path, release the header, and add a second
              // init script while the cross-site frame is crashed. Fetch writes apply in the browser process before
              // reload; renderer-side declarations reconcile on reload.
              preCrashRouted.length = 0
              yield* Scope.close(preCrashRouteScope, Exit.void)
              const postCrashRouted: Array<string> = []
              yield* page.route(`${served.crossSite}/no-referrer**`, ({ request }) =>
                Effect.sync(() => {
                  postCrashRouted.push(request.url)
                }).pipe(Effect.andThen(Route.continue))).pipe(Deadline.within("5 seconds"))
              yield* Scope.close(headerScope, Exit.void)
              yield* page.addInitScript({ source: "window.__runs = (window.__runs ?? 0) + 1; window.__s2 = true" })
                .pipe(
                  Deadline.within("5 seconds")
                )
              const navigateIframe = (path: string, html: string) =>
                page.evaluateInMainWorld((next: string) =>
                  new Promise<void>((resolve) => {
                    const iframe = document.querySelector("iframe")!
                    iframe.onload = () => resolve()
                    iframe.src = next
                  }), `${served.crossSite}${path}?html=${encodeURIComponent(html)}`).pipe(
                    Deadline.within("5 seconds")
                  )
              yield* navigateIframe("/no-referrer", "<p>recovered</p>")
              assert.strictEqual(
                yield* page.frame(page.locator("iframe")).locator("p").readText.pipe(Deadline.within("5 seconds")),
                "recovered"
              )
              assert.deepStrictEqual(preCrashRouted, [])
              assert.isTrue(postCrashRouted.some((candidate) => candidate.includes("recovered")))
              const frame = yield* page.frame(page.locator("iframe")).resolve
              const headers = yield* frame.evaluateInMainWorld(() =>
                fetch("/headers").then((response) => response.json())
              ).pipe(Deadline.within("5 seconds"))
              assert.isUndefined(headers["x-before-crash"])
              // Chromium starts the recovery navigation on Inspector.targetReloadedAfterCrash without pausing for
              // renderer-side declarations, so an init script added while crashed reconciles on reload and takes
              // effect from the next document after recovery without duplicating s1.
              yield* navigateIframe("/fixture", "<p>next</p>")
              assert.strictEqual(
                yield* page.frame(page.locator("iframe")).locator("p").readText.pipe(Deadline.within("5 seconds")),
                "next"
              )
              assert.deepStrictEqual(preCrashRouted, [])
              const nextFrame = yield* page.frame(page.locator("iframe")).resolve
              const runs = yield* nextFrame.evaluateInMainWorld(() => ({
                runs: (window as unknown as { __runs?: number }).__runs,
                s1: (window as unknown as { __s1?: boolean }).__s1,
                s2: (window as unknown as { __s2?: boolean }).__s2
              })).pipe(Deadline.within("5 seconds"))
              assert.deepStrictEqual(runs, { runs: 2, s1: true, s2: true })
            }).pipe(Effect.provide(Chromium.layerConnect(`http://127.0.0.1:${port}`)))
          }),
        timeout
      )

      it.effect(
        "settles an evaluation when an out-of-process frame crashes",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const dispatched = yield* Deferred.make<void>()
            const crashed = yield* Deferred.make<string>()
            let evaluating = false
            let evaluationSession: string | undefined
            const { launched, transport } = yield* ChromiumLauncher.launchWithPort({
              startupWindow: true,
              executablePath: executable
            })
            const { port, browserPath } = yield* DevToolsActivePort.read(launched.userDataDir)
            const other = yield* CdpConnection.make(yield* Transport.webSocket(`ws://127.0.0.1:${port}${browserPath}`))
            const backend = BrowserImpl.layer(Effect.fnUntraced(function*(sink) {
              return yield* CdpAdapter.connect(
                {
                  ...transport,
                  messages: transport.messages.pipe(Stream.tap((message) => {
                    const wire = JSON.parse(message)
                    return wire.method === "Inspector.targetCrashed"
                      ? Deferred.succeed(crashed, wire.sessionId)
                      : Effect.void
                  })),
                  send: Effect.fnUntraced(function*(message: string) {
                    const wire = JSON.parse(message)
                    yield* transport.send(message)
                    if (evaluating && wire.method === "Runtime.callFunctionOn") {
                      evaluationSession = wire.sessionId
                      yield* Deferred.succeed(dispatched, undefined)
                    }
                  })
                },
                { sink, ownership: "launched" }
              )
            }))
            yield* Effect.gen(function*() {
              const page = yield* Browser.newPage()
              const fixture = (origin: string, html: string) => `${origin}/fixture?html=${encodeURIComponent(html)}`
              yield* page.goto(
                fixture(served.origin, `<iframe src="${fixture(served.crossSite, "<p>crash me</p>")}"></iframe>`),
                { waitUntil: "load" }
              )
              const frame = yield* page.frame(page.locator("iframe")).resolve
              const { targetInfos } = yield* Target.getTargets({}).pipe(Protocol.on(other.browser))
              const target = targetInfos.find((info) => info.type === "iframe")
              assert.isDefined(target)
              const { sessionId } = yield* Target.attachToTarget({ targetId: target!.targetId, flatten: true }).pipe(
                Protocol.on(other.browser)
              )
              evaluating = true
              const pending = yield* frame.evaluateInMainWorld(() => new Promise<void>(() => {})).pipe(
                Effect.exit,
                Effect.forkScoped
              )
              yield* Deferred.await(dispatched)
              evaluating = false
              yield* Page.crash().pipe(Protocol.on(yield* other.session(sessionId)), Effect.exit, Effect.forkScoped)
              assert.strictEqual(yield* Deferred.await(crashed), evaluationSession)
              assert.strictEqual(yield* page.evaluateInMainWorld(() => 42), 42)
              const result = yield* Fiber.join(pending).pipe(Effect.timeoutOrElse({
                duration: "2 seconds",
                orElse: () => Effect.die(new Error("the crashed frame's evaluation did not settle within 2 seconds"))
              }))
              assert(Exit.isFailure(result))
              assert.deepInclude(Cause.squash(result.cause), {
                _tag: "TargetGone",
                reason: new L1Target.RealmDestroyed({})
              })
            }).pipe(Effect.provide(backend))
          }),
        timeout
      )

      it.effect(
        "settles a command in flight on a page when the page crashes",
        () =>
          Effect.gen(function*() {
            const browser = yield* Browser.Browser
            const scope = yield* Scope.make()
            const { page } = yield* Effect.gen(function*() {
              const context = yield* browser.newContext({ emulation: { viewport: { width: 1280, height: 720 } } })
              yield* Trace.record(context, {
                screenshots: "perAction",
                screencast: "off",
                domSnapshots: true,
                network: true
              })
              return { page: yield* context.newPage }
            }).pipe(Scope.provide(scope))
            yield* page.setContent("<p>crash me</p>")
            // chrome://crash ends the navigation with net::ERR_ABORTED, then the renderer crashes. The recording's
            // capture after the goto is in flight on the page's session when the crash arrives.
            const [reason] = yield* Effect.all([
              page.closed,
              page.goto("chrome://crash").pipe(Effect.ignore)
            ], { concurrency: "unbounded" }).pipe(
              Effect.timeoutOrElse({
                duration: "2 seconds",
                orElse: () => Effect.die(new Error("the crashed page's goto and close didn't settle within 2 seconds"))
              })
            )
            assert.strictEqual(reason._tag, "PageCrashed")
            yield* Scope.close(scope, Exit.void)
          }).pipe(Effect.provide(Chromium.layer({ executablePath: executable }))),
        timeout
      )
      it.effect("replays browser console entries when attaching to a loaded page", () =>
        Effect.gen(function*() {
          const { launched, transport } = yield* ChromiumLauncher.launchWithPort({
            startupWindow: true,
            executablePath: executable
          })
          const cdp = yield* CdpConnection.make(transport)
          const targets = yield* Target.getTargets({}).pipe(Protocol.on(cdp.browser))
          const target = targets.targetInfos.find((target) => target.type === "page")!
          const { sessionId } = yield* Target.attachToTarget({ targetId: target.targetId, flatten: true }).pipe(
            Protocol.on(cdp.browser)
          )
          const session = yield* cdp.session(sessionId)
          yield* Runtime.evaluate({
            expression: `
            const meta = document.createElement('meta');
            meta.httpEquiv = 'Content-Security-Policy';
            meta.content = "style-src 'none'";
            document.head.append(meta);
            console.log('before replayed style');
            const style = document.createElement('style');
            style.textContent = 'body { color: red }';
            document.head.append(style);
            console.log('after replayed style');
          `
          }).pipe(Protocol.on(session))
          const { port, browserPath } = yield* DevToolsActivePort.read(launched.userDataDir)
          const facts = makeRecorder()
          yield* CdpAdapter.connect(yield* Transport.webSocket(`ws://127.0.0.1:${port}${browserPath}`), {
            sink: facts.sink,
            ownership: "attached"
          })
          yield* facts.when("ConsoleMessage", (fact) => /Content Security Policy/i.test(fact.message.text))
          const messages = facts.all("ConsoleMessage").map((fact) => fact.message.text)
          assert.include(messages, "before replayed style")
          assert.include(messages, "after replayed style")
        }), timeout)

      it.effect(
        "attaches to a browser it doesn't own: adopts its tabs, pauses none of them",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const facts = makeRecorder()
            const { transport } = yield* ChromiumLauncher.launchWithPort({
              startupWindow: true,
              executablePath: executable
            })
            const adapter = yield* CdpAdapter.connect(transport, { sink: facts.sink, ownership: "attached" })
            assertPinned("Chromium", adapter.info.version, chromium.version)
            assert.strictEqual(adapter.pauseScope, "related")
            const adopted = yield* facts.when("PageAdded")
            assert.deepStrictEqual(adopted.origin, { _tag: "Adopted", opener: Option.none() })
            const capabilities = yield* SubscriptionRef.get(adapter.capabilities)
            assert.isFalse(capabilities.has("pauseOnStart.popups"))
            const page = yield* adapter.createPage(adapter.defaultContext)
            const navigation = yield* adapter.navigate(page, `${served.origin}/hello`, {
              referrer: Option.none(),
              referrerPolicy: Option.none()
            })
            const ended = yield* facts.when("NavigationEnded", (fact) => fact.navigation === navigation)
            assert.strictEqual(ended.outcome._tag, "Committed")
          }),
        timeout
      )

      it.effect(
        "fails what names a page, realm or handle of its own that ended as Gone: never Foreign, nor sent empty",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const facts = makeRecorder()
            const { transport } = yield* ChromiumLauncher.launchWithPort({
              startupWindow: true,
              executablePath: executable
            })
            const adapter = yield* CdpAdapter.connect(transport, { sink: facts.sink, ownership: "launched" })
            const page = yield* adapter.createPage(adapter.defaultContext)
            const navigation = yield* adapter.navigate(page, `${served.origin}/hello`, {
              referrer: Option.none(),
              referrerPolicy: Option.none()
            })
            const ended = yield* facts.when("NavigationEnded", (fact) => fact.navigation === navigation)
            assert(ended.outcome._tag === "Committed")
            const document = ended.outcome.document
            const realm = yield* adapter.realm(document, { _tag: "Main" })
            const call = (functionDeclaration: string, args: ReadonlyArray<Adapter.LocalValue> = []) =>
              adapter.evaluate(realm, {
                functionDeclaration,
                arguments: args,
                awaitPromise: true,
                result: "handle",
                userActivation: false
              })
            // A released handle isn't sent as an empty reference, which the page would read as `undefined`
            const held = yield* call("() => ({ answer: 42 })")
            assert(held._tag === "Value" && held.value.type === "object" && held.value.handle !== undefined)
            yield* adapter.releaseHandles([held.value.handle])
            const released = yield* call("(object) => typeof object", [{ _tag: "Handle", handle: held.value.handle }])
              .pipe(Effect.flip)
            assert.strictEqual(released.reason._tag, "Gone")
            // A call the page's close cuts short ends with its realm, not as the browser's refusal
            const pending = yield* Effect.forkChild(
              call("() => { console.log('waiting'); return new Promise(() => {}) }")
            )
            yield* facts.when("ConsoleMessage", (fact) => fact.message.text === "waiting")
            yield* adapter.closePage(page, { runBeforeUnload: false })
            const cut = yield* Fiber.join(pending).pipe(Effect.flip)
            assert.strictEqual(cut.reason._tag, "Gone")
            yield* facts.when("NavigableRemoved", (fact) => fact.navigable === page)
            // The page and its document ended: naming them is a race L1 handles, not a bug
            const closed = yield* adapter.activatePage(page).pipe(Effect.flip)
            assert.deepStrictEqual(closed.reason, {
              _tag: "Gone",
              target: { _tag: "Page", id: page },
              reason: new L1Target.PageClosed({ by: "command" })
            })
            const replaced = yield* adapter.realm(document, { _tag: "Main" }).pipe(Effect.flip)
            assert.strictEqual(replaced.reason._tag, "Gone")
          }),
        timeout
      )
    }
  )
})
