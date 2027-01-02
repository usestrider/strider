/**
 * The launchers, without a browser: the executable each accepts (an absolute path, and nothing looked up), the
 * arguments and profiles it passes, and how it fails. The integration tests launch the real browsers.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { assert, describe, it, layer } from "@effect/vitest"
import { Browser, Deadline, Target } from "@usestrider/browser"
import { Chromium } from "@usestrider/browser/chromium"
import { Firefox } from "@usestrider/browser/firefox"
import { WebKit } from "@usestrider/browser/webkit"
import * as Clock from "effect/Clock"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Logger from "effect/Logger"
import * as Option from "effect/Option"
import * as PlatformError from "effect/PlatformError"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import type * as CommandLine from "effect/process/CommandLine"
import * as Queue from "effect/Queue"
import * as Random from "effect/Random"
import * as Redacted from "effect/Redacted"
import * as Schedule from "effect/Schedule"
import * as Scope from "effect/Scope"
import * as Sink from "effect/Sink"
import * as Socket from "effect/socket/Socket"
import * as Stream from "effect/Stream"
import * as TestClock from "effect/testing/TestClock"
import * as Tracer from "effect/Tracer"
import NodeFs from "node:fs"
import { readFile } from "node:fs/promises"
import { syncBuiltinESMExports } from "node:module"
import { relative as relativePath } from "node:path"
import { inspect } from "node:util"
import { vi } from "vitest"
import type * as Adapter from "../src/internal/adapter.ts"
import * as BidiAdapter from "../src/internal/bidiAdapter.ts"
import * as BidiContexts from "../src/internal/bidiAdapter/contexts.ts"
import * as BoundedAdapter from "../src/internal/boundedAdapter.ts"
import * as BrowserImpl from "../src/internal/browser.ts"
import * as BrowserClock from "../src/internal/browserClock.ts"
import * as CdpAdapter from "../src/internal/cdpAdapter.ts"
import * as ChromiumLauncher from "../src/internal/chromiumLauncher.ts"
import * as DevToolsActivePort from "../src/internal/devToolsActivePort.ts"
import * as Fake from "../src/internal/fake.ts"
import * as FirefoxLauncher from "../src/internal/firefoxLauncher.ts"
import * as GVariant from "../src/internal/gvariant.ts"
import * as Launch from "../src/internal/launch.ts"
import * as LaunchOptions from "../src/internal/launchOptions.ts"
import * as Operation from "../src/internal/operation.ts"
import * as WebKitAutomation from "../src/internal/webkitAutomation.ts"
import * as Ledger from "../src/Ledger.ts"
import * as Protocol from "../src/protocol/Protocol.ts"
import * as SocketConnector from "../src/protocol/SocketConnector.ts"
import * as Transport from "../src/protocol/Transport.ts"
import type * as UserContext from "../src/UserContext.ts"

it("classifies the launch settings that a host fetch cannot reproduce", () => {
  const options = { executablePath: "/browser", env: {} }
  assert.strictEqual(LaunchOptions.networkPolicy("Chromium", options), "direct")
  assert.strictEqual(
    LaunchOptions.networkPolicy("Chromium", { ...options, args: ["--host-resolver-rules=MAP example.test 127.0.0.1"] }),
    "unverified"
  )
  assert.strictEqual(
    LaunchOptions.networkPolicy("Chromium", { ...options, args: ["--ignore-certificate-errors"] }),
    "tls"
  )
  assert.strictEqual(
    LaunchOptions.networkPolicy("Firefox", options, { "network.proxy.type": 1, "network.proxy.http": "proxy.test" }),
    "proxy"
  )
  assert.strictEqual(
    LaunchOptions.networkPolicy("Firefox", options, { "network.trr.mode": 3 }),
    "unverified"
  )
  assert.strictEqual(
    LaunchOptions.networkPolicy("WebKit", { ...options, env: { HTTPS_PROXY: "http://proxy.test:8080" } }),
    "proxy"
  )
})

/** A child process's argument or environment value as the test wrote it. */
const plain = (word: CommandLine.Word): string => Redacted.isRedacted(word) ? Redacted.value(word) : word

const makeHandle = (
  options: Omit<Parameters<typeof ChildProcessSpawner.makeHandle>[0], "exitStatus">
) =>
  ChildProcessSpawner.makeHandle({
    ...options,
    exitStatus: Effect.map(options.exitCode, (code) => ({ _tag: "Exited", code }))
  })

describe("DevToolsActivePort", () => {
  for (const port of [1, 9222, 65535]) {
    it.effect(`accepts port ${port} with or without a final newline`, () =>
      Effect.sync(() => {
        for (const ending of ["", "\n"]) {
          assert.deepStrictEqual(
            DevToolsActivePort.parse(`${port}\n/devtools/browser/8d0f3c2e-5b7a-4c1d-9e6f-0a1b2c3d4e5f${ending}`),
            {
              port,
              browserPath: "/devtools/browser/8d0f3c2e-5b7a-4c1d-9e6f-0a1b2c3d4e5f"
            }
          )
        }
      }))
  }
  for (
    const text of [
      "",
      "9222",
      "9222\n",
      "0\n/devtools/browser/8d0f3c2e-5b7a-4c1d-9e6f-0a1b2c3d4e5f",
      "65536\n/devtools/browser/8d0f3c2e-5b7a-4c1d-9e6f-0a1b2c3d4e5f",
      "-1\n/devtools/browser/8d0f3c2e-5b7a-4c1d-9e6f-0a1b2c3d4e5f",
      "+1\n/devtools/browser/8d0f3c2e-5b7a-4c1d-9e6f-0a1b2c3d4e5f",
      "1.5\n/devtools/browser/8d0f3c2e-5b7a-4c1d-9e6f-0a1b2c3d4e5f",
      "1e3\n/devtools/browser/8d0f3c2e-5b7a-4c1d-9e6f-0a1b2c3d4e5f",
      " 9222\n/devtools/browser/8d0f3c2e-5b7a-4c1d-9e6f-0a1b2c3d4e5f",
      "9222 \n/devtools/browser/8d0f3c2e-5b7a-4c1d-9e6f-0a1b2c3d4e5f",
      "9222\n/devtools/page/test",
      "9222\n/devtools/browser/",
      "9222\n/devtools/browser/8d0f3c2e-5b7a-4c1d-9e6f-0a1b2c3d4e5f path",
      "9222\n/devtools/browser/8d0f3c2e-5b7a-4c1d-9e6f-0a1b2c3d4e5f\nextra"
    ]
  ) {
    it.effect(`rejects ${JSON.stringify(text)}`, () =>
      Effect.sync(() => {
        assert.isUndefined(DevToolsActivePort.parse(text))
      }))
  }
  it.effect("accepts complete UUIDs without restricting their version or hex case", () =>
    Effect.sync(() => {
      for (const id of ["8d0f3c2e-5b7a-7c1d-9e6f-0a1b2c3d4e5f", "8D0F3C2E-5B7A-4C1D-9E6F-0A1B2C3D4E5F"]) {
        assert.deepStrictEqual(DevToolsActivePort.parse(`9222\n/devtools/browser/${id}`), {
          port: 9222,
          browserPath: `/devtools/browser/${id}`
        })
      }
    }))
  for (
    const id of [
      "8d0f3c2e-5b7a-4c1d-9e6f-0a1b2c3d4e5g",
      "8d0f3c2e_5b7a-4c1d-9e6f-0a1b2c3d4e5f",
      "8d0f3c2e-5b7a-4c1d-9e6f-0a1b2c3d4e5ff",
      "8d0f3c2e-5b7a-4c1d-9e6f-0a1b2c3d4e5f\r",
      "8d0f3c2e-5b7a-4c1d-9e6f-0a1b2c3d4e5f\u2028"
    ]
  ) {
    it.effect(`rejects malformed browser identifier ${id}`, () =>
      Effect.sync(() => {
        assert.isUndefined(DevToolsActivePort.parse(`9222\n/devtools/browser/${id}`))
      }))
  }
  // Chromium writes `port\n/devtools/browser/<lowercase v4 UUID>` with no final newline, so a read torn inside the
  // path still has both lines; only the identifier's shape shows the write isn't finished.
  it.effect("rejects a browser path cut short inside its identifier", () =>
    Effect.sync(() => {
      const id = "8d0f3c2e-5b7a-4c1d-9e6f-0a1b2c3d4e5f"
      assert.deepStrictEqual(DevToolsActivePort.parse(`9222\n/devtools/browser/${id}`), {
        port: 9222,
        browserPath: `/devtools/browser/${id}`
      })
      for (const length of [1, 8, 20, 35]) {
        assert.isUndefined(DevToolsActivePort.parse(`9222\n/devtools/browser/${id.slice(0, length)}`))
      }
    }))
  layer(NodeServices.layer)("readiness", (it) => {
    for (const content of ["9222\n", "65536\n/devtools/browser/8d0f3c2e-5b7a-4c1d-9e6f-0a1b2c3d4e5f", undefined]) {
      it.effect(`bounds waiting for ${JSON.stringify(content)} on the live clock`, () =>
        Effect.gen(function*() {
          const fs = yield* FileSystem.FileSystem
          let reads = 0
          const readFileString: FileSystem.FileSystem["readFileString"] = () =>
            Effect.suspend(() => {
              reads++
              return content === undefined ? fs.readFileString("/missing-strider-active-port") : Effect.succeed(content)
            })
          const exit = yield* DevToolsActivePort.read("/profile", { timeout: "120 millis" }).pipe(
            Effect.provideService(FileSystem.FileSystem, { ...fs, readFileString }),
            Effect.exit
          )
          assert.isTrue(Exit.isFailure(exit))
          assert.isAtLeast(reads, 2)
        }))
    }
    const old = "09222\n/devtools/browser/8d0f3c2e-5b7a-4c1d-9e6f-0a1b2c3d4e5f"
    for (const exited of [false, true]) {
      it.effect(`rejects unchanged endpoint identity when ${exited ? "the child exits" : "the wait expires"}`, () =>
        Effect.gen(function*() {
          const fs = yield* FileSystem.FileSystem
          let reads = 0
          const exit = yield* DevToolsActivePort.read("/profile", {
            previous: DevToolsActivePort.parse(old),
            timeout: "120 millis",
            until: () => Effect.succeed(exited)
          }).pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              readFileString: () =>
                Effect.sync(() => {
                  reads++
                  return old.slice(1).toUpperCase().replace("/DEVTOOLS/BROWSER/", "/devtools/browser/") + "\n"
                })
            }),
            Effect.exit
          )
          assert.isTrue(Exit.isFailure(exit))
          if (exited) assert.strictEqual(reads, 1)
          else assert.isAtLeast(reads, 2)
        }))
    }
    it.effect("accepts the same port with a new browser UUID", () =>
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const current = "9222\n/devtools/browser/22222222-2222-4222-8222-222222222222"
        const endpoint = yield* DevToolsActivePort.read("/profile", { previous: DevToolsActivePort.parse(old) }).pipe(
          Effect.provideService(FileSystem.FileSystem, { ...fs, readFileString: () => Effect.succeed(current) })
        )
        assert.deepStrictEqual(endpoint, DevToolsActivePort.parse(current))
      }))
    it.effect("snapshots missing and partial files without an endpoint and preserves read errors", () =>
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        assert.isUndefined(yield* DevToolsActivePort.snapshot("/missing-strider-profile"))
        assert.isUndefined(
          yield* DevToolsActivePort.snapshot("/profile").pipe(
            Effect.provideService(FileSystem.FileSystem, { ...fs, readFileString: () => Effect.succeed("9222\n") })
          )
        )
        const error = PlatformError.systemError({
          _tag: "PermissionDenied",
          module: "FileSystem",
          method: "readFileString",
          pathOrDescriptor: "/profile/DevToolsActivePort"
        })
        const failure = yield* DevToolsActivePort.snapshot("/profile").pipe(
          Effect.provideService(FileSystem.FileSystem, { ...fs, readFileString: () => Effect.fail(error) }),
          flipLaunch
        )
        assert.strictEqual(failure, error)
      }))
    it.effect("stops retrying when the process exits", () =>
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        let reads = 0
        const exit = yield* DevToolsActivePort.read("/profile", {
          timeout: "1 second",
          until: () => Effect.succeed(true)
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readFileString: () =>
              Effect.sync(() => {
                reads++
                return "9222\n"
              })
          }),
          Effect.exit
        )
        assert.isTrue(Exit.isFailure(exit))
        assert.strictEqual(reads, 1)
      }))
  })
})

/** A launch's failure outside any operation, which is never a deadline's `Timeout`. */
const launchError = <E>(error: E): Exclude<E, Deadline.Timeout> => {
  assert(!Deadline.isTimeout(error), "a launch outside any operation ended with a deadline's Timeout")
  return error as Exclude<E, Deadline.Timeout>
}

/** `Effect.flip` for a launch outside any operation. */
const flipLaunch = <A, E, R>(self: Effect.Effect<A, E, R>) => Effect.map(Effect.flip(self), launchError)

/** `Exit.findErrorOption` for a launch outside any operation. */
const launchErrorOf = <A, E>(exit: Exit.Exit<A, E>) => Option.map(Exit.findErrorOption(exit), launchError)

/** A scoped process-platform stub for fake launchers; no production override or public bypass. */
const onPlatform = (platform: NodeJS.Platform) => <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!
      Object.defineProperty(process, "platform", { ...descriptor, value: platform })
      return descriptor
    }),
    () => effect,
    (descriptor) =>
      Effect.sync(() => {
        Object.defineProperty(process, "platform", descriptor)
      })
  )

/** The launch's `Timeout`, saying which command went unanswered. */
const assertUnanswered = (exit: Exit.Exit<unknown, unknown>, method: string) => {
  const error = Exit.findErrorOption(exit)
  assert(Option.isSome(error) && Deadline.isTimeout(error.value), inspect(exit))
  assert.strictEqual(error.value.operation, "Browser.launch")
  assert.include(error.value.message, method)
}

/**
 * A browser that answers each command with `results`' entry for its method, `{}` otherwise, after `delay`
 * milliseconds, and never answers `unanswered`. `delays` overrides `delay` by method, and `events` are what the
 * browser reports when it receives a method on the connection itself, not on a session, before its reply; `report`
 * reports one at any time.
 */
const scriptedBrowser = Effect.fnUntraced(function*(options: {
  readonly frame?: ((id: number, result: unknown) => unknown) | undefined
  readonly results: Record<string, unknown>
  readonly delay: number
  readonly unanswered?: string | undefined
  readonly delays?: Record<string, number> | undefined
  readonly events?: Record<string, ReadonlyArray<object>> | undefined
}) {
  const replies = yield* Queue.make<string>()
  const sent: Array<string> = []
  const answered: Array<string> = []
  const transport: Transport.Transport = {
    send: (text) => {
      const { id, method, sessionId } = JSON.parse(text) as { id: number; method: string; sessionId?: string }
      sent.push(method)
      const events = sessionId === undefined ? options.events?.[method] ?? [] : []
      for (const event of events) Queue.offerUnsafe(replies, JSON.stringify(event))
      if (method === options.unanswered) return Effect.void
      const result = options.results[method] ?? {}
      const reply = JSON.stringify(options.frame === undefined ? { id, sessionId, result } : options.frame(id, result))
      return BrowserClock.live.sleep(options.delays?.[method] ?? options.delay).pipe(
        Effect.andThen(Effect.sync(() => {
          answered.push(method)
          Queue.offerUnsafe(replies, reply)
        })),
        Effect.forkDetach,
        Effect.asVoid
      )
    },
    messages: Stream.fromQueue(replies),
    closed: Effect.never
  }
  const report = (event: object) => Effect.sync(() => void Queue.offerUnsafe(replies, JSON.stringify(event)))
  return { transport, sent, answered, report }
})

/** A target Chromium reports attaching. */
const attachedTarget = (targetId: string, sessionId: string, type: string, openerId?: string) => ({
  method: "Target.attachedToTarget",
  params: {
    sessionId,
    targetInfo: {
      targetId,
      type,
      title: "",
      url: "about:blank",
      attached: true,
      ...(openerId === undefined ? {} : { openerId })
    },
    waitingForDebugger: false
  }
})

const pageSetupResults = (targetId: string) => ({
  "Page.getFrameTree": {
    frameTree: {
      frame: { id: targetId, loaderId: "L1", url: "about:blank", securityOrigin: "://", mimeType: "text/html" }
    }
  },
  "Page.addScriptToEvaluateOnNewDocument": { identifier: "script" }
})

const cdpResults = {
  "Browser.getVersion": {
    protocolVersion: "1.3",
    product: "Chrome/1.0",
    revision: "@0",
    userAgent: "Chrome/1.0",
    jsVersion: "1.0"
  },
  "Target.getBrowserContexts": { browserContextIds: [] }
}

const bidiResults = {
  "session.new": {
    sessionId: "session",
    capabilities: {
      acceptInsecureCerts: false,
      browserName: "firefox",
      browserVersion: "1.0",
      platformName: "linux",
      setWindowRect: false,
      userAgent: "Firefox/1.0"
    }
  },
  "session.subscribe": { subscription: "subscription" },
  "browsingContext.getTree": { contexts: [] }
}

describe("A new tab's setup", () => {
  /**
   * Connects as a launch would, resolving `outcome` when a page is first ready or removed, with the page facts
   * reported by then.
   */
  const launchedWith = Effect.fnUntraced(function*(
    transport: Transport.Transport,
    deadline: "5 seconds" | "300 millis",
    commandTimeout: "5 millis" | "5 seconds" = "5 millis"
  ) {
    const outcome = yield* Deferred.make<ReadonlyArray<"PageAdded" | "PageReady" | "NavigableRemoved">>()
    const facts: Array<"PageAdded" | "PageReady" | "NavigableRemoved"> = []
    const connection = yield* Effect.flatMap(Operation.record, (record) =>
      Launch.bound(
        record,
        CdpAdapter.connect(transport, {
          ownership: "launched",
          sink: (fact) =>
            Effect.suspend(() => {
              if (fact._tag === "PageAdded") facts.push(fact._tag)
              if (fact._tag !== "PageReady" && fact._tag !== "NavigableRemoved") return Effect.void
              facts.push(fact._tag)
              return Deferred.succeed(outcome, [...facts]).pipe(Effect.asVoid)
            })
        })
      )).pipe(
        Operation.named("Browser.launch"),
        Deadline.within(deadline),
        Protocol.withCommandTimeout(commandTimeout)
      )
    return { connection, outcome }
  })

  const firstPage = (options: { readonly delay: number; readonly unanswered?: string | undefined }) =>
    scriptedBrowser({
      results: { ...cdpResults, ...pageSetupResults("T1") },
      events: { "Target.setAutoAttach": [attachedTarget("T1", "S1", "page")] },
      delays: { "Page.enable": options.delay },
      delay: 0,
      unanswered: options.unanswered
    })

  it.live("CDP: keeps the first page when its setup replies past the command timeout", () =>
    Effect.gen(function*() {
      const browser = yield* firstPage({ delay: 80 })
      const { outcome } = yield* launchedWith(browser.transport, "5 seconds")
      assert.deepStrictEqual(yield* Deferred.await(outcome), ["PageAdded", "PageReady"])
    }).pipe(Effect.scoped))

  it.live("CDP: a short launch deadline doesn't cut the first page's setup short", () =>
    Effect.gen(function*() {
      const browser = yield* firstPage({ delay: 600 })
      const { outcome } = yield* launchedWith(browser.transport, "300 millis", "5 seconds")
      assert.deepStrictEqual(yield* Deferred.await(outcome), ["PageAdded", "PageReady"])
    }).pipe(Effect.scoped))

  const worker = (options: { readonly unanswered?: string | undefined }) =>
    scriptedBrowser({
      results: cdpResults,
      events: { "Target.setAutoAttach": [attachedTarget("W1", "S1", "service_worker")] },
      delays: { "Network.enable": 80 },
      delay: 0,
      unanswered: options.unanswered
    })

  it.live("CDP: a launch waits past the command timeout for a service worker it already has", () =>
    Effect.gen(function*() {
      const browser = yield* worker({})
      yield* launchedWith(browser.transport, "5 seconds")
      assert.include(browser.answered, "Network.enable")
    }).pipe(Effect.scoped))

  it.live("CDP: a service worker that never answers fails the launch at its deadline", () =>
    Effect.gen(function*() {
      const browser = yield* worker({ unanswered: "Network.enable" })
      const exit = yield* launchedWith(browser.transport, "300 millis").pipe(Effect.exit)
      const error = Exit.findErrorOption(exit)
      assert(Option.isSome(error) && Deadline.isTimeout(error.value), inspect(exit))
    }).pipe(Effect.scoped))

  it.live("CDP: a popup's setup still ends at the command timeout", () =>
    Effect.gen(function*() {
      const browser = yield* scriptedBrowser({
        results: { ...cdpResults, ...pageSetupResults("P1") },
        delays: { "Page.enable": 80 },
        delay: 0
      })
      const { outcome } = yield* launchedWith(browser.transport, "5 seconds")
      yield* browser.report(attachedTarget("P1", "S1", "page", "OPENER"))
      assert.deepStrictEqual(yield* Deferred.await(outcome), ["PageAdded", "NavigableRemoved"])
    }).pipe(Effect.scoped))

  const newPage = Effect.fnUntraced(function*(
    options: { readonly unanswered?: string | undefined },
    deadline: "5 seconds" | "300 millis"
  ) {
    const browser = yield* scriptedBrowser({
      results: {
        ...cdpResults,
        ...pageSetupResults("T2"),
        "Target.createTarget": { targetId: "T2" },
        "Page.getNavigationHistory": { currentIndex: 0, entries: [] },
        "Target.closeTarget": { success: true }
      },
      events: { "Target.createTarget": [attachedTarget("T2", "S2", "page")] },
      delays: { "Page.enable": 80 },
      delay: 0,
      unanswered: options.unanswered
    })
    const raw = yield* CdpAdapter.connect(browser.transport, { ownership: "attached", sink: () => Effect.void }).pipe(
      Protocol.withCommandTimeout("20 millis")
    )
    const exit = yield* BoundedAdapter.make(raw).createPage(raw.defaultContext).pipe(
      Operation.named("Browser.newPage"),
      Deadline.within(deadline),
      Effect.exit
    )
    return { browser, exit }
  })

  it.live("CDP: newPage waits for a setup reply past the command timeout, until its deadline", () =>
    Effect.gen(function*() {
      const { exit } = yield* newPage({}, "5 seconds")
      assert(Exit.isSuccess(exit), inspect(exit))
    }).pipe(Effect.scoped))

  it.live("CDP: newPage whose setup is never answered times out and closes the tab", () =>
    Effect.gen(function*() {
      const { browser, exit } = yield* newPage({ unanswered: "Page.enable" }, "300 millis")
      const error = Exit.findErrorOption(exit)
      assert(Option.isSome(error) && Deadline.isTimeout(error.value), inspect(exit))
      yield* BrowserClock.live.sleep(100)
      assert.include(browser.sent, "Target.closeTarget")
    }).pipe(Effect.scoped))
})

describe("A launch's handshake", () => {
  const backends = [
    {
      name: "CDP",
      connect: (transport: Transport.Transport, ownership: "launched" | "attached") =>
        CdpAdapter.connect(transport, { sink: () => Effect.void, ownership }),
      browser: { results: cdpResults },
      command: "Browser.getVersion"
    },
    {
      name: "BiDi",
      connect: (transport: Transport.Transport, ownership: "launched" | "attached") =>
        BidiAdapter.connect(transport, { sink: () => Effect.void, ownership }),
      browser: {
        results: bidiResults,
        frame: (id: number, result: unknown) => ({ type: "success", id, result })
      },
      command: "session.new"
    }
  ]
  const launching = (deadline: "5 seconds" | "300 millis") => <A, E, R>(connect: Effect.Effect<A, E, R>) =>
    Effect.flatMap(Operation.record, (record) => Launch.bound(record, connect)).pipe(
      Operation.named("Browser.launch"),
      Deadline.within(deadline),
      Protocol.withCommandTimeout("5 millis")
    )

  // Without `Launch.bound`, whose timer can end the launch before the handshake goes on past the ignored command
  it.live("CDP: names the unanswered context lookup even though a refused lookup is optional", () =>
    Effect.gen(function*() {
      const method = "Target.getBrowserContexts"
      const browser = yield* scriptedBrowser({ results: cdpResults, delay: 0, unanswered: method })
      const exit = yield* CdpAdapter.connect(browser.transport, {
        ownership: "launched",
        sink: () => Effect.void
      }).pipe(
        Operation.named("Browser.launch"),
        Deadline.within("300 millis"),
        Protocol.withCommandTimeout("5 millis"),
        Effect.scoped,
        Effect.exit
      )
      assertUnanswered(exit, method)
      assert.strictEqual(browser.sent.at(-1), method, browser.sent.join(" "))
    }))

  for (const backend of backends) {
    it.live(`${backend.name}: waits for a reply past the command timeout, until the launch's deadline`, () =>
      Effect.gen(function*() {
        const browser = yield* scriptedBrowser({ ...backend.browser, delay: 30 })
        yield* launching("5 seconds")(backend.connect(browser.transport, "launched"))
        assert.include(browser.answered, backend.command)
      }).pipe(Effect.scoped))

    it.live(`${backend.name}: fails with the launch's Timeout, naming the command never answered`, () =>
      Effect.gen(function*() {
        const browser = yield* scriptedBrowser({ ...backend.browser, delay: 0, unanswered: backend.command })
        const exit = yield* launching("300 millis")(backend.connect(browser.transport, "launched")).pipe(
          Effect.scoped,
          Effect.exit
        )
        assertUnanswered(exit, backend.command)
      }))

    it.live(`${backend.name}: an attach ends at the command timeout`, () =>
      Effect.gen(function*() {
        const browser = yield* scriptedBrowser({ ...backend.browser, delay: 0, unanswered: backend.command })
        const error = yield* backend.connect(browser.transport, "attached").pipe(
          Protocol.withCommandTimeout("5 millis"),
          Effect.scoped,
          Effect.flip
        )
        assert(error._tag === "BrowserError" && error.reason._tag === "ConnectionFailed", String(error))
        assert.include(error.reason.hint, "got no reply within 5ms")
      }))
  }

  it.live("BiDi: the commands that close a launched browser are waited for after the launch's deadline", () =>
    Effect.gen(function*() {
      const browser = yield* scriptedBrowser({
        results: bidiResults,
        frame: (id, result) => ({ type: "success", id, result }),
        delay: 50
      })
      const scope = yield* Scope.make()
      yield* Effect.flatMap(Operation.record, (record) =>
        Launch.bound(
          record,
          BidiAdapter.connect(browser.transport, {
            sink: () => Effect.void,
            ownership: "launched",
            exited: BrowserClock.live.sleep(200).pipe(Effect.as(ChildProcessSpawner.ExitCode(0)))
          })
        )).pipe(Operation.named("Browser.launch"), Deadline.within("300 millis"), Scope.provide(scope))
      yield* BrowserClock.live.sleep(350)
      yield* Scope.close(scope, Exit.void)
      assert.includeMembers(browser.sent, ["browser.close", "session.end"], browser.sent.join(" "))
      assert.includeMembers(browser.answered, ["browser.close", "session.end"])
    }))
})

describe("launch default-context cleanup", () => {
  for (const interrupt of [false, true]) {
    it.live(`closes the connection when default-context setup ${interrupt ? "is interrupted" : "times out"}`, () =>
      Effect.gen(function*() {
        let closed = false
        const configuring = yield* Deferred.make<void>()
        const backend = BrowserImpl.layerLaunched("fake", {}, () => undefined, (sink) =>
          Effect.gen(function*() {
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                closed = true
              })
            )
            const adapter = yield* Fake.connect([], {
              info: new Browser.Info(Fake.info),
              capabilities: new Browser.CapabilitySet({
                entries: Fake.capabilities.map((entry) =>
                  entry.name === "fileChooser"
                    ? { ...entry, status: "supported" as const } :
                    entry
                )
              })
            })(sink)
            return {
              ...adapter,
              declare: () => Deferred.succeed(configuring, undefined).pipe(Effect.andThen(Effect.never))
            }
          }))
        const pending = yield* Layer.build(backend).pipe(
          Deadline.within(interrupt ? "10 seconds" : "100 millis"),
          Effect.forkChild
        )
        yield* Deferred.await(configuring)
        if (interrupt) yield* Fiber.interrupt(pending)
        const exit = yield* Fiber.await(pending)
        assert.isTrue(closed, "the connection outlived the failed layer build")
        if (!interrupt) {
          assert(Exit.isFailure(exit))
          const error = Option.getOrThrow(Exit.findErrorOption(exit))
          assert(Deadline.isTimeout(error))
          assert.strictEqual(error.operation, "Browser.launch")
        }
      }).pipe(Effect.scoped))
  }
})

