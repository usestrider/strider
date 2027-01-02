/** Deterministic CDP event ordering regressions, without launching a browser. */
import { assert, describe, it } from "@effect/vitest"
import {
  Browser,
  Capability,
  Deadline,
  Diagnostics,
  NetworkConnection,
  NetworkRequest,
  NetworkResponse,
  PageNavigation,
  Reason,
  Route,
  Trace,
  VideoWriter
} from "@usestrider/browser"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Layer from "effect/Layer"
import * as Logger from "effect/Logger"
import * as Option from "effect/Option"
import * as Queue from "effect/Queue"
import * as Scheduler from "effect/Scheduler"
import * as Schema from "effect/Schema"
import * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import * as SubscriptionRef from "effect/SubscriptionRef"
import { TestClock } from "effect/testing"
import * as Tracer from "effect/Tracer"
import { vi } from "vitest"
import type * as Adapter from "../src/internal/adapter.ts"
import * as BrowserImpl from "../src/internal/browser.ts"
import * as BrowserClock from "../src/internal/browserClock.ts"
import * as CdpAdapter from "../src/internal/cdpAdapter.ts"
import * as LeftOfPage from "../src/internal/cdpAdapter/leftOfPage.ts"
import * as CdpState from "../src/internal/cdpAdapter/state.ts"
import * as Cleanup from "../src/internal/declarationCleanup.ts"
import * as Fold from "../src/internal/fold.ts"
import * as Handles from "../src/internal/handles.ts"
import * as Har from "../src/internal/har.ts"
import * as HeaderFields from "../src/internal/headerFields.ts"
import * as Input from "../src/internal/input.ts"
import * as Keys from "../src/internal/keys.ts"
import type * as Launch from "../src/internal/launch.ts"
import * as Matrix from "../src/internal/matrix.ts"
import * as Model from "../src/internal/model.ts"
import * as ProtocolClient from "../src/internal/protocolClient.ts"
import * as Readable from "../src/internal/readable.ts"
import type * as Page from "../src/Page.ts"
import * as Protocol from "../src/protocol/Protocol.ts"
import type * as Target from "../src/Target.ts"
import captured from "./fixtures/redirect-extra-info.ts"
import { makeBrowser, type Sent } from "./utils/FakeBrowser.ts"
import { onTestClock, withProtocolScheduler } from "./utils/ProtocolScheduler.ts"

describe("CDP page resynchronization", () => {
  it.effect.each([
    { title: "installs a fresh frame tree when an already-ready page loses event integrity", dialog: false },
    { title: "cancels a reload refused by a beforeunload dialog during resync", dialog: true },
    {
      title: "does not report an attached page ready on resync after its init script write failed",
      dialog: false,
      rejectScript: true
    }
  ])("$title", ({ dialog, rejectScript }) =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const browser = yield* makeBrowser
        const facts: Array<Adapter.Fact> = []
        let loader = "initial"
        let resync = false
        yield* Effect.gen(function*() {
          while (true) {
            const command = yield* browser.next
            if (command.method === "Page.addScriptToEvaluateOnNewDocument") {
              // The folder watch is a separate script installed before the tree.
              const refused = rejectScript && command.params?.runImmediately === true
              yield* browser.receive({
                id: command.id,
                sessionId: command.sessionId,
                ...(refused
                  ? { error: { code: -32000, message: "Script refused" } }
                  : { result: { identifier: String(command.id) } })
              })
              continue
            }
            const result = command.method === "Browser.getVersion"
              ? {
                protocolVersion: "1.3",
                product: "Chrome/155.0.8059.79",
                revision: "test",
                userAgent: "HeadlessChrome",
                jsVersion: "test"
              }
              : command.method === "Target.getBrowserContexts"
              ? { browserContextIds: [] }
              : command.method === "Page.getFrameTree"
              ? {
                frameTree: {
                  frame: {
                    id: "T1",
                    loaderId: loader,
                    url: `https://example.test/${loader}`,
                    securityOrigin: "https://example.test",
                    mimeType: "text/html"
                  }
                }
              }
              : command.method === "Page.createIsolatedWorld" ?
              { executionContextId: 7 }
              : command.method === "Runtime.evaluate" ?
              { result: { type: "string", value: "complete" } }
              : command.method === "Runtime.getIsolateId" ?
              { id: "main" }
              : {}
            yield* browser.receive({ id: command.id, sessionId: command.sessionId, result })
            if (dialog && resync && command.method === "Page.getFrameTree") {
              const event = (method: string, params: object) => browser.receive({ sessionId: "S1", method, params })
              const frameId = "T1"
              const url = "https://example.test/initial"
              yield* event("Page.frameStartedNavigating", {
                frameId,
                url,
                loaderId: "reload",
                navigationType: "reload"
              })
              yield* event("Page.javascriptDialogOpening", {
                frameId,
                url,
                type: "beforeunload",
                message: "",
                hasBrowserHandler: true
              })
              yield* event("Page.javascriptDialogClosed", { frameId, result: false, userInput: "" })
              yield* event("Page.frameStoppedLoading", { frameId })
            }
          }
        }).pipe(Effect.forkScoped)
        const adapter = yield* CdpAdapter.connect(browser.transport, {
          ownership: "attached",
          sink: (fact) =>
            Effect.sync(() => {
              facts.push(fact)
            })
        })
        if (rejectScript) {
          yield* adapter.declare(
            { _tag: "UserContext", context: adapter.defaultContext },
            {
              _tag: "InitScript",
              source: "self.initialized = true",
              world: { _tag: "Main" },
              phase: "user",
              workers: false,
              timing: "bestEffort",
              after: []
            }
          )
        }
        yield* browser.receive({
          method: "Target.attachedToTarget",
          params: {
            sessionId: "S1",
            targetInfo: {
              targetId: "T1",
              type: "page",
              title: "",
              url: "https://example.test/initial",
              attached: true
            },
            waitingForDebugger: false
          }
        })
        yield* drain
        const outcomes = () =>
          facts.map((fact) => fact._tag).filter((tag) => tag === "PageReady" || tag === "PageInitializationFailed")
        const expected = rejectScript ? ["PageInitializationFailed"] : ["PageReady"]
        assert.deepStrictEqual(outcomes(), expected)
        resync = true
        if (!dialog) loader = "replacement"
        // An undecodable frame event invalidates the fold; the fresh tree is the only evidence of the new document.
        yield* browser.receive({ sessionId: "S1", method: "Page.frameNavigated", params: { frame: {} } })
        yield* drain
        assert.deepStrictEqual(outcomes(), expected)
        if (dialog) {
          assert.isTrue(facts.some((fact) => fact._tag === "PromptClosed"))
          assert.isTrue(facts.some((fact) => fact._tag === "NavigationStarted"))
          assert.deepStrictEqual(facts.flatMap((fact) => fact._tag === "NavigationEnded" ? [fact.outcome] : []), [
            { _tag: "Canceled", reason: "beforeunload" }
          ])
          return
        }
        const commits = facts.filter((fact) => fact._tag === "DocumentCommitted")
        assert.lengthOf(commits, 2)
        assert.strictEqual(commits[1]!.url, "https://example.test/replacement")
      }).pipe(Effect.scoped)
    ))
})

describe("CDP attached popup", () => {
  // Chromium holds a popup that can access its opener for any client that auto-attaches, and reports it not waiting
  // when that client didn't ask it to wait
  it.effect.each([
    { title: "resumes one that can access its opener", canAccessOpener: true, when: "connected", resumes: 1 },
    { title: "leaves one that can't access its opener", canAccessOpener: false, when: "connected", resumes: 0 },
    { title: "leaves one that existed before the connection", canAccessOpener: true, when: "before reply", resumes: 0 },
    {
      title: "resumes one attached after the reply while connecting",
      canAccessOpener: true,
      when: "after reply",
      resumes: 1
    }
  ])("$title", ({ canAccessOpener, when, resumes }) =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const browser = yield* makeBrowser
        const origins: Array<string> = []
        const commands: Array<Sent> = []
        const attach = browser.receive({
          method: "Target.attachedToTarget",
          params: {
            sessionId: "S1",
            targetInfo: {
              targetId: "T1",
              type: "page",
              title: "",
              url: "",
              attached: true,
              openerId: "T0",
              canAccessOpener
            },
            waitingForDebugger: false
          }
        })
        yield* Effect.gen(function*() {
          while (true) {
            const command = yield* browser.next
            if (command.sessionId === "S1") {
              commands.push(command)
              // A held popup's renderer answers nothing until it's resumed
              if (resumes > 0 && command.method !== "Inspector.enable") continue
            }
            if (command.method === "Target.setAutoAttach" && command.sessionId === undefined) {
              if (when === "before reply") yield* attach
              if (when === "after reply") {
                yield* browser.receive({
                  method: "Target.attachedToTarget",
                  params: {
                    sessionId: "S0",
                    targetInfo: { targetId: "T0", type: "page", title: "", url: "", attached: true },
                    waitingForDebugger: false
                  }
                })
              }
            }
            // Connect still awaits the existing tab's crash check after the browser's auto-attach reply.
            if (command.sessionId === "S0" && command.method === "Inspector.enable") yield* attach
            const result = command.method === "Browser.getVersion"
              ? {
                protocolVersion: "1.3",
                product: "Chrome/155.0.8059.79",
                revision: "test",
                userAgent: "HeadlessChrome",
                jsVersion: "test"
              }
              : command.method === "Target.getBrowserContexts"
              ? { browserContextIds: [] }
              : command.method === "Page.getFrameTree"
              ? {
                frameTree: {
                  frame: {
                    id: command.sessionId === "S0" ? "T0" : "T1",
                    loaderId: "L1",
                    url: "",
                    securityOrigin: "://",
                    mimeType: "text/html"
                  }
                }
              }
              : {}
            yield* browser.receive({ id: command.id, sessionId: command.sessionId, result })
          }
        }).pipe(Effect.forkScoped)
        yield* CdpAdapter.connect(browser.transport, {
          ownership: "attached",
          sink: (fact) =>
            Effect.sync(() => {
              if (fact._tag === "PageAdded" && fact.kind === "popup") origins.push(fact.origin._tag)
            })
        })
        if (when === "connected") yield* attach
        yield* drain
        assert.deepStrictEqual(origins, [when === "connected" ? "Opened" : "Adopted"])
        const methods = commands.map((command) => command.method)
        assert.include(methods, "Page.enable")
        assert.lengthOf(methods.filter((method) => method === "Runtime.runIfWaitingForDebugger"), resumes)
        if (resumes > 0) {
          const resumed = methods.indexOf("Runtime.runIfWaitingForDebugger")
          for (const setup of ["Page.enable", "Network.enable", "Page.getFrameTree", "Runtime.enable"]) {
            assert.isBelow(methods.indexOf(setup), resumed, setup)
            assert.include(methods, setup)
          }
        }
      }).pipe(Effect.scoped)
    ))
})

describe("CDP target discovery", () => {
  // A cross-site iframe the back/forward cache holds with no session is told of as evicted by its target's end alone
  it.effect("discovers iframe targets, whose ends tell of evictions", () =>
    withProtocolScheduler(() =>
      Effect.gen(function*() {
        const browser = yield* makeBrowser
        const discovered = yield* Deferred.make<unknown>()
        yield* Effect.gen(function*() {
          while (true) {
            const command = yield* browser.next
            if (command.method === "Target.setDiscoverTargets") {
              yield* Deferred.succeed(discovered, command.params?.filter)
            }
            const result = command.method === "Browser.getVersion"
              ? {
                protocolVersion: "1.3",
                product: "Chrome/155.0.8059.79",
                revision: "test",
                userAgent: "HeadlessChrome",
                jsVersion: "test"
              }
              : command.method === "Target.getBrowserContexts"
              ? { browserContextIds: [] }
              : {}
            yield* browser.receive({ id: command.id, sessionId: command.sessionId, result })
          }
        }).pipe(Effect.forkScoped)
        yield* CdpAdapter.connect(browser.transport, { ownership: "attached", sink: () => Effect.void })
        assert.deepInclude(yield* Deferred.await(discovered) as Effect.Effect<Array<unknown>>, { type: "iframe" })
      }).pipe(Effect.scoped)
    ))
})

describe("CDP iframe session ending during its sync", () => {
  for (const answered of [false, true]) {
    const when = answered ? " whose replies arrive with its detach" : " whose replies never come"
    it.effect(`keeps the document the parent committed after the end of an iframe session${when}`, () =>
      withProtocolScheduler((drain) =>
        Effect.gen(function*() {
          const browser = yield* makeBrowser
          const facts: Array<Adapter.Fact> = []
          const frame = (id: string, loaderId: string, url: string, parentId?: string) => ({
            id,
            ...(parentId === undefined ? {} : { parentId }),
            loaderId,
            url,
            securityOrigin: new URL(url).origin,
            mimeType: "text/html"
          })
          const pending: Array<{ readonly id: number; readonly sessionId?: string | undefined }> = []
          yield* Effect.gen(function*() {
            while (true) {
              const command = yield* browser.next
              // The iframe's sync is still pending when its session ends
              if (command.sessionId === "S2") {
                pending.push(command)
                continue
              }
              const result = command.method === "Browser.getVersion"
                ? {
                  protocolVersion: "1.3",
                  product: "Chrome/155.0.8059.79",
                  revision: "test",
                  userAgent: "HeadlessChrome",
                  jsVersion: "test"
                }
                : command.method === "Target.getBrowserContexts"
                ? { browserContextIds: [] }
                : command.method === "Page.getFrameTree"
                ? { frameTree: { frame: frame("T1", "page", "http://127.0.0.1/") } }
                : {}
              yield* browser.receive({ id: command.id, sessionId: command.sessionId, result })
            }
          }).pipe(Effect.forkScoped)
          yield* CdpAdapter.connect(browser.transport, {
            ownership: "attached",
            sink: (fact) => Effect.sync(() => void facts.push(fact))
          })
          const attach = (sessionId: string, targetInfo: object, parent?: string) =>
            browser.receive({
              method: "Target.attachedToTarget",
              ...(parent === undefined ? {} : { sessionId: parent }),
              params: { sessionId, targetInfo: { title: "", attached: true, ...targetInfo }, waitingForDebugger: false }
            })
          yield* attach("S1", { targetId: "T1", type: "page", url: "http://127.0.0.1/" })
          yield* drain
          // An out-of-process iframe already running, as one found when attaching to a browser
          yield* attach(
            "S2",
            { targetId: "F1", type: "iframe", url: "http://localhost/cross", parentFrameId: "T1" },
            "S1"
          )
          yield* drain
          // The order recorded on Chromium 155: the iframe's commit, its detach, then the parent's commit for the frame
          yield* browser.receive({
            sessionId: "S2",
            method: "Page.frameNavigated",
            params: { frame: frame("F1", "cross", "http://localhost/cross2", "T1"), type: "Navigation" }
          })
          // In one read, the replies are still unhandled when the parent's events are queued
          if (answered) {
            for (const command of pending.splice(0)) {
              yield* browser.receive({ id: command.id, sessionId: command.sessionId, result: {} })
            }
          }
          yield* browser.receive({
            sessionId: "S1",
            method: "Target.detachedFromTarget",
            params: { sessionId: "S2", targetId: "F1" }
          })
          yield* browser.receive({
            sessionId: "S1",
            method: "Page.frameNavigated",
            params: { frame: frame("F1", "back", "http://127.0.0.1/back", "T1"), type: "Navigation" }
          })
          yield* drain
          const urls = facts.flatMap((fact) =>
            fact._tag === "DocumentCommitted" && /cross|back/.test(fact.url) ? [fact.url] : []
          )
          assert.deepStrictEqual(urls.slice(-2), ["http://localhost/cross2", "http://127.0.0.1/back"])
        }).pipe(Effect.scoped)
      ))
  }
})

describe("CDP undecided pause recovery", () => {
  it.effect("publishes the worker route after integrity loss without another browser event", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const browser = yield* makeBrowser
        const facts: Array<Adapter.Fact> = []
        yield* Effect.gen(function*() {
          while (true) {
            const command = yield* browser.next
            yield* browser.receive({
              id: command.id,
              sessionId: command.sessionId,
              result: command.method === "Browser.getVersion"
                ? {
                  protocolVersion: "1.3",
                  product: "Chrome/155.0.8059.79",
                  revision: "test",
                  userAgent: "HeadlessChrome",
                  jsVersion: "test"
                }
                : command.method === "Target.getBrowserContexts"
                ? { browserContextIds: [], defaultBrowserContextId: "default" }
                : {}
            })
          }
        }).pipe(Effect.forkScoped)
        const adapter = yield* CdpAdapter.connect(browser.transport, {
          ownership: "launched",
          sink: (fact) =>
            Effect.sync(() => {
              facts.push(fact)
            })
        })
        yield* adapter.declare(
          { _tag: "UserContext", context: adapter.defaultContext },
          { _tag: "Intercept", patterns: ["*"], phases: ["request"] }
        )
        yield* browser.receive({
          method: "Target.attachedToTarget",
          params: {
            sessionId: "SW",
            targetInfo: {
              targetId: "worker",
              type: "service_worker",
              title: "",
              url: "https://worker.test/sw.js",
              attached: true,
              browserContextId: "default"
            },
            waitingForDebugger: true
          }
        })
        yield* drain
        yield* browser.receive({
          sessionId: "SW",
          method: "Fetch.requestPaused",
          params: {
            requestId: "F1",
            networkId: "R1",
            frameId: "T1",
            resourceType: "Fetch",
            request: {
              url: "https://worker.test/favicon.ico",
              method: "GET",
              headers: {},
              initialPriority: "High",
              referrerPolicy: "strict-origin-when-cross-origin"
            }
          }
        })
        yield* drain
        assert.strictEqual(facts.filter((fact) => fact._tag === "ObligationOpened").length, 0)
        // Schema-decode failure enters the same integrity-loss hook as dropped queued events.
        yield* browser.receive({ sessionId: "SW", method: "Network.requestWillBeSent", params: {} })
        yield* drain
        const openedBeforeAnotherEvent = facts.filter((fact) => fact._tag === "ObligationOpened").length
        // An unrelated event flushes the queued route notification: recovery must not depend on one arriving.
        yield* browser.receive({
          sessionId: "SW",
          method: "Network.loadingFinished",
          params: {
            requestId: "unrelated",
            timestamp: 1,
            encodedDataLength: 0
          }
        })
        yield* drain
        assert.strictEqual(facts.filter((fact) => fact._tag === "ObligationOpened").length, 1)
        assert.strictEqual(openedBeforeAnotherEvent, 1)
      })
    ).pipe(Effect.scoped))

  it.effect("flushes Fetch.continueRequest on worker integrity loss after the route is removed", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const browser = yield* makeBrowser
        const facts: Array<Adapter.Fact> = []
        const commands: Array<Sent> = []
        yield* Effect.gen(function*() {
          while (true) {
            const command = yield* browser.next
            commands.push(command)
            yield* browser.receive({
              id: command.id,
              sessionId: command.sessionId,
              result: command.method === "Browser.getVersion"
                ? {
                  protocolVersion: "1.3",
                  product: "Chrome/155.0.8059.79",
                  revision: "test",
                  userAgent: "HeadlessChrome",
                  jsVersion: "test"
                }
                : command.method === "Target.getBrowserContexts"
                ? { browserContextIds: [], defaultBrowserContextId: "default" }
                : {}
            })
          }
        }).pipe(Effect.forkScoped)
        const adapter = yield* CdpAdapter.connect(browser.transport, {
          ownership: "launched",
          sink: (fact) =>
            Effect.sync(() => {
              facts.push(fact)
            })
        })
        const routeScope = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(routeScope, Exit.void))
        yield* adapter.declare(
          { _tag: "UserContext", context: adapter.defaultContext },
          { _tag: "Intercept", patterns: ["*"], phases: ["request"] }
        ).pipe(Scope.provide(routeScope))
        yield* browser.receive({
          method: "Target.attachedToTarget",
          params: {
            sessionId: "SW",
            targetInfo: {
              targetId: "worker",
              type: "service_worker",
              title: "",
              url: "https://worker.test/sw.js",
              attached: true,
              browserContextId: "default"
            },
            waitingForDebugger: true
          }
        })
        yield* drain
        yield* browser.receive({
          sessionId: "SW",
          method: "Fetch.requestPaused",
          params: {
            requestId: "F1",
            networkId: "R1",
            frameId: "T1",
            resourceType: "Fetch",
            request: {
              url: "https://worker.test/favicon.ico",
              method: "GET",
              headers: {},
              initialPriority: "High",
              referrerPolicy: "strict-origin-when-cross-origin"
            }
          }
        })
        yield* drain
        assert.strictEqual(facts.filter((fact) => fact._tag === "ObligationOpened").length, 0)
        assert.isFalse(
          commands.some((command) =>
            command.sessionId === "SW" && command.method === "Fetch.continueRequest" &&
            command.params?.requestId === "F1"
          )
        )
        yield* Scope.close(routeScope, Exit.void)
        yield* drain
        // Schema-decode failure enters the same integrity-loss hook as dropped queued events.
        yield* browser.receive({ sessionId: "SW", method: "Network.requestWillBeSent", params: {} })
        yield* drain
        assert.strictEqual(facts.filter((fact) => fact._tag === "ObligationOpened").length, 0)
        assert.isTrue(
          commands.some((command) =>
            command.sessionId === "SW" && command.method === "Fetch.continueRequest" &&
            command.params?.requestId === "F1"
          )
        )
      })
    ).pipe(Effect.scoped))

  it.effect("publishes a parent-held route when its dedicated worker loses events without another browser event", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const browser = yield* makeBrowser
        const facts: Array<Adapter.Fact> = []
        yield* Effect.gen(function*() {
          while (true) {
            const command = yield* browser.next
            yield* browser.receive({
              id: command.id,
              sessionId: command.sessionId,
              result: command.method === "Browser.getVersion"
                ? {
                  protocolVersion: "1.3",
                  product: "Chrome/155.0.8059.79",
                  revision: "test",
                  userAgent: "HeadlessChrome",
                  jsVersion: "test"
                }
                : command.method === "Target.getBrowserContexts"
                ? { browserContextIds: [], defaultBrowserContextId: "default" }
                : command.method === "Page.getFrameTree"
                ? {
                  frameTree: {
                    frame: {
                      id: "T1",
                      loaderId: "L1",
                      url: "https://page.test/",
                      domainAndRegistry: "page.test",
                      securityOrigin: "https://page.test",
                      mimeType: "text/html"
                    }
                  }
                }
                : {}
            })
          }
        }).pipe(Effect.forkScoped)
        const adapter = yield* CdpAdapter.connect(browser.transport, {
          ownership: "launched",
          sink: (fact) =>
            Effect.sync(() => {
              facts.push(fact)
            })
        })
        yield* adapter.declare(
          { _tag: "UserContext", context: adapter.defaultContext },
          { _tag: "Intercept", patterns: ["*"], phases: ["request"] }
        )
        yield* browser.receive({
          method: "Target.attachedToTarget",
          params: {
            sessionId: "P1",
            targetInfo: {
              targetId: "T1",
              type: "page",
              title: "",
              url: "https://page.test/",
              attached: true,
              browserContextId: "default"
            },
            waitingForDebugger: false
          }
        })
        yield* drain
        yield* browser.receive({
          sessionId: "P1",
          method: "Target.attachedToTarget",
          params: {
            sessionId: "W1",
            targetInfo: {
              targetId: "worker-1",
              type: "worker",
              title: "",
              url: "https://page.test/worker.js",
              attached: true,
              parentFrameId: "T1"
            },
            waitingForDebugger: true
          }
        })
        yield* drain
        yield* browser.receive({
          sessionId: "P1",
          method: "Fetch.requestPaused",
          params: {
            requestId: "F1",
            networkId: "R1",
            frameId: "T1",
            resourceType: "Fetch",
            request: {
              url: "https://page.test/favicon.ico",
              method: "GET",
              headers: {},
              initialPriority: "High",
              referrerPolicy: "strict-origin-when-cross-origin"
            }
          }
        })
        yield* drain
        assert.strictEqual(facts.filter((fact) => fact._tag === "ObligationOpened").length, 0)
        // Schema-decode failure enters the same integrity-loss hook as dropped queued events.
        yield* browser.receive({ sessionId: "W1", method: "Network.requestWillBeSent", params: {} })
        yield* drain
        assert.strictEqual(facts.filter((fact) => fact._tag === "ObligationOpened").length, 1)
      })
    ).pipe(Effect.scoped))
})

describe("CDP paused worker initialization", () => {
  it.effect("waits for worker interception before detaching the page session when another gate command fails", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const browser = yield* makeBrowser
        const pending = new Map<string, Sent>()
        const detaches: Array<Sent> = []
        const reply = (command: Sent, result: object = {}) =>
          browser.receive({ id: command.id, sessionId: command.sessionId, result })
        yield* Effect.gen(function*() {
          while (true) {
            const command = yield* browser.next
            if (
              command.sessionId === "SW" && !pending.has(command.method) &&
              (command.method === "Fetch.enable" || command.method === "Log.enable")
            ) {
              pending.set(command.method, command)
              continue
            }
            if (command.method === "Target.detachFromTarget") detaches.push(command)
            const result = command.method === "Browser.getVersion"
              ? {
                protocolVersion: "1.3",
                product: "Chrome/155",
                revision: "test",
                userAgent: "Chrome",
                jsVersion: "test"
              }
              : command.method === "Target.getBrowserContexts"
              ? { browserContextIds: [], defaultBrowserContextId: "default" }
              : command.method === "Page.getFrameTree"
              ? {
                frameTree: {
                  frame: { id: "P1", loaderId: "L1", url: "about:blank", securityOrigin: "://", mimeType: "text/html" }
                }
              }
              : command.method === "Debugger.setInstrumentationBreakpoint"
              ? { breakpointId: "before-script" }
              : {}
            yield* reply(command, result)
          }
        }).pipe(Effect.forkScoped)
        const adapter = yield* CdpAdapter.connect(browser.transport, { ownership: "attached", sink: () => Effect.void })
        yield* adapter.declare(
          { _tag: "UserContext", context: adapter.defaultContext },
          { _tag: "Intercept", patterns: ["*/sw.js"], phases: ["request"] }
        )
        const attach = (type: string, targetId: string, sessionId: string, parent?: string) =>
          browser.receive({
            method: "Target.attachedToTarget",
            sessionId: parent,
            params: {
              targetInfo: {
                type,
                targetId,
                title: "",
                url: type === "page" ? "about:blank" : "https://worker.test/sw.js",
                attached: true,
                browserContextId: "default"
              },
              sessionId,
              waitingForDebugger: parent !== undefined
            }
          })
        yield* attach("page", "P1", "page")
        yield* drain
        yield* attach("service_worker", "W1", "SW")
        yield* attach("service_worker", "W1", "page-worker", "page")
        yield* drain
        const log = pending.get("Log.enable")!
        const fetch = pending.get("Fetch.enable")!
        assert.isDefined(log)
        assert.isDefined(fetch)
        assert.isEmpty(detaches)
        yield* browser.receive({ id: log.id, sessionId: "SW", error: { code: -32000, message: "Log.enable failed" } })
        yield* drain
        const beforeFetchReply = detaches.slice()
        yield* reply(fetch)
        yield* drain
        assert.isEmpty(beforeFetchReply, "detached while Fetch.enable was still unanswered")
        assert.deepStrictEqual(detaches.map((command) => [command.sessionId, command.params?.sessionId]), [[
          "page",
          "page-worker"
        ]])
      }).pipe(Effect.scoped)
    ))

  it.effect("ends a service worker session when its gate command dies", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const browser = yield* makeBrowser
        const failLog = yield* Deferred.make<void>()
        const facts: Array<Adapter.Fact> = []
        yield* Effect.gen(function*() {
          while (true) {
            const command = yield* browser.next
            const result = command.method === "Browser.getVersion"
              ? {
                protocolVersion: "1.3",
                product: "Chrome/155",
                revision: "test",
                userAgent: "Chrome",
                jsVersion: "test"
              }
              : command.method === "Target.getBrowserContexts"
              ? { browserContextIds: [], defaultBrowserContextId: "default" }
              : command.method === "Debugger.setInstrumentationBreakpoint"
              ? { breakpointId: "before-script" }
              : {}
            yield* browser.receive({ id: command.id, sessionId: command.sessionId, result })
          }
        }).pipe(Effect.forkScoped)
        yield* CdpAdapter.connect({
          ...browser.transport,
          send: (message) => {
            const command: Sent = JSON.parse(message)
            return command.sessionId === "SW" && command.method === "Log.enable"
              ? Deferred.await(failLog).pipe(Effect.andThen(Effect.die(new Error("worker transport defect"))))
              : browser.transport.send(message)
          }
        }, {
          ownership: "attached",
          sink: (fact) =>
            Effect.sync(() => {
              facts.push(fact)
            })
        })
        yield* browser.receive({
          method: "Target.attachedToTarget",
          params: {
            sessionId: "SW",
            targetInfo: {
              targetId: "W1",
              type: "service_worker",
              title: "",
              url: "https://worker.test/sw.js",
              attached: true,
              browserContextId: "default"
            },
            waitingForDebugger: false
          }
        })
        yield* browser.receive({
          sessionId: "SW",
          method: "Runtime.executionContextCreated",
          params: { context: { id: 1, origin: "https://worker.test", name: "", uniqueId: "sw-1" } }
        })
        yield* drain
        const added = facts.find((fact) => fact._tag === "RealmAdded")
        assert.isDefined(added)
        yield* Deferred.succeed(failLog, undefined)
        yield* drain
        const removed = facts.find((fact) => fact._tag === "RealmRemoved" && fact.realm === added!.realm)
        assert.isDefined(removed, "the defective gate left the worker realm live")
      }).pipe(Effect.scoped)
    ))

  it.effect("writes both network overrides before resuming a service worker", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const resumed = yield* Deferred.make<void>()
      const commands: Array<Sent> = []
      const held: Array<Sent> = []
      let running = false
      const reply = (command: Sent) =>
        browser.receive({
          id: command.id,
          sessionId: command.sessionId,
          result: command.method === "Browser.getVersion"
            ? {
              protocolVersion: "1.3",
              product: "Chrome/155.0.8059.79",
              revision: "test",
              userAgent: "HeadlessChrome",
              jsVersion: "test"
            }
            : command.method === "Target.getBrowserContexts"
            ? { browserContextIds: [], defaultBrowserContextId: "default" }
            : {}
        })
      yield* Effect.gen(function*() {
        while (true) {
          const command = yield* browser.next
          commands.push(command)
          if (!running && command.sessionId === "SW" && command.method !== "Runtime.runIfWaitingForDebugger") {
            held.push(command)
            continue
          }
          yield* reply(command)
          if (command.method === "Runtime.runIfWaitingForDebugger") {
            running = true
            yield* Deferred.succeed(resumed, undefined)
            for (const pending of held.splice(0)) yield* reply(pending)
          }
        }
      }).pipe(Effect.forkScoped)
      const adapter = yield* CdpAdapter.connect(browser.transport, {
        ownership: "launched",
        sink: () => Effect.void
      })
      yield* adapter.declare(
        { _tag: "UserContext", context: adapter.defaultContext },
        { _tag: "Override", override: { _tag: "Offline", offline: true } }
      )
      yield* browser.receive({
        method: "Target.attachedToTarget",
        params: {
          sessionId: "SW",
          targetInfo: {
            targetId: "worker",
            type: "service_worker",
            title: "",
            url: "https://worker.test/sw.js",
            attached: true,
            browserContextId: "default"
          },
          waitingForDebugger: true
        }
      })
      yield* Deferred.await(resumed)
      const methods = commands.filter((command) => command.sessionId === "SW").map((command) => command.method)
      const beforeResume = methods.slice(0, methods.indexOf("Runtime.runIfWaitingForDebugger"))
      yield* browser.lose("test complete")
      assert.include(beforeResume, "Network.emulateNetworkConditionsByRule")
      assert.include(beforeResume, "Network.overrideNetworkState")
    }).pipe(Effect.scoped))

  it.effect(
    "delivers a dedicated worker's script responses before a page command returns while worker gate replies are pending",
    () =>
      withProtocolScheduler((drain) =>
        Effect.gen(function*() {
          const browser = yield* makeBrowser
          const ready = yield* Deferred.make<void>()
          const workerAutoAttach = yield* Deferred.make<Sent>()
          const workerResumed = yield* Deferred.make<void>()
          const calls = yield* Queue.unbounded<Sent>()
          const facts: Array<Adapter.Fact> = []
          const pageUrl = "http://127.0.0.1/"
          const workerUrl = "http://127.0.0.1/redirect-worker-repeat.js"
          const reply = (command: Sent, result: object = {}) =>
            browser.receive({ id: command.id, sessionId: command.sessionId, result })
          const send = (sessionId: string, method: string, params: object) =>
            browser.receive({ sessionId, method, params })

          yield* Effect.gen(function*() {
            while (true) {
              const command = yield* browser.next
              if (command.sessionId === "S1" && command.method === "Runtime.callFunctionOn") {
                yield* Queue.offer(calls, command)
                continue
              }
              if (command.sessionId === "W1" && command.method === "Target.setAutoAttach") {
                // Hold one of the worker gate's concurrent setup replies so the gate remains in flight
                // after the worker has resumed and emitted its script response events.
                yield* Deferred.succeed(workerAutoAttach, command)
                continue
              }
              if (command.sessionId === "S1" && command.method === "Runtime.enable") {
                yield* send("S1", "Runtime.executionContextCreated", {
                  context: {
                    id: 1,
                    origin: "http://127.0.0.1",
                    name: "",
                    uniqueId: "main-1",
                    auxData: { isDefault: true, type: "default", frameId: "T1" }
                  }
                })
              }
              const result = command.method === "Browser.getVersion"
                ? {
                  protocolVersion: "1.3",
                  product: "Chrome/155.0.8059.79",
                  revision: "test",
                  userAgent: "HeadlessChrome",
                  jsVersion: "test"
                }
                : command.method === "Target.getBrowserContexts"
                ? { browserContextIds: [] }
                : command.method === "Page.getFrameTree"
                ? {
                  frameTree: {
                    frame: {
                      id: "T1",
                      loaderId: "TOP",
                      url: pageUrl,
                      securityOrigin: "http://127.0.0.1",
                      mimeType: "text/html"
                    }
                  }
                }
                : {}
              yield* reply(command, result)
              if (command.sessionId === "W1" && command.method === "Runtime.runIfWaitingForDebugger") {
                yield* Deferred.succeed(workerResumed, undefined)
              }
            }
          }).pipe(Effect.forkScoped)

          const services = yield* Layer.build(BrowserImpl.layer((sink) =>
            CdpAdapter.connect(browser.transport, {
              ownership: "attached",
              sink: Effect.fnUntraced(function*(fact) {
                facts.push(fact)
                yield* sink(fact)
                if (fact._tag === "PageReady") yield* Deferred.succeed(ready, undefined)
              })
            })
          ))

          yield* browser.receive({
            method: "Target.attachedToTarget",
            params: {
              sessionId: "S1",
              targetInfo: {
                targetId: "T1",
                type: "page",
                title: "",
                url: pageUrl,
                attached: true
              },
              waitingForDebugger: false
            }
          })
          yield* Deferred.await(ready)
          const service = Context.get(services, Browser.Browser)
          const observed = (yield* service.pages.waitFor((pages) => pages.length > 0))[0]!
          const page = yield* observed.control

          // Page sends the dedicated worker's script request and ExtraInfo pairs (302 back to the same URL, then 200).
          yield* send("S1", "Network.requestWillBeSent", {
            requestId: "WREQ1",
            loaderId: "",
            documentURL: workerUrl,
            request: {
              url: workerUrl,
              method: "GET",
              headers: { "User-Agent": "HeadlessChrome/155.0.0.0" },
              mixedContentType: "none",
              initialPriority: "High",
              referrerPolicy: "strict-origin-when-cross-origin",
              isSameSite: true
            },
            timestamp: 100.1,
            wallTime: 1795492800.1,
            initiator: { type: "script" },
            redirectHasExtraInfo: false,
            type: "Script",
            frameId: "T1",
            hasUserGesture: false
          })
          yield* send("S1", "Network.requestWillBeSentExtraInfo", {
            requestId: "WREQ1",
            associatedCookies: [],
            headers: { Host: "127.0.0.1", "User-Agent": "HeadlessChrome/155.0.0.0" },
            connectTiming: { requestTime: 100.1 }
          })
          yield* send("S1", "Network.responseReceivedExtraInfo", {
            requestId: "WREQ1",
            blockedCookies: [],
            headers: { location: "/redirect-worker-repeat.js", "set-cookie": "redirected=1" },
            resourceIPAddressSpace: "Loopback",
            statusCode: 302,
            headersText:
              "HTTP/1.1 302 Found\r\nlocation: /redirect-worker-repeat.js\r\nset-cookie: redirected=1\r\n\r\n",
            cookiePartitionKeyOpaque: false,
            exemptedCookies: []
          })
          yield* send("S1", "Network.requestWillBeSentExtraInfo", {
            requestId: "WREQ1",
            associatedCookies: [],
            headers: { Host: "127.0.0.1", Cookie: "redirected=1", "User-Agent": "HeadlessChrome/155.0.0.0" },
            connectTiming: { requestTime: 100.11 }
          })
          yield* send("S1", "Network.responseReceivedExtraInfo", {
            requestId: "WREQ1",
            blockedCookies: [],
            headers: { "content-type": "application/javascript; charset=utf-8" },
            resourceIPAddressSpace: "Loopback",
            statusCode: 200,
            headersText: "HTTP/1.1 200 OK\r\ncontent-type: application/javascript; charset=utf-8\r\n\r\n",
            cookiePartitionKeyOpaque: false,
            exemptedCookies: []
          })
          yield* send("S1", "Target.attachedToTarget", {
            sessionId: "W1",
            targetInfo: {
              targetId: "WT1",
              type: "worker",
              title: workerUrl,
              url: workerUrl,
              attached: true
            },
            waitingForDebugger: true
          })

          const heldAutoAttach = yield* Deferred.await(workerAutoAttach)
          yield* Deferred.await(workerResumed)
          yield* drain

          const evaluation = yield* page.evaluateInMainWorld(() => document.title).pipe(Effect.forkScoped)
          const call = yield* Queue.take(calls)

          // Post-resume worker events arrive on the wire before the page command reply while Target.setAutoAttach is still unanswered.
          yield* send("W1", "Runtime.executionContextCreated", {
            context: {
              id: 1,
              origin: "http://127.0.0.1",
              name: "",
              uniqueId: "worker-1"
            }
          })
          yield* send("W1", "Network.responseReceived", {
            requestId: "WREQ1",
            loaderId: "",
            timestamp: 100.12,
            type: "Script",
            response: {
              url: workerUrl,
              status: 200,
              statusText: "OK",
              headers: { "content-type": "application/javascript; charset=utf-8" },
              mimeType: "application/javascript",
              charset: "utf-8",
              connectionReused: true,
              connectionId: 1,
              remoteIPAddress: "127.0.0.1",
              remotePort: 80,
              fromDiskCache: false,
              fromServiceWorker: false,
              fromPrefetchCache: false,
              encodedDataLength: 60,
              protocol: "http/1.1",
              securityState: "insecure"
            },
            hasExtraInfo: true
          })
          yield* send("W1", "Network.loadingFinished", {
            requestId: "WREQ1",
            timestamp: 100.13,
            encodedDataLength: 60
          })
          yield* reply(call, { result: { type: "string", value: "ready" } })

          assert.strictEqual(yield* Fiber.join(evaluation), "ready")

          const emittedStatuses = facts.flatMap((fact) =>
            fact._tag === "ResponseReceived" && fact.response.url === workerUrl ? [fact.response.status] : []
          )
          const history = yield* NetworkResponse.history(page, { url: workerUrl })

          yield* reply(heldAutoAttach)
          yield* browser.lose("test complete")

          assert.deepStrictEqual(emittedStatuses, [302, 200])
          assert.deepStrictEqual(history.entries.map((response) => response.status), [302, 200])
        }).pipe(Effect.scoped)
      )
  )

  it.effect(
    "ends a worker session with modelUnavailable when webSocketWorkerGate fails under Synced.after",
    () =>
      withProtocolScheduler((drain) =>
        Effect.gen(function*() {
          const browser = yield* makeBrowser
          const ready = yield* Deferred.make<void>()
          const workerBinding = yield* Deferred.make<Sent>()
          const facts: Array<Adapter.Fact> = []
          const reply = (command: Sent, result: object = {}) =>
            browser.receive({ id: command.id, sessionId: command.sessionId, result })
          const send = (sessionId: string, method: string, params: object) =>
            browser.receive({ sessionId, method, params })

          yield* Effect.gen(function*() {
            while (true) {
              const command = yield* browser.next
              if (command.sessionId === "W1" && command.method === "Runtime.addBinding") {
                yield* Deferred.succeed(workerBinding, command)
                continue
              }
              const result = command.method === "Browser.getVersion"
                ? {
                  protocolVersion: "1.3",
                  product: "Chrome/155.0.8059.79",
                  revision: "test",
                  userAgent: "HeadlessChrome",
                  jsVersion: "test"
                }
                : command.method === "Target.getBrowserContexts"
                ? { browserContextIds: [] }
                : command.method === "Page.getFrameTree"
                ? {
                  frameTree: {
                    frame: {
                      id: "T1",
                      loaderId: "TOP",
                      url: "https://example.test/",
                      securityOrigin: "https://example.test",
                      mimeType: "text/html"
                    }
                  }
                }
                : command.method === "Page.addScriptToEvaluateOnNewDocument"
                ? { identifier: `script-${command.id}` }
                : {}
              yield* reply(command, result)
            }
          }).pipe(Effect.forkScoped)

          const adapter = yield* CdpAdapter.connect(browser.transport, {
            ownership: "launched",
            sink: Effect.fnUntraced(function*(fact) {
              facts.push(fact)
              if (fact._tag === "PageReady") yield* Deferred.succeed(ready, undefined)
            })
          })

          const bridgeScope = yield* Scope.make()
          yield* Effect.addFinalizer(() => Scope.close(bridgeScope, Exit.void))
          yield* adapter.declare(
            { _tag: "UserContext", context: adapter.defaultContext },
            {
              _tag: "InitScript",
              hostBridge: {
                name: "__striderWebSocket",
                token: "token",
                scope: bridgeScope,
                captured: () => Effect.void,
                receive: () => false,
                ended: () => {},
                failed: () => {}
              },
              source: "self.bridged = true",
              world: { _tag: "Main" },
              phase: "user",
              workers: true,
              timing: "beforeAuthorScript",
              after: []
            }
          ).pipe(Scope.provide(bridgeScope))

          yield* browser.receive({
            method: "Target.attachedToTarget",
            params: {
              sessionId: "S1",
              targetInfo: {
                targetId: "T1",
                type: "page",
                title: "",
                url: "https://example.test/",
                attached: true
              },
              waitingForDebugger: false
            }
          })
          yield* Deferred.await(ready)

          yield* send("S1", "Target.attachedToTarget", {
            sessionId: "W1",
            targetInfo: {
              targetId: "WT1",
              type: "worker",
              title: "https://example.test/worker.js",
              url: "https://example.test/worker.js",
              attached: true
            },
            waitingForDebugger: true
          })

          const bindingCommand = yield* Deferred.await(workerBinding)
          yield* send("W1", "Runtime.executionContextCreated", {
            context: {
              id: 1,
              origin: "https://example.test",
              name: "",
              uniqueId: "worker-1"
            }
          })
          yield* drain
          const added = facts.find(
            (fact): fact is Extract<Adapter.Fact, { _tag: "RealmAdded" }> =>
              fact._tag === "RealmAdded" && fact.kind._tag === "Worker" && fact.kind.worker._tag === "Dedicated"
          )
          assert.isDefined(added)
          assert.isUndefined(facts.find((fact) => fact._tag === "RealmRemoved" && fact.realm === added.realm))

          yield* browser.receive({
            id: bindingCommand.id,
            sessionId: bindingCommand.sessionId,
            error: { code: -32000, message: "bridge binding rejected" }
          })
          yield* drain

          assert.isDefined(facts.find((fact) => fact._tag === "RealmRemoved" && fact.realm === added.realm))
          // A subsequent event on the ended worker session must be ignored.
          yield* send("W1", "Runtime.consoleAPICalled", {
            type: "log",
            args: [{ type: "string", value: "after end" }],
            executionContextId: 1,
            timestamp: 1
          })
          yield* drain
          assert.isUndefined(facts.find((fact) => fact._tag === "ConsoleMessage"))
          yield* browser.lose("test complete")
        }).pipe(Effect.scoped)
      )
  )

  it.effect(
    "folds post-connect shared-worker events while a non-resume gate reply is pending",
    () =>
      withProtocolScheduler((drain) =>
        Effect.gen(function*() {
          const browser = yield* makeBrowser
          const heldLogEnable = yield* Deferred.make<Sent>()
          const facts: Array<Adapter.Fact> = []
          const reply = (command: Sent, result: object = {}) =>
            browser.receive({ id: command.id, sessionId: command.sessionId, result })
          const send = (sessionId: string, method: string, params: object) =>
            browser.receive({ sessionId, method, params })

          yield* Effect.gen(function*() {
            while (true) {
              const command = yield* browser.next
              if (command.sessionId === "SHW1" && command.method === "Log.enable") {
                yield* Deferred.succeed(heldLogEnable, command)
                continue
              }
              const result = command.method === "Browser.getVersion"
                ? {
                  protocolVersion: "1.3",
                  product: "Chrome/155.0.8059.79",
                  revision: "test",
                  userAgent: "HeadlessChrome",
                  jsVersion: "test"
                }
                : command.method === "Target.getBrowserContexts"
                ? { defaultBrowserContextId: "default", browserContextIds: ["default"] }
                : {}
              yield* reply(command, result)
            }
          }).pipe(Effect.forkScoped)

          yield* CdpAdapter.connect(browser.transport, {
            ownership: "launched",
            sink: (fact) =>
              Effect.sync(() => {
                facts.push(fact)
              })
          })

          yield* browser.receive({
            method: "Target.attachedToTarget",
            params: {
              sessionId: "SHW1",
              targetInfo: {
                targetId: "SHWT1",
                type: "shared_worker",
                title: "",
                url: "https://example.test/shared.js",
                attached: true,
                browserContextId: "default"
              },
              waitingForDebugger: true
            }
          })
          const logEnable = yield* Deferred.await(heldLogEnable)
          yield* send("SHW1", "Runtime.executionContextCreated", {
            context: {
              id: 1,
              origin: "https://example.test",
              name: "",
              uniqueId: "shared-1"
            }
          })
          yield* send("SHW1", "Runtime.consoleAPICalled", {
            type: "log",
            args: [{ type: "string", value: "from shared" }],
            executionContextId: 1,
            timestamp: 1
          })
          yield* drain

          assert.isDefined(
            facts.find(
              (fact) => fact._tag === "RealmAdded" && fact.kind._tag === "Worker" && fact.kind.worker._tag === "Shared"
            )
          )
          assert.isDefined(facts.find((fact) => fact._tag === "ConsoleMessage" && fact.message.text === "from shared"))
          yield* reply(logEnable)
          yield* browser.lose("test complete")
        }).pipe(Effect.scoped)
      )
  )

  it.effect("resumes a service worker attached after the browser auto-attach reply while connect is still running", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const browser = yield* makeBrowser
        const parent = yield* Scheduler.Scheduler
        let connectingFiber: Fiber.Fiber<unknown, unknown> | undefined
        let yieldConnect = false
        const workerSetup = yield* Deferred.make<void>()
        const resumes: Array<string | undefined> = []
        const attach = (sessionId: string, type: "page" | "service_worker") =>
          browser.receive({
            method: "Target.attachedToTarget",
            params: {
              sessionId,
              targetInfo: { targetId: sessionId, type, title: "", url: "https://example.test/", attached: true },
              waitingForDebugger: false
            }
          })
        const transport = {
          ...browser.transport,
          send: (message: string) =>
            Effect.withFiber((fiber) => {
              const command: Sent = JSON.parse(message)
              if (command.method === "Target.setAutoAttach" && command.sessionId === undefined) connectingFiber = fiber
              return browser.transport.send(message)
            })
        }
        yield* Effect.gen(function*() {
          while (true) {
            const command = yield* browser.next
            if (command.method === "Target.setAutoAttach" && command.sessionId === undefined) {
              yield* attach("page", "page")
              yield* attach("existing", "service_worker")
              // Give the reader and the page gate time to run after this reply, before connect continues.
              yieldConnect = true
            }
            const result = command.method === "Browser.getVersion"
              ? {
                protocolVersion: "1.3",
                product: "Chrome/155.0.8059.79",
                revision: "test",
                userAgent: "HeadlessChrome",
                jsVersion: "test"
              }
              : command.method === "Target.getBrowserContexts" ?
              { browserContextIds: [] }
              : command.method === "Page.getFrameTree"
              ? {
                frameTree: {
                  frame: {
                    id: "page",
                    loaderId: "initial",
                    url: "https://example.test/",
                    securityOrigin: "https://example.test",
                    mimeType: "text/html"
                  }
                }
              }
              : command.method === "Debugger.setInstrumentationBreakpoint" ?
              { breakpointId: "before-script" }
              : {}
            yield* browser.receive({ id: command.id, sessionId: command.sessionId, result })
            if (command.method === "Target.setAutoAttach" && command.sessionId === "page") {
              assert.strictEqual(command.params?.waitForDebuggerOnStart, true)
              yield* attach("new", "service_worker")
            }
            if (command.method === "Runtime.enable" && command.sessionId === "new") {
              yield* Deferred.succeed(workerSetup, undefined)
            }
            if (command.method === "Runtime.runIfWaitingForDebugger") {
              resumes.push(command.sessionId)
            }
          }
        }).pipe(Effect.forkScoped)
        const connecting = yield* CdpAdapter.connect(transport, {
          ownership: "attached",
          sink: () => Effect.void
        }).pipe(
          Effect.provideService(Scheduler.Scheduler, {
            executionMode: parent.executionMode,
            makeDispatcher: () => parent.makeDispatcher(),
            shouldYield: (fiber) => (fiber === connectingFiber && yieldConnect) || parent.shouldYield(fiber)
          }),
          Effect.forkScoped
        )
        yield* Deferred.await(workerSetup)
        yieldConnect = false
        yield* Fiber.join(connecting)
        yield* drain
        assert.deepStrictEqual(resumes, ["new"])
      }).pipe(Effect.scoped)
    ))

  it.effect(
    "waits for connect-time service and shared workers to settle before connect returns",
    () =>
      withProtocolScheduler((drain) =>
        Effect.gen(function*() {
          const browser = yield* makeBrowser
          const swLogEnable = yield* Deferred.make<Sent>()
          const shwLogEnable = yield* Deferred.make<Sent>()
          const realms: Array<Extract<Adapter.Fact, { _tag: "RealmAdded" }>> = []
          const reply = (command: Sent, result: object = {}) =>
            browser.receive({ id: command.id, sessionId: command.sessionId, result })
          const send = (sessionId: string, method: string, params: object) =>
            browser.receive({ sessionId, method, params })

          yield* Effect.gen(function*() {
            while (true) {
              const command = yield* browser.next
              if (command.sessionId === undefined && command.method === "Target.setAutoAttach") {
                yield* browser.receive({
                  method: "Target.attachedToTarget",
                  params: {
                    sessionId: "SW1",
                    targetInfo: {
                      targetId: "SWT1",
                      type: "service_worker",
                      title: "",
                      url: "https://example.test/sw.js",
                      attached: true,
                      browserContextId: "default"
                    },
                    waitingForDebugger: false
                  }
                })
                yield* browser.receive({
                  method: "Target.attachedToTarget",
                  params: {
                    sessionId: "SHW1",
                    targetInfo: {
                      targetId: "SHWT1",
                      type: "shared_worker",
                      title: "",
                      url: "https://example.test/shared.js",
                      attached: true,
                      browserContextId: "default"
                    },
                    waitingForDebugger: false
                  }
                })
                yield* reply(command, {})
                continue
              }
              if (command.sessionId === "SW1" && command.method === "Log.enable") {
                yield* Deferred.succeed(swLogEnable, command)
                continue
              }
              if (command.sessionId === "SHW1" && command.method === "Log.enable") {
                yield* Deferred.succeed(shwLogEnable, command)
                continue
              }
              const result = command.method === "Browser.getVersion"
                ? {
                  protocolVersion: "1.3",
                  product: "Chrome/155.0.8059.79",
                  revision: "test",
                  userAgent: "HeadlessChrome",
                  jsVersion: "test"
                }
                : command.method === "Target.getBrowserContexts"
                ? { defaultBrowserContextId: "default", browserContextIds: ["default"] }
                : command.method === "Debugger.setInstrumentationBreakpoint"
                ? { breakpointId: "bp-1" }
                : command.method === "Runtime.evaluate"
                ? { result: { type: "string", value: "installed" } }
                : {}
              yield* reply(command, result)
            }
          }).pipe(Effect.forkScoped)

          const connecting = yield* CdpAdapter.connect(browser.transport, {
            ownership: "attached",
            sink: (fact) =>
              Effect.sync(() => {
                if (fact._tag === "RealmAdded" && fact.kind._tag === "Worker") realms.push(fact)
              })
          }).pipe(Effect.forkScoped)

          const heldSw = yield* Deferred.await(swLogEnable)
          const heldShw = yield* Deferred.await(shwLogEnable)
          yield* send("SW1", "Runtime.executionContextCreated", {
            context: { id: 1, origin: "https://example.test", name: "", uniqueId: "sw-connect-1" }
          })
          yield* send("SHW1", "Runtime.executionContextCreated", {
            context: { id: 1, origin: "https://example.test", name: "", uniqueId: "shw-connect-1" }
          })
          yield* drain
          assert.isUndefined(connecting.pollUnsafe())
          assert.strictEqual(realms.length, 0)

          yield* reply(heldSw)
          yield* reply(heldShw)
          yield* Fiber.join(connecting)
          assert.deepStrictEqual(
            realms.map((fact) => (fact.kind._tag === "Worker" ? fact.kind.worker._tag : "")).sort(),
            ["Service", "Shared"]
          )
          yield* browser.lose("test complete")
        }).pipe(Effect.scoped)
      )
  )

  it.effect(
    "holds paused dedicated-worker evaluation until Inspector.workerScriptLoaded and releases on early detach",
    () =>
      withProtocolScheduler((drain) =>
        Effect.gen(function*() {
          const browser = yield* makeBrowser
          const ready = yield* Deferred.make<void>()
          const commands: Array<Sent> = []
          const workerEval = yield* Deferred.make<Sent>()
          const facts: Array<Adapter.Fact> = []
          const reply = (command: Sent, result: object = {}) =>
            browser.receive({ id: command.id, sessionId: command.sessionId, result })
          const send = (sessionId: string, method: string, params: object) =>
            browser.receive({ sessionId, method, params })

          yield* Effect.gen(function*() {
            while (true) {
              const command = yield* browser.next
              commands.push(command)
              if (command.sessionId === "W1" && command.method === "Runtime.callFunctionOn") {
                yield* Deferred.succeed(workerEval, command)
                continue
              }
              const result = command.method === "Browser.getVersion"
                ? {
                  protocolVersion: "1.3",
                  product: "Chrome/155.0.8059.79",
                  revision: "test",
                  userAgent: "HeadlessChrome",
                  jsVersion: "test"
                }
                : command.method === "Target.getBrowserContexts"
                ? { browserContextIds: [] }
                : command.method === "Page.getFrameTree"
                ? {
                  frameTree: {
                    frame: {
                      id: "T1",
                      loaderId: "TOP",
                      url: "https://example.test/",
                      securityOrigin: "https://example.test",
                      mimeType: "text/html"
                    }
                  }
                }
                : {}
              yield* reply(command, result)
            }
          }).pipe(Effect.forkScoped)

          const adapter = yield* CdpAdapter.connect(browser.transport, {
            ownership: "launched",
            sink: Effect.fnUntraced(function*(fact) {
              facts.push(fact)
              if (fact._tag === "PageReady") yield* Deferred.succeed(ready, undefined)
            })
          })

          yield* browser.receive({
            method: "Target.attachedToTarget",
            params: {
              sessionId: "S1",
              targetInfo: {
                targetId: "T1",
                type: "page",
                title: "",
                url: "https://example.test/",
                attached: true
              },
              waitingForDebugger: false
            }
          })
          yield* Deferred.await(ready)

          // 1. Paused dedicated worker holds evaluation until Inspector.workerScriptLoaded.
          yield* send("S1", "Target.attachedToTarget", {
            sessionId: "W1",
            targetInfo: {
              targetId: "WT1",
              type: "worker",
              title: "https://example.test/worker.js",
              url: "https://example.test/worker.js",
              attached: true
            },
            waitingForDebugger: true
          })
          yield* send("W1", "Runtime.executionContextCreated", {
            context: { id: 1, origin: "https://example.test", name: "", uniqueId: "worker-1" }
          })
          yield* drain
          const w1Realm = facts.find(
            (fact): fact is Extract<Adapter.Fact, { _tag: "RealmAdded" }> =>
              fact._tag === "RealmAdded" && fact.kind._tag === "Worker" && fact.kind.worker._tag === "Dedicated"
          )
          assert.isDefined(w1Realm)

          const evaluating = yield* adapter.evaluate(w1Realm.realm, {
            functionDeclaration: "() => 42",
            arguments: [],
            awaitPromise: false,
            result: "value",
            userActivation: false
          }).pipe(Effect.forkScoped)
          yield* drain
          assert.isFalse(
            commands.some((command) => command.sessionId === "W1" && command.method === "Runtime.callFunctionOn")
          )
          assert.isUndefined(evaluating.pollUnsafe())

          yield* send("W1", "Inspector.workerScriptLoaded", {})
          const call = yield* Deferred.await(workerEval)
          yield* reply(call, {
            result: { type: "number", value: 42, deepSerializedValue: { type: "number", value: 42 } }
          })
          const outcome = yield* Fiber.join(evaluating)
          assert.deepStrictEqual(outcome, { _tag: "Value", value: { type: "number", value: 42 } })

          // 2. Detaching before Inspector.workerScriptLoaded releases an in-flight evaluation cleanly.
          yield* send("S1", "Target.attachedToTarget", {
            sessionId: "W2",
            targetInfo: {
              targetId: "WT2",
              type: "worker",
              title: "https://example.test/worker2.js",
              url: "https://example.test/worker2.js",
              attached: true
            },
            waitingForDebugger: true
          })
          yield* send("W2", "Runtime.executionContextCreated", {
            context: { id: 1, origin: "https://example.test", name: "", uniqueId: "worker-2" }
          })
          yield* drain
          const w2Realm = facts.filter(
            (fact): fact is Extract<Adapter.Fact, { _tag: "RealmAdded" }> =>
              fact._tag === "RealmAdded" && fact.kind._tag === "Worker" && fact.kind.worker._tag === "Dedicated"
          )[1]
          assert.isDefined(w2Realm)

          const heldEval = yield* adapter.evaluate(w2Realm.realm, {
            functionDeclaration: "() => 1",
            arguments: [],
            awaitPromise: false,
            result: "value",
            userActivation: false
          }).pipe(Effect.flip, Effect.forkScoped)
          yield* drain
          assert.isUndefined(heldEval.pollUnsafe())
          yield* send("S1", "Target.detachedFromTarget", { sessionId: "W2", targetId: "WT2" })
          const detachedError = yield* Fiber.join(heldEval)
          assert(detachedError._tag === "AdapterError" && detachedError.reason._tag === "Gone")

          // 3. Attaching and detaching before Synced.after runs never leaves a dangling gate or scriptLoaded hold.
          yield* send("S1", "Target.attachedToTarget", {
            sessionId: "W3",
            targetInfo: {
              targetId: "WT3",
              type: "worker",
              title: "https://example.test/worker3.js",
              url: "https://example.test/worker3.js",
              attached: true
            },
            waitingForDebugger: true
          })
          yield* send("W3", "Runtime.executionContextCreated", {
            context: { id: 1, origin: "https://example.test", name: "", uniqueId: "worker-3" }
          })
          yield* send("S1", "Target.detachedFromTarget", { sessionId: "W3", targetId: "WT3" })
          yield* drain
          const w3Realm = facts.filter(
            (fact): fact is Extract<Adapter.Fact, { _tag: "RealmAdded" }> =>
              fact._tag === "RealmAdded" && fact.kind._tag === "Worker" && fact.kind.worker._tag === "Dedicated"
          )[2]
          assert.isDefined(w3Realm)
          assert.isDefined(facts.find((fact) => fact._tag === "RealmRemoved" && fact.realm === w3Realm.realm))
          assert.isFalse(commands.some((command) => command.sessionId === "W3"))
          const earlyDetachError = yield* adapter.evaluate(w3Realm.realm, {
            functionDeclaration: "() => 1",
            arguments: [],
            awaitPromise: false,
            result: "value",
            userActivation: false
          }).pipe(Effect.flip)
          assert(earlyDetachError._tag === "AdapterError" && earlyDetachError.reason._tag === "Gone")

          yield* browser.lose("test complete")
        }).pipe(Effect.scoped)
      )
  )
})

describe("CDP paused page initialization", () => {
  for (
    const [rejected, bridged] of [[false, false], [true, false], [false, true]] as const
  ) {
    it.effect(
      `writes declarations before resume and handles the first request before renderer replies${
        rejected ? " when a declaration fails" : ""
      }${bridged ? " with a script WebSocket route" : ""}`,
      () =>
        Effect.gen(function*() {
          const browser = yield* makeBrowser
          const ready = yield* Deferred.make<void>()
          const paused = yield* Deferred.make<void>()
          const facts: Array<Adapter.Fact> = []
          const commands: Array<Sent> = []
          const held: Array<Sent> = []
          let resumed = false
          const reply = (command: Sent) =>
            browser.receive({
              id: command.id,
              sessionId: command.sessionId,
              ...(rejected && command.method === "Page.addScriptToEvaluateOnNewDocument" &&
                  command.params?.worldName === "isolated"
                ? { error: { code: -32000, message: "script installation rejected" } }
                : {
                  result: command.method === "Browser.getVersion"
                    ? {
                      protocolVersion: "1.3",
                      product: "Chrome/155.0.8059.79",
                      revision: "test",
                      userAgent: "HeadlessChrome",
                      jsVersion: "test"
                    }
                    : command.method === "Target.getBrowserContexts" ?
                    { browserContextIds: [] }
                    : command.method === "Page.getFrameTree" ?
                    {
                      frameTree: {
                        frame: {
                          id: "T1",
                          loaderId: "initial",
                          url: "about:blank",
                          securityOrigin: "://",
                          mimeType: "text/html"
                        }
                      }
                    }
                    : command.method === "Page.addScriptToEvaluateOnNewDocument" ?
                    { identifier: `script-${command.id}` }
                    : command.method === "Page.getLayoutMetrics"
                    ? metrics
                    : {}
                })
            })
          yield* Effect.gen(function*() {
            while (true) {
              const command = yield* browser.next
              commands.push(command)
              if (!resumed && command.sessionId === "S1" && command.method !== "Runtime.runIfWaitingForDebugger") {
                held.push(command)
                continue
              }
              if (command.method === "Runtime.runIfWaitingForDebugger") {
                if (bridged) {
                  yield* browser.receive({
                    sessionId: "S1",
                    method: "Runtime.executionContextCreated",
                    params: {
                      context: {
                        id: 1,
                        origin: "://",
                        name: "",
                        uniqueId: "main-1",
                        auxData: { isDefault: true, type: "default", frameId: "T1" }
                      }
                    }
                  })
                }
                yield* browser.receive({
                  sessionId: "S1",
                  method: "Fetch.requestPaused",
                  params: {
                    requestId: "fetch-1",
                    frameId: "T1",
                    resourceType: "Document",
                    request: {
                      url: "https://target.test/",
                      method: "GET",
                      headers: {},
                      initialPriority: "High",
                      referrerPolicy: "strict-origin-when-cross-origin"
                    }
                  }
                })
                // The browser cannot create the renderer to answer these commands until its route can run.
                yield* Deferred.await(paused)
                resumed = true
                for (const pending of held.splice(0).reverse()) yield* reply(pending)
              }
              yield* reply(command)
            }
          }).pipe(Effect.forkScoped)
          const adapter = yield* CdpAdapter.connect(browser.transport, {
            ownership: "launched",
            sink: Effect.fnUntraced(function*(fact) {
              facts.push(fact)
              if (fact._tag === "ObligationOpened") yield* Deferred.succeed(paused, undefined)
              if (fact._tag === "PageReady" || fact._tag === "PageInitializationFailed") {
                yield* Deferred.succeed(ready, undefined)
              }
            })
          })
          const context = { _tag: "UserContext", context: adapter.defaultContext } as const
          const scripts = yield* Scope.make()
          yield* Effect.addFinalizer(() => Scope.close(scripts, Exit.void))
          for (const world of [{ _tag: "Main" }, { _tag: "Isolated", name: "isolated" }] as const) {
            yield* adapter.declare(context, {
              _tag: "InitScript",
              source: "self.initialized = true",
              world,
              phase: "user",
              workers: false,
              timing: "beforeAuthorScript",
              after: []
            }).pipe(Scope.provide(scripts))
          }
          if (bridged) {
            // A context's script WebSocket route: its bridge's binding and capture script go out before the resume too.
            yield* adapter.declare(context, {
              _tag: "InitScript",
              hostBridge: {
                name: "__striderWebSocket",
                token: "token",
                scope: scripts,
                captured: () => Effect.void,
                receive: () => false,
                ended: () => {},
                failed: () => {}
              },
              source: "self.bridged = true",
              world: { _tag: "Main" },
              phase: "environment",
              workers: false,
              timing: "beforeAuthorScript",
              after: []
            }).pipe(Scope.provide(scripts))
          }
          yield* adapter.declare(context, {
            _tag: "Intercept",
            patterns: ["https://target.test/**"],
            phases: ["request"]
          })
          yield* adapter.declare(context, { _tag: "Override", override: { _tag: "Locale", locale: "fr-FR" } })
          yield* adapter.declare(context, {
            _tag: "Override",
            override: {
              _tag: "Viewport",
              width: 400,
              height: 300,
              deviceScaleFactor: 1,
              mobile: false
            }
          })
          yield* browser.receive({
            method: "Target.attachedToTarget",
            params: {
              sessionId: "S1",
              targetInfo: { targetId: "T1", type: "page", title: "", url: "", attached: true },
              waitingForDebugger: true
            }
          })
          yield* Deferred.await(ready)
          const sent = commands.filter((command) => command.sessionId === "S1").map((command) => command.method)
          assert.strictEqual(sent.at(-1), "Runtime.runIfWaitingForDebugger")
          assert.strictEqual(sent.filter((method) => method === "Runtime.runIfWaitingForDebugger").length, 1)
          for (
            const method of [
              "Log.enable",
              "Page.addScriptToEvaluateOnNewDocument",
              "Fetch.enable",
              "Emulation.setLocaleOverride",
              "Emulation.setUserAgentOverride",
              "Emulation.setDeviceMetricsOverride",
              ...(bridged ? ["Runtime.addBinding"] : [])
            ]
          ) {
            assert.include(sent, method)
          }
          assert.isBelow(sent.indexOf("Page.getFrameTree"), sent.indexOf("Runtime.enable"))
          // The capture script calls the bridge's binding, so the binding exists before any script is installed.
          if (bridged) {
            assert.isBelow(
              sent.indexOf("Runtime.addBinding"),
              commands.filter((command) => command.sessionId === "S1").findIndex(declaredScript)
            )
          }
          // A page that doesn't attach at about:blank is not measured before resume: its renderer may exist only
          // once its first request is routed
          assert.notInclude(sent, "Page.getLayoutMetrics")
          assert.notInclude(sent, "Page.createIsolatedWorld")
          assert.isBelow(
            sent.indexOf("Emulation.setDeviceMetricsOverride"),
            sent.indexOf("Runtime.runIfWaitingForDebugger")
          )
          assert.include(facts.map((fact) => fact._tag), rejected ? "PageInitializationFailed" : "PageReady")
          const firstScript = commands.find((command) => declaredScript(command))!
          yield* Scope.close(scripts, Exit.void).pipe(Effect.provideService(Cleanup.Confirm, true))
          assert.isTrue(commands.some((command) =>
            command.method === "Page.removeScriptToEvaluateOnNewDocument" &&
            command.params?.identifier === `script-${firstScript.id}`
          ))
          // Tear down the connection before declarations release, so no renderer replies are needed by cleanup.
          yield* browser.lose("test complete")
        }).pipe(Effect.scoped)
    )
  }

  it.effect("commits a paused popup's document when a setup reply follows the resume's reply and the commit", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const resumeSent = yield* Deferred.make<void>()
      const setup: Array<Sent> = []
      const facts: Array<Adapter.Fact> = []
      const reply = (command: Sent) =>
        browser.receive({
          id: command.id,
          sessionId: command.sessionId,
          result: command.method === "Browser.getVersion"
            ? {
              protocolVersion: "1.3",
              product: "Chrome/155.0.8059.79",
              revision: "test",
              userAgent: "HeadlessChrome",
              jsVersion: "test"
            }
            : command.method === "Target.getBrowserContexts"
            ? { browserContextIds: [] }
            : command.method === "Page.getFrameTree"
            ? {
              frameTree: {
                frame: { id: "T1", loaderId: "initial", url: "", securityOrigin: "://", mimeType: "text/html" }
              }
            }
            : {}
        })
      yield* Effect.gen(function*() {
        while (true) {
          const command = yield* browser.next
          if (command.sessionId !== "S1") {
            yield* reply(command)
            continue
          }
          setup.push(command)
          if (command.method === "Runtime.runIfWaitingForDebugger") yield* Deferred.succeed(resumeSent, undefined)
        }
      }).pipe(Effect.forkScoped)
      const adapter = yield* CdpAdapter.connect(browser.transport, {
        ownership: "launched",
        sink: (fact) => Effect.sync(() => void facts.push(fact))
      })
      yield* adapter.declare(
        { _tag: "UserContext", context: adapter.defaultContext },
        { _tag: "BodyCollection", bodies: ["response"], maxBytes: 1024 }
      )
      yield* browser.receive({
        method: "Target.attachedToTarget",
        params: {
          sessionId: "S1",
          targetInfo: { targetId: "T1", type: "page", title: "", url: "", attached: true },
          waitingForDebugger: true
        }
      })
      yield* Deferred.await(resumeSent)
      const durable = setup.find((command) => command.method === "Network.configureDurableMessages")
      assert.isDefined(durable)
      // One burst: every other reply, the resume's among them, then the commit, and only then the durable one's. The
      // initial document's lifecycle events come before `Page.setLifecycleEventsEnabled`'s reply, so the resume's reply
      // has events to wait on.
      for (const command of setup) {
        if (command.method === "Page.setLifecycleEventsEnabled") {
          for (const name of ["commit", "DOMContentLoaded", "networkAlmostIdle", "networkIdle"]) {
            yield* browser.receive({
              method: "Page.lifecycleEvent",
              sessionId: "S1",
              params: { frameId: "T1", loaderId: "initial", name, timestamp: 1 }
            })
          }
        }
        if (command !== durable) yield* reply(command)
      }
      yield* browser.receive({
        method: "Page.frameNavigated",
        sessionId: "S1",
        params: {
          frame: {
            id: "T1",
            loaderId: "popup",
            url: "https://popup.test/",
            securityOrigin: "https://popup.test",
            mimeType: "text/html"
          },
          type: "Navigation"
        }
      })
      yield* reply(durable)
      yield* browser.delivered
      for (let i = 0; i < 100; i++) yield* Effect.yieldNow
      assert.isTrue(
        facts.some((fact) => fact._tag === "DocumentCommitted" && fact.url === "https://popup.test/"),
        "the popup's commit must reach the model"
      )
      yield* browser.lose("test complete")
    }).pipe(Effect.scoped))

  it.effect("holds a paused page's script permit until the gate's identifiers arrive", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const ready = yield* Deferred.make<void>()
      const resumeSeen = yield* Deferred.make<void>()
      const commands: Array<Sent> = []
      const held: Array<Sent> = []
      let resumed = false
      const reply = (command: Sent) =>
        browser.receive({
          id: command.id,
          sessionId: command.sessionId,
          result: command.method === "Browser.getVersion"
            ? {
              protocolVersion: "1.3",
              product: "Chrome/155.0.8059.79",
              revision: "test",
              userAgent: "HeadlessChrome",
              jsVersion: "test"
            }
            : command.method === "Target.getBrowserContexts"
            ? { browserContextIds: [] }
            : command.method === "Page.getFrameTree"
            ? {
              frameTree: {
                frame: {
                  id: "T1",
                  loaderId: "initial",
                  url: "about:blank",
                  securityOrigin: "://",
                  mimeType: "text/html"
                }
              }
            }
            : command.method === "Page.addScriptToEvaluateOnNewDocument"
            ? { identifier: `script-${command.id}` }
            : {}
        })
      yield* Effect.gen(function*() {
        while (true) {
          const command = yield* browser.next
          commands.push(command)
          if (!resumed && command.sessionId === "S1" && command.method !== "Runtime.runIfWaitingForDebugger") {
            held.push(command)
            continue
          }
          if (command.method === "Runtime.runIfWaitingForDebugger") {
            // An overlapping declaration starts while the gate's replies, and so its script identifiers, are held
            yield* Deferred.succeed(resumeSeen, undefined)
            yield* Effect.yieldNow
            resumed = true
            for (const pending of held.splice(0)) yield* reply(pending)
          }
          yield* reply(command)
        }
      }).pipe(Effect.forkScoped)
      const adapter = yield* CdpAdapter.connect(browser.transport, {
        ownership: "launched",
        sink: (fact) =>
          fact._tag === "PageReady" || fact._tag === "PageInitializationFailed"
            ? Deferred.succeed(ready, undefined).pipe(Effect.asVoid)
            : Effect.void
      })
      const context = { _tag: "UserContext", context: adapter.defaultContext } as const
      const scripts = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scripts, Exit.void))
      const initScript = (source: string, world: Adapter.World) =>
        adapter.declare(context, {
          _tag: "InitScript",
          source,
          world,
          phase: "user",
          workers: false,
          timing: "beforeAuthorScript",
          after: []
        }).pipe(Scope.provide(scripts))
      yield* initScript("self.initialized = true", { _tag: "Main" })
      yield* initScript("self.isolated = true", { _tag: "Isolated", name: "isolated" })
      // The bridge's binding and capture script are queued under the same permit
      yield* adapter.declare(context, {
        _tag: "InitScript",
        hostBridge: {
          name: "__striderWebSocket",
          token: "token",
          scope: scripts,
          captured: () => Effect.void,
          receive: () => false,
          ended: () => {},
          failed: () => {}
        },
        source: "self.bridged = true",
        world: { _tag: "Main" },
        phase: "environment",
        workers: false,
        timing: "beforeAuthorScript",
        after: []
      }).pipe(Scope.provide(scripts))
      const overlapping = yield* Deferred.await(resumeSeen).pipe(
        Effect.andThen(initScript("self.overlapping = true", { _tag: "Main" })),
        Effect.forkScoped
      )
      yield* browser.receive({
        method: "Target.attachedToTarget",
        params: {
          sessionId: "S1",
          targetInfo: { targetId: "T1", type: "page", title: "", url: "", attached: true },
          waitingForDebugger: true
        }
      })
      yield* Deferred.await(ready)
      yield* Fiber.join(overlapping)
      const onPage = commands.filter((command) => command.sessionId === "S1")
      // The overlapping declaration writes only once it holds the permit, and its first write adds the script that
      // replaces the first one the gate installed. Everything before that is the gate's initial setup, its own two
      // scripts included, which ends with the one resume.
      const replacing = onPage.indexOf(onPage.filter(declaredScript)[2]!)
      assert.isAbove(replacing, 0)
      const initial = onPage.slice(0, replacing).map((command) => command.method)
      assert.strictEqual(initial.at(-1), "Runtime.runIfWaitingForDebugger")
      assert.strictEqual(
        onPage.filter((command) => command.method === "Runtime.runIfWaitingForDebugger").length,
        1
      )
      const installed = (from: number, to: number) => onPage.slice(from, to).filter(declaredScript)
      const gateScripts = installed(0, replacing)
      assert.deepStrictEqual(gateScripts.map((command) => command.params?.worldName), [undefined, "isolated"])
      assert.include(initial, "Runtime.addBinding")
      // The overlapping write removes the identifiers the gate recorded, rather than leaving its scripts installed
      const removed = (from: number) =>
        onPage.slice(from).filter((command) => command.method === "Page.removeScriptToEvaluateOnNewDocument")
          .map((command) => command.params?.identifier)
      assert.includeMembers(removed(replacing), gateScripts.map((command) => `script-${command.id}`))
      // Closing the scripts' scope removes the identifiers installed last, by commands sent after the close
      const latest = new Map(
        installed(replacing, onPage.length).map((command) => [command.params?.worldName, command] as const)
      )
      assert.strictEqual(latest.size, 2)
      const closedAt = onPage.length
      yield* Scope.close(scripts, Exit.void).pipe(Effect.provideService(Cleanup.Confirm, true))
      const afterClose = commands.filter((command) => command.sessionId === "S1").slice(closedAt)
      const removedAfterClose = afterClose.filter((command) =>
        command.method === "Page.removeScriptToEvaluateOnNewDocument"
      ).map((command) => command.params?.identifier)
      assert.includeMembers(removedAfterClose, [...latest.values()].map((command) => `script-${command.id}`))
      yield* browser.lose("test complete")
    }).pipe(Effect.scoped))
})

describe("CDP paused page viewport baseline", () => {
  for (
    const { reading, width, height, mobile, own, name } of [
      // Readings are [innerWidth, innerHeight, screen.width, screen.height]
      {
        reading: [800, 600, 800, 600],
        width: 400,
        height: 300,
        mobile: false,
        own: true,
        name: "confirms its restore"
      },
      {
        reading: [400, 300, 800, 600],
        width: 400,
        height: 300,
        mobile: false,
        own: false,
        name: "leaves a reading whose size equals the override unknown"
      },
      // A late reading on the headless shell, under a 400x700 mobile override without viewport metadata: the
      // layout is 980x1715, and the screen is the override's.
      {
        reading: [980, 1715, 400, 700],
        width: 400,
        height: 700,
        mobile: true,
        own: false,
        name: "leaves a mobile-emulated reading whose screen equals the override unknown"
      },
      // A late reading on the headless shell, under a 1280x900 desktop override: the size is the override's, and
      // the screen the page's own.
      {
        reading: [1280, 900, 800, 600],
        width: 1280,
        height: 900,
        mobile: false,
        own: false,
        name: "leaves a desktop reading whose size equals the override unknown, whatever its screen"
      }
    ] as const
  ) {
    it.effect(
      `queues a paused page's size reading without awaiting it, and ${name}`,
      () =>
        Effect.gen(function*() {
          const browser = yield* makeBrowser
          const ready = yield* Deferred.make<void>()
          const commands: Array<Sent> = []
          // The gate's reading, whose reply is held until the test releases it
          const held = yield* Deferred.make<Sent>()
          const isReading = (command: Sent) =>
            command.method === "Runtime.evaluate" &&
            command.params?.expression === "[innerWidth, innerHeight, screen.width, screen.height]" &&
            command.params?.contextId === undefined
          const reply = (command: Sent) =>
            browser.receive({
              id: command.id,
              sessionId: command.sessionId,
              result: command.method === "Browser.getVersion"
                ? {
                  protocolVersion: "1.3",
                  product: "Chrome/155.0.8059.79",
                  revision: "test",
                  userAgent: "HeadlessChrome",
                  jsVersion: "test"
                }
                : command.method === "Target.getBrowserContexts" ?
                { browserContextIds: [] }
                : command.method === "Page.getFrameTree" ?
                {
                  frameTree: {
                    frame: {
                      id: "T1",
                      loaderId: "initial",
                      url: "about:blank",
                      securityOrigin: "://",
                      mimeType: "text/html"
                    }
                  }
                }
                : command.method === "Page.createIsolatedWorld" ?
                { executionContextId: 7 }
                : isReading(command) ?
                { result: { type: "object", value: reading } }
                : command.method === "Runtime.evaluate" ?
                { result: { type: "object", value: [800, 600] } }
                : {}
            })
          yield* Effect.gen(function*() {
            while (true) {
              const command = yield* browser.next
              commands.push(command)
              if (isReading(command)) yield* Deferred.succeed(held, command)
              else yield* reply(command)
            }
          }).pipe(Effect.forkScoped)
          const warnings: Array<unknown> = []
          const loggers = yield* Logger.CurrentLoggers
          const logger = Logger.make((entry) => {
            if (entry.logLevel === "Warn") {
              warnings.push(Array.isArray(entry.message) ? entry.message[0] : entry.message)
            }
            for (const existing of loggers) existing.log(entry)
          })
          const adapter = yield* CdpAdapter.connect(browser.transport, {
            ownership: "launched",
            sink: Effect.fnUntraced(function*(fact) {
              if (fact._tag === "PageReady" || fact._tag === "PageInitializationFailed") {
                yield* Deferred.succeed(ready, undefined)
              }
            })
          })
          const declared = yield* Scope.make()
          yield* adapter.declare(
            { _tag: "UserContext", context: adapter.defaultContext },
            { _tag: "Override", override: { _tag: "Viewport", width, height, deviceScaleFactor: 1, mobile } }
          ).pipe(Scope.provide(declared))
          yield* browser.receive({
            method: "Target.attachedToTarget",
            params: {
              sessionId: "S1",
              targetInfo: { targetId: "T1", type: "page", title: "", url: "about:blank", attached: true },
              waitingForDebugger: true
            }
          })
          // The override and the resume are written while the reading's reply is outstanding
          const measurement = yield* Deferred.await(held)
          while (!commands.some((command) => command.method === "Runtime.runIfWaitingForDebugger")) {
            yield* Effect.yieldNow
          }
          const methods = commands.filter((command) => command.sessionId === "S1").map((command) => command.method)
          const at = methods.indexOf("Runtime.evaluate")
          assert.isBelow(at, methods.indexOf("Emulation.setDeviceMetricsOverride"))
          assert.notInclude(methods, "Page.getLayoutMetrics")
          assert.notInclude(methods, "Page.createIsolatedWorld")
          yield* reply(measurement)
          yield* Deferred.await(ready)
          // Releasing the viewport confirms the recorded size, or warns at once that it is unknown
          const release = Scope.close(declared, Exit.void).pipe(
            Effect.provideService(Cleanup.Confirm, true),
            Effect.provideService(Logger.CurrentLoggers, new Set([logger]))
          )
          // The failing mobile case must expose its attempted wait without spending the full cleanup budget.
          yield* mobile ? release.pipe(Deadline.withDefaultBudget("100 millis")) : release
          assert.include(
            commands.map((command) => command.method),
            "Emulation.clearDeviceMetricsOverride"
          )
          assert.deepStrictEqual(
            warnings,
            own ? [] : ["CDP viewport restoration could not be verified: original dimensions are unknown"]
          )
          yield* browser.lose("test complete")
        }).pipe(Effect.scoped)
    )
  }
})

describe("CDP combined locale and user-agent declarations", () => {
  for (const order of ["Locale first", "UserAgent first"] as const) {
    for (const timing of ["existing target", "new targets"] as const) {
      it.effect(`preserves both fields across precedence, replacement and release (${order}, ${timing})`, () =>
        Effect.gen(function*() {
          const browser = yield* makeBrowser
          const ready = yield* Queue.unbounded<Extract<Adapter.Fact, { _tag: "PageReady" }>>()
          const commands: Array<Sent> = []
          yield* Effect.gen(function*() {
            while (true) {
              const command = yield* browser.next
              commands.push(command)
              const result = command.method === "Browser.getVersion"
                ? {
                  protocolVersion: "1.3",
                  product: "Chrome/155.0.8059.79",
                  revision: "test",
                  userAgent: "HeadlessChrome",
                  jsVersion: "test"
                }
                : command.method === "Target.getBrowserContexts"
                ? { browserContextIds: [] }
                : command.method === "Page.getFrameTree"
                ? {
                  frameTree: {
                    frame: {
                      id: command.sessionId!.replace("S", "T"),
                      loaderId: "initial",
                      url: "about:blank",
                      securityOrigin: "://",
                      mimeType: "text/html"
                    }
                  }
                }
                : {}
              yield* browser.receive({ id: command.id, sessionId: command.sessionId, result })
            }
          }).pipe(Effect.forkScoped)
          const adapter = yield* CdpAdapter.connect(browser.transport, {
            ownership: "attached",
            sink: (fact) => fact._tag === "PageReady" ? Queue.offer(ready, fact).pipe(Effect.asVoid) : Effect.void
          })
          let target = 0
          const attach = Effect.gen(function*() {
            const id = ++target
            yield* browser.receive({
              method: "Target.attachedToTarget",
              params: {
                sessionId: `S${id}`,
                targetInfo: { targetId: `T${id}`, type: "page", title: "", url: "about:blank", attached: true },
                waitingForDebugger: false
              }
            })
            return (yield* Queue.take(ready)).page
          })
          const page = timing === "existing target" ? yield* attach : undefined
          const observed: Array<object> = []
          const expected: Array<object> = []
          const snapshot = Effect.fnUntraced(
            function*(step: string, userAgent: string, locale?: string, platform?: string) {
              if (timing === "new targets") yield* attach
              const sessionId = timing === "new targets" ? `S${target}` : "S1"
              observed.push({
                step,
                params: commands.findLast((command) =>
                  command.sessionId === sessionId && command.method === "Emulation.setUserAgentOverride"
                )?.params
              })
              expected.push({
                step,
                params: {
                  userAgent,
                  ...(locale === undefined ? {} : { acceptLanguage: locale }),
                  ...(platform === undefined ? {} : { platform, userAgentMetadata: hints(platform) })
                }
              })
            }
          )
          const install = Effect.fnUntraced(function*(scope: Adapter.DeclarationScope, override: Adapter.Override) {
            const lifetime = yield* Scope.make()
            yield* Effect.addFinalizer(() => Scope.close(lifetime, Exit.void))
            yield* adapter.declare(scope, { _tag: "Override", override }).pipe(Scope.provide(lifetime))
            return Scope.close(lifetime, Exit.void).pipe(Effect.provideService(Cleanup.Confirm, true))
          })
          const locale = (value: string): Adapter.Override => ({ _tag: "Locale", locale: value })
          const ua = (value: string): Adapter.Override => ({
            _tag: "UserAgent",
            userAgent: `${value} UA`,
            platform: Option.some(`${value} platform`),
            clientHints: Option.some(hints(`${value} platform`))
          })
          const browserScope: Adapter.DeclarationScope = { _tag: "Browser" }
          const contextScope: Adapter.DeclarationScope = { _tag: "UserContext", context: adapter.defaultContext }
          const first = order === "Locale first" ? locale("en-GB") : ua("Browser")
          const second = order === "Locale first" ? ua("Browser") : locale("en-GB")
          const releaseFirst = yield* install(browserScope, first)
          yield* snapshot(
            "first kind",
            order === "Locale first" ? "" : "Browser UA",
            order === "Locale first" ? "en-GB" : undefined,
            order === "Locale first" ? undefined : "Browser platform"
          )
          const releaseSecond = yield* install(browserScope, second)
          yield* snapshot("both browser kinds", "Browser UA", "en-GB", "Browser platform")
          const releaseContextLocale = yield* install(contextScope, locale("fr-FR"))
          yield* snapshot("context locale over browser UA", "Browser UA", "fr-FR", "Browser platform")
          const releaseContextUa = yield* install(contextScope, ua("Context"))
          yield* snapshot("both context kinds", "Context UA", "fr-FR", "Context platform")
          // Later browser declarations must not beat the more specific context fields.
          const releaseBrowserLocale = yield* install(browserScope, locale("de-DE"))
          const releaseBrowserUa = yield* install(browserScope, ua("Later browser"))
          yield* snapshot("later browser under context", "Context UA", "fr-FR", "Context platform")
          if (page !== undefined) {
            const pageScope: Adapter.DeclarationScope = { _tag: "Page", page }
            const releasePageLocale = yield* install(pageScope, locale("ja-JP"))
            yield* snapshot("page locale over context UA", "Context UA", "ja-JP", "Context platform")
            const releasePageUa = yield* install(pageScope, ua("Page"))
            yield* snapshot("both page kinds", "Page UA", "ja-JP", "Page platform")
            yield* releasePageLocale
            yield* snapshot("release page locale", "Page UA", "fr-FR", "Page platform")
            yield* releasePageUa
            yield* snapshot("release page UA", "Context UA", "fr-FR", "Context platform")
          }
          const releaseReplacementLocale = yield* install(contextScope, locale("it-IT"))
          yield* snapshot("replace context locale", "Context UA", "it-IT", "Context platform")
          const releaseReplacementUa = yield* install(contextScope, ua("Replacement"))
          yield* snapshot("replace context UA", "Replacement UA", "it-IT", "Replacement platform")
          yield* releaseReplacementLocale
          yield* snapshot("release replacement locale", "Replacement UA", "fr-FR", "Replacement platform")
          yield* releaseReplacementUa
          yield* snapshot("release replacement UA", "Context UA", "fr-FR", "Context platform")
          yield* releaseContextLocale
          yield* snapshot("release context locale", "Context UA", "de-DE", "Context platform")
          yield* releaseContextUa
          yield* snapshot("release context UA", "Later browser UA", "de-DE", "Later browser platform")
          yield* releaseBrowserLocale
          yield* releaseBrowserUa
          yield* snapshot("release browser replacements", "Browser UA", "en-GB", "Browser platform")
          yield* releaseSecond
          yield* snapshot(
            "release second kind",
            order === "Locale first" ? "" : "Browser UA",
            order === "Locale first" ? "en-GB" : undefined,
            order === "Locale first" ? undefined : "Browser platform"
          )
          // A fresh target with no declarations needs no command; restoration is checked on the existing target.
          yield* releaseFirst
          if (timing === "existing target") yield* snapshot("release last kind", "")
          assert.deepStrictEqual(observed, expected)
        }))
    }
  }
})

describe("CDP complete intermediate locale and user-agent payloads", () => {
  for (const order of ["Locale first", "UserAgent first"] as const) {
    for (const timing of ["existing target", "new targets"] as const) {
      it.effect(`omits a replaced platform and preserves every intermediate payload (${order}, ${timing})`, () =>
        Effect.gen(function*() {
          const browser = yield* makeBrowser
          const ready = yield* Queue.unbounded<Extract<Adapter.Fact, { _tag: "PageReady" }>>()
          const commands: Array<Sent> = []
          yield* Effect.gen(function*() {
            while (true) {
              const command = yield* browser.next
              commands.push(command)
              const result = command.method === "Browser.getVersion"
                ? {
                  protocolVersion: "1.3",
                  product: "Chrome/155.0.8059.79",
                  revision: "test",
                  userAgent: "HeadlessChrome",
                  jsVersion: "test"
                }
                : command.method === "Target.getBrowserContexts"
                ? { browserContextIds: [] }
                : command.method === "Page.getFrameTree"
                ? {
                  frameTree: {
                    frame: {
                      id: command.sessionId!.replace("S", "T"),
                      loaderId: "initial",
                      url: "about:blank",
                      securityOrigin: "://",
                      mimeType: "text/html"
                    }
                  }
                }
                : {}
              yield* browser.receive({ id: command.id, sessionId: command.sessionId, result })
            }
          }).pipe(Effect.forkScoped)
          const adapter = yield* CdpAdapter.connect(browser.transport, {
            ownership: "attached",
            sink: (fact) => fact._tag === "PageReady" ? Queue.offer(ready, fact).pipe(Effect.asVoid) : Effect.void
          })
          let target = 0
          const attach = Effect.gen(function*() {
            const id = ++target
            yield* browser.receive({
              method: "Target.attachedToTarget",
              params: {
                sessionId: `S${id}`,
                targetInfo: { targetId: `T${id}`, type: "page", title: "", url: "about:blank", attached: true },
                waitingForDebugger: false
              }
            })
            return (yield* Queue.take(ready)).page
          })
          if (timing === "existing target") yield* attach
          let cursor = 0
          const observed: Array<object> = []
          const expected: Array<object> = []
          const snapshot = Effect.fnUntraced(
            function*(step: string, userAgent: string, locale?: string, platform?: string) {
              if (timing === "new targets") yield* attach
              const sessionId = timing === "new targets" ? `S${target}` : "S1"
              const payloads = commands.slice(cursor).filter((command) =>
                command.sessionId === sessionId && command.method === "Emulation.setUserAgentOverride"
              )
              assert.isAbove(payloads.length, 0)
              cursor = commands.length
              observed.push({ step, params: payloads.map((command) => command.params) })
              expected.push({
                step,
                params: payloads.map(() => ({
                  userAgent,
                  ...(locale === undefined ? {} : { acceptLanguage: locale }),
                  ...(platform === undefined ? {} : { platform })
                }))
              })
            }
          )
          const install = Effect.fnUntraced(function*(scope: Adapter.DeclarationScope, override: Adapter.Override) {
            const lifetime = yield* Scope.make()
            yield* Effect.addFinalizer(() => Scope.close(lifetime, Exit.void))
            yield* adapter.declare(scope, { _tag: "Override", override }).pipe(Scope.provide(lifetime))
            return Scope.close(lifetime, Exit.void).pipe(Effect.provideService(Cleanup.Confirm, true))
          })
          const locale = (value: string): Adapter.Override => ({ _tag: "Locale", locale: value })
          const ua = (value: string): Adapter.Override => ({
            _tag: "UserAgent",
            userAgent: `${value} UA`,
            platform: Option.some(`${value} platform`),
            clientHints: Option.none()
          })
          const browserScope: Adapter.DeclarationScope = { _tag: "Browser" }
          const first = order === "Locale first" ? locale("en-GB") : ua("Browser")
          const second = order === "Locale first" ? ua("Browser") : locale("en-GB")
          const releaseFirst = yield* install(browserScope, first)
          yield* snapshot(
            "first kind",
            order === "Locale first" ? "" : "Browser UA",
            order === "Locale first" ? "en-GB" : undefined,
            order === "Locale first" ? undefined : "Browser platform"
          )
          const releaseSecond = yield* install(browserScope, second)
          yield* snapshot("both browser kinds", "Browser UA", "en-GB", "Browser platform")
          const releaseReplacement = yield* install(browserScope, {
            _tag: "UserAgent",
            userAgent: "Replacement UA",
            platform: Option.none(),
            clientHints: Option.none()
          })
          yield* snapshot("replace without platform", "Replacement UA", "en-GB")
          const releaseLocale = yield* install(browserScope, locale("fr-FR"))
          yield* snapshot("locale with platform absent", "Replacement UA", "fr-FR")
          yield* releaseLocale
          yield* snapshot("release locale replacement", "Replacement UA", "en-GB")
          yield* releaseReplacement
          yield* snapshot("restore platform", "Browser UA", "en-GB", "Browser platform")
          yield* releaseSecond
          yield* snapshot(
            "release second kind",
            order === "Locale first" ? "" : "Browser UA",
            order === "Locale first" ? "en-GB" : undefined,
            order === "Locale first" ? undefined : "Browser platform"
          )
          yield* releaseFirst
          assert.deepStrictEqual(observed, expected)
        }))
    }
  }
})

describe("CDP locale declaration release", () => {
  for (const holdLanguageReply of [false, true]) {
    for (const mode of ["reset", "remaining", "replacement"] as const) {
      it.effect(`does not reapply a released locale from an in-flight target configuration (${mode}, ${holdLanguageReply ? "held release language reply" : "overtaking replies"})`, () =>
        withProtocolScheduler((drain) =>
          Effect.gen(function*() {
            const remaining = mode === "reset" ? undefined : "de-DE"
            const browser = yield* makeBrowser
            const heldLocale = yield* Deferred.make<Sent>()
            const resumeReplies = yield* Deferred.make<void>()
            const ready = yield* Deferred.make<void>()
            const commands: Array<Sent> = []
            const reply = (command: Sent, result: object = {}) =>
              browser.receive({ id: command.id, sessionId: command.sessionId, result })
            yield* Effect.gen(function*() {
              while (true) {
                const command = yield* browser.next
                commands.push(command)
                // Hold configuration at its locale command. Holding reset's language reply too
                // reproduces the observed FIFO overlap. With a remaining/replacement locale,
                // its locale reply overtakes this one before its language reply is held.
                if (command.method === "Emulation.setLocaleOverride" && command.params?.locale === "fr-FR") {
                  yield* Deferred.succeed(heldLocale, command)
                  continue
                }
                if (
                  holdLanguageReply && command.method === "Emulation.setUserAgentOverride" &&
                  command.params?.acceptLanguage !== "fr-FR"
                ) {
                  yield* Deferred.await(resumeReplies)
                }
                const result = command.method === "Browser.getVersion"
                  ? {
                    protocolVersion: "1.3",
                    product: "Chrome/155.0.8059.79",
                    revision: "test",
                    userAgent: "HeadlessChrome",
                    jsVersion: "test"
                  }
                  : command.method === "Target.getBrowserContexts"
                  ? { browserContextIds: [] }
                  : command.method === "Page.getFrameTree"
                  ? {
                    frameTree: {
                      frame: {
                        id: "T1",
                        loaderId: "initial",
                        url: "about:blank",
                        securityOrigin: "://",
                        mimeType: "text/html"
                      }
                    }
                  }
                  : {}
                yield* reply(command, result)
              }
            }).pipe(Effect.forkScoped)
            const adapter = yield* CdpAdapter.connect(browser.transport, {
              ownership: "attached",
              sink: (fact) =>
                fact._tag === "PageReady" ? Deferred.succeed(ready, undefined).pipe(Effect.asVoid) : Effect.void
            })
            if (mode === "remaining") {
              yield* adapter.declare(
                { _tag: "UserContext", context: adapter.defaultContext },
                { _tag: "Override", override: { _tag: "Locale", locale: "de-DE" } }
              )
            }
            const declarationScope = yield* Scope.make()
            yield* Effect.addFinalizer(() => Scope.close(declarationScope, Exit.void))
            // Installing before attachment makes configureTarget the sole source of fr-FR application.
            yield* adapter.declare(
              { _tag: "UserContext", context: adapter.defaultContext },
              { _tag: "Override", override: { _tag: "Locale", locale: "fr-FR" } }
            ).pipe(Scope.provide(declarationScope))
            yield* browser.receive({
              method: "Target.attachedToTarget",
              params: {
                sessionId: "S1",
                targetInfo: { targetId: "T1", type: "page", title: "", url: "about:blank", attached: true },
                waitingForDebugger: false
              }
            })
            const held = yield* Deferred.await(heldLocale)
            const replacement = mode === "replacement"
              ? yield* adapter.declare(
                { _tag: "UserContext", context: adapter.defaultContext },
                { _tag: "Override", override: { _tag: "Locale", locale: "de-DE" } }
              ).pipe(Effect.forkScoped)
              : undefined
            // Start release while configuration is awaiting its locale reply. Let runnable fibers drain:
            // the unfixed adapter sends reset-UA here, matching the retained Chromium FIFO overlap.
            const closing = yield* Scope.close(declarationScope, Exit.void).pipe(
              Effect.provideService(Cleanup.Confirm, true),
              Effect.forkChild
            )
            yield* drain
            yield* reply(held)
            yield* Deferred.succeed(resumeReplies, undefined)
            yield* Fiber.join(closing)
            if (replacement !== undefined) yield* Fiber.join(replacement)
            yield* Deferred.await(ready)
            const localeCommands = commands.filter((command) => command.method === "Emulation.setLocaleOverride")
            assert.deepStrictEqual(localeCommands.at(-1)?.params, remaining === undefined ? {} : { locale: remaining })
            const languageCommands = commands.filter((command) => command.method === "Emulation.setUserAgentOverride")
            assert.deepStrictEqual(languageCommands.at(-1)?.params, {
              userAgent: "",
              ...(remaining === undefined ? {} : { acceptLanguage: remaining })
            })
            assert.strictEqual(languageCommands.at(-1)?.sessionId, "S1")
          })
        ))
    }
  }
  it.effect("reads current declarations when queued target configuration acquires the permit", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const browser = yield* makeBrowser
        const heldLocale = yield* Deferred.make<Sent>()
        const heldGate = yield* Deferred.make<Sent>()
        const ready = yield* Deferred.make<void>()
        const commands: Array<Sent> = []
        let holdingLocale = true
        const reply = (command: Sent, result: object = {}) =>
          browser.receive({ id: command.id, sessionId: command.sessionId, result })
        yield* Effect.gen(function*() {
          while (true) {
            const command = yield* browser.next
            commands.push(command)
            // Hold installation's first locale reply; any stale configuration command must
            // still receive its reply so the regression reports an assertion, not a deadlock.
            if (
              command.method === "Emulation.setLocaleOverride" && command.params?.locale === "fr-FR" && holdingLocale
            ) {
              holdingLocale = false
              yield* Deferred.succeed(heldLocale, command)
              continue
            }
            if (command.method === "Target.setAutoAttach" && command.sessionId === "S1") {
              yield* Deferred.succeed(heldGate, command)
              continue
            }
            const result = command.method === "Browser.getVersion"
              ? {
                protocolVersion: "1.3",
                product: "Chrome/155.0.8059.79",
                revision: "test",
                userAgent: "HeadlessChrome",
                jsVersion: "test"
              }
              : command.method === "Target.getBrowserContexts"
              ? { browserContextIds: [] }
              : command.method === "Page.getFrameTree"
              ? {
                frameTree: {
                  frame: {
                    id: "T1",
                    loaderId: "initial",
                    url: "about:blank",
                    securityOrigin: "://",
                    mimeType: "text/html"
                  }
                }
              }
              : {}
            yield* reply(command, result)
          }
        }).pipe(Effect.forkScoped)
        const adapter = yield* CdpAdapter.connect(browser.transport, {
          ownership: "attached",
          sink: (fact) =>
            fact._tag === "PageReady" ? Deferred.succeed(ready, undefined).pipe(Effect.asVoid) : Effect.void
        })
        yield* browser.receive({
          method: "Target.attachedToTarget",
          params: {
            sessionId: "S1",
            targetInfo: { targetId: "T1", type: "page", title: "", url: "about:blank", attached: true },
            waitingForDebugger: false
          }
        })
        // Attachment has registered the target, but its gate has not reached configureTarget yet.
        const gate = yield* Deferred.await(heldGate)
        const scope = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
        const installing = yield* adapter.declare(
          { _tag: "UserContext", context: adapter.defaultContext },
          { _tag: "Override", override: { _tag: "Locale", locale: "fr-FR" } }
        ).pipe(Scope.provide(scope), Effect.forkChild)
        const locale = yield* Deferred.await(heldLocale)
        // Installation holds the override permit. Configuration now queues behind it.
        yield* reply(gate)
        yield* drain
        // Remove the declaration before configuration can acquire the permit.
        const closing = yield* Scope.close(scope, Exit.void).pipe(
          Effect.provideService(Cleanup.Confirm, true),
          Effect.forkChild
        )
        yield* drain
        yield* reply(locale)
        yield* Fiber.join(installing)
        yield* Fiber.join(closing)
        yield* Deferred.await(ready)
        // Only installation may write fr-FR; a pre-permit snapshot makes configuration write it again.
        assert.strictEqual(
          commands.filter((command) =>
            command.method === "Emulation.setLocaleOverride" && command.params?.locale === "fr-FR"
          ).length,
          1
        )
        assert.deepStrictEqual(
          commands.findLast((command) => command.method === "Emulation.setUserAgentOverride")?.params,
          { userAgent: "" }
        )
      })
    ))

  it.effect("writes a declaration to a page in its initial sync only once the frame tree has replied", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const browser = yield* makeBrowser
        const heldTree = yield* Deferred.make<Sent>()
        const ready = yield* Deferred.make<void>()
        const commands: Array<Sent> = []
        const reply = (command: Sent, result: object = {}) =>
          browser.receive({ id: command.id, sessionId: command.sessionId, result })
        const tree = {
          frameTree: {
            frame: { id: "T1", loaderId: "initial", url: "about:blank", securityOrigin: "://", mimeType: "text/html" }
          }
        }
        yield* Effect.gen(function*() {
          while (true) {
            const command = yield* browser.next
            commands.push(command)
            if (command.method === "Page.getFrameTree" && command.sessionId === "S1") {
              yield* Deferred.succeed(heldTree, command)
              continue
            }
            const result = command.method === "Browser.getVersion"
              ? {
                protocolVersion: "1.3",
                product: "Chrome/155.0.8059.79",
                revision: "test",
                userAgent: "HeadlessChrome",
                jsVersion: "test"
              }
              : command.method === "Target.getBrowserContexts"
              ? { browserContextIds: [] }
              : {}
            yield* reply(command, result)
          }
        }).pipe(Effect.forkScoped)
        const adapter = yield* CdpAdapter.connect(browser.transport, {
          ownership: "attached",
          sink: (fact) =>
            fact._tag === "PageReady" ? Deferred.succeed(ready, undefined).pipe(Effect.asVoid) : Effect.void
        })
        yield* browser.receive({
          method: "Target.attachedToTarget",
          params: {
            sessionId: "S1",
            targetInfo: { targetId: "T1", type: "page", title: "", url: "about:blank", attached: true },
            waitingForDebugger: false
          }
        })
        const held = yield* Deferred.await(heldTree)
        const installing = yield* adapter.declare(
          { _tag: "UserContext", context: adapter.defaultContext },
          { _tag: "Override", override: { _tag: "Locale", locale: "fr-FR" } }
        ).pipe(Effect.forkScoped)
        yield* drain
        // Events received before the tree's reply are discarded, so nothing may cause one yet
        assert.isFalse(commands.some((command) => command.method === "Emulation.setLocaleOverride"))
        yield* reply(held, tree)
        yield* Fiber.join(installing)
        yield* Deferred.await(ready)
        assert.isTrue(
          commands.some((command) =>
            command.method === "Emulation.setLocaleOverride" && command.params?.locale === "fr-FR"
          )
        )
      })
    ))
})

describe("CDP viewport restoration", () => {
  it.effect("leaves other overrides free to apply while it waits for the renderer", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const browser = yield* makeBrowser
        const ready = yield* Deferred.make<void>()
        const commands: Array<Sent> = []
        // The renderer stays at another width after the override clears, so restoration keeps waiting for a resize.
        let width = 800
        yield* Effect.gen(function*() {
          while (true) {
            const command = yield* browser.next
            commands.push(command)
            if (command.method === "Emulation.clearDeviceMetricsOverride") width = 999
            const result = command.method === "Browser.getVersion"
              ? {
                protocolVersion: "1.3",
                product: "Chrome/155.0.8059.79",
                revision: "test",
                userAgent: "HeadlessChrome",
                jsVersion: "test"
              }
              : command.method === "Target.getBrowserContexts"
              ? { browserContextIds: [] }
              : command.method === "Page.getFrameTree"
              ? {
                frameTree: {
                  frame: {
                    id: "T1",
                    loaderId: "initial",
                    url: "about:blank",
                    securityOrigin: "://",
                    mimeType: "text/html"
                  }
                }
              }
              : command.method === "Page.createIsolatedWorld"
              ? { executionContextId: 7 }
              : command.method === "Runtime.evaluate"
              ? { result: { type: "object", value: [width, 600] } }
              : {}
            yield* browser.receive({ id: command.id, sessionId: command.sessionId, result })
          }
        }).pipe(Effect.forkScoped)
        const adapter = yield* CdpAdapter.connect(browser.transport, {
          ownership: "attached",
          sink: (fact) =>
            fact._tag === "PageReady" ? Deferred.succeed(ready, undefined).pipe(Effect.asVoid) : Effect.void
        })
        yield* browser.receive({
          method: "Target.attachedToTarget",
          params: {
            sessionId: "S1",
            targetInfo: { targetId: "T1", type: "page", title: "", url: "about:blank", attached: true },
            waitingForDebugger: false
          }
        })
        yield* Deferred.await(ready)
        const context = { _tag: "UserContext", context: adapter.defaultContext } as const
        const viewportScope = yield* Scope.make()
        yield* adapter.declare(context, {
          _tag: "Override",
          override: { _tag: "Viewport", width: 400, height: 300, deviceScaleFactor: 1, mobile: false }
        }).pipe(Scope.provide(viewportScope))
        const restoring = yield* Scope.close(viewportScope, Exit.void).pipe(Effect.forkChild)
        yield* drain
        const locale = yield* adapter.declare(context, {
          _tag: "Override",
          override: { _tag: "Locale", locale: "fr-FR" }
        }).pipe(Effect.forkScoped)
        yield* drain
        const sentWhileRestoring = commands.some((command) => command.method === "Emulation.setLocaleOverride")
        // Let restoration finish, so a failure reports the assertion rather than a hung teardown.
        width = 800
        yield* browser.receive({ method: "Page.frameResized", params: {}, sessionId: "S1" })
        yield* Fiber.join(restoring)
        yield* Fiber.join(locale)
        assert.isTrue(sentWhileRestoring)
      })
    ))
  it.effect("leaves other overrides free to apply while target configuration waits for viewport measurement", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const browser = yield* makeBrowser
        const ready = yield* Deferred.make<void>()
        const commands: Array<Sent> = []
        const measurement = yield* Deferred.make<Sent>()
        let holdMeasurement = true
        yield* Effect.gen(function*() {
          while (true) {
            const command = yield* browser.next
            commands.push(command)
            if (command.method === "Page.createIsolatedWorld" && holdMeasurement) {
              holdMeasurement = false
              yield* Deferred.succeed(measurement, command)
              continue
            }
            const result = command.method === "Browser.getVersion"
              ? {
                protocolVersion: "1.3",
                product: "Chrome/155.0.8059.79",
                revision: "test",
                userAgent: "HeadlessChrome",
                jsVersion: "test"
              }
              : command.method === "Target.getBrowserContexts"
              ? { browserContextIds: [] }
              : command.method === "Page.getFrameTree"
              ? {
                frameTree: {
                  frame: {
                    id: "T1",
                    loaderId: "initial",
                    url: "about:blank",
                    securityOrigin: "://",
                    mimeType: "text/html"
                  }
                }
              }
              : command.method === "Page.createIsolatedWorld"
              ? { executionContextId: 7 }
              : command.method === "Runtime.evaluate"
              ? { result: { type: "object", value: [800, 600] } }
              : {}
            yield* browser.receive({ id: command.id, sessionId: command.sessionId, result })
          }
        }).pipe(Effect.forkScoped)
        const adapter = yield* CdpAdapter.connect(browser.transport, {
          ownership: "attached",
          sink: (fact) =>
            fact._tag === "PageReady" ? Deferred.succeed(ready, undefined).pipe(Effect.asVoid) : Effect.void
        })
        const context = { _tag: "UserContext", context: adapter.defaultContext } as const
        // Installation before attachment means the blocked viewport operation belongs to configuration.
        yield* adapter.declare(context, {
          _tag: "Override",
          override: { _tag: "Viewport", width: 400, height: 300, deviceScaleFactor: 1, mobile: false }
        })
        yield* browser.receive({
          method: "Target.attachedToTarget",
          params: {
            sessionId: "S1",
            targetInfo: { targetId: "T1", type: "page", title: "", url: "about:blank", attached: true },
            waitingForDebugger: false
          }
        })
        const held = yield* Deferred.await(measurement)
        const locale = yield* adapter.declare(context, {
          _tag: "Override",
          override: { _tag: "Locale", locale: "fr-FR" }
        }).pipe(Effect.forkScoped)
        yield* drain
        const sentWhileConfiguring = commands.some((command) => command.method === "Emulation.setLocaleOverride")
        yield* browser.receive({ id: held.id, sessionId: held.sessionId, result: { executionContextId: 7 } })
        yield* Deferred.await(ready)
        yield* Fiber.join(locale)
        assert.isTrue(sentWhileConfiguring)
      })
    ))
})

describe("CDP adapter redirect headers", () => {
  for (
    const ordering of [
      "captured",
      "early ExtraInfo",
      "all early",
      "ambiguous prefix",
      "all late",
      "failed last hop",
      "first without ExtraInfo",
      "last without ExtraInfo"
    ] as const
  ) {
    for (const assertion of ["per-hop headers", "JSON HAR body"] as const) {
      it.effect(`attributes redirected request ExtraInfo to its own hop: ${ordering}, ${assertion}`, () =>
        Effect.gen(function*() {
          const browser = yield* makeBrowser
          const ready = yield* Deferred.make<void>()
          const finished = yield* Deferred.make<void>()
          const settled = yield* Deferred.make<void>()
          const facts: Array<Adapter.Fact> = []
          // Answer only the handshake and target configuration; request events below are captured payloads.
          yield* Effect.gen(function*() {
            while (true) {
              const command = yield* browser.next
              const result = command.method === "Browser.getVersion"
                ? {
                  protocolVersion: "1.3",
                  product: "Chrome/155.0.8059.79",
                  revision: "test",
                  userAgent: "HeadlessChrome",
                  jsVersion: "test"
                }
                : command.method === "Target.getBrowserContexts"
                ? { browserContextIds: [] }
                : command.method === "Page.getFrameTree"
                ? {
                  frameTree: {
                    frame: {
                      id: "76F3487A52CF4F79FE4AD28961E44D32",
                      loaderId: "initial",
                      url: "about:blank",
                      securityOrigin: "://",
                      mimeType: "text/html"
                    }
                  }
                }
                : {}
              yield* browser.receive({ id: command.id, sessionId: command.sessionId, result })
            }
          }).pipe(Effect.forkScoped)
          const adapter = yield* CdpAdapter.connect(browser.transport, {
            ownership: "attached",
            sink: Effect.fnUntraced(function*(fact) {
              facts.push(fact)
              if (fact._tag === "ConnectionOpened") yield* Deferred.succeed(settled, undefined)
              if (fact._tag === "PageReady") {
                yield* Deferred.succeed(ready, undefined)
              }
              if (
                (fact._tag === "RequestFinished" || fact._tag === "RequestFailed") &&
                facts.filter((fact) => fact._tag === "RequestFinished" || fact._tag === "RequestFailed").length === 2
              ) {
                yield* Deferred.succeed(finished, undefined)
              }
            })
          })
          yield* browser.receive({
            method: "Target.attachedToTarget",
            params: {
              sessionId: "S1",
              targetInfo: { targetId: "T1", type: "page", title: "", url: "about:blank", attached: true },
              waitingForDebugger: false
            }
          })
          yield* Deferred.await(ready)
          yield* adapter.declare(
            { _tag: "UserContext", context: adapter.defaultContext },
            { _tag: "BodyCollection", bodies: ["request"], maxBytes: 1024 }
          )
          // Chromium 155 capture lines 63, 65–70, 72, 80, unchanged payloads.
          // The vendored CDP requestWillBeSentExtraInfo contract permits either event to arrive first.
          // Synthetic variants preserve each ExtraInfo stream's hop order and exercise the absence flags.
          const events = structuredClone(captured)
          // Give response headers distinct values so attribution cannot pass by matching identical headers.
          Object.assign(events[2]!.params.headers!, { "x-hop": "first" })
          Object.assign(events[5]!.params.headers!, { "x-hop": "last" })
          let reordered = [...events]
          if (ordering === "early ExtraInfo") {
            reordered = [events[0]!, events[1]!, events[2]!, events[4]!, events[3]!, ...events.slice(5)]
          }
          if (ordering === "all early") {
            reordered = [events[1]!, events[2]!, events[4]!, events[5]!, events[0]!, events[3]!, ...events.slice(6)]
          }
          if (ordering === "all late") {
            reordered = [
              events[0]!,
              events[3]!,
              events[6]!,
              events[1]!,
              events[2]!,
              events[4]!,
              events[5]!,
              ...events.slice(7)
            ]
          }
          if (ordering === "first without ExtraInfo") {
            Object.assign(events[3]!.params, { redirectHasExtraInfo: false })
            reordered = [events[0]!, events[4]!, events[5]!, events[3]!, ...events.slice(6)]
          }
          if (ordering === "last without ExtraInfo") {
            Object.assign(events[6]!.params, { hasExtraInfo: false })
            Object.assign(events[3]!.params.request!.headers, { "content-type": "application/json" })
            reordered = [events[0]!, events[3]!, events[1]!, events[2]!, ...events.slice(6)]
          }
          if (ordering === "failed last hop") {
            reordered = events.slice(0, 6)
          }
          if (ordering === "ambiguous prefix") {
            // Exactly the prefix used by the outstanding-response test below. Only later events reveal
            // that this ExtraInfo belongs to the next hop, rather than the visible request.
            for (const event of captured.slice(0, 2)) {
              yield* browser.receive({ method: event.method, params: event.params, sessionId: "S1" })
            }
            yield* browser.receive({
              method: "Network.webSocketCreated",
              sessionId: "S1",
              params: { requestId: "sentinel", url: "ws://127.0.0.1/" }
            })
            yield* Deferred.await(settled)
            assert.deepStrictEqual(facts.filter((fact) => fact._tag === "HopHeaders"), [])
            Object.assign(events[3]!.params, { redirectHasExtraInfo: false })
            Object.assign(events[3]!.params.redirectResponse!, { fromDiskCache: true, timing: undefined })
            reordered = [events[3]!, events[5]!, ...events.slice(6)]
          }

          for (const event of reordered) {
            yield* browser.receive({ method: event.method, params: event.params, sessionId: "S1" })
          }
          if (ordering === "failed last hop") {
            yield* browser.receive({
              method: "Network.loadingFailed",
              sessionId: "S1",
              params: {
                requestId: events[0]!.params.requestId,
                timestamp: 772297,
                type: "Fetch",
                errorText: "net::ERR_FAILED"
              }
            })
          }
          yield* Deferred.await(finished)
          const requests = facts.filter((fact) => fact._tag === "RequestSent")
          const headers = facts.filter((fact): fact is Extract<Adapter.Fact, { _tag: "HopHeaders" }> =>
            fact._tag === "HopHeaders" && fact.phase === "request"
          )
          assert.strictEqual(requests.length, 2)
          if (ordering === "ambiguous prefix") {
            assert.deepStrictEqual(
              headers.map((fact) => ({ hop: fact.hop, cookie: HeaderFields.headersOf(fact.fields).cookie })),
              [
                { hop: requests[0]!.request.hop, cookie: undefined },
                { hop: requests[1]!.request.hop, cookie: "flavor=oat" }
              ]
            )
          }
          if (assertion === "per-hop headers") {
            const received = facts.filter((fact): fact is Extract<Adapter.Fact, { _tag: "HopHeaders" }> =>
              fact._tag === "HopHeaders" && fact.phase === "response"
            )
            assert.deepStrictEqual(
              received.map((fact) => ({ hop: fact.hop, value: HeaderFields.headersOf(fact.fields)["x-hop"] })),
              (ordering === "first without ExtraInfo" || ordering === "ambiguous prefix") ?
                [{ hop: requests[1]!.request.hop, value: "last" }]
                : ordering === "last without ExtraInfo" ?
                [{ hop: requests[0]!.request.hop, value: "first" }]
                : [{ hop: requests[0]!.request.hop, value: "first" }, { hop: requests[1]!.request.hop, value: "last" }]
            )
            assert.deepStrictEqual(
              headers.map((fact) => ({
                hop: fact.hop,
                contentType: HeaderFields.headersOf(fact.fields)["content-type"]
              })),
              [
                { hop: requests[0]!.request.hop, contentType: "application/json" },
                { hop: requests[1]!.request.hop, contentType: "application/json" }
              ]
            )
          } else {
            for (const { request } of requests) {
              const body = yield* adapter.requestBody(request.hop)
              assert.strictEqual(new TextDecoder().decode(Option.getOrThrow(body)), "{\"q\":\"hats\"}")
              // Apply HopHeaders by hop as the model does; pass the adapter's actual body to the HAR exporter.
              const { entry } = Har.entryOf(
                {
                  request,
                  hop: Option.some({
                    request,
                    state: Readable.of(
                      yield* SubscriptionRef.make({
                        response: Option.none(),
                        received: Option.none(),
                        continued: Option.none(),
                        sent: Option.fromUndefinedOr(headers.findLast((fact) => fact.hop === request.hop)?.fields)
                      })
                    ),
                    sentKnown: Deferred.makeUnsafe(),
                    end: Deferred.makeUnsafe(),
                    fulfilled: Option.none(),
                    page: Option.none(),
                    context: Option.none()
                  }),
                  end: Option.none(),
                  body: Option.none(),
                  requestBody: Option.some(body),
                  frames: [],
                  observedBy: Option.none(),
                  done: Deferred.makeUnsafe()
                },
                { wall: 0, monotonic: request.at },
                {
                  detail: "full",
                  include: new Set(["requestBodies"]),
                  bodies: { _tag: "Embed" }
                }
              )
              assert.deepStrictEqual((entry.request as Record<string, unknown>).postData, {
                mimeType: "application/json",
                text: "{\"q\":\"hats\"}"
              })
            }
          }
        }))
    }
  }
})

// A script a declaration installs, not the folder watch every page and frame target gets in the utility world
const declaredScript = (command: Sent) =>
  command.method === "Page.addScriptToEvaluateOnNewDocument" &&
  !String(command.params?.worldName).startsWith("__strider_utility__")

const metrics = {
  // The deprecated fields, in device pixels, which Strider reads the scrollable area's edge from
  layoutViewport: { pageX: 10, pageY: 20, clientWidth: 800, clientHeight: 600 },
  visualViewport: { offsetX: 0, offsetY: 0, pageX: 10, pageY: 20, clientWidth: 800, clientHeight: 600, scale: 1 },
  cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600 },
  cssVisualViewport: {
    offsetX: 0,
    offsetY: 0,
    pageX: 10,
    pageY: 20,
    clientWidth: 800,
    clientHeight: 600,
    scale: 1
  },
  cssContentSize: { x: 0, y: 0, width: 900, height: 1800 }
}
/** Client hints named for the platform they describe. */
const hints = (platform: string) => ({ platform, platformVersion: "1", architecture: "", model: "", mobile: false })

const replyMetrics = (browser: Effect.Success<typeof makeBrowser>, command: Sent) =>
  browser.receive({ id: command.id, sessionId: command.sessionId, result: metrics })

/** A synthetic CDP connection folded into the real public Browser layer. */
const sentHeaders = Effect.fnUntraced(
  function*(
    holdMetrics = false,
    holdStart = false,
    holdStop = false,
    blockStop = false,
    blockStart = false,
    pdf: { holdPrint?: boolean; holdRead?: boolean; holdClose?: boolean } = {},
    responseBodyError?: { readonly code: number; readonly message: string }
  ) {
    const browser = yield* makeBrowser
    const ready = yield* Deferred.make<void>()
    const settled = yield* Queue.unbounded<void>()
    const obligationsEnded = yield* Queue.unbounded<Extract<Adapter.Fact, { readonly _tag: "ObligationEnded" }>>()
    const facts: Array<Adapter.Fact> = []
    const commands: Array<Sent> = []
    const screenshotWork = yield* Queue.unbounded<Sent>()
    const stops = yield* Queue.unbounded<Sent>()
    const stopDeadlines: Array<Option.Option<number>> = []
    const ackDeadlines: Array<Option.Option<number>> = []
    const stopWrites = yield* Queue.unbounded<void>()
    const stopWriteGate = yield* Deferred.make<void>()
    const startWrites = yield* Queue.unbounded<void>()
    const startWriteGate = yield* Deferred.make<void>()
    const captures = yield* Queue.unbounded<Sent>()
    const preparation = yield* Queue.unbounded<Sent>()
    const pdfCloseDeadlines: Array<Option.Option<number>> = []
    const pdfWork = yield* Queue.unbounded<Sent>()
    let pdfReads = 0
    yield* Effect.gen(function*() {
      while (true) {
        const command = yield* browser.next
        commands.push(command)
        if (
          command.method === "Page.getLayoutMetrics" || command.method === "Page.captureScreenshot" ||
          command.method === "Page.startScreencast"
        ) {
          yield* Queue.offer(screenshotWork, command)
        }
        if (command.method === "Page.getLayoutMetrics" && !holdMetrics) {
          yield* replyMetrics(browser, command)
          continue
        }
        if (command.method === "Page.captureScreenshot") {
          yield* Queue.offer(captures, command)
          continue
        }
        if (
          command.method === "Page.getLayoutMetrics" ||
          // Attaching reads the running document in a world of its own, which the case does not prepare a capture in
          (command.method === "Page.createIsolatedWorld" &&
            !String(command.params?.worldName).includes("__strider_readiness")) ||
          (command.method === "Runtime.callFunctionOn" && command.params?.uniqueContextId === "capture-utility") ||
          (command.method === "Emulation.setDefaultBackgroundColorOverride" && command.params?.color === undefined)
        ) {
          yield* Queue.offer(preparation, command)
          continue
        }
        if (command.method === "Page.stopScreencast") {
          yield* Queue.offer(stops, command)
          if (holdStop) continue
        }
        if (holdStart && command.method === "Page.startScreencast") continue
        if (command.method === "IO.close" && pdf.holdClose) continue
        if (command.method === "Page.printToPDF" || command.method === "IO.read") {
          yield* Queue.offer(pdfWork, command)
          if (command.method === "Page.printToPDF" ? pdf.holdPrint : pdf.holdRead) continue
        }
        if (responseBodyError !== undefined && command.method === "Network.getResponseBody") {
          yield* browser.receive({ id: command.id, sessionId: command.sessionId, error: responseBodyError })
          continue
        }
        const result = command.method === "Runtime.evaluate"
          ? { result: { type: "number", value: 2 } }
          : command.method === "Page.printToPDF"
          ? command.params?.transferMode === "ReturnAsStream" ? { data: "", stream: "pdf-1" } : { data: "JVBERi0=" }
          : command.method === "IO.read"
          ? pdfReads++ === 0 ? { data: "JVBERi0=", base64Encoded: true, eof: false } : { data: "1.7", eof: true }
          : command.method === "Browser.getVersion"
          ? {
            protocolVersion: "1.3",
            product: "Chrome/155.0.8059.79",
            revision: "test",
            userAgent: "HeadlessChrome",
            jsVersion: "test"
          }
          : command.method === "Target.getBrowserContexts"
          ? { browserContextIds: [] }
          : command.method === "Page.getFrameTree"
          ? {
            frameTree: {
              frame: {
                id: "76F3487A52CF4F79FE4AD28961E44D32",
                loaderId: "initial",
                url: "about:blank",
                securityOrigin: "://",
                mimeType: "text/html"
              }
            }
          }
          : {}
        yield* browser.receive({ id: command.id, sessionId: command.sessionId, result })
      }
    }).pipe(Effect.forkScoped)
    let connection!: Adapter.AdapterConnection
    const services = yield* Layer.build(BrowserImpl.layer((sink) =>
      CdpAdapter.connect({
        ...browser.transport,
        send: Effect.fnUntraced(function*(message: string) {
          if (JSON.parse(message).method === "IO.close") {
            pdfCloseDeadlines.push(yield* ProtocolClient.CommandDeadline)
          }
          if (JSON.parse(message).method === "Page.startScreencast" && blockStart) {
            yield* Queue.offer(startWrites, undefined)
            yield* Deferred.await(startWriteGate)
          }
          if (JSON.parse(message).method === "Page.screencastFrameAck") {
            ackDeadlines.push(yield* ProtocolClient.CommandDeadline)
          }
          if (JSON.parse(message).method === "Page.stopScreencast") {
            stopDeadlines.push(yield* ProtocolClient.CommandDeadline)
            yield* Queue.offer(stopWrites, undefined)
            if (blockStop) yield* Deferred.await(stopWriteGate)
          }
          yield* browser.transport.send(message)
        })
      }, {
        ownership: "attached",
        sink: Effect.fnUntraced(function*(fact) {
          yield* sink(fact)
          facts.push(fact)
          if (fact._tag === "PageReady") yield* Deferred.succeed(ready, undefined)
          if (fact._tag === "ConnectionOpened") yield* Queue.offer(settled, undefined)
          if (fact._tag === "ObligationEnded") yield* Queue.offer(obligationsEnded, fact)
        })
      }).pipe(Effect.tap((adapter) =>
        Effect.sync(() => {
          connection = adapter
        })
      ))
    ))
    yield* browser.receive({
      method: "Target.attachedToTarget",
      params: {
        sessionId: "S1",
        targetInfo: {
          targetId: "76F3487A52CF4F79FE4AD28961E44D32",
          type: "page",
          title: "",
          url: "about:blank",
          attached: true
        },
        waitingForDebugger: false
      }
    })
    yield* Deferred.await(ready)
    const service = Context.get(services, Browser.Browser)
    const page = (yield* service.pages.waitFor((pages) => pages.length > 0))[0]!
    const next = yield* NetworkRequest.next(page, { url: "**" })
    const send = (event: (typeof captured)[number]) => browser.receive({ ...event, sessionId: "S1" })
    const barrier = Effect.gen(function*() {
      yield* browser.receive({
        method: "Network.webSocketCreated",
        sessionId: "S1",
        params: {
          requestId: `sentinel-${facts.length}`,
          url: "ws://127.0.0.1/"
        }
      })
      yield* Queue.take(settled)
    })
    yield* send(captured[0]!)
    yield* barrier
    const request = yield* next
    return {
      browser,
      connection,
      page,
      request,
      send,
      barrier,
      captures,
      stops,
      stopDeadlines,
      ackDeadlines,
      stopWrites,
      stopWriteGate,
      startWrites,
      startWriteGate,
      commands,
      screenshotWork,
      pdfWork,
      pdfCloseDeadlines,
      preparation,
      obligationsEnded,
      facts
    }
  }
)

describe("Chromium PDF printing", () => {
  const printing = (commands: ReadonlyArray<Sent>) =>
    commands.filter((command) =>
      command.sessionId === "S1" &&
      (command.method === "Page.printToPDF" || command.method.startsWith("IO.") ||
        String(command.params?.expression).includes("document.fonts"))
    ).map((command) =>
      command.method === "Page.printToPDF"
        ? [
          command.method,
          command.params?.generateTaggedPDF,
          command.params?.generateDocumentOutline,
          command.params?.transferMode
        ]
        : [command.method]
    )

  it.effect("sends tagging and the outline explicitly, waiting for fonts unless told not to", () =>
    Effect.gen(function*() {
      const h = yield* sentHeaders()
      const page = yield* h.page.control
      yield* page.pdf()
      yield* page.pdf({ tagged: true, outline: true, waitForFonts: false })
      assert.deepStrictEqual(printing(h.commands), [
        ["Runtime.evaluate"],
        ["Page.printToPDF", false, false, undefined],
        ["Page.printToPDF", true, true, undefined]
      ])
    }).pipe(onTestClock))

  it.effect("streams the PDF in the chunks Chromium reads out, and closes its handle", () =>
    Effect.gen(function*() {
      const h = yield* sentHeaders()
      const page = yield* h.page.control
      const chunks = yield* Stream.runCollect(page.pdfStream({ waitForFonts: false }))
      assert.deepStrictEqual(chunks.map((chunk) => new TextDecoder().decode(chunk)), ["%PDF-", "1.7"])
      yield* h.barrier
      assert.deepStrictEqual(printing(h.commands), [
        ["Page.printToPDF", false, false, "ReturnAsStream"],
        ["IO.read"],
        ["IO.read"],
        ["IO.close"]
      ])
    }).pipe(onTestClock))

  it.effect("closes a PDF handle returned after the print deadline", () =>
    Effect.gen(function*() {
      const h = yield* sentHeaders(false, false, false, false, false, { holdPrint: true })
      const page = yield* h.page.control
      const pending = yield* Effect.forkScoped(
        Stream.runDrain(page.pdfStream({ waitForFonts: false })).pipe(Deadline.within("1 second"), Effect.flip)
      )
      const print = yield* Queue.take(h.pdfWork)
      yield* TestClock.adjust("1 second")
      const error = yield* Fiber.join(pending)
      assert.strictEqual(error._tag, "Timeout")
      yield* h.browser.receive({ id: print.id, sessionId: print.sessionId, result: { data: "", stream: "late-pdf" } })
      yield* h.barrier
      yield* TestClock.adjust("0 millis")
      assert.deepStrictEqual(
        h.commands.filter((command) => command.method === "IO.close").map((command) => command.params?.handle),
        ["late-pdf"]
      )
    }).pipe(onTestClock))

  it.effect("closes a PDF handle outside the print deadline", () =>
    Effect.gen(function*() {
      const h = yield* sentHeaders()
      const page = yield* h.page.control
      yield* Stream.runForEach(page.pdfStream({ waitForFonts: false }), () => TestClock.adjust("2 seconds")).pipe(
        Deadline.within("1 second")
      )
      yield* h.barrier
      assert.deepStrictEqual(h.pdfCloseDeadlines, [Option.none()])
    }).pipe(onTestClock))

  const held = sentHeaders(false, false, false, false, false, { holdPrint: true })
  const sentPrints = (commands: ReadonlyArray<Sent>) =>
    commands.filter((command) => command.method === "Page.printToPDF").length
  const nextPrint = (work: Queue.Queue<Sent>): Effect.Effect<Sent> =>
    Effect.flatMap(
      Queue.take(work),
      (command) => command.method === "Page.printToPDF" ? Effect.succeed(command) : nextPrint(work)
    )
  const printed = (command: Sent, stream = "pdf-1") => ({
    id: command.id,
    sessionId: command.sessionId,
    result: command.params?.transferMode === "ReturnAsStream" ? { data: "", stream } : { data: "JVBERi0=" }
  })
  const prints = {
    pdf: (page: Page.Page) => Effect.asVoid(page.pdf({ waitForFonts: false })),
    pdfStream: (page: Page.Page) => Stream.runDrain(page.pdfStream({ waitForFonts: false }))
  }
  const names = Object.keys(prints) as Array<keyof typeof prints>

  for (const first of names) {
    for (const second of names) {
      it.effect(`sends a ${second} print only once the ${first} print before it is answered`, () =>
        Effect.gen(function*() {
          const h = yield* held
          const page = yield* h.page.control
          const one = yield* Effect.forkScoped(prints[first](page))
          const print = yield* nextPrint(h.pdfWork)
          const two = yield* Effect.forkScoped(prints[second](page))
          yield* h.barrier
          assert.strictEqual(sentPrints(h.commands), 1)
          yield* h.browser.receive(printed(print))
          yield* Fiber.join(one)
          yield* h.browser.receive(printed(yield* nextPrint(h.pdfWork)))
          yield* Fiber.join(two)
        }).pipe(onTestClock))
    }
  }

  for (const ending of ["timed out", "was interrupted"] as const) {
    it.effect(`holds the next print until the print of a caller that ${ending} is answered`, () =>
      Effect.gen(function*() {
        const h = yield* held
        const page = yield* h.page.control
        const one = yield* Effect.forkScoped(Effect.exit(prints.pdfStream(page).pipe(Deadline.within("1 second"))))
        const print = yield* nextPrint(h.pdfWork)
        const two = yield* Effect.forkScoped(prints.pdf(page))
        if (ending === "timed out") {
          yield* TestClock.adjust("1 second")
          assert.isTrue(Exit.isFailure(yield* Fiber.join(one)))
        } else {
          yield* Fiber.interrupt(one)
        }
        yield* h.barrier
        assert.strictEqual(sentPrints(h.commands), 1)
        yield* h.browser.receive(printed(print, "late-pdf"))
        yield* h.browser.receive(printed(yield* nextPrint(h.pdfWork)))
        yield* Fiber.join(two)
        yield* h.barrier
        assert.deepStrictEqual(
          h.commands.filter((command) => command.method === "IO.close").map((command) => command.params?.handle),
          ["late-pdf"]
        )
      }).pipe(onTestClock))
  }

  it.effect("sends the next print while Chromium closes an abandoned print's stream", () =>
    Effect.gen(function*() {
      const h = yield* sentHeaders(false, false, false, false, false, { holdPrint: true, holdClose: true })
      const page = yield* h.page.control
      const one = yield* Effect.forkScoped(prints.pdfStream(page))
      const print = yield* nextPrint(h.pdfWork)
      yield* Fiber.interrupt(one)
      const two = yield* Effect.forkScoped(prints.pdf(page))
      yield* h.barrier
      assert.strictEqual(sentPrints(h.commands), 1)
      yield* h.browser.receive(printed(print, "abandoned"))
      yield* h.barrier
      yield* TestClock.adjust("0 millis")
      const closes = h.commands.filter((command) => command.method === "IO.close")
      assert.deepStrictEqual(closes.map((command) => command.params?.handle), ["abandoned"])
      const sentBeforeCloseReply = sentPrints(h.commands)
      yield* h.browser.receive({ id: closes[0]!.id, sessionId: closes[0]!.sessionId, result: {} })
      yield* h.browser.receive(printed(yield* nextPrint(h.pdfWork)))
      yield* Fiber.join(two)
      assert.strictEqual(sentBeforeCloseReply, 2)
    }).pipe(onTestClock))

  // The protocol client times its replies on the live clock, so these set a short command timeout
  it.effect("sends the next print once a print that is never answered runs out of time", () =>
    Effect.gen(function*() {
      const h = yield* held
      const page = yield* h.page.control
      const one = yield* Effect.forkScoped(Effect.exit(
        prints.pdf(page).pipe(Deadline.within("100 millis"), Protocol.withCommandTimeout("500 millis"))
      ))
      yield* nextPrint(h.pdfWork)
      const two = yield* Effect.forkScoped(prints.pdf(page))
      yield* TestClock.adjust("100 millis")
      assert.isTrue(Exit.isFailure(yield* Fiber.join(one)))
      assert.strictEqual(sentPrints(h.commands), 1)
      yield* h.browser.receive(printed(yield* nextPrint(h.pdfWork)))
      yield* Fiber.join(two)
    }).pipe(onTestClock))

  it.effect("waits for a print past the command timeout where its deadline is later", () =>
    Effect.gen(function*() {
      const h = yield* held
      const page = yield* h.page.control
      const one = yield* Effect.forkScoped(
        page.pdf({ waitForFonts: false }).pipe(
          Deadline.within("2 minutes"),
          Protocol.withCommandTimeout("100 millis")
        )
      )
      const print = yield* nextPrint(h.pdfWork)
      yield* BrowserClock.onLive(Effect.sleep("400 millis"))
      yield* h.browser.receive(printed(print))
      assert.strictEqual(new TextDecoder().decode(yield* Fiber.join(one)), "%PDF-")
    }).pipe(onTestClock))

  it.effect("fails a queued print as Gone when the page closes, without sending it", () =>
    Effect.gen(function*() {
      const h = yield* held
      const page = yield* h.page.control
      const one = yield* Effect.forkScoped(Effect.flip(prints.pdf(page)))
      yield* nextPrint(h.pdfWork)
      const two = yield* Effect.forkScoped(Effect.flip(prints.pdf(page)))
      yield* h.barrier
      yield* h.browser.receive({
        method: "Target.detachedFromTarget",
        params: { sessionId: "S1", targetId: "76F3487A52CF4F79FE4AD28961E44D32" }
      })
      assert.strictEqual((yield* Fiber.join(one))._tag, "TargetGone")
      assert.strictEqual((yield* Fiber.join(two))._tag, "TargetGone")
      assert.strictEqual(sentPrints(h.commands), 1)
    }).pipe(onTestClock))

  it.effect("sends nothing for a print interrupted while it is queued, and lets the next one go", () =>
    Effect.gen(function*() {
      const h = yield* held
      const page = yield* h.page.control
      const one = yield* Effect.forkScoped(prints.pdf(page))
      const print = yield* nextPrint(h.pdfWork)
      const two = yield* Effect.forkScoped(prints.pdf(page))
      yield* h.barrier
      yield* Fiber.interrupt(two)
      yield* h.browser.receive(printed(print))
      yield* Fiber.join(one)
      const three = yield* Effect.forkScoped(prints.pdf(page))
      yield* h.browser.receive(printed(yield* nextPrint(h.pdfWork)))
      yield* Fiber.join(three)
      assert.strictEqual(sentPrints(h.commands), 2)
    }).pipe(onTestClock))

  // Sent from a fiber that outlives its caller, with the caller's settings all the same
  for (
    const [operation, method] of [
      ["Page.pdf", "Page.printToPDF"],
      ["Page.pdfStream", "Page.printToPDF"],
      ["Page.screenshot", "Page.captureScreenshot"]
    ] as const
  ) {
    it.effect(`traces the ${method} that ${operation} sends under its span`, () =>
      Effect.gen(function*() {
        const h = yield* sentHeaders()
        const page = yield* h.page.control
        const spans: Array<Tracer.NativeSpan> = []
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options)
            spans.push(span)
            return span
          }
        })
        const call = operation === "Page.pdf"
          ? prints.pdf(page)
          : operation === "Page.pdfStream"
          ? prints.pdfStream(page)
          : Effect.asVoid(page.screenshot({ caret: "initial" }))
        const fiber = yield* Effect.forkScoped(
          call.pipe(Effect.provideService(Browser.TraceProtocolCommands, true), Effect.withTracer(tracer))
        )
        if (operation === "Page.screenshot") yield* replyCapture(h.browser, yield* Queue.take(h.captures))
        yield* Fiber.join(fiber)
        const parents = spans.filter((span) => span.name === method).map((span) =>
          Option.getOrUndefined(Option.map(span.parent, (parent) => parent._tag === "Span" ? parent.name : undefined))
        )
        assert.deepStrictEqual(parents, [operation])
      }).pipe(onTestClock))
  }

  for (const ending of ["failure", "interruption"] as const) {
    it.effect(`closes a PDF handle after a read ${ending}`, () =>
      Effect.gen(function*() {
        const h = yield* sentHeaders(false, false, false, false, false, { holdRead: true })
        const page = yield* h.page.control
        const pending = yield* Effect.forkScoped(Effect.exit(Stream.runDrain(page.pdfStream({ waitForFonts: false }))))
        yield* Queue.take(h.pdfWork)
        const read = yield* Queue.take(h.pdfWork)
        if (ending === "failure") {
          yield* h.browser.receive({
            id: read.id,
            sessionId: read.sessionId,
            error: { code: -32000, message: "read failed" }
          })
          assert.isTrue(Exit.isFailure(yield* Fiber.join(pending)))
        } else {
          yield* Fiber.interrupt(pending)
        }
        yield* h.barrier
        assert.deepStrictEqual(
          h.commands.filter((command) => command.method === "IO.close").map((command) => command.params?.handle),
          ["pdf-1"]
        )
      }).pipe(onTestClock))
  }
})

describe("Chromium WebSocket ends", () => {
  const ended = Effect.fnUntraced(function*(error: boolean) {
    const { browser, page } = yield* sentHeaders()
    const opened = yield* NetworkConnection.next(page, { kind: "webSocket" })
    const event = (method: string, params: object) =>
      browser.receive({ method, sessionId: "S1", params: { requestId: "socket", ...params } })
    yield* event("Network.webSocketCreated", { url: "ws://127.0.0.1/chat" })
    const socket = yield* opened
    if (error) {
      yield* event("Network.webSocketFrameError", {
        timestamp: 1,
        errorMessage: "Error during WebSocket handshake: Unexpected response code: 400"
      })
    }
    yield* event("Network.webSocketClosed", { timestamp: 2 })
    return yield* socket.closed
  })

  it.effect("ends a socket that reported an error before its close with the error", () =>
    Effect.gen(function*() {
      const reason = yield* ended(true)
      assert(reason._tag === "NetworkConnectionFailed", reason._tag)
      assert.strictEqual(reason.error, "Error during WebSocket handshake: Unexpected response code: 400")
    }))

  it.effect("ends a socket that closed without an error as closed", () =>
    Effect.gen(function*() {
      assert.strictEqual((yield* ended(false))._tag, "NetworkConnectionClosed")
    }))
})

describe("Chromium public sent-header waiting", () => {
  it.effect("returns the snapshot for a new lookup after eviction while releasing an existing waiter", () =>
    Effect.gen(function*() {
      const { browser, page, request, barrier } = yield* sentHeaders()
      const waiting = yield* Effect.forkScoped(NetworkRequest.headersSent(page, request))
      yield* TestClock.adjust("0 millis")
      assert.isUndefined(waiting.pollUnsafe())
      for (let i = 0; i < Fold.maxHops; i++) {
        yield* browser.receive({
          ...captured[0]!,
          sessionId: "S1",
          params: { ...captured[0]!.params, requestId: `evict-${i}` }
        })
      }
      yield* barrier
      assert.deepStrictEqual(yield* NetworkRequest.headersSent(page, request), request.headers)
      yield* TestClock.adjust("0 millis")
      assert.isDefined(waiting.pollUnsafe(), "existing waiter must settle as well as the new snapshot lookup")
      assert.deepStrictEqual(yield* Fiber.join(waiting), request.headers)
    }).pipe(onTestClock))

  it.effect("publishes late request ExtraInfo after loadingFailed without reopening settled waits", () =>
    Effect.gen(function*() {
      const { browser, page, request, send, barrier, facts } = yield* sentHeaders()
      const waiting = yield* Effect.forkScoped(NetworkRequest.headersSent(page, request))
      yield* TestClock.adjust("0 millis")
      yield* browser.receive({
        method: "Network.loadingFailed",
        sessionId: "S1",
        params: {
          requestId: captured[0]!.params.requestId,
          timestamp: 772297,
          type: "Fetch",
          errorText: "net::ERR_FAILED"
        }
      })
      yield* barrier
      yield* TestClock.adjust("0 millis")
      assert.deepStrictEqual(yield* Fiber.join(waiting), request.headers)
      yield* send(captured[1]!)
      yield* barrier
      // HopHeaders is the adapter feed shared by the model and recording consumers.
      const late = facts.filter((fact) =>
        fact._tag === "HopHeaders" && fact.phase === "request" && fact.hop === request.hop
      )
      const hop = Handles.target(page).behind.runtime.model.hop(request.hop)
      const { entry } = Har.entryOf(
        {
          request,
          hop,
          end: Option.none(),
          body: Option.none(),
          requestBody: Option.none(),
          frames: [],
          observedBy: Option.none(),
          done: Deferred.makeUnsafe()
        },
        { wall: 0, monotonic: request.at },
        { detail: "full", include: new Set(), bodies: { _tag: "Embed" } }
      )
      const retained = Option.getOrThrow(hop)
      assert.strictEqual(
        HeaderFields.headersOf(Option.getOrThrow(retained.state.getUnsafe().sent)).cookie,
        "flavor=oat"
      )
      assert.deepStrictEqual(yield* Fiber.join(waiting), request.headers)
      const recorded = entry.request
      assert.deepStrictEqual(
        {
          published: late.length,
          recordedCookie: recorded.headers.find((header) => header.name.toLowerCase() === "cookie")?.value
        },
        { published: 1, recordedCookie: "flavor=REDACTED" }
      )
    }).pipe(onTestClock))

  it.effect("gives late failure headers to earlier redirect obligations first", () =>
    Effect.gen(function*() {
      const { browser, request, send, barrier, facts } = yield* sentHeaders()
      yield* send(captured[3]!)
      yield* barrier
      const requests = facts.filter((fact) => fact._tag === "RequestSent")
      const last = requests[requests.length - 1]!.request
      yield* browser.receive({
        method: "Network.loadingFailed",
        sessionId: "S1",
        params: {
          requestId: captured[0]!.params.requestId,
          timestamp: 772297,
          type: "Fetch",
          errorText: "net::ERR_FAILED"
        }
      })
      yield* send(captured[1]!)
      yield* barrier
      const headers = () =>
        facts.filter((fact): fact is Extract<Adapter.Fact, { _tag: "HopHeaders" }> =>
          fact._tag === "HopHeaders" && fact.phase === "request"
        )
      assert.deepStrictEqual(headers().map((fact) => fact.hop), [request.hop])
      yield* send(captured[4]!)
      yield* barrier
      assert.deepStrictEqual(headers().map((fact) => fact.hop), [request.hop, last.hop])
    }).pipe(onTestClock))

  it.effect("waits for attribution, then returns the network headers", () =>
    Effect.gen(function*() {
      const { page, request, send, barrier } = yield* sentHeaders()
      const waiting = yield* Effect.forkScoped(
        NetworkRequest.headersSent(page, request).pipe(Deadline.within("1 second"))
      )
      yield* send(captured[1]!)
      yield* barrier
      yield* TestClock.adjust("0 millis")
      assert.isUndefined(waiting.pollUnsafe())
      yield* send(captured[2]!)
      yield* send(captured[3]!)
      yield* barrier
      yield* TestClock.adjust("0 millis")
      assert.isDefined(waiting.pollUnsafe())
      assert.strictEqual((yield* Fiber.join(waiting)).cookie, "flavor=oat")
    }).pipe(onTestClock))

  it.effect("times out at its public deadline while attribution is unavailable", () =>
    Effect.gen(function*() {
      const { page, request, send, barrier } = yield* sentHeaders()
      yield* send(captured[1]!)
      yield* barrier
      const waiting = yield* Effect.forkScoped(
        NetworkRequest.headersSent(page, request).pipe(Deadline.within("1 second"), Effect.flip)
      )
      yield* TestClock.adjust("999 millis")
      assert.isUndefined(waiting.pollUnsafe())
      yield* TestClock.adjust("1 millis")
      const timeout = yield* Fiber.join(waiting)
      assert(Deadline.isTimeout(timeout))
      assert.strictEqual(timeout.operation, "NetworkRequest.headersSent")
      assert.strictEqual(timeout.phase, "waitingForEvent")
    }).pipe(onTestClock))

  // Chromium orders Fetch events apart from Network events: a route's response-stage pause can arrive after the
  // request's ExtraInfo but before its Network.requestWillBeSent (Chromium 155.0.8059.79, Linux, headless).
  it.effect("waits in a response handler whose pause arrives before the request's Network event", () =>
    Effect.gen(function*() {
      const { page, send, barrier } = yield* sentHeaders()
      const url = "http://127.0.0.1:33957/json"
      const frameId = "76F3487A52CF4F79FE4AD28961E44D32"
      const observed = yield* Deferred.make<Option.Option<Deadline.Timeout>>()
      const control = yield* page.control
      yield* control.route(url, ({ request }) =>
        Effect.gen(function*() {
          const timeout = yield* NetworkRequest.headersSent(page, request).pipe(
            Deadline.within("100 millis"),
            Effect.match({
              onFailure: (error) => {
                assert(Deadline.isTimeout(error), String(error))
                return Option.some(error)
              },
              onSuccess: () => Option.none()
            })
          )
          yield* Deferred.succeed(observed, timeout)
          return yield* Route.continue
        }), { phase: "response" })
      const requestHeaders = {
        Accept: "*/*",
        Referer: "http://127.0.0.1:33957/hello",
        "User-Agent": "HeadlessChrome/155.0.0.0"
      }
      yield* send({
        method: "Network.requestWillBeSentExtraInfo",
        params: {
          requestId: "26637.3",
          associatedCookies: [],
          headers: { ...requestHeaders, Host: "127.0.0.1:33957", Connection: "keep-alive" },
          connectTiming: { requestTime: 206.996694 }
        }
      } as never)
      yield* send({
        method: "Network.responseReceivedExtraInfo",
        params: {
          requestId: "26637.3",
          blockedCookies: [],
          headers: { "content-type": "application/json", "x-test": "yes" },
          resourceIPAddressSpace: "Loopback",
          statusCode: 200,
          headersText: "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\nx-test: yes\r\n\r\n",
          cookiePartitionKeyOpaque: false,
          exemptedCookies: []
        }
      } as never)
      yield* send({
        method: "Fetch.requestPaused",
        params: {
          requestId: "interception-job-3.0",
          request: {
            url,
            method: "GET",
            headers: requestHeaders,
            initialPriority: "High",
            referrerPolicy: "strict-origin-when-cross-origin"
          },
          frameId,
          resourceType: "XHR",
          responseStatusCode: 200,
          responseStatusText: "OK",
          responseHeaders: [{ name: "content-type", value: "application/json" }, { name: "x-test", value: "yes" }],
          networkId: "26637.3"
        }
      } as never)
      yield* barrier
      yield* send({
        method: "Network.requestWillBeSent",
        params: {
          requestId: "26637.3",
          loaderId: "initial",
          documentURL: "http://127.0.0.1:33957/hello",
          request: {
            url,
            method: "GET",
            headers: requestHeaders,
            mixedContentType: "none",
            initialPriority: "High",
            referrerPolicy: "strict-origin-when-cross-origin",
            isSameSite: true
          },
          timestamp: 206.995139,
          wallTime: 1795492805.070907,
          initiator: { type: "script" },
          redirectHasExtraInfo: false,
          type: "Fetch",
          frameId,
          hasUserGesture: false
        }
      } as never)
      yield* barrier
      yield* TestClock.adjust("100 millis")
      // The response is still held by the handler, so the browser can't yet have said which headers it sent.
      const timeout = yield* Deferred.await(observed)
      assert(Option.isSome(timeout), "headersSent returned before the browser said which headers it sent")
      assert(Deadline.isTimeout(timeout.value))
      assert.strictEqual(timeout.value.phase, "waitingForEvent")
    }).pipe(onTestClock))

  // The same order as above: a route's request is the hop its later Network event reports, not one gone
  for (const evict of [false, true]) {
    it.effect(`ends the request a response handler got before the request's Network event${evict ? " after index eviction" : ""}`, () =>
      Effect.gen(function*() {
        const { page, send, barrier } = yield* sentHeaders()
        const url = "http://127.0.0.1:33957/json"
        const frameId = "76F3487A52CF4F79FE4AD28961E44D32"
        const scope = yield* Scope.make()
        const acquired = yield* Deferred.make<
          Exit.Exit<
            Effect.Effect<NetworkRequest.End, NetworkRequest.RequestError | Deadline.Timeout>,
            NetworkRequest.RequestError
          >
        >()
        const routed = yield* Deferred.make<NetworkRequest.NetworkRequest>()
        const control = yield* page.control
        yield* control.route(url, ({ request }) =>
          Effect.gen(function*() {
            yield* Deferred.succeed(routed, request)
            yield* Deferred.succeed(
              acquired,
              yield* Effect.exit(Scope.provide(NetworkRequest.end(page, request), scope))
            )
            return yield* Route.continue
          }), { phase: "response" })
        const headers = { Accept: "*/*" }
        yield* send({
          method: "Fetch.requestPaused",
          params: {
            requestId: "interception-job-3.0",
            request: { url, method: "GET", headers, initialPriority: "High", referrerPolicy: "no-referrer" },
            frameId,
            resourceType: "XHR",
            responseStatusCode: 200,
            responseStatusText: "OK",
            responseHeaders: [{ name: "content-type", value: "application/json" }],
            networkId: "26637.3"
          }
        } as never)
        yield* barrier
        const wait = yield* Deferred.await(acquired).pipe(Effect.flatten)
        yield* send({
          method: "Network.requestWillBeSent",
          params: {
            requestId: "26637.3",
            loaderId: "initial",
            documentURL: "http://127.0.0.1:33957/hello",
            request: { url, method: "GET", headers, initialPriority: "High", referrerPolicy: "no-referrer" },
            timestamp: 206.995139,
            wallTime: 1795492805.070907,
            initiator: { type: "script" },
            redirectHasExtraInfo: false,
            type: "Fetch",
            frameId
          }
        } as never)
        yield* send({
          method: "Network.loadingFinished",
          params: { requestId: "26637.3", timestamp: 207.1, encodedDataLength: 0 }
        } as never)
        yield* barrier
        if (evict) {
          for (let i = 0; i < Fold.maxHops; i++) {
            yield* send({ ...captured[0]!, params: { ...captured[0]!.params, requestId: `evict-ended-${i}` } } as never)
          }
          yield* barrier
        }
        const end = yield* wait.pipe(Deadline.within("100 millis"))
        assert.strictEqual(end._tag, "Finished")
        assert.strictEqual(end.request.hop, (yield* Deferred.await(routed)).hop)
        yield* Scope.close(scope, Exit.void)
      }).pipe(onTestClock))
  }

  for (const terminal of ["release", "page", "connection"] as const) {
    it.effect(`settles an issued hop acquisition when its ${terminal} ends`, () =>
      Effect.gen(function*() {
        const { browser, page, send, barrier } = yield* sentHeaders()
        const url = "http://127.0.0.1:33957/json"
        const frameId = "76F3487A52CF4F79FE4AD28961E44D32"
        const scope = yield* Scope.make()
        const acquired = yield* Deferred.make<
          Exit.Exit<
            Effect.Effect<NetworkRequest.End, NetworkRequest.RequestError | Deadline.Timeout>,
            NetworkRequest.RequestError
          >
        >()
        const control = yield* page.control
        yield* control.route(url, ({ request }) =>
          Effect.gen(function*() {
            yield* Deferred.succeed(
              acquired,
              yield* Effect.exit(Scope.provide(NetworkRequest.end(page, request), scope))
            )
            return yield* Route.continue
          }), { phase: "response" })
        const headers = { Accept: "*/*" }
        yield* send({
          method: "Fetch.requestPaused",
          params: {
            requestId: "interception-job-3.0",
            request: { url, method: "GET", headers, initialPriority: "High", referrerPolicy: "no-referrer" },
            frameId,
            resourceType: "XHR",
            responseStatusCode: 200,
            responseStatusText: "OK",
            responseHeaders: [{ name: "content-type", value: "application/json" }],
            networkId: "26637.3"
          }
        } as never)
        yield* barrier
        const wait = yield* Deferred.await(acquired).pipe(Effect.flatten)
        const fiber = yield* Effect.forkScoped(Effect.flip(wait.pipe(Deadline.within("100 millis"))))
        yield* TestClock.adjust("0 millis")
        if (terminal === "release") yield* Scope.close(scope, Exit.void)
        else if (terminal === "connection") {
          yield* browser.lose("test disconnect")
          yield* page.closed
        } else {
          yield* browser.receive({
            method: "Target.detachedFromTarget",
            params: { sessionId: "S1", targetId: frameId }
          })
          yield* page.closed
        }
        yield* TestClock.adjust("0 millis")
        assert.isDefined(fiber.pollUnsafe(), "pending acquisition must settle without waiting for its deadline")
        const error = yield* Fiber.join(fiber)
        assert.strictEqual(error._tag, "RequestError")
        if (error._tag === "RequestError") {
          assert.strictEqual(error.reason._tag, "ResponseUnavailable")
          if (error.reason._tag === "ResponseUnavailable") {
            assert.strictEqual(error.reason.why, terminal === "release" ? "released" : "targetClosed")
          }
        }
        yield* Scope.close(scope, Exit.void)
      }).pipe(onTestClock))
  }

  for (const terminal of ["fails", "is canceled", "loses its page", "disconnects"] as const) {
    it.effect(`settles without advancing the deadline when a request ${terminal}`, () =>
      Effect.gen(function*() {
        const { browser, page, request, send, barrier } = yield* sentHeaders()
        // Failure attributes queued headers to the last hop; page removal cannot safely do that.
        if (terminal !== "is canceled") yield* send(captured[1]!)
        yield* barrier
        const waiting = yield* Effect.forkScoped(
          NetworkRequest.headersSent(page, request).pipe(Deadline.within("1 second"))
        )
        yield* TestClock.adjust("0 millis")
        assert.isUndefined(waiting.pollUnsafe())
        if (terminal === "disconnects") {
          yield* browser.lose("test disconnect")
          yield* page.closed
        } else if (terminal === "loses its page") {
          yield* browser.receive({
            method: "Target.detachedFromTarget",
            params: { sessionId: "S1", targetId: "76F3487A52CF4F79FE4AD28961E44D32" }
          })
          yield* page.closed
        } else {
          yield* browser.receive({
            method: "Network.loadingFailed",
            sessionId: "S1",
            params: {
              requestId: captured[0]!.params.requestId,
              timestamp: 772297,
              type: "Fetch",
              errorText: terminal === "fails" ? "net::ERR_FAILED" : "net::ERR_ABORTED",
              canceled: terminal === "is canceled"
            }
          })
          yield* barrier
        }
        yield* TestClock.adjust("0 millis")
        assert.isDefined(waiting.pollUnsafe(), "the terminal event must settle headers without advancing the clock")
        const headers = yield* Fiber.join(waiting)
        if (terminal === "fails") assert.strictEqual(headers.cookie, "flavor=oat")
        else assert.deepStrictEqual(headers, request.headers)
      }).pipe(onTestClock))
  }
})

describe("Chromium fulfilled redirect bodies", () => {
  // Chromium delivers Fetch events (browser process) apart from Network events (renderer process):
  // Fetch.requestPaused for a redirect's next hop can arrive before Network.requestWillBeSent
  // announces that hop with redirectResponse (Chromium 155.0.8059.79, Linux, headless).
  for (const timing of ["before", "during"] as const) {
    it.effect(
      timing === "before"
        ? "reads a fulfilled redirect final hop when it fulfills before its Network.requestWillBeSent"
        : "reads a fulfilled redirect final hop when its Network.requestWillBeSent arrives during the route handler",
      () =>
        Effect.gen(function*() {
          const { page, send, barrier, obligationsEnded } = yield* sentHeaders(
            false,
            false,
            false,
            false,
            false,
            {},
            { code: -32000, message: "No data found for resource with given identifier" }
          )
          const origin = "http://127.0.0.1:33957"
          const redirectUrl = `${origin}/redirect`
          const finalUrl = `${origin}/final`
          const frameId = "76F3487A52CF4F79FE4AD28961E44D32"
          const networkId = "74346.3"
          const requestHeaders = { Accept: "*/*", Referer: `${origin}/start` }
          const finalEntered = yield* Deferred.make<void>()
          const releaseFinal = yield* Deferred.make<void>()
          const control = yield* page.control
          yield* control.route(redirectUrl, () =>
            Route.fulfill(HttpServerResponse.text("redirect body", {
              status: 302,
              headers: { location: finalUrl }
            })))
          yield* control.route(finalUrl, () =>
            Effect.gen(function*() {
              yield* Deferred.succeed(finalEntered, undefined)
              if (timing === "during") yield* Deferred.await(releaseFinal)
              return yield* Route.fulfill(HttpServerResponse.text("final body"))
            }))
          const responded = yield* NetworkResponse.next(control, {
            url: finalUrl,
            body: (message) => message.text
          })
          yield* send({
            method: "Network.requestWillBeSent",
            params: {
              requestId: networkId,
              loaderId: "initial",
              documentURL: `${origin}/start`,
              request: {
                url: redirectUrl,
                method: "GET",
                headers: requestHeaders,
                mixedContentType: "none",
                initialPriority: "High",
                referrerPolicy: "strict-origin-when-cross-origin",
                isSameSite: true
              },
              timestamp: 206.995,
              wallTime: 1795492805.07,
              initiator: { type: "script" },
              redirectHasExtraInfo: false,
              type: "Fetch",
              frameId,
              hasUserGesture: false
            }
          } as never)
          yield* barrier
          yield* send({
            method: "Fetch.requestPaused",
            params: {
              requestId: "interception-job-2.0",
              request: {
                url: redirectUrl,
                method: "GET",
                headers: requestHeaders,
                initialPriority: "High",
                referrerPolicy: "strict-origin-when-cross-origin"
              },
              frameId,
              resourceType: "Fetch",
              networkId
            }
          } as never)
          yield* Queue.take(obligationsEnded)
          yield* send({
            method: "Fetch.requestPaused",
            params: {
              requestId: "interception-job-2.1",
              request: {
                url: finalUrl,
                method: "GET",
                headers: requestHeaders,
                initialPriority: "High",
                referrerPolicy: "strict-origin-when-cross-origin"
              },
              frameId,
              resourceType: "Fetch",
              networkId,
              redirectedRequestId: "interception-job-2.0"
            }
          } as never)
          const finalWillBeSent = {
            method: "Network.requestWillBeSent",
            params: {
              requestId: networkId,
              loaderId: "initial",
              documentURL: `${origin}/start`,
              request: {
                url: finalUrl,
                method: "GET",
                headers: requestHeaders,
                mixedContentType: "none",
                initialPriority: "High",
                referrerPolicy: "strict-origin-when-cross-origin",
                isSameSite: true
              },
              timestamp: 206.996,
              wallTime: 1795492805.071,
              initiator: { type: "script" },
              redirectHasExtraInfo: false,
              redirectResponse: {
                url: redirectUrl,
                status: 302,
                statusText: "Found",
                headers: { location: finalUrl, "content-type": "text/plain; charset=utf-8" },
                mimeType: "text/plain",
                charset: "utf-8",
                connectionReused: false,
                connectionId: 0,
                encodedDataLength: 0,
                securityState: "unknown"
              },
              type: "Fetch",
              frameId,
              hasUserGesture: false
            }
          } as never
          if (timing === "before") {
            yield* Queue.take(obligationsEnded)
            yield* send(finalWillBeSent)
          } else {
            yield* Deferred.await(finalEntered)
            yield* send(finalWillBeSent)
            yield* barrier
            yield* Deferred.succeed(releaseFinal, undefined)
            yield* Queue.take(obligationsEnded)
          }
          yield* send({
            method: "Network.responseReceived",
            params: {
              requestId: networkId,
              loaderId: "initial",
              timestamp: 206.997,
              type: "Fetch",
              response: {
                url: finalUrl,
                status: 200,
                statusText: "OK",
                headers: { "content-type": "text/plain; charset=utf-8" },
                mimeType: "text/plain",
                charset: "utf-8",
                connectionReused: false,
                connectionId: 0,
                encodedDataLength: 10,
                securityState: "unknown"
              },
              hasExtraInfo: false,
              frameId
            }
          } as never)
          yield* send({
            method: "Network.loadingFinished",
            params: {
              requestId: networkId,
              timestamp: 206.998,
              encodedDataLength: 10
            }
          } as never)
          yield* barrier
          const response = yield* responded
          assert.strictEqual(response.status, 200)
          assert.strictEqual(response.body, "final body")
        }).pipe(onTestClock)
    )

    it.effect(
      timing === "before"
        ? "keeps Route.continue overrides and NetworkRequest waits working when a redirect continues before its Network.requestWillBeSent"
        : "keeps Route.continue overrides and NetworkRequest waits working when Network.requestWillBeSent arrives during a redirect continue",
      () =>
        Effect.gen(function*() {
          const { page, send, barrier, obligationsEnded } = yield* sentHeaders(false, false)
          const origin = "http://127.0.0.1:33957"
          const redirectUrl = `${origin}/redirect`
          const finalUrl = `${origin}/final`
          const frameId = "76F3487A52CF4F79FE4AD28961E44D32"
          const networkId = "74346.4"
          const requestHeaders = { Accept: "*/*", Referer: `${origin}/start` }
          const finalEntered = yield* Deferred.make<void>()
          const releaseFinal = yield* Deferred.make<void>()
          const pausedFinal = yield* Deferred.make<NetworkRequest.NetworkRequest>()
          const control = yield* page.control
          yield* control.route(redirectUrl, () =>
            Route.fulfill(HttpServerResponse.text("redirect body", {
              status: 302,
              headers: { location: finalUrl }
            })))
          yield* control.route(finalUrl, ({ request }) =>
            Effect.gen(function*() {
              yield* Deferred.succeed(pausedFinal, request)
              yield* Deferred.succeed(finalEntered, undefined)
              if (timing === "during") yield* Deferred.await(releaseFinal)
              return yield* Route.continueWith((req) => HttpClientRequest.setHeader(req, "x-added", "yes"))
            }))
          const finalRequestReported = yield* NetworkRequest.next(page, { url: finalUrl })
          yield* send({
            method: "Network.requestWillBeSent",
            params: {
              requestId: networkId,
              loaderId: "initial",
              documentURL: `${origin}/start`,
              request: {
                url: redirectUrl,
                method: "GET",
                headers: requestHeaders,
                mixedContentType: "none",
                initialPriority: "High",
                referrerPolicy: "strict-origin-when-cross-origin",
                isSameSite: true
              },
              timestamp: 206.995,
              wallTime: 1795492805.07,
              initiator: { type: "script" },
              redirectHasExtraInfo: false,
              type: "Fetch",
              frameId,
              hasUserGesture: false
            }
          } as never)
          yield* barrier
          yield* send({
            method: "Fetch.requestPaused",
            params: {
              requestId: "interception-job-3.0",
              request: {
                url: redirectUrl,
                method: "GET",
                headers: requestHeaders,
                initialPriority: "High",
                referrerPolicy: "strict-origin-when-cross-origin"
              },
              frameId,
              resourceType: "Fetch",
              networkId
            }
          } as never)
          yield* Queue.take(obligationsEnded)
          yield* send({
            method: "Fetch.requestPaused",
            params: {
              requestId: "interception-job-3.1",
              request: {
                url: finalUrl,
                method: "GET",
                headers: requestHeaders,
                initialPriority: "High",
                referrerPolicy: "strict-origin-when-cross-origin"
              },
              frameId,
              resourceType: "Fetch",
              networkId,
              redirectedRequestId: "interception-job-3.0"
            }
          } as never)
          const paused = yield* Deferred.await(pausedFinal)
          const responseWait = yield* NetworkRequest.response(page, paused)
          const endWait = yield* NetworkRequest.end(page, paused)
          const headersFiber = yield* NetworkRequest.headersSent(page, paused).pipe(Effect.forkScoped)
          const finalWillBeSent = {
            method: "Network.requestWillBeSent",
            params: {
              requestId: networkId,
              loaderId: "initial",
              documentURL: `${origin}/start`,
              request: {
                url: finalUrl,
                method: "GET",
                headers: requestHeaders,
                mixedContentType: "none",
                initialPriority: "High",
                referrerPolicy: "strict-origin-when-cross-origin",
                isSameSite: true
              },
              timestamp: 206.996,
              wallTime: 1795492805.071,
              initiator: { type: "script" },
              redirectHasExtraInfo: false,
              redirectResponse: {
                url: redirectUrl,
                status: 302,
                statusText: "Found",
                headers: { location: finalUrl, "content-type": "text/plain; charset=utf-8" },
                mimeType: "text/plain",
                charset: "utf-8",
                connectionReused: false,
                connectionId: 0,
                encodedDataLength: 0,
                securityState: "unknown"
              },
              type: "Fetch",
              frameId,
              hasUserGesture: false
            }
          } as never
          if (timing === "before") {
            yield* Queue.take(obligationsEnded)
            yield* send(finalWillBeSent)
          } else {
            yield* Deferred.await(finalEntered)
            yield* send(finalWillBeSent)
            yield* barrier
            yield* Deferred.succeed(releaseFinal, undefined)
            yield* Queue.take(obligationsEnded)
          }
          yield* send({
            method: "Network.requestWillBeSentExtraInfo",
            params: {
              requestId: networkId,
              associatedCookies: [],
              headers: { Accept: "*/*", Referer: `${origin}/start`, "x-added": "yes" },
              connectTiming: { requestTime: 206.996694 }
            }
          } as never)
          yield* send({
            method: "Network.responseReceivedExtraInfo",
            params: {
              requestId: networkId,
              blockedCookies: [],
              headers: { "content-type": "text/plain; charset=utf-8" },
              resourceIPAddressSpace: "Loopback",
              statusCode: 200
            }
          } as never)
          yield* send({
            method: "Network.responseReceived",
            params: {
              requestId: networkId,
              loaderId: "initial",
              timestamp: 206.997,
              type: "Fetch",
              response: {
                url: finalUrl,
                status: 200,
                statusText: "OK",
                headers: { "content-type": "text/plain; charset=utf-8" },
                mimeType: "text/plain",
                charset: "utf-8",
                connectionReused: false,
                connectionId: 0,
                encodedDataLength: 2,
                securityState: "unknown"
              },
              hasExtraInfo: true,
              frameId
            }
          } as never)
          yield* send({
            method: "Network.loadingFinished",
            params: {
              requestId: networkId,
              timestamp: 206.998,
              encodedDataLength: 2
            }
          } as never)
          yield* barrier
          const reported = yield* finalRequestReported
          assert.notStrictEqual(paused.hop, reported.hop)
          const headers = yield* Fiber.join(headersFiber)
          assert.strictEqual(headers["x-added"], "yes")
          const response = yield* responseWait
          assert.strictEqual(Option.getOrThrow(response).status, 200)
          const end = yield* endWait
          assert.strictEqual(end._tag, "Finished")
          const continuedFromPaused = Option.getOrThrow(yield* NetworkRequest.continued(page, paused))
          const continuedFromReported = Option.getOrThrow(yield* NetworkRequest.continued(page, reported))
          assert.strictEqual(continuedFromPaused.headers["x-added"], "yes")
          assert.strictEqual(continuedFromReported.headers["x-added"], "yes")
        }).pipe(onTestClock)
    )
  }
})

describe("Chromium route requests in native reads", () => {
  // A route handler's request is built from Fetch.requestPaused, apart from the request event's object. When the
  // pause for a redirect's next hop arrives before its Network.requestWillBeSent, the handler's request carries a
  // provisional hop id; when an earlier route changes the request with fallthroughWith, the next route sees a
  // request rebuilt from the change. Either names the same hop as the request event's object.
  const summary = <A>(exit: Exit.Exit<A, NetworkRequest.RequestError>) =>
    Exit.isSuccess(exit)
      ? { value: exit.value }
      : Exit.findErrorOption(exit).pipe(
        Option.map((error) => ({ reason: error.reason._tag, why: (error.reason as { why?: string }).why })),
        Option.getOrElse(() => ({ defect: String(exit) }))
      )
  for (const mode of ["provisional", "fallback"] as const) {
    it.effect(
      mode === "provisional"
        ? "accepts a route's request paused before its redirect hop's Network.requestWillBeSent in native reads"
        : "accepts the request a route sees after an earlier route changed it with fallthroughWith in native reads",
      () =>
        Effect.gen(function*() {
          const { page, send, barrier, obligationsEnded } = yield* sentHeaders(false, false)
          const origin = "http://127.0.0.1:33957"
          const redirectUrl = `${origin}/redirect`
          const finalUrl = `${origin}/final`
          const frameId = "76F3487A52CF4F79FE4AD28961E44D32"
          const networkId = "74346.9"
          const requestHeaders = { Accept: "*/*", Referer: `${origin}/start` }
          const pausedFinal = yield* Deferred.make<NetworkRequest.NetworkRequest>()
          const control = yield* page.control
          yield* control.route(redirectUrl, () =>
            Route.fulfill(HttpServerResponse.text("redirect body", {
              status: 302,
              headers: { location: finalUrl }
            })))
          yield* control.route(
            finalUrl,
            ({ request }) => Deferred.succeed(pausedFinal, request).pipe(Effect.andThen(Route.continue))
          )
          if (mode === "fallback") {
            yield* control.route(
              finalUrl,
              () => Route.fallthroughWith((request) => HttpClientRequest.setHeader(request, "x-chain", "1"))
            )
          }
          const redirectReported = yield* NetworkRequest.next(page, { url: redirectUrl })
          const finalReported = yield* NetworkRequest.next(page, { url: finalUrl })
          yield* send({
            method: "Page.frameStartedNavigating",
            params: { frameId, url: redirectUrl, loaderId: networkId, navigationType: "differentDocument" }
          } as never)
          yield* send({
            method: "Network.requestWillBeSent",
            params: {
              requestId: networkId,
              loaderId: networkId,
              documentURL: `${origin}/start`,
              request: {
                url: redirectUrl,
                method: "GET",
                headers: requestHeaders,
                mixedContentType: "none",
                initialPriority: "High",
                referrerPolicy: "strict-origin-when-cross-origin",
                isSameSite: true
              },
              timestamp: 206.995,
              wallTime: 1795492805.07,
              initiator: { type: "other" },
              redirectHasExtraInfo: false,
              type: "Document",
              frameId,
              hasUserGesture: false
            }
          } as never)
          yield* barrier
          yield* send({
            method: "Fetch.requestPaused",
            params: {
              requestId: "interception-job-9.0",
              request: {
                url: redirectUrl,
                method: "GET",
                headers: requestHeaders,
                initialPriority: "High",
                referrerPolicy: "strict-origin-when-cross-origin"
              },
              frameId,
              resourceType: "Document",
              networkId
            }
          } as never)
          yield* Queue.take(obligationsEnded)
          const finalPaused = {
            method: "Fetch.requestPaused",
            params: {
              requestId: "interception-job-9.1",
              request: {
                url: finalUrl,
                method: "GET",
                headers: requestHeaders,
                initialPriority: "High",
                referrerPolicy: "strict-origin-when-cross-origin"
              },
              frameId,
              resourceType: "Document",
              networkId,
              redirectedRequestId: "interception-job-9.0"
            }
          } as never
          const finalWillBeSent = {
            method: "Network.requestWillBeSent",
            params: {
              requestId: networkId,
              loaderId: networkId,
              documentURL: `${origin}/start`,
              request: {
                url: finalUrl,
                method: "GET",
                headers: requestHeaders,
                mixedContentType: "none",
                initialPriority: "High",
                referrerPolicy: "strict-origin-when-cross-origin",
                isSameSite: true
              },
              timestamp: 206.996,
              wallTime: 1795492805.071,
              initiator: { type: "other" },
              redirectHasExtraInfo: false,
              redirectResponse: {
                url: redirectUrl,
                status: 302,
                statusText: "Found",
                headers: { location: finalUrl, "content-type": "text/plain; charset=utf-8" },
                mimeType: "text/plain",
                charset: "utf-8",
                connectionReused: false,
                connectionId: 0,
                encodedDataLength: 0,
                securityState: "unknown"
              },
              type: "Document",
              frameId,
              hasUserGesture: false
            }
          } as never
          if (mode === "provisional") {
            yield* send(finalPaused)
            yield* Queue.take(obligationsEnded)
            yield* send(finalWillBeSent)
          } else {
            yield* send(finalWillBeSent)
            yield* barrier
            yield* send(finalPaused)
            yield* Queue.take(obligationsEnded)
          }
          yield* send({
            method: "Network.responseReceived",
            params: {
              requestId: networkId,
              loaderId: networkId,
              timestamp: 206.997,
              type: "Document",
              response: {
                url: finalUrl,
                status: 302,
                statusText: "Found",
                headers: { "content-type": "text/plain; charset=utf-8" },
                mimeType: "text/plain",
                charset: "utf-8",
                connectionReused: false,
                connectionId: 0,
                encodedDataLength: 2,
                securityState: "unknown"
              },
              hasExtraInfo: false,
              frameId
            }
          } as never)
          // The terminal 302 has no Location. The document commits at its URL.
          yield* send({
            method: "Page.frameNavigated",
            params: {
              frame: { id: frameId, loaderId: networkId, url: finalUrl, securityOrigin: origin, mimeType: "text/html" },
              type: "Navigation"
            }
          } as never)
          yield* send({
            method: "Network.loadingFinished",
            params: { requestId: networkId, timestamp: 206.998, encodedDataLength: 2 }
          } as never)
          yield* send({
            method: "Page.lifecycleEvent",
            params: { frameId, loaderId: networkId, name: "load", timestamp: 207 }
          } as never)
          yield* barrier
          const first = yield* redirectReported
          const reported = yield* finalReported
          const paused = yield* Deferred.await(pausedFinal)
          assert.strictEqual(paused.url, finalUrl)
          if (mode === "fallback") {
            assert.strictEqual(paused.headers["x-chain"], "1")
          }
          assert.strictEqual((yield* (yield* NetworkRequest.end(page, reported)))._tag, "Finished")
          // The page's context has neither option, so both reads give the same refusal once the request is accepted.
          assert.deepStrictEqual(
            summary(yield* Effect.exit(NetworkRequest.timing(page, paused))),
            summary(yield* Effect.exit(NetworkRequest.timing(page, reported))),
            "timing"
          )
          assert.deepStrictEqual(
            summary(yield* Effect.exit(NetworkRequest.sizes(page, paused))),
            summary(yield* Effect.exit(NetworkRequest.sizes(page, reported))),
            "sizes"
          )
          assert.deepStrictEqual(
            summary(yield* Effect.exit(NetworkRequest.failure(page, paused))),
            { value: Option.none() },
            "failure"
          )
          const links = yield* NetworkRequest.redirects(page)
          assert.deepStrictEqual(
            summary(
              yield* Effect.exit(
                links.from(paused).pipe(Effect.map(Option.map((hop) => hop.hop)))
              )
            ),
            { value: Option.some(first.hop) },
            "from"
          )
          assert.deepStrictEqual(yield* links.to(reported), Option.none(), "committed document")
          assert.deepStrictEqual(
            summary(yield* Effect.exit(links.to(paused))),
            { value: Option.none() },
            "to"
          )
          // A decoded copy of the request event's object holds no live observation, and stays refused.
          const copy = Schema.decodeUnknownSync(NetworkRequest.NetworkRequest)(
            Schema.encodeSync(NetworkRequest.NetworkRequest)(reported)
          )
          for (
            const [name, read] of [
              ["timing", NetworkRequest.timing(page, copy)],
              ["sizes", NetworkRequest.sizes(page, copy)],
              ["failure", NetworkRequest.failure(page, copy)]
            ] as const
          ) {
            assert.deepStrictEqual(
              summary(yield* Effect.exit(read as Effect.Effect<unknown, NetworkRequest.RequestError>)),
              { reason: "RequestUnavailable", why: "notRetained" },
              name
            )
          }
          assert.deepStrictEqual(
            summary(yield* Effect.exit(links.from(copy))),
            { reason: "RedirectUnavailable", why: "unavailable" },
            "from copy"
          )
        }).pipe(Effect.scoped, onTestClock)
    )
  }
})

const replacementEvent = (loaderId = "replacement") => ({
  sessionId: "S1",
  method: "Page.frameNavigated",
  params: {
    frame: {
      id: "76F3487A52CF4F79FE4AD28961E44D32",
      loaderId,
      url: "https://example.com/replacement",
      securityOrigin: "https://example.com",
      mimeType: "text/html"
    }
  }
})

for (const mode of ["live", "absent", "ended", "effect-disabled", "browser-disabled"] as const) {
  it.effect(`records malformed URL diagnostics on live, completed spans (setup: ${mode})`, () => {
    const warnings: Array<Record<string, unknown>> = []
    const logger = Logger.make((entry) => {
      if (entry.logLevel === "Warn") warnings.push(Logger.formatStructured.log(entry).annotations)
    })
    const spans: Array<Tracer.NativeSpan> = []
    const late: Array<string> = []
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options)
        const event = span.event.bind(span)
        span.event = (name, time, attributes) => {
          if (span.status._tag === "Ended") late.push(name)
          event(name, time, attributes)
        }
        spans.push(span)
        return span
      }
    })
    const enabled = mode !== "effect-disabled" && mode !== "browser-disabled"
    const test = withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        // The worker inherits connection-time services, including a setup span which may end before an event.
        const h = yield* (mode === "absent" || mode === "live" || mode === "browser-disabled"
          ? sentHeaders()
          : (mode === "effect-disabled" ? sentHeaders().pipe(Effect.withTracerEnabled(false)) : sentHeaders()).pipe(
            Effect.withSpan("connecting")
          ))
        const page = yield* h.page.control
        const event = replacementEvent()
        yield* h.browser.receive({ ...event, params: { frame: { ...event.params.frame, url: "nope" } } })
        yield* drain
        yield* page.activate
        assert.strictEqual(h.commands.at(-1)?.method, "Page.bringToFront")
        assert.strictEqual(h.facts.findLast((fact) => fact._tag === "DocumentCommitted")?.url, "about:blank")
        const malformedWarnings = warnings.filter((entry) => entry["browser.url.reported"] === "REDACTED")
        assert.strictEqual(malformedWarnings.length, 2)
        for (const warning of malformedWarnings) assert.strictEqual(warning["test.ingestion"], "captured")
        assert.deepStrictEqual(late, [])
        const diagnostics = spans.filter((span) => span.name === "diagnostic:browser.url.malformed")
        assert.strictEqual(diagnostics.length, enabled ? 2 : 0)
        for (const span of diagnostics) {
          assert.strictEqual(span.status._tag, "Ended")
          assert.strictEqual(span.attributes.get("browser.url.reported"), "REDACTED")
          assert.strictEqual(span.events.length, 1)
          assert.strictEqual(span.events[0]?.[0], "browser.url.malformed")
          assert.strictEqual(span.events[0]?.[2]?.["browser.url.reported"], "REDACTED")
        }
        // Suppression must never redirect an event to the setup span (live or ended).
        for (const span of spans.filter((span) => !diagnostics.includes(span))) {
          assert.isFalse(span.events.some(([name]) => name === "browser.url.malformed"))
        }
      })
    )
    let program = mode === "live" || mode === "browser-disabled" ? test.pipe(Effect.withSpan("connecting")) : test
    if (mode === "browser-disabled") {
      program = program.pipe(
        Effect.provideService(Browser.TracerDisabledWhen, (operation) => operation.name === "browser.url.malformed")
      )
    }
    return program.pipe(
      Effect.withTracer(tracer),
      Effect.provideService(
        Browser.SpanNameGenerator,
        (operation) => operation.name === "browser.url.malformed" ? `diagnostic:${operation.name}` : operation.name
      ),
      Effect.annotateLogs({ "test.ingestion": "captured" }),
      Effect.provideService(Logger.CurrentLoggers, new Set([logger])),
      onTestClock
    )
  })
}

const replyCapture = (browser: Effect.Success<typeof makeBrowser>, command: Sent) =>
  browser.receive({ id: command.id, sessionId: command.sessionId, result: { data: "AA==" } })

describe("Chromium pauses for removed frames", () => {
  // A keepalive fetch outlives the iframe that sent it: the renderer fails its side, the iframe detaches, and the
  // browser's loader carries on, so the redirect's hop pauses naming a frame already removed, with no
  // `Network.requestWillBeSent` of its own (Chromium 155.0.8059.79, Linux, headless).
  it.effect("names no frame on a redirect paused after the frame that sent it was removed", () =>
    Effect.gen(function*() {
      const { page, send, barrier, obligationsEnded } = yield* sentHeaders()
      const origin = "http://127.0.0.1:33957"
      const redirectUrl = `${origin}/redirect-to?to=%2Fjson%3Ffrom%3Dpagehide`
      const finalUrl = `${origin}/json?from=pagehide`
      const mainFrame = "76F3487A52CF4F79FE4AD28961E44D32"
      const frameId = "19BEF6A1C2D3E4F5061728394A5B6C7D"
      const networkId = "3327668.4"
      const requestHeaders = { Accept: "*/*", Referer: `${origin}/leaving` }
      const control = yield* page.control
      yield* send({ method: "Page.frameAttached", params: { frameId, parentFrameId: mainFrame } } as never)
      yield* barrier
      const iframe = (yield* control.frames).children[0]
      assert.isDefined(iframe)
      const first = yield* Deferred.make<NetworkRequest.NetworkRequest>()
      const redirected = yield* Deferred.make<NetworkRequest.NetworkRequest>()
      yield* control.route(
        redirectUrl,
        ({ request }) => Deferred.succeed(first, request).pipe(Effect.andThen(Route.continue))
      )
      yield* control.route(
        finalUrl,
        ({ request }) => Deferred.succeed(redirected, request).pipe(Effect.andThen(Route.continue))
      )
      const request = (url: string) => ({
        url,
        method: "GET",
        headers: requestHeaders,
        initialPriority: "High",
        referrerPolicy: "strict-origin-when-cross-origin"
      })
      yield* send({
        method: "Fetch.requestPaused",
        params: {
          requestId: "interception-job-2.0",
          request: request(redirectUrl),
          frameId,
          resourceType: "Fetch",
          networkId
        }
      } as never)
      yield* send({
        method: "Network.requestWillBeSent",
        params: {
          requestId: networkId,
          loaderId: `initial:${frameId}`,
          documentURL: `${origin}/leaving`,
          request: { ...request(redirectUrl), mixedContentType: "none", isSameSite: true },
          timestamp: 206.995,
          wallTime: 1795492805.07,
          initiator: { type: "script" },
          redirectHasExtraInfo: false,
          type: "Fetch",
          frameId,
          hasUserGesture: false
        }
      } as never)
      yield* send({
        method: "Network.loadingFailed",
        params: {
          requestId: networkId,
          timestamp: 206.996,
          type: "Fetch",
          errorText: "net::ERR_ABORTED",
          canceled: true
        }
      } as never)
      yield* send({ method: "Page.frameDetached", params: { frameId, reason: "remove" } } as never)
      yield* barrier
      assert.lengthOf((yield* control.frames).children, 0)
      assert.deepStrictEqual(NetworkRequest.frame(yield* Deferred.await(first)), Option.some(iframe.id))
      yield* Queue.take(obligationsEnded)
      yield* send({
        method: "Fetch.requestPaused",
        params: {
          requestId: "interception-job-2.1",
          request: request(finalUrl),
          frameId,
          resourceType: "Fetch",
          networkId,
          redirectedRequestId: "interception-job-2.0"
        }
      } as never)
      yield* barrier
      const paused = yield* Deferred.await(redirected)
      assert.deepStrictEqual(NetworkRequest.frame(paused), Option.none())
      assert.deepStrictEqual(paused.initiator, { _tag: "Unattributed" })
    }))
})

describe("Chromium capture document replacement", () => {
  it.effect("returns capture invalidation only after its background is reset", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const h = yield* sentHeaders()
        const page = yield* h.page.control
        const pending = yield* Effect.forkScoped(
          page.screenshot({ caret: "initial", omitBackground: true }).pipe(Effect.flip)
        )
        yield* Queue.take(h.captures)
        yield* h.browser.receive(replacementEvent())
        yield* h.barrier
        let reset = yield* Queue.take(h.preparation)
        while (reset.method !== "Emulation.setDefaultBackgroundColorOverride") reset = yield* Queue.take(h.preparation)
        yield* drain
        assert.isUndefined(pending.pollUnsafe(), "invalidation returns after the background reset")
        yield* h.browser.receive({ id: reset.id, sessionId: reset.sessionId, result: {} })
        const error = yield* Fiber.join(pending)
        assert.strictEqual(error._tag, "PageError")
        if (error._tag === "PageError") assert.strictEqual(error.reason._tag, "CaptureInvalidated")
      })
    ).pipe(onTestClock))

  it.effect("does not let an unanswered polled trace capture block replacement screenshots", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const h = yield* sentHeaders()
        const page = yield* h.page.control
        yield* Trace.record(page, { screenshots: "off", screencast: { polled: "10 millis" } })
        yield* TestClock.adjust("10 millis")
        yield* Queue.take(h.captures)
        // Chromium can leave the pre-navigation capture unanswered; deliver only the committed replacement.
        yield* h.browser.receive(replacementEvent())
        yield* h.barrier
        const next = yield* Effect.forkScoped(page.screenshot({ caret: "initial" }))
        yield* drain
        assert.strictEqual(yield* Queue.size(h.captures), 1, "replacement capture must not wait for the old document")
        yield* replyCapture(h.browser, yield* Queue.take(h.captures))
        assert.deepStrictEqual(Array.from(yield* Fiber.join(next)), [0])
      })
    ).pipe(onTestClock))

  it.effect("returns an omitBackground screenshot only once its background is reset", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const h = yield* sentHeaders()
        const page = yield* h.page.control
        const pending = yield* Effect.forkScoped(page.screenshot({ caret: "initial", omitBackground: true }))
        yield* replyCapture(h.browser, yield* Queue.take(h.captures))
        let reset = yield* Queue.take(h.preparation)
        while (reset.method !== "Emulation.setDefaultBackgroundColorOverride") reset = yield* Queue.take(h.preparation)
        yield* drain
        assert.isUndefined(pending.pollUnsafe(), "the screenshot returns after its background reset")
        yield* h.browser.receive({ id: reset.id, sessionId: reset.sessionId, result: {} })
        assert.deepStrictEqual(Array.from(yield* Fiber.join(pending)), [0])
      })
    ).pipe(onTestClock))

  it.effect("keeps an interrupted native capture exclusive until its reply", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const h = yield* sentHeaders()
        const page = yield* h.page.control
        const first = yield* Effect.forkScoped(page.screenshot({ caret: "initial" }))
        const command = yield* Queue.take(h.captures)
        yield* Fiber.interrupt(first)
        const second = yield* Effect.forkScoped(page.screenshot({ caret: "initial" }))
        yield* drain
        assert.strictEqual(yield* Queue.size(h.captures), 0, "the first native command has not replied")
        yield* replyCapture(h.browser, command)
        yield* replyCapture(h.browser, yield* Queue.take(h.captures))
        assert.deepStrictEqual(Array.from(yield* Fiber.join(second)), [0])
      })
    ).pipe(onTestClock))

  // A clip left of the page takes two captures: one of the background, then one of the part on the page
  const leftOfPage = {
    format: "png",
    quality: Option.none(),
    fullPage: false,
    scale: "device",
    omitBackground: false,
    clipScale: 1,
    clip: Option.some({ x: -30, y: 20, width: 60, height: 20 })
  } as const

  it.effect("sends no second capture for a caller interrupted before the first one's reply", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const h = yield* sentHeaders()
        const ready = h.facts.find((fact) => fact._tag === "PageReady")!
        assert(ready._tag === "PageReady")
        const first = yield* Effect.forkScoped(
          h.connection.screenshot(ready.page, { ...leftOfPage, omitBackground: true })
        )
        yield* replyScreenshotGeometry(h)
        const background = yield* Queue.take(h.captures)
        yield* Fiber.interrupt(first)
        const second = yield* Effect.forkScoped(
          h.connection.screenshot(ready.page, { ...leftOfPage, clip: Option.none() })
        )
        yield* drain
        assert.strictEqual(yield* Queue.size(h.captures), 0, "the first capture has not replied")
        yield* replyCapture(h.browser, background)
        yield* drain
        assert.strictEqual(yield* Queue.size(h.captures), 0, "no capture of the part on the page")
        const reset = yield* Queue.take(h.preparation)
        assert.strictEqual(reset.method, "Emulation.setDefaultBackgroundColorOverride")
        yield* h.browser.receive({ id: reset.id, sessionId: reset.sessionId, result: {} })
        const next = yield* Queue.take(h.captures)
        assert.isUndefined(next.params?.clip, "the next capture is the second screenshot's")
        yield* replyCapture(h.browser, next)
        assert.deepStrictEqual(Array.from(yield* Fiber.join(second)), [0])
      })
    ).pipe(onTestClock))

  it.effect("refuses a scaled clip that rounds up to 65536 image pixels before capturing", () =>
    Effect.gen(function*() {
      const error = yield* Effect.flip(LeftOfPage.split({ x: -1, y: 0, width: 87381, height: 20 }, 0.75, 0))
      assert.strictEqual(error.reason._tag, "InvalidInput")
    }))

  it.effect("refuses a scaled clip whose total is over 16384 × 16384 image pixels only once rounded", () =>
    Effect.gen(function*() {
      const clip = { x: -2, y: 0, width: 21846, height: 21845 }
      const error = yield* Effect.flip(LeftOfPage.split(clip, 0.75, 0))
      assert.strictEqual(error.reason._tag, "InvalidInput")
    }))

  it.effect("attributes a captured PNG that the page can't decode to the capture", () =>
    Effect.gen(function*() {
      const h = yield* sentHeaders()
      const ready = h.facts.find((fact) => fact._tag === "PageReady")!
      assert(ready._tag === "PageReady")
      const pending = yield* Effect.forkScoped(Effect.flip(h.connection.screenshot(ready.page, leftOfPage)))
      yield* replyScreenshotGeometry(h)
      for (let index = 0; index < 2; index++) {
        const capture = yield* Queue.take(h.captures)
        yield* h.browser.receive({ id: capture.id, sessionId: capture.sessionId, result: { data: "!!!!" } })
      }
      const draw = yield* Queue.take(h.preparation)
      // The function sent to the page runs here, on what it was sent: it fails before it needs a canvas
      const sent = draw.params?.arguments as ReadonlyArray<{ readonly value: unknown }>
      const drawPart = new Function(`return ${String(draw.params?.functionDeclaration)}`)() as (
        ...args: ReadonlyArray<unknown>
      ) => Promise<null>
      const result = yield* Effect.promise(() =>
        drawPart(...sent.map((argument) => argument.value)).then(
          (value) => {
            assert.isNull(value)
            return { result: { type: "object", subtype: "null", deepSerializedValue: { type: "null" } } }
          },
          () => ({
            result: { type: "object", subtype: "error" },
            exceptionDetails: { exceptionId: 1, text: "Uncaught", lineNumber: 0, columnNumber: 0 }
          })
        )
      )
      yield* h.browser.receive({ id: draw.id, sessionId: draw.sessionId, result })
      const error = yield* Fiber.join(pending)
      assert(error.reason._tag === "Protocol", error.reason._tag)
      const reason = error.reason.error.reason
      assert(reason._tag === "Decode")
      assert.strictEqual(reason.method, "Page.captureScreenshot")
    }).pipe(onTestClock))

  it.effect("attributes malformed base64 in the composed image to the command that returned it", () =>
    Effect.gen(function*() {
      const h = yield* sentHeaders()
      const ready = h.facts.find((fact) => fact._tag === "PageReady")!
      assert(ready._tag === "PageReady")
      const pending = yield* Effect.forkScoped(Effect.flip(h.connection.screenshot(ready.page, leftOfPage)))
      yield* replyScreenshotGeometry(h)
      yield* replyCapture(h.browser, yield* Queue.take(h.captures))
      yield* replyCapture(h.browser, yield* Queue.take(h.captures))
      const draw = yield* Queue.take(h.preparation)
      assert.strictEqual(draw.method, "Runtime.callFunctionOn")
      const value = { type: "string", value: "!!!!" }
      yield* h.browser.receive({
        id: draw.id,
        sessionId: draw.sessionId,
        result: { result: { ...value, deepSerializedValue: value } }
      })
      const error = yield* Fiber.join(pending)
      assert(error.reason._tag === "Protocol")
      const reason = error.reason.error.reason
      assert(reason._tag === "Decode")
      assert.strictEqual(reason.method, draw.method)
    }).pipe(onTestClock))

  for (const fails of [false, true]) {
    it.effect(`draws a part too large for one message from pieces, and releases them${fails ? " on failure" : ""}`, () =>
      Effect.gen(function*() {
        const h = yield* sentHeaders()
        const ready = h.facts.find((fact) => fact._tag === "PageReady")!
        assert(ready._tag === "PageReady")
        const pending = yield* Effect.forkScoped(Effect.exit(h.connection.screenshot(ready.page, leftOfPage)))
        yield* replyScreenshotGeometry(h)
        yield* replyCapture(h.browser, yield* Queue.take(h.captures))
        const part = "A".repeat(LeftOfPage.pieceLength) + "BBBB"
        const capture = yield* Queue.take(h.captures)
        yield* h.browser.receive({ id: capture.id, sessionId: capture.sessionId, result: { data: part } })
        const call = Effect.gen(function*() {
          const command = yield* Queue.take(h.preparation)
          assert.strictEqual(command.method, "Runtime.callFunctionOn")
          return {
            command,
            declaration: String(command.params?.functionDeclaration),
            arguments: command.params?.arguments as ReadonlyArray<{ value?: string; objectId?: string }>
          }
        })
        const reply = (command: Sent, result: object) =>
          h.browser.receive({ id: command.id, sessionId: command.sessionId, result })
        const list = yield* call
        yield* reply(list.command, { result: { type: "object", subtype: "array", objectId: "pieces" } })
        const pieces: Array<string> = []
        let next = yield* call
        while (next.declaration.includes("list.push")) {
          assert.strictEqual(next.arguments[0]?.objectId, "pieces")
          pieces.push(next.arguments[1]!.value!)
          yield* reply(next.command, { result: { type: "undefined" } })
          next = yield* call
        }
        assert.isTrue(pieces.every((piece) => piece.length <= LeftOfPage.pieceLength), "each piece is within it")
        assert.isTrue(pieces.join("") === part, "the pieces are the part")
        assert.strictEqual(next.arguments[1]?.objectId, "pieces", "the drawing takes the pieces")
        yield* reply(
          next.command,
          fails
            ? {
              result: { type: "object", subtype: "error" },
              exceptionDetails: { exceptionId: 1, text: "Uncaught", lineNumber: 0, columnNumber: 0 }
            }
            : { result: { type: "string", value: "AQ==", deepSerializedValue: { type: "string", value: "AQ==" } } }
        )
        const exit = yield* Fiber.join(pending)
        if (fails) assert(Exit.isFailure(exit))
        else {
          assert(Exit.isSuccess(exit))
          assert.deepStrictEqual(Array.from(exit.value), [1])
        }
        assert.deepStrictEqual(
          h.commands.filter((command) => command.method === "Runtime.releaseObject").map((command) =>
            command.params?.objectId
          ),
          ["pieces"]
        )
      }).pipe(onTestClock))
  }

  // Inside an operation its deadline takes the command timeout's place, and the capture keeps the connection's
  it.effect("waits for a capture past a short command timeout set around the screenshot", () =>
    Effect.gen(function*() {
      const h = yield* sentHeaders()
      const page = yield* h.page.control
      const first = yield* Effect.forkScoped(
        page.screenshot({ caret: "initial" }).pipe(Protocol.withCommandTimeout("100 millis"))
      )
      const command = yield* Queue.take(h.captures)
      const second = yield* Effect.forkScoped(page.screenshot({ caret: "initial" }))
      // The protocol client times its replies on the live clock
      yield* BrowserClock.onLive(Effect.sleep("400 millis"))
      yield* h.barrier
      assert.strictEqual(yield* Queue.size(h.captures), 0, "the first capture has not replied")
      yield* replyCapture(h.browser, command)
      assert.deepStrictEqual(Array.from(yield* Fiber.join(first)), [0])
      yield* replyCapture(h.browser, yield* Queue.take(h.captures))
      assert.deepStrictEqual(Array.from(yield* Fiber.join(second)), [0])
    }).pipe(onTestClock))

  for (const preparation of ["native", "layout", "element"] as const) {
    it.effect(`fails promptly during ${preparation} capture preparation or dispatch`, () =>
      Effect.gen(function*() {
        const h = yield* sentHeaders(preparation === "layout")
        const reader = yield* h.page.control
        const pending = yield* Effect.forkScoped(
          reader.screenshot(
            preparation === "layout"
              ? { caret: "initial", area: "fullPage" }
              : preparation === "element"
              ? { caret: "initial", area: { element: reader.locator("main") } }
              : { caret: "initial" }
          ).pipe(Effect.flip)
        )
        yield* Queue.take(preparation !== "native" ? h.preparation : h.captures)
        yield* h.browser.receive(replacementEvent())
        yield* h.barrier
        yield* TestClock.adjust("0 millis")
        assert.isDefined(pending.pollUnsafe(), "capture must fail on commit without advancing its deadline")
        const error = yield* Fiber.join(pending)
        assert.strictEqual(error._tag, "PageError")
        if (error._tag === "PageError") {
          assert.strictEqual(error.reason._tag, "CaptureInvalidated")
          if (error.reason._tag === "CaptureInvalidated") {
            const documents = h.facts.filter((fact) => fact._tag === "DocumentCommitted")
            assert.deepStrictEqual(
              [error.reason.document, error.reason.replacement],
              [documents.at(-2)?.document, documents.at(-1)?.document]
            )
          }
        }
        if (preparation !== "native") assert.strictEqual(yield* Queue.size(h.captures), 0)
      }).pipe(onTestClock))
  }

  it.effect("keeps a native reply received before replacement terminal", () =>
    Effect.gen(function*() {
      const h = yield* sentHeaders()
      const page = yield* h.page.control
      const pending = yield* Effect.forkScoped(page.screenshot({ caret: "initial" }))
      const command = yield* Queue.take(h.captures)
      yield* replyCapture(h.browser, command)
      yield* h.browser.receive(replacementEvent())
      yield* h.barrier
      assert.deepStrictEqual(Array.from(yield* Fiber.join(pending)), [0])
    }).pipe(onTestClock))

  for (const errorReply of [false, true]) {
    it.effect(`keeps an earlier native ${errorReply ? "error" : "success"} receipt while background cleanup is pending`, () =>
      Effect.gen(function*() {
        const h = yield* sentHeaders()
        const page = yield* h.page.control
        const pending = yield* Effect.forkScoped(
          Effect.exit(page.screenshot({ caret: "initial", omitBackground: true }))
        )
        const command = yield* Queue.take(h.captures)
        yield* h.browser.receive({
          id: command.id,
          sessionId: command.sessionId,
          ...(errorReply ? { error: { code: -32000, message: "capture failed" } } : { result: { data: "AA==" } })
        })
        const cleanup = yield* Queue.take(h.preparation)
        yield* h.browser.receive(replacementEvent())
        yield* h.barrier
        yield* h.browser.receive({ id: cleanup.id, sessionId: cleanup.sessionId, result: {} })
        const exit = yield* Fiber.join(pending)
        if (errorReply) {
          assert(Exit.isFailure(exit))
          const error = Exit.findErrorOption(exit)
          assert(Option.isSome(error))
          assert.strictEqual(error.value._tag, "PageError")
          if (error.value._tag === "PageError") assert.strictEqual(error.value.reason._tag, "BackendFailure")
        } else {
          assert(Exit.isSuccess(exit))
          assert.deepStrictEqual(Array.from(exit.value), [0])
        }
      }).pipe(onTestClock))
  }

  it.effect("keeps a native error reply received before replacement terminal", () =>
    Effect.gen(function*() {
      const h = yield* sentHeaders()
      const page = yield* h.page.control
      const pending = yield* Effect.forkScoped(page.screenshot({ caret: "initial" }).pipe(Effect.flip))
      const command = yield* Queue.take(h.captures)
      yield* h.browser.receive({
        id: command.id,
        sessionId: command.sessionId,
        error: { code: -32000, message: "capture failed" }
      })
      yield* h.browser.receive(replacementEvent())
      yield* h.barrier
      const error = yield* Fiber.join(pending)
      assert.strictEqual(error._tag, "PageError")
      if (error._tag === "PageError") assert.strictEqual(error.reason._tag, "BackendFailure")
    }).pipe(onTestClock))

  it.effect("invalidates when replacement was received before a native error reply", () =>
    Effect.gen(function*() {
      const h = yield* sentHeaders()
      const page = yield* h.page.control
      const pending = yield* Effect.forkScoped(page.screenshot({ caret: "initial" }).pipe(Effect.flip))
      const command = yield* Queue.take(h.captures)
      yield* h.browser.receive(replacementEvent())
      yield* h.browser.receive({
        id: command.id,
        sessionId: command.sessionId,
        error: { code: -32000, message: "capture failed" }
      })
      yield* h.barrier
      const error = yield* Fiber.join(pending)
      assert.strictEqual(error._tag, "PageError")
      if (error._tag === "PageError") assert.strictEqual(error.reason._tag, "CaptureInvalidated")
    }).pipe(onTestClock))

  it.effect("keeps a page crash as TargetGone instead of capture invalidation", () =>
    Effect.gen(function*() {
      const h = yield* sentHeaders()
      const page = yield* h.page.control
      const pending = yield* Effect.forkScoped(page.screenshot({ caret: "initial" }).pipe(Effect.flip))
      yield* Queue.take(h.captures)
      yield* h.browser.receive({ method: "Inspector.targetCrashed", sessionId: "S1", params: {} })
      const error = yield* Fiber.join(pending)
      assert.strictEqual(error._tag, "TargetGone")
      if (error._tag === "TargetGone") assert.strictEqual(error.reason._tag, "PageCrashed")
    }).pipe(onTestClock))

  it.effect("invalidates when commit was received before the native reply", () =>
    Effect.gen(function*() {
      const h = yield* sentHeaders()
      const page = yield* h.page.control
      const pending = yield* Effect.forkScoped(page.screenshot({ caret: "initial" }).pipe(Effect.flip))
      const command = yield* Queue.take(h.captures)
      yield* h.browser.receive(replacementEvent())
      yield* replyCapture(h.browser, command)
      yield* h.barrier
      const error = yield* Fiber.join(pending)
      assert.strictEqual(error._tag, "PageError")
      if (error._tag === "PageError") assert.strictEqual(error.reason._tag, "CaptureInvalidated")
      // A late reply and the old guard cannot affect a subsequent caller.
      const next = yield* Effect.forkScoped(page.screenshot({ caret: "initial" }))
      yield* replyCapture(h.browser, yield* Queue.take(h.captures))
      assert.deepStrictEqual(Array.from(yield* Fiber.join(next)), [0])
    }).pipe(onTestClock))

  for (const method of ["Page.navigatedWithinDocument", "Page.frameStartedLoading", "Page.frameStoppedLoading"]) {
    it.effect(`does not invalidate for ${method}`, () =>
      Effect.gen(function*() {
        const h = yield* sentHeaders()
        const page = yield* h.page.control
        const pending = yield* Effect.forkScoped(page.screenshot({ caret: "initial" }))
        const command = yield* Queue.take(h.captures)
        yield* h.browser.receive({
          sessionId: "S1",
          method,
          params: {
            frameId: "76F3487A52CF4F79FE4AD28961E44D32",
            url: "about:blank#hash",
            navigationType: "fragment"
          }
        })
        yield* h.barrier
        assert.isUndefined(pending.pollUnsafe())
        yield* replyCapture(h.browser, command)
        assert.deepStrictEqual(Array.from(yield* Fiber.join(pending)), [0])
      }).pipe(onTestClock))
  }

  it.effect("does not invalidate for a committed child-frame replacement", () =>
    Effect.gen(function*() {
      const h = yield* sentHeaders()
      const page = yield* h.page.control
      const pending = yield* Effect.forkScoped(page.screenshot({ caret: "initial" }))
      const command = yield* Queue.take(h.captures)
      const event = replacementEvent()
      yield* h.browser.receive({
        ...event,
        params: { frame: { ...event.params.frame, id: "child", parentId: event.params.frame.id } }
      })
      yield* h.barrier
      assert.isUndefined(pending.pollUnsafe())
      yield* replyCapture(h.browser, command)
      assert.deepStrictEqual(Array.from(yield* Fiber.join(pending)), [0])
    }).pipe(onTestClock))

  it.effect("invalidates a same-URL reload with a new document identity", () =>
    Effect.gen(function*() {
      const h = yield* sentHeaders()
      const page = yield* h.page.control
      const pending = yield* Effect.forkScoped(page.screenshot({ caret: "initial" }).pipe(Effect.flip))
      yield* Queue.take(h.captures)
      const event = replacementEvent()
      yield* h.browser.receive({ ...event, params: { frame: { ...event.params.frame, url: "about:blank" } } })
      yield* h.barrier
      const error = yield* Fiber.join(pending)
      assert.strictEqual(error._tag, "PageError")
      if (error._tag === "PageError") assert.strictEqual(error.reason._tag, "CaptureInvalidated")
    }).pipe(onTestClock))

  it.effect("reports the page gone, not document invalidation, when the session ends under the capture", () =>
    Effect.gen(function*() {
      const h = yield* sentHeaders()
      const page = yield* h.page.control
      const pending = yield* Effect.forkScoped(page.screenshot({ caret: "initial" }).pipe(Effect.flip))
      yield* Queue.take(h.captures)
      yield* h.browser.receive({
        method: "Target.detachedFromTarget",
        params: { sessionId: "S1", targetId: "76F3487A52CF4F79FE4AD28961E44D32" }
      })
      const error = yield* Fiber.join(pending)
      assert.strictEqual(error._tag, "TargetGone")
      if (error._tag === "TargetGone") assert.strictEqual(error.reason._tag, "PageClosed")
    }).pipe(onTestClock))

  it.effect("retains an already expired deadline across later replacement", () =>
    Effect.gen(function*() {
      const h = yield* sentHeaders()
      const page = yield* h.page.control
      const pending = yield* Effect.forkScoped(
        page.screenshot({ caret: "initial" }).pipe(Deadline.within("1 second"), Effect.flip)
      )
      yield* Queue.take(h.captures)
      yield* TestClock.adjust("1 second")
      const error = yield* Fiber.join(pending)
      assert.strictEqual(error._tag, "Timeout")
      yield* h.browser.receive(replacementEvent())
      yield* h.barrier
      const next = yield* Effect.forkScoped(page.screenshot({ caret: "initial" }))
      yield* replyCapture(h.browser, yield* Queue.take(h.captures))
      assert.deepStrictEqual(Array.from(yield* Fiber.join(next)), [0])
    }).pipe(onTestClock))
})

describe("Chromium empty screenshot errors", () => {
  for (
    const variant of ["empty", "otherCode", "otherMessage", "metrics", "replacementBefore", "replacementAfter"] as const
  ) {
    it.effect(`preserves native cause and ordering for ${variant}`, () =>
      Effect.gen(function*() {
        const h = yield* sentHeaders(variant === "metrics")
        const page = yield* h.page.control
        const pending = yield* Effect.forkScoped(page.screenshot({ caret: "initial" }).pipe(Effect.flip))
        const command = yield* Queue.take(variant === "metrics" ? h.preparation : h.captures)
        const code = variant === "otherCode" ? -32001 : -32000
        const description = variant === "otherMessage" ? "capture failed" : "Unable to capture screenshot"
        if (variant === "replacementBefore") yield* h.browser.receive(replacementEvent())
        yield* h.browser.receive({
          id: command.id,
          sessionId: command.sessionId,
          error: { code, message: description }
        })
        if (variant === "replacementAfter") yield* h.browser.receive(replacementEvent())
        const error = yield* Fiber.join(pending)
        assert.strictEqual(error._tag, "PageError")
        if (error._tag !== "PageError") return
        if (variant === "replacementBefore") {
          assert.strictEqual(error.reason._tag, "CaptureInvalidated")
          return
        }
        assert.strictEqual(error.reason._tag, "BackendFailure")
        if (error.reason._tag !== "BackendFailure") return
        assert.strictEqual(error.operation, "Page.screenshot")
        assert.strictEqual(error.reason.kind, "Rejected")
        assert.strictEqual(error.reason.method, command.method)
        const nativeMessage = `${command.method} rejected on the page target: Unrecognized (${description})`
        const expected = variant === "empty" || variant === "replacementAfter"
          ? "Chromium returned an empty image"
          : nativeMessage
        assert.strictEqual(error.reason.hint, expected)
        assert.include(error.message, expected)
        assert.instanceOf(error.reason.cause, Protocol.ProtocolError)
        if (error.reason.cause instanceof Protocol.ProtocolError) {
          assert.deepStrictEqual(
            error.reason.cause.reason,
            new Protocol.Rejected({
              method: command.method,
              reason: "Unrecognized",
              code,
              description,
              target: "page"
            })
          )
        }
      }).pipe(onTestClock))
  }
})

const replyScreenshotGeometry = Effect.fnUntraced(function*(h: Effect.Success<ReturnType<typeof sentHeaders>>) {
  const world = yield* Queue.take(h.preparation)
  assert.strictEqual(world.method, "Page.createIsolatedWorld")
  assert.strictEqual(world.params?.frameId, "76F3487A52CF4F79FE4AD28961E44D32")
  const name = world.params?.worldName
  assert(typeof name === "string" && name.startsWith("__strider_utility__"))
  yield* h.browser.receive({
    method: "Runtime.executionContextCreated",
    sessionId: world.sessionId,
    params: {
      context: {
        id: 7,
        origin: "null",
        name,
        uniqueId: "capture-utility",
        auxData: { isDefault: false, type: "isolated", frameId: world.params?.frameId }
      }
    }
  })
  yield* h.browser.receive({ id: world.id, sessionId: world.sessionId, result: { executionContextId: 7 } })
  const read = yield* Queue.take(h.preparation)
  assert.strictEqual(read.method, "Runtime.callFunctionOn")
  yield* h.browser.receive({
    id: read.id,
    sessionId: read.sessionId,
    result: {
      result: {
        type: "object",
        subtype: "array",
        deepSerializedValue: { type: "array", value: [2, 800, 600].map((value) => ({ type: "number", value })) }
      }
    }
  })
})

describe("Chromium screenshot viewport containment", () => {
  it.effect("multiplies a clip scale by the CSS pixel scale", () =>
    Effect.gen(function*() {
      const h = yield* sentHeaders()
      const ready = h.facts.find((fact) => fact._tag === "PageReady")!
      assert(ready._tag === "PageReady")
      const pending = yield* Effect.forkScoped(h.connection.screenshot(ready.page, {
        format: "png",
        quality: Option.none(),
        fullPage: false,
        scale: "css",
        omitBackground: false,
        clipScale: 3,
        clip: Option.some({ x: 10, y: 20, width: 40, height: 30 })
      }))
      yield* replyScreenshotGeometry(h)
      const capture = yield* Queue.take(h.captures)
      // The peer reports devicePixelRatio 2: three output pixels per CSS pixel means native scale 1.5.
      assert.deepStrictEqual(capture.params?.clip, { x: 10, y: 20, width: 40, height: 30, scale: 1.5 })
      yield* replyCapture(h.browser, capture)
      yield* Fiber.join(pending)
    }).pipe(onTestClock))

  for (
    const [name, clip, beyond] of [
      ["scrolled viewport edges", { x: 10, y: 20, width: 800, height: 600 }, false],
      ["fractional inset", { x: 10.25, y: 20.25, width: 799.5, height: 599.5 }, false],
      ["fractional left overflow", { x: 9.75, y: 20, width: 100, height: 100 }, true],
      ["fractional top overflow", { x: 10, y: 19.75, width: 100, height: 100 }, true],
      ["fractional right overflow", { x: 10.25, y: 20, width: 800, height: 100 }, true],
      ["fractional bottom overflow", { x: 10, y: 20.25, width: 100, height: 600 }, true]
    ] as const
  ) {
    it.effect(name, () =>
      Effect.gen(function*() {
        const h = yield* sentHeaders()
        const ready = h.facts.find((fact) => fact._tag === "PageReady")!
        assert(ready._tag === "PageReady")
        const pending = yield* Effect.forkScoped(h.connection.screenshot(ready.page, {
          format: "png",
          quality: Option.none(),
          fullPage: false,
          scale: "device",
          omitBackground: false,
          clipScale: 1,
          clip: Option.some(clip)
        }))
        yield* replyScreenshotGeometry(h)
        const capture = yield* Queue.take(h.captures)
        assert.strictEqual(capture.params?.captureBeyondViewport, beyond)
        yield* replyCapture(h.browser, capture)
        yield* Fiber.join(pending)
      }).pipe(onTestClock))
  }

  for (
    const [name, fullPage, scale, clip, beyond] of [
      ["generated full-page clip", true, "device", { x: 0, y: 0, width: 900, height: 1800, scale: 1 }, true],
      ["generated CSS-scale viewport clip", false, "css", { x: 10, y: 20, width: 800, height: 600, scale: 0.5 }, false]
    ] as const
  ) {
    it.effect(name, () =>
      Effect.gen(function*() {
        const h = yield* sentHeaders()
        const ready = h.facts.find((fact) => fact._tag === "PageReady")!
        assert(ready._tag === "PageReady")
        const pending = yield* Effect.forkScoped(h.connection.screenshot(ready.page, {
          format: "png",
          quality: Option.none(),
          fullPage,
          scale,
          omitBackground: false,
          clipScale: 1,
          clip: Option.none()
        }))
        if (scale === "css") yield* replyScreenshotGeometry(h)
        const capture = yield* Queue.take(h.captures)
        assert.deepStrictEqual(capture.params?.clip, clip)
        assert.strictEqual(capture.params?.captureBeyondViewport, beyond)
        yield* replyCapture(h.browser, capture)
        yield* Fiber.join(pending)
      }).pipe(onTestClock))
  }

  // Replies in which the scrollable area starts left of, or above, the page's origin
  const scrolled = (options: {
    readonly layout: readonly [number, number]
    readonly visual: readonly [number, number]
    readonly offset?: readonly [number, number]
    readonly size?: readonly [number, number]
    readonly deviceWidth?: number
  }) => {
    const [width, height] = options.size ?? [800, 600]
    const [offsetX, offsetY] = options.offset ?? [0, 0]
    const [pageX, pageY] = options.visual
    return {
      ...metrics,
      layoutViewport: { ...metrics.layoutViewport, pageX: options.layout[0], pageY: options.layout[1] },
      visualViewport: { ...metrics.visualViewport, clientWidth: options.deviceWidth ?? width },
      cssVisualViewport: { offsetX, offsetY, pageX, pageY, clientWidth: width, clientHeight: height, scale: 1 }
    }
  }
  const rightToLeft = scrolled({ layout: [200, 0], visual: [0, 0] })
  const clip = { x: 450, y: 605, width: 100, height: 10 }

  for (
    const [name, reply, options, sent] of [
      [
        "a right-to-left page at a device pixel ratio of 1.5",
        scrolled({ layout: [119, 0], visual: [-120.66667, 0], size: [500, 500], deviceWidth: 750 }),
        { clip },
        { ...clip, x: 650, scale: 1 }
      ],
      [
        "a left-to-right page at a fractional scroll and a device pixel ratio of 1.5",
        scrolled({ layout: [50, 0], visual: [33.33333, 0], size: [500, 500], deviceWidth: 750 }),
        { clip },
        { ...clip, scale: 1 }
      ],
      [
        // Chromium 155 at a real ratio of 1.5. The two viewport widths give a little more than 2/3 CSS px per
        // device pixel. At this scroll distance the error is large enough to change the whole pixel we floor to.
        "a left-to-right page scrolled far down at a device pixel ratio of 1.5",
        scrolled({
          layout: [0, 750000],
          visual: [0, 500000],
          size: [498.66668701171875, 293.3333435058594],
          deviceWidth: 748
        }),
        { clip },
        { ...clip, scale: 1 }
      ],
      [
        // Here the visual viewport, which isn't floored, is half a device pixel past the layout viewport
        "a left-to-right page scrolled far down at a device pixel ratio of 1.25",
        scrolled({ layout: [0, 12499352], visual: [0, 9999482], size: [488, 500], deviceWidth: 610 }),
        { clip },
        { ...clip, scale: 1 }
      ],
      [
        // Under Chromium's fractional scroll offsets, which the raw layout viewport floors
        "a left-to-right page at a fractional scroll",
        scrolled({ layout: [33, 40], visual: [33.7, 40.7], size: [500, 500] }),
        { clip },
        { ...clip, scale: 1 }
      ],
      [
        // Snapping can leave a right-to-left page a device pixel past its origin
        "a right-to-left page scrolled a pixel past its origin",
        scrolled({ layout: [400, 0], visual: [1, 0], size: [500, 500] }),
        { clip },
        { ...clip, x: 849, scale: 1 }
      ],
      [
        "a pinch-zoomed page with a visual offset",
        scrolled({ layout: [100, 40], visual: [-80, 70], offset: [20, 30], size: [400, 300] }),
        { clip },
        { ...clip, x: 650, scale: 1 }
      ],
      [
        "a CSS-scale viewport capture",
        rightToLeft,
        { scale: "css" as const },
        { x: 200, y: 0, width: 800, height: 600, scale: 0.5 }
      ],
      ["a full page", rightToLeft, { fullPage: true }, { x: 0, y: 0, width: 900, height: 1800, scale: 1 }],
      [
        "a subpixel clip left of the page's origin",
        rightToLeft,
        { clip: { x: -100.25, y: 20, width: 0.2, height: 10 } },
        { x: 99.75, y: 20, width: 0.5, height: 10, scale: 1 }
      ]
    ] as const
  ) {
    it.effect(`measures the clip from the scrollable area's edge on ${name}`, () =>
      Effect.gen(function*() {
        const h = yield* sentHeaders(true)
        const ready = h.facts.find((fact) => fact._tag === "PageReady")!
        assert(ready._tag === "PageReady")
        const pending = yield* Effect.forkScoped(h.connection.screenshot(ready.page, {
          format: "png",
          quality: Option.none(),
          fullPage: "fullPage" in options,
          scale: "scale" in options ? options.scale : "device",
          omitBackground: false,
          clipScale: 1,
          clip: "clip" in options ? Option.some(options.clip) : Option.none()
        }))
        const layout = yield* Queue.take(h.preparation)
        yield* h.browser.receive({ id: layout.id, sessionId: layout.sessionId, result: reply })
        if (!("fullPage" in options)) yield* replyScreenshotGeometry(h)
        const capture = yield* Queue.take(h.captures)
        assert.deepStrictEqual(capture.params?.clip, sent)
        yield* replyCapture(h.browser, capture)
        yield* Fiber.join(pending)
      }).pipe(onTestClock))
  }

  // Chromium 155 at a ratio of 1.5 reports a rounded CSS viewport width. Over 15 million device pixels
  // the error in the width ratio alone can move the start of a clip by a device pixel, which is the accepted limit.
  const wide = (layoutX: number, visualX: number) => ({
    ...scrolled({
      layout: [layoutX, 0],
      visual: [visualX, 0],
      size: [498.66668701171875, 278],
      deviceWidth: 748
    }),
    cssContentSize: { x: 0, y: 0, width: 10000499, height: 700 }
  })
  for (
    const [name, reply, x, width, expected, within] of [
      [
        "keeps one device pixel of right-to-left overflow when scrolled all the way left",
        scrolled({
          layout: [0, 0],
          visual: [-0.800000011920929, 0],
          size: [622.4000244140625, 375.20001220703125],
          deviceWidth: 778
        }),
        0,
        24,
        0.8,
        0.000001
      ],
      // 0.67 CSS px is one device pixel
      [
        "is at most a device pixel off at the left edge of a very wide right-to-left page before scrolling",
        wide(15000000, 0),
        -10000000,
        40,
        0,
        0.67
      ],
      [
        "is at most a device pixel off at the left edge of a very wide right-to-left page after scrolling",
        wide(0, -10000000),
        -10000000,
        40,
        0,
        0.67
      ]
    ] as const
  ) {
    it.effect(name, () =>
      Effect.gen(function*() {
        const h = yield* sentHeaders(true)
        const ready = h.facts.find((fact) => fact._tag === "PageReady")!
        assert(ready._tag === "PageReady")
        const pending = yield* Effect.forkScoped(h.connection.screenshot(ready.page, {
          format: "png",
          quality: Option.none(),
          fullPage: false,
          scale: "device",
          omitBackground: false,
          clipScale: 1,
          clip: Option.some({ x, y: 0, width, height: 8 })
        }))
        const layout = yield* Queue.take(h.preparation)
        yield* h.browser.receive({
          id: layout.id,
          sessionId: layout.sessionId,
          result: reply
        })
        yield* replyScreenshotGeometry(h)
        const capture = yield* Queue.take(h.captures)
        const sent = capture.params?.clip as { readonly x: number }
        assert.approximately(sent.x, expected, within)
        yield* replyCapture(h.browser, capture)
        yield* Fiber.join(pending)
      }).pipe(onTestClock))
  }

  // CSS positions are 32-bit floats, so the farther a page is scrolled, the more device pixels they are off by
  it.effect("measures a long way from the scrollable area's edge at a device pixel ratio of 1.1", () =>
    Effect.gen(function*() {
      const h = yield* sentHeaders(true)
      const ready = h.facts.find((fact) => fact._tag === "PageReady")!
      assert(ready._tag === "PageReady")
      const pending = yield* Effect.forkScoped(h.connection.screenshot(ready.page, {
        format: "png",
        quality: Option.none(),
        fullPage: false,
        scale: "device",
        omitBackground: false,
        clipScale: 1,
        clip: Option.some(clip)
      }))
      const layout = yield* Queue.take(h.preparation)
      yield* h.browser.receive({
        id: layout.id,
        sessionId: layout.sessionId,
        result: scrolled({
          layout: [0, 412433],
          visual: [0, -1624560.875],
          size: [484.5454406738281, 500],
          deviceWidth: 533
        })
      })
      yield* replyScreenshotGeometry(h)
      const capture = yield* Queue.take(h.captures)
      // 2199450 device pixels
      const sent = capture.params?.clip as { readonly y: number }
      assert.approximately(sent.y, clip.y + 1999499.94, 0.1)
      yield* replyCapture(h.browser, capture)
      yield* Fiber.join(pending)
    }).pipe(onTestClock))

  // A Chromium that no longer sends the deprecated fields
  const { layoutViewport: _layout, visualViewport: _visual, ...undeprecated } = metrics
  for (const clipped of [false, true]) {
    it.effect(`${clipped ? "fails a clip" : "captures the viewport"} without the deprecated layout metrics`, () =>
      Effect.gen(function*() {
        const h = yield* sentHeaders(true)
        const ready = h.facts.find((fact) => fact._tag === "PageReady")!
        assert(ready._tag === "PageReady")
        const pending = yield* Effect.forkScoped(h.connection.screenshot(ready.page, {
          format: "png",
          quality: Option.none(),
          fullPage: false,
          scale: "device",
          omitBackground: false,
          clipScale: 1,
          clip: clipped ? Option.some({ x: 10, y: 20, width: 40, height: 30 }) : Option.none()
        }))
        const layout = yield* Queue.take(h.preparation)
        yield* h.browser.receive({ id: layout.id, sessionId: layout.sessionId, result: undeprecated })
        if (!clipped) {
          const capture = yield* Queue.take(h.captures)
          assert.isUndefined(capture.params?.clip)
          yield* replyCapture(h.browser, capture)
          assert.deepStrictEqual(Array.from(yield* Fiber.join(pending)), [0])
          return
        }
        const error = yield* Effect.flip(Fiber.join(pending))
        assert.include(error.message, "Page.getLayoutMetrics")
        assert.include(error.message, "the deprecated layoutViewport and visualViewport")
        assert.strictEqual(yield* Queue.size(h.captures), 0)
      }).pipe(onTestClock))
  }

  it.effect("skips the background override and reset for JPEG with omitBackground", () =>
    Effect.gen(function*() {
      const h = yield* sentHeaders()
      const ready = h.facts.find((fact) => fact._tag === "PageReady")!
      assert(ready._tag === "PageReady")
      const pending = yield* Effect.forkScoped(h.connection.screenshot(ready.page, {
        format: "jpeg",
        quality: Option.some(90),
        fullPage: false,
        scale: "device",
        omitBackground: true,
        clipScale: 1,
        clip: Option.none()
      }))
      const capture = yield* Queue.take(h.captures)
      assert.strictEqual(capture.params?.format, "jpeg")
      assert.deepStrictEqual(
        h.commands.filter((command) => command.method === "Emulation.setDefaultBackgroundColorOverride"),
        []
      )
      yield* replyCapture(h.browser, capture)
      assert.deepStrictEqual(Array.from(yield* Fiber.join(pending)), [0])
      assert.deepStrictEqual(
        h.commands.filter((command) => command.method === "Emulation.setDefaultBackgroundColorOverride"),
        []
      )
    }).pipe(onTestClock))

  for (
    const [format, quality] of [
      ["png", Option.none()],
      ["webp", Option.some(90)]
    ] as const
  ) {
    it.effect(`applies and resets the background override for ${format} with omitBackground`, () =>
      Effect.gen(function*() {
        const h = yield* sentHeaders()
        const ready = h.facts.find((fact) => fact._tag === "PageReady")!
        assert(ready._tag === "PageReady")
        const pending = yield* Effect.forkScoped(h.connection.screenshot(ready.page, {
          format,
          quality,
          fullPage: false,
          scale: "device",
          omitBackground: true,
          clipScale: 1,
          clip: Option.none()
        }))
        const capture = yield* Queue.take(h.captures)
        assert.strictEqual(capture.params?.format, format)
        yield* replyCapture(h.browser, capture)
        let reset = yield* Queue.take(h.preparation)
        while (reset.method !== "Emulation.setDefaultBackgroundColorOverride") reset = yield* Queue.take(h.preparation)
        yield* h.browser.receive({ id: reset.id, sessionId: reset.sessionId, result: {} })
        assert.deepStrictEqual(Array.from(yield* Fiber.join(pending)), [0])
        const overrides = h.commands.filter((command) =>
          command.method === "Emulation.setDefaultBackgroundColorOverride"
        )
        assert.deepStrictEqual(
          overrides.map((command) => command.params),
          [{ color: { r: 0, g: 0, b: 0, a: 0 } }, {}]
        )
      }).pipe(onTestClock))
  }
})

describe("Chromium screenshot renderer readiness", () => {
  it.effect("invalidates when replacement was received before a metrics error reply", () =>
    Effect.gen(function*() {
      const h = yield* sentHeaders(true)
      const page = yield* h.page.control
      const pending = yield* Effect.forkScoped(page.screenshot({ caret: "initial" }).pipe(Effect.flip))
      const readiness = yield* Queue.take(h.preparation)
      yield* h.browser.receive(replacementEvent())
      yield* h.browser.receive({
        id: readiness.id,
        sessionId: readiness.sessionId,
        error: { code: -32000, message: "renderer metrics failed" }
      })
      const error = yield* Fiber.join(pending)
      assert.strictEqual(error._tag, "PageError")
      if (error._tag === "PageError") assert.strictEqual(error.reason._tag, "CaptureInvalidated")
    }).pipe(onTestClock))

  for (const replace of [false, true]) {
    it.effect(`handles a malformed metrics reply ${replace ? "after replacement" : "without replacement"}`, () =>
      Effect.gen(function*() {
        const h = yield* sentHeaders(true)
        const page = yield* h.page.control
        const pending = yield* Effect.forkScoped(page.screenshot({ caret: "initial" }).pipe(Effect.flip))
        const readiness = yield* Queue.take(h.preparation)
        if (replace) yield* h.browser.receive(replacementEvent())
        yield* h.browser.receive({ id: readiness.id, sessionId: readiness.sessionId, result: {} })
        const error = yield* Fiber.join(pending)
        assert.strictEqual(error._tag, "PageError")
        if (error._tag === "PageError") {
          assert.strictEqual(error.reason._tag, replace ? "CaptureInvalidated" : "BackendFailure")
          if (error.reason._tag === "BackendFailure") {
            assert.strictEqual(error.reason.kind, "IncompatibleResponse")
            assert.strictEqual(error.reason.method, "Page.getLayoutMetrics")
          }
        }
        assert.strictEqual(yield* Queue.size(h.captures), 0)
      }).pipe(onTestClock))
  }

  for (const sizing of ["viewport", "fullPage", "css", "fullPageCss"] as const) {
    it.effect(`reads metrics once before ${sizing} capture and reuses sizing`, () =>
      Effect.gen(function*() {
        const h = yield* sentHeaders(true)
        const page = yield* h.page.control
        const pending = yield* Effect.forkScoped(page.screenshot({
          caret: "initial",
          ...(sizing === "fullPage" || sizing === "fullPageCss" ? { area: "fullPage" as const } : {}),
          scale: sizing === "css" || sizing === "fullPageCss" ? "css" : "device"
        }))
        const first = yield* Queue.take(h.screenshotWork)
        assert.strictEqual(first.method, "Page.getLayoutMetrics", "renderer metrics must precede capture")
        assert.strictEqual(yield* Queue.size(h.captures), 0)
        const readiness = yield* Queue.take(h.preparation)
        assert.strictEqual(readiness.method, "Page.getLayoutMetrics")
        yield* replyMetrics(h.browser, readiness)
        if (sizing === "css" || sizing === "fullPageCss") yield* replyScreenshotGeometry(h)
        const capture = yield* Queue.take(h.captures)
        const clip = sizing === "viewport" ? undefined : sizing === "css"
          ? { x: 10, y: 20, width: 800, height: 600, scale: 0.5 }
          : { x: 0, y: 0, width: 900, height: 1800, scale: sizing === "fullPageCss" ? 0.5 : 1 }
        assert.deepStrictEqual(capture.params?.clip, clip)
        assert.strictEqual(h.commands.filter((c) => c.method === "Page.getLayoutMetrics").length, 1)
        yield* replyCapture(h.browser, capture)
        assert.deepStrictEqual(Array.from(yield* Fiber.join(pending)), [0])
      }).pipe(onTestClock))
  }

  for (const terminal of ["timeout", "interrupt", "close", "replace", "reject"] as const) {
    it.effect(`prevents dispatch after readiness ${terminal}, including a late metrics reply`, () =>
      Effect.gen(function*() {
        const h = yield* sentHeaders(true)
        const page = yield* h.page.control
        const pending = yield* Effect.forkScoped(
          Effect.exit(page.screenshot({ caret: "initial" }).pipe(Deadline.within("1 second")))
        )
        const first = yield* Queue.take(h.screenshotWork)
        assert.strictEqual(first.method, "Page.getLayoutMetrics", "viewport capture must await renderer readiness")
        const readiness = yield* Queue.take(h.preparation)
        if (terminal === "timeout") yield* TestClock.adjust("1 second")
        if (terminal === "interrupt") yield* Fiber.interrupt(pending)
        if (terminal === "close") {
          yield* h.browser.receive({
            method: "Target.detachedFromTarget",
            params: {
              sessionId: "S1",
              targetId: "76F3487A52CF4F79FE4AD28961E44D32"
            }
          })
        }
        if (terminal === "replace") {
          yield* h.browser.receive(replacementEvent())
          // Queue the reply immediately behind the commit: dispatch must drain observed events.
          yield* replyMetrics(h.browser, readiness)
        }
        if (terminal === "reject") {
          yield* h.browser.receive({
            id: readiness.id,
            sessionId: readiness.sessionId,
            error: { code: -32000, message: "renderer metrics failed" }
          })
        }
        if (terminal !== "interrupt") {
          const exit = yield* Fiber.join(pending)
          assert(Exit.isFailure(exit))
          const error = Exit.findErrorOption(exit)
          assert(Option.isSome(error))
          if (terminal === "timeout") {
            assert(Deadline.isTimeout(error.value))
            assert.strictEqual(error.value.operation, "Page.screenshot")
            assert.strictEqual(error.value.phase, "dispatchedUnconfirmed")
          } else if (terminal === "close") {
            assert.strictEqual(error.value._tag, "TargetGone")
          } else {
            assert.strictEqual(error.value._tag, "PageError")
            if (error.value._tag === "PageError") {
              assert.strictEqual(
                error.value.reason._tag,
                terminal === "replace" ? "CaptureInvalidated" : "BackendFailure"
              )
              if (terminal === "reject" && error.value.reason._tag === "BackendFailure") {
                assert.strictEqual(error.value.reason.kind, "Rejected")
                assert.strictEqual(error.value.reason.method, "Page.getLayoutMetrics")
                assert.include(error.value.reason.hint, "renderer metrics failed")
              }
            }
          }
        }
        yield* replyMetrics(h.browser, readiness)
        yield* h.browser.delivered
        yield* TestClock.adjust("0 millis")
        assert.strictEqual(yield* Queue.size(h.captures), 0, "late readiness must never resume capture")
      }).pipe(onTestClock))
  }
})

describe("Chromium video writer lifetime", () => {
  const frame = (
    h: { readonly browser: { readonly receive: (message: object) => Effect.Effect<unknown> } },
    sessionId: number,
    timestamp?: number
  ) =>
    h.browser.receive({
      method: "Page.screencastFrame",
      sessionId: "S1",
      params: {
        data: "/9j/2Q==",
        sessionId,
        metadata: {
          ...(timestamp === undefined ? {} : { timestamp }),
          offsetTop: 0,
          pageScaleFactor: 1,
          deviceWidth: 800,
          deviceHeight: 600,
          scrollOffsetX: 0,
          scrollOffsetY: 0
        }
      }
    })

  it.effect("refuses invalid video options before starting a screencast or writer", () =>
    Effect.gen(function*() {
      let writes = 0
      const h = yield* sentHeaders().pipe(Effect.provideService(VideoWriter.VideoWriter, {
        write: (_frames, target) =>
          Effect.sync(() => {
            writes++
            return target.path
          })
      }))
      const page = yield* h.page.control
      for (
        const options of [
          { size: { width: 0, height: 100 } },
          { fps: Number.NaN },
          { path: "relative.webm" }
        ]
      ) {
        const failure = yield* page.capability(Capability.Video, options).pipe(Effect.flip)
        assert(Capability.isCapabilityError(failure))
        assert.strictEqual(failure.reason._tag, "InvalidInput")
      }
      assert.strictEqual(writes, 0)
      assert.isFalse(h.commands.some((command) => command.method === "Page.startScreencast"))
    }).pipe(onTestClock))

  it.effect("does not retain the acquisition protocol deadline in recording work", () =>
    Effect.gen(function*() {
      const deadline = yield* Deferred.make<Option.Option<number>>()
      const h = yield* sentHeaders().pipe(Effect.provideService(VideoWriter.VideoWriter, {
        write: Effect.fnUntraced(function*(_frames: Stream.Stream<VideoWriter.Frame>, target: VideoWriter.Destination) {
          yield* Deferred.succeed(deadline, yield* ProtocolClient.CommandDeadline)
          return target.path
        })
      }))
      yield* h.connection.declare(
        { _tag: "UserContext", context: h.connection.defaultContext },
        { _tag: "Downloads", behavior: { _tag: "Allow", directory: "/tmp" } }
      )
      const page = yield* h.page.control
      const video = yield* page.capability(Capability.Video, { size: { width: 800, height: 600 } }).pipe(
        Deadline.within("1 second")
      )
      yield* frame(h, 70)
      const recordedDeadline = yield* Deferred.await(deadline)
      yield* video.file
      assert.isTrue(Option.isNone(recordedDeadline), "recording and preparation outlive the acquisition deadline")
      assert.strictEqual(h.ackDeadlines.length, 1)
      assert.isTrue(
        h.ackDeadlines.every(Option.isNone),
        "releasing a pending frame must also clear the acquisition deadline"
      )
    }).pipe(onTestClock))

  it.effect("prepares default-sized video without acquiring a document realm", () =>
    Effect.gen(function*() {
      const h = yield* sentHeaders(true).pipe(Effect.provideService(VideoWriter.VideoWriter, {
        write: (_frames, target) => Effect.succeed(target.path)
      }))
      yield* h.connection.declare(
        { _tag: "UserContext", context: h.connection.defaultContext },
        { _tag: "Downloads", behavior: { _tag: "Allow", directory: "/tmp" } }
      )
      const page = yield* h.page.control
      yield* page.capability(Capability.Video).pipe(Effect.forkScoped)
      // No realm has been announced. Navigation can replace it while the page session survives.
      const preparation = yield* Queue.take(h.preparation)
      assert.strictEqual(preparation.method, "Page.getLayoutMetrics")
      // Past the world the attach read the running document in
      assert.deepStrictEqual(
        h.commands.filter((command) =>
          command.method === "Page.createIsolatedWorld" &&
          !String(command.params?.worldName).includes("__strider_readiness")
        ),
        []
      )
    }).pipe(onTestClock))

  it.effect("keeps idle images until the recording scope closes", () =>
    Effect.gen(function*() {
      const written = yield* Queue.unbounded<VideoWriter.Frame>()
      const destination = yield* Deferred.make<VideoWriter.Destination>()
      const h = yield* sentHeaders().pipe(Effect.provideService(VideoWriter.VideoWriter, {
        write: Effect.fnUntraced(function*(frames: Stream.Stream<VideoWriter.Frame>, target: VideoWriter.Destination) {
          yield* Deferred.succeed(destination, target)
          yield* frames.pipe(Stream.runForEach((image) => Queue.offer(written, image)))
          return target.path
        })
      }))
      yield* h.connection.declare(
        { _tag: "UserContext", context: h.connection.defaultContext },
        { _tag: "Downloads", behavior: { _tag: "Allow", directory: "/tmp" } }
      )
      const page = yield* h.page.control
      const scope = yield* Scope.make()
      const video = yield* page.capability(Capability.Video, { size: { width: 800, height: 600 } }).pipe(
        Scope.provide(scope)
      )
      yield* frame(h, 51, 1000)
      assert.match((yield* Deferred.await(destination)).path, /^\/tmp\/strider-.*\.webm$/)
      const first = yield* Queue.take(written)
      yield* TestClock.adjust("120 millis")
      assert.strictEqual(yield* Queue.size(written), 0, "idle periods do not generate copies")
      yield* TestClock.adjust("380 millis")
      // The paint happened at 237ms; receiving it at 500ms must not change its timestamp.
      yield* frame(h, 52, 1000.237)
      const painted = yield* Queue.take(written)
      assert.closeTo(painted.at, 237e6, 1000)
      yield* TestClock.adjust("100 millis")
      yield* Scope.close(scope, Exit.void)
      const tail = yield* Queue.take(written)
      assert.strictEqual(tail.at, 600e6)
      assert.deepStrictEqual(tail.data, first.data)
      assert.match(yield* video.file, /\.webm$/)
    }).pipe(onTestClock))

  it.effect("keeps the stop-time tail local after a forward browser clock jump", () =>
    Effect.gen(function*() {
      const written = yield* Queue.unbounded<VideoWriter.Frame>()
      const h = yield* sentHeaders().pipe(Effect.provideService(VideoWriter.VideoWriter, {
        write: (frames, target) =>
          frames.pipe(
            Stream.runForEach((image) => Queue.offer(written, image)),
            Effect.as(target.path)
          )
      }))
      yield* h.connection.declare(
        { _tag: "UserContext", context: h.connection.defaultContext },
        { _tag: "Downloads", behavior: { _tag: "Allow", directory: "/tmp" } }
      )
      const page = yield* h.page.control
      const scope = yield* Scope.make()
      const video = yield* page.capability(Capability.Video, { size: { width: 800, height: 600 } }).pipe(
        Scope.provide(scope)
      )
      yield* frame(h, 81, 1000)
      assert.strictEqual((yield* Queue.take(written)).at, 0)
      yield* TestClock.adjust("40 millis")
      yield* frame(h, 82, 4600)
      const jumped = yield* Queue.take(written)
      yield* TestClock.adjust("60 millis")
      yield* Scope.close(scope, Exit.void)
      const tail = yield* Queue.take(written)
      assert.strictEqual(tail.at, 100e6, "the wall-clock jump must not extend the recording past stop")
      assert.strictEqual(jumped.at, 40e6)
      yield* video.file
    }).pipe(onTestClock))

  for (const epoch of [1000, 4000000000, "local"] as const) {
    for (const missing of [false, true]) {
      it.effect(`maps browser epoch ${epoch} with ${missing ? "missing timestamp transitions" : "backward source times"}`, () =>
        Effect.gen(function*() {
          const written = yield* Queue.unbounded<VideoWriter.Frame>()
          const h = yield* sentHeaders().pipe(Effect.provideService(VideoWriter.VideoWriter, {
            write: (frames, target) =>
              frames.pipe(
                Stream.runForEach((image) => Queue.offer(written, image)),
                Effect.as(target.path)
              )
          }))
          yield* h.connection.declare(
            { _tag: "UserContext", context: h.connection.defaultContext },
            { _tag: "Downloads", behavior: { _tag: "Allow", directory: "/tmp" } }
          )
          const page = yield* h.page.control
          // Reusing the page after a complete stop must establish a new clock mapping.
          for (const shift of [0, 3600]) {
            const scope = yield* Scope.make()
            const video = yield* page.capability(Capability.Video, { size: { width: 800, height: 600 } }).pipe(
              Scope.provide(scope)
            )
            const clock = yield* BrowserClock.CurrentClock
            const base = typeof epoch === "number"
              ? epoch + shift
              : (performance.timeOrigin + clock.now() / 1e6) / 1000
            const samples = missing
              ? epoch === "local"
                ? [[0, base, 0], [100, undefined, 100], [110, base + 0.005, 100], [4100, base + 4, 4000]] as const
                : [
                  [0, undefined, 0],
                  [10, base, 10],
                  [20, base + 0.005, 15],
                  [30, undefined, 30],
                  [40, base + 0.020, 30],
                  [4100, base + 4, 4010]
                ] as const
              : [[0, base, 0], [10, base + 0.005, 5], [20, base + 0.003, 5], [4100, base + 4, 4000]] as const
            let previous = 0
            for (const [receipt, timestamp, expected] of samples) {
              yield* TestClock.adjust(receipt - previous)
              previous = receipt
              yield* frame(h, receipt + 1, timestamp)
              assert.closeTo((yield* Queue.take(written)).at, expected * 1e6, 1000)
            }
            yield* Scope.close(scope, Exit.void)
            assert.closeTo((yield* Queue.take(written)).at, 4100e6, 1000)
            yield* video.file
          }
        }).pipe(onTestClock))
    }
  }

  it.effect("propagates a writer failure before the recording scope closes", () =>
    Effect.gen(function*() {
      const failed = new VideoWriter.VideoWriterError({
        reason: new Reason.BackendFailure({ kind: "Rejected", method: "fake writer", hint: "encoder failed" })
      })
      const h = yield* sentHeaders().pipe(
        Effect.provideService(VideoWriter.VideoWriter, { write: () => Effect.fail(failed) })
      )
      yield* h.connection.declare(
        { _tag: "UserContext", context: h.connection.defaultContext },
        { _tag: "Downloads", behavior: { _tag: "Allow", directory: "/tmp" } }
      )
      const page = yield* h.page.control
      const video = yield* page.capability(Capability.Video, { size: { width: 800, height: 600 } })
      yield* frame(h, 52)
      const error = yield* Effect.flip(video.file)
      assert(Capability.isCapabilityError(error))
      assert.strictEqual(error.reason._tag, "BackendFailure")
    }).pipe(onTestClock))

  it.effect("shares video ownership and holds acknowledgements behind a blocked writer", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const started = yield* Deferred.make<void>()
        const unblock = yield* Deferred.make<void>()
        const h = yield* sentHeaders().pipe(Effect.provideService(VideoWriter.VideoWriter, {
          write: Effect.fnUntraced(
            function*(frames: Stream.Stream<VideoWriter.Frame>, target: VideoWriter.Destination) {
              yield* Deferred.succeed(started, undefined)
              yield* Deferred.await(unblock)
              yield* Stream.runDrain(frames)
              return target.path
            }
          )
        }))
        yield* h.connection.declare(
          { _tag: "UserContext", context: h.connection.defaultContext },
          { _tag: "Downloads", behavior: { _tag: "Allow", directory: "/tmp" } }
        )
        const page = yield* h.page.control
        const castScope = yield* Scope.make()
        const cast = yield* page.capability(Capability.Screencast).pipe(Scope.provide(castScope))
        yield* cast.frames.pipe(Stream.runDrain, Effect.forkIn(castScope))
        const videoScope = yield* Scope.make()
        const video = yield* page.capability(Capability.Video, { size: { width: 800, height: 600 } }).pipe(
          Scope.provide(videoScope)
        )
        yield* frame(h, 61)
        yield* Deferred.await(started)
        yield* drain
        yield* frame(h, 62)
        yield* drain
        yield* frame(h, 63)
        yield* TestClock.adjust("80 millis")
        yield* drain
        const acks = () =>
          h.commands.filter((c) => c.method === "Page.screencastFrameAck").map((c) => c.params?.sessionId)
        assert.deepStrictEqual(acks(), [], "the fast screencast cannot acknowledge the writer's waiting frame")
        yield* Deferred.succeed(unblock, undefined)
        yield* TestClock.adjust("120 millis")
        yield* drain
        assert.deepStrictEqual(acks(), [61, 62, 63])
        yield* Scope.close(castScope, Exit.void)
        assert.strictEqual(h.commands.filter((c) => c.method === "Page.stopScreencast").length, 0)
        yield* Scope.close(videoScope, Exit.void)
        yield* video.file
        assert.strictEqual(h.commands.filter((c) => c.method === "Page.startScreencast").length, 1)
        assert.strictEqual(h.commands.filter((c) => c.method === "Page.stopScreencast").length, 1)
      })
    ).pipe(onTestClock))

  it.effect("writes a viewport still when a recording closes before the screencast sent a frame", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const written: Array<VideoWriter.Frame> = []
        const h = yield* sentHeaders().pipe(Effect.provideService(VideoWriter.VideoWriter, {
          write: (frames, target) =>
            frames.pipe(Stream.runForEach((frame) => Effect.sync(() => written.push(frame))), Effect.as(target.path))
        }))
        yield* h.connection.declare(
          { _tag: "UserContext", context: h.connection.defaultContext },
          { _tag: "Downloads", behavior: { _tag: "Allow", directory: "/tmp" } }
        )
        const page = yield* h.page.control
        const scope = yield* Scope.make()
        const video = yield* page.capability(Capability.Video, { size: { width: 800, height: 600 } }).pipe(
          Scope.provide(scope)
        )
        yield* drain
        // No Page.screencastFrame arrives before the scope closes, as for a static page that doesn't repaint.
        const closing = yield* Effect.forkScoped(Scope.close(scope, Exit.void))
        yield* drain
        const still = yield* Queue.take(h.captures)
        assert.deepStrictEqual(still.params, { format: "jpeg", quality: 90, fromSurface: true })
        yield* h.browser.receive({ id: still.id, sessionId: still.sessionId, result: { data: "/9j/2Q==" } })
        yield* drain
        yield* Fiber.join(closing)
        assert.match(yield* video.file, /^\/tmp\/strider-.*\.webm$/)
        assert.isAbove(written.length, 0)
        assert.strictEqual(written[0]!.at, 0)
        assert.isTrue(written.every((frame) => frame.format === "jpeg"))
      })
    ).pipe(onTestClock))

  it.effect("writes the still, not a screencast frame that arrives while it is being taken", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const written: Array<VideoWriter.Frame> = []
        const h = yield* sentHeaders().pipe(Effect.provideService(VideoWriter.VideoWriter, {
          write: (frames, target) =>
            frames.pipe(Stream.runForEach((frame) => Effect.sync(() => written.push(frame))), Effect.as(target.path))
        }))
        yield* h.connection.declare(
          { _tag: "UserContext", context: h.connection.defaultContext },
          { _tag: "Downloads", behavior: { _tag: "Allow", directory: "/tmp" } }
        )
        const page = yield* h.page.control
        const scope = yield* Scope.make()
        const video = yield* page.capability(Capability.Video, { size: { width: 800, height: 600 } }).pipe(
          Scope.provide(scope)
        )
        yield* drain
        const closing = yield* Effect.forkScoped(Scope.close(scope, Exit.void))
        yield* drain
        const still = yield* Queue.take(h.captures)
        // Chromium's first frame can show the surface from before the page's first paint, and arrive first.
        yield* frame(h, 71)
        yield* drain
        assert.deepStrictEqual(
          h.commands.filter((c) => c.method === "Page.screencastFrameAck").map((c) => c.params?.sessionId),
          [71]
        )
        yield* h.browser.receive({ id: still.id, sessionId: still.sessionId, result: { data: "/9j//gAC/9k=" } })
        yield* drain
        yield* Fiber.join(closing)
        assert.match(yield* video.file, /^\/tmp\/strider-.*\.webm$/)
        assert.isAbove(written.length, 0)
        assert.deepStrictEqual(
          written.map((frame) => Array.from(frame.data)),
          written.map(() => [255, 216, 255, 254, 0, 2, 255, 217])
        )
      })
    ).pipe(onTestClock))

  it.effect("keeps the connection error when a frame arrives during the closing screenshot", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const h = yield* sentHeaders().pipe(Effect.provideService(VideoWriter.VideoWriter, {
          write: (frames, target) => Stream.runDrain(frames).pipe(Effect.as(target.path))
        }))
        yield* h.connection.declare(
          { _tag: "UserContext", context: h.connection.defaultContext },
          { _tag: "Downloads", behavior: { _tag: "Allow", directory: "/tmp" } }
        )
        const page = yield* h.page.control
        const scope = yield* Scope.make()
        const video = yield* page.capability(Capability.Video, { size: { width: 800, height: 600 } }).pipe(
          Scope.provide(scope)
        )
        yield* drain
        const closing = yield* Effect.forkScoped(Scope.close(scope, Exit.void))
        yield* drain
        yield* Queue.take(h.captures)
        yield* frame(h, 71)
        yield* drain
        assert.deepStrictEqual(
          h.commands.filter((c) => c.method === "Page.screencastFrameAck").map((c) => c.params?.sessionId),
          [71]
        )
        yield* h.browser.lose("video transport lost")
        yield* drain
        yield* Fiber.join(closing)
        const outcome = yield* Effect.exit(video.file)
        assert.isTrue(Exit.isFailure(outcome), "a lost connection must fail the recording even with a frame in hand")
        const error = yield* Effect.flip(outcome)
        assert(Capability.isCapabilityError(error))
        assert.strictEqual(error.reason._tag, "BackendFailure")
        assert.match(error.message, /video transport lost/)
      })
    ).pipe(onTestClock))

  it.effect("keeps the empty-recording error when the page closes during its first still", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const written: Array<VideoWriter.Frame> = []
        const h = yield* sentHeaders().pipe(Effect.provideService(VideoWriter.VideoWriter, {
          write: (frames, target) =>
            frames.pipe(Stream.runForEach((frame) => Effect.sync(() => written.push(frame))), Effect.as(target.path))
        }))
        yield* h.connection.declare(
          { _tag: "UserContext", context: h.connection.defaultContext },
          { _tag: "Downloads", behavior: { _tag: "Allow", directory: "/tmp" } }
        )
        const page = yield* h.page.control
        const scope = yield* Scope.make()
        const video = yield* page.capability(Capability.Video, { size: { width: 800, height: 600 } }).pipe(
          Scope.provide(scope)
        )
        yield* drain
        // No Page.screencastFrame arrives before the scope closes, as for a static page that doesn't repaint.
        const closing = yield* Effect.forkScoped(Scope.close(scope, Exit.void))
        yield* drain
        yield* Queue.take(h.captures)
        yield* h.browser.receive({
          method: "Target.detachedFromTarget",
          params: { sessionId: "S1", targetId: "76F3487A52CF4F79FE4AD28961E44D32" }
        })
        yield* drain
        yield* Fiber.join(closing)
        const error = yield* Effect.flip(video.file)
        assert.match(error.message, /ended before receiving a frame; no writer was started/)
        assert.strictEqual(written.length, 0)
      })
    ).pipe(onTestClock))

  it.effect("fails a frameless recording whose still never answers once the finish budget passes", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        let writes = 0
        const h = yield* sentHeaders().pipe(Effect.provideService(VideoWriter.VideoWriter, {
          write: (_frames, target) => Effect.sync(() => writes++).pipe(Effect.as(target.path))
        }))
        yield* h.connection.declare(
          { _tag: "UserContext", context: h.connection.defaultContext },
          { _tag: "Downloads", behavior: { _tag: "Allow", directory: "/tmp" } }
        )
        const page = yield* h.page.control
        const scope = yield* Scope.make()
        const video = yield* page.capability(Capability.Video, { size: { width: 800, height: 600 } }).pipe(
          Scope.provide(scope)
        )
        yield* drain
        const closing = yield* Effect.forkScoped(Scope.close(scope, Exit.void))
        yield* drain
        yield* Queue.take(h.captures)
        yield* TestClock.adjust("31 seconds")
        yield* drain
        yield* Fiber.join(closing)
        assert.strictEqual(writes, 0)
        const error = yield* Effect.flip(video.file)
        assert(Capability.isCapabilityError(error))
        assert.match(error.message, /before receiving a frame, and none arrived within 30s/)
      })
    ).pipe(onTestClock))

  for (const mode of ["empty", "started", "blocked", "failure", "blockedFailure", "connection"] as const) {
    it.effect(`settles video on ${mode.endsWith("Failure") || mode === "failure" ? `source failure (${mode})` : `session end (${mode})`} while its scope stays open`, () =>
      withProtocolScheduler((drain) =>
        Effect.gen(function*() {
          const started = yield* Deferred.make<void>()
          let writes = 0
          let released = false
          const h = yield* sentHeaders().pipe(Effect.provideService(VideoWriter.VideoWriter, {
            write: Effect.fnUntraced(
              function*(frames: Stream.Stream<VideoWriter.Frame>, destination: VideoWriter.Destination) {
                writes++
                yield* Deferred.succeed(started, undefined)
                return yield* (mode === "blocked"
                  ? Effect.never
                  : Stream.runDrain(frames).pipe(Effect.as(destination.path)))
                  .pipe(Effect.ensuring(Effect.sync(() => {
                    released = true
                  })))
              }
            )
          }))
          yield* h.connection.declare(
            { _tag: "UserContext", context: h.connection.defaultContext },
            { _tag: "Downloads", behavior: { _tag: "Allow", directory: "/tmp" } }
          )
          const page = yield* h.page.control
          const recordingScope = yield* Scope.make()
          const video = yield* page.capability(Capability.Video, { size: { width: 800, height: 600 } }).pipe(
            Scope.provide(recordingScope)
          )
          const file = yield* Effect.forkScoped(Effect.exit(video.file))
          if (mode !== "empty") {
            yield* frame(h, 71)
            yield* Deferred.await(started)
          }
          if (mode === "failure" || mode === "blockedFailure") {
            yield* h.browser.receive({
              method: "Page.screencastFrame",
              sessionId: "S1",
              params: {
                data: "!",
                sessionId: 72,
                metadata: {
                  offsetTop: 0,
                  pageScaleFactor: 1,
                  deviceWidth: 800,
                  deviceHeight: 600,
                  scrollOffsetX: 0,
                  scrollOffsetY: 0
                }
              }
            })
          } else if (mode === "connection") {
            yield* h.browser.lose("video transport lost")
          } else {
            yield* h.browser.receive({
              method: "Target.detachedFromTarget",
              params: {
                sessionId: "S1",
                targetId: "76F3487A52CF4F79FE4AD28961E44D32"
              }
            })
          }
          yield* drain
          if (mode === "blocked") {
            yield* TestClock.adjust("30 seconds")
            yield* drain
          }
          const settled = file.pollUnsafe() !== undefined
          if (!settled) {
            // Ensure even the pre-fix regression releases its fibers before asserting.
            yield* Fiber.interrupt(file)
          }
          const releasedAtFile = released
          const closing = yield* Effect.forkScoped(Scope.close(recordingScope, Exit.void))
          yield* drain
          yield* TestClock.adjust("30 seconds")
          yield* Fiber.join(closing)
          assert.isTrue(settled, "source termination must settle file without closing the caller scope")
          const outcome = yield* Fiber.join(file)
          if (mode === "started") {
            assert.isTrue(Exit.isSuccess(outcome))
          } else {
            const error = yield* Effect.flip(outcome)
            assert(Capability.isCapabilityError(error))
            assert.strictEqual(error.reason._tag, "BackendFailure")
            if ((mode === "failure" || mode === "blockedFailure") && error.reason._tag === "BackendFailure") {
              assert.strictEqual(error.reason.method, "Page.screencastFrame")
            }
            if (mode === "connection" && error.reason._tag === "BackendFailure") {
              assert.notStrictEqual(error.reason.method, "VideoWriter.write")
            }
            if (mode === "empty") {
              assert.strictEqual(writes, 0)
              assert.match(error.message, /no frame|before.*frame/i)
            }
          }
          if (mode !== "empty") {
            assert.isTrue(releasedAtFile, "the writer must release before file settles")
          }
        })
      ).pipe(onTestClock))
  }

  it.effect("bounds an unresponsive writer finish by the default budget read when video is acquired", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const started = yield* Deferred.make<void>()
        const h = yield* sentHeaders().pipe(Effect.provideService(VideoWriter.VideoWriter, {
          write: () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never))
        }))
        yield* h.connection.declare(
          { _tag: "UserContext", context: h.connection.defaultContext },
          { _tag: "Downloads", behavior: { _tag: "Allow", directory: "/tmp" } }
        )
        const page = yield* h.page.control
        const scope = yield* Scope.make()
        const video = yield* page.capability(Capability.Video, { size: { width: 800, height: 600 } }).pipe(
          Scope.provide(scope),
          Deadline.withDefaultBudget("2 seconds")
        )
        yield* frame(h, 53)
        yield* Deferred.await(started)
        const closing = yield* Effect.forkScoped(Scope.close(scope, Exit.void))
        yield* drain
        yield* TestClock.adjust("2 seconds")
        yield* Fiber.join(closing)
        const error = yield* Effect.flip(video.file)
        assert(Capability.isCapabilityError(error))
        assert.strictEqual(error.reason._tag, "BackendFailure")
        assert.match(error.message, /did not finish within 2s/)
      })
    ).pipe(onTestClock))
})

describe("Chromium screencast renderer readiness", () => {
  it.effect("acknowledges each shared frame once after every consumer takes it and replays it to an idle join", () =>
    Effect.gen(function*() {
      const h = yield* sentHeaders()
      const page = yield* h.page.control
      const fast = yield* page.capability(Capability.Screencast)
      const slow = yield* page.capability(Capability.Screencast)
      const reading = yield* Effect.forkScoped(fast.frames.pipe(Stream.take(1), Stream.runCollect))
      yield* h.browser.receive({
        method: "Page.screencastFrame",
        sessionId: "S1",
        params: {
          data: "/9j/2Q==",
          sessionId: 37,
          metadata: {
            offsetTop: 0,
            pageScaleFactor: 1,
            deviceWidth: 800,
            deviceHeight: 600,
            scrollOffsetX: 0,
            scrollOffsetY: 0
          }
        }
      })
      yield* Fiber.join(reading)
      yield* h.barrier
      assert.strictEqual(
        h.commands.filter((c) => c.method === "Page.screencastFrameAck").length,
        0,
        "a fast consumer must not acknowledge the slow consumer's frame"
      )
      yield* slow.frames.pipe(Stream.take(1), Stream.runDrain)
      yield* h.barrier
      assert.strictEqual(h.commands.filter((c) => c.method === "Page.screencastFrameAck").length, 1)
      const idle = yield* page.capability(Capability.Screencast)
      const cached = yield* idle.frames.pipe(Stream.take(1), Stream.runCollect)
      assert.strictEqual(cached.length, 1, "joining an idle session delivers its last image without a repaint")
      yield* h.barrier
      assert.strictEqual(
        h.commands.filter((c) => c.method === "Page.screencastFrameAck").length,
        1,
        "replaying a cached frame must not acknowledge it twice"
      )
    }).pipe(onTestClock))

  it.effect("holds start until one valid metrics reply, then acknowledges frames and stops normally", () =>
    Effect.gen(function*() {
      const h = yield* sentHeaders(true)
      const page = yield* h.page.control
      const closedFrames = yield* Effect.scoped(Effect.gen(function*() {
        const pending = yield* Effect.forkScoped(page.capability(Capability.Screencast))
        const first = yield* Queue.take(h.screenshotWork)
        assert.strictEqual(first.method, "Page.getLayoutMetrics")
        assert.strictEqual(h.commands.filter((c) => c.method === "Page.startScreencast").length, 0)
        yield* replyMetrics(h.browser, first)
        const acquired = yield* Fiber.join(pending)
        const collecting = yield* Effect.forkScoped(acquired.frames.pipe(Stream.take(1), Stream.runCollect))
        yield* h.browser.receive({
          method: "Page.screencastFrame",
          sessionId: "S1",
          params: {
            data: "/9j/2Q==",
            sessionId: 7,
            metadata: {
              offsetTop: 0,
              pageScaleFactor: 1,
              deviceWidth: 800,
              deviceHeight: 600,
              scrollOffsetX: 0,
              scrollOffsetY: 0
            }
          }
        })
        assert.strictEqual((yield* Fiber.join(collecting)).length, 1)
        return acquired.frames
      }))
      assert.deepStrictEqual(yield* Stream.runCollect(closedFrames), [], "caller scope closes the frame subscription")
      assert.strictEqual(h.commands.filter((c) => c.method === "Page.getLayoutMetrics").length, 1)
      assert.strictEqual(h.commands.filter((c) => c.method === "Page.startScreencast").length, 1)
      assert.deepStrictEqual(h.commands.find((c) => c.method === "Page.screencastFrameAck")?.params, { sessionId: 7 })
      assert.strictEqual(h.commands.filter((c) => c.method === "Page.stopScreencast").length, 1)
    }).pipe(onTestClock))

  it.effect("spends the same acquisition deadline on metrics and start", () =>
    Effect.gen(function*() {
      const h = yield* sentHeaders(true, true)
      const page = yield* h.page.control
      const pending = yield* Effect.forkScoped(Effect.exit(
        page.capability(Capability.Screencast).pipe(
          Deadline.within("1 second")
        )
      ))
      const first = yield* Queue.take(h.screenshotWork)
      assert.strictEqual(first.method, "Page.getLayoutMetrics")
      yield* TestClock.adjust("750 millis")
      yield* replyMetrics(h.browser, first)
      assert.strictEqual((yield* Queue.take(h.screenshotWork)).method, "Page.startScreencast")
      yield* TestClock.adjust("250 millis")
      const exit = yield* Fiber.join(pending)
      assert(Exit.isFailure(exit))
      const error = Exit.findErrorOption(exit)
      assert(Option.isSome(error) && Deadline.isTimeout(error.value))
      assert.strictEqual(error.value.phase, "dispatchedUnconfirmed")
    }).pipe(onTestClock))

  for (const terminal of ["interrupt", "timeout"] as const) {
    for (const replyAt of ["before scope close", "after scope close"] as const) {
      it.effect(`releases a late successful start after ${terminal}, reply ${replyAt}`, () =>
        Effect.gen(function*() {
          const h = yield* sentHeaders(false, true)
          const page = yield* h.page.control
          const scope = yield* Scope.make()
          const pending = yield* Effect.forkScoped(Effect.exit(
            page.capability(Capability.Screencast).pipe(
              Deadline.within("1 second"),
              Effect.provideService(Scope.Scope, scope)
            )
          ))
          assert.strictEqual((yield* Queue.take(h.screenshotWork)).method, "Page.getLayoutMetrics")
          const start = yield* Queue.take(h.screenshotWork)
          assert.strictEqual(start.method, "Page.startScreencast")
          assert.deepInclude(
            start.params,
            { format: "jpeg", quality: 90 },
            "frames are asked for at a quality text survives"
          )
          if (terminal === "interrupt") yield* Fiber.interrupt(pending)
          else {
            yield* TestClock.adjust("1 second")
            const exit = yield* Fiber.join(pending)
            const error = Exit.findErrorOption(exit)
            assert(Option.isSome(error) && Deadline.isTimeout(error.value))
            assert.strictEqual(error.value.phase, "dispatchedUnconfirmed")
          }
          if (replyAt === "after scope close") yield* Scope.close(scope, Exit.void)
          yield* h.browser.receive({ id: start.id, sessionId: start.sessionId, result: {} })
          yield* h.browser.delivered
          yield* TestClock.adjust("0 millis")
          if (replyAt === "before scope close") yield* Scope.close(scope, Exit.void)
          yield* TestClock.adjust("0 millis")
          assert.strictEqual(h.commands.filter((c) => c.method === "Page.stopScreencast").length, 2)
        }).pipe(onTestClock))
    }
  }

  it.effect("waits for stop confirmation when the acquisition deadline expired before scope closure", () =>
    Effect.gen(function*() {
      const h = yield* sentHeaders(false, false, true)
      const page = yield* h.page.control
      const scope = yield* Scope.make()
      yield* page.capability(Capability.Screencast).pipe(
        Deadline.within("1 second"),
        Effect.provideService(Scope.Scope, scope)
      )
      yield* TestClock.adjust("2 seconds")
      const closing = yield* Effect.forkScoped(Scope.close(scope, Exit.void))
      const stop = yield* Queue.take(h.stops)
      yield* TestClock.adjust("0 millis")
      assert.isUndefined(closing.pollUnsafe(), "cleanup must wait for the held stop reply")
      const deadline = h.stopDeadlines[0]!
      const now = (yield* BrowserClock.CurrentClock).now()
      assert(Option.isNone(deadline) || deadline.value > now, "cleanup command deadline must still be usable")
      yield* h.browser.receive({ id: stop.id, sessionId: stop.sessionId, result: {} })
      yield* Fiber.join(closing)
    }).pipe(onTestClock))

  it.effect("stops exactly once when interruption follows start reply delivery", () =>
    Effect.gen(function*() {
      const h = yield* sentHeaders(false, true)
      const page = yield* h.page.control
      const scope = yield* Scope.make()
      const pending = yield* Effect.forkScoped(
        page.capability(Capability.Screencast).pipe(
          Effect.provideService(Scope.Scope, scope)
        )
      )
      yield* Queue.take(h.screenshotWork)
      const start = yield* Queue.take(h.screenshotWork)
      yield* h.browser.receive({ id: start.id, sessionId: start.sessionId, result: {} })
      yield* h.browser.delivered
      yield* Fiber.interrupt(pending)
      yield* Scope.close(scope, Exit.void)
      yield* TestClock.adjust("0 millis")
      assert.strictEqual(h.commands.filter((c) => c.method === "Page.stopScreencast").length, 1)
    }).pipe(onTestClock))

  it.effect("does not add cleanup when an abandoned start is later rejected", () =>
    Effect.gen(function*() {
      const h = yield* sentHeaders(false, true)
      const page = yield* h.page.control
      const scope = yield* Scope.make()
      const pending = yield* Effect.forkScoped(
        page.capability(Capability.Screencast).pipe(
          Effect.provideService(Scope.Scope, scope)
        )
      )
      yield* Queue.take(h.screenshotWork)
      const start = yield* Queue.take(h.screenshotWork)
      yield* Fiber.interrupt(pending)
      yield* Scope.close(scope, Exit.void)
      assert.strictEqual(h.commands.filter((c) => c.method === "Page.stopScreencast").length, 1)
      yield* h.browser.receive({
        id: start.id,
        sessionId: start.sessionId,
        error: { code: -32000, message: "start rejected" }
      })
      yield* h.browser.delivered
      yield* TestClock.adjust("0 millis")
      assert.strictEqual(h.commands.filter((c) => c.method === "Page.stopScreencast").length, 1)
    }).pipe(onTestClock))

  it.effect("bounds unresponsive stop confirmation independently of acquisition", () =>
    Effect.gen(function*() {
      const h = yield* sentHeaders(false, false, true)
      const page = yield* h.page.control
      const scope = yield* Scope.make()
      yield* page.capability(Capability.Screencast).pipe(
        Deadline.within("1 second"),
        Effect.provideService(Scope.Scope, scope)
      )
      const closing = yield* Effect.forkScoped(Scope.close(scope, Exit.void))
      yield* Queue.take(h.stops)
      yield* TestClock.adjust("0 millis")
      assert.isUndefined(closing.pollUnsafe())
      yield* TestClock.adjust("1 second")
      yield* Fiber.join(closing)
      assert.strictEqual(h.commands.filter((c) => c.method === "Page.stopScreencast").length, 1)
    }).pipe(onTestClock))

  it.effect("closing the acquisition scope interrupts a pending metrics read before any start", () =>
    Effect.gen(function*() {
      const h = yield* sentHeaders(true)
      const page = yield* h.page.control
      const scope = yield* Scope.make()
      const acquiring = yield* Effect.forkScoped(
        page.capability(Capability.Screencast).pipe(Effect.provideService(Scope.Scope, scope))
      )
      const metrics = yield* Queue.take(h.screenshotWork)
      yield* Scope.close(scope, Exit.void)
      yield* TestClock.adjust("0 millis")
      const closedExit = acquiring.pollUnsafe()
      yield* replyMetrics(h.browser, metrics)
      yield* Fiber.await(acquiring)
      yield* TestClock.adjust("1 second")
      assert.isDefined(closedExit, "scope closure must interrupt acquisition without waiting for a metrics reply")
      assert(Exit.hasInterrupts(closedExit!))
      assert.strictEqual(h.commands.filter((c) => c.method === "Page.startScreencast").length, 0)
      assert.strictEqual(h.commands.filter((c) => c.method === "Page.stopScreencast").length, 0)
    }).pipe(onTestClock))

  it.effect("closing the acquisition scope cancels a blocked start write before cleanup can be overtaken", () =>
    Effect.gen(function*() {
      const h = yield* sentHeaders(false, false, false, false, true)
      const page = yield* h.page.control
      const scope = yield* Scope.make()
      const acquiring = yield* Effect.forkScoped(
        page.capability(Capability.Screencast).pipe(Effect.provideService(Scope.Scope, scope))
      )
      yield* Queue.take(h.screenshotWork)
      yield* Queue.take(h.startWrites)
      yield* Scope.close(scope, Exit.void)
      yield* TestClock.adjust("0 millis")
      const closedExit = acquiring.pollUnsafe()
      yield* TestClock.adjust("1 second")
      yield* Deferred.succeed(h.startWriteGate, undefined)
      yield* Fiber.await(acquiring)
      yield* TestClock.adjust("0 millis")
      assert.isDefined(closedExit, "scope closure must interrupt acquisition without waiting for the blocked write")
      assert(Exit.hasInterrupts(closedExit!))
      assert.strictEqual(
        h.commands.filter((c) => c.method === "Page.startScreencast").length,
        0,
        "a canceled write must not dispatch start after its cleanup"
      )
      assert.strictEqual(h.commands.filter((c) => c.method === "Page.stopScreencast").length, 1)
    }).pipe(onTestClock))

  it.effect("bounds a blocked stop write and lets a new acquisition proceed afterward", () =>
    Effect.gen(function*() {
      const h = yield* sentHeaders(false, false, false, true)
      const page = yield* h.page.control
      const first = yield* Scope.make()
      const second = yield* Scope.make()
      yield* page.capability(Capability.Screencast).pipe(Effect.provideService(Scope.Scope, first))
      yield* Queue.take(h.screenshotWork)
      yield* Queue.take(h.screenshotWork)
      const closing = yield* Effect.forkScoped(Scope.close(first, Exit.void))
      yield* Queue.take(h.stopWrites)
      const acquiring = yield* Effect.forkScoped(
        page.capability(Capability.Screencast).pipe(
          Effect.provideService(Scope.Scope, second)
        )
      )
      assert.strictEqual((yield* Queue.take(h.screenshotWork)).method, "Page.getLayoutMetrics")
      yield* TestClock.adjust("0 millis")
      const startsBeforeBudget = h.commands.filter((c) => c.method === "Page.startScreencast").length
      const earlyClose = closing.pollUnsafe()
      yield* TestClock.adjust("1 second")
      const boundedClose = closing.pollUnsafe()
      // Release the gate before asserting, so a regression cannot strand the test's closing fiber.
      yield* Deferred.succeed(h.stopWriteGate, undefined)
      yield* TestClock.adjust("0 millis")
      yield* Fiber.join(closing)
      yield* Fiber.join(acquiring)
      const stopsBeforeLastRelease = h.commands.filter((c) => c.method === "Page.stopScreencast").length
      yield* Scope.close(second, Exit.void)
      assert.isDefined(boundedClose, "the whole stop exchange, including its write, must be bounded")
      assert.strictEqual(startsBeforeBudget, 1, "a new start must wait for the previous stop exchange")
      assert.isUndefined(earlyClose)
      assert.strictEqual(stopsBeforeLastRelease, 0, "releasing the write gate cannot resurrect the canceled stop")
      assert.strictEqual(h.commands.filter((c) => c.method === "Page.stopScreencast").length, 1)
    }).pipe(onTestClock))

  it.effect("interrupts acquisition promptly while a stop write is blocked without retaining ownership", () =>
    Effect.gen(function*() {
      const h = yield* sentHeaders(false, false, false, true)
      const page = yield* h.page.control
      const first = yield* Scope.make()
      yield* page.capability(Capability.Screencast).pipe(Effect.provideService(Scope.Scope, first))
      yield* Queue.take(h.screenshotWork)
      yield* Queue.take(h.screenshotWork)
      const closing = yield* Effect.forkScoped(Scope.close(first, Exit.void))
      yield* Queue.take(h.stopWrites)
      const acquiring = yield* Effect.forkScoped(page.capability(Capability.Screencast))
      yield* Queue.take(h.screenshotWork)
      // This must finish before advancing time or releasing the blocked write.
      yield* Fiber.interrupt(acquiring)
      yield* TestClock.adjust("1 second")
      const boundedClose = closing.pollUnsafe()
      yield* Deferred.succeed(h.stopWriteGate, undefined)
      yield* Fiber.join(closing)
      yield* TestClock.adjust("1 second")
      assert.isDefined(boundedClose)
      assert.strictEqual(h.stopDeadlines.length, 1, "a canceled waiter never dispatched start and needs no later stop")
      assert.strictEqual(h.commands.filter((c) => c.method === "Page.startScreencast").length, 1)
    }).pipe(onTestClock))

  it.effect("waits for an in-flight stop confirmation before dispatching a newer start", () =>
    Effect.gen(function*() {
      const h = yield* sentHeaders(false, false, true)
      const page = yield* h.page.control
      const first = yield* Scope.make()
      const second = yield* Scope.make()
      yield* page.capability(Capability.Screencast).pipe(Effect.provideService(Scope.Scope, first))
      yield* Queue.take(h.screenshotWork)
      yield* Queue.take(h.screenshotWork)
      const closing = yield* Effect.forkScoped(Scope.close(first, Exit.void))
      const stop = yield* Queue.take(h.stops)
      const acquiring = yield* Effect.forkScoped(
        page.capability(Capability.Screencast).pipe(
          Effect.provideService(Scope.Scope, second)
        )
      )
      yield* Queue.take(h.screenshotWork)
      yield* TestClock.adjust("0 millis")
      assert.strictEqual(h.commands.filter((c) => c.method === "Page.startScreencast").length, 1)
      yield* h.browser.receive({ id: stop.id, sessionId: stop.sessionId, result: {} })
      yield* Fiber.join(closing)
      yield* Fiber.join(acquiring)
      const closingSecond = yield* Effect.forkScoped(Scope.close(second, Exit.void))
      const finalStop = yield* Queue.take(h.stops)
      yield* h.browser.receive({ id: finalStop.id, sessionId: finalStop.sessionId, result: {} })
      yield* Fiber.join(closingSecond)
      assert.strictEqual(h.commands.filter((c) => c.method === "Page.stopScreencast").length, 2)
    }).pipe(onTestClock))

  it.effect("releases an abandoned start with no reply without retaining a consumer count", () =>
    Effect.gen(function*() {
      const h = yield* sentHeaders(false, true)
      const page = yield* h.page.control
      const pending = yield* Effect.forkScoped(page.capability(Capability.Screencast))
      yield* Queue.take(h.screenshotWork)
      yield* Queue.take(h.screenshotWork)
      yield* Fiber.interrupt(pending)
      yield* TestClock.adjust("0 millis")
      assert.strictEqual(h.commands.filter((c) => c.method === "Page.stopScreencast").length, 1)
    }).pipe(onTestClock))

  it.effect("cleans a late successful start observed during an earlier unconfirmed cleanup exchange", () =>
    Effect.gen(function*() {
      const h = yield* sentHeaders(false, true, true)
      const page = yield* h.page.control
      const a = yield* Effect.forkScoped(page.capability(Capability.Screencast))
      yield* Queue.take(h.screenshotWork)
      const start = yield* Queue.take(h.screenshotWork)
      yield* Fiber.interrupt(a)
      const uncertainStop = yield* Queue.take(h.stops)
      yield* h.browser.receive({ id: start.id, sessionId: start.sessionId, result: {} })
      yield* h.browser.delivered
      yield* h.browser.receive({ id: uncertainStop.id, sessionId: uncertainStop.sessionId, result: {} })
      yield* h.browser.delivered
      yield* TestClock.adjust("0 millis")
      const stops = h.commands.filter((c) => c.method === "Page.stopScreencast")
      // Settle all held commands before asserting, including when this regresses to just one stop.
      for (const stop of stops.slice(1)) {
        yield* h.browser.receive({ id: stop.id, sessionId: stop.sessionId, result: {} })
      }
      yield* h.browser.delivered
      assert.strictEqual(stops.length, 2, "new success evidence during cleanup needs release after that exchange")
    }).pipe(onTestClock))

  it.effect("does not repeat cleanup of an unconfirmed start already covered by the last consumer's stop", () =>
    Effect.gen(function*() {
      const h = yield* sentHeaders(false, true)
      const page = yield* h.page.control
      const a = yield* Effect.forkScoped(page.capability(Capability.Screencast))
      yield* Queue.take(h.screenshotWork)
      yield* Queue.take(h.screenshotWork)
      const scope = yield* Scope.make()
      const b = yield* Effect.forkScoped(
        page.capability(Capability.Screencast).pipe(Effect.provideService(Scope.Scope, scope))
      )
      yield* Queue.take(h.screenshotWork)
      const start = yield* Queue.take(h.screenshotWork)
      yield* Fiber.interrupt(a)
      yield* h.browser.receive({ id: start.id, sessionId: start.sessionId, result: {} })
      yield* Fiber.join(b)
      yield* Scope.close(scope, Exit.void)
      yield* TestClock.adjust("0 millis")
      assert.strictEqual(h.commands.filter((c) => c.method === "Page.stopScreencast").length, 1)
    }).pipe(onTestClock))

  it.effect("drops an abandoned start on detach without scheduling further cleanup", () =>
    Effect.gen(function*() {
      const h = yield* sentHeaders(false, true)
      const page = yield* h.page.control
      const pending = yield* Effect.forkScoped(page.capability(Capability.Screencast))
      yield* Queue.take(h.screenshotWork)
      const start = yield* Queue.take(h.screenshotWork)
      yield* Fiber.interrupt(pending)
      yield* TestClock.adjust("0 millis")
      assert.strictEqual(h.commands.filter((c) => c.method === "Page.stopScreencast").length, 1)
      yield* h.browser.receive({
        method: "Target.detachedFromTarget",
        params: { sessionId: "S1", targetId: "76F3487A52CF4F79FE4AD28961E44D32" }
      })
      yield* h.browser.delivered
      yield* TestClock.adjust("0 millis")
      yield* h.browser.receive({ id: start.id, sessionId: start.sessionId, result: {} })
      yield* h.browser.delivered
      yield* TestClock.adjust("0 millis")
      assert.strictEqual(h.commands.filter((c) => c.method === "Page.stopScreencast").length, 1)
    }).pipe(onTestClock))

  for (const interruptAt of ["receipt", "consumed"] as const) {
    it.effect(`owns stop before interruption at start reply ${interruptAt}`, () =>
      Effect.gen(function*() {
        const h = yield* sentHeaders(false, true)
        const page = yield* h.page.control
        const scope = yield* Scope.make()
        let replies = 0
        let interrupt: () => void = () => {}
        const pending = yield* Effect.forkScoped(Effect.withFiber((fiber) => {
          interrupt = () => fiber.interruptUnsafe()
          return page.capability(Capability.Screencast).pipe(
            Effect.provideService(Scope.Scope, scope),
            Effect.provideService(ProtocolClient.ReplyReceived, () => {
              if (++replies === 2 && interruptAt === "receipt") interrupt()
            }),
            Effect.tap(() => interruptAt === "consumed" ? Effect.sync(interrupt) : Effect.void)
          )
        }))
        yield* Queue.take(h.screenshotWork)
        const start = yield* Queue.take(h.screenshotWork)
        yield* h.browser.receive({ id: start.id, sessionId: start.sessionId, result: {} })
        yield* Fiber.await(pending)
        yield* Scope.close(scope, Exit.void)
        yield* TestClock.adjust("0 millis")
        assert.strictEqual(
          h.commands.filter((c) => c.method === "Page.stopScreencast").length,
          interruptAt === "receipt" ? 2 : 1
        )
      }).pipe(onTestClock))
  }

  it.effect("retains the stream during another consumer's metrics read and releases it if that read fails", () =>
    Effect.gen(function*() {
      const h = yield* sentHeaders(true)
      const page = yield* h.page.control
      const first = yield* Scope.make()
      const second = yield* Scope.make()
      const a = yield* Effect.forkScoped(
        page.capability(Capability.Screencast).pipe(Effect.provideService(Scope.Scope, first))
      )
      yield* replyMetrics(h.browser, yield* Queue.take(h.screenshotWork))
      yield* Queue.take(h.screenshotWork)
      yield* Fiber.join(a)
      const b = yield* Effect.forkScoped(
        Effect.exit(page.capability(Capability.Screencast).pipe(Effect.provideService(Scope.Scope, second)))
      )
      const read = yield* Queue.take(h.screenshotWork)
      yield* Scope.close(first, Exit.void)
      const prematureStops = h.commands.filter((c) => c.method === "Page.stopScreencast").length
      yield* h.browser.receive({
        id: read.id,
        sessionId: read.sessionId,
        error: { code: -32000, message: "metrics rejected" }
      })
      assert(Exit.isFailure(yield* Fiber.join(b)))
      yield* Scope.close(second, Exit.void)
      yield* TestClock.adjust("0 millis")
      assert.strictEqual(prematureStops, 0)
      assert.strictEqual(h.commands.filter((c) => c.method === "Page.stopScreencast").length, 1)
    }).pipe(onTestClock))

  it.effect("preserves a live consumer when an overlapping pending start is rejected", () =>
    Effect.gen(function*() {
      const h = yield* sentHeaders(false, true)
      const page = yield* h.page.control
      const first = yield* Scope.make()
      const second = yield* Scope.make()
      const a = yield* Effect.forkScoped(
        page.capability(Capability.Screencast).pipe(Effect.provideService(Scope.Scope, first))
      )
      yield* Queue.take(h.screenshotWork)
      const startA = yield* Queue.take(h.screenshotWork)
      const b = yield* Effect.forkScoped(
        Effect.exit(page.capability(Capability.Screencast).pipe(Effect.provideService(Scope.Scope, second)))
      )
      yield* Queue.take(h.screenshotWork)
      const startB = yield* Queue.take(h.screenshotWork)
      yield* h.browser.receive({ id: startA.id, sessionId: startA.sessionId, result: {} })
      yield* Fiber.join(a)
      yield* h.browser.receive({
        id: startB.id,
        sessionId: startB.sessionId,
        error: { code: -32000, message: "rejected" }
      })
      assert(Exit.isFailure(yield* Fiber.join(b)))
      yield* Scope.close(second, Exit.void)
      assert.strictEqual(h.commands.filter((c) => c.method === "Page.stopScreencast").length, 0)
      yield* Scope.close(first, Exit.void)
      assert.strictEqual(h.commands.filter((c) => c.method === "Page.stopScreencast").length, 1)
    }).pipe(onTestClock))

  it.effect("requires a native start outcome before joining an abandoned start whose reply never arrived", () =>
    Effect.gen(function*() {
      const h = yield* sentHeaders(true, true)
      const page = yield* h.page.control
      const a = yield* Effect.forkScoped(page.capability(Capability.Screencast))
      yield* replyMetrics(h.browser, yield* Queue.take(h.screenshotWork))
      yield* Queue.take(h.screenshotWork)
      const scope = yield* Scope.make()
      const b = yield* Effect.forkScoped(
        page.capability(Capability.Screencast).pipe(Effect.provideService(Scope.Scope, scope))
      )
      const metrics = yield* Queue.take(h.screenshotWork)
      yield* Fiber.interrupt(a)
      yield* replyMetrics(h.browser, metrics)
      yield* h.browser.delivered
      yield* TestClock.adjust("0 millis")
      const starts = h.commands.filter((c) => c.method === "Page.startScreencast")
      if (starts.length > 1) {
        const start = starts[1]!
        yield* h.browser.receive({
          id: start.id,
          sessionId: start.sessionId,
          error: { code: -32000, message: "Screencast is already active" }
        })
      }
      yield* Fiber.join(b)
      yield* Scope.close(scope, Exit.void)
      assert.strictEqual(starts.length, 2, "an unconfirmed stream cannot be reused without native evidence")
      assert.strictEqual(h.commands.filter((c) => c.method === "Page.stopScreencast").length, 1)
    }).pipe(onTestClock))

  it.effect("requires a fresh start when an abandoned success predates an already dispatched stop", () =>
    Effect.gen(function*() {
      const h = yield* sentHeaders(true, true)
      const page = yield* h.page.control
      const a = yield* Effect.forkScoped(page.capability(Capability.Screencast))
      yield* replyMetrics(h.browser, yield* Queue.take(h.screenshotWork))
      const oldStart = yield* Queue.take(h.screenshotWork)
      yield* Fiber.interrupt(a)
      yield* TestClock.adjust("0 millis")
      assert.strictEqual(h.commands.filter((c) => c.method === "Page.stopScreencast").length, 1)
      const scope = yield* Scope.make()
      const b = yield* Effect.forkScoped(
        page.capability(Capability.Screencast).pipe(Effect.provideService(Scope.Scope, scope))
      )
      const metrics = yield* Queue.take(h.screenshotWork)
      yield* h.browser.receive({ id: oldStart.id, sessionId: oldStart.sessionId, result: {} })
      yield* h.browser.delivered
      yield* replyMetrics(h.browser, metrics)
      yield* h.browser.delivered
      yield* TestClock.adjust("0 millis")
      const starts = h.commands.filter((c) => c.method === "Page.startScreencast")
      if (starts.length > 1) {
        const fresh = starts[1]!
        yield* h.browser.receive({ id: fresh.id, sessionId: fresh.sessionId, result: {} })
      }
      yield* Fiber.join(b)
      assert.strictEqual(h.commands.filter((c) => c.method === "Page.stopScreencast").length, 1)
      yield* Scope.close(scope, Exit.void)
      assert.strictEqual(starts.length, 2, "a stop after the old start invalidates sharing its late success")
      assert.strictEqual(h.commands.filter((c) => c.method === "Page.stopScreencast").length, 2)
    }).pipe(onTestClock))

  it.effect("joins a confirmed session stream without sending another native start", () =>
    Effect.gen(function*() {
      const h = yield* sentHeaders()
      const page = yield* h.page.control
      const first = yield* Scope.make()
      const second = yield* Scope.make()
      yield* page.capability(Capability.Screencast).pipe(Effect.provideService(Scope.Scope, first))
      yield* page.capability(Capability.Screencast).pipe(Effect.provideService(Scope.Scope, second))
      yield* Scope.close(first, Exit.void)
      const earlyStops = h.commands.filter((c) => c.method === "Page.stopScreencast").length
      yield* Scope.close(second, Exit.void)
      assert.strictEqual(h.commands.filter((c) => c.method === "Page.startScreencast").length, 1)
      assert.strictEqual(earlyStops, 0)
      assert.strictEqual(h.commands.filter((c) => c.method === "Page.stopScreencast").length, 1)
    }).pipe(onTestClock))

  for (const previous of ["pending", "abandoned"] as const) {
    it.effect(`joins the native already-active stream of an earlier ${previous} start`, () =>
      Effect.gen(function*() {
        const h = yield* sentHeaders(false, true)
        const page = yield* h.page.control
        const first = yield* Scope.make()
        const second = yield* Scope.make()
        const a = yield* Effect.forkScoped(
          page.capability(Capability.Screencast).pipe(Effect.provideService(Scope.Scope, first))
        )
        yield* Queue.take(h.screenshotWork)
        const startA = yield* Queue.take(h.screenshotWork)
        const b = yield* Effect.forkScoped(
          page.capability(Capability.Screencast).pipe(Effect.provideService(Scope.Scope, second))
        )
        yield* Queue.take(h.screenshotWork)
        const startB = yield* Queue.take(h.screenshotWork)
        if (previous === "abandoned") yield* Fiber.interrupt(a)
        yield* h.browser.receive({
          id: startB.id,
          sessionId: startB.sessionId,
          error: { code: -32000, message: "Screencast is already active" }
        })
        yield* Fiber.join(b)
        yield* h.browser.receive({ id: startA.id, sessionId: startA.sessionId, result: {} })
        if (previous === "pending") yield* Fiber.join(a)
        yield* Scope.close(first, Exit.void)
        yield* TestClock.adjust("0 millis")
        const earlyStops = h.commands.filter((c) => c.method === "Page.stopScreencast").length
        yield* Scope.close(second, Exit.void)
        assert.strictEqual(earlyStops, 0)
        assert.strictEqual(h.commands.filter((c) => c.method === "Page.stopScreencast").length, 1)
      }).pipe(onTestClock))
  }

  it.effect("preserves already-active rejection when this session has no earlier owned start", () =>
    Effect.gen(function*() {
      const h = yield* sentHeaders(false, true)
      const page = yield* h.page.control
      const scope = yield* Scope.make()
      const acquiring = yield* Effect.forkScoped(
        Effect.exit(page.capability(Capability.Screencast).pipe(Effect.provideService(Scope.Scope, scope)))
      )
      yield* Queue.take(h.screenshotWork)
      const start = yield* Queue.take(h.screenshotWork)
      yield* h.browser.receive({
        id: start.id,
        sessionId: start.sessionId,
        error: { code: -32000, message: "Screencast is already active" }
      })
      const error = Exit.findErrorOption(yield* Fiber.join(acquiring))
      assert(Option.isSome(error) && Capability.isCapabilityError(error.value))
      assert.strictEqual(error.value.reason._tag, "BackendFailure")
      yield* Scope.close(scope, Exit.void)
      yield* TestClock.adjust("1 second")
      assert.strictEqual(h.commands.filter((c) => c.method === "Page.stopScreencast").length, 0)
    }).pipe(onTestClock))

  // Page.stopScreencast is parameterless and session-wide, so a stop for one acquisition also ends another's frames.
  it.effect("keeps a newer acquisition streaming when an abandoned start succeeds late", () =>
    Effect.gen(function*() {
      const h = yield* sentHeaders(false, true)
      const page = yield* h.page.control
      const abandoned = yield* Effect.forkScoped(page.capability(Capability.Screencast))
      assert.strictEqual((yield* Queue.take(h.screenshotWork)).method, "Page.getLayoutMetrics")
      const first = yield* Queue.take(h.screenshotWork)
      assert.strictEqual(first.method, "Page.startScreencast")
      yield* Fiber.interrupt(abandoned)
      yield* TestClock.adjust("0 millis")
      const beforeRetry = h.commands.filter((c) => c.method === "Page.stopScreencast").length
      assert.strictEqual(beforeRetry, 1, "abandonment cleans uncertainty before a future consumer exists")

      const scope = yield* Scope.make()
      const retry = yield* Effect.forkScoped(
        page.capability(Capability.Screencast).pipe(Effect.provideService(Scope.Scope, scope))
      )
      assert.strictEqual((yield* Queue.take(h.screenshotWork)).method, "Page.getLayoutMetrics")
      const second = yield* Queue.take(h.screenshotWork)
      assert.strictEqual(second.method, "Page.startScreencast")

      // Chromium replies in order: the abandoned start first, once the retry's start is already sent
      yield* h.browser.receive({ id: first.id, sessionId: first.sessionId, result: {} })
      yield* h.browser.receive({ id: second.id, sessionId: second.sessionId, result: {} })
      yield* h.browser.delivered
      yield* Fiber.join(retry)
      yield* TestClock.adjust("0 millis")
      assert.strictEqual(
        h.commands.filter((c) => c.method === "Page.stopScreencast").length,
        beforeRetry,
        "the retry's scope is open, so nothing may stop the session's screencast"
      )

      yield* Scope.close(scope, Exit.void)
      yield* TestClock.adjust("0 millis")
      assert.strictEqual(h.commands.filter((c) => c.method === "Page.stopScreencast").length, beforeRetry + 1)
    }).pipe(onTestClock))

  it.effect("keeps a second acquisition streaming when the first one's scope closes", () =>
    Effect.gen(function*() {
      const h = yield* sentHeaders()
      const page = yield* h.page.control
      const first = yield* Scope.make()
      const second = yield* Scope.make()
      yield* page.capability(Capability.Screencast).pipe(Effect.provideService(Scope.Scope, first))
      yield* page.capability(Capability.Screencast).pipe(Effect.provideService(Scope.Scope, second))
      yield* Scope.close(first, Exit.void)
      yield* TestClock.adjust("0 millis")
      assert.strictEqual(
        h.commands.filter((c) => c.method === "Page.stopScreencast").length,
        0,
        "the second scope is open, so nothing may stop the session's screencast"
      )
      yield* Scope.close(second, Exit.void)
      yield* TestClock.adjust("0 millis")
      assert.strictEqual(h.commands.filter((c) => c.method === "Page.stopScreencast").length, 1)
    }).pipe(onTestClock))

  it.effect("settles a dispatched start on session loss and closes its scope", () =>
    Effect.gen(function*() {
      const h = yield* sentHeaders(false, true)
      const page = yield* h.page.control
      const scope = yield* Scope.make()
      const pending = yield* Effect.forkScoped(Effect.exit(
        page.capability(Capability.Screencast).pipe(
          Deadline.within("1 second"),
          Effect.provideService(Scope.Scope, scope)
        )
      ))
      yield* Queue.take(h.screenshotWork)
      const start = yield* Queue.take(h.screenshotWork)
      assert.strictEqual(start.method, "Page.startScreencast")
      yield* h.browser.receive({
        method: "Target.detachedFromTarget",
        params: { sessionId: "S1", targetId: "76F3487A52CF4F79FE4AD28961E44D32" }
      })
      const error = Exit.findErrorOption(yield* Fiber.join(pending))
      assert(Option.isSome(error) && Capability.isCapabilityError(error.value))
      assert.strictEqual(error.value.reason._tag, "BackendFailure")
      yield* Scope.close(scope, Exit.void)
      yield* h.browser.receive({ id: start.id, sessionId: start.sessionId, result: {} })
      yield* h.browser.delivered
      yield* TestClock.adjust("0 millis")
      assert.strictEqual(h.commands.filter((c) => c.method === "Page.stopScreencast").length, 0)
    }).pipe(onTestClock))

  for (const terminal of ["reject", "malformed", "detach", "deadline", "interrupt"] as const) {
    it.effect(`prevents start after metrics ${terminal} and a late reply, closing the caller scope`, () =>
      Effect.gen(function*() {
        const h = yield* sentHeaders(true)
        const page = yield* h.page.control
        const scope = yield* Scope.make()
        const pending = yield* Effect.forkScoped(Effect.exit(
          page.capability(Capability.Screencast).pipe(
            Deadline.within("1 second"),
            Effect.provideService(Scope.Scope, scope)
          )
        ))
        const first = yield* Queue.take(h.screenshotWork)
        assert.strictEqual(first.method, "Page.getLayoutMetrics")
        if (terminal === "deadline") yield* TestClock.adjust("1 second")
        if (terminal === "interrupt") yield* Fiber.interrupt(pending)
        if (terminal === "detach") {
          yield* h.browser.receive({
            method: "Target.detachedFromTarget",
            params: { sessionId: "S1", targetId: "76F3487A52CF4F79FE4AD28961E44D32" }
          })
        }
        if (terminal === "reject") {
          yield* h.browser.receive({
            id: first.id,
            sessionId: first.sessionId,
            error: { code: -32000, message: "renderer metrics failed" }
          })
        }
        if (terminal === "malformed") yield* h.browser.receive({ id: first.id, sessionId: first.sessionId, result: {} })
        if (terminal !== "interrupt") {
          const exit = yield* Fiber.join(pending)
          assert(Exit.isFailure(exit))
          const error = Exit.findErrorOption(exit)
          assert(Option.isSome(error))
          if (terminal === "deadline") {
            assert(Deadline.isTimeout(error.value))
            assert.strictEqual(error.value.phase, "dispatchedUnconfirmed")
          } else {
            assert(Capability.isCapabilityError(error.value))
            assert.strictEqual(error.value.reason._tag, "BackendFailure")
            if (error.value.reason._tag === "BackendFailure") {
              assert.strictEqual(error.value.reason.method, terminal === "detach" ? "unknown" : "Page.getLayoutMetrics")
              assert.strictEqual(
                error.value.reason.kind,
                terminal === "malformed" ? "IncompatibleResponse" : "Rejected"
              )
            }
          }
        }
        yield* Scope.close(scope, Exit.void)
        yield* replyMetrics(h.browser, first)
        yield* h.browser.delivered
        yield* TestClock.adjust("0 millis")
        assert.strictEqual(h.commands.filter((c) => c.method === "Page.startScreencast").length, 0)
        assert.strictEqual(h.commands.filter((c) => c.method === "Page.stopScreencast").length, 0)
      }).pipe(onTestClock))
  }
})

describe("CDP owned Chromium shutdown", () => {
  for (
    const mode of [
      "order",
      "no reply",
      "disconnect before exit",
      "hung child",
      "signal exit",
      "interrupted caller",
      "expired deadline",
      "failed handshake",
      "attached"
    ] as const
  ) {
    it.effect(mode, () =>
      withProtocolScheduler((drain) =>
        Effect.gen(function*() {
          const browser = yield* makeBrowser
          const exited = yield* Deferred.make<void, string>()
          const closeSent = yield* Deferred.make<void>()
          const scope = yield* Scope.make()
          const commands: Array<string> = []
          let fallback = false
          yield* Scope.addFinalizer(
            scope,
            Effect.sync(() => {
              fallback = true
            })
          )
          yield* Effect.gen(function*() {
            while (true) {
              const command = yield* browser.next
              commands.push(command.method)
              if (command.method === "Browser.close") {
                assert.strictEqual(fallback, false)
                yield* Deferred.succeed(closeSent, undefined)
                // Deliberately never reply: process exit, not a response, ends shutdown.
                continue
              }
              if (mode === "failed handshake") {
                yield* browser.receive({ id: command.id, error: { code: -1, message: "handshake rejected" } })
                continue
              }
              const result = command.method === "Browser.getVersion"
                ? {
                  protocolVersion: "1.3",
                  product: "Chrome/155",
                  revision: "test",
                  userAgent: "HeadlessChrome",
                  jsVersion: "test"
                }
                : command.method === "Target.getBrowserContexts"
                ? { browserContextIds: [] }
                : {}
              yield* browser.receive({ id: command.id, result })
            }
          }).pipe(Effect.forkScoped)
          const options = {
            ownership: mode === "attached" ? "attached" as const : "launched" as const,
            sink: () => Effect.void,
            exited: Deferred.await(exited)
          }
          const acquisition = yield* Effect.exit(
            CdpAdapter.connect(browser.transport, options).pipe(Scope.provide(scope))
          )
          assert.strictEqual(Exit.isFailure(acquisition), mode === "failed handshake")
          if (mode === "attached" || mode === "failed handshake") {
            yield* Scope.close(scope, Exit.void)
            assert.strictEqual(commands.includes("Browser.close"), false)
            assert.strictEqual(fallback, true)
            return
          }
          assert(Exit.isSuccess(acquisition))
          let connectionLost = false
          yield* acquisition.value.closed.pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                connectionLost = true
              })
            ),
            Effect.forkScoped
          )
          const closing = yield* (mode === "interrupted caller"
            ? Effect.gen(function*() {
              yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
              return yield* Effect.never
            }).pipe(Effect.scoped, Effect.forkChild)
            : Scope.close(scope, Exit.void).pipe(
              mode === "expired deadline" ? Deadline.within("0 millis") : (self) => self,
              Effect.forkChild
            ))
          yield* drain
          const interrupted = mode === "interrupted caller"
            ? yield* Fiber.interrupt(closing).pipe(Effect.forkChild)
            : undefined
          // Drain all runnable protocol work without relying on a wall-clock delay.
          yield* drain
          assert.strictEqual(commands.includes("Browser.close"), true)
          yield* Deferred.await(closeSent)
          assert.strictEqual(connectionLost, false)
          if (mode === "disconnect before exit") {
            yield* browser.lose("closed before process exit")
            yield* drain
            assert.strictEqual(fallback, false)
          }
          if (mode === "hung child" || mode === "expired deadline") {
            yield* TestClock.adjust("4999 millis")
            assert.strictEqual(fallback, false)
            yield* TestClock.adjust("1 millis")
          } else if (mode === "signal exit") {
            yield* Deferred.fail(exited, "SIGTERM")
          } else {
            yield* Deferred.succeed(exited, undefined)
          }
          if (interrupted !== undefined) yield* Fiber.join(interrupted)
          else yield* Fiber.join(closing)
          yield* drain
          assert.strictEqual(connectionLost, true)
          assert.strictEqual(fallback, true)
        }).pipe(onTestClock)
      ))
  }
})

/**
 * A page whose init scripts the fake keeps as Chromium does: it carries out each command as it arrives, and holds
 * only the reply to the methods the test names, as when a reply comes after the deadline.
 * `replyClock` is what the protocol client's reply timers run on; left out, they run in real time.
 */
const initScriptPage = Effect.fnUntraced(function*(
  { browserContextId, replyClock }: {
    readonly browserContextId?: string
    readonly replyClock?: Clock.Clock
  } = {}
) {
  const browser = yield* makeBrowser
  const ready = yield* Deferred.make<void>()
  const live = new Map<string, string>()
  const holding = new Map<string, number>()
  const held = yield* Queue.unbounded<Effect.Effect<void>>()
  const rejected: Array<string> = []
  let nextIdentifier = 0
  const answer = (command: Sent): object => {
    if (command.method === "Page.addScriptToEvaluateOnNewDocument") {
      if (!declaredScript(command)) return { result: { identifier: `watch-${command.id}` } }
      const identifier = `script-${++nextIdentifier}`
      live.set(identifier, command.params?.source as string)
      return { result: { identifier } }
    }
    if (command.method === "Page.removeScriptToEvaluateOnNewDocument") {
      const identifier = command.params?.identifier as string
      if (live.delete(identifier)) return { result: {} }
      rejected.push(identifier)
      return { error: { code: -32000, message: "Script not found" } }
    }
    return {
      result: command.method === "Browser.getVersion"
        ? {
          protocolVersion: "1.3",
          product: "Chrome/155.0.8059.79",
          revision: "test",
          userAgent: "HeadlessChrome",
          jsVersion: "test"
        }
        : command.method === "Target.getBrowserContexts"
        ? { browserContextIds: browserContextId === undefined ? [] : [browserContextId] }
        : command.method === "Page.getFrameTree"
        ? {
          frameTree: {
            frame: { id: "T1", loaderId: "initial", url: "about:blank", securityOrigin: "://", mimeType: "text/html" }
          }
        }
        : command.method === "Page.getLayoutMetrics"
        ? metrics
        : command.method === "Runtime.evaluate"
        ? { result: { type: "undefined" } }
        : {}
    }
  }
  yield* Effect.gen(function*() {
    while (true) {
      const command = yield* browser.next
      const answered = answer(command)
      const reply = browser.receive({ id: command.id, sessionId: command.sessionId, ...answered })
      const holds = holding.get(command.method) ?? 0
      if (holds > 0) {
        if (holds === 1) holding.delete(command.method)
        else holding.set(command.method, holds - 1)
        yield* Queue.offer(held, reply)
        continue
      }
      yield* reply
    }
  }).pipe(Effect.forkScoped)
  const services = yield* Layer.build(BrowserImpl.layer((sink) =>
    CdpAdapter.connect(browser.transport, {
      ownership: "attached",
      replyClock,
      sink: Effect.fnUntraced(function*(fact) {
        yield* sink(fact)
        if (fact._tag === "PageReady") yield* Deferred.succeed(ready, undefined)
      })
    })
  ))
  yield* browser.receive({
    method: "Target.attachedToTarget",
    params: {
      sessionId: "S1",
      targetInfo: {
        targetId: "T1",
        type: "page",
        title: "",
        url: "about:blank",
        attached: true,
        browserContextId
      },
      waitingForDebugger: false
    }
  })
  yield* Deferred.await(ready)
  const service = Context.get(services, Browser.Browser)
  const observed = (yield* service.pages.waitFor((pages) => pages.length > 0))[0]!
  const page = yield* observed.control
  return {
    page,
    live,
    /** The identifiers whose removal was rejected because Chromium no longer had them. */
    rejected,
    /**
     * Holds the reply to one more command of this method; the returned effect waits for the next held reply, in the
     * order the commands arrived, and returns it.
     */
    hold: (method: string) =>
      Effect.sync(() => holding.set(method, (holding.get(method) ?? 0) + 1)).pipe(Effect.as(Queue.take(held)))
  }
})

describe("Chromium WebUI navigation diagnostics", () => {
  for (const preset of ["strict", "local"] as const) {
    it.effect(`reports only the WebUI host under ${preset}`, () =>
      Effect.gen(function*() {
        const { page } = yield* initScriptPage({ browserContextId: "non-default" })
        const url = "chrome://fixture:webui-password-marker@settings/?token=webui-query-marker#webui-fragment-marker"
        const error = yield* page.goto(url).pipe(Diagnostics.withPreset(preset), Effect.flip)
        assert(error._tag === "PageError" && error.reason._tag === "Unsupported", String(error))
        assert.strictEqual(error.reason.capability, "navigation to chrome://settings")
        assert.include(error.message, error.reason.capability)
        for (const marker of ["webui-password-marker", "webui-query-marker", "webui-fragment-marker"]) {
          assert.notInclude(error.message, marker)
        }
      }).pipe(onTestClock))
  }
})

describe("Chromium init-script writes cut short by a deadline", () => {
  // The browser's deadlines and the protocol client's reply timers both run on the test's clock, so no wait ends
  // until the case moves time, however long a reply takes.
  const onOneClock = <A, E, R>(self: Effect.Effect<A, E, R>) =>
    Effect.flatMap(
      Clock.Clock,
      (clock) => self.pipe(Effect.provideService(BrowserClock.CurrentClock, BrowserClock.fromClock(clock)))
    )
  const page = Effect.flatMap(Clock.Clock, (replyClock) => initScriptPage({ replyClock }))

  for (const mode of ["rollback", "handoff"] as const) {
    it.effect(`does not confirm a ${mode} while the release is still waiting for Chromium`, () =>
      Effect.gen(function*() {
        // The release's removal has to stay unanswered while the case moves past its timeout, so the client's reply
        // timers get a clock of their own, which never moves.
        const h = yield* initScriptPage({ replyClock: yield* TestClock.make() })
        const script = yield* h.page.addInitScript({ source: "self.first = true" }).pipe(
          Protocol.withCommandTimeout("500 millis")
        )
        const remove = yield* h.hold("Page.removeScriptToEvaluateOnNewDocument")
        let unconfirmed = false
        const releasing = yield* script.remove.pipe(
          Effect.provideService(Cleanup.Confirm, mode === "rollback"),
          Effect.provideService(Cleanup.Handoff, mode === "handoff"),
          Effect.provideService(Cleanup.Unconfirmed, () => {
            unconfirmed = true
          }),
          Effect.forkScoped
        )
        const reply = yield* remove
        yield* TestClock.adjust("600 millis")
        const returned = releasing.pollUnsafe() !== undefined
        const confirmed = returned && !unconfirmed
        yield* reply
        yield* Fiber.join(releasing)
        if (mode === "rollback") assert.isFalse(returned)
        else assert.isFalse(confirmed)
      }).pipe(onTestClock))
  }

  it.effect("removes both worlds' scripts even when Chromium holds the first removal and its repeat", () =>
    Effect.gen(function*() {
      const h = yield* page
      const first = yield* h.page.addInitScript({ source: "self.first = true" })
      const second = yield* h.page.addInitScript({ source: "self.second = true" }, { world: "isolated" })
      assert.strictEqual(h.live.size, 2)
      const held = yield* h.hold("Page.removeScriptToEvaluateOnNewDocument")
      const repeated = yield* h.hold("Page.removeScriptToEvaluateOnNewDocument")
      // Each caller stops waiting at its CommandTimeout, 50 ms; its write waits for the reply twice as long.
      const removingFirst = yield* Effect.forkScoped(first.remove)
      const removed = yield* held
      yield* TestClock.adjust("100 millis")
      yield* Fiber.join(removingFirst)
      const removingSecond = yield* Effect.forkScoped(second.remove)
      const reasked = yield* repeated
      yield* TestClock.adjust("100 millis")
      yield* Fiber.join(removingSecond)
      yield* removed
      yield* reasked
      yield* TestClock.adjust("0 millis")
      assert.deepStrictEqual([...h.live.keys()], [])
    }).pipe(Protocol.withCommandTimeout("50 millis"), onOneClock))

  it.effect("replaces a shared script while Chromium holds the removal of another world's", () =>
    Effect.gen(function*() {
      const h = yield* page
      const alone = yield* h.page.addInitScript({ source: "self.alone = true" }, { world: "isolated" })
      const shared = yield* h.page.addInitScript({ source: "self.removed = true" })
      yield* h.page.addInitScript({ source: "self.kept = true" })
      // The removal of the one alone, its repeat, and the removal of the shared script that was replaced
      const held = yield* h.hold("Page.removeScriptToEvaluateOnNewDocument")
      const repeated = yield* h.hold("Page.removeScriptToEvaluateOnNewDocument")
      const replaced = yield* h.hold("Page.removeScriptToEvaluateOnNewDocument")
      // Each caller stops waiting at its CommandTimeout, 50 ms. The first two held removals wait 100 ms each for their
      // replies. The third, of the replaced shared script, is sent once its write's 100 ms have passed, so it waits 50 ms.
      const removingAlone = yield* Effect.forkScoped(alone.remove)
      const removed = yield* held
      yield* TestClock.adjust("100 millis")
      yield* Fiber.join(removingAlone)
      const removingShared = yield* Effect.forkScoped(shared.remove)
      const reasked = yield* repeated
      yield* TestClock.adjust("100 millis")
      const removedReplaced = yield* replaced
      yield* TestClock.adjust("100 millis")
      yield* Fiber.join(removingShared)
      yield* removed
      yield* reasked
      yield* removedReplaced
      yield* TestClock.adjust("0 millis")
      const live = [...h.live.values()]
      assert.strictEqual(live.length, 1)
      assert.include(live[0], "self.kept")
      assert.notInclude(live[0], "self.removed")
    }).pipe(Protocol.withCommandTimeout("50 millis"), onOneClock))

  it.effect("keeps the next declaration working after a remove whose reply came after the deadline", () =>
    Effect.gen(function*() {
      const h = yield* page
      yield* h.page.addInitScript({ source: "self.first = true" })
      const remove = yield* h.hold("Page.removeScriptToEvaluateOnNewDocument")
      const replacing = yield* Effect.forkScoped(
        h.page.addInitScript({ source: "self.second = true" }).pipe(Deadline.within("1 second"), Effect.flip)
      )
      const reply = yield* remove
      yield* TestClock.adjust("1 second")
      assert(Deadline.isTimeout(yield* Fiber.join(replacing)))
      // Chromium has carried out the remove; only its reply comes after the deadline.
      yield* reply
      yield* TestClock.adjust("0 millis")
      const next = yield* Effect.exit(h.page.addInitScript({ source: "self.third = true" }))
      assert(Exit.isSuccess(next), `the next declaration failed: ${Exit.isFailure(next) ? String(next.cause) : ""}`)
      assert.deepStrictEqual(h.rejected, [], "a script was removed twice")
    }).pipe(onOneClock))

  // The replacing declaration's caller gives its commands 10 ms. It adds its script (script-2) before it removes the
  // one that one replaces (script-1), and that removal gets no reply in time, so the declaration fails. Its release
  // rewrites the scripts under the same caller's timeout: it asks for script-1's removal again, then adds the first
  // script anew and removes script-2. The case holds the replies to both removals of script-1 and moves time past
  // them; every other command is answered before time moves.
  it.effect("keeps the next declaration working after a remove whose reply also misses CommandTimeout", () =>
    Effect.gen(function*() {
      const h = yield* page
      yield* h.page.addInitScript({ source: "self.first = true" })
      const remove = yield* h.hold("Page.removeScriptToEvaluateOnNewDocument")
      const reask = yield* h.hold("Page.removeScriptToEvaluateOnNewDocument")
      const replacing = yield* Effect.forkScoped(
        h.page.addInitScript({ source: "self.second = true" }).pipe(
          Protocol.withCommandTimeout("10 millis"),
          Effect.exit
        )
      )
      const removed = yield* remove
      yield* TestClock.adjust("10 millis")
      const rejectedLate = yield* reask
      // The release's repeated removal of script-1 waits 20 ms, twice the caller's CommandTimeout
      yield* TestClock.adjust("20 millis")
      assert(Exit.isFailure(yield* Fiber.join(replacing)))
      // Chromium removed the script; its reply comes after the command wait ended.
      yield* removed
      yield* TestClock.adjust("0 millis")
      const next = yield* Effect.exit(h.page.addInitScript({ source: "self.third = true" }))
      assert(Exit.isSuccess(next), `the next declaration failed: ${Exit.isFailure(next) ? String(next.cause) : ""}`)
      // Chromium's rejection of the release's re-ask came after its command wait ended too, so the removal was still
      // unconfirmed; the next declaration asked once more, and that answer settled it.
      yield* rejectedLate
      yield* TestClock.adjust("0 millis")
      assert.deepStrictEqual(h.rejected, ["script-1", "script-1"], "the unanswered removal was not settled")
      yield* h.page.addInitScript({ source: "self.fourth = true" })
      assert.deepStrictEqual(h.rejected, ["script-1", "script-1"], "a settled removal was sent again")
    }).pipe(onOneClock))

  it.effect("removes on release the script an add whose reply came after the deadline installed", () =>
    Effect.gen(function*() {
      const h = yield* page
      const scope = yield* Scope.make()
      const add = yield* h.hold("Page.addScriptToEvaluateOnNewDocument")
      const adding = yield* Effect.forkScoped(
        h.page.addInitScript({ source: "self.cutShort = true" }).pipe(
          Deadline.within("1 second"),
          Scope.provide(scope),
          Effect.flip
        )
      )
      const reply = yield* add
      yield* TestClock.adjust("1 second")
      assert(Deadline.isTimeout(yield* Fiber.join(adding)))
      // Chromium has installed the script; only its reply comes after the deadline.
      yield* reply
      yield* TestClock.adjust("0 millis")
      yield* Scope.close(scope, Exit.void)
      // A later write on the target waits for any earlier one, so once it returns the record has settled.
      yield* h.page.addInitScript({ source: "self.later = true" })
      yield* TestClock.adjust("0 millis")
      const installed = [...h.live].filter(([, source]) => source.includes("self.cutShort"))
      assert.deepStrictEqual(installed, [], "the script the timed-out add installed is still in Chromium")
      assert.deepStrictEqual(h.rejected, [], "a script was removed twice")
    }).pipe(onOneClock))
})

describe("CDP WebSocket bridge", () => {
  const heldBridge = Effect.fnUntraced(
    function*(lookup: "listed" | "failed") {
      const browser = yield* makeBrowser
      const retired = yield* Deferred.make<string>()
      const outcome = yield* Deferred.make<string>()
      const received = yield* Deferred.make<string>()
      const bridgeScope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(bridgeScope, Exit.void))
      const bridge: Adapter.HostBridge = {
        name: "__striderWebSocketTest",
        token: "token",
        scope: bridgeScope,
        captured: () => Effect.void,
        receive: (realm) => {
          Deferred.doneUnsafe(received, Effect.succeed(realm))
          return true
        },
        ended: () => void Deferred.doneUnsafe(outcome, Effect.succeed("ended")),
        failed: () => void Deferred.doneUnsafe(outcome, Effect.succeed("failed"))
      }
      const ready = yield* Deferred.make<void>()
      yield* Effect.gen(function*() {
        while (true) {
          const command = yield* browser.next
          if (command.sessionId === "S1" && command.method === "Runtime.addBinding") {
            // The realm and a call through the binding arrive while the session's sync is still running, and
            // nothing arrives for the session after it
            yield* browser.receive({
              sessionId: "S1",
              method: "Runtime.executionContextCreated",
              params: {
                context: {
                  id: 1,
                  uniqueId: "context-1",
                  origin: "https://target.test",
                  name: "",
                  auxData: { frameId: "T1", isDefault: true, type: "default" }
                }
              }
            })
            yield* browser.receive({
              sessionId: "S1",
              method: "Runtime.bindingCalled",
              params: { name: bridge.name, payload: "{}", executionContextId: 1 }
            })
          }
          if (command.method === "Target.getTargets" && lookup === "failed") {
            yield* browser.receive({ id: command.id, error: { code: -32000, message: "Target lookup failed" } })
            continue
          }
          yield* browser.receive({
            id: command.id,
            sessionId: command.sessionId,
            result: command.method === "Browser.getVersion"
              ? {
                protocolVersion: "1.3",
                product: "Chrome/155.0.8059.79",
                revision: "test",
                userAgent: "HeadlessChrome",
                jsVersion: "test"
              }
              : command.method === "Target.getTargets"
              ? {
                targetInfos: [{ targetId: "T1", type: "page", title: "", url: "https://target.test/", attached: false }]
              }
              : command.method === "Target.getBrowserContexts"
              ? { browserContextIds: [] }
              : command.method === "Page.getFrameTree"
              ? {
                frameTree: {
                  frame: {
                    id: "T1",
                    loaderId: "initial",
                    url: "https://target.test/",
                    securityOrigin: "https://target.test",
                    mimeType: "text/html"
                  }
                }
              }
              : command.method === "Page.addScriptToEvaluateOnNewDocument"
              ? { identifier: `script-${command.id}` }
              : {}
          })
        }
      }).pipe(Effect.forkScoped)
      const adapter = yield* CdpAdapter.connect(browser.transport, {
        ownership: "launched",
        sink: (fact) =>
          fact._tag === "RealmRemoved"
            ? Deferred.succeed(retired, fact.realm).pipe(Effect.asVoid)
            : fact._tag === "PageReady" || fact._tag === "PageInitializationFailed"
            ? Deferred.succeed(ready, undefined).pipe(Effect.asVoid)
            : Effect.void
      })
      yield* adapter.declare(
        { _tag: "UserContext", context: adapter.defaultContext },
        {
          _tag: "InitScript",
          hostBridge: bridge,
          source: "",
          world: { _tag: "Main" },
          phase: "user",
          workers: false,
          timing: "beforeAuthorScript",
          after: []
        }
      )
      yield* browser.receive({
        method: "Target.attachedToTarget",
        params: {
          sessionId: "S1",
          targetInfo: { targetId: "T1", type: "page", title: "", url: "https://target.test/", attached: true },
          waitingForDebugger: false
        }
      })
      yield* Deferred.await(ready)
      const realm = yield* Deferred.await(received).pipe(Effect.timeoutOption("1 second"), TestClock.withLive)
      assert.isTrue(Option.isSome(realm), "the parked binding call must reach the bridge")
      // Detach retires the realm without executionContextDestroyed. The target outlives its session.
      yield* browser.receive({
        method: "Target.detachedFromTarget",
        params: { sessionId: "S1", targetId: "T1" }
      })
      assert.strictEqual(yield* Deferred.await(retired), Option.getOrThrow(realm))
      assert.strictEqual(yield* Deferred.await(outcome), "ended")
      yield* browser.lose("test complete")
    },
    Effect.scoped
  )

  it.effect("delivers a held binding call and ends its retired realm when the target stays listed", () =>
    heldBridge("listed"))

  it.effect("ends a retired realm even when the detached session's target lookup fails", () => heldBridge("failed"))

  it.effect(
    "holds host-bridge captures and binding calls until RealmAdded reaches the sink after a held document response",
    () =>
      withProtocolScheduler((drain) =>
        Effect.gen(function*() {
          const browser = yield* makeBrowser
          const bridgeScope = yield* Scope.make()
          yield* Effect.addFinalizer(() => Scope.close(bridgeScope, Exit.void))
          const deliveredRealms = new Set<string>()
          let fixtureRealm: string | undefined
          const timeline: Array<string> = []
          const payloads = yield* Queue.unbounded<Effect.Effect<string, Adapter.AdapterError>>()
          const bridge: Adapter.HostBridge = {
            name: "__striderWebSocketHeldDocTest",
            token: "token",
            scope: bridgeScope,
            captured: (realm) =>
              Effect.sync(() => {
                timeline.push(`captured:${deliveredRealms.has(realm) ? "after" : "before"}`)
              }),
            receive: (realm, payload) => {
              timeline.push(`receive:${deliveredRealms.has(realm) ? "after" : "before"}`)
              Queue.offerUnsafe(payloads, payload)
              return true
            },
            ended: () => {},
            failed: () => {}
          }
          const ready = yield* Deferred.make<void>()
          const send = (method: string, params: object) => browser.receive({ sessionId: "S1", method, params })
          yield* Effect.gen(function*() {
            while (true) {
              const command = yield* browser.next
              yield* browser.receive({
                id: command.id,
                sessionId: command.sessionId,
                result: command.method === "Browser.getVersion"
                  ? {
                    protocolVersion: "1.3",
                    product: "Chrome/155.0.8059.79",
                    revision: "test",
                    userAgent: "HeadlessChrome",
                    jsVersion: "test"
                  }
                  : command.method === "Target.getBrowserContexts"
                  ? { browserContextIds: [] }
                  : command.method === "Page.getFrameTree"
                  ? {
                    frameTree: {
                      frame: {
                        id: "T1",
                        loaderId: "initial",
                        url: "https://target.test/",
                        securityOrigin: "https://target.test",
                        mimeType: "text/html"
                      }
                    }
                  }
                  : command.method === "Page.addScriptToEvaluateOnNewDocument"
                  ? { identifier: `script-${command.id}` }
                  : {}
              })
            }
          }).pipe(Effect.forkScoped)
          const adapter = yield* CdpAdapter.connect(browser.transport, {
            ownership: "launched",
            sink: (fact) =>
              Effect.sync(() => {
                if (fact._tag === "RealmAdded") {
                  deliveredRealms.add(fact.realm)
                  if (fact.origin === "https://fixture.test") {
                    fixtureRealm = fact.realm
                    timeline.push("RealmAdded")
                  }
                }
                if (fact._tag === "PageReady" || fact._tag === "PageInitializationFailed") {
                  Deferred.doneUnsafe(ready, Effect.void)
                }
              })
          })
          yield* adapter.declare(
            { _tag: "UserContext", context: adapter.defaultContext },
            {
              _tag: "InitScript",
              hostBridge: bridge,
              source: "",
              world: { _tag: "Main" },
              phase: "user",
              workers: false,
              timing: "beforeAuthorScript",
              after: []
            }
          )
          yield* browser.receive({
            method: "Target.attachedToTarget",
            params: {
              sessionId: "S1",
              targetInfo: { targetId: "T1", type: "page", title: "", url: "https://target.test/", attached: true },
              waitingForDebugger: false
            }
          })
          yield* Deferred.await(ready)

          const fixtureUrl = "https://fixture.test/page"
          yield* send("Page.frameStartedNavigating", {
            frameId: "T1",
            url: fixtureUrl,
            loaderId: "L2",
            navigationType: "differentDocument"
          })
          yield* send("Network.requestWillBeSent", {
            requestId: "L2",
            loaderId: "L2",
            documentURL: fixtureUrl,
            request: {
              url: fixtureUrl,
              method: "GET",
              headers: { "User-Agent": "HeadlessChrome/155.0.0.0" },
              mixedContentType: "none",
              initialPriority: "VeryHigh",
              referrerPolicy: "strict-origin-when-cross-origin",
              isSameSite: true
            },
            timestamp: 100.1,
            wallTime: 1795492800.1,
            initiator: { type: "other" },
            redirectHasExtraInfo: false,
            type: "Document",
            frameId: "T1",
            hasUserGesture: false
          })
          yield* send("Network.responseReceived", {
            requestId: "L2",
            loaderId: "L2",
            timestamp: 100.11,
            type: "Document",
            response: {
              url: fixtureUrl,
              status: 200,
              statusText: "OK",
              headers: { "content-type": "text/html; charset=utf-8" },
              mimeType: "text/html",
              charset: "utf-8",
              connectionReused: true,
              connectionId: 1,
              remoteIPAddress: "127.0.0.1",
              remotePort: 443,
              fromDiskCache: false,
              fromServiceWorker: false,
              fromPrefetchCache: false,
              encodedDataLength: 100,
              protocol: "http/1.1",
              securityState: "secure"
            },
            hasExtraInfo: true,
            frameId: "T1"
          })
          yield* send("Page.frameNavigated", {
            frame: {
              id: "T1",
              loaderId: "L2",
              name: "",
              url: fixtureUrl,
              securityOrigin: "https://fixture.test",
              mimeType: "text/html"
            },
            type: "Navigation"
          })
          yield* send("Runtime.executionContextCreated", {
            context: {
              id: 3,
              uniqueId: "context-3",
              origin: "https://fixture.test",
              name: "",
              auxData: { frameId: "T1", isDefault: true, type: "default" }
            }
          })
          yield* send("Runtime.consoleAPICalled", {
            type: "debug",
            args: [
              { type: "string", value: "__striderWebSocketCapture:token" },
              { type: "object", objectId: "holder-3" }
            ],
            executionContextId: 3,
            timestamp: 100.12
          })
          const expectedPayloads = [
            JSON.stringify({ token: "token", sequence: 1, type: "ready", id: "" }),
            JSON.stringify({
              token: "token",
              sequence: 2,
              type: "socketCreated",
              id: "observed-1",
              url: "ws://127.0.0.1/ws"
            }),
            JSON.stringify({
              token: "token",
              sequence: 3,
              type: "socketMessage",
              id: "observed-1",
              direction: "page",
              message: { _tag: "Text", data: "ping" }
            }),
            JSON.stringify({ token: "token", sequence: 4, type: "socketClosed", id: "observed-1" })
          ]
          for (const payload of expectedPayloads) {
            yield* send("Runtime.bindingCalled", { name: bridge.name, payload, executionContextId: 3 })
          }
          yield* browser.delivered
          yield* drain
          assert.isUndefined(fixtureRealm, "RealmAdded must still be held before ExtraInfo arrives")
          assert.deepStrictEqual(
            [...timeline],
            [],
            "host bridge must not fire before RealmAdded has been delivered to the sink"
          )

          yield* send("Network.responseReceivedExtraInfo", {
            requestId: "L2",
            blockedCookies: [],
            headers: { "content-type": "text/html; charset=utf-8" },
            resourceIPAddressSpace: "Loopback",
            statusCode: 200,
            headersText: "HTTP/1.1 200 OK\r\ncontent-type: text/html; charset=utf-8\r\n\r\n",
            cookiePartitionKeyOpaque: false,
            exemptedCookies: []
          })
          yield* browser.delivered
          yield* drain
          assert.isDefined(fixtureRealm, "RealmAdded must reach the sink once ExtraInfo releases the hold")
          assert.strictEqual(
            timeline[0],
            "RealmAdded",
            "RealmAdded must reach the sink before any host-bridge callback"
          )
          assert.deepStrictEqual(
            timeline.filter((entry) => entry.startsWith("captured:")),
            ["captured:after"]
          )
          assert.deepStrictEqual(
            timeline.filter((entry) => entry.startsWith("receive:")),
            ["receive:after", "receive:after", "receive:after", "receive:after"]
          )
          const receivedPayloads: Array<string> = []
          for (const item of yield* Queue.clear(payloads)) {
            receivedPayloads.push(yield* item)
          }
          assert.deepStrictEqual(receivedPayloads, expectedPayloads)
          yield* browser.lose("test complete")
        }).pipe(Effect.scoped)
      )
  )

  const socketPage = Effect.gen(function*() {
    const browser = yield* makeBrowser
    const retired = yield* Deferred.make<void>()
    const ready = yield* Deferred.make<void>()
    const send = (method: string, params: object) => browser.receive({ sessionId: "S1", method, params })
    let bindingName: string | undefined
    let bridgeToken: string | undefined
    yield* Effect.gen(function*() {
      while (true) {
        const command = yield* browser.next
        if (command.method === "Runtime.enable" && command.sessionId === "S1") {
          yield* send("Runtime.executionContextCreated", {
            context: {
              id: 1,
              uniqueId: "main-1",
              origin: "http://127.0.0.1",
              name: "",
              auxData: { frameId: "T1", isDefault: true, type: "default" }
            }
          })
        }
        if (command.method === "Runtime.addBinding") {
          bindingName = (command.params as { name?: string } | undefined)?.name
        }
        if (command.method === "Page.addScriptToEvaluateOnNewDocument") {
          const source = (command.params as { source?: string } | undefined)?.source ?? ""
          const match = /__striderWebSocketCapture:([^"]+)/.exec(source)
          if (match !== null) bridgeToken = match[1]
        }
        const result = command.method === "Browser.getVersion"
          ? {
            protocolVersion: "1.3",
            product: "Chrome/155.0.8059.79",
            revision: "test",
            userAgent: "HeadlessChrome",
            jsVersion: "test"
          }
          : command.method === "Target.getBrowserContexts"
          ? { browserContextIds: [] }
          : command.method === "Page.getFrameTree"
          ? {
            frameTree: {
              frame: {
                id: "T1",
                loaderId: "initial",
                url: "http://127.0.0.1/initial",
                securityOrigin: "http://127.0.0.1",
                mimeType: "text/html"
              }
            }
          }
          : command.method === "Page.addScriptToEvaluateOnNewDocument"
          ? { identifier: `script-${command.id}` }
          : command.method === "Runtime.callFunctionOn" || command.method === "Runtime.evaluate"
          ? { result: { type: "object", objectId: "initial-holder" } }
          : {}
        yield* browser.receive({ id: command.id, sessionId: command.sessionId, result })
      }
    }).pipe(Effect.forkScoped)
    const services = yield* Layer.build(BrowserImpl.layer((sink) =>
      CdpAdapter.connect(browser.transport, {
        ownership: "launched",
        sink: Effect.fnUntraced(function*(fact) {
          yield* sink(fact)
          if (fact._tag === "RealmRemoved") yield* Deferred.succeed(retired, undefined)
          if (fact._tag === "PageReady") yield* Deferred.succeed(ready, undefined)
        })
      })
    ))
    yield* browser.receive({
      method: "Target.attachedToTarget",
      params: {
        sessionId: "S1",
        targetInfo: {
          targetId: "T1",
          type: "page",
          title: "",
          url: "http://127.0.0.1/initial",
          attached: true
        },
        waitingForDebugger: false
      }
    })
    yield* Deferred.await(ready)
    const service = Context.get(services, Browser.Browser)
    const observed = (yield* service.pages.waitFor((pages) => pages.length > 0))[0]!
    const page = yield* observed.control
    return { page, browser, send, retired, binding: () => ({ bindingName, bridgeToken }) }
  })

  for (const kind of ["route", "observation"] as const) {
    it.effect(`delivers the last WebSocket message to the ${kind} before the execution context is destroyed`, () =>
      withProtocolScheduler((drain) =>
        Effect.gen(function*() {
          const { page, browser, send, retired, binding } = yield* socketPage
          const messages: Array<string> = []
          const opened = yield* Deferred.make<void>()
          if (kind === "route") {
            yield* page.routeWebSocket("**", (socket) =>
              Effect.gen(function*() {
                yield* (yield* socket.events).pipe(
                  Stream.runForEach((event) =>
                    Effect.sync(() => {
                      if (event._tag === "Message" && event.message._tag === "Text") messages.push(event.message.data)
                    })
                  ),
                  Effect.forkScoped
                )
                const decision = yield* socket.open({})
                yield* Deferred.succeed(opened, undefined)
                return decision
              }), { implementation: "script" })
          } else {
            yield* page.observeWebSockets({ implementation: "script" })
          }
          const { bindingName, bridgeToken } = binding()
          assert.isDefined(bindingName)
          assert.isDefined(bridgeToken)
          const notify = (payload: object) =>
            send("Runtime.bindingCalled", {
              name: bindingName,
              executionContextId: 1,
              payload: JSON.stringify({ token: bridgeToken, id: "1", ...payload })
            })
          const url = "ws://127.0.0.1/ws"
          if (kind === "route") {
            yield* notify({ type: "create", url, protocols: [] })
            yield* Deferred.await(opened)
          } else {
            const watched = yield* NetworkConnection.next(page, { kind: "webSocket", observedBy: "script" })
            yield* notify({ type: "socketCreated", url })
            const socket = yield* watched
            yield* (yield* socket.frames).pipe(
              Stream.runForEach((frame) =>
                Effect.sync(() => {
                  if (frame.payload._tag === "Text") messages.push(frame.payload.text)
                })
              ),
              Effect.forkScoped
            )
          }
          yield* drain
          const message = (sequence: number, data: string) =>
            notify({
              type: kind === "route" ? "message" : "socketMessage",
              direction: "page",
              sequence,
              bytes: data.length,
              message: { _tag: "Text", data }
            })
          yield* message(1, "before")
          yield* browser.delivered
          yield* drain
          assert.deepStrictEqual(messages, ["before"])
          // No checkpoint between the last binding call and destruction of its execution context.
          yield* message(2, "last")
          yield* send("Runtime.executionContextDestroyed", {
            executionContextId: 1,
            executionContextUniqueId: "main-1"
          })
          yield* browser.delivered
          yield* drain
          assert.isTrue(Deferred.isDoneUnsafe(retired))
          assert.deepStrictEqual(messages, ["before", "last"])
          yield* browser.lose("test complete")
        }).pipe(Effect.scoped)
      ))
  }

  it.effect(
    "does not drop a script-observed WebSocket connection opened inline while a document response waits for ExtraInfo",
    () =>
      withProtocolScheduler((drain) =>
        Effect.gen(function*() {
          const { browser, page, send, binding } = yield* socketPage
          yield* page.observeWebSockets({ implementation: "script" })
          const { bindingName, bridgeToken } = binding()
          assert.isDefined(bindingName, "observeWebSockets must add its CDP binding")
          assert.isDefined(bridgeToken, "observeWebSockets must install its preload script")

          const watched = yield* NetworkConnection.next(page, { kind: "webSocket", observedBy: "script" })
          const waiting = yield* Effect.forkScoped(watched)
          const fixtureUrl = "http://127.0.0.1/fixture"
          yield* send("Page.frameStartedNavigating", {
            frameId: "T1",
            url: fixtureUrl,
            loaderId: "L2",
            navigationType: "differentDocument"
          })
          yield* send("Network.requestWillBeSent", {
            requestId: "L2",
            loaderId: "L2",
            documentURL: fixtureUrl,
            request: {
              url: fixtureUrl,
              method: "GET",
              headers: { "User-Agent": "HeadlessChrome/155.0.0.0" },
              mixedContentType: "none",
              initialPriority: "VeryHigh",
              referrerPolicy: "strict-origin-when-cross-origin",
              isSameSite: true
            },
            timestamp: 100.1,
            wallTime: 1795492800.1,
            initiator: { type: "other" },
            redirectHasExtraInfo: false,
            type: "Document",
            frameId: "T1",
            hasUserGesture: false
          })
          yield* send("Network.responseReceived", {
            requestId: "L2",
            loaderId: "L2",
            timestamp: 100.11,
            type: "Document",
            response: {
              url: fixtureUrl,
              status: 200,
              statusText: "OK",
              headers: { "content-type": "text/html; charset=utf-8" },
              mimeType: "text/html",
              charset: "utf-8",
              connectionReused: true,
              connectionId: 1,
              remoteIPAddress: "127.0.0.1",
              remotePort: 80,
              fromDiskCache: false,
              fromServiceWorker: false,
              fromPrefetchCache: false,
              encodedDataLength: 100,
              protocol: "http/1.1",
              securityState: "insecure"
            },
            hasExtraInfo: true,
            frameId: "T1"
          })
          yield* send("Page.frameNavigated", {
            frame: {
              id: "T1",
              loaderId: "L2",
              name: "",
              url: fixtureUrl,
              securityOrigin: "http://127.0.0.1",
              mimeType: "text/html"
            },
            type: "Navigation"
          })
          yield* send("Runtime.executionContextCreated", {
            context: {
              id: 3,
              uniqueId: "context-3",
              origin: "http://127.0.0.1",
              name: "",
              auxData: { frameId: "T1", isDefault: true, type: "default" }
            }
          })
          yield* send("Runtime.consoleAPICalled", {
            type: "debug",
            args: [
              { type: "string", value: `__striderWebSocketCapture:${bridgeToken}` },
              { type: "object", objectId: "holder-3" }
            ],
            executionContextId: 3,
            timestamp: 100.12
          })
          for (
            const payload of [
              { token: bridgeToken, sequence: 1, type: "ready", id: "" },
              { token: bridgeToken, sequence: 2, type: "socketCreated", id: "observed-1", url: "ws://127.0.0.1/ws" },
              { token: bridgeToken, sequence: 3, type: "socketOpened", id: "observed-1" },
              {
                token: bridgeToken,
                sequence: 4,
                type: "socketMessage",
                id: "observed-1",
                direction: "page",
                message: { _tag: "Text", data: "ping" }
              },
              {
                token: bridgeToken,
                sequence: 5,
                type: "socketMessage",
                id: "observed-1",
                direction: "server",
                message: { _tag: "Text", data: "pong" }
              },
              { token: bridgeToken, sequence: 6, type: "socketClosed", id: "observed-1" }
            ]
          ) {
            yield* send("Runtime.bindingCalled", {
              name: bindingName,
              payload: JSON.stringify(payload),
              executionContextId: 3
            })
          }
          yield* browser.delivered
          yield* drain
          yield* send("Network.responseReceivedExtraInfo", {
            requestId: "L2",
            blockedCookies: [],
            headers: { "content-type": "text/html; charset=utf-8" },
            resourceIPAddressSpace: "Loopback",
            statusCode: 200,
            headersText: "HTTP/1.1 200 OK\r\ncontent-type: text/html; charset=utf-8\r\n\r\n",
            cookiePartitionKeyOpaque: false,
            exemptedCookies: []
          })
          yield* browser.delivered
          yield* drain
          assert.isDefined(
            waiting.pollUnsafe(),
            "NetworkConnection.next must receive the script-observed WebSocket connection after ExtraInfo releases RealmAdded"
          )
          const socket = yield* Fiber.join(waiting)
          assert.strictEqual(socket.url, "ws://127.0.0.1/ws")
          assert.strictEqual(socket.observedBy, "script")
          assert.strictEqual((yield* socket.closed)._tag, "NetworkConnectionClosed")
          yield* browser.lose("test complete")
        }).pipe(Effect.scoped)
      )
  )

  it.effect(
    "delivers a burst of more than 64 binding calls parked during holdForDocument in FIFO order without overflowing",
    () =>
      withProtocolScheduler((drain) =>
        Effect.gen(function*() {
          const browser = yield* makeBrowser
          const bridgeScope = yield* Scope.make()
          yield* Effect.addFinalizer(() => Scope.close(bridgeScope, Exit.void))
          const deliveredRealms = new Set<string>()
          const timeline: Array<string> = []
          const receivedPayloads: Array<string> = []
          const failed: Array<string> = []
          const bridge: Adapter.HostBridge = {
            name: "__striderWebSocketBurstTest",
            token: "token",
            scope: bridgeScope,
            captured: (realm) =>
              Effect.sync(() => {
                timeline.push(`captured:${deliveredRealms.has(realm) ? "after" : "before"}`)
              }),
            receive: (realm, payload) => {
              timeline.push(`receive:${deliveredRealms.has(realm) ? "after" : "before"}`)
              if (Exit.isSuccess(Effect.runSyncExit(payload))) {
                receivedPayloads.push(Effect.runSync(payload))
              }
              return true
            },
            ended: () => {},
            failed: (realm) => {
              failed.push(realm)
            }
          }
          const ready = yield* Deferred.make<void>()
          const send = (method: string, params: object) => browser.receive({ sessionId: "S1", method, params })
          yield* Effect.gen(function*() {
            while (true) {
              const command = yield* browser.next
              yield* browser.receive({
                id: command.id,
                sessionId: command.sessionId,
                result: command.method === "Browser.getVersion"
                  ? {
                    protocolVersion: "1.3",
                    product: "Chrome/155.0.8059.79",
                    revision: "test",
                    userAgent: "HeadlessChrome",
                    jsVersion: "test"
                  }
                  : command.method === "Target.getBrowserContexts"
                  ? { browserContextIds: [] }
                  : command.method === "Page.getFrameTree"
                  ? {
                    frameTree: {
                      frame: {
                        id: "T1",
                        loaderId: "initial",
                        url: "https://target.test/",
                        securityOrigin: "https://target.test",
                        mimeType: "text/html"
                      }
                    }
                  }
                  : command.method === "Page.addScriptToEvaluateOnNewDocument"
                  ? { identifier: `script-${command.id}` }
                  : {}
              })
            }
          }).pipe(Effect.forkScoped)
          const adapter = yield* CdpAdapter.connect(browser.transport, {
            ownership: "launched",
            sink: (fact) =>
              Effect.sync(() => {
                if (fact._tag === "RealmAdded") {
                  deliveredRealms.add(fact.realm)
                  if (fact.origin === "https://burst.test") timeline.push("RealmAdded")
                }
                if (fact._tag === "PageReady" || fact._tag === "PageInitializationFailed") {
                  Deferred.doneUnsafe(ready, Effect.void)
                }
              })
          })
          yield* adapter.declare(
            { _tag: "UserContext", context: adapter.defaultContext },
            {
              _tag: "InitScript",
              hostBridge: bridge,
              source: "",
              world: { _tag: "Main" },
              phase: "user",
              workers: false,
              timing: "beforeAuthorScript",
              after: []
            }
          )
          yield* browser.receive({
            method: "Target.attachedToTarget",
            params: {
              sessionId: "S1",
              targetInfo: { targetId: "T1", type: "page", title: "", url: "https://target.test/", attached: true },
              waitingForDebugger: false
            }
          })
          yield* Deferred.await(ready)

          const url = "https://burst.test/page"
          yield* send("Page.frameStartedNavigating", {
            frameId: "T1",
            url,
            loaderId: "L2",
            navigationType: "differentDocument"
          })
          yield* send("Network.requestWillBeSent", {
            requestId: "L2",
            loaderId: "L2",
            documentURL: url,
            request: {
              url,
              method: "GET",
              headers: { "User-Agent": "HeadlessChrome/155.0.0.0" },
              mixedContentType: "none",
              initialPriority: "VeryHigh",
              referrerPolicy: "strict-origin-when-cross-origin",
              isSameSite: true
            },
            timestamp: 100.1,
            wallTime: 1795492800.1,
            initiator: { type: "other" },
            redirectHasExtraInfo: false,
            type: "Document",
            frameId: "T1",
            hasUserGesture: false
          })
          yield* send("Network.responseReceived", {
            requestId: "L2",
            loaderId: "L2",
            timestamp: 100.11,
            type: "Document",
            response: {
              url,
              status: 200,
              statusText: "OK",
              headers: { "content-type": "text/html; charset=utf-8" },
              mimeType: "text/html",
              charset: "utf-8",
              connectionReused: true,
              connectionId: 1,
              remoteIPAddress: "127.0.0.1",
              remotePort: 443,
              fromDiskCache: false,
              fromServiceWorker: false,
              fromPrefetchCache: false,
              encodedDataLength: 100,
              protocol: "http/1.1",
              securityState: "secure"
            },
            hasExtraInfo: true,
            frameId: "T1"
          })
          yield* send("Page.frameNavigated", {
            frame: {
              id: "T1",
              loaderId: "L2",
              name: "",
              url,
              securityOrigin: "https://burst.test",
              mimeType: "text/html"
            },
            type: "Navigation"
          })
          yield* send("Runtime.executionContextCreated", {
            context: {
              id: 3,
              uniqueId: "context-3",
              origin: "https://burst.test",
              name: "",
              auxData: { frameId: "T1", isDefault: true, type: "default" }
            }
          })
          yield* send("Runtime.consoleAPICalled", {
            type: "debug",
            args: [
              { type: "string", value: "__striderWebSocketCapture:token" },
              { type: "object", objectId: "holder-burst" }
            ],
            executionContextId: 3,
            timestamp: 100.12
          })
          const expected = Array.from({ length: 100 }, (_, i) => JSON.stringify({ seq: i + 1 }))
          for (const payload of expected) {
            yield* send("Runtime.bindingCalled", { name: bridge.name, payload, executionContextId: 3 })
          }
          yield* browser.delivered
          yield* drain
          assert.deepStrictEqual(timeline, [])
          assert.deepStrictEqual(failed, [])

          yield* send("Network.responseReceivedExtraInfo", {
            requestId: "L2",
            blockedCookies: [],
            headers: { "content-type": "text/html; charset=utf-8" },
            resourceIPAddressSpace: "Loopback",
            statusCode: 200,
            headersText: "HTTP/1.1 200 OK\r\ncontent-type: text/html; charset=utf-8\r\n\r\n",
            cookiePartitionKeyOpaque: false,
            exemptedCookies: []
          })
          yield* browser.delivered
          yield* drain
          assert.deepStrictEqual(failed, [], "a burst of 100 binding calls must fit within the 4096 parking bound")
          assert.strictEqual(timeline[0], "RealmAdded")
          assert.deepStrictEqual(
            timeline.filter((entry) => entry.startsWith("captured:")),
            ["captured:after"]
          )
          assert.deepStrictEqual(receivedPayloads, expected)
          yield* browser.lose("test complete")
        }).pipe(Effect.scoped)
      )
  )

  for (const closing of ["realm", "bridge"] as const) {
    const title = closing === "realm"
      ? "discards parked captures and binding calls and releases capture objects when a held realm is destroyed before ExtraInfo"
      : "discards parked calls and releases captures when ExtraInfo arrives during bridge removal"
    it.effect(title, () =>
      withProtocolScheduler((drain) =>
        Effect.gen(function*() {
          const browser = yield* makeBrowser
          const bridgeScope = yield* Scope.make()
          yield* Effect.addFinalizer(() => Scope.close(bridgeScope, Exit.void))
          const calls: Array<string> = []
          const consoleMessages: Array<string> = []
          const released: Array<string> = []
          const bridge: Adapter.HostBridge = {
            name: "__striderWebSocketDiscardTest",
            token: "token",
            scope: bridgeScope,
            captured: () => Effect.sync(() => void calls.push("captured")),
            receive: () => {
              calls.push("receive")
              return true
            },
            ended: () => void calls.push("ended"),
            failed: () => void calls.push("failed")
          }
          const ready = yield* Deferred.make<void>()
          const removing = yield* Deferred.make<void>()
          const reply = yield* Deferred.make<void>()
          const send = (method: string, params: object) => browser.receive({ sessionId: "S1", method, params })
          yield* Effect.gen(function*() {
            while (true) {
              const command = yield* browser.next
              if (closing === "bridge" && command.method === "Runtime.removeBinding") {
                yield* Deferred.succeed(removing, undefined)
                yield* Deferred.await(reply)
              }
              if (command.method === "Runtime.releaseObject") {
                const objectId = (command.params as { objectId?: string } | undefined)?.objectId
                if (objectId !== undefined) released.push(objectId)
              }
              yield* browser.receive({
                id: command.id,
                sessionId: command.sessionId,
                result: command.method === "Browser.getVersion"
                  ? {
                    protocolVersion: "1.3",
                    product: "Chrome/155.0.8059.79",
                    revision: "test",
                    userAgent: "HeadlessChrome",
                    jsVersion: "test"
                  }
                  : command.method === "Target.getBrowserContexts"
                  ? { browserContextIds: [] }
                  : command.method === "Page.getFrameTree"
                  ? {
                    frameTree: {
                      frame: {
                        id: "T1",
                        loaderId: "initial",
                        url: "https://target.test/",
                        securityOrigin: "https://target.test",
                        mimeType: "text/html"
                      }
                    }
                  }
                  : command.method === "Page.addScriptToEvaluateOnNewDocument"
                  ? { identifier: `script-${command.id}` }
                  : {}
              })
            }
          }).pipe(Effect.forkScoped)
          const adapter = yield* CdpAdapter.connect(browser.transport, {
            ownership: "launched",
            sink: (fact) => {
              if (fact._tag === "ConsoleMessage") consoleMessages.push(fact.message.text)
              return fact._tag === "PageReady" || fact._tag === "PageInitializationFailed"
                ? Deferred.succeed(ready, undefined).pipe(Effect.asVoid)
                : Effect.void
            }
          })
          yield* adapter.declare(
            { _tag: "UserContext", context: adapter.defaultContext },
            {
              _tag: "InitScript",
              hostBridge: bridge,
              source: "",
              world: { _tag: "Main" },
              phase: "user",
              workers: false,
              timing: "beforeAuthorScript",
              after: []
            }
          )
          yield* browser.receive({
            method: "Target.attachedToTarget",
            params: {
              sessionId: "S1",
              targetInfo: { targetId: "T1", type: "page", title: "", url: "https://target.test/", attached: true },
              waitingForDebugger: false
            }
          })
          yield* Deferred.await(ready)

          const url = "https://discard.test/page"
          yield* send("Page.frameStartedNavigating", {
            frameId: "T1",
            url,
            loaderId: "L2",
            navigationType: "differentDocument"
          })
          yield* send("Network.requestWillBeSent", {
            requestId: "L2",
            loaderId: "L2",
            documentURL: url,
            request: {
              url,
              method: "GET",
              headers: { "User-Agent": "HeadlessChrome/155.0.0.0" },
              mixedContentType: "none",
              initialPriority: "VeryHigh",
              referrerPolicy: "strict-origin-when-cross-origin",
              isSameSite: true
            },
            timestamp: 100.1,
            wallTime: 1795492800.1,
            initiator: { type: "other" },
            redirectHasExtraInfo: false,
            type: "Document",
            frameId: "T1",
            hasUserGesture: false
          })
          yield* send("Network.responseReceived", {
            requestId: "L2",
            loaderId: "L2",
            timestamp: 100.11,
            type: "Document",
            response: {
              url,
              status: 200,
              statusText: "OK",
              headers: { "content-type": "text/html; charset=utf-8" },
              mimeType: "text/html",
              charset: "utf-8",
              connectionReused: true,
              connectionId: 1,
              remoteIPAddress: "127.0.0.1",
              remotePort: 443,
              fromDiskCache: false,
              fromServiceWorker: false,
              fromPrefetchCache: false,
              encodedDataLength: 100,
              protocol: "http/1.1",
              securityState: "secure"
            },
            hasExtraInfo: true,
            frameId: "T1"
          })
          yield* send("Page.frameNavigated", {
            frame: {
              id: "T1",
              loaderId: "L2",
              name: "",
              url,
              securityOrigin: "https://discard.test",
              mimeType: "text/html"
            },
            type: "Navigation"
          })
          yield* send("Runtime.executionContextCreated", {
            context: {
              id: 3,
              uniqueId: "context-3",
              origin: "https://discard.test",
              name: "",
              auxData: { frameId: "T1", isDefault: true, type: "default" }
            }
          })
          const capture = (objectId: string) =>
            send("Runtime.consoleAPICalled", {
              type: "debug",
              args: [
                { type: "string", value: "__striderWebSocketCapture:token" },
                { type: "object", objectId }
              ],
              executionContextId: 3,
              timestamp: 100.12
            })
          yield* capture("holder-discard")
          yield* send("Runtime.bindingCalled", { name: bridge.name, payload: "one", executionContextId: 3 })
          yield* send("Runtime.bindingCalled", { name: bridge.name, payload: "two", executionContextId: 3 })
          yield* browser.delivered
          yield* drain
          if (closing === "realm") {
            yield* send("Runtime.executionContextDestroyed", {
              executionContextId: 3,
              executionContextUniqueId: "context-3"
            })
            yield* browser.delivered
            yield* drain
            assert.deepStrictEqual(released, ["holder-discard"])
          } else {
            yield* Scope.close(bridgeScope, Exit.void).pipe(Effect.forkChild)
            yield* Deferred.await(removing)
            yield* capture("holder-in-flight")
            yield* send("Runtime.consoleAPICalled", {
              type: "debug",
              args: [{ type: "string", value: "ordinary message" }],
              executionContextId: 3,
              timestamp: 100.13
            })
          }
          yield* send("Network.responseReceivedExtraInfo", {
            requestId: "L2",
            blockedCookies: [],
            headers: { "content-type": "text/html; charset=utf-8" },
            resourceIPAddressSpace: "Loopback",
            statusCode: 200,
            headersText: "HTTP/1.1 200 OK\r\ncontent-type: text/html; charset=utf-8\r\n\r\n",
            cookiePartitionKeyOpaque: false,
            exemptedCookies: []
          })
          yield* browser.delivered
          yield* drain
          yield* Deferred.succeed(reply, undefined)
          yield* drain
          assert.deepStrictEqual(calls, [])
          assert.deepStrictEqual(
            released.sort(),
            closing === "realm" ? ["holder-discard"] : ["holder-discard", "holder-in-flight"]
          )
          assert.deepStrictEqual(consoleMessages, closing === "realm" ? [] : ["ordinary message"])
          yield* browser.lose("test complete")
        }).pipe(Effect.scoped)
      ))
  }
})

describe("CDP context publication", () => {
  const lateCreation = Effect.fnUntraced(
    function*(refuseDisposal: boolean, stallDisposalWrite = false, stallRelease = false) {
      const wire = yield* makeBrowser
      const queued = yield* Deferred.make<void>()
      const deliver = yield* Deferred.make<void>()
      const finished = yield* Deferred.make<void>()
      const releasing = yield* Deferred.make<void>()
      const resumeRelease = yield* Deferred.make<void>()
      const disposalWriting = yield* Deferred.make<void>()
      const resumeDisposalWrite = yield* Deferred.make<void>()
      let initializationFailure: Adapter.AdapterError | Deadline.Timeout | undefined
      const sent: Array<string> = []
      let createdId: Adapter.Fact & { readonly _tag: "UserContextAdded" } | undefined
      yield* Effect.gen(function*() {
        while (true) {
          const command = yield* wire.next
          sent.push(command.method)
          // The new context's initialization fails
          if (
            command.method === "Browser.setDownloadBehavior" &&
            (command.params as { browserContextId?: string } | undefined)?.browserContextId === "late-context"
          ) {
            yield* wire.receive({ id: command.id, error: { code: -32000, message: "refused in the test" } })
            continue
          }
          if (refuseDisposal && command.method === "Target.disposeBrowserContext") {
            yield* wire.receive({ id: command.id, error: { code: -32000, message: "refused in the test" } })
            continue
          }
          yield* wire.receive({
            id: command.id,
            sessionId: command.sessionId,
            result: command.method === "Browser.getVersion"
              ? {
                protocolVersion: "1.3",
                product: "Chrome/155.0.8059.79",
                revision: "test",
                userAgent: "HeadlessChrome",
                jsVersion: "test"
              }
              : command.method === "Target.getBrowserContexts"
              ? { browserContextIds: [] }
              : command.method === "Target.createBrowserContext"
              ? { browserContextId: "late-context" }
              : {}
          })
        }
      }).pipe(Effect.forkScoped)
      const services = yield* Layer.build(BrowserImpl.layer((sink) =>
        CdpAdapter.connect({
          ...wire.transport,
          send: (message) => {
            const command = JSON.parse(message) as Sent
            return stallDisposalWrite && command.method === "Target.disposeBrowserContext"
              ? Deferred.succeed(disposalWriting, undefined).pipe(
                Effect.andThen(Deferred.await(resumeDisposalWrite)),
                Effect.andThen(wire.transport.send(message))
              )
              : wire.transport.send(message)
          }
        }, {
          ownership: "attached",
          sink: Effect.fnUntraced(function*(fact) {
            if (fact._tag === "UserContextAdded" && fact.created) {
              createdId = fact
              // Hold delivery in the fold worker across the caller's deadline.
              yield* Deferred.succeed(queued, undefined)
              yield* Deferred.await(deliver)
            }
            if (stallRelease && fact._tag === "UserContextReleased") {
              yield* Deferred.succeed(releasing, undefined)
              yield* Deferred.await(resumeRelease)
            }
            yield* sink(fact)
          })
        }).pipe(Effect.map((adapter) => ({
          ...adapter,
          createUserContext: (options: Adapter.UserContextOptions) =>
            adapter.createUserContext(options).pipe(
              Effect.tapError((error) =>
                Effect.sync(() => {
                  initializationFailure = error
                })
              ),
              Effect.ensuring(Deferred.succeed(finished, undefined))
            )
        })))
      ))
      const browser = Context.get(services, Browser.Browser)
      const creating = yield* browser.newContext().pipe(
        Deadline.within("100 millis"),
        Effect.exit,
        Effect.forkChild({ startImmediately: true })
      )
      yield* Deferred.await(queued)
      yield* TestClock.adjust("100 millis")
      assert.isTrue(Exit.isFailure(yield* Fiber.join(creating)))
      assert.strictEqual((yield* browser.contexts).length, 1)
      yield* Deferred.succeed(deliver, undefined)
      if (stallRelease) {
        yield* Deferred.await(releasing)
        yield* TestClock.adjust("5 seconds")
        const endedWithinBudget = yield* Deferred.isDone(finished)
        yield* Deferred.succeed(resumeRelease, undefined)
        yield* Deferred.await(finished)
        assert.isTrue(endedWithinBudget, "release notification must not extend rollback beyond its budget")
      }
      if (stallDisposalWrite) {
        yield* Deferred.await(disposalWriting)
        yield* TestClock.adjust("5 seconds")
        const endedWithinBudget = yield* Deferred.isDone(finished)
        // Drain even a failing implementation so the regression never leaves an uninterruptible writer behind.
        yield* Deferred.succeed(resumeDisposalWrite, undefined)
        yield* Deferred.await(finished)
        assert.isTrue(endedWithinBudget, "rollback must stop waiting for a transport write at its five-second budget")
      }
      // Its initialization fails, and the creation removes the context under a budget of its own
      yield* Deferred.await(finished)
      assert.isDefined(initializationFailure, "CDP initialization must fail after the expired deadline")
      assert.isDefined(createdId)
      if (!stallDisposalWrite) assert.include(sent, "Target.disposeBrowserContext")
      // A refused removal's release is delivered in the connection's scope, after the creation ends
      const listed = refuseDisposal
        ? yield* browser.contexts.waitFor((list) => list.length === 2)
        : yield* browser.contexts
      return { listed, context: createdId!.context }
    },
    onTestClock
  )

  it.effect("bounds rollback when release fact delivery stalls", () => lateCreation(true, false, true))

  it.effect("bounds rollback when its disposal transport write stalls", () => lateCreation(false, true))

  it.effect("removes a context whose fact arrives after caller timeout and whose initialization fails", () =>
    Effect.gen(function*() {
      const { listed } = yield* lateCreation(false)
      assert.strictEqual(listed.length, 1, "the failed creation's context is removed")
    }))

  it.effect("lists that context as observed when the browser refuses its removal", () =>
    Effect.gen(function*() {
      const { listed, context } = yield* lateCreation(true)
      assert.strictEqual(listed.length, 2, "the late context must not stay hidden")
      assert.strictEqual(listed[1]!.id, context)
      assert.isFalse("newPage" in listed[1]!)
    }))
})

describe("CDP navigation of a tab attached while it loads", () => {
  // Chromium 155's order on a tab opened just before attaching: its startup navigation starts before the frame
  // tree is read, so the adapter never sees it start, and commits after the next navigation has started
  it.effect("does not supersede a later navigation when an earlier one it never saw start commits", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const browser = yield* makeBrowser
        const heldTree = yield* Deferred.make<Sent>()
        const heldNavigate = yield* Deferred.make<Sent>()
        const ready = yield* Deferred.make<Extract<Adapter.Fact, { _tag: "PageReady" }>["page"]>()
        const facts: Array<Adapter.Fact> = []
        const reply = (command: Sent, result: object = {}) =>
          browser.receive({ id: command.id, sessionId: command.sessionId, result })
        const startup = "http://127.0.0.1/fixture?html=Second"
        const edit = "http://127.0.0.1/fixture?html=Edit"
        const frame = (loaderId: string, url: string) => ({
          id: "T1",
          loaderId,
          url,
          securityOrigin: url === "" ? "://" : "http://127.0.0.1",
          mimeType: "text/html"
        })
        yield* Effect.gen(function*() {
          while (true) {
            const command = yield* browser.next
            if (command.method === "Page.getFrameTree" && command.sessionId === "S1") {
              yield* Deferred.succeed(heldTree, command)
              continue
            }
            if (command.method === "Page.navigate") {
              yield* Deferred.succeed(heldNavigate, command)
              continue
            }
            const result = command.method === "Browser.getVersion"
              ? {
                protocolVersion: "1.3",
                product: "Chrome/155.0.8059.79",
                revision: "test",
                userAgent: "HeadlessChrome",
                jsVersion: "test"
              }
              : command.method === "Target.getBrowserContexts"
              ? { browserContextIds: [] }
              : {}
            yield* reply(command, result)
          }
        }).pipe(Effect.forkScoped)
        const adapter = yield* CdpAdapter.connect(browser.transport, {
          ownership: "attached",
          sink: (fact) =>
            Effect.suspend(() => {
              facts.push(fact)
              return fact._tag === "PageReady" ? Deferred.succeed(ready, fact.page).pipe(Effect.asVoid) : Effect.void
            })
        })
        yield* browser.receive({
          method: "Target.attachedToTarget",
          params: {
            sessionId: "S1",
            targetInfo: { targetId: "T1", type: "page", title: "", url: startup, attached: true },
            waitingForDebugger: false
          }
        })
        const tree = yield* Deferred.await(heldTree)
        // The startup navigation starts before the frame tree's reply, so the adapter doesn't know the frame yet
        yield* browser.receive({
          method: "Page.frameStartedNavigating",
          sessionId: "S1",
          params: { frameId: "T1", url: startup, loaderId: "STARTUP", navigationType: "differentDocument" }
        })
        yield* drain
        yield* reply(tree, { frameTree: { frame: frame("INITIAL", "") } })
        const page = yield* Deferred.await(ready)
        const going = yield* adapter.navigate(page, edit, { referrer: Option.none(), referrerPolicy: Option.none() })
          .pipe(Effect.forkScoped)
        const navigate = yield* Deferred.await(heldNavigate)
        yield* browser.receive({
          method: "Page.frameStartedNavigating",
          sessionId: "S1",
          params: { frameId: "T1", url: edit, loaderId: "EDIT", navigationType: "differentDocument" }
        })
        // The startup navigation was already committing: it commits, and the later one goes on
        yield* browser.receive({
          method: "Page.frameNavigated",
          sessionId: "S1",
          params: { frame: frame("STARTUP", startup), type: "Navigation" }
        })
        yield* reply(navigate, { frameId: "T1", loaderId: "EDIT" })
        const id = yield* Fiber.join(going)
        yield* browser.receive({
          method: "Page.frameNavigated",
          sessionId: "S1",
          params: { frame: frame("EDIT", edit), type: "Navigation" }
        })
        yield* browser.delivered
        yield* drain
        const ended = facts.filter((fact): fact is Extract<Adapter.Fact, { _tag: "NavigationEnded" }> =>
          fact._tag === "NavigationEnded" && fact.navigation === id
        )
        assert.deepStrictEqual(ended.map((fact) => fact.outcome._tag), ["Committed"])
      })
    ))

  // Synthetic variant of the captured attachment race: the same URL, with the old commit before the new start.
  it.effect("does not give a pending command the earlier commit to the same URL", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const browser = yield* makeBrowser
        const heldTree = yield* Deferred.make<Sent>()
        const heldNavigate = yield* Deferred.make<Sent>()
        const ready = yield* Deferred.make<Extract<Adapter.Fact, { _tag: "PageReady" }>["page"]>()
        const facts: Array<Adapter.Fact> = []
        const reply = (command: Sent, result: object = {}) =>
          browser.receive({ id: command.id, sessionId: command.sessionId, result })
        const startup = "http://127.0.0.1/fixture?html=Edit"
        const edit = "http://127.0.0.1/fixture?html=Edit"
        const frame = (loaderId: string, url: string) => ({
          id: "T1",
          loaderId,
          url,
          securityOrigin: url === "" ? "://" : "http://127.0.0.1",
          mimeType: "text/html"
        })
        yield* Effect.gen(function*() {
          while (true) {
            const command = yield* browser.next
            if (command.method === "Page.getFrameTree" && command.sessionId === "S1") {
              yield* Deferred.succeed(heldTree, command)
              continue
            }
            if (command.method === "Page.navigate") {
              yield* Deferred.succeed(heldNavigate, command)
              continue
            }
            const result = command.method === "Browser.getVersion"
              ? {
                protocolVersion: "1.3",
                product: "Chrome/155.0.8059.79",
                revision: "test",
                userAgent: "HeadlessChrome",
                jsVersion: "test"
              }
              : command.method === "Target.getBrowserContexts"
              ? { browserContextIds: [] }
              : {}
            yield* reply(command, result)
          }
        }).pipe(Effect.forkScoped)
        const adapter = yield* CdpAdapter.connect(browser.transport, {
          ownership: "attached",
          sink: (fact) =>
            Effect.suspend(() => {
              facts.push(fact)
              return fact._tag === "PageReady" ? Deferred.succeed(ready, fact.page).pipe(Effect.asVoid) : Effect.void
            })
        })
        yield* browser.receive({
          method: "Target.attachedToTarget",
          params: {
            sessionId: "S1",
            targetInfo: { targetId: "T1", type: "page", title: "", url: startup, attached: true },
            waitingForDebugger: false
          }
        })
        const tree = yield* Deferred.await(heldTree)
        // The startup navigation starts before the frame tree's reply, so the adapter doesn't know the frame yet
        yield* browser.receive({
          method: "Page.frameStartedNavigating",
          sessionId: "S1",
          params: { frameId: "T1", url: startup, loaderId: "STARTUP", navigationType: "differentDocument" }
        })
        yield* drain
        yield* reply(tree, { frameTree: { frame: frame("INITIAL", "") } })
        const page = yield* Deferred.await(ready)
        const going = yield* adapter.navigate(page, edit, { referrer: Option.none(), referrerPolicy: Option.none() })
          .pipe(Effect.forkScoped)
        const navigate = yield* Deferred.await(heldNavigate)
        // The old load commits while the command is pending, before the new load announces its start
        yield* browser.receive({
          method: "Page.frameNavigated",
          sessionId: "S1",
          params: { frame: frame("STARTUP", startup), type: "Navigation" }
        })
        yield* browser.receive({
          method: "Page.frameStartedNavigating",
          sessionId: "S1",
          params: { frameId: "T1", url: edit, loaderId: "EDIT", navigationType: "differentDocument" }
        })
        yield* reply(navigate, { frameId: "T1", loaderId: "EDIT" })
        const id = yield* Fiber.join(going)
        yield* browser.receive({
          method: "Page.frameNavigated",
          sessionId: "S1",
          params: { frame: frame("EDIT", edit), type: "Navigation" }
        })
        yield* browser.delivered
        yield* drain
        const ended = facts.filter((fact): fact is Extract<Adapter.Fact, { _tag: "NavigationEnded" }> =>
          fact._tag === "NavigationEnded" && fact.navigation === id
        )
        assert.deepStrictEqual(ended.map((fact) => fact.outcome._tag), ["Committed"])
        const committed = facts.filter((fact) => fact._tag === "DocumentCommitted")
        const outcome = ended[0]!.outcome
        assert(outcome._tag === "Committed")
        assert.strictEqual(
          outcome.document,
          committed.at(-1)!.document,
          "the command must commit its own document, not the earlier load of the same URL"
        )
      })
    ))
})

describe("CDP popup attachment", () => {
  const popupHarness = Effect.fn("popupHarness")(function*(
    ownership: "launched" | "attached",
    windows: Readonly<Record<string, { readonly windowId: number; readonly width: number; readonly height: number }>>,
    userAgent =
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/155.0.0.0 Safari/537.36",
    launched?: Launch.Launched
  ) {
    const browser = yield* makeBrowser
    // Commands left unanswered: by method, or by method and `type`, as `Input.dispatchKeyEvent:keyUp`
    const withheld = new Set<string>()
    const commands: Array<Sent> = []
    const frameIds: Array<Target.NavigableId> = []
    const added: Array<Extract<Adapter.Fact, { readonly _tag: "PageAdded" }>> = []
    const ready = yield* Queue.unbounded<Target.NavigableId>()
    const frames = new Map<string, { readonly id: string; readonly parentId?: string | undefined }>()
    const resumed = new Map<string, Deferred.Deferred<void>>()
    const reply = (command: Sent, result: object = {}) =>
      browser.receive({ id: command.id, sessionId: command.sessionId, result })
    yield* Effect.gen(function*() {
      while (true) {
        const command = yield* browser.next
        commands.push(command)
        if (withheld.has(command.method) || withheld.has(`${command.method}:${command.params?.type}`)) continue
        const targetId = typeof command.params?.targetId === "string" ? command.params.targetId : undefined
        if (command.method === "Browser.getWindowForTarget" && (targetId === undefined || !(targetId in windows))) {
          yield* browser.receive({
            id: command.id,
            sessionId: command.sessionId,
            error: { code: -32000, message: "No window for target" }
          })
          continue
        }
        const frame = command.sessionId === undefined ? undefined : frames.get(command.sessionId)
        const result = command.method === "Browser.getVersion"
          ? {
            protocolVersion: "1.3",
            product: "Chrome/155.0.8059.79",
            revision: "test",
            userAgent,
            jsVersion: "test"
          }
          : command.method === "Target.getBrowserContexts"
          ? { browserContextIds: [], defaultBrowserContextId: "default" }
          : command.method === "Browser.getWindowForTarget"
          ? {
            windowId: windows[targetId!]!.windowId,
            bounds: { left: 0, top: 0, width: windows[targetId!]!.width, height: windows[targetId!]!.height }
          }
          : command.method === "Page.getFrameTree"
          ? {
            frameTree: {
              frame: {
                id: frame?.id ?? command.sessionId ?? "T1",
                ...(frame?.parentId === undefined ? {} : { parentId: frame.parentId }),
                loaderId: "initial",
                url: "https://example.test/",
                securityOrigin: "https://example.test",
                mimeType: "text/html"
              }
            }
          }
          : command.method === "Page.createIsolatedWorld"
          ? { executionContextId: 1 }
          : command.method === "Runtime.evaluate"
          ? { result: { type: "object", value: [800, 600] } }
          : {}
        yield* reply(command, result)
        if (command.method === "Runtime.runIfWaitingForDebugger" && command.sessionId !== undefined) {
          const waiter = resumed.get(command.sessionId)
          if (waiter !== undefined) {
            resumed.delete(command.sessionId)
            yield* Deferred.succeed(waiter, undefined)
          }
        }
      }
    }).pipe(Effect.forkScoped)
    const adapter = yield* CdpAdapter.connect(browser.transport, {
      ownership,
      launched,
      sink: (fact) => {
        if (fact._tag === "PageAdded") added.push(fact)
        if (fact._tag === "FrameAdded") frameIds.push(fact.frame)
        return fact._tag === "PageReady" ? Queue.offer(ready, fact.page).pipe(Effect.asVoid) : Effect.void
      }
    })
    const attach = (sessionId: string, targetId: string, waitingForDebugger: boolean, openerId?: string) => {
      frames.set(sessionId, { id: targetId })
      return browser.receive({
        method: "Target.attachedToTarget",
        params: {
          sessionId,
          targetInfo: {
            targetId,
            type: "page",
            title: "",
            url: "https://example.test/",
            attached: true,
            browserContextId: "default",
            ...(openerId === undefined ? {} : { openerId })
          },
          waitingForDebugger
        }
      }).pipe(Effect.andThen(Queue.take(ready)))
    }
    const attachIframe = Effect.fnUntraced(function*(
      parentSessionId: string,
      sessionId: string,
      targetId: string,
      parentFrameId: string,
      waitingForDebugger = true
    ) {
      frames.set(sessionId, { id: targetId, parentId: parentFrameId })
      const done = waitingForDebugger ? yield* Deferred.make<void>() : undefined
      if (done !== undefined) resumed.set(sessionId, done)
      yield* browser.receive({
        sessionId: parentSessionId,
        method: "Target.attachedToTarget",
        params: {
          sessionId,
          targetInfo: {
            targetId,
            type: "iframe",
            title: "",
            url: "https://cross-site.test/",
            attached: true,
            browserContextId: "default",
            parentFrameId
          },
          waitingForDebugger
        }
      })
      if (done !== undefined) yield* Deferred.await(done)
    })
    const viewports = (sessionId: string) =>
      commands.filter((command) =>
        command.sessionId === sessionId && command.method === "Emulation.setDeviceMetricsOverride"
      ).map((command) => command.params)
    return { adapter, browser, commands, withheld, attach, attachIframe, viewports, added, frameIds }
  })

  const assertLost = (
    result: Exit.Exit<unknown, Adapter.AdapterError>,
    expected: "ConnectionLost" | "ModelUnavailable"
  ) => {
    assert.isTrue(Exit.isFailure(result), "the input succeeded")
    const error = Option.getOrThrow(Exit.findErrorOption(result))
    assert.strictEqual(error.reason._tag === "Gone" && error.reason.reason._tag, expected, error.message)
  }

  const point = { x: 10, y: 10 }
  for (
    const [title, events, last] of [
      [
        "a click's release",
        () => Input.click(Input.make(), point, "left", 1, []),
        "Input.dispatchMouseEvent:mouseReleased"
      ],
      [
        "the release of a click with Shift",
        () => Input.click(Input.make(), point, "left", 1, ["Shift"]),
        "Input.dispatchMouseEvent:mouseReleased"
      ],
      [
        "Shift's release, after its click was answered",
        () => Input.click(Input.make(), point, "left", 1, ["Shift"]),
        "Input.dispatchKeyEvent:keyUp"
      ],
      ["a tap's end", () => Input.tap(Input.make(), point, []), "Input.dispatchTouchEvent:touchEnd"],
      ["a hover's move", () => Input.move(Input.make(), point, 1, []), "Input.dispatchMouseEvent:mouseMoved"],
      [
        "inserted text",
        (): Array<Adapter.InputEvent> => [{ _tag: "InsertText", text: "a" }],
        "Input.insertText"
      ],
      [
        "Enter's release",
        () => Input.press(Input.make(), Keys.definition("Enter")!, []),
        "Input.dispatchKeyEvent:keyUp"
      ]
    ] as const
  ) {
    it.effect(`fails input when the connection drops under ${title}`, () =>
      withProtocolScheduler((drain) =>
        Effect.gen(function*() {
          const { adapter, attach, browser, commands, withheld } = yield* popupHarness("attached", {})
          const page = yield* attach("S1", "T1", false)
          yield* drain
          withheld.add(last)
          commands.length = 0
          const acting = yield* adapter.dispatchInput(page, events()).pipe(Effect.exit, Effect.forkScoped)
          yield* drain
          const written = commands.at(-1)!
          assert.include([written.method, `${written.method}:${written.params?.type}`], last)
          assert.isUndefined(acting.pollUnsafe())
          yield* browser.lose("test disconnect")
          yield* drain
          assertLost(yield* Fiber.join(acting), "ConnectionLost")
        }).pipe(Effect.scoped)
      ))
  }

  it.effect("fails a click in a cross-site iframe when the connection drops under its release", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const { adapter, attach, attachIframe, browser, commands, frameIds, withheld } = yield* popupHarness(
          "attached",
          {}
        )
        const page = yield* attach("S1", "T1", false)
        yield* attachIframe("S1", "S2", "F1", "T1")
        yield* drain
        const frame = frameIds.at(-1)!
        withheld.add("Input.dispatchMouseEvent:mouseReleased")
        commands.length = 0
        const acting = yield* adapter.dispatchInput(
          page,
          Input.click(Input.make(), point, "left", 1, []),
          { frame, matrix: Matrix.translation(0, 0), path: [{ frame, matrix: Matrix.translation(0, 0) }] },
          [frame]
        ).pipe(Effect.exit, Effect.forkScoped)
        yield* drain
        assert.include(commands.at(-1)!.params, { type: "mouseReleased" })
        assert.strictEqual(commands.at(-1)!.sessionId, "S2")
        assert.isUndefined(acting.pollUnsafe())
        yield* browser.lose("test disconnect")
        yield* drain
        assertLost(yield* Fiber.join(acting), "ConnectionLost")
      }).pipe(Effect.scoped)
    ))

  it.effect("leaves the protocol's error when a cross-site iframe alone loses its model under a release", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const { adapter, attach, attachIframe, browser, commands, frameIds, withheld } = yield* popupHarness(
          "attached",
          {}
        )
        const page = yield* attach("S1", "T1", false)
        // The iframe's model is still being synced as the click goes to it
        withheld.add("Page.getFrameTree")
        yield* attachIframe("S1", "S2", "F1", "T1", false)
        yield* drain
        const tree = commands.find((each) => each.method === "Page.getFrameTree" && each.sessionId === "S2")!
        assert.isDefined(tree)
        const frame = frameIds.at(-1)!
        withheld.add("Input.dispatchMouseEvent:mouseReleased")
        commands.length = 0
        const acting = yield* adapter.dispatchInput(
          page,
          Input.click(Input.make(), point, "left", 1, []),
          { frame, matrix: Matrix.translation(0, 0), path: [{ frame, matrix: Matrix.translation(0, 0) }] },
          [frame]
        ).pipe(Effect.exit, Effect.forkScoped)
        yield* drain
        assert.strictEqual(commands.at(-1)!.sessionId, "S2")
        yield* browser.receive({
          sessionId: "S2",
          id: tree.id,
          error: { code: -32000, message: "Frame tree unavailable" }
        })
        yield* drain
        const result = yield* Fiber.join(acting)
        assert.isTrue(Exit.isFailure(result), "the input succeeded")
        const error = Option.getOrThrow(Exit.findErrorOption(result))
        assert.strictEqual(error.reason._tag, "Protocol", error.message)
        // The page was asked, and answered
        assert.isTrue(commands.some((each) => each.method === "Runtime.evaluate" && each.sessionId === "S1"))
      }).pipe(Effect.scoped)
    ))

  it.effect("fails a hover when the connection drops as the pointer leaves a cross-site iframe", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const { adapter, attach, attachIframe, browser, commands, frameIds, withheld } = yield* popupHarness(
          "attached",
          {}
        )
        const page = yield* attach("S1", "T1", false)
        yield* attachIframe("S1", "S2", "F1", "T1")
        yield* drain
        const frame = frameIds.at(-1)!
        yield* adapter.dispatchInput(
          page,
          Input.move(Input.make(), point, 1, []),
          { frame, matrix: Matrix.translation(0, 0), path: [{ frame, matrix: Matrix.translation(0, 0) }] },
          [frame]
        )
        withheld.add("Input.dispatchMouseEvent:mouseMoved")
        commands.length = 0
        const acting = yield* adapter.dispatchInput(page, Input.move(Input.make(), point, 1, []), undefined, [page])
          .pipe(Effect.exit, Effect.forkScoped)
        yield* drain
        assert.include(commands.at(-1)!.params, { type: "mouseMoved", x: -1, y: -1 })
        assert.strictEqual(commands.at(-1)!.sessionId, "S2")
        assert.isUndefined(acting.pollUnsafe())
        yield* browser.lose("test disconnect")
        yield* drain
        assertLost(yield* Fiber.join(acting), "ConnectionLost")
      }).pipe(Effect.scoped)
    ))

  for (
    const [lost, reason] of [
      ["the connection goes", "ConnectionLost"],
      ["the page loses its model", "ModelUnavailable"]
    ] as const
  ) {
    it.effect(`fails a drop when ${lost} under the intercepted drag's release`, () =>
      withProtocolScheduler((drain) =>
        Effect.gen(function*() {
          const { adapter, attach, browser, commands, withheld } = yield* popupHarness("attached", {})
          const page = yield* attach("S1", "T1", false)
          yield* drain
          const input = Input.make()
          input.position = point
          const dispatch = (events: ReadonlyArray<Adapter.InputEvent>) =>
            adapter.dispatchInput(page, events, undefined, [page])
          yield* dispatch([Input.buttonDown(input, "left")])
          input.buttons.add("left")
          const to = { x: 50, y: 10 }
          yield* dispatch(Input.move(input, to, 1))
          input.position = to
          yield* browser.receive({
            sessionId: "S1",
            method: "Input.dragIntercepted",
            params: { data: { items: [], dragOperationsMask: 1 } }
          })
          yield* drain
          withheld.add("Input.dispatchDragEvent:drop")
          const acting = yield* dispatch([Input.buttonUp(input, "left")]).pipe(Effect.exit, Effect.forkScoped)
          yield* drain
          assert.include(commands.at(-1)!.params, { type: "drop" })
          assert.isUndefined(acting.pollUnsafe())
          if (reason === "ConnectionLost") {
            yield* browser.lose("test disconnect")
          } else {
            // An undecodable event starts a resync. Refusing the fresh tree ends the page session.
            withheld.add("Page.getFrameTree")
            yield* browser.receive({ sessionId: "S1", method: "Page.frameNavigated", params: { frame: {} } })
            yield* drain
            const tree = commands.at(-1)!
            assert.strictEqual(tree.method, "Page.getFrameTree")
            assert.strictEqual(tree.sessionId, "S1")
            yield* browser.receive({
              sessionId: "S1",
              id: tree.id,
              error: { code: -32000, message: "Frame tree unavailable" }
            })
          }
          yield* drain
          // The pending drop and the next input must agree on why the page is gone.
          assertLost(yield* Effect.exit(dispatch(Input.move(Input.make(), point, 1))), reason)
          assertLost(yield* Fiber.join(acting), reason)
        }).pipe(Effect.scoped)
      ))
  }

  for (
    const [title, last, frequent] of [
      ["held move", "mouseMoved", false],
      ["release", "mouseReleased", false],
      ["held move", "mouseMoved", true],
      ["release", "mouseReleased", true]
    ] as const
  ) {
    const suffix = frequent ? " with frequent yields" : ""
    it.effect(`fails a ${title} over a cross-site iframe when the connection drops under it${suffix}`, () =>
      withProtocolScheduler((drain) =>
        Effect.gen(function*() {
          const { adapter, attach, attachIframe, browser, commands, frameIds, withheld } = yield* popupHarness(
            "attached",
            {}
          )
          const page = yield* attach("S1", "T1", false)
          yield* attachIframe("S1", "S2", "F1", "T1")
          yield* drain
          const input = Input.make()
          input.position = point
          const dispatch = (events: ReadonlyArray<Adapter.InputEvent>) =>
            adapter.dispatchInput(page, events, undefined, [frameIds.at(-1)!])
          // The button is held on the page, and then moved over the iframe
          yield* dispatch([Input.buttonDown(input, "left")])
          input.buttons.add("left")
          const move = Input.move(input, point, 1)
          if (last === "mouseReleased") yield* dispatch(move)
          withheld.add(`Input.dispatchMouseEvent:${last}`)
          commands.length = 0
          const events = last === "mouseMoved" ? move : [Input.buttonUp(input, "left")]
          // Let the iframe's end run while the command's failure is still propagating.
          const sending = dispatch(events)
          const acting = yield* (frequent ? Effect.provideService(sending, Scheduler.MaxOpsBeforeYield, 10) : sending)
            .pipe(Effect.exit, Effect.forkScoped)
          yield* drain
          assert.include(commands.at(-1)!.params, { type: last })
          assert.strictEqual(commands.at(-1)!.sessionId, "S1")
          assert.isUndefined(acting.pollUnsafe())
          yield* browser.lose("test disconnect")
          yield* drain
          assertLost(yield* Fiber.join(acting), "ConnectionLost")
        }).pipe(Effect.scoped)
      ))
  }

  it.effect("completes a click when the launched browser exits under its release", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const exited = yield* Deferred.make<void>()
        const handle = {
          exitCode: Deferred.await(exited).pipe(Effect.as(0)),
          isRunning: Effect.map(Deferred.isDone(exited), (done) => !done)
        } as unknown as Launch.Launched["handle"]
        const { adapter, attach, browser, commands, withheld } = yield* popupHarness("launched", {}, undefined, {
          executable: "chromium",
          args: [],
          userDataDir: "",
          handle,
          stderrTail: Effect.succeed(""),
          stderrDone: Effect.void,
          stderrLine: () => Effect.succeed(Option.none())
        })
        const page = yield* attach("S1", "T1", false)
        yield* drain
        withheld.add("Input.dispatchMouseEvent:mouseReleased")
        commands.length = 0
        const acting = yield* adapter.dispatchInput(page, Input.click(Input.make(), point, "left", 1, [])).pipe(
          Effect.exit,
          Effect.forkScoped
        )
        yield* drain
        assert.include(commands.at(-1)!.params, { type: "mouseReleased" })
        yield* Deferred.succeed(exited, undefined)
        yield* browser.lose("the browser exited")
        yield* drain
        const result = yield* Fiber.join(acting)
        assert.isTrue(Exit.isSuccess(result), String(result))
      }).pipe(Effect.scoped)
    ))

  it.effect("fails a key press when the connection drops under its unanswered key down", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const { adapter, attach, browser, commands, withheld } = yield* popupHarness("attached", {})
        const page = yield* attach("S1", "T1", false)
        yield* drain
        withheld.add("Input.dispatchKeyEvent")
        const events = Input.press(Input.make(), Keys.definition("Enter")!, [])
        const pressing = yield* adapter.dispatchInput(page, events).pipe(Effect.exit, Effect.forkScoped)
        yield* drain
        const keys = () => commands.filter((c) => c.method === "Input.dispatchKeyEvent")
        assert.lengthOf(keys(), 1)
        assert.include(keys()[0]!.params, { type: "keyDown" })
        assert.isUndefined(pressing.pollUnsafe())
        yield* browser.lose("test disconnect")
        yield* drain
        const result = yield* Fiber.join(pressing)
        assert.lengthOf(keys(), 1)
        assert.isTrue(Exit.isFailure(result))
        const error = Option.getOrThrow(Exit.findErrorOption(result))
        assert.strictEqual(error.reason._tag === "Gone" && error.reason.reason._tag, "ConnectionLost")
      }).pipe(Effect.scoped)
    ))

  for (const end of ["closes", "crashes", "disconnects"] as const) {
    it.effect(`preserves the unanswered key's failure when an iframe detaches and the page ${end}`, () =>
      withProtocolScheduler((drain) =>
        Effect.gen(function*() {
          const { adapter, attach, attachIframe, browser, commands, withheld } = yield* popupHarness("attached", {})
          const page = yield* attach("S1", "T1", false)
          yield* attachIframe("S1", "S2", "F1", "T1")
          yield* drain
          withheld.add("Input.dispatchKeyEvent")
          withheld.add("Runtime.evaluate")
          commands.length = 0
          const key = {
            _tag: "Key",
            key: "a",
            code: "KeyA",
            text: Option.none<string>(),
            modifiers: { alt: false, control: false, meta: false, shift: false },
            autoRepeat: false
          } as const
          // A written final key can itself close the page, so where the page closes or crashes, only a non-final key
          // fails. A lost connection says nothing of the page, so a key press fails under it too
          const pressing = yield* adapter.dispatchInput(page, [
            { ...key, type: "down" },
            end === "disconnects" ? { ...key, type: "up" } : { ...key, type: "down", key: "b", code: "KeyB" }
          ]).pipe(Effect.flip, Effect.forkScoped)
          yield* drain
          assert.isTrue(commands.some((c) => c.method === "Input.dispatchKeyEvent"))
          yield* browser.receive({
            sessionId: "S1",
            method: "Target.detachedFromTarget",
            params: { sessionId: "S2", targetId: "F1" }
          })
          yield* drain
          const probe = commands.find((c) => c.sessionId === "S1" && c.method === "Runtime.evaluate")
          assert.isDefined(probe)
          if (end === "closes") {
            // The page can reject the evaluation before its session ends. That is no answer to the key.
            yield* browser.receive({
              id: probe!.id,
              sessionId: "S1",
              error: { code: -32000, message: "Execution context was destroyed." }
            })
            yield* drain
          }
          assert.isUndefined(pressing.pollUnsafe())
          assert.lengthOf(commands.filter((c) => c.method === "Input.dispatchKeyEvent"), 1)
          if (end === "disconnects") {
            yield* browser.lose("test disconnect")
          } else if (end === "crashes") {
            yield* browser.receive({ method: "Inspector.targetCrashed", sessionId: "S1", params: {} })
          } else {
            yield* browser.receive({ method: "Target.detachedFromTarget", params: { sessionId: "S1", targetId: "T1" } })
          }
          yield* drain
          const error = yield* Fiber.join(pressing)
          assert.strictEqual(error.reason._tag, "Gone")
          assert.lengthOf(commands.filter((c) => c.method === "Input.dispatchKeyEvent"), 1)
        }).pipe(Effect.scoped)
      ))
  }

  it.effect("reports the crashed opener's page id when the popup attaches after its session ends", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const { added, attach, browser } = yield* popupHarness("launched", {})
        const opener = yield* attach("S1", "T1", true)
        yield* browser.receive({ method: "Inspector.targetCrashed", sessionId: "S1", params: {} })
        yield* drain
        const popup = yield* attach("S2", "T2", true, "T1")
        const fact = added.find((each) => each.page === popup)
        assert(fact?.origin._tag === "Opened")
        assert.deepStrictEqual(fact.origin.opener, Option.some(opener))
      }).pipe(Effect.scoped)
    ))

  it.effect("forgets crashed opener targets when the default context ends on disconnect", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const make = vi.spyOn(CdpState, "make")
        try {
          const { adapter, attach, browser } = yield* popupHarness("attached", {})
          const state = make.mock.results[0]!.value as CdpState.State
          yield* attach("S1", "T1", false)
          yield* browser.receive({ method: "Inspector.targetCrashed", sessionId: "S1", params: {} })
          yield* drain
          assert.isTrue(state.crashedTargets.has("T1"))
          yield* browser.lose("test disconnect")
          yield* adapter.closed
          yield* drain
          assert.strictEqual(state.crashedTargets.size, 0)
        } finally {
          make.mockRestore()
        }
      }).pipe(Effect.scoped)
    ))

  it.effect("counts a crashed tab until Chromium detaches it when capturing the page behind it", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const { adapter, attach, browser, commands, withheld } = yield* popupHarness("attached", {})
        const behind = yield* attach("S1", "T1", false)
        yield* attach("S2", "T2", false)
        yield* browser.receive({ method: "Inspector.targetCrashed", sessionId: "S2", params: {} })
        yield* drain
        for (const method of ["Target.attachToTarget", "Page.getLayoutMetrics", "Page.captureScreenshot"]) {
          withheld.add(method)
        }
        const capture = Effect.gen(function*() {
          const from = commands.length
          const sent = (method: string) => commands.slice(from).find((command) => command.method === method)
          const pending = yield* Effect.forkScoped(adapter.screenshot(behind, {
            format: "png",
            quality: Option.none(),
            clip: Option.none(),
            fullPage: false,
            scale: "device",
            clipScale: 1,
            omitBackground: false
          }))
          yield* drain
          yield* replyMetrics(browser, sent("Page.getLayoutMetrics")!)
          yield* drain
          const attaching = sent("Target.attachToTarget")
          if (attaching !== undefined) {
            yield* browser.receive({
              method: "Target.attachedToTarget",
              params: {
                sessionId: "side",
                targetInfo: { targetId: "T1", type: "page", title: "", url: "", attached: true },
                waitingForDebugger: false
              }
            })
            yield* browser.receive({ id: attaching.id, result: { sessionId: "side" } })
            yield* drain
          }
          yield* replyCapture(browser, sent("Page.captureScreenshot")!)
          yield* Fiber.join(pending)
          return commands.slice(from).map((command) => command.method)
        })
        assert.include(yield* capture, "Page.startScreencast")
        yield* browser.receive({ method: "Target.detachedFromTarget", params: { sessionId: "S2", targetId: "T2" } })
        yield* drain
        assert.notInclude(yield* capture, "Page.startScreencast")
      }).pipe(Effect.scoped)
    ))

  it.effect("keeps the context's viewport for a tab in the opener's own window after a matching blocked open", () =>
    Effect.gen(function*() {
      const { adapter, attach, browser, viewports } = yield* popupHarness("launched", {
        T1: { windowId: 1, width: 800, height: 600 },
        T2: { windowId: 1, width: 800, height: 600 }
      })
      yield* adapter.declare(
        { _tag: "UserContext", context: adapter.defaultContext },
        {
          _tag: "Override",
          override: { _tag: "Viewport", width: 700, height: 700, deviceScaleFactor: 2, mobile: false }
        }
      )
      yield* attach("S1", "T1", true)
      yield* browser.receive({
        sessionId: "S1",
        method: "Page.windowOpen",
        params: {
          url: "https://example.test/blocked",
          windowName: "",
          windowFeatures: ["width=800", "height=566"],
          userGesture: false
        }
      })
      yield* attach("S2", "T2", true, "T1")
      yield* browser.lose("test complete")
      assert.deepStrictEqual(viewports("S2"), [{
        width: 700,
        height: 700,
        deviceScaleFactor: 2,
        mobile: false,
        screenWidth: 700,
        screenHeight: 700
      }])
    }).pipe(Effect.scoped))

  it.effect("keeps the context's viewport when a live opener's window cannot be read", () =>
    Effect.gen(function*() {
      const { adapter, attach, browser, viewports } = yield* popupHarness("launched", {
        T2: { windowId: 2, width: 600, height: 334 }
      })
      yield* adapter.declare(
        { _tag: "UserContext", context: adapter.defaultContext },
        {
          _tag: "Override",
          override: { _tag: "Viewport", width: 700, height: 700, deviceScaleFactor: 2, mobile: false }
        }
      )
      yield* attach("S1", "T1", true)
      yield* browser.receive({
        sessionId: "S1",
        method: "Page.windowOpen",
        params: {
          url: "https://example.test/popup",
          windowName: "",
          windowFeatures: ["width=600", "height=300"],
          userGesture: true
        }
      })
      yield* attach("S2", "T2", true, "T1")
      yield* browser.lose("test complete")
      assert.deepStrictEqual(viewports("S2"), [{
        width: 700,
        height: 700,
        deviceScaleFactor: 2,
        mobile: false,
        screenWidth: 700,
        screenHeight: 700
      }])
    }).pipe(Effect.scoped))

  it.effect("gives an attached-mode popup its asked size under a context viewport and drains its opener's queue", () =>
    Effect.gen(function*() {
      const { adapter, attach, browser, commands, viewports } = yield* popupHarness("attached", {
        T1: { windowId: 1, width: 800, height: 600 },
        T2: { windowId: 2, width: 600, height: 334 },
        T3: { windowId: 3, width: 600, height: 334 }
      })
      yield* adapter.declare(
        { _tag: "UserContext", context: adapter.defaultContext },
        {
          _tag: "Override",
          override: { _tag: "Viewport", width: 700, height: 700, deviceScaleFactor: 2, mobile: false }
        }
      )
      yield* attach("S1", "T1", false)
      yield* browser.receive({
        sessionId: "S1",
        method: "Page.windowOpen",
        params: {
          url: "https://example.test/popup",
          windowName: "",
          windowFeatures: ["width=600", "height=300"],
          userGesture: true
        }
      })
      yield* attach("S2", "T2", false, "T1")
      const beforeSecond = commands.filter((command) => command.method === "Browser.getWindowForTarget").length
      yield* attach("S3", "T3", false, "T1")
      const afterSecond = commands.filter((command) => command.method === "Browser.getWindowForTarget").length
      yield* browser.lose("test complete")
      assert.deepStrictEqual(viewports("S2"), [{
        width: 600,
        height: 300,
        deviceScaleFactor: 2,
        mobile: false,
        screenWidth: 600,
        screenHeight: 300
      }])
      assert.deepStrictEqual(viewports("S3"), [{
        width: 700,
        height: 700,
        deviceScaleFactor: 2,
        mobile: false,
        screenWidth: 700,
        screenHeight: 700
      }])
      assert.strictEqual(afterSecond, beforeSecond, "draining the opener's queue skips window lookups for later popups")
    }).pipe(Effect.scoped))

  it.effect("keeps an attached-mode popup's asked size under a late context viewport", () =>
    Effect.gen(function*() {
      const { adapter, attach, browser, viewports } = yield* popupHarness("attached", {
        T1: { windowId: 1, width: 800, height: 600 },
        T2: { windowId: 2, width: 600, height: 334 }
      })
      yield* attach("S1", "T1", false)
      yield* browser.receive({
        sessionId: "S1",
        method: "Page.windowOpen",
        params: {
          url: "https://example.test/popup",
          windowName: "",
          windowFeatures: ["width=600", "height=300"],
          userGesture: true
        }
      })
      yield* attach("S2", "T2", false, "T1")
      assert.deepStrictEqual(viewports("S2"), [])
      yield* adapter.declare(
        { _tag: "UserContext", context: adapter.defaultContext },
        {
          _tag: "Override",
          override: { _tag: "Viewport", width: 700, height: 700, deviceScaleFactor: 2, mobile: false }
        }
      )
      yield* browser.lose("test complete")
      assert.deepStrictEqual(viewports("S1"), [{
        width: 700,
        height: 700,
        deviceScaleFactor: 2,
        mobile: false,
        screenWidth: 700,
        screenHeight: 700
      }])
      assert.deepStrictEqual(viewports("S2"), [{
        width: 600,
        height: 300,
        deviceScaleFactor: 2,
        mobile: false,
        screenWidth: 600,
        screenHeight: 300
      }])
    }).pipe(Effect.scoped))

  it.effect("uses a sized popup's own shape for screen size and mobile orientation", () =>
    Effect.gen(function*() {
      const { adapter, attach, browser, viewports } = yield* popupHarness("launched", {
        T1: { windowId: 1, width: 800, height: 600 },
        T2: { windowId: 2, width: 600, height: 334 }
      })
      yield* adapter.declare(
        { _tag: "UserContext", context: adapter.defaultContext },
        {
          _tag: "Override",
          override: { _tag: "Viewport", width: 390, height: 844, deviceScaleFactor: 3, mobile: true }
        }
      )
      yield* attach("S1", "T1", true)
      yield* browser.receive({
        sessionId: "S1",
        method: "Page.windowOpen",
        params: {
          url: "https://example.test/popup",
          windowName: "",
          windowFeatures: ["width=600", "height=300"],
          userGesture: true
        }
      })
      yield* attach("S2", "T2", true, "T1")
      yield* browser.lose("test complete")
      assert.deepStrictEqual(viewports("S2"), [{
        width: 600,
        height: 300,
        deviceScaleFactor: 3,
        mobile: true,
        screenWidth: 600,
        screenHeight: 300,
        screenOrientation: { type: "landscapePrimary", angle: 90 }
      }])
    }).pipe(Effect.scoped))

  it.effect("confirms macOS headless popups with a 62 px frame and rejects 34 px bounds", () =>
    Effect.gen(function*() {
      const { adapter, attach, browser, viewports } = yield* popupHarness(
        "launched",
        {
          T1: { windowId: 1, width: 800, height: 600 },
          T2: { windowId: 2, width: 600, height: 362 },
          T3: { windowId: 3, width: 600, height: 334 }
        },
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/155.0.0.0 Safari/537.36"
      )
      yield* adapter.declare(
        { _tag: "UserContext", context: adapter.defaultContext },
        {
          _tag: "Override",
          override: { _tag: "Viewport", width: 700, height: 700, deviceScaleFactor: 2, mobile: false }
        }
      )
      yield* attach("S1", "T1", true)
      yield* browser.receive({
        sessionId: "S1",
        method: "Page.windowOpen",
        params: {
          url: "https://example.test/blocked",
          windowName: "",
          windowFeatures: ["width=450", "height=350"],
          userGesture: false
        }
      })
      yield* browser.receive({
        sessionId: "S1",
        method: "Page.windowOpen",
        params: {
          url: "https://example.test/popup",
          windowName: "",
          windowFeatures: ["width=600", "height=300"],
          userGesture: true
        }
      })
      yield* attach("S2", "T2", true, "T1")
      yield* browser.receive({
        sessionId: "S1",
        method: "Page.windowOpen",
        params: {
          url: "https://example.test/linux-frame",
          windowName: "",
          windowFeatures: ["width=600", "height=300"],
          userGesture: true
        }
      })
      yield* attach("S3", "T3", true, "T1")
      yield* browser.lose("test complete")
      assert.deepStrictEqual(viewports("S2"), [{
        width: 600,
        height: 300,
        deviceScaleFactor: 2,
        mobile: false,
        screenWidth: 600,
        screenHeight: 300
      }])
      assert.deepStrictEqual(viewports("S3"), [{
        width: 700,
        height: 700,
        deviceScaleFactor: 2,
        mobile: false,
        screenWidth: 700,
        screenHeight: 700
      }])
    }).pipe(Effect.scoped))

  it.effect("falls back to the context viewport without confirmation lookups on headed and unmeasured platforms", () =>
    Effect.forEach(
      [
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36",
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/155.0.0.0 Safari/537.36",
        "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/155.0.0.0 Mobile Safari/537.36"
      ],
      (userAgent) =>
        Effect.gen(function*() {
          yield* Effect.gen(function*() {
            const { adapter, attach, browser, viewports } = yield* popupHarness(
              "launched",
              {
                T1: { windowId: 1, width: 800, height: 600 },
                T2: { windowId: 2, width: 600, height: 334 }
              },
              userAgent
            )
            yield* adapter.declare(
              { _tag: "UserContext", context: adapter.defaultContext },
              {
                _tag: "Override",
                override: { _tag: "Viewport", width: 700, height: 700, deviceScaleFactor: 2, mobile: false }
              }
            )
            yield* attach("S1", "T1", true)
            yield* browser.receive({
              sessionId: "S1",
              method: "Page.windowOpen",
              params: {
                url: "https://example.test/popup",
                windowName: "",
                windowFeatures: ["width=600", "height=300"],
                userGesture: true
              }
            })
            yield* attach("S2", "T2", true, "T1")
            yield* browser.lose("test complete")
            assert.deepStrictEqual(viewports("S2"), [{
              width: 700,
              height: 700,
              deviceScaleFactor: 2,
              mobile: false,
              screenWidth: 700,
              screenHeight: 700
            }])
          }).pipe(Effect.scoped)

          yield* Effect.gen(function*() {
            const { adapter, attach, browser, commands, viewports } = yield* popupHarness(
              "launched",
              {
                T1: { windowId: 1, width: 800, height: 600 },
                T2: { windowId: 2, width: 600, height: 334 }
              },
              userAgent
            )
            yield* attach("S1", "T1", true)
            yield* browser.receive({
              sessionId: "S1",
              method: "Page.windowOpen",
              params: {
                url: "https://example.test/popup",
                windowName: "",
                windowFeatures: ["width=600", "height=300"],
                userGesture: true
              }
            })
            yield* attach("S2", "T2", true, "T1")
            assert.deepStrictEqual(
              commands.filter((command) => command.method === "Browser.getWindowForTarget"),
              [],
              `expected no confirmation window lookup for ${userAgent}`
            )
            yield* adapter.declare(
              { _tag: "UserContext", context: adapter.defaultContext },
              {
                _tag: "Override",
                override: { _tag: "Viewport", width: 700, height: 700, deviceScaleFactor: 2, mobile: false }
              }
            )
            yield* browser.lose("test complete")
            assert.deepStrictEqual(viewports("S2"), [{
              width: 700,
              height: 700,
              deviceScaleFactor: 2,
              mobile: false,
              screenWidth: 700,
              screenHeight: 700
            }])
          }).pipe(Effect.scoped)
        }),
      { discard: true }
    ))

  it.effect("confirms requested popup sizes from out-of-process and nested iframes on the owning page", () =>
    Effect.gen(function*() {
      const { adapter, attach, attachIframe, browser, viewports } = yield* popupHarness("launched", {
        T1: { windowId: 1, width: 800, height: 600 },
        T2: { windowId: 2, width: 600, height: 334 },
        T3: { windowId: 3, width: 520, height: 314 },
        T4: { windowId: 4, width: 450, height: 384 },
        T5: { windowId: 1, width: 800, height: 600 }
      })
      yield* adapter.declare(
        { _tag: "UserContext", context: adapter.defaultContext },
        {
          _tag: "Override",
          override: { _tag: "Viewport", width: 700, height: 700, deviceScaleFactor: 2, mobile: false }
        }
      )
      yield* attach("S1", "T1", true)
      yield* attachIframe("S1", "IF1", "F1", "T1")
      yield* attachIframe("IF1", "IF2", "F2", "F1")
      // Preceding blocked call from the owning page is dropped when the OOPIF's popup confirms
      yield* browser.receive({
        sessionId: "S1",
        method: "Page.windowOpen",
        params: {
          url: "https://example.test/blocked-page",
          windowName: "",
          windowFeatures: ["width=450", "height=350"],
          userGesture: false
        }
      })
      yield* browser.receive({
        sessionId: "IF1",
        method: "Page.windowOpen",
        params: {
          url: "https://cross-site.test/popup",
          windowName: "",
          windowFeatures: ["width=600", "height=300"],
          userGesture: true
        }
      })
      yield* attach("S2", "T2", true, "T1")
      // Preceding blocked call from the outer OOPIF is dropped when the nested OOPIF's popup confirms
      yield* browser.receive({
        sessionId: "IF1",
        method: "Page.windowOpen",
        params: {
          url: "https://cross-site.test/blocked-iframe",
          windowName: "",
          windowFeatures: ["width=500", "height=250"],
          userGesture: false
        }
      })
      yield* browser.receive({
        sessionId: "IF2",
        method: "Page.windowOpen",
        params: {
          url: "https://nested.test/popup",
          windowName: "",
          windowFeatures: ["width=520", "height=280"],
          userGesture: true
        }
      })
      yield* attach("S3", "T3", true, "T1")
      // A later popup matching the earlier dropped blocked call does not confirm
      yield* attach("S4", "T4", true, "T1")
      // A same-window tab opened after an iframe windowOpen keeps the context's viewport
      yield* browser.receive({
        sessionId: "IF1",
        method: "Page.windowOpen",
        params: {
          url: "https://cross-site.test/tab",
          windowName: "",
          windowFeatures: ["width=800", "height=566"],
          userGesture: false
        }
      })
      yield* attach("S5", "T5", true, "T1")
      yield* browser.lose("test complete")
      assert.deepStrictEqual(viewports("S2"), [{
        width: 600,
        height: 300,
        deviceScaleFactor: 2,
        mobile: false,
        screenWidth: 600,
        screenHeight: 300
      }])
      assert.deepStrictEqual(viewports("S3"), [{
        width: 520,
        height: 280,
        deviceScaleFactor: 2,
        mobile: false,
        screenWidth: 520,
        screenHeight: 280
      }])
      assert.deepStrictEqual(viewports("S4"), [{
        width: 700,
        height: 700,
        deviceScaleFactor: 2,
        mobile: false,
        screenWidth: 700,
        screenHeight: 700
      }])
      assert.deepStrictEqual(viewports("S5"), [{
        width: 700,
        height: 700,
        deviceScaleFactor: 2,
        mobile: false,
        screenWidth: 700,
        screenHeight: 700
      }])
    }).pipe(Effect.scoped))

  it.effect("ignores iframe windowOpen events without confirmation lookups on headed and unmeasured platforms", () =>
    Effect.forEach(
      [
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36",
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/155.0.0.0 Safari/537.36",
        "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/155.0.0.0 Mobile Safari/537.36"
      ],
      (userAgent) =>
        Effect.gen(function*() {
          const { adapter, attach, attachIframe, browser, commands, viewports } = yield* popupHarness(
            "launched",
            {
              T1: { windowId: 1, width: 800, height: 600 },
              T2: { windowId: 2, width: 600, height: 334 }
            },
            userAgent
          )
          yield* attach("S1", "T1", true)
          yield* attachIframe("S1", "IF1", "F1", "T1")
          yield* browser.receive({
            sessionId: "IF1",
            method: "Page.windowOpen",
            params: {
              url: "https://cross-site.test/popup",
              windowName: "",
              windowFeatures: ["width=600", "height=300"],
              userGesture: true
            }
          })
          yield* attach("S2", "T2", true, "T1")
          assert.deepStrictEqual(
            commands.filter((command) => command.method === "Browser.getWindowForTarget"),
            [],
            `expected no confirmation window lookup for ${userAgent}`
          )
          yield* adapter.declare(
            { _tag: "UserContext", context: adapter.defaultContext },
            {
              _tag: "Override",
              override: { _tag: "Viewport", width: 700, height: 700, deviceScaleFactor: 2, mobile: false }
            }
          )
          yield* browser.lose("test complete")
          assert.deepStrictEqual(viewports("S2"), [{
            width: 700,
            height: 700,
            deviceScaleFactor: 2,
            mobile: false,
            screenWidth: 700,
            screenHeight: 700
          }])
        }).pipe(Effect.scoped),
      { discard: true }
    ))
})

describe("CDP readiness with a stylesheet awaiting received headers", () => {
  const navigations = ["goto(load)", "reload(domContentLoaded)", "goto(load) with headers after its failure"] as const
  const checkReadiness = (navigation: typeof navigations[number]) =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const browser = yield* makeBrowser
        const navigate = yield* Deferred.make<Sent>()
        const ready = yield* Queue.unbounded<void>()
        const reload = navigation === "reload(domContentLoaded)"
        const failed = navigation === "goto(load) with headers after its failure"
        const status = reload ? 200 : 304
        const statusText = reload ? "OK" : "Not Modified"
        const origin = "http://127.0.0.1"
        const url = origin + "/cached-page"
        const stylesheet = origin + "/cached.css"
        const frame = (loaderId: string, url: string, id = "T1") => ({
          id,
          loaderId,
          url,
          securityOrigin: origin,
          mimeType: "text/html"
        })
        const reply = (command: Sent, result: object) =>
          browser.receive({ id: command.id, sessionId: command.sessionId, result })
        const send = (method: string, params: object) => browser.receive({ sessionId: "S1", method, params })
        yield* Effect.gen(function*() {
          while (true) {
            const command = yield* browser.next
            if (command.method === (reload ? "Page.reload" : "Page.navigate")) {
              yield* Deferred.succeed(navigate, command)
              continue
            }
            const result = command.method === "Browser.getVersion"
              ? {
                protocolVersion: "1.3",
                product: "Chrome/155.0.8059.79",
                revision: "test",
                userAgent: "HeadlessChrome",
                jsVersion: "test"
              }
              : command.method === "Target.getBrowserContexts"
              ? { browserContextIds: [] }
              : command.method === "Page.getFrameTree"
              ? {
                frameTree: {
                  frame: command.sessionId === "S2" ? frame("other", origin, "T2") : frame("previous", url)
                }
              }
              : {}
            yield* reply(command, result)
          }
        }).pipe(Effect.forkScoped)
        const services = yield* Layer.build(BrowserImpl.layer((sink) =>
          CdpAdapter.connect(browser.transport, {
            ownership: "attached",
            sink: Effect.fnUntraced(function*(fact) {
              yield* sink(fact)
              if (fact._tag === "PageReady") yield* Queue.offer(ready, undefined)
            })
          })
        ))
        yield* browser.receive({
          method: "Target.attachedToTarget",
          params: {
            sessionId: "S1",
            targetInfo: { targetId: "T1", type: "page", title: "", url, attached: true },
            waitingForDebugger: false
          }
        })
        yield* Queue.take(ready)
        const service = Context.get(services, Browser.Browser)
        const observed = (yield* service.pages.waitFor((pages) => pages.length > 0))[0]!
        const page = yield* observed.control
        const atReadiness = yield* (reload
          ? page.reload({ waitUntil: "domContentLoaded" })
          : page.goto(url, { waitUntil: "load" })).pipe(
            Effect.andThen(NetworkResponse.history(page, { url: stylesheet })),
            Deadline.within("1 second"),
            Effect.exit,
            Effect.forkScoped
          )

        const command = yield* Deferred.await(navigate)
        yield* send("Page.frameStartedNavigating", {
          frameId: "T1",
          url,
          loaderId: "L1",
          navigationType: reload ? "reload" : "differentDocument"
        })
        yield* reply(command, reload ? {} : { frameId: "T1", loaderId: "L1", isDownload: false })
        yield* send("Page.frameNavigated", { frame: frame("L1", url), type: "Navigation" })

        // Chromium 155 can report the stylesheet's response and finish before load, followed by its ExtraInfo.
        const requestId = "1.10"
        yield* send("Network.requestWillBeSent", {
          requestId,
          loaderId: "L1",
          documentURL: url,
          request: {
            url: stylesheet,
            method: "GET",
            headers: {},
            initialPriority: "VeryHigh",
            referrerPolicy: "strict-origin-when-cross-origin"
          },
          timestamp: 1,
          wallTime: 1797774230,
          initiator: { type: "parser", url },
          type: "Stylesheet",
          frameId: "T1",
          redirectHasExtraInfo: false,
          renderBlockingBehavior: "Blocking"
        })
        yield* send("Network.responseReceived", {
          requestId,
          loaderId: "L1",
          timestamp: 1.02,
          type: "Stylesheet",
          response: {
            url: stylesheet,
            status,
            statusText,
            headers: { "x-test-reply": "3", "content-type": "text/css" },
            mimeType: "text/css",
            charset: "",
            connectionReused: true,
            connectionId: 1,
            fromDiskCache: false,
            fromServiceWorker: false,
            encodedDataLength: 251,
            protocol: "http/1.1",
            securityState: "secure"
          },
          hasExtraInfo: true,
          frameId: "T1"
        })
        if (!failed) {
          yield* send("Network.loadingFinished", { requestId, timestamp: 1.01, encodedDataLength: 251 })
        }
        if (!reload) yield* send("Page.loadEventFired", { timestamp: 1.03 })
        yield* send("Page.lifecycleEvent", {
          frameId: "T1",
          loaderId: "L1",
          name: reload ? "DOMContentLoaded" : "load",
          timestamp: 1.03
        })
        if (!reload) yield* send("Page.frameStoppedLoading", { frameId: "T1" })
        // Let the navigation and its immediate history read run as far as they can before the headers arrive.
        yield* drain
        assert.isUndefined(atReadiness.pollUnsafe())
        const requests = (yield* NetworkRequest.history(page, { url: stylesheet })).entries
        assert.lengthOf(requests, 1)
        assert.isEmpty((yield* NetworkResponse.history(page, { url: stylesheet })).entries)

        yield* browser.receive({
          method: "Target.attachedToTarget",
          params: {
            sessionId: "S2",
            targetInfo: { targetId: "T2", type: "page", title: "", url: origin, attached: true },
            waitingForDebugger: false
          }
        })
        yield* Queue.take(ready)
        const other = (yield* service.pages.waitFor((pages) => pages.length === 2)).find((other) =>
          other.id !== observed.id
        )!
        yield* browser.receive({
          sessionId: "S2",
          method: "Page.frameNavigated",
          params: { frame: frame("other-load", origin + "/other", "T2"), type: "Navigation" }
        })
        yield* browser.receive({
          sessionId: "S2",
          method: "Page.lifecycleEvent",
          params: { frameId: "T2", loaderId: "other-load", name: "load", timestamp: 1.04 }
        })
        yield* browser.delivered
        yield* drain
        const otherStatus = yield* other.status
        assert.strictEqual(otherStatus._tag === "Open" && otherStatus.document.readiness, "complete")
        assert.isUndefined(atReadiness.pollUnsafe(), "the other page can become ready while the headers are pending")

        const extraInfo = Effect.gen(function*() {
          yield* send("Network.requestWillBeSentExtraInfo", {
            requestId,
            associatedCookies: [],
            headers: { "If-Modified-Since": "Wed, 21 Oct 2015 07:28:00 GMT" }
          })
          yield* send("Network.responseReceivedExtraInfo", {
            requestId,
            blockedCookies: [],
            headers: { "x-test-reply": "3", "content-type": "text/css" },
            headersText: `HTTP/1.1 ${status} ${statusText}\r\ncontent-type: text/css\r\nx-test-reply: 3\r\n\r\n`,
            resourceIPAddressSpace: "Loopback",
            statusCode: status
          })
        })

        if (failed) {
          yield* TestClock.adjust("1 second")
          const error = Option.getOrThrow(Exit.findErrorOption(yield* Fiber.join(atReadiness)))
          assert.isTrue(Deadline.isTimeout(error), "the navigation's deadline still applies")
          yield* send("Network.loadingFailed", {
            requestId,
            timestamp: 1.05,
            type: "Stylesheet",
            errorText: "net::ERR_ABORTED",
            canceled: true
          })
          // Chromium can send the headers after the failure, so the response and the readiness still wait for them
          yield* drain
          const pending = yield* page.status
          assert.isFalse(pending._tag === "Open" && pending.document.readiness === "complete")
          assert.isEmpty((yield* NetworkResponse.history(page, { url: stylesheet })).entries)
          yield* extraInfo
          yield* page.status.waitFor((status) => status._tag === "Open" && status.document.readiness === "complete")
          const responses = (yield* NetworkResponse.history(page, { url: stylesheet })).entries
          assert.deepStrictEqual(responses.map(({ hop, status }) => [hop, status]), [[requests[0]!.hop, status]])
          const entry = Option.getOrThrow(Handles.page(page).runtime.model.hop(requests[0]!.hop))
          assert.isTrue(Deferred.isDoneUnsafe(entry.end), "the hop has already failed when readiness is published")
          return
        }

        yield* extraInfo
        const result = yield* Fiber.join(atReadiness)
        if (Exit.isFailure(result)) return yield* Effect.failCause(result.cause)
        const responses = result.value.entries
        assert.deepStrictEqual(
          responses.map((response) => ({
            hop: response.hop,
            status: response.status,
            servedBy: response.servedBy,
            headerFields: response.headerFields.map(({ name, value }) => [name, value])
          })),
          [{
            hop: requests[0]!.hop,
            status,
            servedBy: "network",
            headerFields: [["content-type", "text/css"], ["x-test-reply", "3"]]
          }],
          "stylesheet responses when navigation returns"
        )
        yield* drain
        const later = (yield* NetworkResponse.history(page, { url: stylesheet })).entries
        assert.deepStrictEqual(later, responses, "the late headers must not publish a duplicate response")
      })
    ).pipe(onTestClock)
  it.effect.each(navigations)("orders document readiness and stylesheet history for %s", checkReadiness)
})

describe("CDP readiness with a child frame's stylesheet awaiting received headers", () => {
  const scenarios = ["child", "nested", "detach", "replace", "reopen child", "domContentLoaded"] as const
  const checkReadiness = (scenario: typeof scenarios[number]) =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const browser = yield* makeBrowser
        const navigate = yield* Deferred.make<Sent>()
        const ready = yield* Deferred.make<void>()
        const origin = "http://127.0.0.1"
        const url = origin + "/cached-page"
        const child = origin + "/child-frame"
        const stylesheet = origin + "/cached.css"
        const loaded: Array<string> = []
        const frame = (loaderId: string, url: string) => ({
          id: "T1",
          loaderId,
          url,
          securityOrigin: origin,
          mimeType: "text/html"
        })
        const reply = (command: Sent, result: object) =>
          browser.receive({ id: command.id, sessionId: command.sessionId, result })
        const send = (method: string, params: object) => browser.receive({ sessionId: "S1", method, params })
        yield* Effect.gen(function*() {
          while (true) {
            const command = yield* browser.next
            if (command.method === "Page.navigate") {
              yield* Deferred.succeed(navigate, command)
              continue
            }
            const result = command.method === "Browser.getVersion"
              ? {
                protocolVersion: "1.3",
                product: "Chrome/155.0.8059.79",
                revision: "test",
                userAgent: "HeadlessChrome",
                jsVersion: "test"
              }
              : command.method === "Target.getBrowserContexts"
              ? { browserContextIds: [] }
              : command.method === "Page.getFrameTree"
              ? { frameTree: { frame: frame("previous", url) } }
              : {}
            yield* reply(command, result)
          }
        }).pipe(Effect.forkScoped)
        const services = yield* Layer.build(BrowserImpl.layer((sink) =>
          CdpAdapter.connect(browser.transport, {
            ownership: "attached",
            sink: Effect.fnUntraced(function*(fact) {
              yield* sink(fact)
              if (fact._tag === "PageReady") yield* Deferred.succeed(ready, undefined)
              if (fact._tag === "DocumentReadiness" && fact.readiness === "complete") loaded.push(fact.document)
            })
          })
        ))
        yield* browser.receive({
          method: "Target.attachedToTarget",
          params: {
            sessionId: "S1",
            targetInfo: { targetId: "T1", type: "page", title: "", url, attached: true },
            waitingForDebugger: false
          }
        })
        yield* Deferred.await(ready)
        const service = Context.get(services, Browser.Browser)
        const observed = (yield* service.pages.waitFor((pages) => pages.length > 0))[0]!
        const page = yield* observed.control
        const interactive = scenario === "domContentLoaded"
        const atReadiness = yield* page.goto(url, { waitUntil: interactive ? "domContentLoaded" : "load" }).pipe(
          Effect.andThen(NetworkResponse.history(page, { url: stylesheet })),
          Effect.forkScoped
        )

        const command = yield* Deferred.await(navigate)
        yield* send("Page.frameStartedNavigating", {
          frameId: "T1",
          url,
          loaderId: "L1",
          navigationType: "differentDocument"
        })
        yield* reply(command, { frameId: "T1", loaderId: "L1", isDownload: false })
        yield* send("Page.frameNavigated", { frame: frame("L1", url), type: "Navigation" })
        yield* send("Page.frameAttached", { frameId: "C1", parentFrameId: "T1" })
        yield* send("Page.frameNavigated", {
          frame: { ...frame("CL1", child), id: "C1", parentId: "T1" },
          type: "Navigation"
        })
        const nested = scenario === "nested" || scenario === "detach" || scenario === "replace"
        const requestFrame = nested ? "C2" : "C1"
        const requestLoader = nested ? "CL2" : "CL1"
        const requestPage = nested ? origin + "/nested-frame" : child
        if (nested) {
          yield* send("Page.frameAttached", { frameId: requestFrame, parentFrameId: "C1" })
          yield* send("Page.frameNavigated", {
            frame: { ...frame(requestLoader, requestPage), id: requestFrame, parentId: "C1" },
            type: "Navigation"
          })
        }

        // Chromium 155 can report the stylesheet's response and finish before load, followed by its ExtraInfo.
        const requestId = "1.10"
        yield* send("Network.requestWillBeSent", {
          requestId,
          loaderId: requestLoader,
          documentURL: requestPage,
          request: {
            url: stylesheet,
            method: "GET",
            headers: {},
            initialPriority: "VeryHigh",
            referrerPolicy: "strict-origin-when-cross-origin"
          },
          timestamp: 1,
          wallTime: 1797774230,
          initiator: { type: "parser", url: requestPage },
          type: "Stylesheet",
          frameId: requestFrame,
          redirectHasExtraInfo: false,
          renderBlockingBehavior: "Blocking"
        })
        yield* send("Network.responseReceived", {
          requestId,
          loaderId: requestLoader,
          timestamp: 1.02,
          type: "Stylesheet",
          response: {
            url: stylesheet,
            status: 304,
            statusText: "Not Modified",
            headers: { "x-test-reply": "3", "content-type": "text/css" },
            mimeType: "text/css",
            charset: "",
            connectionReused: true,
            connectionId: 1,
            fromDiskCache: false,
            fromServiceWorker: false,
            encodedDataLength: 251,
            protocol: "http/1.1",
            securityState: "secure"
          },
          hasExtraInfo: true,
          frameId: requestFrame
        })
        yield* send("Network.loadingFinished", { requestId, timestamp: 1.01, encodedDataLength: 251 })
        if (nested) {
          yield* send("Page.lifecycleEvent", {
            frameId: requestFrame,
            loaderId: requestLoader,
            name: "load",
            timestamp: 1.024
          })
        }
        yield* send("Page.lifecycleEvent", { frameId: "C1", loaderId: "CL1", name: "load", timestamp: 1.025 })
        yield* send("Page.frameStoppedLoading", { frameId: "C1" })
        if (scenario === "reopen child") {
          yield* send("Page.documentOpened", { frame: { ...frame("CL1", child), id: "C1", parentId: "T1" } })
        }
        if (!interactive) yield* send("Page.loadEventFired", { timestamp: 1.03 })
        yield* send("Page.lifecycleEvent", {
          frameId: "T1",
          loaderId: "L1",
          name: interactive ? "DOMContentLoaded" : "load",
          timestamp: 1.03
        })
        if (!interactive) yield* send("Page.frameStoppedLoading", { frameId: "T1" })
        // Let goto and its immediate history read run as far as they can before delivering the received headers.
        yield* drain
        const requests = (yield* NetworkRequest.history(page, { url: stylesheet })).entries
        assert.lengthOf(requests, 1)

        if (interactive || scenario === "reopen child") {
          assert.isDefined(atReadiness.pollUnsafe(), "readiness has no dependency on the held response")
          assert.isEmpty((yield* Fiber.join(atReadiness)).entries)
          assert.lengthOf(loaded, interactive ? 0 : 1)
          return
        }
        assert.isUndefined(atReadiness.pollUnsafe(), "parent load waits for headers")
        if (scenario === "detach" || scenario === "replace") {
          if (scenario === "detach") {
            yield* send("Page.frameDetached", { frameId: "C1", reason: "remove" })
          } else {
            yield* send("Page.frameNavigated", { frame: frame("L2", origin + "/replacement"), type: "Navigation" })
          }
          yield* browser.delivered
          yield* drain
          if (scenario === "replace") {
            assert.isEmpty(loaded, "releasing the child response cannot publish the old parent's load")
          } else {
            assert.isDefined(atReadiness.pollUnsafe(), "removing the frame must release the parent's load")
            assert.lengthOf(loaded, 1, "only the surviving parent can publish load")
          }
          const responses = (yield* NetworkResponse.history(page, { url: stylesheet })).entries
          assert.deepStrictEqual(responses.map(({ hop, status }) => [hop, status]), [[requests[0]!.hop, 304]])
          return
        }

        yield* send("Network.requestWillBeSentExtraInfo", {
          requestId,
          associatedCookies: [],
          headers: { "If-Modified-Since": "Wed, 21 Oct 2015 07:28:00 GMT" }
        })
        yield* send("Network.responseReceivedExtraInfo", {
          requestId,
          blockedCookies: [],
          headers: { "x-test-reply": "3", "content-type": "text/css" },
          headersText: "HTTP/1.1 304 Not Modified\r\ncontent-type: text/css\r\nx-test-reply: 3\r\n\r\n",
          resourceIPAddressSpace: "Loopback",
          statusCode: 304
        })
        const responses = (yield* Fiber.join(atReadiness)).entries
        assert.deepStrictEqual(
          responses.map((response) => ({
            hop: response.hop,
            status: response.status,
            servedBy: response.servedBy,
            headerFields: response.headerFields.map(({ name, value }) => [name, value])
          })),
          [{
            hop: requests[0]!.hop,
            status: 304,
            servedBy: "network",
            headerFields: [["content-type", "text/css"], ["x-test-reply", "3"]]
          }],
          "stylesheet responses at goto(load) return"
        )
        yield* drain
        const later = (yield* NetworkResponse.history(page, { url: stylesheet })).entries
        assert.deepStrictEqual(later, responses, "the late headers must not publish a duplicate response")
        assert.lengthOf(loaded, nested ? 3 : 2)
      })
    )
  it.effect("includes a child frame's revalidated stylesheet in response history when goto(load) returns", () =>
    checkReadiness("child"))
  it.effect.each(scenarios.slice(1))("handles a held descendant stylesheet with %s", checkReadiness)
})

describe("CDP evaluation returning while a document response waits for ExtraInfo", () => {
  // Chromium sends Network.responseReceivedExtraInfo from the network service over an independent pipe, so a
  // same-site child frame's ExtraInfo can arrive after Page.frameNavigated, Network.loadingFinished, and the
  // Runtime.callFunctionOn reply that awaited frame.onload. Because the document's held response keeps
  // DocumentCommitted and NavigationEnded behind an unfilled FactBuffer place, returning before delivery lets
  // PageNavigation.history and page.frames observe the frame before the commit that evaluation awaited.
  it.effect("holds evaluateInMainWorld until a child frame's held document commit and navigation reach the model", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const browser = yield* makeBrowser
        const ready = yield* Deferred.make<void>()
        const calls = yield* Queue.unbounded<Sent>()
        const top = "http://127.0.0.1/top"
        const first = "http://127.0.0.1/first"
        const second = "http://127.0.0.1/second"
        const reply = (command: Sent, result: object = {}) =>
          browser.receive({ id: command.id, sessionId: command.sessionId, result })
        const send = (method: string, params: object) => browser.receive({ sessionId: "S1", method, params })
        yield* Effect.gen(function*() {
          while (true) {
            const command = yield* browser.next
            if (command.method === "Runtime.callFunctionOn") {
              yield* Queue.offer(calls, command)
              continue
            }
            if (command.method === "Runtime.enable" && command.sessionId === "S1") {
              yield* send("Runtime.executionContextCreated", {
                context: {
                  id: 1,
                  origin: "http://127.0.0.1",
                  name: "",
                  uniqueId: "main-1",
                  auxData: { isDefault: true, type: "default", frameId: "T1" }
                }
              })
            }
            const result = command.method === "Browser.getVersion"
              ? {
                protocolVersion: "1.3",
                product: "Chrome/155.0.8059.79",
                revision: "test",
                userAgent: "HeadlessChrome",
                jsVersion: "test"
              }
              : command.method === "Target.getBrowserContexts"
              ? { browserContextIds: [] }
              : command.method === "Page.getFrameTree"
              ? {
                frameTree: {
                  frame: {
                    id: "T1",
                    loaderId: "TOP",
                    url: top,
                    securityOrigin: "http://127.0.0.1",
                    mimeType: "text/html"
                  }
                }
              }
              : {}
            yield* reply(command, result)
          }
        }).pipe(Effect.forkScoped)
        const services = yield* Layer.build(BrowserImpl.layer((sink) =>
          CdpAdapter.connect(browser.transport, {
            ownership: "attached",
            sink: Effect.fnUntraced(function*(fact) {
              yield* sink(fact)
              if (fact._tag === "PageReady") yield* Deferred.succeed(ready, undefined)
            })
          })
        ))
        yield* browser.receive({
          method: "Target.attachedToTarget",
          params: {
            sessionId: "S1",
            targetInfo: { targetId: "T1", type: "page", title: "", url: top, attached: true },
            waitingForDebugger: false
          }
        })
        yield* Deferred.await(ready)
        const service = Context.get(services, Browser.Browser)
        const observed = (yield* service.pages.waitFor((pages) => pages.length > 0))[0]!
        const page = yield* observed.control

        const deliverChildLoad = Effect.fnUntraced(function*(
          call: Sent,
          options: {
            readonly attach: boolean
            readonly loaderId: string
            readonly url: string
            readonly timestamp: number
          }
        ) {
          if (options.attach) {
            yield* send("Page.frameAttached", { frameId: "C1", parentFrameId: "T1" })
          }
          yield* send("Page.frameStartedNavigating", {
            frameId: "C1",
            url: options.url,
            loaderId: options.loaderId,
            navigationType: "differentDocument"
          })
          yield* send("Network.requestWillBeSent", {
            requestId: options.loaderId,
            loaderId: options.loaderId,
            documentURL: options.url,
            request: {
              url: options.url,
              method: "GET",
              headers: { "User-Agent": "HeadlessChrome/155.0.0.0" },
              mixedContentType: "none",
              initialPriority: "VeryHigh",
              referrerPolicy: "strict-origin-when-cross-origin",
              isSameSite: true
            },
            timestamp: options.timestamp,
            wallTime: 1795492800 + options.timestamp,
            initiator: { type: "script" },
            redirectHasExtraInfo: false,
            type: "Document",
            frameId: "C1",
            hasUserGesture: false
          })
          yield* send("Network.responseReceived", {
            requestId: options.loaderId,
            loaderId: options.loaderId,
            timestamp: options.timestamp + 0.01,
            type: "Document",
            response: {
              url: options.url,
              status: 200,
              statusText: "OK",
              headers: { "content-type": "text/html; charset=utf-8" },
              mimeType: "text/html",
              charset: "utf-8",
              connectionReused: true,
              connectionId: 1,
              remoteIPAddress: "127.0.0.1",
              remotePort: 80,
              fromDiskCache: false,
              fromServiceWorker: false,
              fromPrefetchCache: false,
              encodedDataLength: 100,
              protocol: "http/1.1",
              securityState: "insecure"
            },
            hasExtraInfo: true,
            frameId: "C1"
          })
          yield* send("Page.frameNavigated", {
            frame: {
              id: "C1",
              parentId: "T1",
              loaderId: options.loaderId,
              name: "",
              url: options.url,
              securityOrigin: "http://127.0.0.1",
              mimeType: "text/html"
            },
            type: "Navigation"
          })
          yield* send("Network.loadingFinished", {
            requestId: options.loaderId,
            timestamp: options.timestamp + 0.02,
            encodedDataLength: 120
          })
          yield* send("Page.lifecycleEvent", {
            frameId: "C1",
            loaderId: options.loaderId,
            name: "DOMContentLoaded",
            timestamp: options.timestamp + 0.021
          })
          yield* reply(call, { result: { type: "undefined" } })
        })

        const deliverExtraInfo = Effect.fnUntraced(function*(
          requestId: string,
          cookie: string,
          requestTime: number
        ) {
          yield* send("Network.requestWillBeSentExtraInfo", {
            requestId,
            associatedCookies: [],
            headers: { Host: "127.0.0.1", "User-Agent": "HeadlessChrome/155.0.0.0" },
            connectTiming: { requestTime }
          })
          yield* send("Network.responseReceivedExtraInfo", {
            requestId,
            blockedCookies: [],
            headers: { "content-type": "text/html; charset=utf-8", "set-cookie": cookie },
            resourceIPAddressSpace: "Loopback",
            statusCode: 200,
            headersText: `HTTP/1.1 200 OK\r\ncontent-type: text/html; charset=utf-8\r\nset-cookie: ${cookie}\r\n\r\n`,
            cookiePartitionKeyOpaque: false,
            exemptedCookies: []
          })
        })

        const eval1 = yield* page.evaluateInMainWorld(() => undefined).pipe(Effect.forkScoped)
        const call1 = yield* Queue.take(calls)
        yield* deliverChildLoad(call1, { attach: true, loaderId: "L1", url: first, timestamp: 100.1 })
        yield* browser.delivered
        yield* drain
        const eval1ReturnedEarly = eval1.pollUnsafe() !== undefined
        let before: number
        let framesAfterFirst: ReadonlyArray<string>
        if (eval1ReturnedEarly) {
          yield* Fiber.join(eval1)
          before = (yield* PageNavigation.history(page, { frames: "all" })).entries.length
          framesAfterFirst = (yield* page.frames).children.map((child) => child.url)
          yield* deliverExtraInfo("L1", "first=1", 100.1)
          yield* browser.delivered
          yield* drain
        } else {
          yield* deliverExtraInfo("L1", "first=1", 100.1)
          yield* Fiber.join(eval1)
          before = (yield* PageNavigation.history(page, { frames: "all" })).entries.length
          framesAfterFirst = (yield* page.frames).children.map((child) => child.url)
        }

        const eval2 = yield* page.evaluateInMainWorld(() => undefined).pipe(Effect.forkScoped)
        const call2 = yield* Queue.take(calls)
        yield* deliverChildLoad(call2, { attach: false, loaderId: "L2", url: second, timestamp: 100.2 })
        yield* browser.delivered
        yield* drain
        const eval2ReturnedEarly = eval2.pollUnsafe() !== undefined
        let afterHistory: ReadonlyArray<PageNavigation.PageNavigation>
        let framesAfterSecond: ReadonlyArray<string>
        if (eval2ReturnedEarly) {
          yield* Fiber.join(eval2)
          afterHistory = (yield* PageNavigation.history(page, { frames: "all" })).entries
          framesAfterSecond = (yield* page.frames).children.map((child) => child.url)
          yield* deliverExtraInfo("L2", "second=2", 100.2)
          yield* browser.delivered
          yield* drain
        } else {
          yield* deliverExtraInfo("L2", "second=2", 100.2)
          yield* Fiber.join(eval2)
          afterHistory = (yield* PageNavigation.history(page, { frames: "all" })).entries
          framesAfterSecond = (yield* page.frames).children.map((child) => child.url)
        }
        const after = afterHistory.slice(before)

        assert.deepStrictEqual(after.map((entry) => entry.url), [second])
        assert.isFalse(eval1ReturnedEarly, "first evaluation returned before its child frame's ExtraInfo arrived")
        assert.isFalse(eval2ReturnedEarly, "second evaluation returned before its child frame's ExtraInfo arrived")
        assert.deepStrictEqual(framesAfterFirst, [first])
        assert.deepStrictEqual(framesAfterSecond, [second])
        const cookies = afterHistory.map((entry) => {
          assert(entry._tag === "Committed")
          assert(Option.isSome(entry.response))
          return entry.response.value.headers["set-cookie"]
        })
        assert.deepStrictEqual(cookies, ["first=1", "second=2"])
      })
    ).pipe(onTestClock))

  it.effect(
    "times out evaluateHandleInMainWorld with Deadline.Timeout and releases its remote object when held ExtraInfo never arrives",
    () =>
      withProtocolScheduler((drain) =>
        Effect.gen(function*() {
          const browser = yield* makeBrowser
          const ready = yield* Deferred.make<void>()
          const calls = yield* Queue.unbounded<Sent>()
          const released: Array<string> = []
          const top = "http://127.0.0.1/top"
          const child = "http://127.0.0.1/child"
          const reply = (command: Sent, result: object = {}) =>
            browser.receive({ id: command.id, sessionId: command.sessionId, result })
          const send = (method: string, params: object) => browser.receive({ sessionId: "S1", method, params })
          yield* Effect.gen(function*() {
            while (true) {
              const command = yield* browser.next
              if (command.method === "Runtime.callFunctionOn") {
                yield* Queue.offer(calls, command)
                continue
              }
              if (command.method === "Runtime.releaseObject") {
                const params = command.params as { readonly objectId?: string } | undefined
                if (params?.objectId !== undefined) released.push(params.objectId)
              }
              if (command.method === "Runtime.enable" && command.sessionId === "S1") {
                yield* send("Runtime.executionContextCreated", {
                  context: {
                    id: 1,
                    origin: "http://127.0.0.1",
                    name: "",
                    uniqueId: "main-1",
                    auxData: { isDefault: true, type: "default", frameId: "T1" }
                  }
                })
              }
              const result = command.method === "Browser.getVersion"
                ? {
                  protocolVersion: "1.3",
                  product: "Chrome/155.0.8059.79",
                  revision: "test",
                  userAgent: "HeadlessChrome",
                  jsVersion: "test"
                }
                : command.method === "Target.getBrowserContexts"
                ? { browserContextIds: [] }
                : command.method === "Page.getFrameTree"
                ? {
                  frameTree: {
                    frame: {
                      id: "T1",
                      loaderId: "TOP",
                      url: top,
                      securityOrigin: "http://127.0.0.1",
                      mimeType: "text/html"
                    }
                  }
                }
                : {}
              yield* reply(command, result)
            }
          }).pipe(Effect.forkScoped)
          const services = yield* Layer.build(BrowserImpl.layer((sink) =>
            CdpAdapter.connect(browser.transport, {
              ownership: "attached",
              sink: Effect.fnUntraced(function*(fact) {
                yield* sink(fact)
                if (fact._tag === "PageReady") yield* Deferred.succeed(ready, undefined)
              })
            })
          ))
          yield* browser.receive({
            method: "Target.attachedToTarget",
            params: {
              sessionId: "S1",
              targetInfo: { targetId: "T1", type: "page", title: "", url: top, attached: true },
              waitingForDebugger: false
            }
          })
          yield* Deferred.await(ready)
          const service = Context.get(services, Browser.Browser)
          const page = yield* (yield* service.pages.waitFor((pages) => pages.length > 0))[0]!.control

          const evaluating = yield* page.evaluateHandleInMainWorld(() => ({ ok: true })).pipe(
            Deadline.within("1 second"),
            Effect.flip,
            Effect.forkScoped
          )
          const call = yield* Queue.take(calls)
          yield* send("Page.frameAttached", { frameId: "C1", parentFrameId: "T1" })
          yield* send("Page.frameStartedNavigating", {
            frameId: "C1",
            url: child,
            loaderId: "L1",
            navigationType: "differentDocument"
          })
          yield* send("Network.requestWillBeSent", {
            requestId: "L1",
            loaderId: "L1",
            documentURL: child,
            request: {
              url: child,
              method: "GET",
              headers: {},
              mixedContentType: "none",
              initialPriority: "VeryHigh",
              referrerPolicy: "strict-origin-when-cross-origin",
              isSameSite: true
            },
            timestamp: 100.1,
            wallTime: 1795492900.1,
            initiator: { type: "script" },
            redirectHasExtraInfo: false,
            type: "Document",
            frameId: "C1",
            hasUserGesture: false
          })
          yield* send("Network.responseReceived", {
            requestId: "L1",
            loaderId: "L1",
            timestamp: 100.11,
            type: "Document",
            response: {
              url: child,
              status: 200,
              statusText: "OK",
              headers: { "content-type": "text/html" },
              mimeType: "text/html",
              charset: "utf-8",
              connectionReused: true,
              connectionId: 1,
              remoteIPAddress: "127.0.0.1",
              remotePort: 80,
              fromDiskCache: false,
              fromServiceWorker: false,
              fromPrefetchCache: false,
              encodedDataLength: 100,
              protocol: "http/1.1",
              securityState: "insecure"
            },
            hasExtraInfo: true,
            frameId: "C1"
          })
          yield* send("Page.frameNavigated", {
            frame: {
              id: "C1",
              parentId: "T1",
              loaderId: "L1",
              name: "",
              url: child,
              securityOrigin: "http://127.0.0.1",
              mimeType: "text/html"
            },
            type: "Navigation"
          })
          yield* send("Network.loadingFinished", { requestId: "L1", timestamp: 100.12, encodedDataLength: 120 })
          yield* reply(call, { result: { type: "object", objectId: "held-handle-1", description: "Object" } })
          yield* browser.delivered
          yield* drain
          assert.isUndefined(evaluating.pollUnsafe())
          assert.deepStrictEqual(released, [])

          yield* TestClock.adjust("1 second")
          yield* drain
          const error = yield* Fiber.join(evaluating)
          assert.isTrue(Deadline.isTimeout(error))
          yield* drain
          assert.deepStrictEqual(released, ["held-handle-1"])
        })
      ).pipe(onTestClock)
  )

  it.effect("does not block closePage while a document response is held and unblocks a waiting evaluation", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const browser = yield* makeBrowser
        const ready = yield* Deferred.make<void>()
        const calls = yield* Queue.unbounded<Sent>()
        const top = "http://127.0.0.1/top"
        const child = "http://127.0.0.1/child"
        const reply = (command: Sent, result: object = {}) =>
          browser.receive({ id: command.id, sessionId: command.sessionId, result })
        const send = (method: string, params: object) => browser.receive({ sessionId: "S1", method, params })
        yield* Effect.gen(function*() {
          while (true) {
            const command = yield* browser.next
            if (command.method === "Runtime.callFunctionOn") {
              yield* Queue.offer(calls, command)
              continue
            }
            if (command.method === "Runtime.enable" && command.sessionId === "S1") {
              yield* send("Runtime.executionContextCreated", {
                context: {
                  id: 1,
                  origin: "http://127.0.0.1",
                  name: "",
                  uniqueId: "main-1",
                  auxData: { isDefault: true, type: "default", frameId: "T1" }
                }
              })
            }
            if (command.method === "Target.closeTarget") {
              yield* reply(command, { success: true })
              yield* browser.receive({
                method: "Target.detachedFromTarget",
                params: { sessionId: "S1", targetId: "T1" }
              })
              continue
            }
            const result = command.method === "Browser.getVersion"
              ? {
                protocolVersion: "1.3",
                product: "Chrome/155.0.8059.79",
                revision: "test",
                userAgent: "HeadlessChrome",
                jsVersion: "test"
              }
              : command.method === "Target.getBrowserContexts"
              ? { browserContextIds: [] }
              : command.method === "Page.getFrameTree"
              ? {
                frameTree: {
                  frame: {
                    id: "T1",
                    loaderId: "TOP",
                    url: top,
                    securityOrigin: "http://127.0.0.1",
                    mimeType: "text/html"
                  }
                }
              }
              : command.method === "Page.getNavigationHistory"
              ? {
                currentIndex: 0,
                entries: [{ id: 1, url: top, userTypedURL: top, title: "", transitionType: "typed" }]
              }
              : {}
            yield* reply(command, result)
          }
        }).pipe(Effect.forkScoped)
        const services = yield* Layer.build(BrowserImpl.layer((sink) =>
          CdpAdapter.connect(browser.transport, {
            ownership: "attached",
            sink: Effect.fnUntraced(function*(fact) {
              yield* sink(fact)
              if (fact._tag === "PageReady") yield* Deferred.succeed(ready, undefined)
            })
          })
        ))
        yield* browser.receive({
          method: "Target.attachedToTarget",
          params: {
            sessionId: "S1",
            targetInfo: { targetId: "T1", type: "page", title: "", url: top, attached: true },
            waitingForDebugger: false
          }
        })
        yield* Deferred.await(ready)
        const service = Context.get(services, Browser.Browser)
        const page = yield* (yield* service.pages.waitFor((pages) => pages.length > 0))[0]!.control

        const evaluating = yield* page.evaluateInMainWorld(() => "done").pipe(Effect.forkScoped)
        const call = yield* Queue.take(calls)
        yield* send("Page.frameAttached", { frameId: "C1", parentFrameId: "T1" })
        yield* send("Page.frameStartedNavigating", {
          frameId: "C1",
          url: child,
          loaderId: "L1",
          navigationType: "differentDocument"
        })
        yield* send("Network.requestWillBeSent", {
          requestId: "L1",
          loaderId: "L1",
          documentURL: child,
          request: {
            url: child,
            method: "GET",
            headers: {},
            mixedContentType: "none",
            initialPriority: "VeryHigh",
            referrerPolicy: "strict-origin-when-cross-origin",
            isSameSite: true
          },
          timestamp: 100.1,
          wallTime: 1795492900.1,
          initiator: { type: "script" },
          redirectHasExtraInfo: false,
          type: "Document",
          frameId: "C1",
          hasUserGesture: false
        })
        yield* send("Network.responseReceived", {
          requestId: "L1",
          loaderId: "L1",
          timestamp: 100.11,
          type: "Document",
          response: {
            url: child,
            status: 200,
            statusText: "OK",
            headers: { "content-type": "text/html" },
            mimeType: "text/html",
            charset: "utf-8",
            connectionReused: true,
            connectionId: 1,
            remoteIPAddress: "127.0.0.1",
            remotePort: 80,
            fromDiskCache: false,
            fromServiceWorker: false,
            fromPrefetchCache: false,
            encodedDataLength: 100,
            protocol: "http/1.1",
            securityState: "insecure"
          },
          hasExtraInfo: true,
          frameId: "C1"
        })
        yield* send("Page.frameNavigated", {
          frame: {
            id: "C1",
            parentId: "T1",
            loaderId: "L1",
            name: "",
            url: child,
            securityOrigin: "http://127.0.0.1",
            mimeType: "text/html"
          },
          type: "Navigation"
        })
        yield* send("Network.loadingFinished", { requestId: "L1", timestamp: 100.12, encodedDataLength: 120 })
        yield* reply(call, {
          result: { type: "string", value: "done", deepSerializedValue: { type: "string", value: "done" } }
        })
        yield* browser.delivered
        yield* drain
        assert.isUndefined(evaluating.pollUnsafe())

        yield* page.close().pipe(Deadline.within("1 second"))
        assert.strictEqual(yield* Fiber.join(evaluating), "done")
      })
    ).pipe(onTestClock))

  it.effect(
    "waits in dispatchInput for held facts on single-click and general paths without sending a duplicate mouseReleased on timeout",
    () =>
      withProtocolScheduler((drain) =>
        Effect.gen(function*() {
          const browser = yield* makeBrowser
          const ready = yield* Deferred.make<void>()
          const facts: Array<Adapter.Fact> = []
          const mouseTypes: Array<string> = []
          const top = "http://127.0.0.1/top"
          const next = "http://127.0.0.1/next"
          const child = "http://127.0.0.1/child"
          const reply = (command: Sent, result: object = {}) =>
            browser.receive({ id: command.id, sessionId: command.sessionId, result })
          const send = (method: string, params: object) => browser.receive({ sessionId: "S1", method, params })
          yield* Effect.gen(function*() {
            while (true) {
              const command = yield* browser.next
              if (command.method === "Input.dispatchMouseEvent") {
                const params = command.params as { readonly type?: string } | undefined
                if (params?.type !== undefined) mouseTypes.push(params.type)
              }
              if (command.method === "Runtime.enable" && command.sessionId === "S1") {
                yield* send("Runtime.executionContextCreated", {
                  context: {
                    id: 1,
                    origin: "http://127.0.0.1",
                    name: "",
                    uniqueId: "main-1",
                    auxData: { isDefault: true, type: "default", frameId: "T1" }
                  }
                })
              }
              const result = command.method === "Browser.getVersion"
                ? {
                  protocolVersion: "1.3",
                  product: "Chrome/155.0.8059.79",
                  revision: "test",
                  userAgent: "HeadlessChrome",
                  jsVersion: "test"
                }
                : command.method === "Target.getBrowserContexts"
                ? { browserContextIds: [] }
                : command.method === "Page.getFrameTree"
                ? {
                  frameTree: {
                    frame: {
                      id: "T1",
                      loaderId: "TOP",
                      url: top,
                      securityOrigin: "http://127.0.0.1",
                      mimeType: "text/html"
                    }
                  }
                }
                : {}
              yield* reply(command, result)
            }
          }).pipe(Effect.forkScoped)
          const adapter = yield* CdpAdapter.connect(browser.transport, {
            ownership: "attached",
            sink: (fact) =>
              Effect.sync(() => {
                facts.push(fact)
                if (fact._tag === "PageReady") Deferred.doneUnsafe(ready, Effect.void)
              })
          })
          yield* browser.receive({
            method: "Target.attachedToTarget",
            params: {
              sessionId: "S1",
              targetInfo: { targetId: "T1", type: "page", title: "", url: top, attached: true },
              waitingForDebugger: false
            }
          })
          yield* Deferred.await(ready)
          const pageReady = facts.find((fact) => fact._tag === "PageReady")
          assert(pageReady !== undefined && pageReady._tag === "PageReady")
          const pageId = pageReady.page

          // Hold a top-level document response while the page has no child frames so dispatchInput takes singleClick.
          yield* send("Page.frameStartedNavigating", {
            frameId: "T1",
            url: next,
            loaderId: "L1",
            navigationType: "differentDocument"
          })
          yield* send("Network.requestWillBeSent", {
            requestId: "L1",
            loaderId: "L1",
            documentURL: next,
            request: {
              url: next,
              method: "GET",
              headers: {},
              mixedContentType: "none",
              initialPriority: "VeryHigh",
              referrerPolicy: "strict-origin-when-cross-origin",
              isSameSite: true
            },
            timestamp: 100.1,
            wallTime: 1795492900.1,
            initiator: { type: "other" },
            redirectHasExtraInfo: false,
            type: "Document",
            frameId: "T1",
            hasUserGesture: false
          })
          yield* send("Network.responseReceived", {
            requestId: "L1",
            loaderId: "L1",
            timestamp: 100.11,
            type: "Document",
            response: {
              url: next,
              status: 200,
              statusText: "OK",
              headers: { "content-type": "text/html" },
              mimeType: "text/html",
              charset: "utf-8",
              connectionReused: true,
              connectionId: 1,
              remoteIPAddress: "127.0.0.1",
              remotePort: 80,
              fromDiskCache: false,
              fromServiceWorker: false,
              fromPrefetchCache: false,
              encodedDataLength: 100,
              protocol: "http/1.1",
              securityState: "insecure"
            },
            hasExtraInfo: true,
            frameId: "T1"
          })
          yield* send("Page.frameNavigated", {
            frame: {
              id: "T1",
              loaderId: "L1",
              name: "",
              url: next,
              securityOrigin: "http://127.0.0.1",
              mimeType: "text/html"
            },
            type: "Navigation"
          })
          yield* send("Network.loadingFinished", { requestId: "L1", timestamp: 100.12, encodedDataLength: 120 })
          yield* browser.delivered
          yield* drain

          const none = { alt: false, control: false, meta: false, shift: false }
          const click: ReadonlyArray<Adapter.InputEvent> = [
            { _tag: "Mouse", type: "move", x: 10, y: 10, button: "none", clickCount: 0, modifiers: none, buttons: 0 },
            { _tag: "Mouse", type: "down", x: 10, y: 10, button: "left", clickCount: 1, modifiers: none, buttons: 1 },
            { _tag: "Mouse", type: "up", x: 10, y: 10, button: "left", clickCount: 1, modifiers: none, buttons: 0 }
          ]
          const at = yield* BrowserClock.after(1000)
          const timedOut = yield* adapter.dispatchInput(pageId, click).pipe(
            Effect.provideService(ProtocolClient.CommandDeadline, Option.some(at)),
            Effect.flip,
            Effect.forkScoped
          )
          yield* drain
          assert.deepStrictEqual(mouseTypes, ["mouseMoved", "mousePressed", "mouseReleased"])
          assert.isUndefined(timedOut.pollUnsafe())
          yield* TestClock.adjust("1 second")
          yield* drain
          const error = yield* Fiber.join(timedOut)
          assert.strictEqual(error.reason._tag, "Protocol")
          if (error.reason._tag === "Protocol") assert.strictEqual(error.reason.error.reason._tag, "NoReply")
          // Delivery timeout happens after the click's onError block, so no duplicate mouseReleased is sent.
          assert.deepStrictEqual(mouseTypes, ["mouseMoved", "mousePressed", "mouseReleased"])

          const clicking = yield* adapter.dispatchInput(pageId, click).pipe(Effect.forkScoped)
          yield* drain
          assert.isUndefined(clicking.pollUnsafe())
          yield* send("Network.responseReceivedExtraInfo", {
            requestId: "L1",
            blockedCookies: [],
            headers: { "content-type": "text/html", "set-cookie": "top=1" },
            resourceIPAddressSpace: "Loopback",
            statusCode: 200
          })
          yield* Fiber.join(clicking)
          assert.isTrue(facts.some((fact) => fact._tag === "DocumentCommitted" && fact.url === next))

          // Now hold a child frame's document response and verify the general dispatchInput path waits too.
          yield* send("Page.frameAttached", { frameId: "C1", parentFrameId: "T1" })
          yield* send("Page.frameStartedNavigating", {
            frameId: "C1",
            url: child,
            loaderId: "L2",
            navigationType: "differentDocument"
          })
          yield* send("Network.requestWillBeSent", {
            requestId: "L2",
            loaderId: "L2",
            documentURL: child,
            request: {
              url: child,
              method: "GET",
              headers: {},
              mixedContentType: "none",
              initialPriority: "VeryHigh",
              referrerPolicy: "strict-origin-when-cross-origin",
              isSameSite: true
            },
            timestamp: 100.2,
            wallTime: 1795492900.2,
            initiator: { type: "script" },
            redirectHasExtraInfo: false,
            type: "Document",
            frameId: "C1",
            hasUserGesture: false
          })
          yield* send("Network.responseReceived", {
            requestId: "L2",
            loaderId: "L2",
            timestamp: 100.21,
            type: "Document",
            response: {
              url: child,
              status: 200,
              statusText: "OK",
              headers: { "content-type": "text/html" },
              mimeType: "text/html",
              charset: "utf-8",
              connectionReused: true,
              connectionId: 1,
              remoteIPAddress: "127.0.0.1",
              remotePort: 80,
              fromDiskCache: false,
              fromServiceWorker: false,
              fromPrefetchCache: false,
              encodedDataLength: 100,
              protocol: "http/1.1",
              securityState: "insecure"
            },
            hasExtraInfo: true,
            frameId: "C1"
          })
          yield* send("Page.frameNavigated", {
            frame: {
              id: "C1",
              parentId: "T1",
              loaderId: "L2",
              name: "",
              url: child,
              securityOrigin: "http://127.0.0.1",
              mimeType: "text/html"
            },
            type: "Navigation"
          })
          yield* send("Network.loadingFinished", { requestId: "L2", timestamp: 100.22, encodedDataLength: 120 })
          yield* browser.delivered
          yield* drain

          const keying = yield* adapter.dispatchInput(pageId, [{
            _tag: "Key",
            type: "down",
            key: "a",
            code: "KeyA",
            text: Option.some("a"),
            modifiers: none,
            autoRepeat: false
          }]).pipe(Effect.forkScoped)
          yield* drain
          assert.isUndefined(keying.pollUnsafe())
          yield* send("Network.responseReceivedExtraInfo", {
            requestId: "L2",
            blockedCookies: [],
            headers: { "content-type": "text/html", "set-cookie": "child=1" },
            resourceIPAddressSpace: "Loopback",
            statusCode: 200
          })
          yield* Fiber.join(keying)
          assert.isTrue(facts.some((fact) => fact._tag === "DocumentCommitted" && fact.url === child))
        })
      ).pipe(onTestClock)
  )

  it.effect("waits in createPage, settled, contentFrame, and realm for held document facts", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const browser = yield* makeBrowser
        const ready = yield* Deferred.make<void>()
        const facts: Array<Adapter.Fact> = []
        const top = "http://127.0.0.1/top"
        const child = "http://127.0.0.1/child"
        const reply = (command: Sent, result: object = {}) =>
          browser.receive({ id: command.id, sessionId: command.sessionId, result })
        const send = (sessionId: string, method: string, params: object) =>
          browser.receive({ sessionId, method, params })
        yield* Effect.gen(function*() {
          while (true) {
            const command = yield* browser.next
            if (command.method === "Runtime.enable" && command.sessionId === "S1") {
              yield* send("S1", "Runtime.executionContextCreated", {
                context: {
                  id: 1,
                  origin: "http://127.0.0.1",
                  name: "",
                  uniqueId: "main-1",
                  auxData: { isDefault: true, type: "default", frameId: "T1" }
                }
              })
            }
            if (command.method === "Runtime.enable" && command.sessionId === "S2") {
              yield* send("S2", "Runtime.executionContextCreated", {
                context: {
                  id: 1,
                  origin: "null",
                  name: "",
                  uniqueId: "main-2",
                  auxData: { isDefault: true, type: "default", frameId: "T2" }
                }
              })
            }
            if (command.method === "Target.createTarget") {
              yield* browser.receive({
                method: "Target.attachedToTarget",
                params: {
                  sessionId: "S2",
                  targetInfo: { targetId: "T2", type: "page", title: "", url: "about:blank", attached: true },
                  waitingForDebugger: false
                }
              })
              yield* reply(command, { targetId: "T2" })
              continue
            }
            if (command.method === "Page.createIsolatedWorld") {
              const params = command.params as { readonly worldName?: string } | undefined
              yield* send("S1", "Runtime.executionContextCreated", {
                context: {
                  id: 2,
                  origin: "http://127.0.0.1",
                  name: params?.worldName ?? "iso",
                  uniqueId: "iso-2",
                  auxData: { isDefault: false, type: "isolated", frameId: "T1" }
                }
              })
              yield* reply(command, { executionContextId: 2 })
              continue
            }
            const result = command.method === "Browser.getVersion"
              ? {
                protocolVersion: "1.3",
                product: "Chrome/155.0.8059.79",
                revision: "test",
                userAgent: "HeadlessChrome",
                jsVersion: "test"
              }
              : command.method === "Target.getBrowserContexts"
              ? { browserContextIds: [] }
              : command.method === "Page.getFrameTree"
              ? {
                frameTree: {
                  frame: command.sessionId === "S2"
                    ? { id: "T2", loaderId: "TOP2", url: "about:blank", securityOrigin: "null", mimeType: "text/html" }
                    : {
                      id: "T1",
                      loaderId: "TOP",
                      url: top,
                      securityOrigin: "http://127.0.0.1",
                      mimeType: "text/html"
                    }
                }
              }
              : command.method === "Runtime.getIsolateId"
              ? { id: "isolate-1" }
              : command.method === "DOM.describeNode"
              ? {
                node: {
                  nodeId: 1,
                  backendNodeId: 42,
                  nodeType: 1,
                  nodeName: "IFRAME",
                  localName: "iframe",
                  nodeValue: "",
                  frameId: "C1"
                }
              }
              : {}
            yield* reply(command, result)
          }
        }).pipe(Effect.forkScoped)
        const adapter = yield* CdpAdapter.connect(browser.transport, {
          ownership: "attached",
          sink: (fact) =>
            Effect.sync(() => {
              facts.push(fact)
              if (fact._tag === "PageReady") Deferred.doneUnsafe(ready, Effect.void)
            })
        })
        yield* browser.receive({
          method: "Target.attachedToTarget",
          params: {
            sessionId: "S1",
            targetInfo: { targetId: "T1", type: "page", title: "", url: top, attached: true },
            waitingForDebugger: false
          }
        })
        yield* Deferred.await(ready)
        const pageReady = facts.find((fact) => fact._tag === "PageReady")
        const topCommitted = facts.find((fact) => fact._tag === "DocumentCommitted" && fact.url === top)
        assert(pageReady !== undefined && pageReady._tag === "PageReady")
        assert(topCommitted !== undefined && topCommitted._tag === "DocumentCommitted")
        const pageId = pageReady.page
        const topDocId = topCommitted.document

        // Hold a child frame's document response without delivering ExtraInfo yet.
        yield* send("S1", "Page.frameAttached", { frameId: "C1", parentFrameId: "T1" })
        yield* send("S1", "Page.frameStartedNavigating", {
          frameId: "C1",
          url: child,
          loaderId: "L1",
          navigationType: "differentDocument"
        })
        yield* send("S1", "Network.requestWillBeSent", {
          requestId: "L1",
          loaderId: "L1",
          documentURL: child,
          request: {
            url: child,
            method: "GET",
            headers: {},
            mixedContentType: "none",
            initialPriority: "VeryHigh",
            referrerPolicy: "strict-origin-when-cross-origin",
            isSameSite: true
          },
          timestamp: 100.1,
          wallTime: 1795492900.1,
          initiator: { type: "script" },
          redirectHasExtraInfo: false,
          type: "Document",
          frameId: "C1",
          hasUserGesture: false
        })
        yield* send("S1", "Network.responseReceived", {
          requestId: "L1",
          loaderId: "L1",
          timestamp: 100.11,
          type: "Document",
          response: {
            url: child,
            status: 200,
            statusText: "OK",
            headers: { "content-type": "text/html" },
            mimeType: "text/html",
            charset: "utf-8",
            connectionReused: true,
            connectionId: 1,
            remoteIPAddress: "127.0.0.1",
            remotePort: 80,
            fromDiskCache: false,
            fromServiceWorker: false,
            fromPrefetchCache: false,
            encodedDataLength: 100,
            protocol: "http/1.1",
            securityState: "insecure"
          },
          hasExtraInfo: true,
          frameId: "C1"
        })
        yield* send("S1", "Page.frameNavigated", {
          frame: {
            id: "C1",
            parentId: "T1",
            loaderId: "L1",
            name: "",
            url: child,
            securityOrigin: "http://127.0.0.1",
            mimeType: "text/html"
          },
          type: "Navigation"
        })
        yield* send("S1", "Network.loadingFinished", { requestId: "L1", timestamp: 100.12, encodedDataLength: 120 })
        yield* browser.delivered
        yield* drain

        const creating = yield* adapter.createPage(adapter.defaultContext).pipe(Effect.forkScoped)
        const settling = yield* adapter.settled(pageId, Option.none()).pipe(Effect.forkScoped)
        const framing = yield* adapter.contentFrame({ document: topDocId, binding: "42" }).pipe(Effect.forkScoped)
        const realming = yield* adapter.realm(topDocId, { _tag: "Isolated", name: "iso" }).pipe(Effect.forkScoped)
        yield* browser.delivered
        yield* drain

        assert.isUndefined(creating.pollUnsafe())
        assert.isUndefined(settling.pollUnsafe())
        assert.isUndefined(framing.pollUnsafe())
        assert.isUndefined(realming.pollUnsafe())
        assert.isFalse(facts.some((fact) => fact._tag === "DocumentCommitted" && fact.url === child))

        yield* send("S1", "Network.responseReceivedExtraInfo", {
          requestId: "L1",
          blockedCookies: [],
          headers: { "content-type": "text/html", "set-cookie": "child=1" },
          resourceIPAddressSpace: "Loopback",
          statusCode: 200
        })
        const createdPage = yield* Fiber.join(creating)
        yield* Fiber.join(settling)
        const childFrame = yield* Fiber.join(framing)
        const isoRealm = yield* Fiber.join(realming)

        assert.isTrue(Option.isSome(childFrame))
        assert.isTrue(facts.some((fact) => fact._tag === "DocumentCommitted" && fact.url === child))
        assert.isTrue(facts.some((fact) => fact._tag === "PageReady" && fact.page === createdPage))
        assert.isTrue(facts.some((fact) => fact._tag === "RealmAdded" && fact.realm === isoRealm))
      })
    ).pipe(onTestClock))

  it.effect("flushes held document responses immediately when fold.lost runs", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const browser = yield* makeBrowser
        const ready = yield* Deferred.make<void>()
        const resyncStarted = yield* Deferred.make<void>()
        const facts: Array<Adapter.Fact> = []
        const top = "http://127.0.0.1/top"
        const child = "http://127.0.0.1/child"
        let treeReads = 0
        const reply = (command: Sent, result: object = {}) =>
          browser.receive({ id: command.id, sessionId: command.sessionId, result })
        const send = (method: string, params: object) => browser.receive({ sessionId: "S1", method, params })
        yield* Effect.gen(function*() {
          while (true) {
            const command = yield* browser.next
            if (command.method === "Page.getFrameTree") {
              treeReads++
              // Leave the resync snapshot's Page.getFrameTree unanswered so nothing after fold.lost can flush.
              if (treeReads > 1) {
                yield* Deferred.succeed(resyncStarted, undefined)
                continue
              }
            }
            if (command.method === "Runtime.enable" && command.sessionId === "S1") {
              yield* send("Runtime.executionContextCreated", {
                context: {
                  id: 1,
                  origin: "http://127.0.0.1",
                  name: "",
                  uniqueId: "main-1",
                  auxData: { isDefault: true, type: "default", frameId: "T1" }
                }
              })
            }
            const result = command.method === "Browser.getVersion"
              ? {
                protocolVersion: "1.3",
                product: "Chrome/155.0.8059.79",
                revision: "test",
                userAgent: "HeadlessChrome",
                jsVersion: "test"
              }
              : command.method === "Target.getBrowserContexts"
              ? { browserContextIds: [] }
              : command.method === "Page.getFrameTree"
              ? {
                frameTree: {
                  frame: {
                    id: "T1",
                    loaderId: "TOP",
                    url: top,
                    securityOrigin: "http://127.0.0.1",
                    mimeType: "text/html"
                  }
                }
              }
              : {}
            yield* reply(command, result)
          }
        }).pipe(Effect.forkScoped)
        yield* CdpAdapter.connect(browser.transport, {
          ownership: "attached",
          sink: (fact) =>
            Effect.sync(() => {
              facts.push(fact)
              if (fact._tag === "PageReady") Deferred.doneUnsafe(ready, Effect.void)
            })
        })
        yield* browser.receive({
          method: "Target.attachedToTarget",
          params: {
            sessionId: "S1",
            targetInfo: { targetId: "T1", type: "page", title: "", url: top, attached: true },
            waitingForDebugger: false
          }
        })
        yield* Deferred.await(ready)

        yield* send("Page.frameAttached", { frameId: "C1", parentFrameId: "T1" })
        yield* send("Page.frameStartedNavigating", {
          frameId: "C1",
          url: child,
          loaderId: "L1",
          navigationType: "differentDocument"
        })
        yield* send("Network.requestWillBeSent", {
          requestId: "L1",
          loaderId: "L1",
          documentURL: child,
          request: {
            url: child,
            method: "GET",
            headers: {},
            mixedContentType: "none",
            initialPriority: "VeryHigh",
            referrerPolicy: "strict-origin-when-cross-origin",
            isSameSite: true
          },
          timestamp: 100.1,
          wallTime: 1795492900.1,
          initiator: { type: "script" },
          redirectHasExtraInfo: false,
          type: "Document",
          frameId: "C1",
          hasUserGesture: false
        })
        yield* send("Network.responseReceived", {
          requestId: "L1",
          loaderId: "L1",
          timestamp: 100.11,
          type: "Document",
          response: {
            url: child,
            status: 200,
            statusText: "OK",
            headers: { "content-type": "text/html" },
            mimeType: "text/html",
            charset: "utf-8",
            connectionReused: true,
            connectionId: 1,
            remoteIPAddress: "127.0.0.1",
            remotePort: 80,
            fromDiskCache: false,
            fromServiceWorker: false,
            fromPrefetchCache: false,
            encodedDataLength: 100,
            protocol: "http/1.1",
            securityState: "insecure"
          },
          hasExtraInfo: true,
          frameId: "C1"
        })
        yield* send("Page.frameNavigated", {
          frame: {
            id: "C1",
            parentId: "T1",
            loaderId: "L1",
            name: "",
            url: child,
            securityOrigin: "http://127.0.0.1",
            mimeType: "text/html"
          },
          type: "Navigation"
        })
        yield* send("Network.loadingFinished", { requestId: "L1", timestamp: 100.12, encodedDataLength: 120 })
        yield* browser.delivered
        yield* drain
        assert.isFalse(facts.some((fact) => fact._tag === "ResponseReceived" && fact.response.url === child))
        assert.isFalse(facts.some((fact) => fact._tag === "DocumentCommitted" && fact.url === child))

        // An undecodable required event invokes fold.lost, which releases held responses and flushes immediately.
        yield* send("Page.frameAttached", { frameId: 123 })
        yield* Deferred.await(resyncStarted)
        yield* drain
        assert.isTrue(facts.some((fact) => fact._tag === "ResponseReceived" && fact.response.url === child))
        assert.isTrue(facts.some((fact) => fact._tag === "DocumentCommitted" && fact.url === child))
      })
    ).pipe(onTestClock))
})

describe("CDP paused cross-site iframe initialization", () => {
  // Replays the recorded cross-site OOPIF sequence where Chromium commits, swaps, loads and answers the parent
  // page's awaiting evaluation in one burst upon receiving `Runtime.runIfWaitingForDebugger` on the iframe session.
  it.effect("commits the cross-site document before the parent page's awaiting evaluation returns", () =>
    withProtocolScheduler(() =>
      Effect.gen(function*() {
        const browser = yield* makeBrowser
        const ready = yield* Deferred.make<Extract<Adapter.Fact, { _tag: "PageReady" }>["page"]>()
        const pageRealm = yield* Deferred.make<Extract<Adapter.Fact, { _tag: "RealmAdded" }>["realm"]>()
        const heldEval = yield* Deferred.make<Sent>()
        const facts: Array<Adapter.Fact> = []
        let child: Extract<Adapter.Fact, { _tag: "FrameAdded" }>["frame"] | undefined
        const pageUrl = "http://127.0.0.1:52990/fixture?html=%3Cp%3Emain%3C%2Fp%3E"
        const crossSiteUrl = "http://localhost:52990/fixture?html=%3Cp%3Ecross%20site%3C%2Fp%3E"
        const reply = (command: Sent, result: object = {}) =>
          browser.receive({ id: command.id, sessionId: command.sessionId, result })
        yield* Effect.gen(function*() {
          while (true) {
            const command = yield* browser.next
            if (command.method === "Runtime.callFunctionOn" && command.sessionId === "S1") {
              yield* Deferred.succeed(heldEval, command)
              continue
            }
            if (command.method === "Runtime.enable" && command.sessionId === "S1") {
              yield* browser.receive({
                sessionId: "S1",
                method: "Runtime.executionContextCreated",
                params: {
                  context: {
                    id: 1,
                    origin: "http://127.0.0.1:52990",
                    name: "",
                    uniqueId: "main-1",
                    auxData: { isDefault: true, type: "default", frameId: "T1" }
                  }
                }
              })
              yield* reply(command)
              continue
            }
            if (command.method === "Page.setLifecycleEventsEnabled" && command.sessionId === "S2") {
              yield* browser.receive({
                sessionId: "S2",
                method: "Page.lifecycleEvent",
                params: { frameId: "F2", loaderId: "INITIAL_F2", name: "commit", timestamp: 100.01 }
              })
              yield* browser.receive({
                sessionId: "S2",
                method: "Page.lifecycleEvent",
                params: { frameId: "F2", loaderId: "INITIAL_F2", name: "DOMContentLoaded", timestamp: 100.02 }
              })
              yield* reply(command)
              continue
            }
            if (command.method === "Runtime.runIfWaitingForDebugger" && command.sessionId === "S2") {
              const pendingEval = yield* Deferred.await(heldEval)
              // Deliver commit, swap, resume reply, load lifecycle, and parent evaluation reply in one burst.
              yield* browser.receive({
                sessionId: "S2",
                method: "Page.frameNavigated",
                params: {
                  frame: {
                    id: "F2",
                    parentId: "T1",
                    loaderId: "L2",
                    url: crossSiteUrl,
                    securityOrigin: "http://localhost:52990",
                    mimeType: "text/html"
                  },
                  type: "Navigation"
                }
              })
              yield* browser.receive({
                sessionId: "S1",
                method: "Page.frameDetached",
                params: { frameId: "F2", reason: "swap" }
              })
              yield* reply(command)
              yield* browser.receive({
                sessionId: "S2",
                method: "Page.loadEventFired",
                params: { timestamp: 100.2 }
              })
              yield* browser.receive({
                sessionId: "S2",
                method: "Page.lifecycleEvent",
                params: { frameId: "F2", loaderId: "L2", name: "load", timestamp: 100.2 }
              })
              yield* browser.receive({
                sessionId: "S2",
                method: "Page.frameStoppedLoading",
                params: { frameId: "F2" }
              })
              yield* reply(pendingEval, { result: { type: "undefined" } })
              continue
            }
            const result = command.method === "Browser.getVersion"
              ? {
                protocolVersion: "1.3",
                product: "Chrome/155.0.8059.79",
                revision: "test",
                userAgent: "HeadlessChrome",
                jsVersion: "test"
              }
              : command.method === "Target.getBrowserContexts"
              ? { browserContextIds: [] }
              : command.method === "Page.getFrameTree" && command.sessionId === "S1"
              ? {
                frameTree: {
                  frame: {
                    id: "T1",
                    loaderId: "L1",
                    url: pageUrl,
                    securityOrigin: "http://127.0.0.1:52990",
                    mimeType: "text/html"
                  }
                }
              }
              : command.method === "Page.getFrameTree" && command.sessionId === "S2"
              ? {
                frameTree: {
                  frame: {
                    id: "F2",
                    parentId: "T1",
                    loaderId: "INITIAL_F2",
                    url: "",
                    securityOrigin: "://",
                    mimeType: ""
                  }
                }
              }
              : command.method === "Page.addScriptToEvaluateOnNewDocument"
              ? { identifier: `script-${command.id}` }
              : {}
            yield* reply(command, result)
          }
        }).pipe(Effect.forkScoped)
        const adapter = yield* CdpAdapter.connect(browser.transport, {
          ownership: "launched",
          sink: (fact) =>
            Effect.suspend(() => {
              facts.push(fact)
              if (fact._tag === "PageReady") return Deferred.succeed(ready, fact.page).pipe(Effect.asVoid)
              if (fact._tag === "RealmAdded" && fact.kind._tag === "Window") {
                return Deferred.succeed(pageRealm, fact.realm).pipe(Effect.asVoid)
              }
              if (fact._tag === "FrameAdded") child = fact.frame
              return Effect.void
            })
        })
        yield* browser.receive({
          method: "Target.attachedToTarget",
          params: {
            sessionId: "S1",
            targetInfo: { targetId: "T1", type: "page", title: "", url: pageUrl, attached: true },
            waitingForDebugger: false
          }
        })
        yield* Deferred.await(ready)
        const realm = yield* Deferred.await(pageRealm)
        const evaluating = yield* adapter.evaluate(realm, {
          functionDeclaration: "async () => {}",
          arguments: [],
          awaitPromise: true,
          result: "value",
          userActivation: false
        }).pipe(Effect.forkScoped)
        yield* Deferred.await(heldEval)
        // Cross-site iframe attach sequence on the page session while the parent's evaluation awaits its load.
        yield* browser.receive({
          sessionId: "S1",
          method: "Page.frameAttached",
          params: { frameId: "F2", parentFrameId: "T1" }
        })
        yield* browser.receive({
          sessionId: "S1",
          method: "Page.frameStartedNavigating",
          params: {
            frameId: "F2",
            url: crossSiteUrl,
            loaderId: "L2",
            navigationType: "differentDocument"
          }
        })
        yield* browser.receive({
          sessionId: "S1",
          method: "Network.requestWillBeSent",
          params: {
            requestId: "L2",
            loaderId: "L2",
            documentURL: crossSiteUrl,
            request: {
              url: crossSiteUrl,
              method: "GET",
              headers: {},
              initialPriority: "High",
              referrerPolicy: "strict-origin-when-cross-origin"
            },
            timestamp: 100.0,
            wallTime: 1795492800.0,
            initiator: { type: "other" },
            type: "Document",
            frameId: "F2"
          }
        })
        yield* browser.receive({
          sessionId: "S1",
          method: "Network.responseReceived",
          params: {
            requestId: "L2",
            loaderId: "L2",
            timestamp: 100.005,
            type: "Document",
            response: {
              url: crossSiteUrl,
              status: 200,
              statusText: "OK",
              headers: { "content-type": "text/html" },
              mimeType: "text/html",
              charset: "utf-8",
              connectionReused: false,
              connectionId: 1,
              encodedDataLength: 20,
              securityState: "insecure"
            },
            hasExtraInfo: true,
            frameId: "F2"
          }
        })
        yield* browser.receive({
          sessionId: "S1",
          method: "Target.attachedToTarget",
          params: {
            sessionId: "S2",
            targetInfo: {
              targetId: "F2",
              type: "iframe",
              title: "",
              url: "",
              attached: true,
              parentFrameId: "T1"
            },
            waitingForDebugger: true
          }
        })
        yield* browser.receive({
          sessionId: "S1",
          method: "Network.responseReceivedExtraInfo",
          params: {
            requestId: "L2",
            blockedCookies: [],
            headers: { "content-type": "text/html" },
            resourceIPAddressSpace: "Loopback",
            statusCode: 200,
            headersText: "HTTP/1.1 200 OK\r\ncontent-type: text/html\r\n\r\n",
            cookiePartitionKeyOpaque: false,
            exemptedCookies: []
          }
        })
        yield* Fiber.join(evaluating)
        // Immediately after adapter.evaluate returns, the child frame's cross-site commit must already be applied.
        assert.isDefined(child)
        const committed = facts.filter((fact): fact is Extract<Adapter.Fact, { _tag: "DocumentCommitted" }> =>
          fact._tag === "DocumentCommitted" && fact.navigable === child
        )
        yield* browser.lose("test complete")
        assert.strictEqual(committed.at(-1)?.url, crossSiteUrl)
      })
    ))

  it.effect("resumes a paused iframe when its gate setup fails", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const ready = yield* Deferred.make<void>()
      const resumed = yield* Deferred.make<void>()
      const pageUrl = "http://127.0.0.1:52990/main"
      const reply = (command: Sent, result: object = {}) =>
        browser.receive({ id: command.id, sessionId: command.sessionId, result })
      yield* Effect.gen(function*() {
        while (true) {
          const command = yield* browser.next
          if (command.method === "Page.getFrameTree" && command.sessionId === "S2") {
            yield* browser.receive({
              id: command.id,
              sessionId: "S2",
              error: { code: -32000, message: "frame tree failed" }
            })
            continue
          }
          if (command.method === "Runtime.runIfWaitingForDebugger" && command.sessionId === "S2") {
            yield* Deferred.succeed(resumed, undefined)
            yield* reply(command)
            continue
          }
          const result = command.method === "Browser.getVersion"
            ? {
              protocolVersion: "1.3",
              product: "Chrome/155.0.8059.79",
              revision: "test",
              userAgent: "HeadlessChrome",
              jsVersion: "test"
            }
            : command.method === "Target.getBrowserContexts"
            ? { browserContextIds: [] }
            : command.method === "Page.getFrameTree"
            ? {
              frameTree: {
                frame: {
                  id: "T1",
                  loaderId: "L1",
                  url: pageUrl,
                  securityOrigin: "http://127.0.0.1:52990",
                  mimeType: "text/html"
                }
              }
            }
            : command.method === "Page.addScriptToEvaluateOnNewDocument"
            ? { identifier: `script-${command.id}` }
            : {}
          yield* reply(command, result)
        }
      }).pipe(Effect.forkScoped)
      yield* CdpAdapter.connect(browser.transport, {
        ownership: "launched",
        sink: (fact) => fact._tag === "PageReady" ? Deferred.succeed(ready, undefined).pipe(Effect.asVoid) : Effect.void
      })
      yield* browser.receive({
        method: "Target.attachedToTarget",
        params: {
          sessionId: "S1",
          targetInfo: { targetId: "T1", type: "page", title: "", url: pageUrl, attached: true },
          waitingForDebugger: false
        }
      })
      yield* Deferred.await(ready)
      yield* browser.receive({
        sessionId: "S1",
        method: "Target.attachedToTarget",
        params: {
          sessionId: "S2",
          targetInfo: {
            targetId: "F2",
            type: "iframe",
            title: "",
            url: "",
            attached: true,
            parentFrameId: "T1"
          },
          waitingForDebugger: true
        }
      })
      yield* Deferred.await(resumed)
      yield* browser.lose("test complete")
    }).pipe(Effect.scoped))

  it.effect("resumes a paused other target after its session unholds", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const resumed = yield* Deferred.make<Sent>()
      const pageAdded = yield* Deferred.make<void>()
      const reply = (command: Sent, result: object = {}) =>
        browser.receive({ id: command.id, sessionId: command.sessionId, result })
      yield* Effect.gen(function*() {
        while (true) {
          const command = yield* browser.next
          if (command.method === "Runtime.runIfWaitingForDebugger" && command.sessionId === "OTHER") {
            yield* Deferred.succeed(resumed, command)
            continue
          }
          const result = command.method === "Browser.getVersion"
            ? {
              protocolVersion: "1.3",
              product: "Chrome/155.0.8059.79",
              revision: "test",
              userAgent: "HeadlessChrome",
              jsVersion: "test"
            }
            : command.method === "Target.getBrowserContexts"
            ? { browserContextIds: [] }
            : {}
          yield* reply(command, result)
        }
      }).pipe(Effect.forkScoped)
      yield* CdpAdapter.connect(browser.transport, {
        ownership: "launched",
        sink: (fact) =>
          fact._tag === "PageAdded" ? Deferred.succeed(pageAdded, undefined).pipe(Effect.asVoid) : Effect.void
      })
      yield* browser.receive({
        method: "Target.attachedToTarget",
        params: {
          sessionId: "OTHER",
          targetInfo: { targetId: "O1", type: "other", title: "", url: "", attached: true },
          waitingForDebugger: true
        }
      })
      const resumeCommand = yield* Deferred.await(resumed)
      // An event on the "other" session folds immediately while `runIfWaitingForDebugger` is still unanswered
      yield* browser.receive({
        sessionId: "OTHER",
        method: "Target.attachedToTarget",
        params: {
          sessionId: "P1",
          targetInfo: { targetId: "T1", type: "page", title: "", url: "about:blank", attached: true },
          waitingForDebugger: false
        }
      })
      yield* Deferred.await(pageAdded)
      yield* reply(resumeCommand)
      yield* browser.lose("test complete")
    }).pipe(Effect.scoped))

  it.effect("resumes a restarted service worker without holding subsequent events", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const initialRealm = yield* Deferred.make<Extract<Adapter.Fact, { _tag: "RealmAdded" }>["realm"]>()
      const restartedRealm = yield* Deferred.make<Extract<Adapter.Fact, { _tag: "RealmAdded" }>["realm"]>()
      const cleared = yield* Deferred.make<void>()
      const secondResume = yield* Deferred.make<Sent>()
      let resumes = 0
      const reply = (command: Sent, result: object = {}) =>
        browser.receive({ id: command.id, sessionId: command.sessionId, result })
      yield* Effect.gen(function*() {
        while (true) {
          const command = yield* browser.next
          if (command.method === "Runtime.runIfWaitingForDebugger" && command.sessionId === "SW") {
            resumes++
            if (resumes === 2) {
              // Hold the restart resume reply so any holding on "SW" would block the new realm below
              yield* Deferred.succeed(secondResume, command)
              continue
            }
          }
          const result = command.method === "Browser.getVersion"
            ? {
              protocolVersion: "1.3",
              product: "Chrome/155.0.8059.79",
              revision: "test",
              userAgent: "HeadlessChrome",
              jsVersion: "test"
            }
            : command.method === "Target.getBrowserContexts"
            ? { browserContextIds: [] }
            : {}
          yield* reply(command, result)
        }
      }).pipe(Effect.forkScoped)
      let firstRealm: Extract<Adapter.Fact, { _tag: "RealmAdded" }>["realm"] | undefined
      yield* CdpAdapter.connect(browser.transport, {
        ownership: "launched",
        sink: (fact) => {
          if (fact._tag === "RealmAdded" && fact.kind._tag === "Worker" && fact.kind.worker._tag === "Service") {
            if (firstRealm === undefined) {
              firstRealm = fact.realm
              return Deferred.succeed(initialRealm, fact.realm).pipe(Effect.asVoid)
            }
            return Deferred.succeed(restartedRealm, fact.realm).pipe(Effect.asVoid)
          }
          if (fact._tag === "RealmRemoved" && fact.realm === firstRealm) {
            return Deferred.succeed(cleared, undefined).pipe(Effect.asVoid)
          }
          return Effect.void
        }
      })
      yield* browser.receive({
        method: "Target.attachedToTarget",
        params: {
          sessionId: "SW",
          targetInfo: {
            targetId: "W1",
            type: "service_worker",
            title: "",
            url: "https://worker.test/sw.js",
            attached: true,
            browserContextId: "default"
          },
          waitingForDebugger: true
        }
      })
      yield* browser.receive({
        sessionId: "SW",
        method: "Runtime.executionContextCreated",
        params: {
          context: {
            id: 1,
            origin: "https://worker.test",
            name: "",
            uniqueId: "sw-1"
          }
        }
      })
      const first = yield* Deferred.await(initialRealm)
      yield* browser.receive({ sessionId: "SW", method: "Inspector.targetCrashed", params: {} })
      yield* browser.receive({ sessionId: "SW", method: "Inspector.targetReloadedAfterCrash", params: {} })
      const resumeCommand = yield* Deferred.await(secondResume)
      // Events emitted while the restart resume reply is still outstanding must fold immediately
      yield* browser.receive({ sessionId: "SW", method: "Runtime.executionContextsCleared", params: {} })
      yield* browser.receive({
        sessionId: "SW",
        method: "Runtime.executionContextCreated",
        params: {
          context: {
            id: 2,
            origin: "https://worker.test",
            name: "",
            uniqueId: "sw-2"
          }
        }
      })
      yield* Deferred.await(cleared)
      const second = yield* Deferred.await(restartedRealm)
      assert.notStrictEqual(second, first)
      yield* reply(resumeCommand)
      yield* browser.lose("test complete")
    }).pipe(Effect.scoped))

  it.effect("logs live-session service-worker watch arming errors without interrupting resume or warning on session end", () => {
    const warnings: Array<string> = []
    const logger = Logger.make((entry) => {
      if (entry.logLevel === "Warn") {
        warnings.push(String(Array.isArray(entry.message) ? entry.message[0] : entry.message))
      }
    })
    return withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const browser = yield* makeBrowser
        const commands: Array<Sent> = []
        const attachResume = yield* Deferred.make<Sent>()
        const runningNetworkEnable = yield* Deferred.make<Sent>()
        const realms: Array<Extract<Adapter.Fact, { _tag: "RealmAdded" }>> = []
        let phase: "attach" | "restart" = "attach"
        const reply = (command: Sent, result: object = {}) =>
          browser.receive({ id: command.id, sessionId: command.sessionId, result })
        yield* Effect.gen(function*() {
          while (true) {
            const command = yield* browser.next
            commands.push(command)
            if (command.sessionId === "SW2") continue
            if (command.sessionId === "SW3") {
              if (command.method === "Runtime.addBinding") {
                yield* browser.receive({
                  id: command.id,
                  sessionId: command.sessionId,
                  error: { code: -32000, message: "binding rejected" }
                })
                continue
              }
              if (command.method === "Network.enable") {
                yield* Deferred.succeed(runningNetworkEnable, command)
                continue
              }
            }
            if (command.sessionId === "SW" && phase === "attach") {
              if (command.method === "Runtime.addBinding") {
                yield* browser.receive({
                  id: command.id,
                  sessionId: command.sessionId,
                  error: { code: -32000, message: "binding rejected" }
                })
                continue
              }
              if (command.method === "Runtime.runIfWaitingForDebugger") {
                yield* Deferred.succeed(attachResume, command)
                continue
              }
            }
            if (command.sessionId === "SW" && phase === "restart") {
              if (
                command.method === "Debugger.enable" ||
                command.method === "Debugger.setInstrumentationBreakpoint"
              ) {
                yield* browser.receive({
                  id: command.id,
                  sessionId: command.sessionId,
                  error: { code: -32000, message: `${command.method} rejected` }
                })
                continue
              }
            }
            const result = command.method === "Browser.getVersion"
              ? {
                protocolVersion: "1.3",
                product: "Chrome/155.0.8059.79",
                revision: "test",
                userAgent: "HeadlessChrome",
                jsVersion: "test"
              }
              : command.method === "Target.getBrowserContexts"
              ? { browserContextIds: [] }
              : command.method === "Debugger.setInstrumentationBreakpoint"
              ? { breakpointId: "bp-1" }
              : command.method === "Runtime.evaluate"
              ? { result: { type: "string", value: "installed" } }
              : {}
            yield* reply(command, result)
          }
        }).pipe(Effect.forkScoped)
        yield* CdpAdapter.connect(browser.transport, {
          ownership: "launched",
          sink: (fact) =>
            Effect.sync(() => {
              if (fact._tag === "RealmAdded" && fact.kind._tag === "Worker" && fact.kind.worker._tag === "Service") {
                realms.push(fact)
              }
            })
        })
        yield* browser.receive({
          method: "Target.attachedToTarget",
          params: {
            sessionId: "SW",
            targetInfo: {
              targetId: "W1",
              type: "service_worker",
              title: "",
              url: "https://worker.test/sw.js",
              attached: true,
              browserContextId: "default"
            },
            waitingForDebugger: true
          }
        })
        // Post-connect paused service workers unhold before `workerGate`, so events fold immediately even while
        // `attachResume` is held; `attachResume` being sent proves the failing arm command did not interrupt resume.
        yield* browser.receive({
          sessionId: "SW",
          method: "Runtime.executionContextCreated",
          params: {
            context: {
              id: 1,
              origin: "https://worker.test",
              name: "",
              uniqueId: "sw-1"
            }
          }
        })
        yield* drain
        const firstResume = yield* Deferred.await(attachResume)
        assert.strictEqual(realms.length, 1)
        assert.strictEqual(warnings.length, 1)
        assert.include(warnings[0], "W1")
        yield* reply(firstResume)
        yield* drain

        // Already-running post-connect service worker: a failing arm command must not abort `workerGate` early,
        // so `Synced.after`'s `watch` (`Runtime.evaluate`) still waits for the held sibling `Network.enable` reply.
        yield* browser.receive({
          method: "Target.attachedToTarget",
          params: {
            sessionId: "SW3",
            targetInfo: {
              targetId: "W3",
              type: "service_worker",
              title: "",
              url: "https://worker.test/sw3.js",
              attached: true,
              browserContextId: "default"
            },
            waitingForDebugger: false
          }
        })
        // `Debugger.enable` reports the script the running worker already has
        yield* browser.receive({
          sessionId: "SW3",
          method: "Debugger.scriptParsed",
          params: {
            scriptId: "1",
            url: "https://worker.test/sw3.js",
            startLine: 0,
            startColumn: 0,
            endLine: 0,
            endColumn: 0,
            executionContextId: 1,
            hash: "",
            buildId: ""
          }
        })
        const heldSw3Network = yield* Deferred.await(runningNetworkEnable)
        yield* drain
        assert.strictEqual(warnings.length, 2)
        assert.include(warnings[1], "W3")
        assert.isFalse(commands.some((command) => command.sessionId === "SW3" && command.method === "Runtime.evaluate"))
        yield* reply(heldSw3Network)
        yield* drain
        assert.isTrue(commands.some((command) => command.sessionId === "SW3" && command.method === "Runtime.evaluate"))

        // Restarting on the same session: arming failures log warnings while `Runtime.runIfWaitingForDebugger` runs.
        phase = "restart"
        yield* browser.receive({ sessionId: "SW", method: "Inspector.targetCrashed", params: {} })
        yield* browser.receive({ sessionId: "SW", method: "Inspector.targetReloadedAfterCrash", params: {} })
        yield* drain
        const swResumes = commands.filter((command) =>
          command.sessionId === "SW" && command.method === "Runtime.runIfWaitingForDebugger"
        )
        assert.strictEqual(swResumes.length, 2)
        assert.strictEqual(warnings.length, 4)

        // Ending a session while its arming commands are in flight logs no warning.
        yield* browser.receive({
          method: "Target.attachedToTarget",
          params: {
            sessionId: "SW2",
            targetInfo: {
              targetId: "W2",
              type: "service_worker",
              title: "",
              url: "https://worker.test/sw2.js",
              attached: true,
              browserContextId: "default"
            },
            waitingForDebugger: true
          }
        })
        yield* drain
        yield* browser.receive({
          method: "Target.detachedFromTarget",
          params: { sessionId: "SW2", targetId: "W2" }
        })
        yield* drain
        assert.strictEqual(warnings.length, 4)
        yield* browser.lose("test complete")
      })
    ).pipe(
      Effect.scoped,
      Effect.provideService(Logger.CurrentLoggers, new Set([logger]))
    )
  })

  it.effect(
    "uses a per-connection non-identifier service-worker redundancy binding and ignores unrelated binding calls",
    () =>
      withProtocolScheduler((drain) =>
        Effect.gen(function*() {
          const connectWithServiceWorker = Effect.gen(function*() {
            const browser = yield* makeBrowser
            const commands: Array<Sent> = []
            yield* Effect.gen(function*() {
              while (true) {
                const command = yield* browser.next
                commands.push(command)
                const result = command.method === "Browser.getVersion"
                  ? {
                    protocolVersion: "1.3",
                    product: "Chrome/155.0.8059.79",
                    revision: "test",
                    userAgent: "HeadlessChrome",
                    jsVersion: "test"
                  }
                  : command.method === "Target.getBrowserContexts"
                  ? { browserContextIds: [] }
                  : command.method === "Debugger.setInstrumentationBreakpoint"
                  ? { breakpointId: "bp-1" }
                  : command.method === "Runtime.evaluate"
                  ? { result: { type: "string", value: "installed" } }
                  : {}
                yield* browser.receive({ id: command.id, sessionId: command.sessionId, result })
              }
            }).pipe(Effect.forkScoped)
            yield* CdpAdapter.connect(browser.transport, {
              ownership: "launched",
              sink: () => Effect.void
            })
            yield* browser.receive({
              method: "Target.attachedToTarget",
              params: {
                sessionId: "SW",
                targetInfo: {
                  targetId: "W1",
                  type: "service_worker",
                  title: "",
                  url: "https://worker.test/sw.js",
                  attached: true,
                  browserContextId: "default"
                },
                waitingForDebugger: true
              }
            })
            yield* drain
            const addBinding = commands.find((command) =>
              command.sessionId === "SW" && command.method === "Runtime.addBinding"
            )
            assert.isDefined(addBinding)
            const name = addBinding.params?.name
            assert.isString(name)
            if (typeof name !== "string") throw new Error("expected string binding name")
            return { browser, commands, name }
          })

          const first = yield* connectWithServiceWorker
          const second = yield* connectWithServiceWorker

          assert.include(first.name, ":")
          assert.include(second.name, ":")
          assert.notStrictEqual(first.name, second.name)

          const detaches = () => first.commands.filter((command) => command.method === "Target.detachFromTarget")

          // Verify the watcher expression keeps the binding on `pending` and deletes it in `finally` on both install
          // and a throwing install (e.g. classic top-level hoisted `function serviceWorker() {}`).
          yield* first.browser.receive({
            sessionId: "SW",
            method: "Debugger.paused",
            params: { callFrames: [], reason: "instrumentation" }
          })
          yield* drain
          const evaluate = first.commands.find((command) =>
            command.sessionId === "SW" && command.method === "Runtime.evaluate"
          )
          assert.isDefined(evaluate)
          const expression = evaluate.params?.expression
          assert.isString(expression)
          if (typeof expression !== "string") throw new Error("expected string expression")
          const runWatch = new Function(`return ${expression}`) as (this: Record<string, unknown>) => unknown

          const pendingGlobal: Record<string, unknown> = { [first.name]: () => {}, serviceWorker: null }
          assert.strictEqual(runWatch.call(pendingGlobal), "pending")
          assert.isTrue(Object.hasOwn(pendingGlobal, first.name))

          const hoistedGlobal: Record<string, unknown> = { [first.name]: () => {}, serviceWorker: function() {} }
          assert.throws(() => runWatch.call(hoistedGlobal))
          assert.isFalse(Object.hasOwn(hoistedGlobal, first.name))

          // At connect the worker has already run and may have replaced the version accessor.
          const runningGlobal = {
            [first.name]: () => {},
            get serviceWorker(): never {
              throw new Error("version unavailable")
            }
          }
          assert.throws(() => runWatch.call(runningGlobal), "version unavailable")
          assert.isFalse(Object.hasOwn(runningGlobal, first.name), "a failed version read left the binding installed")

          let state = "activated"
          const listeners: Array<() => void> = []
          const reported: Array<string> = []
          const etProto = {
            addEventListener(_type: string, listener: () => void) {
              listeners.push(listener)
            },
            removeEventListener(_type: string, listener: () => void) {
              const index = listeners.indexOf(listener)
              if (index >= 0) listeners.splice(index, 1)
            }
          }
          const swProto = Object.create(etProto)
          Object.defineProperty(swProto, "state", { get: () => state })
          const version = Object.create(swProto)
          const liveGlobal: Record<string, unknown> = {
            [first.name]: (payload: string) => {
              reported.push(payload)
            },
            serviceWorker: version
          }
          assert.strictEqual(runWatch.call(liveGlobal), "installed")
          assert.isFalse(Object.hasOwn(liveGlobal, first.name))
          assert.strictEqual(reported.length, 0)
          state = "redundant"
          for (const listener of listeners.slice()) listener()
          assert.deepStrictEqual(reported, [""])
          assert.strictEqual(listeners.length, 0)

          yield* first.browser.receive({
            sessionId: "SW",
            method: "Runtime.bindingCalled",
            params: { name: "__striderServiceWorkerRedundant", payload: "", executionContextId: 1 }
          })
          yield* first.browser.receive({
            sessionId: "SW",
            method: "Runtime.bindingCalled",
            params: { name: second.name, payload: "", executionContextId: 1 }
          })
          yield* drain
          assert.strictEqual(detaches().length, 0)

          yield* first.browser.receive({
            sessionId: "SW",
            method: "Runtime.bindingCalled",
            params: { name: first.name, payload: "", executionContextId: 1 }
          })
          yield* drain
          assert.strictEqual(detaches().length, 1)
          assert.strictEqual(detaches()[0]?.params?.sessionId, "SW")

          yield* first.browser.lose("test complete")
          yield* second.browser.lose("test complete")
        })
      ).pipe(Effect.scoped)
  )
})

describe("CDP worker beforeScriptExecution pause", () => {
  it.effect("exits a service-worker instrumentation pause with Debugger.disable alone when watch finishes", () => {
    const warnings: Array<string> = []
    const logger = Logger.make((entry) => {
      if (entry.logLevel === "Warn") {
        warnings.push(String(Array.isArray(entry.message) ? entry.message[0] : entry.message))
      }
    })
    return withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const browser = yield* makeBrowser
        const commands: Array<Sent> = []
        yield* Effect.gen(function*() {
          while (true) {
            const command = yield* browser.next
            commands.push(command)
            if (command.method === "Runtime.evaluate") {
              if (command.sessionId === "SW_INSTALLED") {
                yield* browser.receive({
                  id: command.id,
                  sessionId: command.sessionId,
                  result: { result: { type: "string", value: "installed" } }
                })
                continue
              }
              if (command.sessionId === "SW_ABSENT") {
                yield* browser.receive({
                  id: command.id,
                  sessionId: command.sessionId,
                  result: { result: { type: "string", value: "absent" } }
                })
                continue
              }
              if (command.sessionId === "SW_EXC") {
                yield* browser.receive({
                  id: command.id,
                  sessionId: command.sessionId,
                  result: {
                    result: { type: "object" },
                    exceptionDetails: {
                      exceptionId: 1,
                      text: "Uncaught",
                      lineNumber: 0,
                      columnNumber: 0,
                      exception: { type: "object", description: "TypeError: shadowed serviceWorker" }
                    }
                  }
                })
                continue
              }
              if (command.sessionId === "SW_ERR") {
                yield* browser.receive({
                  id: command.id,
                  sessionId: command.sessionId,
                  error: { code: -32000, message: "evaluation failed" }
                })
                continue
              }
            }
            const result = command.method === "Browser.getVersion"
              ? {
                protocolVersion: "1.3",
                product: "Chrome/155.0.8059.79",
                revision: "test",
                userAgent: "HeadlessChrome",
                jsVersion: "test"
              }
              : command.method === "Target.getBrowserContexts"
              ? { browserContextIds: [] }
              : command.method === "Debugger.setInstrumentationBreakpoint"
              ? { breakpointId: "bp-1" }
              : {}
            yield* browser.receive({ id: command.id, sessionId: command.sessionId, result })
          }
        }).pipe(Effect.forkScoped)
        yield* CdpAdapter.connect(browser.transport, {
          ownership: "launched",
          sink: () => Effect.void
        })
        const sessions = [
          ["SW_INSTALLED", "W1"],
          ["SW_ABSENT", "W2"],
          ["SW_EXC", "W3"],
          ["SW_ERR", "W4"]
        ] as const
        for (const [sessionId, targetId] of sessions) {
          yield* browser.receive({
            method: "Target.attachedToTarget",
            params: {
              sessionId,
              targetInfo: {
                targetId,
                type: "service_worker",
                title: "",
                url: `https://worker.test/${targetId}.js`,
                attached: true,
                browserContextId: "default"
              },
              waitingForDebugger: true
            }
          })
        }
        yield* drain
        for (const [sessionId] of sessions) {
          yield* browser.receive({
            sessionId,
            method: "Debugger.paused",
            params: { callFrames: [], reason: "instrumentation" }
          })
        }
        yield* drain
        // A further pause once `watched` is already true skips `watch` and exits with `Debugger.disable` alone.
        yield* browser.receive({
          sessionId: "SW_INSTALLED",
          method: "Debugger.paused",
          params: { callFrames: [], reason: "instrumentation" }
        })
        yield* drain

        const methodsFor = (sessionId: string) =>
          commands.filter((command) => command.sessionId === sessionId).map((command) => command.method)

        for (const [sessionId] of sessions) {
          const methods = methodsFor(sessionId)
          assert.notInclude(methods, "Debugger.resume", sessionId)
          assert.strictEqual(
            methods.filter((method) => method === "Debugger.disable").length,
            sessionId === "SW_INSTALLED" ? 2 : 1,
            sessionId
          )
          assert.strictEqual(
            methods.filter((method) => method === "Runtime.evaluate").length,
            1,
            sessionId
          )
        }
        assert.strictEqual(warnings.length, 3)
        yield* browser.lose("test complete")
      })
    ).pipe(
      Effect.scoped,
      Effect.provideService(Logger.CurrentLoggers, new Set([logger]))
    )
  })

  it.effect("keeps a pending service-worker breakpoint armed with Debugger.resume alone until watch installs", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const browser = yield* makeBrowser
        const commands: Array<Sent> = []
        let watchCalls = 0
        yield* Effect.gen(function*() {
          while (true) {
            const command = yield* browser.next
            commands.push(command)
            const result = command.method === "Browser.getVersion"
              ? {
                protocolVersion: "1.3",
                product: "Chrome/155.0.8059.79",
                revision: "test",
                userAgent: "HeadlessChrome",
                jsVersion: "test"
              }
              : command.method === "Target.getBrowserContexts"
              ? { browserContextIds: [] }
              : command.method === "Debugger.setInstrumentationBreakpoint"
              ? { breakpointId: "bp-1" }
              : command.method === "Runtime.evaluate"
              ? { result: { type: "string", value: ++watchCalls === 1 ? "pending" : "installed" } }
              : {}
            yield* browser.receive({ id: command.id, sessionId: command.sessionId, result })
          }
        }).pipe(Effect.forkScoped)
        yield* CdpAdapter.connect(browser.transport, {
          ownership: "launched",
          sink: () => Effect.void
        })
        yield* browser.receive({
          method: "Target.attachedToTarget",
          params: {
            sessionId: "SW",
            targetInfo: {
              targetId: "W1",
              type: "service_worker",
              title: "",
              url: "https://worker.test/sw.js",
              attached: true,
              browserContextId: "default"
            },
            waitingForDebugger: true
          }
        })
        yield* drain

        // First pause: `serviceWorker` is still null (`pending`), so only `Debugger.resume` goes out.
        yield* browser.receive({
          sessionId: "SW",
          method: "Debugger.paused",
          params: { callFrames: [], reason: "instrumentation" }
        })
        yield* drain
        const swMethods = () =>
          commands.filter((command) => command.sessionId === "SW").map((command) => command.method)
        assert.strictEqual(swMethods().filter((method) => method === "Debugger.resume").length, 1)
        assert.strictEqual(swMethods().filter((method) => method === "Debugger.disable").length, 0)

        // Second pause: watch installs, so `Debugger.disable` goes out alone without another `Debugger.resume`.
        yield* browser.receive({
          sessionId: "SW",
          method: "Debugger.paused",
          params: { callFrames: [], reason: "instrumentation" }
        })
        yield* drain
        assert.strictEqual(swMethods().filter((method) => method === "Debugger.resume").length, 1)
        assert.strictEqual(swMethods().filter((method) => method === "Debugger.disable").length, 1)
        yield* browser.lose("test complete")
      })
    ).pipe(Effect.scoped))

  it.effect.each(["succeeds", "is rejected"] as const)(
    "exits a dedicated-worker init-script pause with Debugger.disable alone and releases held evaluations when the bundle evaluation %s",
    (evaluation) =>
      withProtocolScheduler((drain) =>
        Effect.gen(function*() {
          const browser = yield* makeBrowser
          const commands: Array<Sent> = []
          const workerRealm = yield* Deferred.make<Extract<Adapter.Fact, { _tag: "RealmAdded" }>["realm"]>()
          yield* Effect.gen(function*() {
            while (true) {
              const command = yield* browser.next
              commands.push(command)
              if (evaluation === "is rejected" && command.sessionId === "W1" && command.method === "Runtime.evaluate") {
                yield* browser.receive({
                  id: command.id,
                  sessionId: command.sessionId,
                  error: { code: -32000, message: "Evaluation failed" }
                })
                continue
              }
              const result = command.method === "Browser.getVersion"
                ? {
                  protocolVersion: "1.3",
                  product: "Chrome/155.0.8059.79",
                  revision: "test",
                  userAgent: "HeadlessChrome",
                  jsVersion: "test"
                }
                : command.method === "Target.getBrowserContexts"
                ? { browserContextIds: [], defaultBrowserContextId: "default" }
                : command.method === "Page.getFrameTree"
                ? {
                  frameTree: {
                    frame: {
                      id: "T1",
                      loaderId: "L1",
                      url: "https://page.test/",
                      domainAndRegistry: "page.test",
                      securityOrigin: "https://page.test",
                      mimeType: "text/html"
                    }
                  }
                }
                : command.method === "Page.addScriptToEvaluateOnNewDocument"
                ? { identifier: `script-${command.id}` }
                : command.method === "Debugger.setInstrumentationBreakpoint"
                ? { breakpointId: "bp-1" }
                : command.method === "Runtime.evaluate"
                ? { result: { type: "undefined" } }
                : command.method === "Runtime.callFunctionOn"
                ? { result: { type: "boolean", value: true, deepSerializedValue: { type: "boolean", value: true } } }
                : {}
              yield* browser.receive({ id: command.id, sessionId: command.sessionId, result })
            }
          }).pipe(Effect.forkScoped)
          const adapter = yield* CdpAdapter.connect(browser.transport, {
            ownership: "launched",
            sink: (fact) =>
              fact._tag === "RealmAdded" && fact.kind._tag === "Worker" && fact.kind.worker._tag === "Dedicated"
                ? Deferred.succeed(workerRealm, fact.realm).pipe(Effect.asVoid)
                : Effect.void
          })
          yield* adapter.declare(
            { _tag: "UserContext", context: adapter.defaultContext },
            {
              _tag: "InitScript",
              source: "self.__initRan = true",
              world: { _tag: "Main" },
              phase: "user",
              workers: true,
              timing: "beforeAuthorScript",
              after: []
            }
          )
          yield* browser.receive({
            method: "Target.attachedToTarget",
            params: {
              sessionId: "P1",
              targetInfo: {
                targetId: "T1",
                type: "page",
                title: "",
                url: "https://page.test/",
                attached: true,
                browserContextId: "default"
              },
              waitingForDebugger: false
            }
          })
          yield* drain
          yield* browser.receive({
            sessionId: "P1",
            method: "Target.attachedToTarget",
            params: {
              sessionId: "W1",
              targetInfo: {
                targetId: "worker-1",
                type: "worker",
                title: "",
                url: "https://page.test/worker.js",
                attached: true,
                parentFrameId: "T1"
              },
              waitingForDebugger: true
            }
          })
          yield* browser.receive({
            sessionId: "W1",
            method: "Runtime.executionContextCreated",
            params: {
              context: {
                id: 1,
                origin: "https://page.test",
                name: "",
                uniqueId: "worker-ctx-1"
              }
            }
          })
          yield* drain
          const realm = yield* Deferred.await(workerRealm)
          const evaluating = yield* adapter.evaluate(realm, {
            functionDeclaration: evaluation === "succeeds" ? "() => self.__initRan" : "() => true",
            arguments: [],
            awaitPromise: false,
            result: "value",
            userActivation: false
          }).pipe(Effect.forkScoped)
          yield* drain
          assert.isFalse(
            commands.some((command) => command.sessionId === "W1" && command.method === "Runtime.callFunctionOn"),
            "evaluation went out before the init-script pause completed"
          )

          yield* browser.receive({
            sessionId: "W1",
            method: "Debugger.paused",
            params: { callFrames: [], reason: "instrumentation" }
          })
          yield* drain
          const outcome = yield* Fiber.join(evaluating)
          assert.deepStrictEqual(outcome, { _tag: "Value", value: { type: "boolean", value: true } })

          const workerCommands = commands.filter((command) => command.sessionId === "W1")
          const evalIndex = workerCommands.findIndex((command) =>
            command.method === "Runtime.evaluate" &&
            typeof command.params?.expression === "string" &&
            command.params.expression.includes("self.__initRan = true")
          )
          const disableIndex = workerCommands.findIndex((command) => command.method === "Debugger.disable")
          const callIndex = workerCommands.findIndex((command) => command.method === "Runtime.callFunctionOn")
          assert.notStrictEqual(evalIndex, -1)
          assert.isAbove(disableIndex, evalIndex)
          assert.isAbove(callIndex, disableIndex)
          assert.isFalse(workerCommands.some((command) => command.method === "Debugger.resume"))
          yield* browser.lose("test complete")
        })
      ).pipe(Effect.scoped)
  )
})

describe("Chromium certificate capability notes", () => {
  it("reports acceptInsecureCerts and clientCertificates as partial with worker limitations", () => {
    const info = new Browser.Info({
      protocol: "cdp",
      product: "HeadlessChrome/155.0.8059.79",
      version: "155.0.8059.79",
      revision: "test"
    })
    for (const ownership of ["launched", "attached"] as const) {
      const capabilities = CdpAdapter.capabilities(info, ownership, true)
      const acceptInsecure = capabilities.entries.find((entry) => entry.name === "acceptInsecureCerts")
      assert.isDefined(acceptInsecure)
      assert.strictEqual(acceptInsecure.status, "partial")
      const acceptNotes = acceptInsecure.limitations.join(" ")
      assert.include(acceptNotes, "dedicated workers")
      assert.include(acceptNotes, "service-worker registration on untrusted HTTPS origins")
      assert.include(acceptNotes, "service-worker fetches to untrusted HTTPS origins")
      assert.include(
        acceptNotes,
        "shared worker's fetches to untrusted HTTPS origins its creating page hasn't already loaded"
      )

      const clientCerts = capabilities.entries.find((entry) => entry.name === "clientCertificates")
      assert.isDefined(clientCerts)
      assert.strictEqual(clientCerts.status, "partial")
      const clientNotes = clientCerts.limitations.join(" ")
      assert.include(clientNotes, "dedicated workers")
      assert.include(clientNotes, "service-worker registration on proxied HTTPS origins")
      assert.include(clientNotes, "service-worker HTTPS fetches")
      assert.include(clientNotes, "shared worker's fetches to HTTPS origins its creating page hasn't already loaded")
    }
  })
})

describe("CDP focus emulation", () => {
  // Chromium 162 reports `://` as the security origin of every sandboxed document
  it.effect("is sent to a frame's siblings again where it commits one opaque origin after another", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const browser = yield* makeBrowser
        const commands: Array<Sent> = []
        yield* Effect.gen(function*() {
          while (true) {
            const command = yield* browser.next
            commands.push(command)
            const frameId = command.sessionId === "S1" ? "T1" : command.sessionId === "S2" ? "F1" : "F2"
            const result = command.method === "Browser.getVersion"
              ? {
                protocolVersion: "1.3",
                product: "Chrome/155.0.8059.79",
                revision: "test",
                userAgent: "HeadlessChrome",
                jsVersion: "test"
              }
              : command.method === "Target.getBrowserContexts"
              ? { browserContextIds: [] }
              : command.method === "Page.getFrameTree"
              ? {
                frameTree: {
                  frame: { id: frameId, loaderId: frameId, url: "", securityOrigin: "://", mimeType: "text/html" }
                }
              }
              : {}
            yield* browser.receive({ id: command.id, sessionId: command.sessionId, result })
          }
        }).pipe(Effect.forkScoped)
        const adapter = yield* CdpAdapter.connect(browser.transport, {
          ownership: "attached",
          sink: () => Effect.void
        })
        yield* adapter.declare(
          { _tag: "UserContext", context: adapter.defaultContext },
          { _tag: "Override", override: { _tag: "FocusEmulation", enabled: true } }
        ).pipe(Effect.provideService(Scope.Scope, yield* Effect.scope))
        const attach = (session: string, sessionId: string, targetId: string, type: string) =>
          browser.receive({
            ...(session === "" ? {} : { sessionId: session }),
            method: "Target.attachedToTarget",
            params: {
              sessionId,
              targetInfo: {
                targetId,
                type,
                title: "",
                url: "",
                attached: true,
                ...(type === "iframe" ? { parentFrameId: "T1" } : {})
              },
              waitingForDebugger: type === "iframe"
            }
          }).pipe(Effect.andThen(browser.delivered), Effect.andThen(drain))
        yield* attach("", "S1", "T1", "page")
        yield* attach("S1", "S2", "F1", "iframe")
        yield* attach("S1", "S3", "F2", "iframe")
        const commit = (loaderId: string) =>
          browser.receive({
            sessionId: "S2",
            method: "Page.frameNavigated",
            params: {
              frame: {
                id: "F1",
                parentId: "T1",
                loaderId,
                url: `https://example.test/${loaderId}`,
                securityOrigin: "://",
                mimeType: "text/html"
              },
              type: "Navigation"
            }
          }).pipe(Effect.andThen(browser.delivered), Effect.andThen(drain))
        yield* commit("first")
        const sent = () =>
          commands.filter((command) =>
            command.sessionId === "S3" && command.method === "Emulation.setFocusEmulationEnabled"
          ).length
        const before = sent()
        assert.isAbove(before, 0)
        yield* commit("second")
        assert.strictEqual(sent(), before + 1)
      })
    ))
})

describe("CDP settings that frames of a renderer share", () => {
  /** A page and its out-of-process frames, each session answering with the isolate of the renderer it runs in. */
  const framed = Effect.fnUntraced(
    function*(
      drain: Effect.Effect<void>,
      renderers: ReadonlyArray<string>,
      overrides: ReadonlyArray<Adapter.Override>,
      // How many of the first sessions are pages; the rest are the first page's frames
      pageCount = 1
    ) {
      const pages: Array<Target.NavigableId> = []
      const browser = yield* makeBrowser
      const commands: Array<Sent> = []
      let holdCpu = false
      let cpu: Sent | undefined
      let hold = false
      let holdSibling = false
      const moved = new Map<string, string>()
      let pending: Sent | undefined
      const index = (sessionId: string | undefined) => Number(sessionId?.slice(1) ?? 0)
      yield* Effect.gen(function*() {
        while (true) {
          const command = yield* browser.next
          commands.push(command)
          if (holdCpu && command.sessionId === "S2" && command.method === "Emulation.setCPUThrottlingRate") {
            cpu = command
            continue
          }
          if (hold && command.sessionId === "S2" && command.method === "Runtime.getIsolateId") {
            pending = command
            continue
          }
          if (holdSibling && command.sessionId === "S3" && command.method === "Runtime.getIsolateId") continue
          const frameId = `T${index(command.sessionId)}`
          const result = command.method === "Browser.getVersion"
            ? {
              protocolVersion: "1.3",
              product: "Chrome/155.0.8059.79",
              revision: "test",
              userAgent: "HeadlessChrome",
              jsVersion: "test"
            }
            : command.method === "Target.getBrowserContexts"
            ? { browserContextIds: [] }
            : command.method === "Runtime.getIsolateId"
            ? { id: moved.get(command.sessionId!) ?? renderers[index(command.sessionId) - 1] }
            : command.method === "Page.getFrameTree"
            ? {
              frameTree: {
                frame: { id: frameId, loaderId: frameId, url: "", securityOrigin: "://", mimeType: "text/html" }
              }
            }
            : {}
          yield* browser.receive({ id: command.id, sessionId: command.sessionId, result })
        }
      }).pipe(Effect.forkScoped)
      const adapter = yield* CdpAdapter.connect(browser.transport, {
        ownership: "attached",
        sink: (fact) =>
          Effect.sync(() => {
            if (fact._tag === "PageAdded") pages.push(fact.page)
          })
      })
      for (const override of overrides) {
        yield* adapter.declare({ _tag: "UserContext", context: adapter.defaultContext }, { _tag: "Override", override })
          .pipe(Effect.provideService(Scope.Scope, yield* Effect.scope))
      }
      for (const [at] of renderers.entries()) {
        const type = at < pageCount ? "page" : "iframe"
        yield* browser.receive({
          ...(type === "page" ? {} : { sessionId: "S1" }),
          method: "Target.attachedToTarget",
          params: {
            sessionId: `S${at + 1}`,
            targetInfo: {
              targetId: `T${at + 1}`,
              type,
              title: "",
              url: "",
              attached: true,
              ...(type === "page" ? {} : { parentFrameId: "T1" })
            },
            waitingForDebugger: type === "iframe"
          }
        }).pipe(Effect.andThen(browser.delivered), Effect.andThen(drain))
      }
      const before = commands.length
      const detach = (...sessions: ReadonlyArray<number>) =>
        Effect.forEach(sessions, (session) =>
          browser.receive({
            sessionId: "S1",
            method: "Target.detachedFromTarget",
            params: { sessionId: `S${session}` }
          }), { discard: true }).pipe(Effect.andThen(browser.delivered), Effect.andThen(drain))
      const since = () => commands.slice(before)
      const navigate = (site: string) =>
        browser.receive({
          sessionId: "S2",
          method: "Page.frameNavigated",
          params: {
            frame: {
              id: "T2",
              parentId: "T1",
              loaderId: site,
              url: `https://${site}.test/`,
              securityOrigin: `https://${site}.test`,
              mimeType: "text/html"
            },
            type: "Navigation"
          }
        }).pipe(Effect.andThen(browser.delivered), Effect.andThen(drain))
      const move = Effect.gen(function*() {
        yield* navigate("first")
        hold = true
        yield* navigate("shared")
        assert.isDefined(pending)
      })
      const moveAgain = Effect.gen(function*() {
        hold = false
        yield* navigate("last")
        // The outstanding query reaches the renderer now hosting the frame.
        yield* browser.receive({ id: pending!.id, sessionId: "S2", result: { id: "last" } })
        yield* browser.delivered
        yield* drain
      })
      const moveWhileSiblingBusy = Effect.gen(function*() {
        yield* navigate("first")
        holdSibling = true
        moved.set("S2", "next")
        yield* navigate("next")
      })
      const leaveDuringRestore = Effect.gen(function*() {
        yield* navigate("first")
        holdCpu = true
        yield* detach(3)
        assert.isDefined(cpu)
        holdCpu = false
        // The isolate reply arrived, but the restore still holds the override lock.
        moved.set("S2", "next")
        yield* navigate("next")
        yield* browser.receive({ id: cpu!.id, sessionId: "S2", result: {} })
        yield* browser.delivered
        yield* drain
      })
      const changeSiteDuringRestore = Effect.gen(function*() {
        yield* navigate("first")
        holdCpu = true
        yield* detach(3)
        assert.isDefined(cpu)
        holdCpu = false
        // Another site, in the same renderer, while the restore still holds the override lock
        yield* navigate("next")
        yield* browser.receive({ id: cpu!.id, sessionId: "S2", result: {} })
        yield* browser.delivered
        yield* drain
      })
      return {
        adapter,
        changeSiteDuringRestore,
        commands,
        detach,
        leaveDuringRestore,
        move,
        moveAgain,
        moveWhileSiblingBusy,
        pages,
        since
      }
    }
  )

  const settings: ReadonlyArray<Adapter.Override> = [
    { _tag: "JavaScriptEnabled", enabled: false },
    { _tag: "Touch", enabled: true, maxTouchPoints: 5 },
    { _tag: "CpuThrottling", rate: 4 }
  ]

  for (const ending of ["is detached", "moves again"] as const) {
    it.effect(`restore scripts disabled in a sibling when a frame ${ending} before reporting its renderer`, () =>
      withProtocolScheduler((drain) =>
        Effect.gen(function*() {
          const { detach, move, moveAgain, since } = yield* framed(drain, ["main", "first", "shared"], settings)
          yield* move
          yield* ending === "is detached" ? detach(2) : moveAgain
          const scripts = since().filter((command) =>
            command.sessionId === "S3" && command.method === "Emulation.setScriptExecutionDisabled"
          )
          assert.deepStrictEqual(scripts.map((command) => command.params), [{ value: false }, { value: true }])
        })
      ))
  }

  it.effect("leave scripts alone when a frame moves while its toggle waits for the override lock", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const { leaveDuringRestore, since } = yield* framed(drain, ["main", "first", "first"], settings)
        yield* leaveDuringRestore
        const scripts = since().filter((command) =>
          command.sessionId === "S2" && command.method === "Emulation.setScriptExecutionDisabled"
        )
        assert.deepStrictEqual(scripts.map((command) => command.params), [])
      })
    ))

  it.effect("disable a frame's scripts again when it changes site within its renderer during that wait", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const { changeSiteDuringRestore, since } = yield* framed(drain, ["main", "first", "first"], settings)
        yield* changeSiteDuringRestore
        const scripts = since().filter((command) =>
          command.sessionId === "S2" && command.method === "Emulation.setScriptExecutionDisabled"
        )
        assert.deepStrictEqual(scripts.map((command) => command.params), [{ value: false }, { value: true }])
      })
    ))

  it.effect("send a page its locale again when another page in its renderer releases one", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const { adapter, pages, since } = yield* framed(drain, ["main", "main"], [], 2)
        const declare = Effect.fnUntraced(function*(page: Target.NavigableId, scope: Scope.Scope) {
          yield* adapter.declare(
            { _tag: "Page", page },
            { _tag: "Override", override: { _tag: "Locale", locale: "fr-FR" } }
          ).pipe(Effect.provideService(Scope.Scope, scope))
        })
        const released = yield* Scope.make()
        yield* declare(pages[0]!, released)
        yield* declare(pages[1]!, yield* Effect.scope)
        const sent = () =>
          since().filter((command) => command.sessionId === "S2" && command.method === "Emulation.setLocaleOverride")
        const before = sent().length
        yield* Scope.close(released, Exit.void)
        // Nothing else arrives on the connection
        yield* drain
        assert.deepStrictEqual(sent().slice(before).map((command) => command.params), [{ locale: "fr-FR" }])
      })
    ))

  it.effect("send a moved frame its locale while a frame it left hasn't answered", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const { moveWhileSiblingBusy, since } = yield* framed(
          drain,
          ["main", "first", "first"],
          [...settings, { _tag: "Locale", locale: "fr-FR" }]
        )
        const sent = () =>
          since().filter((command) => command.sessionId === "S2" && command.method === "Emulation.setLocaleOverride")
        const before = sent().length
        yield* moveWhileSiblingBusy
        assert.strictEqual(sent().length, before + 1)
      })
    ))

  it.effect("are sent again to one target of the renderer a frame's session ended in", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const { detach, since } = yield* framed(drain, ["main", "child", "child", "child", "other"], settings)
        yield* detach(2)
        const sent = since().filter((command) => command.method.startsWith("Emulation."))
        // Scripts are toggled nowhere but in the reset renderer
        assert.deepStrictEqual(
          sent.map((command) => [command.sessionId, command.method, command.params]).sort(),
          [
            ["S3", "Emulation.setCPUThrottlingRate", { rate: 4 }],
            ["S3", "Emulation.setScriptExecutionDisabled", { value: false }],
            ["S3", "Emulation.setScriptExecutionDisabled", { value: true }],
            ["S3", "Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }]
          ].sort()
        )
      })
    ))

  it.effect("send nothing more where only the default focus emulation applies", () =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const { commands, detach, since } = yield* framed(drain, ["main", "child", "child"], [])
        yield* detach(2)
        assert.notInclude(commands.map((command) => command.method), "Runtime.getIsolateId")
        assert.deepStrictEqual(since().filter((command) => command.method.startsWith("Emulation.")), [])
      })
    ))
})

describe("CDP setup of a tab that was already open", () => {
  // Attaches as a tab's renderer is blocked: nothing sent on its session is answered
  const connectedToBlockedTab = Effect.fnUntraced(function*(type: "page" | "service_worker") {
    const browser = yield* makeBrowser
    const facts: Array<Adapter.Fact> = []
    const attach = browser.receive({
      method: "Target.attachedToTarget",
      params: {
        sessionId: "S1",
        targetInfo: { targetId: "T1", type, title: "", url: "https://example.test/", attached: true },
        waitingForDebugger: false
      }
    })
    yield* Effect.gen(function*() {
      let attached = false
      while (true) {
        const command = yield* browser.next
        if (command.sessionId === "S1") continue
        if (type === "service_worker" && command.method === "Target.setAutoAttach" && !attached) {
          attached = true
          yield* attach
        }
        const result = command.method === "Browser.getVersion"
          ? {
            protocolVersion: "1.3",
            product: "Chrome/155.0.8059.79",
            revision: "test",
            userAgent: "HeadlessChrome",
            jsVersion: "test"
          }
          : command.method === "Target.getBrowserContexts"
          ? { browserContextIds: [] }
          : {}
        yield* browser.receive({ id: command.id, sessionId: command.sessionId, result })
      }
    }).pipe(Effect.forkScoped)
    const connecting = yield* CdpAdapter.connect(browser.transport, {
      ownership: "attached",
      sink: (fact) => Effect.sync(() => void facts.push(fact))
    }).pipe(Effect.forkScoped)
    return { browser, facts, connecting, attach }
  })

  const pageEnded = (facts: ReadonlyArray<Adapter.Fact>) => facts.some((fact) => fact._tag === "NavigableRemoved")

  const settle = Effect.sleep("500 millis")
  const short = Effect.provideService(Protocol.CommandTimeout, Duration.millis(100))

  for (const end of ["it closes", "its events pass the cap"] as const) {
    it.live(`keeps it past the command timeout, until ${end}`, () =>
      Effect.gen(function*() {
        const { attach, browser, connecting, facts } = yield* connectedToBlockedTab("page")
        yield* Fiber.join(connecting)
        yield* attach
        yield* settle
        // Attached after the connect, and marked so its calls say it hasn't answered
        assert.deepStrictEqual(facts.flatMap((fact) => fact._tag === "PageAdded" ? [fact.running] : []), [true])
        assert.isFalse(pageEnded(facts), JSON.stringify(facts.map((fact) => fact._tag)))
        if (end === "it closes") {
          yield* browser.receive({ method: "Target.detachedFromTarget", params: { sessionId: "S1" } })
        } else {
          for (let index = 0; index <= 10_000; index++) {
            yield* browser.receive({ sessionId: "S1", method: "Page.frameResized", params: {} })
          }
        }
        yield* settle
        assert.isTrue(pageEnded(facts), JSON.stringify(facts.map((fact) => fact._tag)))
      }).pipe(short, Effect.scoped))
  }

  it.live("doesn't hold up a connect past the limit for a service worker that doesn't answer", () =>
    Effect.gen(function*() {
      const { connecting } = yield* connectedToBlockedTab("service_worker")
      yield* Fiber.join(connecting).pipe(Effect.timeout("5 seconds"))
    }).pipe(short, Effect.scoped))
})

describe("CDP setup of a cross-site iframe that was already there", () => {
  it.live("holds no call on it once its session passes the held-event cap", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const sent: Array<string> = []
      yield* Effect.gen(function*() {
        while (true) {
          const command = yield* browser.next
          sent.push(command.method)
          // The iframe's renderer is blocked: nothing sent on its session is answered
          if (command.sessionId === "S2") continue
          const result = command.method === "Browser.getVersion"
            ? {
              protocolVersion: "1.3",
              product: "Chrome/155.0.8059.79",
              revision: "test",
              userAgent: "HeadlessChrome",
              jsVersion: "test"
            }
            : command.method === "Target.getBrowserContexts"
            ? { browserContextIds: [] }
            : command.method === "Page.getFrameTree"
            ? {
              frameTree: {
                frame: {
                  id: "T1",
                  loaderId: "L1",
                  url: "https://example.test/",
                  securityOrigin: "https://example.test",
                  mimeType: "text/html"
                }
              }
            }
            : command.method === "Page.createIsolatedWorld"
            ? { executionContextId: 7 }
            : command.method === "Runtime.evaluate"
            ? { result: { type: "string", value: "complete" } }
            : command.method === "Runtime.getIsolateId"
            ? { id: "main" }
            : command.method === "Page.navigate"
            ? { frameId: "T2", errorText: "net::ERR_ABORTED" }
            : {}
          yield* browser.receive({ id: command.id, sessionId: command.sessionId, result })
        }
      }).pipe(Effect.forkScoped)
      const model = yield* Model.make()
      const connection = yield* CdpAdapter.connect(browser.transport, { ownership: "attached", sink: model.sink })
      const api = yield* BrowserImpl.make(yield* model.attach(connection))
      const attach = (sessionId: string, targetInfo: object) =>
        browser.receive({
          method: "Target.attachedToTarget",
          params: {
            sessionId,
            targetInfo: { title: "", attached: true, ...targetInfo },
            waitingForDebugger: false
          }
        })
      yield* attach("S1", { targetId: "T1", type: "page", url: "https://example.test/" })
      // Chromium attaches an iframe once its page is set up
      yield* Effect.sleep("300 millis")
      yield* attach("S2", {
        targetId: "T2",
        type: "iframe",
        url: "https://cross.test/",
        parentFrameId: "T1"
      })
      yield* Effect.sleep("300 millis")
      const page = yield* (yield* api.defaultContext.pages)[0]!.control
      const tree = yield* page.frames.waitFor((tree) => tree.children.length === 1)
      const frame = yield* page.frameById(tree.children[0]!.id)
      const goto = frame.goto("https://cross.test/next").pipe(Deadline.within("500 millis"), Effect.flip)
      const evaluate = frame.evaluate(() => 1).pipe(Deadline.within("500 millis"), Effect.flip)
      const unanswered = /hasn't answered since Strider attached/

      assert.match(String(yield* goto), unanswered)
      assert.match(String(yield* evaluate), unanswered)
      assert.notInclude(sent, "Page.navigate")

      for (let index = 0; index <= 10_000; index++) {
        yield* browser.receive({ sessionId: "S2", method: "Page.frameResized", params: {} })
      }
      yield* Effect.sleep("300 millis")
      assert.notMatch(String(yield* goto), unanswered)
      assert.include(sent, "Page.navigate")
      assert.notMatch(String(yield* evaluate), unanswered)
    }).pipe(Effect.scoped))
})

// A page attached while already running has its workers still to list. `page.workers` waits meanwhile, with no
// deadline of its own, so the mark has to clear however the workers fail to be listed
describe("CDP workers a running page already had", () => {
  type Send = (method: string, params: object, sessionId?: string) => Effect.Effect<void>
  interface Harness {
    readonly send: Send
    readonly attach: (sessionId: string, targetInfo: object, parent?: string) => Effect.Effect<void>
    /** Answers what was held for `sessionId:method`, as a blocked target does once it can. */
    readonly answer: (key: string) => Effect.Effect<void>
    /** The marks set and cleared, and the realms added, in order. */
    readonly log: () => ReadonlyArray<string>
    readonly drain: Effect.Effect<void>
    /** Each command sent, as `sessionId:method`, a placement's posted task as `sessionId:postTask`. */
    readonly sent: ReadonlyArray<string>
    /** The public API over the adapter's model. */
    readonly api: Context.Service.Shape<typeof Browser.Browser>
  }

  const run = (
    options: {
      readonly discovered: ReadonlyArray<object>
      readonly held?: ReadonlyArray<string>
      readonly rejected?: string | undefined
      /** A session that answers nothing, whose commands are given up after 200 ms. */
      readonly silent?: string | undefined
      /** Leaves each worker's script loading: none is reported loaded as it attaches. */
      readonly loading?: boolean | undefined
      /** A worker session whose posted task throws. */
      readonly throws?: string | undefined
    },
    body: (harness: Harness) => Effect.Effect<void>
  ) =>
    withProtocolScheduler((drain) =>
      Effect.gen(function*() {
        const browser = yield* makeBrowser
        const facts: Array<Adapter.Fact> = []
        const held = new Set(options.held)
        const sent: Array<string> = []
        const pending = new Map<string, Array<{ readonly id: number; readonly sessionId?: string | undefined }>>()
        const send: Send = (method, params, sessionId) =>
          browser.receive({ method, params, ...(sessionId === undefined ? {} : { sessionId }) })
        yield* Effect.gen(function*() {
          while (true) {
            const command = yield* browser.next
            const task = command.method === "Runtime.evaluate" &&
              String((command as { readonly params?: { readonly expression?: string } }).params?.expression)
                .includes("postTask")
            const key = `${command.sessionId}:${task ? "postTask" : command.method}`
            sent.push(key)
            if (command.sessionId !== undefined && command.sessionId === options.silent) continue
            if (held.has(key)) {
              pending.set(key, [...pending.get(key) ?? [], command])
              continue
            }
            if (command.method === "Target.setDiscoverTargets") {
              for (const targetInfo of options.discovered) {
                yield* send("Target.targetCreated", {
                  targetInfo: { title: "", url: "http://127.0.0.1/w.js", attached: false, ...targetInfo }
                })
              }
            }
            if (key === options.rejected) {
              yield* browser.receive({
                id: command.id,
                sessionId: command.sessionId,
                error: { code: -32000, message: "rejected" }
              })
              continue
            }
            const result = command.method === "Browser.getVersion"
              ? {
                protocolVersion: "1.3",
                product: "Chrome/155.0.8059.79",
                revision: "test",
                userAgent: "HeadlessChrome",
                jsVersion: "test"
              }
              : command.method === "Target.getBrowserContexts"
              ? { browserContextIds: [] }
              : command.method === "Page.getFrameTree"
              ? {
                frameTree: {
                  frame: {
                    id: command.sessionId === "S1" ? "T1" : "F1",
                    loaderId: command.sessionId === "S1" ? "page" : "cross",
                    url: "http://127.0.0.1/",
                    securityOrigin: "http://127.0.0.1",
                    mimeType: "text/html"
                  }
                }
              }
              : task && command.sessionId === options.throws
              ? {
                result: { type: "object", subtype: "error" },
                exceptionDetails: { exceptionId: 1, text: "Uncaught", lineNumber: 0, columnNumber: 0 }
              }
              : command.method === "Runtime.evaluate"
              ? { result: task ? { type: "string", value: "ran" } : { type: "undefined" } }
              : {}
            yield* browser.receive({ id: command.id, sessionId: command.sessionId, result })
          }
        }).pipe(Effect.forkScoped)
        const model = yield* Model.make()
        const connection = yield* CdpAdapter.connect(browser.transport, {
          ownership: "attached",
          sink: (fact) => Effect.suspend(() => (facts.push(fact), model.sink(fact)))
        }).pipe(options.silent === undefined ? (self) => self : Protocol.withCommandTimeout("200 millis"))
        const api = yield* BrowserImpl.make(yield* model.attach(connection))
        yield* body({
          api,
          sent,
          send,
          drain,
          attach: (sessionId, targetInfo, parent) =>
            send(
              "Target.attachedToTarget",
              {
                sessionId,
                targetInfo: { title: "", url: "http://127.0.0.1/", attached: true, ...targetInfo },
                waitingForDebugger: false
              },
              parent
            ).pipe(Effect.andThen(
              // Chromium sends it as a session attaches to a worker whose script has run
              (targetInfo as { readonly type?: string }).type === "worker" && options.loading !== true
                ? send("Inspector.workerScriptLoaded", {}, sessionId)
                : Effect.void
            )),
          answer: Effect.fnUntraced(function*(key) {
            held.delete(key)
            for (const command of pending.get(key) ?? []) {
              const result = command.sessionId !== undefined && key.endsWith("Page.getFrameTree")
                ? {
                  frameTree: {
                    frame: {
                      id: "T1",
                      loaderId: "page",
                      url: "http://127.0.0.1/",
                      securityOrigin: "http://127.0.0.1",
                      mimeType: "text/html"
                    }
                  }
                }
                : key.endsWith(":postTask")
                ? { result: { type: "string", value: "ran" } }
                : {}
              yield* browser.receive({ id: command.id, sessionId: command.sessionId, result })
            }
            pending.delete(key)
          }),
          log: () =>
            facts.flatMap((fact) =>
              fact._tag === "WorkersPending"
                ? [fact.pending ? "pending" : "cleared"]
                : fact._tag === "RealmAdded" && fact.kind._tag === "Worker"
                ? ["worker"]
                : []
            )
        })
      }).pipe(Effect.scoped)
    )

  const page = { targetId: "T1", type: "page" }
  const worker = { targetId: "W1", type: "worker", parentId: "T1" }
  const iframe = { targetId: "F1", type: "iframe", parentId: "T1", parentFrameId: "T1" }
  const inFrame = { targetId: "W1", type: "worker", parentId: "F1" }
  const context = (send: Send) =>
    send(
      "Runtime.executionContextCreated",
      { context: { id: 1, origin: "http://127.0.0.1", name: "", uniqueId: "w1" } },
      "W"
    )

  it.effect.each([
    ["a worker the page's target started", worker],
    ["a worker a same-process iframe started", { ...worker, parentFrameId: "CHILD" }]
  ] as ReadonlyArray<[string, object]>)(
    "clears once it has listed %s",
    ([, discovered]) =>
      run(
        { discovered: [discovered], held: ["S1:Page.getFrameTree", "W:Runtime.enable"] },
        (browser) =>
          Effect.gen(function*() {
            yield* browser.attach("S1", page)
            yield* browser.drain
            yield* browser.attach("W", worker, "S1")
            yield* browser.answer("S1:Page.getFrameTree")
            yield* browser.drain
            assert.deepStrictEqual(browser.log(), ["pending"], "attached, and not listed yet")
            yield* context(browser.send)
            yield* browser.answer("W:Runtime.enable")
            yield* browser.drain
            assert.deepStrictEqual(browser.log(), ["pending", "worker", "cleared"])
          })
      )
  )

  it.effect("clears when a worker is destroyed before it attaches", () =>
    run({ discovered: [worker], held: ["S1:Page.getFrameTree"] }, (browser) =>
      Effect.gen(function*() {
        yield* browser.attach("S1", page)
        yield* browser.drain
        assert.deepStrictEqual(browser.log(), ["pending"])
        yield* browser.send("Target.targetDestroyed", { targetId: "W1" })
        yield* browser.drain
        assert.deepStrictEqual(browser.log(), ["pending", "cleared"])
      })))

  it.effect("clears when an attached worker's session ends before it is listed", () =>
    run({ discovered: [worker], held: ["W:Runtime.enable"] }, (browser) =>
      Effect.gen(function*() {
        yield* browser.attach("S1", page)
        yield* browser.drain
        // The page's `setAutoAttach` is answered by now, so only an attach before it counts
        assert.deepStrictEqual(browser.log(), ["pending", "cleared"])
      })).pipe(Effect.andThen(
        run(
          { discovered: [worker], held: ["W:Runtime.enable", "S1:Page.getFrameTree"] },
          (browser) =>
            Effect.gen(function*() {
              yield* browser.attach("S1", page)
              yield* browser.drain
              yield* browser.attach("W", worker, "S1")
              yield* browser.answer("S1:Page.getFrameTree")
              yield* browser.drain
              assert.deepStrictEqual(browser.log(), ["pending"])
              yield* browser.send("Target.detachedFromTarget", { sessionId: "W", targetId: "W1" }, "S1")
              yield* browser.drain
              assert.deepStrictEqual(browser.log(), ["pending", "cleared"])
            })
        )
      )))

  it.effect("clears when the page's auto-attach is answered without the worker, as for a cached document's", () =>
    run({ discovered: [worker] }, (browser) =>
      Effect.gen(function*() {
        yield* browser.attach("S1", page)
        yield* browser.drain
        assert.deepStrictEqual(browser.log(), ["pending", "cleared"])
      })))

  it.effect("clears when a worker's auto-attach is answered without the worker it started", () =>
    run({
      discovered: [worker, { targetId: "W2", type: "worker", parentId: "W1" }],
      held: ["S1:Page.getFrameTree", "W:Runtime.enable"]
    }, (browser) =>
      Effect.gen(function*() {
        yield* browser.attach("S1", page)
        yield* browser.drain
        yield* browser.attach("W", worker, "S1")
        yield* browser.answer("S1:Page.getFrameTree")
        yield* browser.drain
        yield* context(browser.send)
        yield* browser.answer("W:Runtime.enable")
        yield* browser.drain
        assert.deepStrictEqual(browser.log(), ["pending", "worker", "cleared"])
      })))

  it.effect.each([
    ["the page's setup fails", "S1:Runtime.enable"],
    ["the page's frame tree is refused", "S1:Page.getFrameTree"]
  ] as ReadonlyArray<[string, string]>)(
    "clears when %s",
    ([, rejected]) =>
      run({ discovered: [worker], rejected }, (browser) =>
        Effect.gen(function*() {
          yield* browser.attach("S1", page)
          yield* browser.drain
          assert.deepStrictEqual(browser.log(), ["pending", "cleared"])
        }))
  )

  it.effect("clears when the page's session ends", () =>
    run({ discovered: [worker], held: ["S1:Page.getFrameTree"] }, (browser) =>
      Effect.gen(function*() {
        yield* browser.attach("S1", page)
        yield* browser.drain
        yield* browser.send("Target.detachedFromTarget", { sessionId: "S1", targetId: "T1" })
        yield* browser.drain
        assert.deepStrictEqual(browser.log(), ["pending", "cleared"])
      })))

  it.effect.each([
    ["is destroyed", "Target.targetDestroyed", { targetId: "F1" }],
    ["detaches", "Target.detachedFromTarget", { sessionId: "S2", targetId: "F1" }]
  ] as ReadonlyArray<[string, string, object]>)(
    "clears when the iframe the worker is in %s",
    ([, method, params]) =>
      run({ discovered: [iframe, inFrame], held: ["S2:Page.getFrameTree"] }, (browser) =>
        Effect.gen(function*() {
          yield* browser.attach("S1", page)
          yield* browser.drain
          // The page's `setAutoAttach` is answered, without the iframe attached by then
          assert.deepStrictEqual(browser.log(), ["pending", "cleared"])
        })).pipe(Effect.andThen(
          run(
            { discovered: [iframe, inFrame], held: ["S1:Page.getFrameTree", "S2:Page.getFrameTree"] },
            (browser) =>
              Effect.gen(function*() {
                yield* browser.attach("S1", page)
                yield* browser.drain
                yield* browser.attach("S2", iframe, "S1")
                yield* browser.answer("S1:Page.getFrameTree")
                yield* browser.drain
                assert.deepStrictEqual(browser.log(), ["pending"])
                yield* browser.send(method, params, method === "Target.detachedFromTarget" ? "S1" : undefined)
                yield* browser.drain
                assert.deepStrictEqual(browser.log(), ["pending", "cleared"])
              })
          )
        ))
  )

  it.effect("clears when the iframe's auto-attach is answered without the worker", () =>
    run({ discovered: [iframe, inFrame], held: ["S1:Page.getFrameTree"] }, (browser) =>
      Effect.gen(function*() {
        yield* browser.attach("S1", page)
        yield* browser.drain
        yield* browser.attach("S2", iframe, "S1")
        yield* browser.answer("S1:Page.getFrameTree")
        yield* browser.drain
        assert.deepStrictEqual(browser.log(), ["pending", "cleared"])
      })))

  it.effect.each([
    [
      "navigates",
      "Page.frameNavigated",
      {
        type: "Navigation",
        frame: {
          id: "T1",
          loaderId: "next",
          url: "http://127.0.0.1/next",
          securityOrigin: "http://127.0.0.1",
          mimeType: "text/html"
        }
      }
    ],
    ["crashes", "Inspector.targetCrashed", {}]
  ] as ReadonlyArray<[string, string, object]>)(
    "clears when the page %s",
    ([, method, params]) =>
      run(
        { discovered: [worker], held: ["S1:Page.getFrameTree", "W:Runtime.enable"] },
        (browser) =>
          Effect.gen(function*() {
            yield* browser.attach("S1", page)
            yield* browser.drain
            yield* browser.attach("W", worker, "S1")
            yield* browser.answer("S1:Page.getFrameTree")
            yield* browser.drain
            assert.deepStrictEqual(browser.log(), ["pending"])
            yield* browser.send(method, params, "S1")
            yield* browser.drain
            assert.deepStrictEqual(browser.log(), ["pending", "cleared"])
          })
      )
  )

  it.effect("clears when the setup of a worker that answers nothing is given up, with another listed beside it", () =>
    run(
      {
        discovered: [worker, { ...worker, targetId: "W2" }],
        held: ["S1:Page.getFrameTree"],
        silent: "W"
      },
      (browser) =>
        Effect.gen(function*() {
          yield* browser.attach("S1", page)
          yield* browser.drain
          yield* browser.attach("W", worker, "S1")
          yield* browser.attach("W2", { ...worker, targetId: "W2" }, "S1")
          yield* browser.answer("S1:Page.getFrameTree")
          yield* browser.drain
          yield* browser.send(
            "Runtime.executionContextCreated",
            { context: { id: 1, origin: "http://127.0.0.1", name: "", uniqueId: "w2" } },
            "W2"
          )
          yield* browser.drain
          assert.deepStrictEqual(browser.log(), ["pending", "worker"])
          // The protocol client times its replies on the live clock
          yield* BrowserClock.onLive(Effect.sleep("600 millis"))
          yield* browser.drain
          assert.deepStrictEqual(browser.log(), ["pending", "worker", "cleared"])
        })
    ))

  it.effect("names the dialog in a wait on workers that a blocked iframe of an open page holds", () =>
    run(
      { discovered: [iframe, inFrame], held: ["S1:Page.getFrameTree", "S2:Page.getFrameTree"] },
      (browser) =>
        Effect.gen(function*() {
          yield* browser.attach("S1", page)
          yield* browser.drain
          yield* browser.attach("S2", iframe, "S1")
          yield* browser.answer("S1:Page.getFrameTree")
          yield* browser.drain
          const listed = (yield* browser.api.pages.waitFor((pages) => pages.length > 0).pipe(Effect.orDie))[0]!
          assert.strictEqual((yield* listed.status)._tag, "Open")
          const error = yield* listed.workers.waitFor(() => true).pipe(
            Deadline.within("100 millis"),
            Effect.flip,
            Effect.orDie
          )
          assert.match(error.message, /dialog/)
        })
    ))

  it.effect("marks no page that has no worker, however long it stays blocked", () =>
    run(
      { discovered: [{ ...worker, parentId: "OTHER" }], held: ["S1:Page.getFrameTree"] },
      (browser) =>
        Effect.gen(function*() {
          yield* browser.attach("S1", page)
          yield* browser.drain
          assert.deepStrictEqual(browser.log(), [])
        })
    ))

  /** A page with one worker already running, attached and with the page's tree read. */
  const running = Effect.fnUntraced(function*(browser: Harness) {
    yield* browser.attach("S1", page)
    yield* browser.drain
    yield* browser.attach("W", worker, "S1")
    yield* browser.answer("S1:Page.getFrameTree")
    yield* browser.drain
  })
  const listed = (browser: Harness) => browser.sent.includes("W:Runtime.enable")

  it.effect("sets a worker up once a task posted in it has run", () =>
    run({ discovered: [worker], held: ["S1:Page.getFrameTree"] }, (browser) =>
      Effect.gen(function*() {
        yield* running(browser)
        assert.isTrue(listed(browser))
        assert.isBelow(browser.sent.indexOf("W:postTask"), browser.sent.indexOf("W:Runtime.enable"))
      })))

  it.effect("lists no worker whose task has not run by the second evaluation after it, until it does", () =>
    run({ discovered: [worker], held: ["S1:Page.getFrameTree", "W:postTask"] }, (browser) =>
      Effect.gen(function*() {
        yield* running(browser)
        assert.strictEqual(browser.sent.filter((key) => key === "W:Runtime.evaluate").length, 2)
        assert.isFalse(listed(browser), "as one of a document in the back/forward cache")
        assert.deepStrictEqual(browser.log(), ["pending", "cleared"])
        yield* browser.answer("W:postTask")
        yield* browser.drain
        assert.isTrue(listed(browser), "as one of a page that was itself frozen")
      })))

  it.effect("lists no worker whose task throws, and warns", () => {
    const warnings: Array<unknown> = []
    return run(
      { discovered: [worker], held: ["S1:Page.getFrameTree"], throws: "W" },
      (browser) =>
        Effect.gen(function*() {
          yield* running(browser)
          assert.isFalse(listed(browser))
          assert.deepStrictEqual(browser.log(), ["pending", "cleared"])
          assert.include(String(warnings), "isn't listed: Uncaught")
        })
    ).pipe(Effect.provide(Logger.layer([Logger.make(({ message }) => void warnings.push(message))])))
  })

  it.effect("evaluates nothing in a worker whose script has yet to load", () =>
    run({ discovered: [worker], held: ["S1:Page.getFrameTree"], loading: true }, (browser) =>
      Effect.gen(function*() {
        yield* running(browser)
        assert.notInclude(browser.sent, "W:postTask")
        assert.notInclude(browser.sent, "W:Runtime.evaluate")
        yield* browser.send("Inspector.workerScriptLoaded", {}, "W")
        yield* browser.drain
        assert.isTrue(listed(browser))
      })))

  it.effect("waits no longer than a command for a worker that answers nothing, and lists it once it does", () =>
    run(
      { discovered: [worker], held: ["S1:Page.getFrameTree"], loading: true, silent: "none" },
      (browser) =>
        Effect.gen(function*() {
          yield* running(browser)
          assert.deepStrictEqual(browser.log(), ["pending"])
          // The protocol client times its replies on the live clock
          yield* BrowserClock.onLive(Effect.sleep("600 millis"))
          yield* browser.drain
          assert.deepStrictEqual(browser.log(), ["pending", "cleared"])
          yield* browser.send("Inspector.workerScriptLoaded", {}, "W")
          yield* browser.drain
          assert.isTrue(listed(browser))
        })
    ))

  it.effect("waits for a worker's own worker where its setup as a cached one ends after the first is placed", () =>
    run(
      {
        discovered: [worker, { ...worker, targetId: "W2", parentId: "W1" }],
        held: ["S1:Page.getFrameTree", "W2:Network.enable", "W2:Runtime.enable"],
        loading: true
      },
      (browser) =>
        Effect.gen(function*() {
          yield* running(browser)
          yield* browser.attach("W2", { ...worker, targetId: "W2" }, "W")
          yield* browser.drain
          yield* browser.send("Inspector.workerScriptLoaded", {}, "W2")
          yield* browser.send("Inspector.workerScriptLoaded", {}, "W")
          yield* browser.drain
          assert.include(browser.sent, "W2:Runtime.enable", "set up with the worker that started it")
          yield* browser.answer("W2:Network.enable")
          yield* browser.drain
          assert.deepStrictEqual(browser.log(), ["pending"], "the second is not listed yet")
          yield* browser.answer("W2:Runtime.enable")
          yield* browser.drain
          assert.deepStrictEqual(browser.log(), ["pending", "cleared"])
        })
    ))
})
