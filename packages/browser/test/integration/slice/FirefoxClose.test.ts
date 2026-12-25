/**
 * How a launched Firefox ends as its layer closes: signaled on a temporary profile, which is deleted anyway, and asked
 * to quit, so that it saves its profile, on a `userDataDir`.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { assert, describe, it } from "@effect/vitest"
import { Browser, ConsoleMessage, Download, Target } from "@usestrider/browser"
import { Firefox } from "@usestrider/browser/firefox"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import * as Scope from "effect/Scope"
import * as Socket from "effect/socket/Socket"
import * as Stream from "effect/Stream"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { firefox } from "../browsers.ts"

const timeout = 60_000

const directory = Effect.acquireRelease(
  Effect.sync(() => fs.mkdtempSync(path.join(os.tmpdir(), "strider-firefox-close-"))),
  (made) => Effect.sync(() => fs.rmSync(made, { recursive: true, force: true }))
)

/** A launched Firefox's layer, with the methods it is sent and the process it starts. */
const observed = (options?: { readonly userDataDir?: string }) => {
  const sent: Array<string> = []
  const processes: Array<ChildProcessSpawner.ChildProcessHandle> = []
  const sockets = Layer.effect(Socket.WebSocketConstructor)(
    Effect.map(
      Socket.WebSocketConstructor,
      (make): typeof Socket.WebSocketConstructor.Service => (url, settings) => {
        const socket = make(url, settings)
        const send = socket.send.bind(socket)
        socket.send = (data: any) => {
          sent.push(JSON.parse(String(data)).method)
          send(data)
        }
        return socket
      }
    )
  ).pipe(Layer.provide(NodeSocket.layerWebSocketConstructor))
  const spawner = Layer.effect(ChildProcessSpawner.ChildProcessSpawner)(
    Effect.map(
      ChildProcessSpawner.ChildProcessSpawner,
      (real) =>
        ChildProcessSpawner.make((command) =>
          Effect.tap(real.spawn(command), (handle) => Effect.sync(() => processes.push(handle)))
        )
    )
  ).pipe(Layer.provideMerge(NodeServices.layer))
  const layer = Firefox.layer({ executablePath: firefox.executable, ...options }).pipe(
    Layer.provide(Layer.mergeAll(spawner, sockets))
  )
  /** The browser's exit: its code, or the signal that ended it. */
  const exit = Effect.suspend(() => processes.at(-1)!.exitCode).pipe(
    Effect.map((code) => `code ${code}`),
    Effect.catch((error) => Effect.succeed(String(error.reason.cause)))
  )
  return { layer, sent, exit }
}

const closedBy = new Target.BrowserClosed({}) satisfies Target.CloseReason

const reasonOf = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(effect), (error) => (error as Target.TargetGone).reason)

describe("Closing a launched Firefox's layer", () => {
  it.live(
    "signals a Firefox on a temporary profile, sending neither browser.close nor session.end",
    () =>
      Effect.gen(function*() {
        const { exit, layer, sent } = observed()
        yield* Browser.newPage().pipe(Effect.scoped, Effect.provide(layer))
        assert.notInclude(sent, "browser.close")
        assert.notInclude(sent, "session.end")
        assert.include(yield* exit, "SIGTERM")
      }),
    timeout
  )

  it.live("lets Firefox quit on a temporary profile when the caller closes the browser", () =>
    Effect.gen(function*() {
      const { exit, layer, sent } = observed()
      yield* Effect.flatMap(Browser.Browser, (browser) => browser.close).pipe(Effect.provide(layer))
      assert.include(sent, "browser.close")
      assert.strictEqual(yield* exit, "code 0")
    }), timeout)

  it.live("asks a Firefox on a kept profile to quit, and waits for it to exit by itself", () =>
    Effect.gen(function*() {
      const { exit, layer, sent } = observed({ userDataDir: yield* directory })
      yield* Browser.newPage().pipe(Effect.scoped, Effect.provide(layer))
      assert.include(sent, "browser.close")
      assert.strictEqual(yield* exit, "code 0")
    }).pipe(Effect.scoped), timeout)

  it.live("ends what was held open with BrowserClosed, and keeps a finished download", () =>
    Effect.gen(function*() {
      const downloads = yield* directory
      const scope = yield* Scope.make()
      // What the case opens lives in a scope of its own, closed after the layer's
      const own = yield* Effect.scope
      const context = yield* Layer.buildWithScope(observed().layer, scope)
      const held = yield* Effect.gen(function*() {
        const browser = yield* Browser.Browser
        const userContext = yield* browser.newContext({ downloads: { directory: downloads } })
        const page = yield* userContext.newPage
        yield* page.goto("data:text/html,<a download='kept.txt' href='data:text/plain,kept'>file</a>")
        const next = yield* Download.next(page)
        yield* page.locator("a").click()
        const file = yield* (yield* next).path
        const handle = yield* page.evaluateHandle(() => document.body)
        const messages = yield* ConsoleMessage.stream(page)
        const drained = yield* Effect.forkDetach(Stream.runDrain(messages))
        return { browser, userContext, page, handle, drained, file }
      }).pipe(Effect.provide(context), Scope.provide(own))
      yield* Scope.close(scope, Exit.void)
      assert.deepStrictEqual(yield* held.browser.closed, closedBy)
      assert.deepStrictEqual(yield* held.userContext.closed, closedBy)
      assert.deepStrictEqual(yield* held.page.closed, closedBy)
      assert.deepStrictEqual(yield* reasonOf(held.page.title), closedBy)
      // A new page asks the browser, so it fails at the connection that is gone
      const refused = yield* Effect.flip(held.userContext.newPage)
      assert.include(refused.message, "connectionLost")
      const realmGone = new Target.RealmDestroyed({}) satisfies Target.CloseReason
      assert.deepStrictEqual(yield* reasonOf(held.handle.evaluate((body) => body.childElementCount)), realmGone)
      assert.deepStrictEqual(yield* reasonOf(Fiber.join(held.drained)), closedBy)
      assert.strictEqual(fs.readFileSync(held.file, "utf8"), "kept")
    }).pipe(Effect.scoped), timeout)
})