describe("Chromium launcher", () => {
  layer(NodeServices.layer, { excludeTestServices: true })((it) => {
    for (const exited of [false, true]) {
      it.effect(
        exited
          ? "preserves a known process exit when stderr stays open until the operation deadline"
          : "names the endpoint wait when the launch operation interrupts a running browser",
        () =>
          Effect.gen(function*() {
            const fs = yield* FileSystem.FileSystem
            let spawned = false
            let stopped = false
            const spawner = ChildProcessSpawner.make(() =>
              Effect.gen(function*() {
                spawned = true
                yield* Effect.addFinalizer(() =>
                  Effect.sync(() => {
                    stopped = true
                  })
                )
                return makeHandle({
                  pid: ChildProcessSpawner.ProcessId(9000002),
                  exitCode: exited ? Effect.succeed(ChildProcessSpawner.ExitCode(3)) : Effect.never,
                  isRunning: Effect.succeed(!exited),
                  kill: () => Effect.void,
                  stdin: Sink.drain,
                  stdout: Stream.empty,
                  stderr: Stream.make(new TextEncoder().encode("early diagnostic\n")).pipe(Stream.concat(Stream.never)),
                  all: Stream.never,
                  getInputFd: () => Sink.drain,
                  getOutputFd: () => Stream.empty,
                  unref: Effect.succeed(Effect.void)
                })
              })
            )
            const backend = BrowserImpl.layerLaunched("Chromium", undefined, () => undefined, () =>
              // Keep the readiness timer later so the operation's timer wins deterministically.
              ChromiumLauncher.launchWithPort({
                startupWindow: false,
                executablePath: "/fake/chromium",
                userDataDir: "/fake/profile",
                timeout: "10 seconds"
              }).pipe(
                Effect.andThen(Effect.die("An endpoint was never published"))
              ))
            const result = yield* Layer.build(backend).pipe(
              Deadline.within("100 millis"),
              Effect.provideService(FileSystem.FileSystem, {
                ...fs,
                exists: (path) => path === "/fake/chromium" ? Effect.succeed(true) : fs.exists(path),
                makeDirectory: () => Effect.void
              }),
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              Effect.provideService(Socket.WebSocketConstructor, () => {
                throw new Error("Unexpected connection")
              }),
              Effect.exit
            )
            assert.isTrue(spawned)
            assert.isTrue(stopped, "a failed build must close its process before the caller's scope closes")
            assert(Exit.isFailure(result))
            const error = Option.getOrThrow(Exit.findErrorOption(result))
            if (exited) {
              assert(!Deadline.isTimeout(error), "a known process exit became Timeout while draining stderr")
              assert(error._tag === "BrowserError" && error.reason._tag === "ProcessExited")
              assert.include(error.reason.stderrTail, "early diagnostic")
            } else {
              assert(Deadline.isTimeout(error))
              assert.strictEqual(error.operation, "Browser.launch")
              assert.match(JSON.stringify({ hint: error.hint, history: error.history }), /DevToolsActivePort/)
            }
          })
      )
    }

    it.effect("does not connect to a complete endpoint left by a previous Chromium child", () =>
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "strider-stale-port-" })
        const executablePath = `${directory}/chromium`
        const active = `${directory}/DevToolsActivePort`
        const previous = "41001\n/devtools/browser/11111111-1111-4111-8111-111111111111"
        const current = "41002\n/devtools/browser/22222222-2222-4222-8222-222222222222"
        yield* fs.writeFileString(executablePath, "")
        yield* fs.chmod(executablePath, 0o755)
        yield* fs.writeFileString(active, previous)
        yield* fs.writeFileString(`${directory}/caller-owned`, "keep")
        let spawned = false
        let published = false
        let reads = 0
        const connections: Array<string> = []
        const premature: Array<string> = []
        const spawner = ChildProcessSpawner.make(() =>
          Effect.sync(() => {
            spawned = true
            return makeHandle({
              pid: ChildProcessSpawner.ProcessId(1),
              exitCode: Effect.never,
              isRunning: Effect.succeed(true),
              kill: () => Effect.void,
              stdin: Sink.drain,
              stdout: Stream.empty,
              stderr: Stream.never,
              all: Stream.never,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
              unref: Effect.succeed(Effect.void)
            })
          })
        )
        const publishing: FileSystem.FileSystem = {
          ...fs,
          readFileString: Effect.fnUntraced(function*(path, options) {
            if (path === active && spawned && !published && reads++ > 0) {
              yield* fs.writeFileString(active, current)
              published = true
            }
            const result = yield* fs.readFileString(path, options).pipe(Effect.exit)
            if (path === active && spawned && !published && result._tag === "Failure") {
              yield* fs.writeFileString(active, current)
              published = true
            }
            return yield* result
          })
        }
        yield* ChromiumLauncher.launchWithPort({
          startupWindow: true,
          executablePath,
          userDataDir: directory,
          timeout: "1 second"
        }).pipe(
          Effect.scoped,
          Effect.provideService(FileSystem.FileSystem, publishing),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(Socket.WebSocketConstructor, (url) => {
            connections.push(String(url))
            if (!published) premature.push(String(url))
            throw new Error("stop at the connection boundary")
          }),
          flipLaunch
        )
        assert.strictEqual(yield* fs.readFileString(`${directory}/caller-owned`), "keep")
        assert.deepStrictEqual(premature, [], "must wait for this child to publish before connecting")
        assert.deepStrictEqual(connections, [`ws://127.0.0.1:41002${current.split("\n")[1]}`])
      }))
    it.effect("refuses snapshot read errors before spawning or connecting", () =>
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        let spawned = false
        let connected = false
        const error = PlatformError.systemError({
          _tag: "PermissionDenied",
          module: "FileSystem",
          method: "readFileString",
          pathOrDescriptor: "/profile/DevToolsActivePort"
        })
        const failure = yield* ChromiumLauncher.launchWithPort({
          startupWindow: true,
          executablePath: "/fake/chromium",
          userDataDir: "/profile"
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            exists: () => Effect.succeed(true),
            makeDirectory: () => Effect.void,
            readFileString: () => Effect.fail(error)
          }),
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() => {
              spawned = true
              return Effect.die("must not spawn")
            })
          ),
          Effect.provideService(Socket.WebSocketConstructor, () => {
            connected = true
            throw new Error("must not connect")
          }),
          Effect.scoped,
          flipLaunch
        )
        assert(failure.reason._tag === "ProfileUnavailable")
        assert.strictEqual(failure.reason.path, "/profile/DevToolsActivePort")
        assert.include(failure.reason.hint, "Couldn't read the previous DevToolsActivePort")
        assert.strictEqual(failure.reason.cause, error)
        assert.strictEqual(failure.cause, failure.reason.cause)
        assert.deepStrictEqual(failure.diagnostics.progress.map((step) => step.step), ["read the profile"])
        assert.isFalse(spawned)
        assert.isFalse(connected)
      }))
    const withStderr = (
      stderr: ChildProcessSpawner.ChildProcessHandle["stderr"],
      running: boolean,
      exitCode: ChildProcessSpawner.ChildProcessHandle["exitCode"]
    ) =>
      Launch.spawn("/fake/chromium", [], "/fake/profile", {}).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.succeed(makeHandle({
              pid: ChildProcessSpawner.ProcessId(9000002),
              exitCode,
              isRunning: Effect.succeed(running),
              kill: () => Effect.void,
              stdin: Sink.drain,
              stdout: Stream.empty,
              stderr,
              all: stderr,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
              unref: Effect.succeed(Effect.void)
            }))
          )
        )
      )

    it.effect("fails with ExecutableNotFound for a path where nothing is, pointing to strider browsers", () =>
      Effect.gen(function*() {
        const error = yield* ChromiumLauncher.launch({ startupWindow: true, executablePath: "/nowhere/chrome" }).pipe(
          flipLaunch
        )
        assert(error.reason._tag === "ExecutableNotFound")
        assert.deepStrictEqual(error.reason.searched, ["/nowhere/chrome"])
        assert.include(error.reason.hint, "strider browsers")
      }))

    it.effect("fails with InvalidInput, looking nowhere, for a relative path, a command name or no path", () =>
      Effect.gen(function*() {
        const untyped = [
          { executablePath: "chromium" },
          { executablePath: "./browsers/chrome" },
          {}
        ] as unknown as ReadonlyArray<ChromiumLauncher.Options>
        for (const options of untyped) {
          const error = yield* ChromiumLauncher.launch(options).pipe(flipLaunch)
          assert(error.reason._tag === "InvalidInput")
          assert.strictEqual(error.reason.input, "executablePath")
          assert.include(error.reason.hint, "strider browsers")
        }
      }))

    it.effect("takes a path as absolute on POSIX and on Windows", () =>
      Effect.sync(() => {
        for (
          const path of ["/usr/bin/chromium", "C:\\Chrome\\chrome.exe", "c:/chrome.exe", "\\\\host\\share\\chrome.exe"]
        ) {
          assert.isTrue(Launch.isAbsolute(path), path)
        }
        for (const path of ["chromium", "./chrome", "bin/chrome", "C:chrome.exe", ""]) {
          assert.isFalse(Launch.isAbsolute(path), path)
        }
      }))

    it.effect("passes the profile's arguments, then the caller's, then its own", () =>
      Effect.sync(() => {
        const args = ChromiumLauncher.argsFor(
          { startupWindow: true, profile: "concurrent", args: ["--lang=de"] },
          "/profile",
          "pipe"
        )
        assert.include(args, "--disable-renderer-backgrounding")
        assert.isBelow(args.indexOf("--no-first-run"), args.indexOf("--lang=de"))
        assert.deepStrictEqual(args.slice(-3), ["--remote-debugging-pipe", "--user-data-dir=/profile", "about:blank"])
        assert.notInclude(
          ChromiumLauncher.argsFor({ startupWindow: true, profile: "stock", headless: false }, "/p", "pipe"),
          "--no-first-run"
        )
      }))

    it.effect("opens the startup window only when asked, removing it with Chromium's own switch otherwise", () =>
      Effect.sync(() => {
        const windowless = ChromiumLauncher.argsFor({ startupWindow: false }, "/p", "pipe")
        assert.strictEqual(windowless.at(-1), "--no-startup-window")
        assert.notInclude(windowless, "about:blank")
        // The caller's own copy of the switch is harmless beside the launch's
        const twice = ChromiumLauncher.argsFor({ startupWindow: false, args: ["--no-startup-window"] }, "/p", "pipe")
        assert.strictEqual(twice.at(-1), "--no-startup-window")
        const windowed = ChromiumLauncher.argsFor({ startupWindow: true }, "/p", "pipe")
        assert.strictEqual(windowed.at(-1), "about:blank")
        assert.notInclude(windowed, "--no-startup-window")
      }))

    it.effect("with the startup window, opens about:blank as the first tab unless an argument of the caller's is a page", () =>
      Effect.sync(() => {
        assert.strictEqual(
          ChromiumLauncher.argsFor({ startupWindow: true, args: ["--window-size=800,600"] }, "/p", "pipe").at(-1),
          "about:blank"
        )
        const args = ChromiumLauncher.argsFor(
          { startupWindow: true, args: ["--lang=de", "http://127.0.0.1/"] },
          "/p",
          "pipe"
        )
        assert.notInclude(args, "about:blank")
        assert.strictEqual(args.at(-1), "--user-data-dir=/p")
        assert.notInclude(
          ChromiumLauncher.argsFor({ startupWindow: true, profileArgs: ["file:///start.html"] }, "/p", "pipe"),
          "about:blank"
        )
      }))

    for (
      const [transport, launch] of [
        ["pipe", ChromiumLauncher.launch],
        ["port", ChromiumLauncher.launchWithPort]
      ] as const
    ) {
      it.effect(`over ${transport}, refuses a page in args or profileArgs when startupWindow is false`, () =>
        Effect.gen(function*() {
          const fromArgs = yield* Effect.scoped(launch({
            executablePath: "/nowhere/chrome",
            startupWindow: false,
            args: ["--lang=de", "http://127.0.0.1/"]
          })).pipe(flipLaunch, Effect.provide(NodeSocket.layerWebSocketConstructor))
          assert(fromArgs.reason._tag === "InvalidInput")
          assert.strictEqual(fromArgs.reason.input, "args")
          assert.include(fromArgs.reason.hint, "startupWindow: true")
          assert.deepStrictEqual(fromArgs.diagnostics.progress.map((step) => step.step), ["check the options"])

          const fromProfile = yield* Effect.scoped(launch({
            executablePath: "/nowhere/chrome",
            startupWindow: false,
            profileArgs: ["file:///start.html"]
          })).pipe(flipLaunch, Effect.provide(NodeSocket.layerWebSocketConstructor))
          assert(fromProfile.reason._tag === "InvalidInput")
          assert.strictEqual(fromProfile.reason.input, "profile")
          assert.include(fromProfile.reason.hint, "startupWindow: true")
          assert.deepStrictEqual(fromProfile.diagnostics.progress.map((step) => step.step), ["check the options"])

          // Switches alone pass the conflict check and reach the executable check
          const switchesOnly = yield* Effect.scoped(launch({
            executablePath: "/nowhere/chrome",
            startupWindow: false,
            profileArgs: ["--disable-extensions"],
            args: ["--lang=de", "--window-size=800,600"]
          })).pipe(flipLaunch, Effect.provide(NodeSocket.layerWebSocketConstructor))
          assert.strictEqual(switchesOnly.reason._tag, "ExecutableNotFound")
        }))

      it.effect(`over ${transport}, refuses --no-startup-window in args or profileArgs when startupWindow is true`, () =>
        Effect.gen(function*() {
          for (
            const raw of ["--no-startup-window", "-no-startup-window", " --no-startup-window", "--no-startup-window=1"]
          ) {
            const fromArgs = yield* Effect.scoped(launch({
              executablePath: "/nowhere/chrome",
              startupWindow: true,
              args: ["--lang=de", raw]
            })).pipe(flipLaunch, Effect.provide(NodeSocket.layerWebSocketConstructor))
            assert(fromArgs.reason._tag === "InvalidInput", raw)
            assert.strictEqual(fromArgs.reason.input, "args", raw)
            assert.include(fromArgs.reason.hint, JSON.stringify(raw), raw)
            assert.deepStrictEqual(fromArgs.diagnostics.progress.map((step) => step.step), ["check the options"], raw)
          }

          for (const raw of ["--no-startup-window", "-no-startup-window"]) {
            const fromProfile = yield* Effect.scoped(launch({
              executablePath: "/nowhere/chrome",
              startupWindow: true,
              profileArgs: [raw]
            })).pipe(flipLaunch, Effect.provide(NodeSocket.layerWebSocketConstructor))
            assert(fromProfile.reason._tag === "InvalidInput", raw)
            assert.strictEqual(fromProfile.reason.input, "profile", raw)
            assert.include(fromProfile.reason.hint, JSON.stringify(raw), raw)
            assert.deepStrictEqual(
              fromProfile.diagnostics.progress.map((step) => step.step),
              ["check the options"],
              raw
            )
          }

          // After `--`, the switch is an operand and reaches the executable check
          for (
            const options of [
              { args: ["--", "--no-startup-window"] },
              { profileArgs: ["--"], args: ["--no-startup-window"] }
            ] as const
          ) {
            const afterTerminator = yield* Effect.scoped(launch({
              executablePath: "/nowhere/chrome",
              startupWindow: true,
              ...options
            })).pipe(flipLaunch, Effect.provide(NodeSocket.layerWebSocketConstructor))
            assert.strictEqual(afterTerminator.reason._tag, "ExecutableNotFound")
          }
        }))
    }

    it.effect("reads whether args remove Chromium's startup window under Chromium's switch rules", () =>
      Effect.sync(() => {
        for (
          const args of [
            ["--no-startup-window"],
            ["-no-startup-window"],
            [" --no-startup-window "],
            ["--no-startup-window=1"],
            ["--lang=de", "-no-startup-window=1"]
          ]
        ) {
          assert.isTrue(ChromiumLauncher.removesStartupWindow(args), JSON.stringify(args))
        }
        for (
          const args of [
            undefined,
            [],
            ["--lang=de"],
            ["--", "--no-startup-window"],
            ["--", "-no-startup-window"]
          ]
        ) {
          assert.isFalse(ChromiumLauncher.removesStartupWindow(args), JSON.stringify(args))
        }
      }))

    it.effect("states a fine pointer with hover when headless, before the caller's arguments, and not when headed", () =>
      Effect.sync(() => {
        const [pointer] = ChromiumLauncher.headlessPointerArgs
        for (const profile of ["automation", "concurrent", "stock"] as const) {
          const args = ChromiumLauncher.argsFor(
            { startupWindow: true, profile, args: ["--blink-settings=primaryHoverType=1"] },
            "/p",
            "pipe"
          )
          assert.strictEqual(args[args.indexOf("--headless") + 1], pointer, profile)
          assert.isBelow(args.indexOf(pointer!), args.indexOf("--blink-settings=primaryHoverType=1"), profile)
        }
        assert.notInclude(ChromiumLauncher.argsFor({ startupWindow: true, headless: false }, "/p", "pipe"), pointer)
      }))

    it.effect("leaves out its own debugging port when launching with a port and the caller's args set one", () =>
      Effect.sync(() => {
        for (const arg of ["--remote-debugging-port=9470", "-remote-debugging-port=9470"]) {
          const args = ChromiumLauncher.argsFor({ startupWindow: false, args: [arg] }, "/p", "port")
          assert.include(args, arg)
          assert.notInclude(args, "--remote-debugging-port=0", arg)
          assert.include(
            ChromiumLauncher.argsFor({ startupWindow: false, args: [arg] }, "/p", "pipe"),
            "--remote-debugging-pipe",
            arg
          )
        }
        assert.strictEqual(ChromiumLauncher.debuggingPort(["--lang=de", "-remote-debugging-port=9470"]), "9470")
        assert.include(ChromiumLauncher.argsFor({ startupWindow: false }, "/p", "port"), "--remote-debugging-port=0")
        assert.include(
          ChromiumLauncher.argsFor(
            { startupWindow: false, args: ["--remote-debugging-address=0.0.0.0"] },
            "/p",
            "port"
          ),
          "--remote-debugging-port=0"
        )
      }))

    it.effect("reports the last debugging port switch, as Chromium reads it", () =>
      Effect.sync(() => {
        assert.strictEqual(
          ChromiumLauncher.debuggingPort(["--remote-debugging-port=12345", "--remote-debugging-port=23456"]),
          "23456"
        )
      }))

    it.effect("hides infobars in the automation and concurrent profiles, not the stock one", () =>
      Effect.sync(() => {
        for (const profile of ["automation", "concurrent"] as const) {
          assert.include(
            ChromiumLauncher.argsFor({ startupWindow: true, profile }, "/p", "pipe"),
            "--disable-infobars",
            profile
          )
        }
        assert.notInclude(
          ChromiumLauncher.argsFor({ startupWindow: true, profile: "stock" }, "/p", "pipe"),
          "--disable-infobars"
        )
      }))

    it.effect("waits for the complete DevToolsActivePort endpoint before connecting", () =>
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const contents = [
          "",
          "9222",
          "9222\n",
          "9222\n/devtools/browser/8d0f3c2e-5b7a-4c1d-9e6f-0a1b2c3d4e5",
          "9222\n/devtools/browser/8d0f3c2e-5b7a-4c1d-9e6f-0a1b2c3d4e5f"
        ]
        const events: Array<unknown> = []
        let reads = 0
        const partialWrites: FileSystem.FileSystem = {
          ...fs,
          exists: (path) => path === "/fake/chromium" ? Effect.succeed(true) : fs.exists(path),
          makeDirectory: () => Effect.void,
          readFileString: (path, options) =>
            path === "/fake/profile/DevToolsActivePort"
              ? Effect.sync(() => {
                const text = contents[Math.min(reads++, contents.length - 1)]!
                events.push({ read: text })
                return text
              })
              : fs.readFileString(path, options)
        }
        const spawner = ChildProcessSpawner.make(() =>
          Effect.succeed(makeHandle({
            pid: ChildProcessSpawner.ProcessId(9000001),
            exitCode: Effect.never,
            isRunning: Effect.succeed(true),
            kill: () => Effect.void,
            stdin: Sink.drain,
            stdout: Stream.empty,
            stderr: Stream.never,
            all: Stream.never,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
            unref: Effect.succeed(Effect.void)
          }))
        )
        const result = yield* ChromiumLauncher.launchWithPort({
          startupWindow: true,
          executablePath: "/fake/chromium",
          userDataDir: "/fake/profile",
          timeout: "1 second"
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, partialWrites),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(Socket.WebSocketConstructor, (url) => {
            events.push({ connect: url })
            // Refuse the connection without opening a real socket.
            throw new Error("scripted socket refusal")
          }),
          Effect.scoped,
          Effect.exit
        )
        assert.deepStrictEqual(events, [
          ...contents.map((read) => ({ read })),
          { connect: "ws://127.0.0.1:9222/devtools/browser/8d0f3c2e-5b7a-4c1d-9e6f-0a1b2c3d4e5f" }
        ])
        assert(result._tag === "Failure")
        const error = Option.getOrThrow(launchErrorOf(result))
        assert(error.reason._tag === "ConnectionFailed")
        assert.include(error.reason.hint, "scripted socket refusal")
      }))

    // A launch's `timeout` is its only bound: no outer deadline runs around it. An exited browser whose stderr a
    // descendant (or a wrapper's detached child) still holds must fail within that bound, with what it wrote so far.
    it.effect("reports an exited browser within the launch timeout while a descendant keeps its stderr open", () =>
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const noEndpoint: FileSystem.FileSystem = {
          ...fs,
          // Nothing is at /fake/profile, so DevToolsActivePort is never readable.
          exists: (path) => path === "/fake/chromium" ? Effect.succeed(true) : fs.exists(path),
          makeDirectory: () => Effect.void
        }
        const spawner = ChildProcessSpawner.make(() =>
          Effect.succeed(makeHandle({
            pid: ChildProcessSpawner.ProcessId(9000002),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(3)),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            stdin: Sink.drain,
            stdout: Stream.empty,
            stderr: Stream.make(new TextEncoder().encode("early diagnostic\n")).pipe(Stream.concat(Stream.never)),
            all: Stream.never,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
            unref: Effect.succeed(Effect.void)
          }))
        )
        const result = yield* ChromiumLauncher.launchWithPort({
          startupWindow: true,
          executablePath: "/fake/chromium",
          userDataDir: "/fake/profile",
          timeout: "200 millis"
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, noEndpoint),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(Socket.WebSocketConstructor, function() {
            throw new Error("Unexpected WebSocket connection before the browser endpoint is ready")
          }),
          Effect.scoped,
          Effect.exit,
          Effect.timeoutOption("3 seconds"),
          BrowserClock.onLive
        )
        assert(Option.isSome(result), "the launch outlived its 200 ms timeout by more than 3 seconds")
        assert(result.value._tag === "Failure")
        const error = Option.getOrThrow(launchErrorOf(result.value))
        assert(error.reason._tag === "ProcessExited")
        assert.include(error.reason.stderrTail, "early diagnostic")
      }))

    it.effect("reports a browser that exits before it is ready, with its exit code and stderr", () =>
      Effect.gen(function*() {
        const failing = "/bin/sh"
        const launched = yield* Launch.spawn(failing, ["-c", "echo broken profile >&2; exit 3"], "/tmp", {})
        yield* launched.handle.exitCode.pipe(Effect.ignore)
        const error = yield* Launch.notReady(launched, "connecting", Launch.readinessDeadline("5 seconds")).pipe(
          flipLaunch
        )
        assert(error.reason._tag === "ProcessExited")
        assert.deepStrictEqual(error.reason.code, Option.some(3))
        assert.include(error.reason.stderrTail, "broken profile")
      }))

    it.effect("reports ProcessExited with exit code and stderr when Chromium.layer's executable exits at once", () =>
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "strider-bad-chromium-" })
        const executablePath = `${directory}/chromium`
        yield* fs.writeFileString(executablePath, "#!/bin/sh\necho \"bad chromium executable\" >&2\nexit 17\n")
        yield* fs.chmod(executablePath, 0o755)
        const error = yield* Layer.build(Chromium.layer({ executablePath })).pipe(Effect.scoped, Effect.flip)
        assert(error._tag === "BrowserError" && error.reason._tag === "ProcessExited", String(error))
        assert.deepStrictEqual(error.reason.code, Option.some(17))
        assert.include(error.reason.stderrTail, "bad chromium executable")
      }))

    it.effect("hands a nonempty exited process group to the release after five seconds", () =>
      Effect.gen(function*() {
        const pid = 9000099
        let groupAlive = true
        let released = false
        const kill = process.kill.bind(process)
        const spy = vi.spyOn(process, "kill").mockImplementation((target, signal) => {
          if (target !== -pid) return kill(target, signal)
          if (groupAlive) return true
          throw Object.assign(new Error("group gone"), { code: "ESRCH" })
        })
        const spawner = ChildProcessSpawner.make(() =>
          Effect.gen(function*() {
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                released = true
              })
            )
            return makeHandle({
              pid: ChildProcessSpawner.ProcessId(pid),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              stdin: Sink.drain,
              stdout: Stream.empty,
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
              unref: Effect.succeed(Effect.void)
            })
          })
        )
        const clock = BrowserClock.fromClock(yield* Clock.Clock)
        const closing = yield* Launch.spawn("/fake/browser", [], "/fake/profile", {}).pipe(
          Effect.scoped,
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(BrowserClock.CurrentClock, clock),
          Effect.forkChild
        )
        yield* TestClock.adjust("5 seconds")
        const releasedAtDeadline = released
        // Let even a broken, uninterruptible poll finish before asserting, without leaving a hanging fiber.
        groupAlive = false
        yield* TestClock.adjust("10 millis")
        yield* Fiber.join(closing).pipe(Effect.ensuring(Effect.sync(() => spy.mockRestore())))
        assert.isTrue(releasedAtDeadline, "the five-second timeout did not hand cleanup to the process release")
      }).pipe(Effect.provide(TestClock.layer())))

    // A browser that has exited cleanly, whose group holds `/proc`'s processes until `empties`, given each signal sent
    // to a process and how often the group was checked, says it is empty
    const closeOver = Effect.fnUntraced(function*(
      processes: Readonly<
        Record<number, {
          readonly group: number
          readonly tracer: number
          readonly exe: string
          readonly start?: number
        }>
      >,
      empties: (signaled: ReadonlyArray<number>, checks: number) => boolean,
      beforeRead?: (path: string) => void,
      listed = Object.keys(processes)
    ) {
      const pid = 9000100
      const signaled: Array<number> = []
      const reads: Array<string> = []
      let checks = 0
      const kill = process.kill.bind(process)
      const spy = vi.spyOn(process, "kill").mockImplementation((target, signal) => {
        if (target === -pid) {
          if (signal === 0) checks++
          if (empties(signaled, checks)) throw Object.assign(new Error("group gone"), { code: "ESRCH" })
          return true
        }
        if (target in processes) {
          signaled.push(target)
          return true
        }
        return kill(target, signal)
      })
      const processOf = (file: string) => {
        reads.push(file)
        beforeRead?.(file)
        const found = processes[Number(file.split("/")[2])]
        if (found === undefined) throw Object.assign(new Error("no such process"), { code: "ENOENT" })
        return found
      }
      const textOf = (path: string) => {
        const { group, start, tracer } = processOf(path)
        return path.endsWith("/stat")
          ? `1 (a) b) S 1 ${group} 1 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 1 0 ${start ?? 1} 0 0`
          : `Name:\ta\nTracerPid:\t${tracer}\nUid:\t1\n`
      }
      const orMissing = <A>(read: () => A) =>
        Effect.try({
          try: read,
          catch: () => PlatformError.systemError({ _tag: "NotFound", module: "FileSystem", method: "read" })
        })
      // The last reads before a signal go to `node:fs`, since they may not yield
      const readNow = NodeFs.readFileSync
      const readSpy = vi.spyOn(NodeFs, "readFileSync").mockImplementation(
        ((path: string, options: "utf8") =>
          typeof path === "string" && /^\/proc\/9000\d+\//.test(path)
            ? textOf(path)
            : readNow(path, options)) as typeof NodeFs.readFileSync
      )
      syncBuiltinESMExports()
      const fs = FileSystem.makeNoop({
        readDirectory: (path) =>
          Effect.sync(() => {
            reads.push(path)
            return [...listed, "self", "stat"]
          }),
        readFileString: (path) => orMissing(() => textOf(path)),
        readLink: (path) => orMissing(() => processOf(path).exe)
      })
      const spawner = ChildProcessSpawner.make(() =>
        Effect.succeed(makeHandle({
          pid: ChildProcessSpawner.ProcessId(pid),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          stdin: Sink.drain,
          stdout: Stream.empty,
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void)
        }))
      )
      yield* Launch.spawn("/fake/browser", [], "/fake/profile", {}).pipe(
        Effect.scoped,
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.ensuring(Effect.sync(() => {
          spy.mockRestore()
          readSpy.mockRestore()
          syncBuiltinESMExports()
        }))
      )
      return { signaled, reads }
    })
    const handler = "/opt/chromium/chrome_crashpad_handler"

    it.effect.runIf(process.platform === "linux")(
      "ends only the crash handlers that trace a process of an exited browser's group",
      () =>
        Effect.gen(function*() {
          const { signaled } = yield* closeOver({
            9000101: { group: 9000100, tracer: 9000201, exe: "/opt/chromium/chrome" },
            9000102: { group: 9000100, tracer: 9000202, exe: "/opt/chromium/chrome" },
            9000103: { group: 9000100, tracer: 9000203, exe: "/opt/chromium/chrome" },
            // Traced by a process of the group, which the group's own signals reach
            9000104: { group: 9000100, tracer: 9000105, exe: "/opt/chromium/chrome" },
            9000105: { group: 9000100, tracer: 0, exe: handler },
            // The browser's handler, one whose file an update replaced, and a debugger
            9000201: { group: 9000201, tracer: 0, exe: handler },
            9000202: { group: 9000202, tracer: 0, exe: `${handler} (deleted)` },
            9000203: { group: 9000203, tracer: 0, exe: "/usr/bin/gdb" },
            // Another browser's handler, and the process it traces
            9000301: { group: 9000301, tracer: 0, exe: handler },
            9000302: { group: 9000300, tracer: 9000301, exe: "/opt/chromium/chrome" }
          }, (signaled) => signaled.length >= 2)
          assert.deepStrictEqual(signaled, [9000201, 9000202])
        })
    )

    it.effect.runIf(process.platform === "linux")(
      "leaves a handler alone when the original tracer PID is reused",
      () =>
        Effect.gen(function*() {
          const renderer = { group: 9000100, tracer: 9000201, exe: "/opt/chromium/chrome" }
          const { signaled } = yield* closeOver(
            {
              9000101: renderer,
              9000201: { group: 9000201, tracer: 0, exe: handler }
            },
            (_signaled, checks) => checks >= 5,
            (path) => {
              // The original tracer has exited. Another browser's handler has taken its PID and runs the same executable.
              if (path === "/proc/9000201/exe") renderer.tracer = 0
            }
          )
          assert.deepStrictEqual(signaled, [])
        })
    )

    it.effect.runIf(process.platform === "linux")(
      "checks the group of a tracer missing from the directory listing",
      () =>
        Effect.gen(function*() {
          const { signaled } = yield* closeOver(
            {
              9000101: { group: 9000100, tracer: 9000102, exe: "/opt/chromium/chrome" },
              9000102: { group: 9000100, tracer: 0, exe: handler }
            },
            (_signaled, checks) => checks >= 5,
            undefined,
            ["9000101"]
          )
          assert.deepStrictEqual(signaled, [])
        })
    )

    it.effect.runIf(process.platform === "linux")(
      "leaves a tracer alone when its pid, or the traced process's, has gone to another process",
      () =>
        Effect.gen(function*() {
          for (const reused of [9000101, 9000201]) {
            const processes = {
              9000101: { group: 9000100, tracer: 9000201, exe: "/opt/chromium/chrome", start: 1 },
              9000201: { group: 9000201, tracer: 0, exe: handler, start: 1 }
            }
            const { reads, signaled } = yield* closeOver(processes, (_signaled, checks) => checks >= 5, (path) => {
              // Everything but the start time is as it was
              if (path === "/proc/9000201/exe") processes[reused as keyof typeof processes].start = 2
            })
            assert.include(reads, "/proc/9000201/exe")
            assert.deepStrictEqual(signaled, [])
          }
        })
    )

    for (
      const { group, moved, title } of [
        { title: "the process it traces has left the browser's group", moved: 9000101, group: 9000300 },
        { title: "it has entered the browser's group", moved: 9000201, group: 9000100 }
      ] as const
    ) {
      it.effect.runIf(process.platform === "linux")(
        `leaves a tracer alone when ${title} since it was found`,
        () =>
          Effect.gen(function*() {
            const processes = {
              9000101: { group: 9000100, tracer: 9000201, exe: "/opt/chromium/chrome", start: 1 },
              9000201: { group: 9000201, tracer: 0, exe: handler, start: 1 }
            }
            const { reads, signaled } = yield* closeOver(processes, (_signaled, checks) => checks >= 5, (path) => {
              // The pids, the start times, and the tracer are as they were
              if (path === "/proc/9000201/exe") processes[moved].group = group
            })
            assert.include(reads, "/proc/9000201/exe")
            assert.deepStrictEqual(signaled, [])
          })
      )
    }

    it.effect.runIf(process.platform === "linux")(
      "leaves a tracer alone when its own group can't be read",
      () =>
        Effect.gen(function*() {
          const { reads, signaled } = yield* closeOver(
            {
              9000101: { group: 9000100, tracer: 9000201, exe: "/opt/chromium/chrome" },
              9000201: { group: 9000201, tracer: 0, exe: handler }
            },
            (_signaled, checks) => checks >= 5,
            (path) => {
              if (path === "/proc/9000201/stat") throw new Error("unreadable")
            }
          )
          assert.include(reads, "/proc/9000201/stat")
          assert.deepStrictEqual(signaled, [])
        })
    )

    it.effect("looks for no crash handler when an exited browser's group empties at once", () =>
      Effect.gen(function*() {
        const { reads, signaled } = yield* closeOver({
          9000101: { group: 9000100, tracer: 9000201, exe: "/opt/chromium/chrome" },
          9000201: { group: 9000201, tracer: 0, exe: handler }
        }, (_signaled, checks) => checks >= 2)
        assert.deepStrictEqual(reads, [])
        assert.deepStrictEqual(signaled, [])
      }))

    it.effect("does not signal a process group again after observing that it is gone", () =>
      Effect.gen(function*() {
        let pid: number | undefined
        let observedGone = false
        let signaledAfterGone = false
        const kill = process.kill.bind(process)
        const spy = vi.spyOn(process, "kill").mockImplementation((target, signal) => {
          if (pid === undefined || target !== -pid) return kill(target, signal)
          if (observedGone && signal !== 0) {
            // The OS may reuse the group ID once the old group is gone. Record the unsafe signal without
            // delivering it to another process, and let best-effort cleanup finish.
            signaledAfterGone = true
            throw Object.assign(new Error("group gone"), { code: "ESRCH" })
          }
          try {
            return kill(target, signal)
          } catch (error) {
            if (signal === 0 && (error as NodeJS.ErrnoException).code === "ESRCH") observedGone = true
            throw error
          }
        })
        yield* Effect.gen(function*() {
          const launched = yield* Launch.spawn("/bin/sh", ["-c", "sleep 30 >/dev/null 2>&1 & exit 0"], "/tmp", {})
          pid = Number(launched.handle.pid)
          yield* launched.handle.exitCode
        }).pipe(Effect.scoped, Effect.ensuring(Effect.sync(() => spy.mockRestore())))
        assert.isTrue(observedGone, "cleanup must observe that the original group has gone")
        assert.isFalse(signaledAfterGone, "cleanup signaled an ID after observing that its process group was gone")
      }))

    it.effect("empties an exited browser's process group before the process release runs", () =>
      Effect.gen(function*() {
        const real = yield* ChildProcessSpawner.ChildProcessSpawner
        let leader: number | undefined
        let leftAtRelease: boolean | undefined
        // The dependency's release is registered as the handle is made, so a finalizer added just after it runs
        // just before it.
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.tap(real.spawn(command), (handle) => {
            leader = Number(handle.pid)
            return Effect.addFinalizer(() =>
              Effect.sync(() => {
                try {
                  process.kill(-leader!, 0)
                  leftAtRelease = true
                } catch {
                  leftAtRelease = false
                }
              })
            )
          })
        )
        yield* Effect.gen(function*() {
          // The leader exits cleanly and leaves a process in its group, as a browser's zygotes outlive it briefly.
          const launched = yield* Launch.spawn("/bin/sh", ["-c", "sleep 30 >/dev/null 2>&1 & exit 0"], "/tmp", {})
          yield* launched.handle.exitCode
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner), Effect.scoped)
        assert.isFalse(leftAtRelease, "the process group still had a member when the release started")
        assert.throws(() => process.kill(-leader!, 0))
      }))

    it.effect("reports stderr drained after process exit, including the final unterminated chunk", () =>
      Effect.gen(function*() {
        const exitObserved = yield* Deferred.make<void>()
        const releaseStderr = yield* Deferred.make<void>()
        const stderr = Stream.fromEffect(Deferred.await(releaseStderr)).pipe(
          Stream.flatMap(() =>
            Stream.make(
              new TextEncoder().encode("broken profile\n"),
              new TextEncoder().encode("final diagnostic without newline")
            )
          )
        )
        const spawner = ChildProcessSpawner.make(() =>
          Effect.succeed(makeHandle({
            pid: ChildProcessSpawner.ProcessId(9000001),
            exitCode: Deferred.succeed(exitObserved, undefined).pipe(
              Effect.as(ChildProcessSpawner.ExitCode(3))
            ),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            stdin: Sink.drain,
            stdout: Stream.empty,
            stderr,
            all: stderr,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
            unref: Effect.succeed(Effect.void)
          }))
        )
        const launched = yield* Launch.spawn("/fake/chromium", [], "/fake/profile", {}).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)
        )
        const failure = yield* Launch.notReady(launched, "connecting", Launch.readinessDeadline("5 seconds")).pipe(
          flipLaunch,
          Effect.forkChild
        )
        // The exit code is observed while stderr is still blocked, as with an undrained process pipe.
        yield* Deferred.await(exitObserved)
        yield* Deferred.succeed(releaseStderr, undefined)
        // splitLines emits the unterminated final line only at EOF, proving collection reached the end.
        assert(Option.isSome(yield* launched.stderrLine(/^final diagnostic without newline$/)))
        const expected = "broken profile\nfinal diagnostic without newline"
        assert.strictEqual(yield* launched.stderrTail, expected)
        const error = yield* Fiber.join(failure)
        assert(error.reason._tag === "ProcessExited")
        assert.deepStrictEqual(error.reason.code, Option.some(3))
        assert.strictEqual(error.reason.stderrTail, expected)
      }))

    it.effect("keeps the bounded stderr tail when draining after exit", () =>
      Effect.gen(function*() {
        const release = yield* Deferred.make<void>()
        const text = "x".repeat(12 * 1024) + "final diagnostic"
        const stderr = Stream.fromEffect(Deferred.await(release)).pipe(
          Stream.flatMap(() => Stream.make(new TextEncoder().encode(text)))
        )
        const launched = yield* withStderr(
          stderr,
          false,
          Deferred.succeed(release, undefined).pipe(
            Effect.as(ChildProcessSpawner.ExitCode(3))
          )
        )
        const error = yield* Launch.notReady(launched, "connecting", Launch.readinessDeadline("5 seconds")).pipe(
          flipLaunch
        )
        assert(error.reason._tag === "ProcessExited")
        assert.strictEqual(error.reason.stderrTail, text.slice(-8 * 1024))
      }))

    it.effect("reports collected stderr when the collector and exit-code read fail", () =>
      Effect.gen(function*() {
        const release = yield* Deferred.make<void>()
        const readError = PlatformError.badArgument({
          module: "ChildProcess",
          method: "stderr",
          description: "scripted failure"
        })
        const stderr = Stream.fromEffect(Deferred.await(release)).pipe(
          Stream.flatMap(() => Stream.make(new TextEncoder().encode("partial diagnostic"))),
          Stream.concat(Stream.fail(readError))
        )
        const launched = yield* withStderr(
          stderr,
          false,
          Deferred.succeed(release, undefined).pipe(
            Effect.andThen(Effect.fail(readError))
          )
        )
        const error = yield* Launch.notReady(launched, "connecting", Launch.readinessDeadline("5 seconds")).pipe(
          flipLaunch
        )
        assert(error.reason._tag === "ProcessExited")
        assert.isTrue(Option.isNone(error.reason.code))
        assert.strictEqual(error.reason.stderrTail, "partial diagnostic")
        assert.isTrue(Option.isNone(yield* launched.stderrLine(/never emitted/)))
      }))

    it.effect("reports a running process promptly and closes its open stderr with the scope", () =>
      Effect.gen(function*() {
        const started = yield* Deferred.make<void>()
        const stopped = yield* Deferred.make<void>()
        const stderr = Stream.fromEffect(Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never))).pipe(
          Stream.ensuring(Deferred.succeed(stopped, undefined))
        )
        yield* Effect.scoped(Effect.gen(function*() {
          const launched = yield* withStderr(stderr, true, Effect.never)
          yield* Deferred.await(started)
          const error = yield* Launch.notReady(launched, "connecting", Launch.readinessDeadline(0)).pipe(
            flipLaunch
          )
          assert(error.reason._tag === "ConnectionFailed")
          assert.isFalse(yield* Deferred.isDone(stopped))
        }))
        assert.isTrue(yield* Deferred.isDone(stopped))
      }))

    it.effect("notReady awaits exit reaping when isRunning is still true and budget remains", () =>
      Effect.gen(function*() {
        const exitDeferred = yield* Deferred.make<ChildProcessSpawner.ExitCode>()
        let running = true
        const stderr = Stream.make(new TextEncoder().encode("reaped after eof\n"))
        const spawner = ChildProcessSpawner.make(() =>
          Effect.succeed(makeHandle({
            pid: ChildProcessSpawner.ProcessId(9000010),
            exitCode: Deferred.await(exitDeferred),
            isRunning: Effect.sync(() => running),
            kill: () => Effect.void,
            stdin: Sink.drain,
            stdout: Stream.empty,
            stderr,
            all: stderr,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
            unref: Effect.succeed(Effect.void)
          }))
        )
        const launched = yield* Launch.spawn("/fake/chromium", [], "/fake/profile", {}).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)
        )
        yield* Effect.forkChild(
          BrowserClock.live.sleep(25).pipe(
            Effect.andThen(Effect.sync(() => {
              running = false
            })),
            Effect.andThen(Deferred.succeed(exitDeferred, ChildProcessSpawner.ExitCode(21)))
          )
        )
        const error = yield* Launch.notReady(launched, "connecting", Launch.readinessDeadline("5 seconds")).pipe(
          flipLaunch
        )
        assert(error.reason._tag === "ProcessExited", String(error))
        assert.deepStrictEqual(error.reason.code, Option.some(21))
        assert.include(error.reason.stderrTail, "reaped after eof")
      }))

    it.effect("notReady falls back to unanswered once a live process exhausts the remaining budget", () =>
      Effect.gen(function*() {
        const launched = yield* withStderr(Stream.never, true, Effect.never)
        const started = BrowserClock.live.now()
        const error = yield* Launch.notReady(launched, "connecting", Launch.readinessDeadline("80 millis")).pipe(
          flipLaunch
        )
        const elapsedMs = (BrowserClock.live.now() - started) / 1e6
        assert.isAtLeast(elapsedMs, 70)
        assert(error.reason._tag === "ConnectionFailed", String(error))
        assert.strictEqual(error.reason.stage, "handshake")
        assert.include(error.reason.hint, "The browser didn't answer: connecting")
      }))

    it.effect("handshake reports ProcessExited when fd4 hits EOF before exit reaping", () =>
      Effect.gen(function*() {
        const exitDeferred = yield* Deferred.make<ChildProcessSpawner.ExitCode>()
        const pipeClosed = yield* Deferred.make<void>()
        let running = true
        const stderr = Stream.make(new TextEncoder().encode("profile locked before reaping\n"))
        const spawner = ChildProcessSpawner.make(() =>
          Effect.succeed(makeHandle({
            pid: ChildProcessSpawner.ProcessId(9000011),
            exitCode: Deferred.await(exitDeferred),
            isRunning: Effect.sync(() => running),
            kill: () => Effect.void,
            stdin: Sink.drain,
            stdout: Stream.empty,
            stderr,
            all: stderr,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
            unref: Effect.succeed(Effect.void)
          }))
        )
        const launched = yield* Launch.spawn("/fake/chromium", [], "/fake/profile", {}).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)
        )
        const lost = new Transport.ConnectionLost({ initiator: "remote", description: "The browser closed its pipe" })
        const transport: Transport.Transport = {
          send: () => Deferred.succeed(pipeClosed, undefined).pipe(Effect.asVoid),
          messages: Stream.fromEffect(Deferred.await(pipeClosed)).pipe(
            Stream.flatMap(() => Stream.fail(new Transport.TransportError({ reason: lost })))
          ),
          closed: Deferred.await(pipeClosed).pipe(Effect.as(lost))
        }
        yield* Effect.forkChild(
          Deferred.await(pipeClosed).pipe(
            Effect.andThen(BrowserClock.live.sleep(25)),
            Effect.andThen(Effect.sync(() => {
              running = false
            })),
            Effect.andThen(Deferred.succeed(exitDeferred, ChildProcessSpawner.ExitCode(21)))
          )
        )
        const error = yield* Effect.gen(function*() {
          const record = yield* Operation.record
          return yield* Launch.bound(
            record,
            CdpAdapter.connect(transport, { sink: () => Effect.void, ownership: "launched", launched })
          )
        }).pipe(Operation.named("Browser.launch"), Deadline.within("2 seconds"), Effect.flip)
        assert(error._tag === "BrowserError" && error.reason._tag === "ProcessExited", String(error))
        assert.deepStrictEqual(error.reason.code, Option.some(21))
        assert.include(error.reason.stderrTail, "profile locked before reaping")
      }))

    it.effect("handshake reports ProcessExited with code None when the browser exits by signal", () =>
      Effect.gen(function*() {
        const signalError = PlatformError.badArgument({
          module: "ChildProcess",
          method: "exitCode",
          description: "terminated by SIGSEGV"
        })
        const launched = yield* withStderr(
          Stream.make(new TextEncoder().encode("killed by signal\n")),
          false,
          Effect.fail(signalError)
        )
        const lost = new Transport.ConnectionLost({ initiator: "remote", description: "The browser closed its pipe" })
        const transport: Transport.Transport = {
          send: () => Effect.fail(new Transport.TransportError({ reason: lost })),
          messages: Stream.fail(new Transport.TransportError({ reason: lost })),
          closed: Effect.succeed(lost)
        }
        const error = yield* CdpAdapter.connect(transport, {
          sink: () => Effect.void,
          ownership: "launched",
          launched
        }).pipe(Effect.flip)
        assert(error._tag === "BrowserError" && error.reason._tag === "ProcessExited", String(error))
        assert.isTrue(Option.isNone(error.reason.code))
        assert.include(error.reason.stderrTail, "killed by signal")
      }))

    it.effect("handshake reports ProcessExited rather than Timeout when a descendant holds stderr open past deadline", () =>
      Effect.gen(function*() {
        const stderr = Stream.make(new TextEncoder().encode("descendant holds stderr\n")).pipe(
          Stream.concat(Stream.never)
        )
        const launched = yield* withStderr(stderr, false, Effect.succeed(ChildProcessSpawner.ExitCode(17)))
        assert.isTrue(Option.isSome(yield* launched.stderrLine(/descendant holds stderr/)))
        const lost = new Transport.ConnectionLost({ initiator: "remote", description: "The browser closed its pipe" })
        const transport: Transport.Transport = {
          send: () => Effect.fail(new Transport.TransportError({ reason: lost })),
          messages: Stream.fail(new Transport.TransportError({ reason: lost })),
          closed: Effect.succeed(lost)
        }
        const error = yield* Effect.gen(function*() {
          const record = yield* Operation.record
          return yield* Launch.bound(
            record,
            CdpAdapter.connect(transport, { sink: () => Effect.void, ownership: "launched", launched })
          )
        }).pipe(Operation.named("Browser.launch"), Deadline.within("120 millis"), Effect.flip)
        assert(error._tag === "BrowserError" && error.reason._tag === "ProcessExited", String(error))
        assert.deepStrictEqual(error.reason.code, Option.some(17))
        assert.include(error.reason.stderrTail, "descendant holds stderr")
      }))

    it.effect("duringHandshake reports ProcessExited rather than Timeout when a descendant holds pipe and stderr fds open", () =>
      Effect.gen(function*() {
        const exitDeferred = yield* Deferred.make<ChildProcessSpawner.ExitCode>()
        const sent = yield* Deferred.make<void>()
        let running = true
        const stderr = Stream.make(new TextEncoder().encode("descendant holds pipe and stderr\n")).pipe(
          Stream.concat(Stream.never)
        )
        const spawner = ChildProcessSpawner.make(() =>
          Effect.succeed(makeHandle({
            pid: ChildProcessSpawner.ProcessId(9000012),
            exitCode: Deferred.await(exitDeferred),
            isRunning: Effect.sync(() => running),
            kill: () => Effect.void,
            stdin: Sink.drain,
            stdout: Stream.empty,
            stderr,
            all: stderr,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
            unref: Effect.succeed(Effect.void)
          }))
        )
        const launched = yield* Launch.spawn("/fake/chromium", [], "/fake/profile", {}).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)
        )
        assert.isTrue(Option.isSome(yield* launched.stderrLine(/descendant holds pipe and stderr/)))
        // Transport never closes or answers, modeling a descendant inheriting fd3/fd4
        const transport: Transport.Transport = {
          send: () => Deferred.succeed(sent, undefined).pipe(Effect.asVoid),
          messages: Stream.never,
          closed: Effect.never
        }
        yield* Effect.forkChild(
          Deferred.await(sent).pipe(
            Effect.andThen(BrowserClock.live.sleep(20)),
            Effect.andThen(Effect.sync(() => {
              running = false
            })),
            Effect.andThen(Deferred.succeed(exitDeferred, ChildProcessSpawner.ExitCode(19)))
          )
        )
        const error = yield* Effect.gen(function*() {
          const record = yield* Operation.record
          return yield* Launch.bound(
            record,
            CdpAdapter.connect(transport, { sink: () => Effect.void, ownership: "launched", launched })
          )
        }).pipe(Operation.named("Browser.launch"), Deadline.within("120 millis"), Effect.flip)
        assert(error._tag === "BrowserError" && error.reason._tag === "ProcessExited", String(error))
        assert.deepStrictEqual(error.reason.code, Option.some(19))
        assert.include(error.reason.stderrTail, "descendant holds pipe and stderr")
      }))

    it.effect("handshake reports ConnectionFailed rather than Timeout when a live process closes its pipe", () =>
      Effect.gen(function*() {
        const launched = yield* withStderr(Stream.never, true, Effect.never)
        const lost = new Transport.ConnectionLost({ initiator: "remote", description: "The browser closed its pipe" })
        const transport: Transport.Transport = {
          send: () => Effect.fail(new Transport.TransportError({ reason: lost })),
          messages: Stream.fail(new Transport.TransportError({ reason: lost })),
          closed: Effect.succeed(lost)
        }
        const error = yield* Effect.gen(function*() {
          const record = yield* Operation.record
          return yield* Launch.bound(
            record,
            CdpAdapter.connect(transport, { sink: () => Effect.void, ownership: "launched", launched })
          )
        }).pipe(Operation.named("Browser.launch"), Deadline.within("120 millis"), Effect.flip)
        assert(error._tag === "BrowserError" && error.reason._tag === "ConnectionFailed", String(error))
        assert.strictEqual(error.reason.stage, "handshake")
      }))

    it.effect("handshake keeps non-connectionLost protocol errors as ConnectionFailed without waiting for exit", () =>
      Effect.gen(function*() {
        const launched = yield* withStderr(Stream.never, true, Effect.never)
        const reply = yield* Deferred.make<string>()
        const transport: Transport.Transport = {
          send: (message) => {
            const { id } = JSON.parse(message) as { id: number }
            return Deferred.succeed(
              reply,
              JSON.stringify({ id, error: { code: -32602, message: "Invalid parameters" } })
            ).pipe(Effect.asVoid)
          },
          messages: Stream.fromEffect(Deferred.await(reply)).pipe(Stream.concat(Stream.never)),
          closed: Effect.never
        }
        const started = BrowserClock.live.now()
        const error = yield* Effect.gen(function*() {
          const record = yield* Operation.record
          return yield* Launch.bound(
            record,
            CdpAdapter.connect(transport, { sink: () => Effect.void, ownership: "launched", launched })
          )
        }).pipe(Operation.named("Browser.launch"), Deadline.within("5 seconds"), Effect.flip)
        assert.isBelow((BrowserClock.live.now() - started) / 1e6, 1000)
        assert(error._tag === "BrowserError" && error.reason._tag === "ConnectionFailed", String(error))
        assert.strictEqual(error.reason.stage, "handshake")
      }))

    it.effect("attached browser keeps handshake connectionLost as ConnectionFailed", () =>
      Effect.gen(function*() {
        const lost = new Transport.ConnectionLost({ initiator: "remote", description: "socket closed" })
        const transport: Transport.Transport = {
          send: () => Effect.fail(new Transport.TransportError({ reason: lost })),
          messages: Stream.fail(new Transport.TransportError({ reason: lost })),
          closed: Effect.succeed(lost)
        }
        const error = yield* CdpAdapter.connect(transport, {
          sink: () => Effect.void,
          ownership: "attached"
        }).pipe(Effect.flip)
        assert(error._tag === "BrowserError" && error.reason._tag === "ConnectionFailed", String(error))
        assert.strictEqual(error.reason.stage, "handshake")
      }))

    it.effect("BiDi handshake reports ProcessExited when a launched browser exits on connection loss or with held socket", () =>
      Effect.gen(function*() {
        // 1. Socket closes before exit reaping
        const exit1 = yield* Deferred.make<ChildProcessSpawner.ExitCode>()
        const closed1 = yield* Deferred.make<void>()
        let running1 = true
        const spawner1 = ChildProcessSpawner.make(() =>
          Effect.succeed(makeHandle({
            pid: ChildProcessSpawner.ProcessId(9000013),
            exitCode: Deferred.await(exit1),
            isRunning: Effect.sync(() => running1),
            kill: () => Effect.void,
            stdin: Sink.drain,
            stdout: Stream.empty,
            stderr: Stream.make(new TextEncoder().encode("firefox died during session.new\n")),
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
            unref: Effect.succeed(Effect.void)
          }))
        )
        const launched1 = yield* Launch.spawn("/fake/firefox", [], "/fake/profile", {}).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner1)
        )
        const lost = new Transport.ConnectionLost({ initiator: "remote", description: "WebSocket closed" })
        const transport1: Transport.Transport = {
          send: () => Deferred.succeed(closed1, undefined).pipe(Effect.asVoid),
          messages: Stream.fromEffect(Deferred.await(closed1)).pipe(
            Stream.flatMap(() => Stream.fail(new Transport.TransportError({ reason: lost })))
          ),
          closed: Deferred.await(closed1).pipe(Effect.as(lost))
        }
        yield* Effect.forkChild(
          Deferred.await(closed1).pipe(
            Effect.andThen(BrowserClock.live.sleep(20)),
            Effect.andThen(Effect.sync(() => {
              running1 = false
            })),
            Effect.andThen(Deferred.succeed(exit1, ChildProcessSpawner.ExitCode(5)))
          )
        )
        const error1 = yield* Effect.gen(function*() {
          const record = yield* Operation.record
          return yield* Launch.bound(
            record,
            BidiAdapter.connect(transport1, { sink: () => Effect.void, ownership: "launched", launched: launched1 })
          )
        }).pipe(Operation.named("Browser.launch"), Deadline.within("2 seconds"), Effect.flip)
        assert(error1._tag === "BrowserError" && error1.reason._tag === "ProcessExited", String(error1))
        assert.deepStrictEqual(error1.reason.code, Option.some(5))
        assert.include(error1.reason.stderrTail, "firefox died during session.new")

        // 2. Process exits while a descendant holds the socket open (`duringHandshake`)
        const exit2 = yield* Deferred.make<ChildProcessSpawner.ExitCode>()
        const sent2 = yield* Deferred.make<void>()
        let running2 = true
        const spawner2 = ChildProcessSpawner.make(() =>
          Effect.succeed(makeHandle({
            pid: ChildProcessSpawner.ProcessId(9000014),
            exitCode: Deferred.await(exit2),
            isRunning: Effect.sync(() => running2),
            kill: () => Effect.void,
            stdin: Sink.drain,
            stdout: Stream.empty,
            stderr: Stream.make(new TextEncoder().encode("firefox died with held socket\n")),
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
            unref: Effect.succeed(Effect.void)
          }))
        )
        const launched2 = yield* Launch.spawn("/fake/firefox", [], "/fake/profile", {}).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner2)
        )
        const transport2: Transport.Transport = {
          send: () => Deferred.succeed(sent2, undefined).pipe(Effect.asVoid),
          messages: Stream.never,
          closed: Effect.never
        }
        yield* Effect.forkChild(
          Deferred.await(sent2).pipe(
            Effect.andThen(BrowserClock.live.sleep(20)),
            Effect.andThen(Effect.sync(() => {
              running2 = false
            })),
            Effect.andThen(Deferred.succeed(exit2, ChildProcessSpawner.ExitCode(6)))
          )
        )
        const error2 = yield* Effect.gen(function*() {
          const record = yield* Operation.record
          return yield* Launch.bound(
            record,
            BidiAdapter.connect(transport2, { sink: () => Effect.void, ownership: "launched", launched: launched2 })
          )
        }).pipe(Operation.named("Browser.launch"), Deadline.within("2 seconds"), Effect.flip)
        assert(error2._tag === "BrowserError" && error2.reason._tag === "ProcessExited", String(error2))
        assert.deepStrictEqual(error2.reason.code, Option.some(6))
        assert.include(error2.reason.stderrTail, "firefox died with held socket")
      }))

    it.effect("awaitStderrLine reports ProcessExited rather than Timeout inside Launch.bound when a descendant holds stderr open", () =>
      Effect.gen(function*() {
        const stderr = Stream.make(new TextEncoder().encode("exited before listening\n")).pipe(
          Stream.concat(Stream.never)
        )
        const launched = yield* withStderr(stderr, false, Effect.succeed(ChildProcessSpawner.ExitCode(7)))
        assert.isTrue(Option.isSome(yield* launched.stderrLine(/exited before listening/)))
        const error = yield* Effect.gen(function*() {
          const record = yield* Operation.record
          return yield* Launch.bound(
            record,
            Effect.gen(function*() {
              const deadline = yield* Launch.deadlineOf(undefined)
              const matched = yield* Launch.awaitStderrLine(
                launched,
                /WebDriver BiDi listening on (ws:\/\/\S+)/,
                "It didn't report a WebDriver BiDi endpoint before the launch's deadline",
                deadline
              )
              if (Option.isNone(matched)) {
                return yield* Launch.notReady(
                  launched,
                  "It didn't report a WebDriver BiDi endpoint before the launch's deadline",
                  deadline
                )
              }
              return matched.value
            })
          )
        }).pipe(Operation.named("Browser.launch"), Deadline.within("120 millis"), Effect.flip)
        assert(error._tag === "BrowserError" && error.reason._tag === "ProcessExited", String(error))
        assert.deepStrictEqual(error.reason.code, Option.some(7))
        assert.include(error.reason.stderrTail, "exited before listening")
      }))

    it.effect("port launch preserves buffered port-bind refusal on stderr even when Chromium exits at once", () =>
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const stderr = Stream.make(new TextEncoder().encode("Cannot start http server for devtools\n"))
        const spawner = ChildProcessSpawner.make(() =>
          Effect.succeed(makeHandle({
            pid: ChildProcessSpawner.ProcessId(9000015),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            stdin: Sink.drain,
            stdout: Stream.empty,
            stderr,
            all: stderr,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
            unref: Effect.succeed(Effect.void)
          }))
        )
        const error = yield* ChromiumLauncher.launchWithPort({
          startupWindow: false,
          executablePath: "/fake/chromium",
          userDataDir: "/fake/profile",
          args: ["--remote-debugging-port=9222"]
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            exists: () => Effect.succeed(true),
            makeDirectory: () => Effect.void,
            readFileString: () =>
              Effect.fail(PlatformError.systemError({
                _tag: "NotFound",
                module: "FileSystem",
                method: "readFileString",
                pathOrDescriptor: "/fake/profile/DevToolsActivePort"
              }))
          }),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(Socket.WebSocketConstructor, () => {
            throw new Error("must not connect")
          }),
          Effect.scoped,
          flipLaunch
        )
        assert(error.reason._tag === "ConnectionFailed", String(error))
        assert.strictEqual(error.reason.stage, "refused")
        assert.include(error.reason.hint, "port 9222")
      }))

    it.effect("reports the WebSocket refusal at the launch deadline if the browser stays alive, or ProcessExited if it exits", () =>
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const fakeFs: FileSystem.FileSystem = {
          ...fs,
          exists: () => Effect.succeed(true),
          makeDirectory: () => Effect.void,
          readFileString: (path) =>
            path.endsWith("/DevToolsActivePort")
              ? Effect.fail(PlatformError.systemError({
                _tag: "NotFound",
                module: "FileSystem",
                method: "readFileString",
                pathOrDescriptor: path
              }))
              : Effect.succeed(""),
          writeFileString: () => Effect.void
        }
        const refusingSocket: Socket.WebSocketConstructor["Service"] = () => {
          throw new Error("ECONNREFUSED")
        }

        // 1. Chromium port launch: exits after reporting listening endpoint
        const chromiumStderr = Stream.make(
          new TextEncoder().encode(
            "DevTools listening on ws://127.0.0.1:9222/devtools/browser/abc\nexited after listening\n"
          )
        )
        const chromiumSpawner = ChildProcessSpawner.make(() =>
          Effect.succeed(makeHandle({
            pid: ChildProcessSpawner.ProcessId(9000016),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(9)),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            stdin: Sink.drain,
            stdout: Stream.empty,
            stderr: chromiumStderr,
            all: chromiumStderr,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
            unref: Effect.succeed(Effect.void)
          }))
        )
        const chromiumError = yield* ChromiumLauncher.launchWithPort({
          startupWindow: false,
          executablePath: "/fake/chromium",
          userDataDir: "/fake/profile",
          args: ["--remote-debugging-port=9222"]
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fakeFs),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, chromiumSpawner),
          Effect.provideService(Socket.WebSocketConstructor, refusingSocket),
          Effect.scoped,
          flipLaunch
        )
        assert(chromiumError.reason._tag === "ProcessExited", String(chromiumError))
        assert.deepStrictEqual(chromiumError.reason.code, Option.some(9))
        assert.include(chromiumError.reason.stderrTail, "exited after listening")

        // 2. Firefox launch: exits after reporting BiDi endpoint
        const firefoxStderr = Stream.make(
          new TextEncoder().encode("WebDriver BiDi listening on ws://127.0.0.1:9222\nfirefox exited after listening\n")
        )
        const firefoxSpawner = ChildProcessSpawner.make(() =>
          Effect.succeed(makeHandle({
            pid: ChildProcessSpawner.ProcessId(9000017),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(11)),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            stdin: Sink.drain,
            stdout: Stream.empty,
            stderr: firefoxStderr,
            all: firefoxStderr,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
            unref: Effect.succeed(Effect.void)
          }))
        )
        const firefoxError = yield* FirefoxLauncher.launch({
          executablePath: "/fake/firefox",
          userDataDir: "/fake/profile"
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fakeFs),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, firefoxSpawner),
          Effect.provideService(Socket.WebSocketConstructor, refusingSocket),
          Effect.scoped,
          flipLaunch
        )
        assert(firefoxError.reason._tag === "ProcessExited", String(firefoxError))
        assert.deepStrictEqual(firefoxError.reason.code, Option.some(11))
        assert.include(firefoxError.reason.stderrTail, "firefox exited after listening")

        // 3. The live-process refusal must survive the operation deadline
        const liveStderr = Stream.make(
          new TextEncoder().encode("WebDriver BiDi listening on ws://127.0.0.1:9222\n")
        ).pipe(Stream.concat(Stream.never))
        const liveSpawner = ChildProcessSpawner.make(() =>
          Effect.succeed(makeHandle({
            pid: ChildProcessSpawner.ProcessId(9000018),
            exitCode: Effect.never,
            isRunning: Effect.succeed(true),
            kill: () => Effect.void,
            stdin: Sink.drain,
            stdout: Stream.empty,
            stderr: liveStderr,
            all: liveStderr,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
            unref: Effect.succeed(Effect.void)
          }))
        )
        const started = BrowserClock.live.now()
        const liveError = yield* Effect.gen(function*() {
          const record = yield* Operation.record
          return yield* Launch.bound(
            record,
            FirefoxLauncher.launch({ executablePath: "/fake/firefox", userDataDir: "/fake/profile" })
          )
        }).pipe(
          Operation.named("Browser.launch"),
          Deadline.within("120 millis"),
          Effect.provideService(FileSystem.FileSystem, fakeFs),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, liveSpawner),
          Effect.provideService(Socket.WebSocketConstructor, refusingSocket),
          Effect.scoped,
          Effect.flip
        )
        assert.isAtLeast((BrowserClock.live.now() - started) / 1e6, 100)
        assert(liveError._tag === "BrowserError" && liveError.reason._tag === "ConnectionFailed", String(liveError))
        assert.strictEqual(liveError.reason.stage, "refused")
        assert.strictEqual(liveError.reason.hint, "Couldn't connect: ECONNREFUSED")
      }))

    it.effect.each(["Chromium", "Firefox"] as const)(
      "reports ProcessExited when WebSocket connect is refused before %s's exit is reaped",
      (browser) =>
        Effect.gen(function*() {
          const fs = yield* FileSystem.FileSystem
          const fakeFs: FileSystem.FileSystem = {
            ...fs,
            exists: () => Effect.succeed(true),
            makeDirectory: () => Effect.void,
            readFileString: (path) =>
              path.endsWith("/DevToolsActivePort")
                ? Effect.fail(PlatformError.systemError({
                  _tag: "NotFound",
                  module: "FileSystem",
                  method: "readFileString",
                  pathOrDescriptor: path
                }))
                : Effect.succeed(""),
            writeFileString: () => Effect.void
          }
          // The process has died, so the kernel has closed its listening socket and the dial is refused, but its exit
          // is reaped (SIGCHLD) a moment after the refusal, as on POSIX when the two arrive in the same poll.
          let running = true
          let reap: (code: ChildProcessSpawner.ExitCode) => void = () => {}
          const reaped = new Promise<ChildProcessSpawner.ExitCode>((resolve) => {
            reap = resolve
          })
          const refusedBeforeReaping: Socket.WebSocketConstructor["Service"] = () => {
            setTimeout(() => {
              running = false
              reap(ChildProcessSpawner.ExitCode(9))
            }, 20)
            throw new Error("ECONNREFUSED")
          }
          const endpoint = browser === "Chromium"
            ? "DevTools listening on ws://127.0.0.1:9222/devtools/browser/abc"
            : "WebDriver BiDi listening on ws://127.0.0.1:9222"
          const stderr = Stream.make(new TextEncoder().encode(`${endpoint}\nexited after listening\n`))
          const spawner = ChildProcessSpawner.make(() =>
            Effect.succeed(makeHandle({
              pid: ChildProcessSpawner.ProcessId(9000019),
              exitCode: Effect.promise(() => reaped),
              isRunning: Effect.sync(() => running),
              kill: () => Effect.void,
              stdin: Sink.drain,
              stdout: Stream.empty,
              stderr,
              all: stderr,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
              unref: Effect.succeed(Effect.void)
            }))
          )
          const options = {
            executablePath: "/fake/browser",
            userDataDir: "/fake/profile",
            timeout: "500 millis" as const
          }
          const launch = browser === "Chromium"
            ? ChromiumLauncher.launchWithPort({
              ...options,
              startupWindow: false,
              args: ["--remote-debugging-port=9222"]
            })
            : FirefoxLauncher.launch(options)
          const error = yield* launch.pipe(
            Effect.provideService(FileSystem.FileSystem, fakeFs),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provideService(Socket.WebSocketConstructor, refusedBeforeReaping),
            Effect.scoped,
            flipLaunch
          )
          assert(error.reason._tag === "ProcessExited", String(error))
          assert.deepStrictEqual(error.reason.code, Option.some(9))
          assert.include(error.reason.stderrTail, "exited after listening")
        })
    )

    it.effect("interrupts an exited-process wait when inherited stderr stays open and cleans up the collector", () =>
      Effect.gen(function*() {
        const started = yield* Deferred.make<void>()
        const stopped = yield* Deferred.make<void>()
        const waitEntered = yield* Deferred.make<void>()
        const stderr = Stream.make(new TextEncoder().encode("descendant holds the pipe\n")).pipe(
          Stream.concat(Stream.fromEffect(Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)))),
          Stream.ensuring(Deferred.succeed(stopped, undefined))
        )
        yield* Effect.scoped(Effect.gen(function*() {
          const launched = yield* withStderr(
            stderr,
            false,
            Effect.succeed(ChildProcessSpawner.ExitCode(3))
          )
          yield* Deferred.await(started)
          const waiting = yield* Launch.notReady(
            {
              ...launched,
              stderrDone: Deferred.succeed(waitEntered, undefined).pipe(Effect.andThen(launched.stderrDone))
            },
            "connecting",
            Launch.readinessDeadline("5 seconds")
          ).pipe(Effect.forkChild)
          yield* Deferred.await(waitEntered)
          yield* Fiber.interrupt(waiting)
          assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(waiting)))
          // Canceling the diagnostic waiter doesn't cancel collection owned by the launch scope.
          assert.isFalse(yield* Deferred.isDone(stopped))
        }))
        assert.isTrue(yield* Deferred.isDone(stopped))
      }))

    for (const budget of [0, 1000]) {
      it.effect(
        budget === 0
          ? "takes the collected stderr immediately when the readiness budget is exhausted"
          : "drains a final unterminated chunk when EOF arrives within the readiness budget",
        () =>
          Effect.gen(function*() {
            const release = yield* Deferred.make<void>()
            const stderr = Stream.make(new TextEncoder().encode("early diagnostic\n")).pipe(
              Stream.concat(
                Stream.fromEffect(Deferred.await(release)).pipe(
                  Stream.flatMap(() => Stream.make(new TextEncoder().encode("final diagnostic without newline")))
                )
              )
            )
            const code = Effect.succeed(ChildProcessSpawner.ExitCode(3))
            const launched = yield* withStderr(
              stderr,
              false,
              budget === 0 ? code : Deferred.succeed(release, undefined).pipe(Effect.andThen(code))
            )
            assert.isTrue(Option.isSome(yield* launched.stderrLine(/early diagnostic/)))
            let waited = false
            const error = yield* Launch.notReady(
              {
                ...launched,
                stderrDone: Effect.sync(() => {
                  waited = true
                }).pipe(Effect.andThen(launched.stderrDone))
              },
              "connecting",
              Launch.readinessDeadline(budget)
            ).pipe(flipLaunch)
            assert(error.reason._tag === "ProcessExited")
            assert.deepStrictEqual(error.reason.code, Option.some(3))
            assert.strictEqual(waited, budget > 0)
            assert.strictEqual(
              error.reason.stderrTail,
              budget === 0 ? "early diagnostic\n" : "early diagnostic\nfinal diagnostic without newline"
            )
          })
      )
    }

    it.effect("finds a stderr line written before it looked, and none once stderr ends without one", () =>
      Effect.gen(function*() {
        const launched = yield* Launch.spawn(
          "/bin/sh",
          ["-c", "printf 'starting\\nlistening on ws://127.0.0.1:9/session\\npartial' >&2"],
          "/tmp",
          {}
        )
        yield* launched.handle.exitCode.pipe(Effect.ignore)
        const listening = yield* launched.stderrLine(/listening on (ws:\/\/\S+)/)
        assert.strictEqual(Option.getOrThrow(listening)[1], "ws://127.0.0.1:9/session")
        // The lines before the first call were kept for it alone
        assert(Option.isNone(yield* launched.stderrLine(/starting/)))
        assert.strictEqual(yield* launched.stderrTail, "starting\nlistening on ws://127.0.0.1:9/session\npartial")
      }))
  })
})

