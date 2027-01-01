/**
 * What only the BiDi adapter does, against the pinned Firefox: what names a page, realm or handle of its own that
 * ended, what a profile directory keeps when the layer closes, canceling a download through the privileged
 * channel a launch with system access opens, and the schemes Firefox loads itself, which Strider keeps a list of.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { assert, describe, layer } from "@effect/vitest"
import {
  Browser,
  Deadline,
  Expect,
  Har,
  NetworkRequest,
  NetworkResponse,
  PageNavigation,
  Trace
} from "@usestrider/browser"
import * as BrowsingContext from "@usestrider/browser/bidi-protocol/BrowsingContext"
import * as Script from "@usestrider/browser/bidi-protocol/Script"
import * as Session from "@usestrider/browser/bidi-protocol/Session"
import { Firefox } from "@usestrider/browser/firefox"
import { BidiConnection, Protocol } from "@usestrider/browser/protocol"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import type * as Scope from "effect/Scope"
import * as SubscriptionRef from "effect/SubscriptionRef"
import { afterAll } from "vitest"
import type * as Adapter from "../../../src/internal/adapter.ts"
import * as BidiAdapter from "../../../src/internal/bidiAdapter.ts"
import * as Mapping from "../../../src/internal/bidiAdapter/mapping.ts"
import * as BidiWire from "../../../src/internal/bidiWire.ts"
import * as FirefoxLauncher from "../../../src/internal/firefoxLauncher.ts"
import * as Target from "../../../src/Target.ts"
import { assertPinned, firefox } from "../browsers.ts"
import * as FirefoxCrashReports from "../firefoxCrashReports.ts"
import { fixtures, record } from "../record.ts"
import { cancelsDownload, launched } from "./conformance.ts"
import { type Backend, makeRecorder, site } from "./harness.ts"

// This file's Firefox writes the crash reports of a content process it kills, kept when a test fails
// (`firefoxCrashReports.ts`); the file undoes it when it ends, so later files launch Firefox as usual
afterAll(FirefoxCrashReports.optIn())

const executable = firefox.executable
const timeout = 60_000

describe("Firefox adapter, BiDi only", () => {
  layer(Layer.mergeAll(NodeServices.layer, NodeSocket.layerWebSocketConstructor), { excludeTestServices: true })(
    (it) => {
      it.effect(
        "fails what names a page, realm or handle of its own that ended as Gone: never Foreign, nor sent empty",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const facts = makeRecorder()
            const { transport } = yield* FirefoxLauncher.launch({ executablePath: executable })
            const adapter = yield* BidiAdapter.connect(transport, { sink: facts.sink, ownership: "launched" })
            assertPinned("Firefox", adapter.info.version, firefox.version)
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
            // Pass the same nodes back by their shared ids, both directly and inside the two DOM collections.
            const nodes = yield* adapter.evaluate(realm, {
              functionDeclaration:
                "() => [document.documentElement, document.querySelectorAll('html'), document.children]",
              arguments: [],
              awaitPromise: false,
              result: "value",
              userActivation: false
            })
            assert(nodes._tag === "Value" && nodes.value.type === "array")
            for (const key of ["ordinary", "constructor"]) {
              const same = yield* call(
                `(arg) => {
                  const [node, list, collection] = arg.${key}
                  return node === document.documentElement && list[0] === node && collection[0] === node
                }`,
                [{ _tag: "Value", value: { type: "object", value: [[key, nodes.value]] } }]
              )
              assert.deepStrictEqual(same, { _tag: "Value", value: { type: "boolean", value: true } }, key)
            }
            // A released handle isn't sent as an empty reference
            const held = yield* call("() => ({ answer: 42 })")
            assert(held._tag === "Value" && held.value.type === "object" && held.value.handle !== undefined)
            yield* adapter.releaseHandles([held.value.handle])
            const released = yield* call("(object) => typeof object", [{ _tag: "Handle", handle: held.value.handle }])
              .pipe(Effect.flip)
            assert.strictEqual(released.reason._tag, "Gone")
            yield* adapter.closePage(page, { runBeforeUnload: false })
            yield* facts.when("NavigableRemoved", (fact) => fact.navigable === page)
            // The page and its document ended: naming them is a race L1 handles, not a bug
            const closed = yield* adapter.activatePage(page).pipe(Effect.flip)
            assert.deepStrictEqual(closed.reason, {
              _tag: "Gone",
              target: { _tag: "Page", id: page },
              reason: new Target.PageClosed({ by: "command" })
            })
            const replaced = yield* adapter.realm(document, { _tag: "Main" }).pipe(Effect.flip)
            assert.strictEqual(replaced.reason._tag, "Gone")
            const gone = yield* call("() => 1").pipe(Effect.flip)
            assert.strictEqual(gone.reason._tag, "Gone")
          }),
        timeout
      )
      it.effect(
        "preserves a closed page's TargetGone when starting body collection",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const context = yield* Browser.newContext()
            const page = yield* context.newPage
            yield* page.close()
            const captures: ReadonlyArray<Effect.Effect<unknown, unknown, Scope.Scope>> = [
              NetworkRequest.next(page, { url: "**/data", body: (message) => message.text }),
              NetworkResponse.next(page, { url: "**/data", body: (message) => message.text }),
              Har.record(page, { content: "embed" }),
              Trace.record(page, { network: true })
            ]
            const errors = yield* Effect.forEach(captures, (capture) => Effect.flip(capture))
            assert.deepStrictEqual(
              errors.map((error) => Target.isTargetGone(error) ? error.reason._tag : String(error)),
              ["PageClosed", "PageClosed", "PageClosed", "PageClosed"]
            )
          })).pipe(Effect.provide(Firefox.layer({ executablePath: executable }))),
        timeout
      )

      // Strider fails a navigation the page starts to a `data:` URL of a type Firefox blocks in a tab, so a release
      // that changes what it lets through must change the list
      it.effect(
        "lets a page open in its tab the data: types Strider expects it to",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const context = yield* Browser.newContext()
            for (
              const [url, opens] of [
                ["data:image/png,x", true],
                ["data:IMAGE/PNG,x", true],
                ["data: image/png,x", true],
                ["data:application/json,1", true],
                ["data:application/json;charset=utf-8,1", true],
                ["data:text/json,1", true],
                ["data:application/pdf,x", true],
                ["data:text/html,x", false],
                ["data:image/svg+xml,x", false],
                ["data:image/svg+xml;charset=utf-8,x", false],
                ["data:text/plain,x", false],
                ["data:,x", false]
              ] as const
            ) {
              // `data:`, then spaces, then the type up to its parameters or data
              const type = /^data: *([^;,]*)/.exec(url)![1]!
              assert.strictEqual(Mapping.opensDataType(type || "text/plain"), opens, url)
              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* context.newPage
                yield* page.goto(`${served.origin}/hello`, { waitUntil: "load" })
                const next = yield* PageNavigation.next(page)
                yield* page.evaluateInMainWorld((target) => {
                  location.href = target
                }, url)
                const ended = yield* Effect.result(next)
                assert.strictEqual(ended._tag === "Success", opens, `${url}: ${String(ended)}`)
                if (ended._tag === "Failure") {
                  assert(ended.failure._tag === "PageError", `${url}: ${String(ended.failure)}`)
                  assert.strictEqual(ended.failure.reason._tag, "NavigationFailed", url)
                }
              })).pipe(Deadline.within("5 seconds"))
            }
          }).pipe(Effect.scoped, Effect.provide(Firefox.layer({ executablePath: executable }))),
        timeout
      )

      it.effect(
        "reports a commit when Firefox is configured to allow top-level data URLs",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const context = yield* Browser.newContext()
            const page = yield* context.newPage
            yield* page.goto(`${served.origin}/hello`, { waitUntil: "load" })
            const next = yield* PageNavigation.next(page)
            // With a large document an evaluation can finish before Firefox commits.
            yield* page.evaluateInMainWorld(() => {
              location.href = "data:text/html,<title>landed</title>" + "x".repeat(2_000_000)
            })
            const ended = yield* Effect.result(next)
            yield* page.pipe(Expect.toHaveTitle("landed"))
            assert.strictEqual(ended._tag, "Success")
          }).pipe(
            Effect.scoped,
            Effect.provide(Firefox.layer({
              executablePath: executable,
              prefs: { "security.data_uri.block_toplevel_data_uri_navigations": false }
            }))
          ),
        timeout
      )

      it.effect(
        "persists a cookie and a localStorage item in a supplied profile when the browser layer closes before the page scope",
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
                  assertPinned("Firefox", browser.info.version, firefox.version)
                  const context = yield* browser.defaultContext.control
                  const page = yield* context.newPage
                  yield* page.goto(`${served.origin}/hello`, { waitUntil: "load" })
                  if (round === 0) {
                    yield* page.evaluateInMainWorld(() => {
                      document.cookie = "scope-shutdown=kept; expires=Fri, 31 Dec 9999 23:59:59 GMT; path=/"
                      localStorage.setItem("scope-shutdown", "kept")
                    })
                  } else {
                    assert.deepStrictEqual(
                      yield* page.evaluateInMainWorld(() => [document.cookie, localStorage.getItem("scope-shutdown")]),
                      ["scope-shutdown=kept", "kept"]
                    )
                  }
                }).pipe(Effect.provide(Firefox.layer({ executablePath: executable, userDataDir: directory })))
              )
              assert.isTrue(yield* fs.exists(directory))
            }
          }),
        timeout
      )

      it.effect(
        "cancels a download through the privileged channel, and leaves no partial file",
        () =>
          Effect.gen(function*() {
            const backend = privileged((adapter) =>
              Effect.gen(function*() {
                const capabilities = yield* SubscriptionRef.get(adapter.capabilities)
                assert.isTrue(capabilities.has("downloads.cancel"), "a launch with system access cancels downloads")
              })
            )
            yield* cancelsDownload(yield* launched(backend))
            const fs = yield* FileSystem.FileSystem
            const directory = (yield* Effect.promise(() => import("node:os"))).tmpdir() +
              `/strider-canceled-${process.pid}`
            assert.deepStrictEqual(
              yield* fs.readDirectory(directory),
              [],
              "Firefox removes the canceled download's data"
            )
          }),
        timeout
      )

      it.effect(
        "refuses to cancel a download it can't tell from another, and cancels nothing",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const facts = makeRecorder()
            const { adapter } = yield* privileged(() => Effect.void).connect(facts.sink)
            // No download behavior declared: Firefox picks the folder, so Strider has none to match the download by
            const page = yield* adapter.createPage(adapter.defaultContext)
            yield* adapter.navigate(page, `${served.origin}/slow-download`, {
              referrer: Option.none(),
              referrerPolicy: Option.none()
            })
            const started = yield* facts.when("DownloadStarted")
            const refused = yield* Effect.flip(adapter.cancelDownload(started.download))
            assert(refused.reason._tag === "BackendFailure", String(refused))
            assert.include(refused.reason.hint, "nothing was canceled")
            const ended = yield* facts.when("DownloadEnded", (fact) => fact.download === started.download)
            assert.strictEqual(ended.outcome._tag, "Completed")
          }),
        timeout
      )

      // Strider fails a navigation the page starts to any other scheme, so a release that adds or drops one of
      // Firefox's own must change its list. It is here because Linux and macOS both run this directory, and their builds
      // could register different schemes
      it.effect("knows every scheme the pinned Firefox loads itself", () =>
        Effect.gen(function*() {
          const { transport } = yield* FirefoxLauncher.launch({ executablePath: executable, allowSystemAccess: true })
          const bidi = yield* BidiConnection.make(record(transport, BidiWire.wire, fixtures.bidi))
          const on = Protocol.on(bidi.session)
          yield* Session.new_({ capabilities: {} }).pipe(on)
          const { contexts } = yield* BrowsingContext.getTree({ "moz:scope": "chrome", maxDepth: 0 }).pipe(on)
          const listed = yield* Script.evaluate({
            expression: `JSON.stringify(Object.keys(Cc)
              .filter((id) => id.startsWith("@mozilla.org/network/protocol;1?name="))
              .map((id) => id.slice(id.indexOf("=") + 1))
              .filter((scheme) => !(Services.io.getProtocolHandler(scheme) instanceof Ci.nsIExternalProtocolHandler)))`,
            target: { context: contexts.find(({ url }) => url.startsWith("chrome://browser/"))!.context },
            awaitPromise: false
          }).pipe(on)
          assert(listed.type === "success" && listed.result.type === "string", JSON.stringify(listed))
          assert.sameMembers([...Mapping.ownSchemes], JSON.parse(listed.result.value))
        }), timeout)
    }
  )
})

/** Firefox launched with `allowSystemAccess`, checked by `connected` once its adapter connects. */
const privileged = (
  connected: (adapter: Adapter.AdapterConnection) => Effect.Effect<void>
): Backend => ({
  name: "Firefox (BiDi, system access)",
  connect: Effect.fnUntraced(function*(sink) {
    const { launched, transport } = yield* FirefoxLauncher.launch({
      executablePath: executable,
      allowSystemAccess: true
    })
    const adapter = yield* BidiAdapter.connect(transport, { sink, ownership: "launched", allowSystemAccess: true })
    assertPinned("Firefox", adapter.info.version, firefox.version)
    yield* connected(adapter)
    return { adapter, kill: launched.handle.kill({ killSignal: "SIGKILL" }).pipe(Effect.ignore) }
  })
})