describe("Firefox launcher", () => {
  layer(Layer.mergeAll(NodeServices.layer, NodeSocket.layerWebSocketConstructor), { excludeTestServices: true })(
    (it) => {
      it.effect("fails with ExecutableNotFound for a browser that isn't there, naming what it searched", () =>
        Effect.gen(function*() {
          const error = yield* FirefoxLauncher.launch({ executablePath: "/nowhere/firefox" }).pipe(flipLaunch)
          assert(error.reason._tag === "ExecutableNotFound")
          assert.deepStrictEqual(error.reason.searched, ["/nowhere/firefox"])
        }))

      for (const open of [true, false]) {
        it.effect(
          open
            ? "reports an exited Firefox within the launch timeout when inherited stderr stays open"
            : "reports an exited Firefox promptly when stderr reaches EOF before the deadline",
          () =>
            Effect.gen(function*() {
              const fs = yield* FileSystem.FileSystem
              const stderr = Stream.make(new TextEncoder().encode("early diagnostic\nfinal diagnostic without newline"))
                .pipe(
                  Stream.concat(open ? Stream.never : Stream.empty)
                )
              const spawner = ChildProcessSpawner.make(() =>
                Effect.succeed(makeHandle({
                  pid: ChildProcessSpawner.ProcessId(9000003),
                  exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(3)),
                  isRunning: Effect.succeed(false),
                  kill: () => Effect.void,
                  stdin: Sink.drain,
                  stdout: Stream.empty,
                  stderr,
                  all: stderr,
                  getInputFd: () => Sink.drain,
                  getOutputFd: () => Stream.empty,
                  unref: Effect.succeed(Effect.void)
                }))
              )
              const result = yield* FirefoxLauncher.launch({
                executablePath: "/fake/firefox",
                userDataDir: "/fake/profile",
                timeout: open ? "200 millis" : "5 seconds"
              }).pipe(
                Effect.provideService(FileSystem.FileSystem, {
                  ...fs,
                  exists: () => Effect.succeed(true),
                  makeDirectory: () => Effect.void,
                  readFileString: () => Effect.succeed(""),
                  writeFileString: () => Effect.void
                }),
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
                Effect.scoped,
                Effect.exit,
                Effect.timeoutOption(open ? "3 seconds" : "500 millis"),
                BrowserClock.onLive
              )
              assert(
                Option.isSome(result),
                open ? "Firefox outlived its launch deadline" : "Firefox waited despite prompt EOF"
              )
              assert(Exit.isFailure(result.value))
              const error = Option.getOrThrow(launchErrorOf(result.value))
              assert(error.reason._tag === "ProcessExited")
              assert.deepStrictEqual(error.reason.code, Option.some(3))
              assert.strictEqual(error.reason.stderrTail, "early diagnostic\nfinal diagnostic without newline")
            })
        )
      }

      it.effect("writes the profile's preferences", () =>
        Effect.sync(() => {
          assert.include(
            FirefoxLauncher.userJs(FirefoxLauncher.profilePrefs.automation),
            `user_pref("app.update.disabledForTesting", true);`
          )
          assert.strictEqual(FirefoxLauncher.userJs(FirefoxLauncher.profilePrefs.stock), "")
          assert.include(FirefoxLauncher.argsFor({}, "/p"), "--headless")
        }))

      it.effect("leaves the first tab to Firefox, whose startup page is about:blank unless the profile sets it", () =>
        Effect.sync(() => {
          assert.notInclude(FirefoxLauncher.argsFor({ args: ["-width", "800"] }, "/p"), "about:blank")
          assert.deepStrictEqual(FirefoxLauncher.startupPrefsFor("", ""), FirefoxLauncher.startupPagePrefs)
          // A profile whose prefs.js or user.js lines set either one keeps Firefox's own startup, so neither is written
          assert.deepStrictEqual(FirefoxLauncher.startupPrefsFor(`user_pref("browser.startup.page", 3);\n`, ""), {})
          assert.deepStrictEqual(
            FirefoxLauncher.startupPrefsFor("", `user_pref("browser.startup.homepage", "https://example.com/");`),
            {}
          )
          // A name that only starts with one of theirs is another preference
          assert.deepStrictEqual(
            FirefoxLauncher.startupPrefsFor(`user_pref("browser.startup.homepage_override.mstone", "ignore");`, ""),
            FirefoxLauncher.startupPagePrefs
          )
        }))

      it.effect("ignores commented-out startup preferences", () =>
        Effect.sync(() => {
          const commented = `/* Disabled startup settings:
user_pref("browser.startup.page", 3);
user_pref("browser.startup.homepage", "https://example.com/");
*/`
          assert.deepStrictEqual(FirefoxLauncher.startupPrefsFor("", commented), FirefoxLauncher.startupPagePrefs)
        }))

      it.effect("leaves out its own debugging port when the caller's args set one", () =>
        Effect.sync(() => {
          const forms = [
            ["--remote-debugging-port=9470"],
            ["-remote-debugging-port=9470"],
            ["--remote-debugging-port", "9470"],
            ["-remote-debugging-port", "9470"],
            ["--remote-debugging-port"],
            ["-remote-debugging-port"]
          ]
          for (const args of forms) {
            const all = FirefoxLauncher.argsFor({ args }, "/p")
            assert.notInclude(all, "--remote-debugging-port=0", args.join(" "))
            assert.deepStrictEqual(all.slice(-args.length), args)
          }
          assert.deepStrictEqual(forms.map(FirefoxLauncher.debuggingPort), [
            "9470",
            "9470",
            "9470",
            "9470",
            "9222",
            "9222"
          ])
          assert.include(FirefoxLauncher.argsFor({}, "/p"), "--remote-debugging-port=0")
          assert.include(
            FirefoxLauncher.argsFor({ args: ["--remote-debugging-portal"] }, "/p"),
            "--remote-debugging-port=0"
          )
        }))

      it.effect("reports Firefox's default port for a non-numeric equals value", () =>
        Effect.sync(() => {
          assert.strictEqual(FirefoxLauncher.debuggingPort(["--remote-debugging-port=abc"]), "9222")
          assert.strictEqual(FirefoxLauncher.debuggingPort(["--remote-debugging-port", "abc"]), "9222")
          assert.strictEqual(FirefoxLauncher.debuggingPort(["--remote-debugging-port="]), "0")
          assert.strictEqual(
            FirefoxLauncher.debuggingPort(["--remote-debugging-port=12345", "--remote-debugging-port=23456"]),
            "12345"
          )
        }))

      it.effect("reports the numeric port Firefox reads beyond decimal digit strings", () =>
        Effect.sync(() => {
          assert.deepStrictEqual(
            ["+12345", "1e4", "0x3039", " 12345 ", "12345.0"].map((value) =>
              FirefoxLauncher.debuggingPort([`--remote-debugging-port=${value}`])
            ),
            ["12345", "10000", "12345", "12345", "12345"]
          )
        }))

      it.effect("reports an ephemeral port for Firefox's separate empty value", () =>
        Effect.sync(() => {
          assert.strictEqual(FirefoxLauncher.debuggingPort(["--remote-debugging-port", ""]), "0")
        }))

      it.effect("reports Firefox's default port when an equals value starts with a minus", () =>
        Effect.sync(() => {
          assert.strictEqual(FirefoxLauncher.debuggingPort(["--remote-debugging-port=-0"]), "9222")
        }))

      it.effect("allows system access only when the launch asks for it", () =>
        Effect.sync(() => {
          assert.notInclude(FirefoxLauncher.argsFor({}, "/p"), "--remote-allow-system-access")
          assert.include(FirefoxLauncher.argsFor({ allowSystemAccess: true }, "/p"), "--remote-allow-system-access")
        }))

      it.effect("ignores a user.js data: preference missing its semicolon before the launch profile", () =>
        Effect.sync(() => {
          const name = "security.data_uri.block_toplevel_data_uri_navigations"
          // Firefox ignores the incomplete statement and keeps the value from prefs.js, or its default.
          const blocks = FirefoxLauncher.blocksDataNavigation
          assert.isFalse(blocks({}, `user_pref("${name}", true)\n`, `user_pref("${name}", false);\n`))
          assert.isTrue(blocks({}, `user_pref("${name}", false)\n`, ""))
          // It drops the statement after an incomplete one too, and after two, the one after the second
          const other = `user_pref("app.other", true)\n`
          assert.isTrue(blocks({}, `${other}user_pref("${name}", false);\n`, ""))
          assert.isTrue(blocks({}, `${other}${other}user_pref("${name}", false);\n`, ""))
          assert.isFalse(blocks({}, `${other}user_pref("app.next", 1);\nuser_pref("${name}", false);\n`, ""))
        }))

      it.effect("reads whether Firefox will block data: navigations, from the launch's prefs and then the profile", () =>
        Effect.sync(() => {
          const name = "security.data_uri.block_toplevel_data_uri_navigations"
          const line = (value: boolean) => `user_pref("${name}", ${value});\n`
          const blocks = FirefoxLauncher.blocksDataNavigation
          assert.isTrue(blocks({}, "", ""))
          assert.isFalse(blocks({ [name]: false }, line(true), line(true)))
          assert.isTrue(blocks({ [name]: true }, line(false), line(false)))
          assert.isFalse(blocks({}, line(false), line(true)))
          assert.isTrue(blocks({}, line(true), line(false)))
          assert.isFalse(blocks({}, "", line(false)))
          // The last statement for a name counts, and one in a comment sets nothing
          assert.isFalse(blocks({}, line(true) + line(false), ""))
          assert.isTrue(blocks({}, `// ${line(false)}`, `/* ${line(false)} */`))
          assert.isFalse(blocks({}, `// ${line(true)}`, line(false)))
        }))

      it.effect("states a fine pointer with hover when headless, unless the profile sets it, and not when headed", () =>
        Effect.sync(() => {
          for (const profile of ["automation", "concurrent", "stock"] as const) {
            const prefs = FirefoxLauncher.prefsFor({ profile })
            assert.strictEqual(prefs["ui.primaryPointerCapabilities"], 6, profile)
            assert.strictEqual(prefs["ui.allPointerCapabilities"], 6, profile)
            assert.strictEqual(prefs["network.proxy.allow_hijacking_localhost"], true, profile)
            assert.strictEqual(prefs["dom.testing.testutils.enabled"], true, profile)
          }
          assert.deepStrictEqual(
            FirefoxLauncher.prefsFor({ headless: false }),
            {
              ...FirefoxLauncher.profilePrefs.automation,
              ...FirefoxLauncher.loopbackProxyPrefs,
              ...FirefoxLauncher.testUtilsPrefs
            }
          )
          const own = FirefoxLauncher.prefsFor({ profilePrefs: { "ui.primaryPointerCapabilities": 2 } })
          assert.strictEqual(own["ui.primaryPointerCapabilities"], 2)
          assert.strictEqual(own["ui.allPointerCapabilities"], 6)
        }))

      it.effect("turns off experiment targeting telemetry in the automation and concurrent profiles", () =>
        Effect.sync(() => {
          const name = "nimbus.telemetry.targetingContextEnabled"
          for (const profile of ["automation", "concurrent"] as const) {
            assert.include(
              FirefoxLauncher.userJs(FirefoxLauncher.prefsFor({ profile })),
              `user_pref("${name}", false);`,
              profile
            )
            assert.strictEqual(FirefoxLauncher.prefsFor({ profile, prefs: { [name]: true } })[name], true, profile)
          }
          assert.notProperty(FirefoxLauncher.prefsFor({ profile: "stock" }), name)
          // These decide what enrolls and where enrollments are kept, so they stay Firefox's own defaults
          for (const profile of ["stock", "automation", "concurrent"] as const) {
            for (
              const kept of [
                "nimbus.rollouts.enabled",
                "app.shield.optoutstudies.enabled",
                "nimbus.validation.enabled",
                "nimbus.profilesdatastoreservice.enabled"
              ]
            ) {
              assert.notProperty(FirefoxLauncher.prefsFor({ profile }), kept, profile)
            }
          }
        }))

      it.effect("writes the caller's preferences last, over the profile's and Strider's own", () =>
        Effect.sync(() => {
          const prefs = FirefoxLauncher.prefsFor({
            profilePrefs: { "browser.startup.page": 0, "ui.allPointerCapabilities": 2 },
            prefs: {
              "browser.startup.page": 1,
              "ui.primaryPointerCapabilities": 4,
              "dom.testing.testutils.enabled": false,
              "layout.css.devPixelsPerPx": "1.5"
            }
          })
          assert.strictEqual(prefs["browser.startup.page"], 1)
          assert.strictEqual(prefs["ui.primaryPointerCapabilities"], 4)
          assert.strictEqual(prefs["ui.allPointerCapabilities"], 2)
          assert.strictEqual(prefs["dom.testing.testutils.enabled"], false)
          assert.strictEqual(prefs["network.proxy.allow_hijacking_localhost"], true)
          assert.strictEqual(prefs["layout.css.devPixelsPerPx"], "1.5")
          // Written last in user.js, so Firefox reads the caller's value after any other
          assert.isTrue(
            FirefoxLauncher.userJs(prefs).trimEnd().endsWith(`user_pref("layout.css.devPixelsPerPx", "1.5");`)
          )
        }))

      it.effect("writes a tab, backspace, or form feed as Firefox reads it, in a name or a value", () =>
        Effect.sync(() => {
          const prefs = {
            "a\tname": "a\ttab",
            "a\bname": "a\bbackspace",
            "a\fname": "a\fform feed",
            "C:\\temp\\bin\\fonts": "C:\\temp\\bin\\fonts",
            "a.backslash": "\\\ttab"
          }
          const written = FirefoxLauncher.userJs(prefs)
          assert.include(written, String.raw`user_pref("a\u0009name", "a\u0009tab");`)
          assert.include(written, String.raw`user_pref("a\u0008name", "a\u0008backspace");`)
          assert.include(written, String.raw`user_pref("a\u000cname", "a\u000cform feed");`)
          assert.include(written, String.raw`user_pref("a.backslash", "\\\u0009tab");`)
          assert.deepStrictEqual(
            FirefoxLauncher.statements(written).map(({ name, value }) => [name, value]),
            Object.entries(prefs)
          )
        }))

      it.effect("fails a launch for a preference Firefox can't read, before making a profile", () =>
        Effect.gen(function*() {
          const fs = yield* FileSystem.FileSystem
          const userDataDir = `${yield* fs.makeTempDirectoryScoped({ prefix: "strider-test-refusal-" })}/profile`
          const refusal = Effect.fnUntraced(function*(settings: FirefoxLauncher.Settings) {
            const error = yield* FirefoxLauncher.launch({ executablePath: process.execPath, userDataDir, ...settings })
              .pipe(flipLaunch)
            assert(error.reason._tag === "InvalidInput", String(error))
            assert.isFalse(yield* fs.exists(userDataDir))
            return error.reason
          })
          for (const value of [1.5, 2147483648, -2147483649, 1e21, Number.NaN, Number.POSITIVE_INFINITY]) {
            const reason = yield* refusal({ prefs: { "a.number": value } })
            assert.strictEqual(reason.input, "prefs")
            assert.include(reason.message, `"a.number"`)
          }
          assert.include((yield* refusal({ prefs: { "a.number": 1.5 } })).hint, `"1.5"`)
          for (const value of ["secret\0", "secret\ud800", "\udc00secret"]) {
            const reason = yield* refusal({ prefs: { "a.password": value } })
            assert.strictEqual(reason.input, "prefs")
            assert.include(reason.message, `"a.password"`)
            assert.notInclude(reason.message, "secret")
          }
          for (const name of ["a\0name", "a\ud800name"]) {
            const reason = yield* refusal({ prefs: { [name]: true } })
            assert.include(reason.message, JSON.stringify(name))
          }
          // As plain JavaScript can give it
          for (const value of [undefined, null, {}]) {
            const reason = yield* refusal({ prefs: { "a.value": value as never } })
            assert.include(reason.message, `"a.value"`)
          }
          assert.strictEqual((yield* refusal({ profilePrefs: { "a.number": 1.5 } })).input, "profile")
        }))

      it.effect("starts a launch whose preferences Firefox can read", () =>
        Effect.gen(function*() {
          const fs = yield* FileSystem.FileSystem
          const userDataDir = yield* fs.makeTempDirectoryScoped({ prefix: "strider-test-accepted-" })
          // Node in Firefox's place exits at once, so the launch gets as far as starting it
          const error = yield* FirefoxLauncher.launch({
            executablePath: process.execPath,
            userDataDir,
            // What the launch's prefs override is never written
            profilePrefs: { "a.overridden": 1.5 },
            prefs: {
              "a.overridden": 1,
              "a.highest": 2147483647,
              "a.lowest": -2147483648,
              "a.zero": -0,
              "a.pair": "\ud83d\ude00"
            }
          }).pipe(flipLaunch)
          assert.strictEqual(error.reason._tag, "ProcessExited", String(error))
        }))

      it.effect("keeps the preferences a profile of the caller's already sets, and replaces its own", () =>
        Effect.sync(() => {
          const prefs = { "browser.startup.page": 0 }
          const mine = `user_pref("browser.startup.homepage", "https://example.com");\n`
          const once = FirefoxLauncher.profileUserJs(mine, prefs)
          assert.isTrue(once.startsWith(mine))
          assert.include(once, `user_pref("browser.startup.page", 0);`)
          // A second launch replaces the block instead of adding another
          assert.strictEqual(FirefoxLauncher.profileUserJs(once, prefs), once)
          // A profile with no preferences of Strider's gives back the caller's lines alone
          assert.strictEqual(FirefoxLauncher.profileUserJs(once, {}), mine)
          assert.strictEqual(FirefoxLauncher.profileUserJs("", {}), "")
        }))

      // Firefox applies user.js in order, so the last line that sets a preference is the one in force
      const pref = "accessibility.tagged_pdf_output.enabled"
      const written = (mine: string, prefs = FirefoxLauncher.prefsFor({})) =>
        FirefoxLauncher.profileUserJs(mine, prefs, FirefoxLauncher.untaggedPdfPrefs)
      const ours = `user_pref("${pref}", false);`

      it.effect("keeps a caller's single-quoted PDF tagging preference", () =>
        Effect.sync(() => {
          const mine = `user_pref('${pref}', true);\n`
          const userJs = written(mine)
          assert.isTrue(userJs.indexOf(ours) < userJs.indexOf(mine))
          assert.strictEqual(userJs.indexOf(ours), userJs.lastIndexOf(ours))
        }))

      it.effect("keeps the PDF tagging default when a caller's preference is commented out", () =>
        Effect.sync(() => {
          const mine = `/*\nuser_pref("${pref}", true);\n*/\n`
          const userJs = written(mine)
          assert.include(userJs, ours)
          assert.include(userJs, mine)
        }))

      it.effect("prints untagged PDFs, unless the profile, the caller's prefs, or their user.js sets it", () =>
        Effect.sync(() => {
          for (const profile of ["automation", "concurrent", "stock"] as const) {
            const userJs = written("", FirefoxLauncher.prefsFor({ profile }))
            assert.isTrue(userJs.startsWith(`// Strider's launch defaults`), profile)
            assert.include(userJs, ours, profile)
          }
          // A profile's own preference comes after the default
          const own = written("", FirefoxLauncher.prefsFor({ profilePrefs: { [pref]: true } }))
          assert.isTrue(own.indexOf(ours) < own.indexOf(`user_pref("${pref}", true);`))
          // So does the caller's launch preference
          const set = written("", FirefoxLauncher.prefsFor({ prefs: { [pref]: true } }))
          assert.isTrue(set.indexOf(ours) < set.indexOf(`user_pref("${pref}", true);`))
          // A caller's line comes after the default and before the launch profile's block
          const mine = `user_pref("${pref}", true);\n`
          const once = written(mine)
          assert.isTrue(once.indexOf(ours) < once.indexOf(mine))
          assert.isTrue(once.indexOf(mine) < once.indexOf(`user_pref("dom.testing.testutils.enabled", true);`))
          // A later launch replaces both blocks
          assert.strictEqual(written(once), once)
          assert.strictEqual(FirefoxLauncher.profileUserJs(once, {}), mine)
        }))

      it.effect("ends what the caller's user.js leaves unfinished before the launch profile's preferences", () =>
        Effect.sync(() => {
          const prefs = { "a.launch": 1 }
          const clean = FirefoxLauncher.profileUserJs("", prefs)
          const [marker, ...rest] = clean.split("\n")
          const cases: ReadonlyArray<readonly [mine: string, closing: string | undefined]> = [
            [`user_pref("x", 1)`, ":;"],
            [`user_pref("x", 1`, ":;"],
            [`/* note`, "// */"],
            [`user_pref("x", 1)\n/* note`, "// */:;"],
            [`user_pref("x", "y`, `// ":;`],
            // The apostrophe in the block's first line closes the string
            [`user_pref('x', 'y`, ":;"],
            [`user_pref("x", 1);`, undefined],
            [`;`, undefined],
            [`; // note`, undefined],
            [`user_pref("x", "/*;"); /* note */ # ;`, undefined]
          ]
          for (const [mine, closing] of cases) {
            const block = closing === undefined ? clean : [marker, closing, ...rest].join("\n")
            const once = FirefoxLauncher.profileUserJs(`${mine}\n`, prefs)
            assert.strictEqual(once, `${mine}\n${block}`, mine)
            // A second launch replaces the block, and closing takes the line out with it
            assert.strictEqual(FirefoxLauncher.profileUserJs(once, prefs), once, mine)
            assert.strictEqual(FirefoxLauncher.ownUserJs(once), `${mine}\n`, mine)
          }
        }))

      it.effect("puts launch preferences where Firefox reads them in a NUL-terminated user.js", () =>
        Effect.sync(() => {
          const mine = `user_pref("browser.warnOnQuit", true);\0`
          const prefs = { "ui.primaryPointerCapabilities": 6 }
          const written = FirefoxLauncher.profileUserJs(mine, prefs)
          // Firefox's preference parser treats the first NUL byte as end of file.
          assert.include(written.split("\0")[0]!, FirefoxLauncher.userJs(prefs))
          assert.deepStrictEqual(
            FirefoxLauncher.statements(mine + FirefoxLauncher.userJs(prefs)).map(({ name }) => name),
            [
              "browser.warnOnQuit"
            ]
          )
          // What Firefox doesn't read is kept, and a second launch gives the same text
          const rest = `${mine.slice(0, -1)}\n\0user_pref("a.after", 1);\n`
          const once = FirefoxLauncher.profileUserJs(rest, prefs)
          assert.strictEqual(FirefoxLauncher.profileUserJs(once, prefs), once)
          assert.strictEqual(FirefoxLauncher.ownUserJs(once), rest)
        }))

      it.effect("takes a user.js line that Firefox drops as not set", () =>
        Effect.sync(() => {
          const tagged = `user_pref("${pref}", true)`
          const homepage = `user_pref("browser.startup.homepage", "https://example.com/")`
          for (const mine of [tagged, `bad\n${tagged};`, `${String.fromCharCode(0xa0)}${tagged};`]) {
            const overrides = FirefoxLauncher.overridesOf("", mine, {}, { [pref]: false })
            assert.deepStrictEqual([...overrides.written], [[pref, false]], mine)
          }
          for (const mine of [homepage, `/; ${homepage}\n${homepage};`]) {
            assert.deepStrictEqual(FirefoxLauncher.startupPrefsFor("", mine), FirefoxLauncher.startupPagePrefs, mine)
            assert.deepStrictEqual(FirefoxLauncher.startupPrefsFor(mine, ""), FirefoxLauncher.startupPagePrefs, mine)
          }
          // A line of prefs.js that Firefox drops isn't put back with a semicolon
          assert.deepStrictEqual([...FirefoxLauncher.overridesOf(tagged, "", { [pref]: false }, {}).before], [])
          // The next semicolon ends what's unfinished
          assert.deepStrictEqual(FirefoxLauncher.startupPrefsFor("", `bad;\n${homepage};`), {})
        }))
    }
  )
})

describe("Firefox's launch in a profile directory the caller keeps", () => {
  const read = (file: string) =>
    Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readFileString(file)).pipe(Effect.orElseSucceed(() => undefined))
  const write = (file: string, text: string) =>
    Effect.flatMap(FileSystem.FileSystem, (fs) => fs.writeFileString(file, text))

  /**
   * Launches a Firefox that runs `running` as it starts and `exiting` as it's stopped, which is when a real one writes
   * `prefs.js`, and fails before a session starts; with `ready: true`, it reports a BiDi endpoint first so close takes
   * back any earlier launch's blocks too.
   */
  const session = <E, R>(
    profile: string,
    settings: FirefoxLauncher.Settings,
    { exiting, ready, running }: {
      readonly running?: Effect.Effect<void, E, R>
      readonly exiting?: Effect.Effect<void, E, R>
      readonly ready?: boolean
    }
  ) => {
    const stderr = ready === true
      ? Stream.make(new TextEncoder().encode("WebDriver BiDi listening on ws://127.0.0.1:0\n"))
      : Stream.empty
    const spawner = ChildProcessSpawner.make(() =>
      Effect.gen(function*() {
        yield* Effect.addFinalizer(() => (exiting ?? Effect.void).pipe(Effect.orDie))
        yield* (running ?? Effect.void).pipe(Effect.orDie)
        return makeHandle({
          pid: ChildProcessSpawner.ProcessId(9000004),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(3)),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          stdin: Sink.drain,
          stdout: Stream.empty,
          stderr,
          all: stderr,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void)
        })
      }) as Effect.Effect<ChildProcessSpawner.ChildProcessHandle, never, Scope.Scope>
    )
    const launched = FirefoxLauncher.launch({ executablePath: process.execPath, userDataDir: profile, ...settings })
      .pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)
      )
    return (ready === true
      ? launched.pipe(
        Effect.provideService(Socket.WebSocketConstructor, () => {
          throw new Error("scripted socket refusal")
        })
      )
      : launched).pipe(
        Effect.scoped,
        flipLaunch
      )
  }
  const profileOf = Effect.flatMap(
    FileSystem.FileSystem,
    (fs) => fs.makeTempDirectoryScoped({ prefix: "strider-test-profile-" })
  )
  const header = "// Mozilla User Preferences\n\n"

  layer(Layer.mergeAll(NodeServices.layer, NodeSocket.layerWebSocketConstructor), { excludeTestServices: true })(
    (it) => {
      it.effect("writes the same preference values it checked before creating the profile", () =>
        Effect.gen(function*() {
          const profile = yield* profileOf
          let reads = 0
          const prefs = {
            get "a.number"() {
              return ++reads === 1 ? 1 : 1.5
            }
          }
          let written: string | undefined
          yield* session(
            profile,
            { prefs },
            {
              running: Effect.map(read(`${profile}/user.js`), (text) => {
                written = text
              })
            }
          )
          assert.include(written, `user_pref("a.number", 1);`)
        }).pipe(Effect.scoped))

      it.effect("reads the preferences a prefs.js sets, as Firefox does", () =>
        Effect.sync(() => {
          const text = [
            `// user_pref("commented", 1);`,
            `# user_pref("commented", 1);`,
            `/* user_pref("commented", 1);`,
            `*/ user_pref('single', 'it\\'s // "text"');`,
            `user_pref( "spaced" /* here */ , -5 ) ;user_pref("same.line", true);`,
            `user_pref("escaped", "\\x41\\u00e9\\n\\\\");`,
            `user_pref("last", false)`
          ].join("\n")
          assert.deepStrictEqual(FirefoxLauncher.statements(text).map(({ name, value }) => [name, value]), [
            ["single", `it's // "text"`],
            ["spaced", -5],
            ["same.line", true],
            ["escaped", "Aé\n\\"]
          ])
          const long = `it's \\\\ ${"a".repeat(16 * 1024 * 1024)}`
          const [first, ...rest] = FirefoxLauncher.statements(`user_pref("long", "${long}");\nuser_pref("next", 1);`)
          assert.isTrue(first!.value === long.replace("\\\\", "\\"))
          assert.deepStrictEqual(rest.map(({ name }) => name), ["next"])
        }))

      it.effect("doesn't take back a default that a line of the caller's user.js sets", () =>
        Effect.sync(() => {
          const mine = `user_pref("a.default", 1);\n`
          const overrides = FirefoxLauncher.overridesOf("", mine, { "a.profile": 2 }, { "a.default": 1 })
          const saved = `user_pref("a.default", 1);\nuser_pref("a.profile", 2);\n`
          assert.strictEqual(FirefoxLauncher.restoredPrefsJs(saved, overrides), mine)
          const left = FirefoxLauncher.leftOverrides(
            FirefoxLauncher.profileUserJs(mine, { "a.profile": 2 }, { "a.default": 1 })
          )
          assert.strictEqual(FirefoxLauncher.restoredPrefsJs(saved, left!), mine)
          assert.isUndefined(FirefoxLauncher.leftOverrides(mine))
        }))

      it.effect("leaves a prefs.js line that Firefox drops as it was when a launch fails before Firefox saves", () =>
        Effect.sync(() => {
          for (const saved of [`user_pref("a", 1)`, `user_pref("a", 1)\nuser_pref("b", 2);\n`]) {
            const overrides = FirefoxLauncher.overridesOf(saved, "", { a: 1, b: 2 }, {})
            assert.strictEqual(FirefoxLauncher.restoredPrefsJs(saved, overrides), saved, saved)
          }
        }))

      it.effect("keeps repeated prefs.js lines when Firefox exits before saving", () =>
        Effect.gen(function*() {
          const profile = yield* profileOf
          const saved = `user_pref("a", 1);\nuser_pref("a", 2);\nuser_pref("b", 3)`
          yield* write(`${profile}/prefs.js`, saved)
          yield* session(profile, { prefs: { a: 2 } }, {})
          assert.strictEqual(yield* read(`${profile}/prefs.js`), saved)
        }).pipe(Effect.scoped))

      it.effect("restores a saved integer with whitespace after its sign", () =>
        Effect.sync(() => {
          const saved = "user_pref(\"browser.sessionhistory.max_total_viewers\", - 1);\n"
          const prefs = { "browser.sessionhistory.max_total_viewers": 2 }
          const overrides = FirefoxLauncher.overridesOf(saved, "", prefs, {})
          assert.strictEqual(FirefoxLauncher.restoredPrefsJs(FirefoxLauncher.userJs(prefs), overrides), saved)
        }))

      it.effect("ignores invalid startup preference literals in either profile file", () =>
        Effect.sync(() => {
          const lines = [
            "user_pref(\"browser.startup.page\", 1.0);",
            "user_pref(\"browser.startup.page\", 2147483648);",
            "user_pref(\"browser.startup.homepage\", \"file:///C:\\Users\\me\");"
          ]
          for (const line of lines) {
            assert.deepStrictEqual(FirefoxLauncher.startupPrefsFor("", line), FirefoxLauncher.startupPagePrefs, line)
            assert.deepStrictEqual(FirefoxLauncher.startupPrefsFor(line, ""), FirefoxLauncher.startupPagePrefs, line)
          }
        }))

      it.effect("takes back a killed launch whose block ends what the caller's user.js left unfinished", () =>
        Effect.sync(() => {
          for (const mine of [`user_pref("a.mine", 1)`, `/* note`, `user_pref("a.mine", "y`]) {
            const before = new Map([["a.profile", `user_pref("a.profile", 1);`]])
            const userJs = FirefoxLauncher.profileUserJs(`${mine}\n`, { "a.profile": 2 }, { "a.default": 3 }, before)
            const left = FirefoxLauncher.leftOverrides(userJs)!
            assert.deepStrictEqual([...left.written], [["a.default", 3], ["a.profile", 2]], mine)
            assert.deepStrictEqual([...left.before], [...before], mine)
          }
        }))

      it.effect("keeps the recorded values when a second launch in the folder fails while the first runs", () =>
        Effect.gen(function*() {
          const profile = yield* profileOf
          const before = `user_pref("a.overridden", 1);\n`
          yield* write(`${profile}/prefs.js`, before)
          yield* session(
            profile,
            { prefs: { "a.overridden": 2 } },
            {
              running: session(profile, { prefs: { "a.overridden": 3 } }, {}).pipe(Effect.orDie, Effect.asVoid),
              exiting: write(`${profile}/prefs.js`, `user_pref("a.overridden", 2);\n`)
            }
          )
          assert.strictEqual(yield* read(`${profile}/prefs.js`), before)
          assert.isUndefined(yield* read(`${profile}/user.js`))
        }).pipe(Effect.scoped))

      it.effect("keeps recovery records after a failed launch until the surviving Firefox exits", () =>
        Effect.gen(function*() {
          const profile = yield* profileOf
          const before = `user_pref("a.overridden", 1);\n`
          yield* write(`${profile}/prefs.js`, before)
          let left = ""
          yield* session(
            profile,
            { prefs: { "a.overridden": 2 } },
            {
              running: Effect.map(read(`${profile}/user.js`), (text) => {
                left = text ?? ""
              })
            }
          )
          // The program dies while Firefox is still running, before Firefox saves its preferences.
          yield* write(`${profile}/user.js`, left)
          yield* session(
            profile,
            { prefs: { "a.overridden": 3 } },
            { exiting: write(`${profile}/prefs.js`, `user_pref("a.overridden", 3);\n`) }
          )
          assert.strictEqual(yield* read(`${profile}/prefs.js`), before)
          const afterFailedLaunch = yield* read(`${profile}/user.js`)
          // The surviving Firefox now exits and saves the killed program's launch preferences.
          yield* write(`${profile}/prefs.js`, `user_pref("a.overridden", 2);\n`)
          yield* session(profile, {}, {})
          assert.strictEqual(yield* read(`${profile}/prefs.js`), before)
          assert.strictEqual(afterFailedLaunch, left)
        }).pipe(Effect.scoped))

      it.effect("closes when saved preferences contain a large block comment", () =>
        Effect.gen(function*() {
          const profile = yield* profileOf
          const error = yield* session(
            profile,
            { prefs: { "a.overridden": 2 } },
            {
              exiting: write(
                `${profile}/prefs.js`,
                `/*${"a".repeat(16 * 1024 * 1024)}*/\nuser_pref("a.overridden", 2);\n`
              )
            }
          )
          assert.strictEqual(error.reason._tag, "ProcessExited")
        }).pipe(Effect.scoped))

      it.effect("takes back what it wrote once Firefox has exited, and keeps what the session changed", () =>
        Effect.gen(function*() {
          const fs = yield* FileSystem.FileSystem
          const profile = yield* profileOf
          const overridden = `user_pref('a.overridden', "caf\\xe9"); // mine`
          yield* write(
            `${profile}/prefs.js`,
            `${header}${overridden}\nuser_pref("a.reset", "2.0");\nuser_pref("a.session", 1);\n`
          )
          yield* fs.chmod(`${profile}/prefs.js`, 0o600)
          yield* session(profile, {
            prefs: { "a.overridden": `a "quote"`, "a.reset": "-1.0", "a.session": 2, "a.unset": true }
          }, {
            running: Effect.gen(function*() {
              assert.include(yield* read(`${profile}/user.js`), `user_pref("a.unset", true);`)
            }),
            // Firefox doesn't write a preference at its default, as `a.reset` is here
            exiting: write(
              `${profile}/prefs.js`,
              `${header}user_pref("a.overridden", "a \\"quote\\"");\nuser_pref("a.session", 3);\n` +
                `user_pref("a.unset", true);\nuser_pref("b.session", "new");\n` +
                `user_pref("dom.testing.testutils.enabled", true);\nuser_pref("ui.allPointerCapabilities", 6);\n`
            )
          })
          assert.strictEqual(
            yield* read(`${profile}/prefs.js`),
            `${header}user_pref('a.overridden', "caf\\xe9");\nuser_pref("a.session", 3);\n` +
              `user_pref("b.session", "new");\nuser_pref("a.reset", "2.0");\n`
          )
          assert.strictEqual((yield* fs.stat(`${profile}/prefs.js`)).mode & 0o777, 0o600)
          // No user.js of Strider's, and no temporary file
          assert.deepStrictEqual(yield* fs.readDirectory(profile), ["prefs.js"])
        }).pipe(Effect.scoped))

      it.effect("gives back the caller's user.js, with the edits made while Firefox ran", () =>
        Effect.gen(function*() {
          const profile = yield* profileOf
          const file = `${profile}/user.js`
          const mine = `user_pref("a.mine", 1);\n\n`
          yield* write(file, mine)
          yield* session(profile, {}, {})
          assert.strictEqual(yield* read(file), mine)
          yield* session(
            profile,
            {},
            { running: Effect.flatMap(read(file), (text) => write(file, `${text}user_pref("a.added", 2);\n`)) }
          )
          assert.strictEqual(yield* read(file), `user_pref("a.mine", 1);\nuser_pref("a.added", 2);\n`)
        }).pipe(Effect.scoped))

      it.effect("takes back at the next launch what a killed program left", () =>
        Effect.gen(function*() {
          const profile = yield* profileOf
          const before = `${header}user_pref("a.overridden", "one\\ntwo");\n`
          yield* write(`${profile}/prefs.js`, before)
          yield* write(`${profile}/user.js`, `user_pref("a.mine", 1);\n`)
          const saved = `${header}user_pref("a.overridden", 5);\nuser_pref("a.unset", 6);\nuser_pref("b.session", 7);\n`
          let left = ""
          yield* session(
            profile,
            { prefs: { "a.overridden": 5, "a.unset": 6 } },
            {
              running: Effect.map(read(`${profile}/user.js`), (text) => {
                left = text ?? ""
              })
            }
          )
          // What the folder holds when the program dies before it can take anything back
          yield* write(`${profile}/prefs.js`, saved)
          yield* write(`${profile}/user.js`, left)
          const restored = `${before}user_pref("b.session", 7);\n`
          yield* session(
            profile,
            { headless: false },
            {
              running: Effect.gen(function*() {
                assert.strictEqual(yield* read(`${profile}/prefs.js`), restored)
                assert.notInclude(yield* read(`${profile}/user.js`), "a.overridden")
              })
            }
          )
          assert.strictEqual(yield* read(`${profile}/prefs.js`), restored)
          // The second launch reported no endpoint, so the folder may be in use, and the record stays
          assert.strictEqual(yield* read(`${profile}/user.js`), left)
        }).pipe(Effect.scoped))

      it.effect("closes when it can't take them back, and leaves the next launch to", () =>
        Effect.gen(function*() {
          const fs = yield* FileSystem.FileSystem
          const profile = yield* profileOf
          yield* write(`${profile}/prefs.js`, `user_pref("a.overridden", 1);\n`)
          const error = yield* session(
            profile,
            { prefs: { "a.overridden": 2 } },
            {
              exiting: Effect.gen(function*() {
                yield* write(`${profile}/prefs.js`, `user_pref("a.overridden", 2);\n`)
                yield* fs.chmod(profile, 0o500)
              })
            }
          ).pipe(Effect.ensuring(fs.chmod(profile, 0o700).pipe(Effect.orDie)))
          assert(error._tag === "BrowserError")
          assert.strictEqual(error.reason._tag, "ProcessExited")
          const left = yield* read(`${profile}/user.js`)
          assert.include(left, `user_pref("a.overridden", 2);`)
          yield* session(profile, {}, {})
          assert.strictEqual(yield* read(`${profile}/prefs.js`), `user_pref("a.overridden", 1);\n`)
          assert.strictEqual(yield* read(`${profile}/user.js`), left)
        }).pipe(Effect.scoped))

      it.effect("keeps the edits made outside its blocks when it puts back an earlier launch's", () =>
        Effect.gen(function*() {
          const profile = yield* profileOf
          const file = `${profile}/user.js`
          const mine = `user_pref("a.mine", 1);\n`
          const left = FirefoxLauncher.profileUserJs(mine, { "a.profile": 2 }, { "a.default": 3 })
          yield* write(file, left)
          yield* session(
            profile,
            {},
            { running: Effect.flatMap(read(file), (text) => write(file, `${text}user_pref("a.added", 4);\n`)) }
          )
          assert.strictEqual(yield* read(file), `${left}user_pref("a.added", 4);\n`)
        }).pipe(Effect.scoped))

      it.effect("refuses a directory whose user.js or prefs.js can't be read", () =>
        Effect.gen(function*() {
          const fs = yield* FileSystem.FileSystem
          for (const name of ["user.js", "prefs.js"]) {
            const profile = yield* profileOf
            const file = `${profile}/${name}`
            let spawned = false
            const noSpawn = ChildProcessSpawner.make(() => {
              spawned = true
              return Effect.die("must not spawn")
            })
            yield* write(file, `user_pref("a.mine", 1);\n`)
            yield* Effect.addFinalizer(() => Effect.ignore(fs.chmod(file, 0o600)))
            yield* fs.chmod(file, 0o200)
            const error = yield* FirefoxLauncher.launch({
              executablePath: process.execPath,
              userDataDir: profile
            }).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn),
              Effect.scoped,
              flipLaunch
            )
            assert.strictEqual(error._tag, "BrowserError")
            assert(error.reason._tag === "ProfileUnavailable", name)
            assert.strictEqual(error.reason.path, file)
            assert.include(error.reason.hint, `Couldn't read the profile's ${name}`)
            assert.notInclude(error.reason.hint.toLowerCase(), "write")
            assert.isTrue(PlatformError.isPlatformError(error.reason.cause))
            assert.strictEqual(error.cause, error.reason.cause)
            assert.deepStrictEqual(error.diagnostics.progress.map((step) => step.step), ["read the profile"])
            assert.isFalse(spawned)
            assert.deepStrictEqual(yield* fs.readDirectory(profile), [name])
          }
        }).pipe(Effect.scoped))

      it.effect("reports ProfileUnavailable for an unwritable userDataDir before spawning, including through Firefox.layer", () =>
        Effect.gen(function*() {
          const fs = yield* FileSystem.FileSystem
          const profile = yield* profileOf
          yield* Effect.addFinalizer(() => Effect.ignore(fs.chmod(profile, 0o700)))
          yield* fs.chmod(profile, 0o555)
          let spawned = false
          const noSpawn = ChildProcessSpawner.make(() => {
            spawned = true
            return Effect.die("must not spawn")
          })
          const direct = yield* FirefoxLauncher.launch({
            executablePath: process.execPath,
            userDataDir: profile
          }).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn),
            Effect.scoped,
            flipLaunch
          )
          const throughLayer = yield* Layer.build(
            Firefox.layer({ executablePath: process.execPath, userDataDir: profile })
          ).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn),
            Effect.scoped,
            Effect.flip
          )
          for (const error of [direct, throughLayer]) {
            assert(error._tag === "BrowserError")
            assert(error.reason._tag === "ProfileUnavailable")
            assert.strictEqual(error.reason.path, `${profile}/user.js`)
            assert.include(error.reason.hint, "Couldn't write the profile's user.js")
            assert.isTrue(PlatformError.isPlatformError(error.reason.cause))
            assert.strictEqual(error.cause, error.reason.cause)
            assert.deepStrictEqual(error.diagnostics.progress.map((step) => step.step), ["write the profile"])
          }
          assert.isFalse(spawned)
        }).pipe(Effect.scoped))

      it.effect("reports ProfileUnavailable when restoring a leftover prefs.js fails before spawning", () =>
        Effect.gen(function*() {
          const fs = yield* FileSystem.FileSystem
          const profile = yield* profileOf
          yield* Effect.addFinalizer(() => Effect.ignore(fs.chmod(profile, 0o700)))
          yield* write(`${profile}/prefs.js`, `user_pref("a.overridden", 2);\n`)
          yield* write(
            `${profile}/user.js`,
            FirefoxLauncher.profileUserJs(
              "",
              { "a.overridden": 2 },
              {},
              new Map([["a.overridden", `user_pref("a.overridden", 1);`]])
            )
          )
          yield* fs.chmod(profile, 0o555)
          let spawned = false
          const noSpawn = ChildProcessSpawner.make(() => {
            spawned = true
            return Effect.die("must not spawn")
          })
          const error = yield* FirefoxLauncher.launch({
            executablePath: process.execPath,
            userDataDir: profile
          }).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn),
            Effect.scoped,
            flipLaunch
          )
          assert.strictEqual(error._tag, "BrowserError")
          assert(error.reason._tag === "ProfileUnavailable")
          assert.strictEqual(error.reason.path, `${profile}/prefs.js`)
          assert.include(error.reason.hint, "Couldn't restore the profile's prefs.js")
          assert.isTrue(PlatformError.isPlatformError(error.reason.cause))
          assert.strictEqual(error.cause, error.reason.cause)
          assert.deepStrictEqual(error.diagnostics.progress.map((step) => step.step), ["restore the profile"])
          assert.isFalse(spawned)
        }).pipe(Effect.scoped))

      it.effect("reports ProfileUnavailable when writing user.js in a temporary profile fails before spawning", () =>
        Effect.gen(function*() {
          const fs = yield* FileSystem.FileSystem
          let spawned = false
          let writtenPath = ""
          let writeError: PlatformError.PlatformError | undefined
          const noSpawn = ChildProcessSpawner.make(() => {
            spawned = true
            return Effect.die("must not spawn")
          })
          const error = yield* FirefoxLauncher.launch({ executablePath: process.execPath }).pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              writeFileString: (path, data, options) => {
                if (path.endsWith("/user.js")) {
                  writtenPath = path
                  writeError = PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "writeFileString",
                    pathOrDescriptor: path
                  })
                  return Effect.fail(writeError)
                }
                return fs.writeFileString(path, data, options)
              }
            }),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn),
            Effect.scoped,
            flipLaunch
          )
          assert.strictEqual(error._tag, "BrowserError")
          assert(error.reason._tag === "ProfileUnavailable")
          assert.isTrue(writtenPath.endsWith("/user.js"))
          assert.strictEqual(error.reason.path, writtenPath)
          assert.include(error.reason.hint, "Couldn't write the profile's user.js")
          assert.strictEqual(error.reason.cause, writeError)
          assert.strictEqual(error.cause, error.reason.cause)
          assert.deepStrictEqual(error.diagnostics.progress.map((step) => step.step), ["write the profile"])
          assert.isFalse(spawned)
        }).pipe(Effect.scoped))

      it.effect("writes startup page defaults when a kept profile sets neither, and takes them back on close", () =>
        Effect.gen(function*() {
          const fs = yield* FileSystem.FileSystem
          const profile = yield* profileOf
          yield* write(`${profile}/prefs.js`, `${header}user_pref("a.mine", 1);\n`)
          yield* session(
            profile,
            {},
            {
              running: Effect.gen(function*() {
                const userJs = yield* read(`${profile}/user.js`)
                assert.include(userJs, `user_pref("browser.startup.page", 0);`)
                assert.include(userJs, `user_pref("browser.startup.homepage", "about:blank");`)
              }),
              exiting: write(
                `${profile}/prefs.js`,
                `${header}user_pref("a.mine", 1);\nuser_pref("browser.startup.page", 0);\n` +
                  `user_pref("browser.startup.homepage", "about:blank");\n`
              )
            }
          )
          assert.strictEqual(yield* read(`${profile}/prefs.js`), `${header}user_pref("a.mine", 1);\n`)
          assert.deepStrictEqual(yield* fs.readDirectory(profile), ["prefs.js"])
        }).pipe(Effect.scoped))

      it.effect("recovers leftover startup page defaults from a killed launch before deciding what to write", () =>
        Effect.gen(function*() {
          const fs = yield* FileSystem.FileSystem
          const profile = yield* profileOf
          const before = `${header}user_pref("a.mine", 1);\n`
          const saved = `${before}user_pref("browser.startup.page", 0);\n` +
            `user_pref("browser.startup.homepage", "about:blank");\n`
          yield* write(`${profile}/prefs.js`, before)
          let left = ""
          yield* session(
            profile,
            {},
            {
              running: Effect.map(read(`${profile}/user.js`), (text) => {
                left = text ?? ""
              })
            }
          )
          // Simulate a killed launch leaving Strider's startup defaults in both user.js and prefs.js
          yield* write(`${profile}/prefs.js`, saved)
          yield* write(`${profile}/user.js`, left)
          yield* session(
            profile,
            {},
            {
              ready: true,
              running: Effect.gen(function*() {
                // Recovery restored prefs.js first, so the next launch still writes startupPagePrefs
                assert.strictEqual(yield* read(`${profile}/prefs.js`), before)
                const userJs = yield* read(`${profile}/user.js`)
                assert.include(userJs, `user_pref("browser.startup.page", 0);`)
                assert.include(userJs, `user_pref("browser.startup.homepage", "about:blank");`)
              }),
              exiting: write(`${profile}/prefs.js`, saved)
            }
          )
          assert.strictEqual(yield* read(`${profile}/prefs.js`), before)
          assert.deepStrictEqual(yield* fs.readDirectory(profile), ["prefs.js"])
        }).pipe(Effect.scoped))

      it.effect("closes when taking them back dies, and leaves its block", () =>
        Effect.gen(function*() {
          const fs = yield* FileSystem.FileSystem
          const profile = yield* profileOf
          yield* write(`${profile}/prefs.js`, `user_pref("a.overridden", 1);\n`)
          const error = yield* session(
            profile,
            { prefs: { "a.overridden": 2 } },
            { exiting: write(`${profile}/prefs.js`, `user_pref("a.overridden", 2);\n`) }
          ).pipe(Effect.provideService(FileSystem.FileSystem, { ...fs, rename: () => Effect.die("a defect") }))
          assert.strictEqual(error.reason._tag, "ProcessExited")
          assert.include(yield* read(`${profile}/user.js`), `user_pref("a.overridden", 2);`)
        }).pipe(Effect.scoped))
    }
  )
})

describe("WebKit launcher", () => {
  // Nothing here reaches a socket: a launch fails before it would open one
  const services = Layer.merge(
    NodeServices.layer,
    SocketConnector.layer(() => Effect.die(new Error("no socket in these tests")))
  )
  layer(services, { excludeTestServices: true })((it) => {
    it.effect("does not start a session on an occupied inspector port before its child reports the collision", () =>
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "strider-test-" })
        const executablePath = `${directory}/MiniBrowser`
        yield* fs.writeFileString(executablePath, "")
        yield* fs.chmod(executablePath, 0o755)
        const connections = new Map<number, Deferred.Deferred<void>>()
        let writes = 0
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function*() {
            assert(command._tag === "StandardCommand")
            const endpoint = command.options.env?.["WEBKIT_INSPECTOR_SERVER"]
            assert.isString(endpoint)
            const connected = yield* Deferred.make<void>()
            connections.set(Number(plain(endpoint!).split(":")[1]), connected)
            // The existing server accepts before the new child reports EADDRINUSE.
            const stderr = Stream.fromEffect(Deferred.await(connected)).pipe(
              Stream.map(() => new TextEncoder().encode(`Failed to start remote inspector server on ${endpoint}\n`)),
              Stream.concat(Stream.never)
            )
            return makeHandle({
              pid: ChildProcessSpawner.ProcessId(1),
              exitCode: Effect.never,
              isRunning: Effect.succeed(true),
              kill: () => Effect.void,
              stdin: Sink.drain,
              stdout: Stream.empty,
              stderr,
              all: stderr,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
              unref: Effect.succeed(Effect.void)
            })
          })
        )
        const write = () =>
          Effect.andThen(
            Effect.sync(() => writes++),
            Effect.fail(
              new Socket.SocketError({
                reason: new Socket.SocketWriteError({ cause: "The occupied server is not this child's inspector" })
              })
            )
          )
        const connector: SocketConnector.SocketConnector = {
          connect: ({ port }) =>
            Effect.sync(() => {
              const connected = connections.get(port)
              assert.isDefined(connected)
              Deferred.doneUnsafe(connected!, Effect.void)
              return { pull: Effect.never, upgrade: () => Effect.void, write, writeAll: write, close: Effect.void }
            })
        }
        // The new child has not bound any listener. In the unfixed launcher the successful connector still wins.
        const procfs: FileSystem.FileSystem = {
          ...fs,
          readFileString: (path, options) =>
            path === "/proc/1/net/tcp"
              ? Effect.succeed(
                "sl local_address rem_address st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode\n"
              )
              : fs.readFileString(path, options),
          readDirectory: (path, options) => path === "/proc/1/fd" ? Effect.succeed([]) : fs.readDirectory(path, options)
        }
        yield* WebKitAutomation.start({ executablePath, timeout: "50 millis" }).pipe(onPlatform("linux")).pipe(
          Effect.provideService(FileSystem.FileSystem, procfs),
          Effect.scoped,
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(SocketConnector.SocketConnector, connector),
          flipLaunch
        )
        assert.strictEqual(writes, 0, "must not send StartAutomationSession to another browser's inspector")
      }))

    interface OwnershipProgress {
      readonly failed: Deferred.Deferred<void>
      readonly connectionClosed: Deferred.Deferred<void>
      readonly events: ReadonlyArray<string>
      readonly reads: () => number
      readonly stops: () => number
    }

    const ownershipAttempt = Effect.fnUntraced(
      function*(
        mode:
          | "owned"
          | "replaced"
          | "unreadable"
          | "foreign"
          | "collision"
          | "unreadable-after"
          | "unreadable-collision"
          | "descriptors-denied-once",
        around: (
          start: Effect.Effect<Launch.LaunchError, WebKitAutomation.Group>,
          progress: OwnershipProgress
        ) => Effect.Effect<Launch.LaunchError, WebKitAutomation.Group> = (start) => start,
        onSpawn: () => void = () => {}
      ) {
        const fs = yield* FileSystem.FileSystem
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "strider-test-" })
        const executablePath = `${directory}/MiniBrowser`
        yield* fs.writeFileString(executablePath, "")
        const failed = yield* Deferred.make<void>()
        const connectionClosed = yield* Deferred.make<void>()
        const events: Array<string> = []
        let reads = 0
        let port = 0
        let inode = "12345"
        let spawned = 0
        let stopped = 0
        let connected = 0
        let closed = 0
        let writes = 0
        let listening = true
        let descriptorsReadBeforeListener = 0
        let inspected = yield* Deferred.make<void>()
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function*() {
            assert(command._tag === "StandardCommand")
            port = Number(plain(command.options.env!["WEBKIT_INSPECTOR_SERVER"]!).split(":")[1])
            spawned++
            onSpawn()
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                stopped++
              })
            )
            inspected = yield* Deferred.make<void>()
            const stderr = mode === "collision" || mode === "unreadable-collision"
              ? Stream.fromEffect(Deferred.await(mode === "collision" ? inspected : failed)).pipe(
                Stream.map(() =>
                  new TextEncoder().encode(`Failed to start remote inspector server on 127.0.0.1:${port}\n`)
                ),
                Stream.concat(Stream.never)
              )
              : Stream.never
            return makeHandle({
              pid: ChildProcessSpawner.ProcessId(9000001),
              exitCode: Effect.never,
              isRunning: Effect.succeed(true),
              kill: () => Effect.void,
              stdin: Sink.drain,
              stdout: Stream.empty,
              stderr,
              all: stderr,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
              unref: Effect.succeed(Effect.void)
            })
          })
        )
        const procfs: FileSystem.FileSystem = {
          ...fs,
          readFileString: (path, options) =>
            path === "/proc/9000001/net/tcp"
              ? Effect.suspend(() => {
                events.push("read")
                reads++
                if (
                  mode === "unreadable" || mode === "unreadable-collision" ||
                  (mode === "unreadable-after" && connected > 0)
                ) {
                  events.push("access-failed")
                  Deferred.doneUnsafe(failed, Effect.void)
                  return Effect.fail(PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "readFileString",
                    pathOrDescriptor: path
                  }))
                }
                // The first poll finds no listener on the port.
                listening = mode !== "descriptors-denied-once" || reads > 1
                if (!listening) {
                  return Effect.succeed(
                    "sl local_address rem_address st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode\n"
                  )
                }
                Deferred.doneUnsafe(inspected, Effect.void)
                return Effect.succeed(
                  `sl local_address rem_address st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode\n 0: 0100007F:${
                    port.toString(16).toUpperCase().padStart(4, "0")
                  } 00000000:0000 0A 0:0 00:0 0 1000 0 ${inode}\n`
                )
              })
              : fs.readFileString(path, options),
          readDirectory: (path, options) => {
            if (path !== "/proc/9000001/fd") return fs.readDirectory(path, options)
            // Simulates the first read after spawn being denied, which was never seen later.
            if (mode === "descriptors-denied-once" && !listening) {
              descriptorsReadBeforeListener++
              return Effect.fail(
                PlatformError.systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: "readDirectory",
                  pathOrDescriptor: path
                })
              )
            }
            return Effect.succeed(["7"])
          },
          readLink: (path) =>
            path === "/proc/9000001/fd/7"
              ? Effect.succeed(`socket:[${mode === "foreign" || mode === "collision" ? "99999" : inode}]`)
              : fs.readLink(path)
        }
        const connector: SocketConnector.SocketConnector = {
          connect: Effect.fnUntraced(function*() {
            connected++
            events.push("connect")
            if (mode === "replaced") inode = "54321"
            let isClosed = false
            const close = Effect.sync(() => {
              if (!isClosed) {
                isClosed = true
                closed++
                events.push("closed")
                Deferred.doneUnsafe(connectionClosed, Effect.void)
              }
            })
            yield* Effect.addFinalizer(() => close)
            const write = () =>
              Effect.andThen(
                Effect.sync(() => writes++),
                Effect.fail(
                  new Socket.SocketError({
                    reason: new Socket.SocketWriteError({ cause: "stop after the first safe write" })
                  })
                )
              )
            return { pull: Effect.never, upgrade: () => Effect.void, write, writeAll: write, close }
          })
        }
        const start = WebKitAutomation.start({
          executablePath,
          // The listener shows on the second poll, which the 100 ms polling interval puts after a short deadline.
          timeout: mode === "descriptors-denied-once" ? "2 seconds" : "50 millis"
        }).pipe(onPlatform("linux"))
          .pipe(
            Effect.scoped,
            Effect.provideService(FileSystem.FileSystem, procfs),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provideService(SocketConnector.SocketConnector, connector),
            flipLaunch
          )
        const error = yield* around(start, {
          failed,
          connectionClosed,
          events,
          reads: () => reads,
          stops: () => stopped
        })
        return { error, spawned, stopped, connected, closed, writes, descriptorsReadBeforeListener }
      }
    )

    for (
      const [mode, stages] of [
        ["unreadable", ["spawned"]],
        ["unreadable-after", ["spawned", "listener verified", "connected"]],
        ["owned", ["spawned", "listener verified", "connected", "inspector established"]]
      ] as const
    ) {
      it.effect(`reports completed startup stages and times for ${mode} without changing cleanup`, () =>
        Effect.gen(function*() {
          const result = yield* ownershipAttempt(mode)
          const message = result.error.message
          assert.include(message, "WebKit startup (port ")
          const reached = Array.from(
            message.matchAll(/(spawned|listener verified|connected|inspector established) at ([0-9.]+)ms/g)
          )
          assert.deepStrictEqual(reached.map((match) => match[1]), [...stages])
          const times = reached.map((match) => Number(match[2]))
          assert(times.every((time, index) => time >= 0 && (index === 0 || time >= times[index - 1]!)))
          assert.strictEqual(result.stopped, 1)
          assert.strictEqual(result.closed, result.connected)
          assert(result.error.reason._tag === "ConnectionFailed")
          assert.include(
            result.error.reason.hint,
            mode === "owned" ? "The connection was lost" : "Cannot read Linux procfs"
          )
        }))
    }

    it.effect("writes only after the same spawned PID holds the listener across connecting", () =>
      Effect.gen(function*() {
        const result = yield* ownershipAttempt("owned")
        assert.strictEqual(result.writes, 1)
        assert.strictEqual(result.connected, 1)
        assert.strictEqual(result.closed, 1)
        assert.strictEqual(result.stopped, 1)
      }))

    it.effect("doesn't read the spawned process's descriptors until a listener exists", () =>
      Effect.gen(function*() {
        const result = yield* ownershipAttempt("descriptors-denied-once")
        assert.strictEqual(result.descriptorsReadBeforeListener, 0)
        assert.strictEqual(result.writes, 1)
        assert.strictEqual(result.connected, 1)
        assert.strictEqual(result.stopped, 1)
      }))

    it.effect("refuses a replacement listener and closes its connection without writing", () =>
      Effect.gen(function*() {
        const result = yield* ownershipAttempt("replaced")
        assert.strictEqual(result.writes, 0)
        assert.strictEqual(result.connected, 1)
        assert.strictEqual(result.closed, 1)
        assert.strictEqual(result.stopped, 1)
        assert(result.error.reason._tag === "ConnectionFailed")
        assert.include(result.error.reason.hint, "same inspector listener")
        assert.include(result.error.reason.hint, "WebKit.layerAttach")
      }))

    it.effect("refuses unreadable procfs with attach guidance before connecting", () =>
      Effect.gen(function*() {
        const result = yield* ownershipAttempt("unreadable")
        assert.strictEqual(result.connected, 0)
        assert.strictEqual(result.stopped, 1)
        assert(result.error.reason._tag === "ConnectionFailed")
        assert.include(result.error.reason.hint, "Cannot read Linux procfs")
        assert.include(result.error.reason.hint, "WebKit.layerAttach")
      }))

    it.effect("closes a connection when the second procfs check fails", () =>
      Effect.gen(function*() {
        const result = yield* ownershipAttempt("unreadable-after")
        assert.strictEqual(result.writes, 0)
        assert.strictEqual(result.connected, 1)
        assert.strictEqual(result.closed, 1)
        assert.strictEqual(result.stopped, 1)
        assert(result.error.reason._tag === "ConnectionFailed")
        assert.include(result.error.reason.hint, "Cannot read Linux procfs")
      }))

    for (const mode of ["unreadable", "unreadable-after", "unreadable-collision"] as const) {
      for (const [elapsed, remaining] of [[20, 30], [50, 0], [75, 0]] as const) {
        it.effect(`waits on the original deadline after ${mode} procfs with ${elapsed}ms elapsed, with cleanup before waiting`, () =>
          Effect.gen(function*() {
            const expire = yield* Deferred.make<void>()
            const armed = yield* Deferred.make<void>()
            const sleeps: Array<number> = []
            let millis = 0
            const descriptor = Object.getOwnPropertyDescriptor(BrowserClock.live, "sleep")!
            const result = yield* Effect.acquireUseRelease(
              Effect.sync(() => {
                const now = vi.spyOn(performance, "now")
                const restore = () => {
                  Object.defineProperty(BrowserClock.live, "sleep", descriptor)
                  now.mockRestore()
                }
                try {
                  // Both deadline creation and live.now read this same advancing clock.
                  now.mockImplementation(() => millis)
                  Object.defineProperty(BrowserClock.live, "sleep", {
                    ...descriptor,
                    value: (millis: number) => {
                      sleeps.push(millis)
                      Deferred.doneUnsafe(armed, Effect.void)
                      return Deferred.await(expire)
                    }
                  })
                  return restore
                } catch (error) {
                  restore()
                  throw error
                }
              }),
              () =>
                ownershipAttempt(
                  mode,
                  Effect.fnUntraced(
                    function*(
                      start: Effect.Effect<Launch.LaunchError, WebKitAutomation.Group>,
                      progress: OwnershipProgress
                    ) {
                      const fiber = yield* Effect.forkChild(start)
                      yield* Deferred.await(progress.failed)
                      if (mode === "unreadable-after") yield* Deferred.await(progress.connectionClosed)
                      yield* Deferred.await(armed)
                      // Longer than the 100 ms readiness poll, so a resumed ownership attempt would show in `reads`.
                      const finished = yield* Fiber.await(fiber).pipe(Effect.timeoutOption("250 millis"))
                      assert.isTrue(Option.isNone(finished), "the controlled launch deadline has not expired")
                      assert.strictEqual(
                        progress.stops(),
                        0,
                        "the child remains available for exit observation until the deadline"
                      )
                      assert.strictEqual(sleeps.length, 1, "no timer or budget is restarted after the error")
                      assert.deepStrictEqual(
                        sleeps,
                        [remaining],
                        "only the original deadline's remaining budget is used"
                      )
                      assert.strictEqual(progress.reads(), mode === "unreadable-after" ? 2 : 1)
                      assert.deepStrictEqual(
                        progress.events,
                        mode !== "unreadable-after"
                          ? ["read", "access-failed"]
                          : ["read", "connect", "read", "access-failed", "closed"]
                      )
                      yield* Deferred.succeed(expire, undefined)
                      return yield* Fiber.join(fiber)
                    }
                  ),
                  // Spawning occurs after the original deadline is created and before the ownership race.
                  () => {
                    millis = elapsed
                  }
                ),
              (restore) => Effect.sync(restore)
            )
            assert(result.error.reason._tag === "ConnectionFailed")
            assert.strictEqual(result.error.reason.stage, "refused")
            assert.include(
              result.error.reason.hint,
              "PermissionDenied: FileSystem.readFileString (/proc/9000001/net/tcp)"
            )
            assert.include(result.error.reason.hint, "WebKit.layerAttach")
            assert.strictEqual(result.spawned, 1)
            assert.strictEqual(result.stopped, 1)
            assert.strictEqual(result.writes, 0)
          }))
      }
    }

    it.effect("refuses a listener not held by the spawned PID without looking for descendants", () =>
      Effect.gen(function*() {
        const result = yield* ownershipAttempt("foreign")
        assert.strictEqual(result.connected, 0)
        assert.strictEqual(result.stopped, 1)
        assert(result.error.reason._tag === "ConnectionFailed")
        assert.include(result.error.reason.hint, "fork-only wrappers")
        assert.include(result.error.reason.hint, "WebKit.layerAttach")
      }))

    it.effect("cleans up each of the existing five collision attempts without connecting", () =>
      Effect.gen(function*() {
        const result = yield* ownershipAttempt("collision")
        assert.strictEqual(result.spawned, 5)
        assert.strictEqual(result.stopped, 5)
        assert.strictEqual(result.connected, 0)
        assert.strictEqual(result.writes, 0)
        assert(result.error.reason._tag === "ConnectionFailed")
        assert.include(result.error.reason.hint, "Five ports")
      }))

    /** A fake MiniBrowser whose ownership each spawn's behavior decides, and what the launch did to it. */
    const scriptedLaunch = Effect.fnUntraced(function*(
      behavior: (spawn: number) => {
        readonly held: boolean
        readonly silentSession?: boolean | undefined
        readonly completeHandshake?: boolean | undefined
        /** Each of the completed handshake's replies comes this long after its command. */
        readonly replyAfterMillis?: number | undefined
        /** Which command the browser leaves unanswered, claiming the first window or hiding the anchor. */
        readonly unanswered?: "claim" | "hide" | undefined
        readonly closeHandshake?:
          | "before session reply"
          | "before automation target"
          | "before anchor announcement"
          | undefined
        readonly foreign?: boolean | undefined
        readonly collides?: boolean | undefined
        readonly vanishes?: boolean | undefined
        readonly vanishesAfterConnect?: boolean | undefined
        readonly exitsBeforePolling?: boolean | undefined
        /** Procfs already lost the child, but Node hasn't reported its exit yet. */
        readonly vanishesBeforeExitEvent?: boolean | undefined
        /** Its stderr ended, as a child's does when it exits, but Node hasn't reported its exit yet. */
        readonly stderrEndsBeforeExitEvent?: boolean | undefined
        readonly stderrClosesAlive?: boolean | undefined
        /** An exiting child's descriptors are denied before Node reports its exit, as seen on a real child. */
        readonly fdDeniedBeforeExitEvent?: boolean | undefined
        readonly losesListenerAfterConnect?: boolean | undefined
        readonly missingProcfsAlive?: boolean | undefined
        readonly vanishesAfterConnectBeforeExitEvent?: boolean | undefined
      },
      connect: Effect.Effect<void, never, Scope.Scope> = Effect.void,
      timeout = "200 millis",
      around: <A, E, R>(
        start: Effect.Effect<A, E, R>
      ) => Effect.Effect<unknown, E | Browser.BrowserError | Deadline.Timeout, R> = (
        start
      ) => start
    ) {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "strider-test-" })
      const executablePath = `${directory}/MiniBrowser`
      yield* fs.writeFileString(executablePath, "")
      const ports: Array<number> = []
      const stopped: Array<number> = []
      const connected: Array<number> = []
      const closed: Array<number> = []
      const written: Array<number> = []
      const setupTargets: Array<bigint> = []
      const base = 9100000
      const gone = new Set<number>()
      const stderrClosed = yield* Deferred.make<void>()
      const exitEvents = new Map<number, Deferred.Deferred<ChildProcessSpawner.ExitCode>>()
      const reportExitSoon = (spawn: number) => {
        setTimeout(() => {
          gone.add(spawn)
          Deferred.doneUnsafe(exitEvents.get(spawn)!, Effect.succeed(ChildProcessSpawner.ExitCode(1)))
        }, 20)
      }
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function*() {
          assert(command._tag === "StandardCommand")
          const port = Number(plain(command.options.env!["WEBKIT_INSPECTOR_SERVER"]!).split(":")[1])
          const spawn = ports.push(port) - 1
          yield* Effect.addFinalizer(() => Effect.sync(() => stopped.push(spawn)))
          const line = new TextEncoder().encode(`Failed to start remote inspector server on 127.0.0.1:${port}\n`)
          const exits = behavior(spawn).vanishes === true || behavior(spawn).vanishesAfterConnect === true ||
            behavior(spawn).exitsBeforePolling === true
          if (behavior(spawn).exitsBeforePolling === true) gone.add(spawn)
          const failed = new TextEncoder().encode("MiniBrowser startup failed\n")
          const exitEvent = yield* Deferred.make<ChildProcessSpawner.ExitCode>()
          exitEvents.set(spawn, exitEvent)
          if (behavior(spawn).stderrEndsBeforeExitEvent === true) reportExitSoon(spawn)
          const stderr = behavior(spawn).collides === true
            ? Stream.concat(Stream.make(line), Stream.never)
            : behavior(spawn).stderrClosesAlive === true
            ? Stream.make(new TextEncoder().encode("stderr is closing, but the child is alive\n")).pipe(
              Stream.ensuring(Deferred.succeed(stderrClosed, undefined))
            )
            : behavior(spawn).stderrEndsBeforeExitEvent === true
            ? Stream.make(failed)
            : behavior(spawn).fdDeniedBeforeExitEvent === true || behavior(spawn).vanishesBeforeExitEvent === true ||
                behavior(spawn).vanishesAfterConnectBeforeExitEvent === true
            ? Stream.concat(Stream.make(failed), Stream.never)
            : exits
            ? Stream.concat(Stream.make(new TextEncoder().encode("MiniBrowser startup failed\n")), Stream.never)
            : Stream.never
          return makeHandle({
            pid: ChildProcessSpawner.ProcessId(base + spawn),
            exitCode: exits
              ? Effect.succeed(ChildProcessSpawner.ExitCode(1))
              : Deferred.await(exitEvent),
            isRunning: Effect.sync(() => !gone.has(spawn)),
            kill: () => Effect.void,
            stdin: Sink.drain,
            stdout: Stream.empty,
            stderr,
            all: stderr,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
            unref: Effect.succeed(Effect.void)
          })
        })
      )
      const row = (port: number, inode: string) =>
        `0: 0100007F:${port.toString(16).toUpperCase().padStart(4, "0")} 00000000:0000 0A 0:0 00:0 0 1000 0 ${inode}\n`
      const spawnOf = (path: string) => {
        const pid = /^\/proc\/(\d+)\//.exec(path)?.[1]
        return pid === undefined ? undefined : Number(pid) - base
      }
      const procfs: FileSystem.FileSystem = {
        ...fs,
        readFileString: (path, options) => {
          const spawn = spawnOf(path)
          if (spawn === undefined) return fs.readFileString(path, options)
          if (behavior(spawn).missingProcfsAlive === true) return fs.readFileString(`${directory}/missing-procfs`)
          if (
            behavior(spawn).vanishes === true ||
            (behavior(spawn).vanishesAfterConnect === true && connected.includes(ports[spawn]!))
          ) {
            gone.add(spawn)
            return fs.readFileString(`${directory}/gone`)
          }
          if (
            behavior(spawn).vanishesBeforeExitEvent === true ||
            (behavior(spawn).vanishesAfterConnectBeforeExitEvent === true && connected.includes(ports[spawn]!))
          ) {
            return fs.readFileString(`${directory}/gone`).pipe(
              Effect.tapError(() => Effect.sync(() => reportExitSoon(spawn)))
            )
          }
          const { foreign, held } = behavior(spawn)
          const table = "sl local_address rem_address st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode\n"
            + (held && !(behavior(spawn).losesListenerAfterConnect === true && connected.includes(ports[spawn]!))
              ? row(ports[spawn]!, `${1000 + spawn}`) :
              foreign === true
              ? row(ports[spawn]!, "777")
              : "")
          return behavior(spawn).stderrClosesAlive === true
            ? Deferred.await(stderrClosed).pipe(Effect.andThen(Effect.yieldNow), Effect.as(table))
            : Effect.succeed(table)
        },
        readDirectory: (path, options) => {
          const spawn = spawnOf(path)
          if (spawn === undefined) return fs.readDirectory(path, options)
          if (behavior(spawn).fdDeniedBeforeExitEvent !== true) return Effect.succeed(["7"])
          reportExitSoon(spawn)
          return Effect.fail(
            PlatformError.systemError({
              _tag: "PermissionDenied",
              module: "FileSystem",
              method: "readDirectory",
              pathOrDescriptor: path
            })
          )
        },
        readLink: (path) => {
          const spawn = spawnOf(path)
          return spawn === undefined ? fs.readLink(path) : Effect.succeed(`socket:[${1000 + spawn}]`)
        }
      }
      const connector: SocketConnector.SocketConnector = {
        connect: Effect.fnUntraced(function*({ port }) {
          connected.push(port)
          yield* Effect.addFinalizer(() => Effect.sync(() => closed.push(port)))
          yield* connect
          const spawnBehavior = behavior(ports.lastIndexOf(port))
          const handshake = spawnBehavior.completeHandshake === true ? "complete" : spawnBehavior.closeHandshake
          if (handshake !== undefined) {
            const sent = yield* Deferred.make<void>()
            const commands = [
              yield* Deferred.make<number>(),
              yield* Deferred.make<number>(),
              yield* Deferred.make<number>(),
              yield* Deferred.make<number>()
            ]
            // The session's contexts before the first window is claimed, then the two windows the launch takes,
            // and hiding the anchor window once it is announced.
            const methods = [
              "Automation.getBrowsingContexts",
              "Automation.createBrowsingContext",
              "Automation.createBrowsingContext",
              "Automation.hideWindowOfBrowsingContext"
            ]
            const results = [
              {
                contexts: [{
                  handle: "window-2",
                  active: false,
                  url: "",
                  windowSize: { width: 1024, height: 768 },
                  windowOrigin: { x: 0, y: 0 }
                }]
              },
              { handle: "window-2", presentation: "Window" },
              { handle: "window-3", presentation: "Window" },
              {}
            ]
            let command = 0
            let read = 0
            const frame = (label: string, type: string, values: GVariant.Value) => {
              const name = new TextEncoder().encode(`${label}\0`)
              const parameters = GVariant.encode(type, values)
              const bytes = new Uint8Array(5 + name.length + parameters.length)
              new DataView(bytes.buffer).setUint32(0, name.length + parameters.length, false)
              bytes[4] = 1
              bytes.set(name, 5)
              bytes.set(parameters, 5 + name.length)
              return [bytes] as const
            }
            const pull = Deferred.await(sent).pipe(Effect.andThen(Effect.suspend(() => {
              const step = read++
              if (handshake !== "before session reply" && step === 0) {
                return Effect.succeed(frame("DidStartAutomationSession", "(ss)", ["MiniBrowser", "2.54.1"]))
              }
              if (handshake === "before anchor announcement" || handshake === "complete") {
                if (step === 1) {
                  return Effect.succeed(frame("SetTargetList", "(ta(tsssb))", [
                    1n,
                    [[1n, "Automation", "", "", false], [2n, "WebPage", "", "", false]]
                  ]))
                }
                if (step === 3 && spawnBehavior.unanswered === "claim") return Effect.never
                if (step >= 2 && step <= 4) {
                  return Deferred.await(commands[step - 2]!).pipe(
                    Effect.delay(spawnBehavior.replyAfterMillis ?? 0),
                    Effect.map((id) =>
                      frame("SendMessageToFrontend", "(tts)", [
                        1n,
                        1n,
                        JSON.stringify({ id, result: results[step - 2] })
                      ])
                    )
                  )
                }
              }
              if (handshake === "complete") {
                if (step === 5) {
                  return Effect.succeed(frame("SetTargetList", "(ta(tsssb))", [
                    1n,
                    [
                      [1n, "Automation", "", "", false],
                      [2n, "WebPage", "", "", false],
                      [3n, "WebPage", "", "", false]
                    ]
                  ]))
                }
                if (step === 6) {
                  if (spawnBehavior.unanswered === "hide") return Effect.never
                  return Deferred.await(commands[3]!).pipe(
                    Effect.delay(spawnBehavior.replyAfterMillis ?? 0),
                    Effect.map((id) =>
                      frame("SendMessageToFrontend", "(tts)", [
                        1n,
                        1n,
                        JSON.stringify({ id, result: results[3] })
                      ])
                    )
                  )
                }
                return Effect.never
              }
              return Effect.fail(
                new Socket.SocketError({
                  reason: new Socket.SocketReadError({ cause: "controlled handshake closure" })
                })
              )
            })))
            const write = (bytes: string | Socket.CloseEvent | Uint8Array) =>
              Effect.sync(() => {
                assert(bytes instanceof Uint8Array)
                written.push(port)
                Deferred.doneUnsafe(sent, Effect.void)
                const nul = bytes.indexOf(0, 5)
                const name = new TextDecoder().decode(bytes.subarray(5, nul))
                if (name === "Setup") {
                  const [, target] = GVariant.decode("(tt)", bytes.subarray(nul + 1), true) as ReadonlyArray<
                    GVariant.Value
                  >
                  assert(typeof target === "bigint")
                  setupTargets.push(target)
                } else if (name === "SendMessageToBackend") {
                  const values = GVariant.decode("(tts)", bytes.subarray(nul + 1), true) as ReadonlyArray<
                    GVariant.Value
                  >
                  const message = JSON.parse(values[2] as string)
                  assert.strictEqual(message.method, methods[command])
                  Deferred.doneUnsafe(commands[command++]!, Effect.succeed(message.id))
                }
              })
            return {
              pull,
              upgrade: () => Effect.void,
              write,
              writeAll: (chunks) => Effect.forEach(chunks, write, { discard: true }),
              close: Effect.void
            }
          }
          const write = () =>
            Effect.andThen(
              Effect.sync(() => written.push(port)),
              spawnBehavior.silentSession === true ? Effect.void : Effect.fail(
                new Socket.SocketError({
                  reason: new Socket.SocketWriteError({ cause: "stop after the first write" })
                })
              )
            )
          // A listener that accepts and never answers: it only ever reads what it is sent.
          return { pull: Effect.never, upgrade: () => Effect.void, write, writeAll: write, close: Effect.void }
        })
      }
      let stoppedOnSuccess: ReadonlyArray<number> | undefined
      const exit = yield* around(
        WebKitAutomation.start({ executablePath, timeout }).pipe(
          onPlatform("linux"),
          Effect.tap(() =>
            Effect.sync(() => {
              stoppedOnSuccess = [...stopped]
            })
          )
        )
      ).pipe(
        Effect.scoped,
        Effect.provideService(FileSystem.FileSystem, procfs),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(SocketConnector.SocketConnector, connector),
        Effect.exit
      )
      return { exit, ports, stopped, stoppedOnSuccess, connected, closed, written, setupTargets }
    })

    /** A launch as `Browser.launch` runs it, under a command timeout shorter than the fake browser takes to reply. */
    const asLaunch = (deadline: "5 seconds" | "300 millis") => <A, E, R>(start: Effect.Effect<A, E, R>) =>
      Effect.flatMap(Operation.record, (record) => Launch.bound(record, start)).pipe(
        Operation.named("Browser.launch"),
        Deadline.within(deadline),
        Protocol.withCommandTimeout("5 millis"),
        Effect.catchTag("InvalidInput", Effect.die)
      )

    it.effect("waits for a session reply past the command timeout, until the launch's deadline", () =>
      Effect.gen(function*() {
        const result = yield* scriptedLaunch(
          () => ({ held: true, completeHandshake: true, replyAfterMillis: 30 }),
          undefined,
          "5 seconds",
          asLaunch("5 seconds")
        )
        assert(Exit.isSuccess(result.exit), inspect(result.exit))
      }))

    it.effect("fails with the launch's Timeout, naming the command its browser never answered", () =>
      Effect.gen(function*() {
        const result = yield* scriptedLaunch(
          () => ({ held: true, completeHandshake: true, unanswered: "claim" }),
          undefined,
          "5 seconds",
          asLaunch("300 millis")
        )
        assertUnanswered(result.exit, "Automation.createBrowsingContext")
      }))

    // Without `Launch.bound`, whose timer can end the launch before it goes on past the ignored command
    it.effect("times out when hiding the anchor uses up the launch deadline", () =>
      Effect.gen(function*() {
        const result = yield* scriptedLaunch(
          () => ({ held: true, completeHandshake: true, unanswered: "hide" }),
          undefined,
          "5 seconds",
          (start) =>
            start.pipe(
              Operation.named("Browser.launch"),
              Deadline.within("300 millis"),
              Protocol.withCommandTimeout("5 millis"),
              Effect.catchTag("InvalidInput", Effect.die)
            )
        )
        assertUnanswered(result.exit, "Automation.hideWindowOfBrowsingContext")
      }))

    for (const stage of ["before session reply", "before automation target", "before anchor announcement"] as const) {
      it.effect(`reports socket loss ${stage} instead of waiting for the startup deadline`, () =>
        Effect.gen(function*() {
          // The live startup deadline is ten seconds; the independent one-second bound must win
          // if loss is only reported at that deadline.
          const result = yield* scriptedLaunch(
            () => ({ held: true, closeHandshake: stage }),
            Effect.void,
            "10 seconds"
          ).pipe(Effect.timeout("1 second"))
          assert.strictEqual(result.ports.length, 1)
          assert.strictEqual(result.written.length, stage === "before anchor announcement" ? 6 : 1)
          assert.deepStrictEqual(result.closed, result.ports)
          assert.deepStrictEqual(result.stopped, [0])
          assert(result.exit._tag === "Failure")
          const error = Option.getOrThrow(launchErrorOf(result.exit))
          assert(error.reason._tag === "ConnectionFailed")
          assert.include(error.reason.hint, "An error occurred during Read")
        }))
    }

    it.effect("writes nothing to a silent foreign listener, and starts owned on the next port its collision picks", () =>
      Effect.gen(function*() {
        const result = yield* scriptedLaunch((spawn) =>
          spawn === 0 ? { held: false, foreign: true, collides: true } : { held: true }
        )
        assert.strictEqual(result.ports.length, 2)
        assert.notStrictEqual(result.ports[0], result.ports[1])
        assert.deepStrictEqual(result.connected, [result.ports[1]])
        assert.deepStrictEqual(result.written, [result.ports[1]])
        assert.include(result.stopped, 0)
      }).pipe(Random.withSeed("port-in-use")))

    it.effect("succeeds on the fifth owned attempt after four foreign-listener collisions", () =>
      Effect.gen(function*() {
        const result = yield* scriptedLaunch((spawn) =>
          spawn < 4
            ? { held: false, foreign: true, collides: true }
            : { held: true, completeHandshake: true }
        )
        assert.isTrue(Exit.isSuccess(result.exit))
        assert.strictEqual(result.ports.length, 5)
        assert.strictEqual(new Set(result.ports).size, 5)
        const fifth = result.ports[4]!
        assert.deepStrictEqual(result.connected, [fifth])
        assert.strictEqual(result.written.length, 8)
        assert.deepStrictEqual(result.setupTargets, [1n, 2n, 3n], "Automation, first tab, and anchor")
        assert.isTrue(result.written.every((port) => port === fifth))
        assert.deepStrictEqual(result.stoppedOnSuccess, [0, 1, 2, 3])
        assert.deepStrictEqual(result.stopped, [0, 1, 2, 3, 4])
        assert.deepStrictEqual(result.closed, [fifth])
      }).pipe(Random.withSeed("port-in-use")))

    it.effect("reports only the last port attempt after a collision", () =>
      Effect.gen(function*() {
        const result = yield* scriptedLaunch((spawn) =>
          spawn === 0 ? { held: false, foreign: true, collides: true } : { held: false }
        )
        assert.strictEqual(result.ports.length, 2)
        assert(result.exit._tag === "Failure")
        const error = Option.getOrThrow(launchErrorOf(result.exit))
        assert.include(error.message, `WebKit startup (port ${result.ports[1]}, PID 9100001;`)
        assert.strictEqual(Array.from(error.message.matchAll(/spawned at/g)).length, 1)
        assert.notInclude(error.message, "listener verified at")
        assert.deepStrictEqual(result.connected, [])
        assert.deepStrictEqual(result.stopped, [0, 1])
      }).pipe(Random.withSeed("port-in-use")))

    it.effect("closes the connection and stops the child when the deadline interrupts a connection in progress", () =>
      Effect.gen(function*() {
        const result = yield* scriptedLaunch(() => ({ held: true }), Effect.never, "50 millis")
        assert.strictEqual(result.connected.length, 1)
        assert.deepStrictEqual(result.closed, result.connected)
        assert.deepStrictEqual(result.stopped, [0])
        assert.strictEqual(result.written.length, 0)
      }))

    // The historical failure: the page's operation deadline, not the launcher's, interrupted a startup whose listener
    // never appeared. Its Timeout is the only error the caller sees, so it has to name the stage startup reached.
    it.effect("names the reached startup stage when the calling operation's deadline interrupts startup", () =>
      Effect.gen(function*() {
        const result = yield* scriptedLaunch(
          () => ({ held: false }),
          Effect.void,
          "10 seconds",
          (start) =>
            Effect.flatMap(Operation.record, (record) => record.bound(start)).pipe(
              Operation.named("Browser.newPage"),
              Deadline.within("100 millis"),
              Effect.exit
            )
        )
        assert(result.exit._tag === "Success")
        const inner = result.exit.value as Exit.Exit<unknown, unknown>
        assert(inner._tag === "Failure")
        const timeout = Option.getOrThrow(Exit.findErrorOption(inner))
        assert(Deadline.isTimeout(timeout), String(timeout))
        assert.deepStrictEqual(result.stopped, [0])
        assert.match(JSON.stringify({ hint: timeout.hint, last: timeout.last, history: timeout.history }), /spawned/)
      }))

    // A failed test's log shows its error as Node inspects it, at the default depth; the failure traces hold
    // protocol and process records, not the error. A stage only that inspection collapses names nothing.
    it.effect("names the reached startup stage, PID and port in the timeout as a failed test's log prints it", () =>
      Effect.gen(function*() {
        const result = yield* scriptedLaunch(
          () => ({ held: false }),
          Effect.void,
          "10 seconds",
          (start) =>
            Effect.flatMap(Operation.record, (record) => record.bound(start)).pipe(
              Operation.named("Browser.newPage"),
              Deadline.within("100 millis"),
              Effect.exit
            )
        )
        assert(result.exit._tag === "Success")
        const inner = result.exit.value as Exit.Exit<unknown, unknown>
        assert(inner._tag === "Failure")
        const timeout = Option.getOrThrow(Exit.findErrorOption(inner))
        assert(Deadline.isTimeout(timeout), String(timeout))
        const printed = inspect(timeout)
        assert.include(printed, "spawned")
        assert.include(printed, "9100000")
        assert.include(printed, String(result.ports[0]))
      }))

    const startupObservation = (value: unknown) => {
      assert(typeof value === "string")
      const match =
        /^WebKit startup (spawned|listener verified|connected|inspector established): attempt (\d+), port (\d+), PID (\d+), (\d+\.\d{3})ms$/
          .exec(value)
      assert(match !== null, value)
      return {
        stage: match[1],
        attempt: Number(match[2]),
        port: Number(match[3]),
        pid: Number(match[4]),
        elapsedMillis: Number(match[5])
      }
    }

    for (
      const [held, pendingConnect, stages] of [
        [false, false, ["spawned"]],
        [true, true, ["spawned", "listener verified"]],
        [true, false, ["spawned", "listener verified", "connected", "inspector established"]]
      ] as const
    ) {
      it.effect(`carries ${stages.at(-1)} through detached bounded creation into the calling timeout`, () =>
        Effect.gen(function*() {
          const result = yield* scriptedLaunch(
            () => ({ held, silentSession: true }),
            pendingConnect ? Effect.never : Effect.void,
            "300 millis",
            (start) =>
              Effect.gen(function*() {
                const finished = yield* Deferred.make<void>()
                let caller: Operation.Record | undefined
                let detached: Operation.Record | undefined
                const adapter = BoundedAdapter.make({
                  createUserContext: Effect.fnUntraced(function*() {
                    detached = Option.getOrUndefined(yield* Operation.current)
                    return yield* start.pipe(Effect.scoped, Effect.as("created" as UserContext.Id))
                  }, Effect.ensuring(Deferred.succeed(finished, undefined))),
                  removeUserContext: () => Effect.die("A failed creation must not release a context that doesn't exist")
                } as unknown as Adapter.AdapterConnection)
                const exit = yield* Effect.gen(function*() {
                  caller = yield* Operation.record
                  return yield* adapter.createUserContext({ proxy: Option.none(), acceptInsecureCerts: false })
                }).pipe(Operation.named("Browser.newPage"), Deadline.within("100 millis"), Effect.exit)
                // The detached creation keeps its original launch deadline and owns cleanup after the caller leaves.
                const endedWithCaller = yield* Deferred.isDone(finished)
                yield* Deferred.await(finished)
                assert.isFalse(endedWithCaller)
                assert.strictEqual(detached, caller)
                assert(exit._tag === "Failure")
                const timeout = Option.getOrThrow(Exit.findErrorOption(exit))
                assert(Deadline.isTimeout(timeout))
                assert.strictEqual(timeout.phase, "dispatchedUnconfirmed")
                assert.strictEqual(timeout.diagnostics.operationId, caller!.id)
                assert.deepStrictEqual(timeout.diagnostics.dispatch, { _tag: "MayHaveBeenSent" })
                const observations = timeout.history.map(({ value }) => startupObservation(value))
                assert.deepStrictEqual(observations.map((value) => value.stage), [...stages])
                for (const [index, value] of observations.entries()) {
                  assert.strictEqual(value.pid, 9100000)
                  assert.strictEqual(value.attempt, 1)
                  assert.isTrue(value.port >= 49152 && value.port <= 65535)
                  assert.isTrue(value.elapsedMillis >= 0)
                  if (index > 0) assert.isTrue(value.elapsedMillis >= observations[index - 1]!.elapsedMillis)
                }
                assert.deepStrictEqual(Option.getOrThrow(timeout.last), timeout.history.at(-1))
                return timeout
              })
          )
          yield* result.exit
          assert.deepStrictEqual(result.stopped, [0])
          assert.deepStrictEqual(result.closed, result.connected)
        }))
    }

    it.effect("keeps startup observations attributed to their own port attempt after a collision", () =>
      Effect.gen(function*() {
        const result = yield* scriptedLaunch(
          (spawn) => spawn === 0 ? { held: false, foreign: true, collides: true } : { held: false },
          Effect.void,
          "10 seconds",
          (start) =>
            Effect.flatMap(Operation.record, (record) => record.bound(start)).pipe(
              Operation.named("Browser.newPage"),
              Deadline.within("100 millis"),
              Effect.exit
            )
        )
        assert(result.exit._tag === "Success")
        const exit = result.exit.value as Exit.Exit<unknown, unknown>
        assert(exit._tag === "Failure")
        const timeout = Option.getOrThrow(Exit.findErrorOption(exit))
        assert(Deadline.isTimeout(timeout))
        assert.strictEqual(result.ports.length, 2)
        assert.deepStrictEqual(
          timeout.history.map(({ value }) => {
            const stage = startupObservation(value)
            return { stage: stage.stage, port: stage.port, pid: stage.pid, attempt: stage.attempt }
          }),
          result.ports.map((port, index) => ({ stage: "spawned", port, pid: 9100000 + index, attempt: index + 1 }))
        )
        assert.deepStrictEqual(Option.getOrThrow(timeout.last), timeout.history.at(-1))
        assert.deepStrictEqual(result.stopped, [0, 1])
      }).pipe(Random.withSeed("port-in-use")))

    it.effect("reports a child that exits while being polled as its exit, not as unreadable procfs", () =>
      Effect.gen(function*() {
        const result = yield* scriptedLaunch(() => ({ held: false, vanishes: true }))
        assert(result.exit._tag === "Failure")
        const error = Option.getOrThrow(launchErrorOf(result.exit))
        assert.strictEqual(error.reason._tag, "ProcessExited", "the child is gone: procfs isn't what's wrong")
        assert(error.reason._tag === "ProcessExited")
        assert.deepStrictEqual(error.reason.code, Option.some(1))
        assert.strictEqual(error.reason.stderrTail, "MiniBrowser startup failed\n")
        assert.include(error.message, "spawned at")
        assert.include(error.reason.hint, "exec MiniBrowser")
        assert.include(error.reason.hint, "WebKit.layerAttach")
        assert.deepStrictEqual(result.connected, [])
        assert.deepStrictEqual(result.stopped, [0])
      }))

    it.effect("preserves exit code and stderr when the child disappears during the second ownership check", () =>
      Effect.gen(function*() {
        const result = yield* scriptedLaunch(() => ({ held: true, vanishesAfterConnect: true }))
        assert(result.exit._tag === "Failure")
        const error = Option.getOrThrow(launchErrorOf(result.exit))
        assert(error.reason._tag === "ProcessExited")
        assert.deepStrictEqual(error.reason.code, Option.some(1))
        assert.strictEqual(error.reason.stderrTail, "MiniBrowser startup failed\n")
        assert.include(error.message, "spawned at")
        assert.include(error.reason.hint, "exec MiniBrowser")
        assert.include(error.reason.hint, "WebKit.layerAttach")
        assert.strictEqual(result.connected.length, 1)
        assert.deepStrictEqual(result.closed, result.connected)
        assert.deepStrictEqual(result.written, [])
        assert.deepStrictEqual(result.stopped, [0])
      }))

    // Seen on real children in 150 launches each: stderr ending first 147 times, procfs going first 1 to 2 times.
    it.effect("keeps a child's exit when its stderr ends before Node reports the exit", () =>
      Effect.gen(function*() {
        const result = yield* scriptedLaunch(() => ({ held: false, stderrEndsBeforeExitEvent: true }))
        assert(result.exit._tag === "Failure")
        const error = Option.getOrThrow(launchErrorOf(result.exit))
        assert.strictEqual(error.reason._tag, "ProcessExited", "the child exited: it didn't fail to answer")
        assert(error.reason._tag === "ProcessExited")
        assert.deepStrictEqual(error.reason.code, Option.some(1))
        assert.strictEqual(error.reason.stderrTail, "MiniBrowser startup failed\n")
        assert.include(error.message, "spawned at")
      }))

    it.effect("keeps a child's exit when procfs loses it before Node reports the exit", () =>
      Effect.gen(function*() {
        const result = yield* scriptedLaunch(() => ({ held: false, vanishesBeforeExitEvent: true }))
        assert(result.exit._tag === "Failure")
        const error = Option.getOrThrow(launchErrorOf(result.exit))
        assert.strictEqual(error.reason._tag, "ProcessExited", "the child is gone: procfs isn't what's wrong")
        assert(error.reason._tag === "ProcessExited")
        assert.deepStrictEqual(error.reason.code, Option.some(1))
        assert.strictEqual(error.reason.stderrTail, "MiniBrowser startup failed\n")
        assert.include(error.message, "spawned at")
      }))

    it.effect("keeps the exit and closes the connection when procfs disappears before the post-connect exit event", () =>
      Effect.gen(function*() {
        const result = yield* scriptedLaunch(() => ({ held: true, vanishesAfterConnectBeforeExitEvent: true }))
        assert(result.exit._tag === "Failure")
        const error = Option.getOrThrow(launchErrorOf(result.exit))
        assert(error.reason._tag === "ProcessExited")
        assert.deepStrictEqual(error.reason.code, Option.some(1))
        assert.strictEqual(error.reason.stderrTail, "MiniBrowser startup failed\n")
        assert.include(error.message, "spawned at")
        assert.strictEqual(result.connected.length, 1)
        assert.deepStrictEqual(result.closed, result.connected)
        assert.deepStrictEqual(result.written, [])
        assert.deepStrictEqual(result.stopped, [0])
      }))

    it.effect("keeps a child's exit when its descriptors are denied before Node reports the exit", () =>
      Effect.gen(function*() {
        const result = yield* scriptedLaunch(() => ({ held: true, fdDeniedBeforeExitEvent: true }))
        assert(result.exit._tag === "Failure")
        const error = Option.getOrThrow(launchErrorOf(result.exit))
        assert.strictEqual(error.reason._tag, "ProcessExited", "the child was exiting: procfs isn't what's wrong")
        assert(error.reason._tag === "ProcessExited")
        assert.deepStrictEqual(error.reason.code, Option.some(1))
        assert.strictEqual(error.reason.stderrTail, "MiniBrowser startup failed\n")
        assert.include(error.message, "spawned at")
      }))

    it.effect("closes a connection in progress when the child's exit wins the race", () =>
      Effect.gen(function*() {
        const result = yield* scriptedLaunch(() => ({ held: true, stderrEndsBeforeExitEvent: true }), Effect.never)
        assert(result.exit._tag === "Failure")
        const error = Option.getOrThrow(launchErrorOf(result.exit))
        assert(error.reason._tag === "ProcessExited")
        assert.strictEqual(result.connected.length, 1)
        assert.deepStrictEqual(result.closed, result.connected)
        assert.deepStrictEqual(result.written, [])
        assert.deepStrictEqual(result.stopped, [0])
      }))

    it.effect("closes a connection in progress and stops the child when the launch is interrupted from outside", () =>
      Effect.gen(function*() {
        const result = yield* scriptedLaunch(
          () => ({ held: true }),
          Effect.never,
          "5 seconds",
          (start) => Effect.timeoutOption(start, "30 millis")
        )
        assert.strictEqual(result.connected.length, 1)
        assert.deepStrictEqual(result.closed, result.connected)
        assert.deepStrictEqual(result.written, [])
        assert.deepStrictEqual(result.stopped, [0])
      }))

    it.effect("closes the connection and refuses when a live child loses its listener after connecting", () =>
      Effect.gen(function*() {
        const result = yield* scriptedLaunch(() => ({ held: true, losesListenerAfterConnect: true }))
        assert(result.exit._tag === "Failure")
        const error = Option.getOrThrow(launchErrorOf(result.exit))
        assert(error.reason._tag === "ConnectionFailed")
        assert.include(error.reason.hint, "no longer holds its inspector listener")
        assert.include(error.reason.hint, "WebKit.layerAttach")
        assert.strictEqual(result.connected.length, 1)
        assert.deepStrictEqual(result.closed, result.connected)
        assert.deepStrictEqual(result.written, [])
        assert.deepStrictEqual(result.stopped, [0])
      }))

    it.effect("continues successful owned startup when a live child closes stderr first", () =>
      Effect.gen(function*() {
        const result = yield* scriptedLaunch(() => ({ held: true, stderrClosesAlive: true }))
        assert.deepStrictEqual(result.written, result.ports)
        assert.strictEqual(result.written.length, 1)
        assert.deepStrictEqual(result.closed, result.connected)
        assert.deepStrictEqual(result.stopped, [0])
      }))

    it.effect("keeps the deadline when a live child closes stderr without starting an owned listener", () =>
      Effect.gen(function*() {
        const result = yield* scriptedLaunch(() => ({ held: false, stderrClosesAlive: true }), Effect.void, "50 millis")
        assert(result.exit._tag === "Failure")
        const error = Option.getOrThrow(launchErrorOf(result.exit))
        assert(error.reason._tag === "ConnectionFailed")
        assert.strictEqual(error.reason.stage, "handshake")
        assert.include(error.reason.hint, "No child exit was observed")
        assert.deepStrictEqual(result.connected, [])
        assert.deepStrictEqual(result.stopped, [0])
      }))

    it.effect("bounds missing procfs by the existing deadline when no exit event arrives", () =>
      Effect.gen(function*() {
        const result = yield* scriptedLaunch(
          () => ({ held: false, missingProcfsAlive: true }),
          Effect.void,
          "50 millis"
        )
        assert(result.exit._tag === "Failure")
        const error = Option.getOrThrow(launchErrorOf(result.exit))
        assert(error.reason._tag === "ConnectionFailed")
        assert.include(error.reason.hint, "Cannot read Linux procfs")
        assert.include(error.reason.hint, "No child exit was observed")
        assert.include(error.reason.hint, "WebKit.layerAttach")
        assert.deepStrictEqual(result.connected, [])
        assert.deepStrictEqual(result.stopped, [0])
      }))

    it.effect("preserves a WebKit process exit when the launch deadline interrupts stderr collection", () =>
      Effect.gen(function*() {
        const result = yield* scriptedLaunch(
          () => ({ held: false, exitsBeforePolling: true }),
          Effect.void,
          "10 seconds",
          (start) =>
            Effect.flatMap(Operation.record, (record) => Launch.bound(record, start)).pipe(
              Operation.named("Browser.launch"),
              Deadline.within("100 millis"),
              Effect.exit
            )
        )
        assert.deepStrictEqual(result.stopped, [0])
        assert(result.exit._tag === "Success")
        const exit = result.exit.value as Exit.Exit<unknown, Launch.LaunchError | Deadline.Timeout>
        assert(Exit.isFailure(exit))
        const error = Option.getOrThrow(Exit.findErrorOption(exit))
        assert(!Deadline.isTimeout(error), "WebKit's known process exit became Timeout while draining stderr")
        assert(error.reason._tag === "ProcessExited")
        assert.deepStrictEqual(error.reason.code, Option.some(1))
        assert.include(error.reason.stderrTail, "MiniBrowser startup failed")
      }))

    it.effect("reports a WebKit exit observed while its rejected connection is closing", () =>
      Effect.gen(function*() {
        const result = yield* scriptedLaunch(
          () => ({ held: true, vanishesAfterConnectBeforeExitEvent: true }),
          Effect.addFinalizer(() => BrowserClock.sleep(350)),
          "10 seconds",
          (start) =>
            Effect.flatMap(Operation.record, (record) => Launch.bound(record, start)).pipe(
              Operation.named("Browser.launch"),
              Deadline.within("200 millis"),
              Effect.exit
            )
        )
        assert.deepStrictEqual(result.closed, result.ports)
        assert.deepStrictEqual(result.stopped, [0])
        assert(result.exit._tag === "Success")
        const exit = result.exit.value as Exit.Exit<unknown, Launch.LaunchError | Deadline.Timeout>
        assert(Exit.isFailure(exit))
        const error = Option.getOrThrow(Exit.findErrorOption(exit))
        assert(error._tag === "BrowserError" && error.reason._tag === "ProcessExited", error.message)
        assert.deepStrictEqual(error.reason.code, Option.some(1))
        assert.include(error.reason.stderrTail, "MiniBrowser startup failed")
      }))

    it.effect("preserves a WebKit procfs refusal when the launch deadline ends the exit wait", () =>
      Effect.gen(function*() {
        const result = yield* scriptedLaunch(
          () => ({ held: false, missingProcfsAlive: true }),
          Effect.void,
          "10 seconds",
          (start) =>
            Effect.flatMap(Operation.record, (record) => Launch.bound(record, start)).pipe(
              Operation.named("Browser.launch"),
              Deadline.within("100 millis"),
              Effect.exit
            )
        )
        assert.deepStrictEqual(result.stopped, [0])
        assert(result.exit._tag === "Success")
        const exit = result.exit.value as Exit.Exit<unknown, Launch.LaunchError | Deadline.Timeout>
        assert(Exit.isFailure(exit))
        const error = Option.getOrThrow(Exit.findErrorOption(exit))
        assert(!Deadline.isTimeout(error), "WebKit's known procfs refusal became Timeout while waiting for exit")
        assert(error.reason._tag === "ConnectionFailed")
        assert.strictEqual(error.reason.stage, "refused")
        assert.include(error.reason.hint, "Cannot read Linux procfs")
      }))

    it.effect("explains exec and attach for exits before ownership without diagnosing a fork", () =>
      Effect.gen(function*() {
        const result = yield* scriptedLaunch(() => ({ held: false, exitsBeforePolling: true }))
        assert(result.exit._tag === "Failure")
        const error = Option.getOrThrow(launchErrorOf(result.exit))
        assert(error.reason._tag === "ProcessExited")
        assert.deepStrictEqual(error.reason.code, Option.some(1))
        assert.include(error.reason.hint, "exec MiniBrowser")
        assert.include(error.reason.hint, "WebKit.layerAttach")
        assert.notInclude(error.reason.hint, "Cannot read Linux procfs")
        assert.deepStrictEqual(result.connected, [])
      }))

    it.effect("distinguishes simultaneous children sharing the namespace TCP table", () =>
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const loopback = new Uint32Array(new Uint8Array([127, 0, 0, 1]).buffer)[0]!.toString(16).toUpperCase().padStart(
          8,
          "0"
        )
        const procfs: FileSystem.FileSystem = {
          ...fs,
          readFileString: () =>
            Effect.succeed(
              `sl local_address rem_address st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode\n`
                + `0: ${loopback}:C000 00000000:0000 0A 0:0 00:0 0 1000 0 111\n`
                // Other ports and connected sockets are not listeners for this endpoint.
                + `1: ${loopback}:C001 00000000:0000 0A 0:0 00:0 0 1000 0 222\n`
                + `2: ${loopback}:C000 00000000:0000 01 0:0 00:0 0 1000 0 222\n`
            ),
          readDirectory: () => Effect.succeed(["7"]),
          readLink: (path) => Effect.succeed(path === "/proc/10/fd/7" ? "socket:[111]" : "socket:[222]")
        }
        const [owner, other] = yield* Effect.all([
          WebKitAutomation.inspectorListener(10, 49152),
          WebKitAutomation.inspectorListener(20, 49152)
        ], { concurrency: 2 }).pipe(Effect.provideService(FileSystem.FileSystem, procfs), onPlatform("linux"))
        assert.strictEqual(owner, "111")
        assert.isUndefined(other)
      }))

    it.effect("runs fake ownership checks on a non-Linux host and restores its platform after failure", () =>
      Effect.gen(function*() {
        assert.strictEqual(process.platform, "darwin")
        const result = yield* ownershipAttempt("owned")
        assert.strictEqual(result.writes, 1)
        assert.strictEqual(process.platform, "darwin")
        yield* Effect.fail("expected failure").pipe(onPlatform("linux"), flipLaunch)
        assert.strictEqual(process.platform, "darwin")
      }).pipe(onPlatform("darwin")))

    it.effect("refuses ownership verification on unsupported operating systems with attach guidance", () =>
      Effect.gen(function*() {
        const error = yield* WebKitAutomation.start({ executablePath: "/unused/MiniBrowser" }).pipe(
          Effect.scoped,
          flipLaunch,
          onPlatform("darwin")
        )
        assert(error.reason._tag === "ConnectionFailed")
        assert.include(error.reason.hint, "requires Linux procfs")
        assert.include(error.reason.hint, "WebKit.layerAttach")
      }))

    it.effect("launches the MiniBrowser in automation mode, and nothing else", () =>
      Effect.sync(() => {
        assert.deepStrictEqual(
          WebKitAutomation.automationArguments("/usr/libexec/webkitgtk-6.0/MiniBrowser"),
          Option.some(["--automation"])
        )
        assert.isTrue(Option.isNone(WebKitAutomation.automationArguments("/usr/bin/epiphany")))
      }))

    it.effect("fails with ExecutableNotFound for a path that doesn't exist", () =>
      Effect.gen(function*() {
        const error = yield* Effect.scoped(
          WebKitAutomation.start({ executablePath: "/nowhere/MiniBrowser" }).pipe(onPlatform("linux"))
        ).pipe(
          flipLaunch
        )
        assert(error.reason._tag === "ExecutableNotFound")
        assert.deepStrictEqual(error.reason.searched, ["/nowhere/MiniBrowser"])
      }))

    it.effect("fails with InvalidInput for another executable, and for headless", () =>
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "strider-test-" })
        yield* fs.writeFileString(`${directory}/epiphany`, "#!/bin/sh\nexit 1\n")
        yield* fs.chmod(`${directory}/epiphany`, 0o755)
        const other = yield* Effect.scoped(
          WebKitAutomation.start({ executablePath: `${directory}/epiphany` }).pipe(onPlatform("linux"))
        ).pipe(
          flipLaunch
        )
        assert.deepInclude(other.reason, { _tag: "InvalidInput", input: "executablePath" })
        const headless = yield* Effect.scoped(
          WebKitAutomation.start({ executablePath: `${directory}/MiniBrowser`, headless: true }).pipe(
            onPlatform("linux")
          )
        ).pipe(flipLaunch)
        assert.deepInclude(headless.reason, { _tag: "InvalidInput", input: "headless" })
      }))

    it.effect(
      "fails with Unsupported before creating a userDataDir or spawning MiniBrowser, through WebKitAutomation.start and WebKit.layer",
      () =>
        Effect.gen(function*() {
          const fs = yield* FileSystem.FileSystem
          const directory = yield* fs.makeTempDirectoryScoped({ prefix: "strider-test-" })
          const marker = `${directory}/spawned`
          const executablePath = `${directory}/MiniBrowser`
          yield* fs.writeFileString(executablePath, `#!/bin/sh\ntouch ${JSON.stringify(marker)}\nexit 1\n`)
          yield* fs.chmod(executablePath, 0o755)
          const userDataDir = `${directory}/kept-profile`
          const temporaryDirectory = `${directory}/scratch`
          yield* fs.makeDirectory(temporaryDirectory)
          const noSocket = SocketConnector.layer(() => Effect.die(new Error("no socket in these tests")))
          const assertRefused = (error: Browser.BrowserError) => {
            assert.strictEqual(error._tag, "BrowserError")
            assert(error.reason._tag === "Unsupported")
            assert.strictEqual(error.reason.capability, "userDataDir")
            assert.strictEqual(error.reason.backend, "WebKit")
            assert.include(error.reason.hint, "StorageState")
            assert.include(error.reason.hint, "WebKit.layerAttach")
            assert.deepStrictEqual(error.diagnostics.progress.map((step) => step.step), ["check the options"])
          }
          for (
            const options of [
              { executablePath, userDataDir },
              { executablePath, userDataDir, temporaryDirectory }
            ]
          ) {
            const fromStart = yield* Effect.scoped(
              WebKitAutomation.start(options).pipe(onPlatform("linux"))
            ).pipe(flipLaunch)
            assertRefused(fromStart)
            const fromLayer = yield* Effect.scoped(
              Layer.build(WebKit.layer(options).pipe(Layer.provide(noSocket))).pipe(onPlatform("linux"))
            ).pipe(Effect.flip)
            assert(fromLayer._tag === "BrowserError")
            assertRefused(fromLayer)
          }
          assert.isFalse(yield* fs.exists(userDataDir))
          assert.isFalse(yield* fs.exists(marker))
          assert.deepStrictEqual(yield* fs.readDirectory(temporaryDirectory), [])
        })
    )

    it.effect("reports ProfileUnavailable when WebKit cannot create its temporary profile before spawning", () =>
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "strider-test-" })
        const executablePath = `${directory}/MiniBrowser`
        const temporaryDirectory = `${directory}/file`
        yield* fs.writeFileString(executablePath, "")
        yield* fs.chmod(executablePath, 0o755)
        yield* fs.writeFileString(temporaryDirectory, "")
        const noSpawn = ChildProcessSpawner.make(() => Effect.die("must not spawn"))
        const error = yield* WebKitAutomation.start({ executablePath, temporaryDirectory }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn),
          onPlatform("linux"),
          Effect.scoped,
          flipLaunch
        )
        assert(error.reason._tag === "ProfileUnavailable")
        assert.strictEqual(error.reason.path, temporaryDirectory)
        assert.include(error.reason.hint, "Couldn't create a temporary profile")
        assert.isTrue(PlatformError.isPlatformError(error.reason.cause))
        assert.strictEqual(error.cause, error.reason.cause)
      }))
  })

  // A browser that never starts its inspector server: each connection is refused
  const refusing = Layer.merge(
    NodeServices.layer,
    SocketConnector.layer((endpoint) => NodeSocket.makeNet({ host: endpoint.host, port: endpoint.port }))
  )
  layer(refusing, { excludeTestServices: true })((it) => {
    it.effect.skipIf(process.platform === "win32")(
      "gives up on a browser that never answers at its timeout",
      () =>
        Effect.gen(function*() {
          const fs = yield* FileSystem.FileSystem
          const directory = yield* fs.makeTempDirectoryScoped({ prefix: "strider-test-" })
          yield* fs.writeFileString(`${directory}/MiniBrowser`, "#!/bin/sh\nexec sleep 30\n")
          yield* fs.chmod(`${directory}/MiniBrowser`, 0o755)
          const started = performance.now()
          const error = yield* Effect.scoped(
            WebKitAutomation.start({ executablePath: `${directory}/MiniBrowser`, timeout: "500 millis" })
          ).pipe(flipLaunch)
          assert.include(
            JSON.stringify(error.reason),
            process.platform === "linux" ? "never answered" : "requires Linux procfs"
          )
          assert.isBelow(performance.now() - started, 5000)
        })
    )
  })
})

describe("Owned browser disconnects", () => {
  it.live("uses an exit code already known at disconnect", () =>
    Effect.gen(function*() {
      const launched = yield* Launch.spawn(process.execPath, ["-e", "process.exit(17)"], "/tmp", {})
      assert.strictEqual(yield* launched.handle.exitCode, 17)
      assert.isFalse(yield* launched.handle.isRunning)
      assert.strictEqual((yield* Launch.disconnectReason(launched.handle))._tag, "BrowserClosed")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("uses an exit code supplied after disconnect", () =>
    Effect.gen(function*() {
      const exit = yield* Deferred.make<ChildProcessSpawner.ExitCode>()
      const classifying = yield* Deferred.make<void>()
      const reason = yield* Launch.disconnectReason({
        isRunning: Effect.succeed(true),
        exitCode: Deferred.succeed(classifying, undefined).pipe(Effect.andThen(Deferred.await(exit)))
      }).pipe(Effect.forkChild)
      yield* Deferred.await(classifying)
      yield* Deferred.succeed(exit, ChildProcessSpawner.ExitCode(17))
      assert.strictEqual((yield* Fiber.join(reason))._tag, "BrowserClosed")
    }))

  it.live("expires the exit window while the child is still running", () =>
    Effect.gen(function*() {
      const launched = yield* Launch.spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], "/tmp", {})
      const start = performance.now()
      assert.strictEqual((yield* Launch.disconnectReason(launched.handle))._tag, "ConnectionLost")
      assert.isAtLeast(performance.now() - start, 40)
      assert.isTrue(yield* launched.handle.isRunning)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("skips exit observation when the browser has been explicitly closed", () =>
    Launch.observeDisconnect(
      { browserEnd: new Target.BrowserClosed({}) },
      Effect.die("an explicit close must not wait for exit status")
    ))
})

describe("Core dumps", () => {
  // Procfs can be empty during exec; require the waiting executable's complete argv[0].
  const hasExeced = (line: string) => line.startsWith(`${process.execPath}\0`)

  it("does not accept an empty command line during exec as readiness to inspect core limits", () => {
    // Observed on a live spawned PID with its inherited unlimited core limit, before the shell lowered it.
    assert.isFalse(hasExeced(""))
  })

  it("distinguishes the shell from the waiting executable when their command lines are populated", () => {
    assert.isFalse(hasExeced("/bin/sh\0-c\0ulimit -c 0; exec \"$@\"\0"))
    assert.isTrue(hasExeced(`${process.execPath}\0-e\0setTimeout(() => {}, 60000)\0`))
  })

  it("rejects unrelated executables and misleading command-line prefixes", () => {
    for (
      const line of [
        "/usr/bin/sleep\0--help\0",
        `/bin/sh\0-c\0exec ${process.execPath}\0`,
        `${process.execPath}-other\0-e\0setTimeout(() => {}, 60000)\0`,
        `${process.execPath}/other\0`,
        process.execPath
      ]
    ) {
      assert.isFalse(hasExeced(line), JSON.stringify(line))
    }
  })

  it("starts a browser through sh, with the executable and its arguments as parameters, unless dumps are on", () => {
    assert.deepStrictEqual(Launch.command("/opt/b rowser", ["--a", "$(x)"], true), ["/opt/b rowser", ["--a", "$(x)"]])
    assert.deepStrictEqual(Launch.command("/opt/browser", ["--a", "; rm -rf /"], false, "linux"), [
      "/bin/sh",
      ["-c", "ulimit -c 0; exec \"$@\"", "sh", "/opt/browser", "--a", "; rm -rf /"]
    ])
    // Windows has no limit to lower and no sh
    assert.deepStrictEqual(Launch.command("C:\\chrome.exe", ["--a"], false, "win32"), ["C:\\chrome.exe", ["--a"]])
  })

  layer(NodeServices.layer, { excludeTestServices: true })((it) => {
    const limitOf = (pid: string, name: string) =>
      Effect.promise(() => readFile(`/proc/${pid}/limits`, "utf8")).pipe(
        Effect.map((text) =>
          text.split("\n").find((line) => line.startsWith(name))?.slice(name.length).trim().replace(/\s+/g, " ")
        )
      )

    // The process that is exec'd last is a node that waits, in place of a browser
    const waiting = Effect.fnUntraced(function*(coreDumps: boolean | undefined) {
      const launched = yield* Launch.spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], "/tmp", {
        coreDumps
      })
      const pid = String(launched.handle.pid)
      // Wait for the target's argv[0] before inspecting limits, including across empty reads during exec.
      yield* Effect.promise(() => readFile(`/proc/${pid}/cmdline`, "utf8")).pipe(
        Effect.filterOrFail(hasExeced),
        Effect.retry({ schedule: Schedule.spaced("10 millis"), times: 500 })
      )
      return { launched, pid }
    })

    it.effect.skipIf(process.platform !== "linux")(
      "has no core dump limit by default, in the process that was started",
      () =>
        Effect.gen(function*() {
          for (const coreDumps of [undefined, false]) {
            const { launched, pid } = yield* waiting(coreDumps)
            assert.strictEqual(pid, String(launched.handle.pid))
            assert.strictEqual(yield* limitOf(pid, "Max core file size"), "0 0 bytes")
            assert.isTrue(yield* launched.handle.isRunning)
          }
        })
    )

    it.effect.skipIf(process.platform !== "linux")(
      "leaves the limit as it was with coreDumps",
      () =>
        Effect.gen(function*() {
          const { pid } = yield* waiting(true)
          assert.strictEqual(yield* limitOf(pid, "Max core file size"), yield* limitOf("self", "Max core file size"))
        })
    )
  })
})

describe("Launch profile location and environment", () => {
  layer(NodeServices.layer, { excludeTestServices: true })((it) => {
    describe("a profile switch in args", () => {
      for (
        const [transport, launch] of [
          ["pipe", ChromiumLauncher.launch],
          ["port", ChromiumLauncher.launchWithPort]
        ] as const
      ) {
        it.effect(`on Chromium ${transport}, refuses a profile switch after trimming ASCII whitespace`, () =>
          Effect.gen(function*() {
            const error = yield* Effect.scoped(launch({
              executablePath: "/nowhere/chrome",
              startupWindow: false,
              args: [" --user-data-dir=/kept"]
            })).pipe(flipLaunch, Effect.provide(NodeSocket.layerWebSocketConstructor))
            assert.strictEqual(error.reason._tag, "InvalidInput")
          }))

        it.effect(`on Chromium ${transport}, refuses a profile directory in custom profile arguments`, () =>
          Effect.gen(function*() {
            const error = yield* Effect.scoped(launch({
              executablePath: "/nowhere/chrome",
              startupWindow: false,
              profileArgs: ["--user-data-dir=/kept"]
            })).pipe(flipLaunch, Effect.provide(NodeSocket.layerWebSocketConstructor))
            assert(error.reason._tag === "InvalidInput")
            assert.strictEqual(error.reason.input, "profile")
          }))
      }

      it.effect("on Chromium, does not treat an argument after -- as a profile switch", () =>
        Effect.gen(function*() {
          const error = yield* Effect.scoped(ChromiumLauncher.launch({
            executablePath: "/nowhere/chrome",
            startupWindow: false,
            args: ["--", "--user-data-dir=/kept"]
          })).pipe(Effect.flip)
          assert.strictEqual(error.reason._tag, "ExecutableNotFound")
        }))

      it.effect("on WebKit, refuses a profile switch after -- consumed as an option value", () =>
        Effect.gen(function*() {
          const error = yield* Effect.scoped(WebKitAutomation.start({
            executablePath: "/nowhere/MiniBrowser",
            args: ["--user-agent", "--", "--profile-dir=/kept"]
          })).pipe(
            flipLaunch,
            onPlatform("linux"),
            Effect.provide(SocketConnector.layer(() => Effect.die(new Error("no socket in these tests"))))
          )
          assert(error.reason._tag === "InvalidInput")
          assert.strictEqual(error.reason.input, "args")
        }))

      // Which options take the next argument as their value isn't read, so a value spelled as the switch is refused
      for (
        const [executablePath, args] of [
          ["/nowhere/MiniBrowser", ["--cookies-file", "--profile-dir=kept"]],
          ["/nowhere/MiniBrowser", ["-c", "--profile-dir"]],
          ["/nowhere/MiniBrowser", ["--user-agent", "--profile-dir"]],
          ["/nowhere/MiniBrowser", ["-pc", "--profile-dir"]],
          ["/nowhere/MiniBrowser", ["--websettings-user-agent", "--profile-dir"]],
          ["/nowhere/MiniBrowser", ["--gst-gst-debug", "--profile-dir"]],
          ["/nowhere/wpe/MiniBrowser", ["--config-file", "--profile-dir"]]
        ] as const
      ) {
        it.effect(`on WebKit, refuses ${args.join(" ")}: an argument spelled as a profile switch, even as a value`, () =>
          Effect.gen(function*() {
            const error = yield* Effect.scoped(WebKitAutomation.start({ executablePath, args })).pipe(
              flipLaunch,
              onPlatform("linux"),
              Effect.provide(SocketConnector.layer(() => Effect.die(new Error("no socket in these tests"))))
            )
            assert(error.reason._tag === "InvalidInput")
            assert.strictEqual(error.reason.input, "args")
          }))
      }

      // Nothing is at these paths, so a launch that got past its arguments would fail with ExecutableNotFound
      const launches = [
        {
          backend: "Chromium",
          refused: [
            ["--user-data-dir=/kept"],
            ["--user-data-dir", "/kept"],
            ["-user-data-dir=/kept"],
            ["--lang=de", "-user-data-dir", "/kept"],
            ["\t--user-data-dir=/kept\n"]
          ],
          accepted: [["--profile-directory=Default"], ["--user-data-dir-like"]],
          launch: (args: ReadonlyArray<string>) =>
            Effect.scoped(ChromiumLauncher.launch({ executablePath: "/nowhere/chrome", startupWindow: false, args }))
              .pipe(Effect.asVoid)
        },
        {
          backend: "Firefox",
          refused: [
            ["--profile", "/kept"],
            ["-profile", "/kept"],
            ["--profile=/kept"],
            ["-Profile", "/kept"],
            ["-P", "default"],
            ["--P", "default"],
            ["-p", "default"]
          ],
          accepted: [["--profiler"], ["-private-window"]],
          launch: (args: ReadonlyArray<string>) =>
            Effect.scoped(FirefoxLauncher.launch({ executablePath: "/nowhere/firefox", args })).pipe(
              Effect.asVoid,
              Effect.provide(NodeSocket.layerWebSocketConstructor)
            )
        },
        {
          backend: "WebKit",
          refused: [
            ["--profile-dir=/kept"],
            ["--profile-dir", "/kept"],
            ["--cookies-file=/cookies", "--profile-dir=/kept"],
            // An option before -- may take it as its value, so what follows is checked
            ["--", "--profile-dir=kept"]
          ],
          accepted: [
            ["--private"],
            ["--profile-directory"],
            // A value joined to its option with = is one argument
            ["--cookies-file=--profile-dir"]
          ],
          launch: (args: ReadonlyArray<string>) =>
            Effect.scoped(WebKitAutomation.start({ executablePath: "/nowhere/MiniBrowser", args })).pipe(
              Effect.asVoid,
              onPlatform("linux"),
              // Nothing here reaches a socket
              Effect.provide(SocketConnector.layer(() => Effect.die(new Error("no socket in these tests"))))
            )
        }
      ]
      for (const { accepted, backend, launch, refused } of launches) {
        it.effect(
          `on ${backend}, fails with InvalidInput before starting`,
          () =>
            Effect.gen(function*() {
              for (const args of refused) {
                const error = yield* launch(args).pipe(flipLaunch)
                assert(error.reason._tag === "InvalidInput", args.join(" "))
                assert.strictEqual(error.reason.input, "args")
                if (backend === "WebKit") {
                  assert.include(error.reason.hint, "StorageState")
                  assert.include(error.reason.hint, "WebKit.layerAttach")
                  assert.notInclude(error.reason.hint, "userDataDir")
                } else {
                  assert.include(error.reason.hint, "userDataDir")
                }
                assert.deepStrictEqual(error.diagnostics.progress.map((step) => step.step), ["check the arguments"])
              }
              for (const args of accepted) {
                const error = yield* launch(args).pipe(flipLaunch)
                assert.strictEqual(error.reason._tag, "ExecutableNotFound", args.join(" "))
              }
            })
        )
      }
    })

    it.effect("fails with InvalidInput before starting, for a relative temporaryDirectory or one beside userDataDir", () =>
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "strider-test-" })
        for (
          const options of [
            { temporaryDirectory: "profiles" },
            { temporaryDirectory: directory, userDataDir: `${directory}/kept` }
          ]
        ) {
          // An executable that exists, so the profile is what fails
          const error = yield* ChromiumLauncher.launch({
            startupWindow: true,
            executablePath: process.execPath,
            ...options
          }).pipe(flipLaunch)
          assert(error.reason._tag === "InvalidInput")
          assert.strictEqual(error.reason.input, "temporaryDirectory")
          assert.deepStrictEqual(error.diagnostics.progress.map((step) => step.step), ["check the profile"])
        }
        // Nothing was made in it
        assert.deepStrictEqual(yield* fs.readDirectory(directory), [])
      }))

    it.effect("makes the temporary profile in temporaryDirectory, and deletes it as the scope closes", () =>
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "strider-test-" })
        const profile = yield* Effect.scoped(Effect.gen(function*() {
          const profile = yield* Launch.profileDirectory({ temporaryDirectory: directory }, "strider-chromium-")
          assert.isTrue(profile.startsWith(`${directory}/strider-chromium-`), profile)
          assert.isTrue(yield* fs.exists(profile))
          return profile
        }))
        assert.isFalse(yield* fs.exists(profile))
        // A userDataDir is the caller's: made with its parents if it's missing, and kept after the scope closes
        const kept = `${directory}/one/kept`
        assert.strictEqual(
          yield* Effect.scoped(Launch.profileDirectory({ userDataDir: kept }, "strider-chromium-")),
          kept
        )
        assert.isTrue(yield* fs.exists(kept))
        // A relative one is taken from the working directory
        const relative = `${relativePath(process.cwd(), directory)}/two/kept`
        assert.strictEqual(
          yield* Effect.scoped(Launch.profileDirectory({ userDataDir: relative }, "strider-chromium-")),
          yield* fs.realPath(`${directory}/two/kept`)
        )
        // One that can't be made fails before anything starts
        yield* fs.writeFileString(`${directory}/file`, "")
        const badUserDataDir = `${directory}/file/kept`
        let spawned = false
        const noSpawn = ChildProcessSpawner.make(() => {
          spawned = true
          return Effect.die("must not spawn")
        })
        const error = yield* ChromiumLauncher.launch({
          startupWindow: true,
          executablePath: process.execPath,
          userDataDir: badUserDataDir
        }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn),
          Effect.scoped,
          flipLaunch
        )
        assert.strictEqual(error._tag, "BrowserError")
        assert(error.reason._tag === "ProfileUnavailable")
        assert.strictEqual(error.reason.path, badUserDataDir)
        assert.include(error.reason.hint, "Couldn't create the profile directory")
        assert.isTrue(PlatformError.isPlatformError(error.reason.cause))
        assert.strictEqual(error.cause, error.reason.cause)
        assert.deepStrictEqual(error.diagnostics.progress.map((step) => step.step), ["create the profile"])
        assert.isFalse(spawned)
      }))

    it.effect("reports ProfileUnavailable when resolving a relative userDataDir fails before spawning", () =>
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        let spawned = false
        const noSpawn = ChildProcessSpawner.make(() => {
          spawned = true
          return Effect.die("must not spawn")
        })
        const realPathError = PlatformError.systemError({
          _tag: "PermissionDenied",
          module: "FileSystem",
          method: "realPath",
          pathOrDescriptor: "./profiles/kept"
        })
        const error = yield* ChromiumLauncher.launch({
          startupWindow: true,
          executablePath: process.execPath,
          userDataDir: "./profiles/kept"
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            exists: () => Effect.succeed(true),
            makeDirectory: () => Effect.void,
            realPath: () => Effect.fail(realPathError)
          }),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn),
          Effect.scoped,
          flipLaunch
        )
        assert.strictEqual(error._tag, "BrowserError")
        assert(error.reason._tag === "ProfileUnavailable")
        assert.strictEqual(error.reason.path, "./profiles/kept")
        assert.include(error.reason.hint, "Couldn't resolve the profile directory")
        assert.strictEqual(error.reason.cause, realPathError)
        assert.strictEqual(error.cause, error.reason.cause)
        assert.deepStrictEqual(error.diagnostics.progress.map((step) => step.step), ["create the profile"])
        assert.isFalse(spawned)
      }))

    it.effect("reports ProfileUnavailable when creating a temporary profile fails before spawning", () =>
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "strider-test-" })
        const badTempDir = `${directory}/file`
        yield* fs.writeFileString(badTempDir, "")
        let spawned = false
        const noSpawn = ChildProcessSpawner.make(() => {
          spawned = true
          return Effect.die("must not spawn")
        })
        // Explicit temporaryDirectory
        const explicitError = yield* ChromiumLauncher.launch({
          startupWindow: true,
          executablePath: process.execPath,
          temporaryDirectory: badTempDir
        }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn),
          Effect.scoped,
          flipLaunch
        )
        assert.strictEqual(explicitError._tag, "BrowserError")
        assert(explicitError.reason._tag === "ProfileUnavailable")
        assert.strictEqual(explicitError.reason.path, badTempDir)
        assert.include(explicitError.reason.hint, "Couldn't create a temporary profile")
        assert.isTrue(PlatformError.isPlatformError(explicitError.reason.cause))
        assert.strictEqual(explicitError.cause, explicitError.reason.cause)
        assert.strictEqual(
          explicitError.message,
          `Browser profile unavailable at ${badTempDir} (${explicitError.reason.hint})`
        )
        assert.deepStrictEqual(explicitError.diagnostics.progress.map((step) => step.step), ["create the profile"])

        // Default system temporary directory with a string pathOrDescriptor
        const withPathError = PlatformError.systemError({
          _tag: "PermissionDenied",
          module: "FileSystem",
          method: "makeTempDirectoryScoped",
          pathOrDescriptor: "/tmp/strider-chromium-"
        })
        const systemWithPath = yield* ChromiumLauncher.launch({
          startupWindow: true,
          executablePath: process.execPath
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            exists: () => Effect.succeed(true),
            makeTempDirectoryScoped: () => Effect.fail(withPathError)
          }),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn),
          Effect.scoped,
          flipLaunch
        )
        assert.strictEqual(systemWithPath._tag, "BrowserError")
        assert(systemWithPath.reason._tag === "ProfileUnavailable")
        assert.strictEqual(systemWithPath.reason.path, "/tmp/strider-chromium-")
        assert.include(systemWithPath.reason.hint, "Couldn't create a temporary profile")
        assert.strictEqual(systemWithPath.reason.cause, withPathError)
        assert.strictEqual(systemWithPath.cause, systemWithPath.reason.cause)
        assert.strictEqual(
          systemWithPath.message,
          `Browser profile unavailable at /tmp/strider-chromium- (${systemWithPath.reason.hint})`
        )
        assert.deepStrictEqual(systemWithPath.diagnostics.progress.map((step) => step.step), ["create the profile"])

        // Default system temporary directory without a string pathOrDescriptor (both SystemError and BadArgument)
        for (
          const withoutPathError of [
            PlatformError.systemError({
              _tag: "PermissionDenied",
              module: "FileSystem",
              method: "makeTempDirectoryScoped"
            }),
            PlatformError.badArgument({
              module: "FileSystem",
              method: "makeTempDirectoryScoped",
              description: "unavailable temp directory"
            })
          ]
        ) {
          const systemWithoutPath = yield* ChromiumLauncher.launch({
            startupWindow: true,
            executablePath: process.execPath
          }).pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              exists: () => Effect.succeed(true),
              makeTempDirectoryScoped: () => Effect.fail(withoutPathError)
            }),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn),
            Effect.scoped,
            flipLaunch
          )
          assert.strictEqual(systemWithoutPath._tag, "BrowserError")
          assert(systemWithoutPath.reason._tag === "ProfileUnavailable")
          assert.strictEqual(systemWithoutPath.reason.path, "")
          assert.include(systemWithoutPath.reason.hint, "Couldn't create a temporary profile")
          assert.strictEqual(systemWithoutPath.reason.cause, withoutPathError)
          assert.strictEqual(systemWithoutPath.cause, systemWithoutPath.reason.cause)
          assert.strictEqual(
            systemWithoutPath.message,
            `Browser profile unavailable (${systemWithoutPath.reason.hint})`
          )
          assert.deepStrictEqual(
            systemWithoutPath.diagnostics.progress.map((step) => step.step),
            ["create the profile"]
          )
        }
        assert.isFalse(spawned)
      }))

    const printEnvironment = ["-e", "process.stderr.write(`env ${JSON.stringify(process.env)}\\n`)"]

    /** The environment a process started through `spawn` sees: Node's, or what runs `Node` after `prefix`. */
    const environmentOf = Effect.fnUntraced(function*(
      options: Parameters<typeof Launch.spawn>[3],
      prefix: ReadonlyArray<string> = []
    ) {
      const [executable, ...args] = [...prefix, process.execPath, ...printEnvironment]
      const launched = yield* Launch.spawn(executable!, args, "/tmp", options)
      const line = yield* launched.stderrLine(/^env (.*)$/)
      return JSON.parse(Option.getOrThrow(line)[1]!) as Record<string, string>
    })

    it.effect.skipIf(process.platform === "win32")(
      "passes an empty environment as it is with core dumps, and with what /bin/sh sets for itself without",
      () =>
        Effect.gen(function*() {
          assert.deepStrictEqual(yield* environmentOf({ environment: {}, coreDumps: true }), {})
          // What this host's /bin/sh sets for itself, given nothing, before it execs a program
          const shell = yield* environmentOf({ environment: {}, coreDumps: true }, [
            "/bin/sh",
            "-c",
            "exec \"$@\"",
            "sh"
          ])
          assert.deepStrictEqual(yield* environmentOf({ environment: {}, coreDumps: false }), shell)
          // None of it is the launching process's: a variable the shell doesn't set never arrives
          const replaced = yield* environmentOf({ environment: { TZ: "Asia/Tokyo" }, coreDumps: false })
          assert.deepStrictEqual(replaced, { ...shell, TZ: "Asia/Tokyo" })
        })
    )

    it.effect("starts the process with the environment given in place of its own, under what the launch sets", () =>
      Effect.gen(function*() {
        const replaced = yield* environmentOf({
          environment: { TZ: "Asia/Tokyo", LEFT_OUT: undefined },
          env: { WEBKIT_INSPECTOR_SERVER: "127.0.0.1:1" }
        })
        // Nothing of the launching process's environment
        assert.strictEqual(replaced["TZ"], "Asia/Tokyo")
        assert.strictEqual(replaced["WEBKIT_INSPECTOR_SERVER"], "127.0.0.1:1")
        assert.notProperty(replaced, "LEFT_OUT")
        assert.notProperty(replaced, "PATH")
        // Without one, it inherits the launching process's
        const inherited = yield* environmentOf({})
        assert.strictEqual(inherited["PATH"], process.env["PATH"])
      }))
  })
})

describe("Launch proxies", () => {
  const http: Adapter.ProxyOptions = { scheme: "http", server: "proxy.test:8080", bypass: ["skip.test", ".internal"] }

  it.effect("gives Chromium the proxy and its bypass list before the caller's arguments, and nothing without one", () =>
    Effect.sync(() => {
      // Chromium's implicit rules lifted, so loopback and link-local go through the proxy
      const loopback = "<-loopback>"
      assert.deepStrictEqual(ChromiumLauncher.proxyArgs(http), [
        "--proxy-server=http://proxy.test:8080",
        `--proxy-bypass-list=${loopback};skip.test;.internal`
      ])
      assert.deepStrictEqual(ChromiumLauncher.proxyArgs({ ...http, bypass: [] }), [
        "--proxy-server=http://proxy.test:8080",
        `--proxy-bypass-list=${loopback}`
      ])
      const args = ChromiumLauncher.argsFor(
        { startupWindow: true, proxy: http, args: ["--proxy-server=direct://"] },
        "/p",
        "pipe"
      )
      // The caller's own switch comes later, so it wins
      assert.isBelow(args.indexOf("--proxy-server=http://proxy.test:8080"), args.indexOf("--proxy-server=direct://"))
      assert.isFalse(
        ChromiumLauncher.argsFor({ startupWindow: true }, "/p", "pipe").some((arg) => arg.startsWith("--proxy-"))
      )
    }))

  it.effect("gives Firefox's session the proxy with only the bypass list left direct", () =>
    Effect.sync(() => {
      assert.deepStrictEqual(BidiContexts.bidiProxy(http), {
        proxyType: "manual",
        httpProxy: "proxy.test:8080",
        sslProxy: "proxy.test:8080",
        noProxy: ["skip.test", ".internal"]
      })
      assert.deepInclude(BidiContexts.bidiProxy({ ...http, scheme: "socks4", bypass: [] }), {
        socksProxy: "proxy.test:8080",
        socksVersion: 4
      })
    }))

  it.effect("refuses at launch the proxies each backend's contexts refuse", () =>
    Effect.sync(() => {
      const credentials = { username: "u", password: Redacted.make("p") }
      assert.isUndefined(ChromiumLauncher.refuseProxy({ ...http, scheme: "https", credentials }))
      assert.strictEqual(
        ChromiumLauncher.refuseProxy({ ...http, scheme: "socks4" })?.capability,
        "userContexts.proxy.socks4"
      )
      assert.isUndefined(BidiContexts.refuseProxy({ ...http, credentials }))
      assert.strictEqual(BidiContexts.refuseProxy({ ...http, scheme: "https" })?.capability, "userContexts.proxy.https")
      const plain = { ...http, bypass: ["skip.test"] }
      assert.isUndefined(WebKitAutomation.refuseProxy(plain))
      assert.strictEqual(
        WebKitAutomation.refuseProxy({ ...plain, credentials })?.capability,
        "userContexts.proxy.credentials"
      )
      assert.strictEqual(
        WebKitAutomation.refuseProxy({ ...plain, scheme: "https" })?.capability,
        "userContexts.proxy.https"
      )
      assert.strictEqual(WebKitAutomation.refuseProxy(http)?.capability, "userContexts.proxy.bypassSuffix")
    }))
})

/** The files of a startup cache set, as they are in a profile. */
const cacheFiles = [
  "compatibility.ini",
  "startupCache/scriptCache-child.bin",
  "startupCache/scriptCache.bin",
  "startupCache/startupCache.8.little"
]

/** A WebSocket that opens and then says nothing. */
class SilentSocket extends EventTarget {
  readyState = 0
  constructor() {
    super()
    setTimeout(() => {
      this.readyState = 1
      this.dispatchEvent(new Event("open"))
    })
  }
  send() {}
  close() {
    this.readyState = 3
  }
}

/**
 * A Firefox of one build, as far as its profile goes: as it starts it throws away a startup cache another build wrote,
 * and as it quits by itself it writes its own, with files of its profile beside it.
 */
const startupCacheFirefox = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "strider-startup-cache-" })
  const executablePath = `${root}/firefox`
  yield* fs.writeFileString(executablePath, "")
  const state = {
    build: "one",
    /** What each started profile held of a cache before Firefox touched it. */
    found: [] as Array<ReadonlyArray<string>>,
    spans: [] as Array<Tracer.NativeSpan>,
    warnings: [] as Array<string>
  }
  const directory = `${root}/cache/firefox`
  /** Launches, then ends Firefox as `end` says, before the launch's scope closes. */
  const launch = (
    end: "quit" | "crash" | "running" | "asLaunched" = "asLaunched",
    options: {
      readonly leaves?: ReadonlyArray<string>
      readonly empty?: string
      readonly beforeQuit?: Effect.Effect<void>
      readonly startupCacheDirectory?: string
    } = {}
  ) => {
    let profile = ""
    let code: number | undefined
    const stderr = Stream.make(new TextEncoder().encode("WebDriver BiDi listening on ws://127.0.0.1:9222\n"))
      .pipe(Stream.concat(Stream.never))
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.gen(function*() {
        assert(command._tag === "StandardCommand")
        profile = String(command.args[command.args.indexOf("--profile") + 1])
        const found: Array<string> = []
        for (const file of [...cacheFiles, "sizes.json"]) {
          if (yield* fs.exists(`${profile}/${file}`)) found.push(file)
        }
        state.found.push(found)
        const ini = `${profile}/compatibility.ini`
        const theirs = found.includes("compatibility.ini") ? yield* fs.readFileString(ini) : undefined
        if (theirs !== state.build) {
          yield* fs.remove(`${profile}/startupCache`, { recursive: true, force: true })
          yield* fs.writeFileString(ini, state.build)
        }
        return makeHandle({
          pid: ChildProcessSpawner.ProcessId(9000040),
          exitCode: Effect.suspend(() =>
            code === undefined ? Effect.never : Effect.succeed(ChildProcessSpawner.ExitCode(code))
          ),
          isRunning: Effect.sync(() => code === undefined),
          kill: () => Effect.void,
          stdin: Sink.drain,
          stdout: Stream.empty,
          stderr,
          all: stderr,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void)
        })
      }).pipe(Effect.orDie)
    )
    const quit = Effect.gen(function*() {
      yield* fs.makeDirectory(`${profile}/startupCache`, { recursive: true })
      const written = options.leaves ??
        [...cacheFiles.slice(1), "startupCache/webext.sc.lz4", "startupCache/urlCache.bin"]
      for (const file of written) {
        yield* fs.writeFileString(`${profile}/${file}`, file === options.empty ? "" : `${file} of ${state.build}`)
      }
    })
    return Effect.gen(function*() {
      const launched = yield* FirefoxLauncher.launch({
        executablePath,
        startupCacheDirectory: options.startupCacheDirectory ?? directory
      })
      // As the connection does: Firefox is asked to quit unless its profile is to be discarded
      const how = end === "asLaunched" ? launched.temporaryProfile ? "running" : "quit" : end
      if (how !== "running") {
        if (options.beforeQuit) yield* options.beforeQuit
        yield* quit
        code = how === "quit" ? 0 : 11
      }
      return launched.temporaryProfile ? "signaled" : "asked to quit"
    }).pipe(
      Effect.scoped,
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(Socket.WebSocketConstructor, () => new SilentSocket() as never),
      Effect.withTracer(Tracer.make({
        span: (spanOptions) => {
          const span = new Tracer.NativeSpan(spanOptions)
          state.spans.push(span)
          return span
        }
      })),
      Effect.provide(Logger.layer([Logger.make(({ logLevel, message }) => {
        if (logLevel === "Warn") state.warnings.push(String(message))
      })]))
    )
  }
  /** Every file under the cache directory, with its content, by its path there. */
  const kept = Effect.gen(function*() {
    const files: Record<string, string> = {}
    for (const entry of yield* fs.readDirectory(directory, { recursive: true })) {
      if ((yield* fs.stat(`${directory}/${entry}`)).type === "File") {
        files[entry] = yield* fs.readFileString(`${directory}/${entry}`)
      }
    }
    return files
  })
  /** The one set's directory, checked to hold exactly the four files of a build and their sizes. */
  const onlySet = Effect.fnUntraced(function*(build: string) {
    const sets = yield* fs.readDirectory(directory)
    assert.strictEqual(sets.length, 1, String(sets))
    const { [`${sets[0]}/sizes.json`]: sizes, ...files } = yield* kept
    const expected = cacheFiles.map((file) => ({
      name: file.slice(file.lastIndexOf("/") + 1),
      content: file === "compatibility.ini" ? build : `${file} of ${build}`
    }))
    assert.deepStrictEqual(
      files,
      Object.fromEntries(expected.map(({ content, name }) => [`${sets[0]}/${name}`, content]))
    )
    assert.deepStrictEqual(
      JSON.parse(sizes ?? "null"),
      Object.fromEntries(expected.map(({ content, name }) => [name, content.length]))
    )
    return `${directory}/${sets[0]}`
  })
  const cacheUse = () =>
    state.spans.filter((span) => span.name === "Firefox.launch")
      .map((span) => span.attributes.get("browser.launch.startupCache"))
  return { fs, root, directory, executablePath, state, launch, kept, onlySet, cacheUse }
})

describe("Firefox startup cache", () => {
  layer(Layer.mergeAll(NodeServices.layer, NodeSocket.layerWebSocketConstructor), { excludeTestServices: true })(
    (it) => {
      it.effect("fills an empty directory with four files, then launches from them and writes nothing", () =>
        Effect.gen(function*() {
          const firefox = yield* startupCacheFirefox
          assert.strictEqual(yield* firefox.launch(), "asked to quit")
          const set = yield* firefox.onlySet("one")
          assert.strictEqual((yield* firefox.fs.stat(firefox.directory)).mode & 0o777, 0o700)
          const before = (yield* firefox.fs.stat(set)).mtime
          assert.strictEqual(yield* firefox.launch(), "signaled")
          assert.deepStrictEqual(firefox.state.found, [[], cacheFiles])
          assert.deepStrictEqual((yield* firefox.fs.stat(set)).mtime, before)
          assert.strictEqual(yield* firefox.onlySet("one"), set)
          assert.deepStrictEqual(firefox.cacheUse(), ["fill", "reuse"])
          assert.deepStrictEqual(firefox.state.warnings, [])
        }))

      it.effect("fills again when Firefox rejects the set, and drops the old one", () =>
        Effect.gen(function*() {
          const firefox = yield* startupCacheFirefox
          yield* firefox.launch()
          firefox.state.build = "two"
          assert.strictEqual(yield* firefox.launch(), "asked to quit")
          yield* firefox.onlySet("two")
          assert.deepStrictEqual(firefox.cacheUse(), ["fill", "fill"])
          // A set whose own compatibility.ini is another's is replaced by the next one of its build
          const set = yield* firefox.onlySet("two")
          yield* firefox.fs.writeFileString(`${set}/compatibility.ini`, "three")
          assert.strictEqual(yield* firefox.launch(), "asked to quit")
          assert.match(set, /-1$/)
          assert.strictEqual(yield* firefox.onlySet("two"), set.replace(/1$/, "2"))
        }))

      it.effect("leaves no part of a set it can't copy in the profile, and fills instead", () =>
        Effect.gen(function*() {
          const firefox = yield* startupCacheFirefox
          yield* firefox.launch()
          const set = yield* firefox.onlySet("one")
          yield* firefox.fs.remove(`${set}/startupCache.8.little`)
          assert.strictEqual(yield* firefox.launch(), "asked to quit")
          assert.deepStrictEqual(firefox.state.found[1], [])
          yield* firefox.onlySet("one")
        }))

      it.effect("refills a restored set whose script cache is empty despite a matching compatibility.ini", () =>
        Effect.gen(function*() {
          const firefox = yield* startupCacheFirefox
          yield* firefox.launch()
          const set = yield* firefox.onlySet("one")
          yield* firefox.fs.writeFileString(`${set}/scriptCache.bin`, "")
          assert.strictEqual(yield* firefox.launch(), "asked to quit")
          yield* firefox.onlySet("one")
        }))

      it.effect("refills a set whose file was cut short", () =>
        Effect.gen(function*() {
          const firefox = yield* startupCacheFirefox
          yield* firefox.launch()
          const set = yield* firefox.onlySet("one")
          yield* firefox.fs.writeFileString(`${set}/startupCache.8.little`, "cut")
          assert.strictEqual(yield* firefox.launch(), "asked to quit")
          assert.deepStrictEqual(firefox.state.found[1], [])
          yield* firefox.onlySet("one")
        }))

      it.effect("saves no set with an empty file in it", () =>
        Effect.gen(function*() {
          const firefox = yield* startupCacheFirefox
          yield* firefox.launch("quit", { empty: "startupCache/scriptCache.bin" })
          assert.deepStrictEqual(yield* firefox.fs.readDirectory(firefox.directory), [])
          assert.strictEqual(firefox.state.warnings.length, 1, String(firefox.state.warnings))
        }))

      it.effect("leaves one whole set when two launches fill an empty directory at once", () =>
        Effect.gen(function*() {
          const firefox = yield* startupCacheFirefox
          const ends = yield* Effect.all([firefox.launch(), firefox.launch()], { concurrency: "unbounded" })
          assert.deepStrictEqual(ends, ["asked to quit", "asked to quit"])
          yield* firefox.onlySet("one")
          assert.deepStrictEqual(firefox.state.warnings, [])
        }))

      it.effect("keeps a caller's backup beside a set when Firefox updates", () =>
        Effect.gen(function*() {
          const firefox = yield* startupCacheFirefox
          yield* firefox.launch()
          const backup = `${yield* firefox.onlySet("one")}.backup`
          yield* firefox.fs.writeFileString(backup, "saved by the caller")
          firefox.state.build = "two"
          yield* firefox.launch()
          assert.isTrue(yield* firefox.fs.exists(backup))
        }))

      it.effect("keeps the updated build's set when the earlier save finishes cleaning up last", () =>
        Effect.gen(function*() {
          const firefox = yield* startupCacheFirefox
          const published = yield* Deferred.make<void>()
          const resume = yield* Deferred.make<void>()
          // Let the next launch replace the first set between its publication and cleanup.
          const first = yield* firefox.launch().pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...firefox.fs,
              rename: (from, to) =>
                firefox.fs.rename(from, to).pipe(
                  Effect.andThen(Deferred.succeed(published, undefined)),
                  Effect.andThen(Deferred.await(resume))
                )
            }),
            Effect.forkChild
          )
          yield* Deferred.await(published)
          firefox.state.build = "two"
          yield* firefox.launch().pipe(Effect.ensuring(Deferred.succeed(resume, undefined)))
          yield* Fiber.join(first)
          yield* firefox.onlySet("two")
        }))

      it.effect("keeps another launch's repair if publishing its own repair fails", () =>
        Effect.gen(function*() {
          const firefox = yield* startupCacheFirefox
          yield* firefox.launch()
          const set = yield* firefox.onlySet("one")
          yield* firefox.fs.writeFileString(`${set}/scriptCache.bin`, "cut")
          const ready = yield* Deferred.make<void>()
          const resume = yield* Deferred.make<void>()
          const first = yield* firefox.launch("quit", {
            beforeQuit: Deferred.succeed(ready, undefined).pipe(Effect.andThen(Deferred.await(resume)))
          }).pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...firefox.fs,
              rename: (from, to) =>
                from.endsWith("/set")
                  ? Effect.fail(PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "rename",
                    pathOrDescriptor: to
                  }))
                  : firefox.fs.rename(from, to)
            }),
            Effect.forkChild
          )
          yield* Deferred.await(ready)
          // Both launches rejected the damaged directory, but the second finishes first.
          yield* firefox.launch()
          const repaired = yield* firefox.onlySet("one")
          assert.notStrictEqual(repaired, set)
          yield* Deferred.succeed(resume, undefined)
          yield* Fiber.join(first)
          assert.strictEqual(yield* firefox.onlySet("one"), repaired)
        }))

      it.effect("leaves one whole set, and warns of nothing, when two launches repair the same damaged set", () =>
        Effect.gen(function*() {
          const firefox = yield* startupCacheFirefox
          yield* firefox.launch()
          const set = yield* firefox.onlySet("one")
          yield* firefox.fs.writeFileString(`${set}/scriptCache.bin`, "cut")
          const ready = yield* Deferred.make<void>()
          const resume = yield* Deferred.make<void>()
          const first = yield* firefox.launch("quit", {
            beforeQuit: Deferred.succeed(ready, undefined).pipe(Effect.andThen(Deferred.await(resume)))
          }).pipe(Effect.forkChild)
          yield* Deferred.await(ready)
          yield* firefox.launch()
          yield* Deferred.succeed(resume, undefined)
          yield* Fiber.join(first)
          assert.strictEqual(yield* firefox.onlySet("one"), set.replace(/1$/, "2"))
          assert.deepStrictEqual(firefox.state.warnings, [])
        }))

      it.effect("starts from the set saved last, so an outdated one beside a damaged one doesn't block its repair", () =>
        Effect.gen(function*() {
          const firefox = yield* startupCacheFirefox
          yield* firefox.launch()
          const outdated = yield* firefox.onlySet("one")
          const aside = `${firefox.root}/aside`
          yield* firefox.fs.rename(outdated, aside)
          firefox.state.build = "two"
          yield* firefox.launch()
          const current = yield* firefox.onlySet("two")
          yield* firefox.fs.rename(aside, outdated)
          yield* firefox.fs.utimes(outdated, new Date(0), new Date(0))
          yield* firefox.fs.writeFileString(`${current}/scriptCache.bin`, "cut")
          yield* firefox.launch()
          assert.isTrue(yield* firefox.fs.exists(current.replace(/1$/, "2")))
          assert.deepStrictEqual(firefox.state.warnings, [])
        }))

      it.effect("takes nothing from a set whose name another one took while it was copied", () =>
        Effect.gen(function*() {
          const firefox = yield* startupCacheFirefox
          yield* firefox.launch()
          const set = yield* firefox.onlySet("one")
          const { fs } = firefox
          let replaced = false
          const replace = Effect.gen(function*() {
            replaced = true
            const aside = `${firefox.root}/aside`
            yield* fs.rename(set, aside)
            yield* fs.copy(aside, set)
            yield* fs.utimes(set, new Date(0), new Date(0))
          })
          const end = yield* firefox.launch().pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              copyFile: (from, to) =>
                fs.copyFile(from, to).pipe(
                  Effect.andThen(replaced || !from.startsWith(set) ? Effect.void : replace)
                )
            })
          )
          assert.strictEqual(end, "asked to quit")
          assert.deepStrictEqual(firefox.state.found[1], [])
        }))

      it.effect("preserves a caller's directory at a set's name even when it contains no cache files", () =>
        Effect.gen(function*() {
          const firefox = yield* startupCacheFirefox
          yield* firefox.launch()
          const set = yield* firefox.onlySet("one")
          yield* firefox.fs.remove(set, { recursive: true })
          yield* firefox.fs.makeDirectory(set)
          const notes = `${set}/notes.txt`
          yield* firefox.fs.writeFileString(notes, "caller notes")
          yield* firefox.launch()
          assert.isTrue(yield* firefox.fs.exists(notes))
          assert.strictEqual(yield* firefox.fs.readFileString(notes), "caller notes")
        }))

      it.effect("keeps a caller's file beside the cache files when Firefox rejects the build", () =>
        Effect.gen(function*() {
          const firefox = yield* startupCacheFirefox
          yield* firefox.launch()
          const set = yield* firefox.onlySet("one")
          const backup = `${set}/compatibility.ini.backup`
          yield* firefox.fs.copyFile(`${set}/compatibility.ini`, backup)
          firefox.state.build = "two"
          yield* firefox.launch()
          assert.isTrue(yield* firefox.fs.exists(backup))
          assert.strictEqual(yield* firefox.fs.readFileString(backup), "one")
        }))

      it.effect("saves at the next number when a caller's file has a set's name, and leaves the file", () =>
        Effect.gen(function*() {
          const firefox = yield* startupCacheFirefox
          yield* firefox.launch()
          const set = yield* firefox.onlySet("one")
          yield* firefox.fs.remove(set, { recursive: true })
          yield* firefox.fs.writeFileString(set, "caller file")
          assert.strictEqual(yield* firefox.launch(), "asked to quit")
          assert.strictEqual(yield* firefox.fs.readFileString(set), "caller file")
          assert.strictEqual(yield* firefox.launch(), "signaled")
          assert.deepStrictEqual(firefox.state.found[2], cacheFiles)
          assert.isTrue(yield* firefox.fs.exists(set.replace(/1$/, "2")))
          assert.deepStrictEqual(firefox.state.warnings, [])
        }))

      it.effect("leaves a symbolic link at a set's name, and what it points to", () =>
        Effect.gen(function*() {
          const firefox = yield* startupCacheFirefox
          yield* firefox.launch()
          const set = yield* firefox.onlySet("one")
          const elsewhere = `${firefox.root}/elsewhere`
          yield* firefox.fs.rename(set, elsewhere)
          yield* firefox.fs.symlink(elsewhere, set)
          assert.strictEqual(yield* firefox.launch(), "asked to quit")
          assert.strictEqual(yield* firefox.fs.readLink(set), elsewhere)
          assert.strictEqual((yield* firefox.fs.readDirectory(elsewhere)).length, cacheFiles.length + 1)
          assert.deepStrictEqual(firefox.state.warnings, [])
        }))

      it.effect("warns once when publishing fails with nothing at the name", () =>
        Effect.gen(function*() {
          const firefox = yield* startupCacheFirefox
          yield* firefox.launch().pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...firefox.fs,
              rename: (from, to) =>
                from.endsWith("/set")
                  ? Effect.fail(PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "rename",
                    pathOrDescriptor: to
                  }))
                  : firefox.fs.rename(from, to)
            })
          )
          assert.deepStrictEqual(yield* firefox.fs.readDirectory(firefox.directory), [])
          assert.strictEqual(firefox.state.warnings.length, 1, String(firefox.state.warnings))
        }))

      it.effect("costs one slow launch when an outdated set is newer than a damaged current one", () =>
        Effect.gen(function*() {
          const firefox = yield* startupCacheFirefox
          yield* firefox.launch()
          const outdated = yield* firefox.onlySet("one")
          const aside = `${firefox.root}/aside`
          yield* firefox.fs.rename(outdated, aside)
          firefox.state.build = "two"
          yield* firefox.launch()
          const current = yield* firefox.onlySet("two")
          yield* firefox.fs.rename(aside, outdated)
          const later = new Date(Date.now() + 60_000)
          yield* firefox.fs.utimes(outdated, later, later)
          yield* firefox.fs.writeFileString(`${current}/scriptCache.bin`, "cut")
          assert.strictEqual(yield* firefox.launch(), "asked to quit")
          assert.isFalse(yield* firefox.fs.exists(outdated))
          assert.strictEqual(yield* firefox.launch(), "signaled")
          assert.deepStrictEqual(firefox.state.found.at(-1), cacheFiles)
          assert.deepStrictEqual(firefox.state.warnings, [])
        }))

      it.effect("leaves a rejected set that got a caller's file while Firefox ran", () =>
        Effect.gen(function*() {
          const firefox = yield* startupCacheFirefox
          yield* firefox.launch()
          const set = yield* firefox.onlySet("one")
          firefox.state.build = "two"
          const notes = `${set}/notes.txt`
          yield* firefox.launch("quit", {
            beforeQuit: firefox.fs.writeFileString(notes, "caller notes").pipe(Effect.orDie)
          })
          assert.strictEqual(yield* firefox.fs.readFileString(notes), "caller notes")
          assert.strictEqual(yield* firefox.fs.readFileString(`${set}/compatibility.ini`), "one")
          assert.strictEqual((yield* firefox.fs.readDirectory(firefox.directory)).length, 2)
          assert.deepStrictEqual(firefox.state.warnings, [])
        }))

      it.effect("saves nothing from a Firefox that crashed, didn't exit, or didn't write all four files", () =>
        Effect.gen(function*() {
          const firefox = yield* startupCacheFirefox
          yield* firefox.launch("crash")
          yield* firefox.launch("running")
          yield* firefox.launch("quit", { leaves: cacheFiles.slice(2) })
          assert.deepStrictEqual(yield* firefox.fs.readDirectory(firefox.directory), [])
          assert.strictEqual(firefox.state.warnings.length, 3, String(firefox.state.warnings))
        }))

      it.effect("refuses, before Firefox starts, a userDataDir beside it and a directory that can't be created", () =>
        Effect.gen(function*() {
          const firefox = yield* startupCacheFirefox
          const both = yield* FirefoxLauncher.launch({
            executablePath: firefox.executablePath,
            startupCacheDirectory: firefox.directory,
            userDataDir: `${firefox.root}/profile`
          }).pipe(flipLaunch)
          assert.strictEqual(both.reason._tag, "InvalidInput")
          assert.isFalse(yield* firefox.fs.exists(firefox.directory))
          const file = yield* firefox.launch("asLaunched", { startupCacheDirectory: firefox.executablePath }).pipe(
            flipLaunch
          )
          assert.strictEqual(file.reason._tag, "ProfileUnavailable")
          assert.deepStrictEqual(firefox.state.found, [])
        }))

      it.effect("records the directory a set is made in while it exists, for a program killed meanwhile", () =>
        Effect.gen(function*() {
          const firefox = yield* startupCacheFirefox
          const recorded: Array<readonly [string, string, boolean]> = []
          const record = (change: string) => (item: Ledger.Item) =>
            item._tag === "Directory" && item.path.startsWith(`${firefox.directory}/`)
              ? Effect.flatMap(firefox.fs.exists(item.path).pipe(Effect.orDie), (exists) =>
                Effect.sync(() => {
                  recorded.push([change, item.path.slice(firefox.directory.length + 1), exists])
                }))
              : Effect.void
          yield* firefox.launch().pipe(
            Effect.provideService(Ledger.CurrentLedger, { add: record("add"), remove: record("remove") })
          )
          yield* firefox.onlySet("one")
          const name = recorded[0]?.[1] ?? ""
          assert.match(name, /^\.saving-/)
          assert.deepStrictEqual(recorded, [["add", name, true], ["remove", name, false]])
        }))

      it.effect.skipIf(process.getuid?.() === 0)(
        "uses a set in a read-only directory, and only warns when it can't save one",
        () =>
          Effect.gen(function*() {
            const firefox = yield* startupCacheFirefox
            yield* firefox.fs.makeDirectory(firefox.directory, { recursive: true })
            yield* firefox.fs.chmod(firefox.directory, 0o500)
            yield* firefox.launch()
            assert.strictEqual(firefox.state.warnings.length, 1, String(firefox.state.warnings))
            yield* firefox.fs.chmod(firefox.directory, 0o700)
            yield* firefox.launch()
            yield* firefox.fs.chmod(firefox.directory, 0o500)
            assert.strictEqual(yield* firefox.launch(), "signaled")
            yield* firefox.fs.chmod(firefox.directory, 0o700)
          })
      )
    }
  )
})
