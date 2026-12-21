/**
 * Stock WebKit launched in automation mode, through the public layer: `WebKit.layer`
 * with WebKitGTK's MiniBrowser (`browsers.ts`), a browser process per context, on an X server this process's
 * environment names (`stockWebKit.ts`), with Node's sockets (`sockets.ts`).
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, layer } from "@effect/vitest"
import {
  AutoResolution,
  Browser,
  Deadline,
  Dialog,
  Expect,
  FileChooser,
  FileInput,
  Page,
  Route
} from "@usestrider/browser"
import { SocketConnector } from "@usestrider/browser/protocol"
import { WebKit } from "@usestrider/browser/webkit"
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as FileSystem from "effect/FileSystem"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import type * as CommandLine from "effect/process/CommandLine"
import * as Random from "effect/Random"
import * as Redacted from "effect/Redacted"
import { execFileSync } from "node:child_process"
import * as http from "node:http"
import { createServer, type Server, type Socket } from "node:net"
import { pathToFileURL } from "node:url"
import * as BrowserImpl from "../../src/internal/browser.ts"
import * as GVariant from "../../src/internal/gvariant.ts"
import * as Launch from "../../src/internal/launch.ts"
import * as WebKitAdapter from "../../src/internal/webkitAdapter.ts"
import * as WebKitAutomation from "../../src/internal/webkitAutomation.ts"
import * as InspectorSocket from "../../src/internal/webkitInspectorSocket.ts"
import { site } from "./adapter/harness.ts"
import { webkitgtk } from "./browsers.ts"
import { socketConnector } from "./sockets.ts"
import { useXvfb } from "./stockWebKit.ts"

/** A child process's argument or environment value as the test wrote it. */
const plain = (word: CommandLine.Word): string => Redacted.isRedacted(word) ? Redacted.value(word) : word

const timeout = 90_000

const fixtureUrl = (origin: string, html: string) => `${origin}/fixture?html=${encodeURIComponent(html)}`

/** The reason a failed effect gave. */
const reasonOf = <A, E>(exit: Exit.Exit<A, E>) => {
  assert.isTrue(Exit.isFailure(exit), "expected a failure")
  return (Exit.isFailure(exit) ? Option.getOrUndefined(Exit.findErrorOption(exit)) : undefined) as
    | {
      readonly _tag: string
      readonly reason?: {
        readonly _tag: string
        readonly capability?: string
        readonly requested?: { readonly width: number; readonly height: number }
        readonly actual?: { readonly width: number; readonly height: number }
      }
    }
    | undefined
}

/** A page whose Content-Security-Policy forbids eval and its inline script. */
const cspPage = "<title>Policy</title><h1>Policy</h1><script>document.title = 'Ran'</script>"

/**
 * A function whose declaration is over 128 KiB once JSON-encoded twice, as the attached inspector sends it: a string
 * of quotes, backslashes, newlines and non-ASCII text, whose length it returns.
 */
const large = (() => {
  const text = "\"\\\né漢😀".repeat(20_000)
  return { fn: new Function(`return ${JSON.stringify(text)}.length`) as () => number, length: text.length }
})()

/** The MiniBrowser launched for an effect, on an X server of the effect's own. */
const launched = Effect.fnUntraced(function*<A, E, R>(effect: Effect.Effect<A, E, R>) {
  yield* useXvfb()
  return yield* effect.pipe(
    Effect.provide(
      WebKit.layer({ executablePath: webkitgtk.executable }).pipe(
        Layer.provide(Layer.mergeAll(NodeServices.layer, socketConnector))
      )
    )
  )
}, Effect.scoped)

/** Thread names from the WebKit web processes descended from this test worker. */
const webProcessThreads = Effect.fnUntraced(function*(
  fs: FileSystem.FileSystem,
  pid: string
): Effect.fn.Return<ReadonlyArray<string>> {
  const command = yield* fs.readFileString(`/proc/${pid}/cmdline`).pipe(Effect.orElseSucceed(() => ""))
  if (command.split("\0", 1)[0]?.endsWith("/WebKitWebProcess")) {
    const tids = yield* fs.readDirectory(`/proc/${pid}/task`).pipe(Effect.orElseSucceed(() => []))
    return yield* Effect.forEach(tids, (tid) =>
      fs.readFileString(`/proc/${pid}/task/${tid}/comm`).pipe(
        Effect.map((name) => name.trim()),
        Effect.orElseSucceed(() => "")
      ))
  }
  const children = yield* fs.readFileString(`/proc/${pid}/task/${pid}/children`).pipe(
    Effect.orElseSucceed(() => "")
  )
  return (yield* Effect.forEach(children.match(/\d+/g) ?? [], (child) => webProcessThreads(fs, child))).flat()
})

/** Register cleanup before binding, including failed or interrupted binds. */
const listen = Effect.fnUntraced(function*(server: Server, port: number) {
  yield* Effect.addFinalizer(() => Effect.sync(() => server.close()))
  yield* Effect.callback<void, Error>((resume) => {
    server.once("error", (error) => resume(Effect.fail(error)))
    server.listen(port, "127.0.0.1", () => resume(Effect.void))
  })
})

/** Acquire a fixture port before launch; only an occupied candidate permits another allocation. */
const silentListener = Effect.fnUntraced(function*(
  onConnection: (socket: Socket) => void,
  firstCandidate?: number
) {
  let first = firstCandidate
  return yield* Effect.suspend(() =>
    Effect.gen(function*() {
      const port = first ?? (yield* Random.nextIntBetween(49152, 65535))
      first = undefined
      const sockets = new Set<Socket>()
      const server = createServer((socket) => {
        sockets.add(socket)
        socket.on("close", () => sockets.delete(socket))
        socket.on("error", () => {})
        onConnection(socket)
      })
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const socket of sockets) socket.destroy()
        })
      )
      yield* listen(server, port)
      return port
    })
  ).pipe(Effect.retry({
    while: (error) => "code" in error && error.code === "EADDRINUSE",
    times: 8
  }))
})

const silentListenerCases = [
  { name: "sends 1 real silent listener nothing", collisions: 1, before: 0, repeat: false },
  { name: "sends 2 real silent listeners nothing", collisions: 2, before: 0, repeat: false },
  {
    name: "sends 1 real silent listener nothing, its first fixture candidate and launch choice already taken",
    collisions: 1,
    before: 1,
    repeat: false
  },
  {
    name: "sends 1 real silent listener nothing when its occupied port is chosen twice",
    collisions: 1,
    before: 0,
    repeat: true
  }
]

describe("Stock WebKit, launched in automation mode", () => {
  layer(NodeServices.layer, { excludeTestServices: true, timeout })((it) => {
    it.effect(
      "hides or closes every unlisted startup window in a context launched with a URL",
      () =>
        Effect.gen(function*() {
          yield* useXvfb()
          const served = yield* site
          const base = yield* Layer.build(socketConnector)
          const sockets = yield* Effect.provide(SocketConnector.SocketConnector, base)
          const sessions: Array<{ first: Array<string>; gone: Array<string> }> = []
          const observed: SocketConnector.SocketConnector = {
            connect: Effect.fnUntraced(function*(endpoint) {
              const connection = yield* sockets.connect(endpoint)
              const session = { first: [] as Array<string>, gone: [] as Array<string> }
              sessions.push(session)
              const requests = new Map<number, { method: string; params: { handle?: string } }>()
              const read = InspectorSocket.makeFrameReader()
              const write: typeof connection.write = (chunk) => {
                if (chunk instanceof Uint8Array) {
                  const nul = chunk.indexOf(0, 5)
                  if (new TextDecoder().decode(chunk.subarray(5, nul)) === "SendMessageToBackend") {
                    const values = GVariant.decode("(tts)", chunk.subarray(nul + 1), true) as ReadonlyArray<
                      GVariant.Value
                    >
                    const message = JSON.parse(values[2] as string)
                    requests.set(message.id, message)
                  }
                }
                return connection.write(chunk)
              }
              return {
                ...connection,
                write,
                writeAll: (chunks) => Effect.forEach(chunks, write, { discard: true }),
                pull: connection.pull.pipe(Effect.tap((chunk) =>
                  Effect.sync(() => {
                    for (
                      const frame of chunk.flatMap((part) =>
                        read(typeof part === "string" ? new TextEncoder().encode(part) : part)
                      )
                    ) {
                      if (frame._tag !== "SendMessageToFrontend") continue
                      const message = JSON.parse(frame.message)
                      const request = requests.get(message.id)
                      if (message.result === undefined || request === undefined) continue
                      if (request.method === "Automation.getBrowsingContexts" && session.first.length === 0) {
                        session.first = message.result.contexts.map((context: { handle: string }) => context.handle)
                      }
                      if (
                        request.method === "Automation.hideWindowOfBrowsingContext" ||
                        request.method === "Automation.closeBrowsingContext"
                      ) {
                        session.gone.push(request.params.handle!)
                      }
                    }
                  })
                ))
              }
            })
          }
          yield* Effect.gen(function*() {
            const context = yield* Browser.newContext()
            assert.deepStrictEqual(yield* context.pages, [])
            const session = sessions[1]!
            assert.isNotEmpty(session.first, "the context process must report its startup window")
            // All its startup windows are absent from context.pages, so none may remain visible to the user.
            for (const handle of session.first) assert.include(session.gone, handle)
          }).pipe(Effect.provide(
            WebKit.layer({
              executablePath: webkitgtk.executable,
              args: [served.origin]
            }).pipe(Layer.provide(Layer.mergeAll(
              NodeServices.layer,
              Layer.succeed(SocketConnector.SocketConnector, observed)
            )))
          ))
        }).pipe(Effect.scoped),
      timeout
    )

    it.effect(
      "reports refusal when a chooser's input cannot be identified",
      () =>
        launched(Effect.gen(function*() {
          const served = yield* site
          const page = yield* Browser.newPage()
          yield* page.goto(
            fixtureUrl(
              served.origin,
              `<div id="host"></div><button>Pick</button><p id="out">none</p><script>
            const root = document.getElementById("host").attachShadow({ mode: "closed" })
            root.innerHTML = '<label for="file">File</label><input id="file" type="file">'
            document.querySelector("button").onclick = () => root.querySelector("label").click()
            root.querySelector("input").onchange = (event) => {
              document.getElementById("out").textContent = event.target.files[0].name
            }
          </script>`
            ),
            { waitUntil: "load" }
          )
          yield* FileChooser.handle(page, FileChooser.choose(FileInput.local(import.meta.filename)))
          // A label activates the input without calling its wrapped click method, and a closed shadow root hides
          // the input from the window's click listener
          const resolution = yield* AutoResolution.next(page, { subject: "FileChooser" })
          yield* page.getByRole("button", { name: "Pick", exact: true }).click()
          assert.strictEqual((yield* resolution).decision, "cancel")
          assert.strictEqual(yield* page.locator("#out").readText, "none")
        })),
      timeout
    )

    it.effect(
      "keeps an upload on its bound input when another element is removed during node resolution",
      () =>
        Effect.scoped(Effect.gen(function*() {
          yield* useXvfb()
          let beforeResolve: Effect.Effect<void> = Effect.void
          let changed = false
          const backend = BrowserImpl.layer((sink) =>
            Effect.gen(function*() {
              const group = yield* WebKitAutomation.start({
                executablePath: webkitgtk.executable,
                wrapAutomation: (transport) => ({
                  ...transport,
                  send: Effect.fnUntraced(function*(message: string) {
                    const command = JSON.parse(message)
                    if (
                      !changed && command.method === "Automation.evaluateJavaScriptFunction" &&
                      command.params.function.startsWith("function(path)")
                    ) {
                      changed = true
                      yield* beforeResolve
                    }
                    yield* transport.send(message)
                  })
                })
              })
              return yield* WebKitAdapter.connect(group.transport, { sink, ownership: "launched", automation: group })
            })
          )
          yield* Effect.gen(function*() {
            const { origin } = yield* site
            const fs = yield* FileSystem.FileSystem
            const dir = yield* fs.makeTempDirectoryScoped({ prefix: "strider-node-path-" })
            yield* fs.writeFileString(`${dir}/note.txt`, "abc")
            const page = yield* Browser.newPage()
            yield* page.goto(
              fixtureUrl(
                origin,
                "<div id=\"remove\"></div> text <!-- comment --><input type=\"file\" id=\"target\"><input type=\"file\" id=\"other\">"
              )
            )
            beforeResolve = page.evaluateInMainWorld(() => document.getElementById("remove")!.remove()).pipe(
              Effect.orDie
            )
            const exit = yield* page.locator("#target").setInputFiles(FileInput.local(`${dir}/note.txt`)).pipe(
              Effect.exit
            )
            assert(changed, "the DOM change must happen between path capture and resolution")
            const files = yield* page.evaluateInMainWorld(() => ({
              target: (document.getElementById("target") as HTMLInputElement).files!.length,
              other: (document.getElementById("other") as HTMLInputElement).files!.length
            }))
            assert.strictEqual(files.other, 0, "a changed path must never redirect the upload to another input")
            if (Exit.isSuccess(exit)) assert.strictEqual(files.target, 1)
          }).pipe(Effect.provide(backend.pipe(Layer.provide(socketConnector))))
        })),
      timeout
    )

    it.effect(
      "removes temporary node identity marks after success, mismatch, interruption and document replacement",
      () =>
        Effect.scoped(Effect.gen(function*() {
          yield* useXvfb()
          let beforeResolve: Effect.Effect<void> = Effect.void
          let armed = false
          const backend = BrowserImpl.layer((sink) =>
            Effect.gen(function*() {
              const group = yield* WebKitAutomation.start({
                executablePath: webkitgtk.executable,
                wrapAutomation: (transport) => ({
                  ...transport,
                  send: Effect.fnUntraced(function*(message: string) {
                    const command = JSON.parse(message)
                    if (
                      armed && command.method === "Automation.evaluateJavaScriptFunction" &&
                      command.params.function.startsWith("function(path)")
                    ) {
                      armed = false
                      yield* beforeResolve
                    }
                    yield* transport.send(message)
                  })
                })
              })
              return yield* WebKitAdapter.connect(group.transport, { sink, ownership: "launched", automation: group })
            })
          )
          yield* Effect.gen(function*() {
            const { origin } = yield* site
            const fs = yield* FileSystem.FileSystem
            const dir = yield* fs.makeTempDirectoryScoped({ prefix: "strider-node-path-" })
            yield* fs.writeFileString(`${dir}/note.txt`, "abc")
            for (const phase of ["success", "mismatch", "interruption", "document replacement"] as const) {
              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* Browser.newPage()
                yield* page.goto(
                  fixtureUrl(
                    origin,
                    "<div id=\"remove\"></div><input type=\"file\" id=\"target\"><input type=\"file\" id=\"other\">"
                  ),
                  { waitUntil: "load" }
                )
                yield* page.evaluateInMainWorld(() => {
                  ;(window as any).retained = document.getElementById("target")
                })
                const arrived = yield* Deferred.make<void>()
                beforeResolve = Effect.gen(function*() {
                  const visible = yield* page.evaluateInMainWorld(() => {
                    const node = (window as any).retained
                    return {
                      names: Object.getOwnPropertyNames(node).filter((name) => name.startsWith("__strider_node_")),
                      keys: Object.keys(node).filter((name) => name.startsWith("__strider_node_")),
                      json: JSON.stringify(node),
                      html: node.outerHTML
                    }
                  })
                  assert.strictEqual(visible.names.length, 1, "the resolution must have installed its mark")
                  assert.deepStrictEqual(visible.keys, [])
                  assert(!visible.json.includes("__strider_node_"))
                  assert(!visible.html.includes("__strider_node_"))
                  assert(!(yield* page.snapshot()).text.includes("__strider_node_"))
                  if (phase === "mismatch") {
                    yield* page.evaluateInMainWorld(() => document.getElementById("remove")!.remove())
                  } else if (phase === "document replacement") {
                    yield* page.evaluateInMainWorld(() => {
                      document.open()
                      document.write("<p>replacement</p>")
                      document.close()
                    })
                  }
                  yield* Deferred.succeed(arrived, undefined)
                  if (phase === "interruption") return yield* Effect.never
                }).pipe(Effect.orDie)
                armed = true
                const upload = yield* page.locator("#target").setInputFiles(FileInput.local(`${dir}/note.txt`))
                  .pipe(Effect.forkScoped)
                yield* Deferred.await(arrived).pipe(Effect.timeout("2 seconds"))
                if (phase === "interruption") yield* Fiber.interrupt(upload).pipe(Effect.timeout("2 seconds"))
                else yield* Fiber.await(upload)
                assert.deepStrictEqual(
                  yield* page.evaluateInMainWorld(() =>
                    Object.getOwnPropertyNames((window as any).retained)
                      .filter((name) => name.startsWith("__strider_node_"))
                  ),
                  [],
                  phase
                )
              }))
            }
          }).pipe(Effect.provide(backend.pipe(Layer.provide(socketConnector))))
        })),
      timeout
    )

    it.effect(
      "keeps keyboard input usable after refusing a key before dispatch",
      () =>
        launched(Effect.gen(function*() {
          const served = yield* site
          const page = yield* Browser.newPage()
          yield* page.goto(fixtureUrl(served.origin, "<input id=target>"))
          yield* page.locator("#target").focus()
          const refused = yield* page.keyboard.press("CapsLock").pipe(Effect.exit)
          assert.strictEqual(reasonOf(refused)?.reason?._tag, "Unsupported")
          yield* page.keyboard.press("a")
          yield* page.locator("#target").pipe(Expect.toHaveValue("a"))
        })),
      timeout
    )

    it.effect(
      "keeps child snapshot text when time origin reads differ by one millisecond",
      () =>
        launched(Effect.gen(function*() {
          const served = yield* site
          const page = yield* Browser.newPage()
          // Model the two adjacent time-origin values observed for one loaded srcdoc document.
          // Every Automation/inspector pair differs, without a navigation or a timing dependency.
          const child = `<h2>child heading</h2><script>
          let reads = 0;
          const origin = performance.timeOrigin;
          Object.defineProperty(performance, "timeOrigin", {
            get() { return origin + (reads++ % 2); }
          });
        </script>`
          yield* page.goto(
            fixtureUrl(served.origin, `<iframe srcdoc="${child.replaceAll("\"", "&quot;")}"></iframe>`),
            {
              waitUntil: "load"
            }
          )
          const snapshot = yield* page.snapshot()
          assert.include(snapshot.text, "child heading")
        })),
      timeout
    )

    for (const { before, collisions, name, repeat } of silentListenerCases) {
      it.effect(
        `${name}, and starts the real MiniBrowser owned on another port`,
        () =>
          Effect.gen(function*() {
            yield* useXvfb()
            const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
            const received: Array<number> = []
            let accepted = 0
            const ports: Array<number> = []
            const random = yield* Random.Random
            const contact = (socket: Socket) => {
              accepted++
              socket.on("data", (data) => received.push(data.length))
            }
            const earlier: Array<number> = []
            const listeners: Array<number> = []
            for (let i = 0; i < before; i++) earlier.push(yield* silentListener(contact))
            for (let i = 0; i < collisions; i++) {
              // The regression deliberately makes fixture allocation encounter an occupied candidate too.
              listeners.push(yield* silentListener(contact, i === 0 ? earlier[0] : undefined))
            }
            const held = new Set([...earlier, ...listeners])
            assert.strictEqual(held.size, before + collisions, "all held ports are distinct")
            const occupiedChoices = [...earlier, ...listeners, ...(repeat ? [listeners[0]!] : [])]
            let choice = 0
            const observing = ChildProcessSpawner.make(Effect.fnUntraced(function*(command) {
              if (command._tag === "StandardCommand") {
                const endpoint = command.options.env?.["WEBKIT_INSPECTOR_SERVER"]
                if (endpoint !== undefined) {
                  const port = Number(plain(endpoint).split(":")[1])
                  ports.push(port)
                }
              }
              return yield* spawner.spawn(command)
            }))
            yield* WebKitAutomation.start({ executablePath: webkitgtk.executable }).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, observing),
              Effect.provideService(Random.Random, {
                nextIntUnsafe: () => random.nextIntUnsafe(),
                nextDoubleUnsafe: () => {
                  const port = occupiedChoices[choice++]
                  // nextIntBetween includes both ends of 49152–65535.
                  return port === undefined ? random.nextDoubleUnsafe() : (port - 49152 + 0.5) / 16384
                }
              }),
              Effect.provide(socketConnector)
            )
            assert.deepStrictEqual(ports.slice(0, occupiedChoices.length), occupiedChoices)
            assert.isAtLeast(ports.length, occupiedChoices.length + 1)
            assert.isFalse(held.has(ports[ports.length - 1]!), "the successful child uses no held port")
            assert.deepStrictEqual(received, [], "nothing is written to the foreign listener")
            assert.strictEqual(accepted, 0, "nor is it connected to")
          }).pipe(Effect.scoped),
        timeout
      )
    }

    it.effect(
      "stops after 5 real silent listeners without connecting, stops every collided child, and refuses launch",
      () =>
        Effect.gen(function*() {
          yield* useXvfb()
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
          const received: Array<number> = []
          let accepted = 0
          const ports: Array<number> = []
          const children: Array<ChildProcessSpawner.ChildProcessHandle> = []
          const random = yield* Random.Random
          const contact = (socket: Socket) => {
            accepted++
            socket.on("data", (data) => received.push(data.length))
          }
          const occupiedChoices: Array<number> = []
          for (let i = 0; i < 5; i++) occupiedChoices.push(yield* silentListener(contact))
          assert.strictEqual(new Set(occupiedChoices).size, 5, "all held ports are distinct")
          let draws = 0
          const observing = ChildProcessSpawner.make(Effect.fnUntraced(function*(command) {
            const handle = yield* spawner.spawn(command)
            if (command._tag === "StandardCommand") {
              const endpoint = command.options.env?.["WEBKIT_INSPECTOR_SERVER"]
              if (endpoint !== undefined) {
                ports.push(Number(plain(endpoint).split(":")[1]))
                children.push(handle)
              }
            }
            return handle
          }))
          const exit = yield* WebKitAutomation.start({ executablePath: webkitgtk.executable }).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, observing),
            Effect.provideService(Random.Random, {
              nextIntUnsafe: () => random.nextIntUnsafe(),
              nextDoubleUnsafe: () => {
                const port = occupiedChoices[draws++]
                // nextIntBetween includes both ends of 49152–65535.
                return port === undefined ? random.nextDoubleUnsafe() : (port - 49152 + 0.5) / 16384
              }
            }),
            Effect.provide(socketConnector),
            Effect.exit
          )
          assert.strictEqual(draws, 5, "no sixth port is drawn")
          assert.deepStrictEqual(ports, occupiedChoices)
          assert.strictEqual(children.length, 5)
          for (const child of children) {
            assert.isFalse(yield* child.isRunning, "every collided child is stopped")
          }
          assert.deepStrictEqual(received, [], "nothing is written to the foreign listeners")
          assert.strictEqual(accepted, 0, "nor is any foreign listener connected to")
          assert.isTrue(Exit.isFailure(exit))
          const error = Exit.isFailure(exit) ? Option.getOrUndefined(Exit.findErrorOption(exit)) : undefined
          assert(error !== undefined && error._tag === "BrowserError")
          assert(error.reason._tag === "ConnectionFailed")
          assert.strictEqual(error.reason.stage, "refused")
          assert.include(error.reason.hint, "Five ports in a row were taken")
          assert.include(error.reason.hint, "WebKit.layerAttach")
        }).pipe(Effect.scoped),
      timeout
    )

    it.effect("fails a listener bind error and closes its scoped listeners", () =>
      Effect.gen(function*() {
        const server = createServer()
        const conflicting = createServer()
        const exit = yield* Effect.gen(function*() {
          yield* listen(server, 0)
          const address = server.address()
          assert.isNotNull(address)
          assert.isNotString(address)
          yield* listen(conflicting, (address as { port: number }).port)
        }).pipe(Effect.scoped, Effect.exit)
        assert.isTrue(Exit.isFailure(exit))
        assert.strictEqual(
          Option.getOrUndefined(Exit.findErrorOption(exit))?.message.includes("EADDRINUSE"),
          true
        )
        assert.isFalse(server.listening)
        assert.isFalse(conflicting.listening)
      }))

    it.effect(
      "refuses a real wrapper that forks the MiniBrowser rather than execing it",
      () =>
        Effect.gen(function*() {
          yield* useXvfb()
          const fs = yield* FileSystem.FileSystem
          const directory = yield* fs.makeTempDirectoryScoped({ prefix: "strider-fork-wrapper-" })
          const executablePath = `${directory}/MiniBrowser`
          // No `exec`: the shell stays the spawned PID, and the browser, its child, holds the listener.
          yield* fs.writeFileString(executablePath, `#!/bin/sh\n"${webkitgtk.executable}" "$@"\nexit $?\n`)
          yield* fs.chmod(executablePath, 0o755)
          const exit = yield* WebKitAutomation.start({ executablePath, timeout: "3 seconds" }).pipe(
            Effect.provide(socketConnector),
            Effect.exit
          )
          const reason = reasonOf(exit)?.reason as { readonly _tag: string; readonly hint: string }
          assert.strictEqual(reason._tag, "ConnectionFailed")
          assert.include(reason.hint, "fork-only wrappers")
          assert.include(reason.hint, "WebKit.layerAttach")
        }).pipe(Effect.scoped),
      timeout
    )

    it.effect(
      "verifies the real Launch.spawn PID holds the pinned MiniBrowser inspector listener",
      () =>
        Effect.gen(function*() {
          yield* useXvfb()
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
          const occupiedPort = yield* silentListener(() => {})
          const random = yield* Random.Random
          let firstChoice = true
          const children: Array<
            {
              readonly pid: number
              readonly port: number
              readonly executable: string
              readonly args: ReadonlyArray<string>
            }
          > = []
          const observing = ChildProcessSpawner.make(Effect.fnUntraced(function*(command) {
            const handle = yield* spawner.spawn(command)
            if (command._tag === "StandardCommand") {
              const endpoint = command.options.env?.["WEBKIT_INSPECTOR_SERVER"]
              if (endpoint !== undefined) {
                children.push({
                  pid: Number(handle.pid),
                  port: Number(plain(endpoint).split(":")[1]),
                  executable: command.command,
                  args: command.args.map(plain)
                })
              }
            }
            return handle
          }))
          yield* WebKitAutomation.start({ executablePath: webkitgtk.executable }).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, observing),
            Effect.provideService(Random.Random, {
              nextIntUnsafe: () => random.nextIntUnsafe(),
              nextDoubleUnsafe: () => {
                if (!firstChoice) return random.nextDoubleUnsafe()
                firstChoice = false
                // Force the first child to collide with the scoped listener.
                return (occupiedPort - 49152 + 0.5) / 16384
              }
            }),
            Effect.provide(socketConnector)
          )
          assert.strictEqual(children[0]?.port, occupiedPort)
          assert.isAtLeast(children.length, 2, "the forced collision must replace the first child")
          // Successful startup leaves the last spawned child owning the inspector listener.
          const child = children[children.length - 1]!
          const [executable, args] = Launch.command(webkitgtk.executable, ["--automation"], false)
          assert.strictEqual(child.executable, executable)
          assert.deepStrictEqual(child.args, args)
          const inode = yield* WebKitAutomation.inspectorListener(child.pid, child.port)
          assert.isDefined(inode, "the exact spawned PID, including the exec wrapper, must hold the listener")
          yield* Effect.logInfo({ webkitOwnership: { ...child, inode, version: webkitgtk.version } })
        }).pipe(Effect.scoped),
      timeout
    )

    it.effect(
      "refuses a screen-constrained initial viewport without leaving a page",
      () =>
        launched(Effect.gen(function*() {
          const browser = yield* Browser.Browser
          const context = yield* browser.newContext({ emulation: { viewport: { width: 1440, height: 1000 } } })
          const before = yield* context.pages
          const result = yield* Effect.exit(context.newPage)
          const error = reasonOf(result)
          // Pinned MiniBrowser has 38 pixels of chrome on the fixed 1280x800 screen.
          assert.deepInclude(error?.reason, {
            _tag: "ViewportMismatch",
            requested: { width: 1440, height: 1000 },
            actual: { width: 1280, height: 762 }
          })
          assert.deepStrictEqual(yield* context.pages, before)
        })),
      timeout
    )

    it.effect(
      "refuses a screen-constrained replacement and restores the previous effective viewport",
      () =>
        launched(Effect.gen(function*() {
          const page = yield* Browser.newPage()
          yield* page.emulate({ viewport: { width: 640, height: 480 } })
          assert.deepStrictEqual(yield* page.viewportSize, Option.some({ width: 640, height: 480 }))
          assert.deepStrictEqual(yield* page.evaluateInMainWorld(() => [innerWidth, innerHeight]), [640, 480])
          const result = yield* Effect.scoped(page.emulate({ viewport: { width: 1440, height: 1000 } })).pipe(
            Effect.exit
          )
          const error = reasonOf(result)
          // Pinned MiniBrowser has 38 pixels of chrome on the fixed 1280x800 screen.
          assert.deepInclude(error?.reason, {
            _tag: "ViewportMismatch",
            requested: { width: 1440, height: 1000 },
            actual: { width: 1280, height: 762 }
          })
          assert.deepStrictEqual(yield* page.viewportSize, Option.some({ width: 640, height: 480 }))
          assert.deepStrictEqual(yield* page.evaluateInMainWorld(() => [innerWidth, innerHeight]), [640, 480])
        })),
      timeout
    )

    it.effect("confirms an unchanged viewport immediately", () =>
      launched(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        yield* page.emulate({ viewport: { width: 640, height: 480 } })
        yield* page.emulate({ viewport: { width: 640, height: 480 } })
        assert.deepStrictEqual(yield* page.evaluateInMainWorld(() => [innerWidth, innerHeight]), [640, 480])
      })), timeout)

    it.effect(
      "restores the prior viewport and disposes confirmation when interrupted",
      () =>
        launched(Effect.gen(function*() {
          const { origin } = yield* site
          const page = yield* Browser.newPage()
          yield* page.goto(fixtureUrl(origin, "<title>before</title>"))
          yield* page.emulate({ viewport: { width: 640, height: 480 } })
          yield* page.evaluateInMainWorld(() => {
            Object.defineProperty(globalThis, "innerWidth", {
              configurable: true,
              get: () => {
                document.title = "confirming"
                return document.documentElement.clientWidth
              }
            })
          })
          const fiber = yield* Effect.scoped(page.emulate({ viewport: { width: 1440, height: 1000 } })).pipe(
            Effect.forkChild
          )
          yield* page.pipe(Expect.toHaveTitle("confirming"))
          yield* Fiber.interrupt(fiber)
          assert.deepStrictEqual(yield* page.evaluateInMainWorld(() => [innerWidth, innerHeight]), [640, 480])
          assert.deepStrictEqual(
            yield* page.evaluateInMainWorld(() =>
              Object.getOwnPropertyNames(globalThis).filter((name) => name.startsWith("__striderViewport"))
            ),
            []
          )
        })),
      timeout
    )

    it.effect(
      "does not relabel navigation during confirmation as a viewport mismatch",
      () =>
        launched(Effect.gen(function*() {
          const { origin } = yield* site
          const page = yield* Browser.newPage()
          yield* page.goto(fixtureUrl(origin, "<title>before</title>"))
          yield* page.emulate({ viewport: { width: 640, height: 480 } })
          yield* page.evaluateInMainWorld((url) => {
            Object.defineProperty(globalThis, "innerWidth", {
              configurable: true,
              get: () => {
                queueMicrotask(() => {
                  location.href = url
                })
                return 0
              }
            })
          }, fixtureUrl(origin, "<title>after</title>"))
          const result = yield* Effect.scoped(page.emulate({ viewport: { width: 800, height: 600 } })).pipe(Effect.exit)
          assert.deepInclude(reasonOf(result)?.reason, { _tag: "BackendFailure" })
          yield* page.pipe(Expect.toHaveTitle("after"))
        })),
      timeout
    )

    it.effect("keeps a failed restoration visible", () =>
      launched(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        yield* page.emulate({ viewport: { width: 640, height: 480 } })
        yield* page.evaluateInMainWorld(() => {
          const host = globalThis as unknown as Record<string, unknown>
          host["__originalInnerWidth"] = Object.getOwnPropertyDescriptor(globalThis, "innerWidth")
          Object.defineProperty(globalThis, "innerWidth", { configurable: true, get: () => 0 })
        })
        const result = yield* Effect.scoped(page.emulate({ viewport: { width: 800, height: 600 } })).pipe(Effect.exit)
        assert.isTrue(Exit.isFailure(result))
        if (Exit.isFailure(result)) {
          assert.include(Cause.pretty(result.cause), "WebKit viewport restoration failed")
          assert.isTrue(result.cause.reasons.some((reason) => reason._tag === "Die"))
        }
        // Remove the artificial measurement failure before the prior registration's finalizer.
        yield* page.evaluateInMainWorld(() => {
          const host = globalThis as unknown as Record<string, unknown>
          Object.defineProperty(globalThis, "innerWidth", host["__originalInnerWidth"] as PropertyDescriptor)
          delete host["__originalInnerWidth"]
        })
      })), timeout)

    it.effect(
      "warns without failing ordinary viewport release when restoration cannot be confirmed",
      () =>
        launched(Effect.gen(function*() {
          const page = yield* Browser.newPage()
          const registration = yield* page.emulate({ viewport: { width: 640, height: 480 } })
          yield* page.evaluateInMainWorld(() => {
            const host = globalThis as unknown as Record<string, unknown>
            host["__originalInnerWidth"] = Object.getOwnPropertyDescriptor(globalThis, "innerWidth")
            Object.defineProperty(globalThis, "innerWidth", { configurable: true, get: () => 0 })
          })
          const result = yield* registration.remove.pipe(Effect.exit)
          assert.strictEqual(result._tag, "Success")
          yield* page.evaluateInMainWorld(() => {
            const host = globalThis as unknown as Record<string, unknown>
            Object.defineProperty(globalThis, "innerWidth", host["__originalInnerWidth"] as PropertyDescriptor)
            delete host["__originalInnerWidth"]
          })
        })),
      timeout
    )

    it.effect("releases a viewport registration after its page has closed", () =>
      launched(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const registration = yield* page.emulate({ viewport: { width: 640, height: 480 } })
        yield* page.close()
        assert.strictEqual((yield* registration.remove.pipe(Effect.exit))._tag, "Success")
      })), timeout)

    it.effect(
      "restores a natural viewport when the first explicit override fails",
      () =>
        launched(Effect.gen(function*() {
          const page = yield* Browser.newPage()
          const natural = yield* page.evaluateInMainWorld(() => [innerWidth, innerHeight])
          const result = yield* Effect.scoped(page.emulate({ viewport: { width: 1440, height: 1000 } })).pipe(
            Effect.exit
          )
          assert.deepInclude(reasonOf(result)?.reason, { _tag: "ViewportMismatch" })
          assert.deepStrictEqual(yield* page.evaluateInMainWorld(() => [innerWidth, innerHeight]), natural)
        })),
      timeout
    )

    it.effect("restores every page after a context viewport override fails", () =>
      launched(Effect.gen(function*() {
        const browser = yield* Browser.Browser
        const context = yield* browser.newContext()
        yield* context.emulate({ viewport: { width: 640, height: 480 } })
        const first = yield* context.newPage
        const second = yield* context.newPage
        const result = yield* Effect.scoped(context.emulate({ viewport: { width: 1440, height: 1000 } })).pipe(
          Effect.exit
        )
        assert.deepInclude(reasonOf(result)?.reason, { _tag: "ViewportMismatch" })
        for (const page of [first, second]) {
          assert.deepStrictEqual(yield* page.evaluateInMainWorld(() => [innerWidth, innerHeight]), [640, 480])
        }
      })), timeout)

    it.effect(
      "keeps concurrent page navigation and closure on their own windows",
      () =>
        launched(Effect.gen(function*() {
          const { origin } = yield* site
          const context = yield* Browser.newContext()
          const openPages = yield* Effect.forEach([1, 2, 3, 4, 5], (index) =>
            Effect.gen(function*() {
              const page = yield* context.newPage
              const marks = page.evaluateInMainWorld(() =>
                Object.getOwnPropertyNames(window).filter((name) => name.startsWith("__strider_page_"))
              )
              assert.isEmpty(yield* marks)
              const title = `page ${index}`
              yield* page.goto(fixtureUrl(origin, `<title>${title}</title>`), { waitUntil: "load" })
              assert.strictEqual(yield* page.title, title)
              assert.isEmpty(yield* marks)
              return { page, title }
            }), { concurrency: "unbounded" })
          const [closed, ...peers] = openPages
          yield* closed!.page.close()
          assert.sameMembers((yield* context.pages).map(({ id }) => id), peers.map(({ page }) => page.id))
          yield* Effect.forEach(peers, ({ page, title }) =>
            Effect.gen(function*() {
              yield* page.goto(fixtureUrl(origin, `<title>${title} again</title>`), { waitUntil: "load" })
              assert.strictEqual(yield* page.title, `${title} again`)
            }), { concurrency: "unbounded", discard: true })
        })),
      timeout
    )

    it.effect(
      "names itself, has its first tab, and drives a page with input the page trusts",
      () =>
        launched(Effect.gen(function*() {
          const { origin, crossSite } = yield* site
          const browser = yield* Browser.Browser
          assert.strictEqual(browser.info.product, "MiniBrowser (stock WebKit)")
          assert.strictEqual(browser.info.version, webkitgtk.version)
          // The browser's own first window, observed, as on every backend (Q141)
          const pages = yield* browser.defaultContext.pages
          assert.strictEqual(pages.length, 1)
          const [first] = pages
          assert(first !== undefined)
          yield* Effect.scoped(Effect.gen(function*() {
            const context = yield* browser.defaultContext.control
            yield* context.cookies.set({ name: "defaultHost", value: "yes", scope: { url: crossSite } })
            const initial = yield* first.control
            yield* initial.goto(crossSite, { waitUntil: "load" })
            assert.deepStrictEqual(
              (yield* context.cookies.list).map(({ domain, name }) => ({ domain, name })),
              [{ domain: "localhost", name: "defaultHost" }]
            )
            assert.strictEqual(yield* initial.evaluateInMainWorld(() => document.cookie), "defaultHost=yes")
            yield* context.cookies.clear
            assert.strictEqual(yield* initial.evaluateInMainWorld(() => document.cookie), "")

            const page = yield* Browser.newPage()
            yield* page.goto(fixtureUrl(
              origin,
              `<title>Form</title><h1>Hello</h1><button onclick="document.querySelector('h1').textContent = 'clicked ' + event.isTrusted">Go</button><input id=name>`
            ))
            yield* page.getByRole("button", { name: "Go" }).click()
            yield* page.locator("h1").pipe(Expect.toHaveText("clicked true"))
            yield* page.locator("#name").fill("hé@")
            yield* page.locator("#name").press("A")
            assert.strictEqual(yield* page.locator("#name").readValue, "hé@A")
            const png = yield* page.screenshot()
            assert.deepStrictEqual([...png.subarray(1, 4)], [0x50, 0x4e, 0x47])
            assert.strictEqual(yield* page.title, "Form")
          }))
        })),
      timeout
    )

    it.effect(
      "reports a dialog with its message and an unknown kind, and answers it",
      () =>
        launched(Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* Browser.newPage()
            yield* page.goto(fixtureUrl(
              origin,
              `<title>Ask</title><button onclick="document.title = String(confirm('sure?'))">Ask</button><button onclick="document.title = String(prompt('name?', 'Ada'))">Name</button>`
            ))
            const seen: Array<Dialog.Dialog> = []
            yield* Dialog.handle(page, (dialog) =>
              Effect.suspend(() => {
                seen.push(dialog)
                return dialog._tag === "Unknown" && dialog.message === "name?"
                  ? dialog.respond("Grace")
                  : dialog._tag === "BeforeUnload"
                  ? dialog.leave
                  : dialog.accept
              }))
            yield* page.getByRole("button", { name: "Ask" }).click()
            yield* page.pipe(Expect.toHaveTitle("true"))
            yield* page.getByRole("button", { name: "Name" }).click()
            yield* page.pipe(Expect.toHaveTitle("Grace"))
            // Stock WebKit says a dialog is open and what it says, not which kind (Q206)
            assert.deepStrictEqual(seen.map((dialog) => [dialog._tag, "message" in dialog ? dialog.message : ""]), [
              ["Unknown", "sure?"],
              ["Unknown", "name?"]
            ])
          }))
        })),
      timeout
    )

    it.effect(
      "makes each context a browser process of its own, with its own cookies and viewport",
      () =>
        launched(Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const first = yield* Browser.newPage({ emulation: { viewport: { width: 640, height: 480 } } })
            const second = yield* Browser.newPage()
            yield* first.goto(fixtureUrl(origin, "<title>first</title>"), { waitUntil: "load" })
            yield* second.goto(fixtureUrl(origin, "<title>second</title>"), { waitUntil: "load" })
            yield* first.evaluateInMainWorld(() => {
              document.cookie = "who=first"
            })
            assert.strictEqual(yield* first.evaluateInMainWorld(() => document.cookie), "who=first")
            assert.strictEqual(yield* second.evaluateInMainWorld(() => document.cookie), "")
            // The window is sized so the page's viewport is the one asked for
            assert.deepStrictEqual(yield* first.evaluateInMainWorld(() => [innerWidth, innerHeight]), [640, 480])
            const cookies = yield* first.context.cookies.list
            assert.isTrue(cookies.some((cookie) => cookie.name === "who"))
          }))
        })),
      timeout
    )

    it.effect("sets a file input's files, and routes a page's requests", () =>
      launched(Effect.gen(function*() {
        const { origin } = yield* site
        const fs = yield* FileSystem.FileSystem
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "strider-upload-" })
        yield* fs.writeFileString(`${dir}/note.txt`, "abc")
        yield* Effect.scoped(Effect.gen(function*() {
          const page = yield* Browser.newPage()
          yield* page.route(
            `${origin}/made-up`,
            () =>
              Route.fulfill(
                HttpServerResponse.text("<title>made</title><h1>Made</h1>", { status: 201, contentType: "text/html" })
              )
          )
          const made = yield* page.goto(`${origin}/made-up`)
          assert(made._tag === "Committed" && Option.isSome(made.response))
          assert.strictEqual(made.response.value.status, 201)
          yield* page.goto(
            fixtureUrl(
              origin,
              `<title>Upload</title><input type=file id=f><p id=out></p><script>f.onchange = () => { out.textContent = [...f.files].map((file) => file.name + ':' + file.size).join(',') }</script>`
            ),
            { waitUntil: "load" }
          )
          yield* page.locator("#f").setInputFiles(FileInput.local(`${dir}/note.txt`))
          yield* page.locator("#out").pipe(Expect.toHaveText("note.txt:3"))
        }))
      })), timeout)

    it.effect(
      "queries a page whose policy forbids eval, and evaluates a function over the message limit",
      () =>
        launched(Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* Browser.newPage()
            yield* page.goto(`${origin}/csp?html=${encodeURIComponent(cspPage)}`, { waitUntil: "load" })
            // The policy holds: the page's inline script never ran
            assert.strictEqual(yield* page.evaluateInMainWorld(() => document.title), "Policy")
            // The engine's install is larger than one message, so it's compiled in the page in parts
            assert.strictEqual(yield* page.getByRole("heading").readText, "Policy")
            assert.strictEqual(yield* page.evaluateInMainWorld(large.fn), large.length)
          }))
        })),
      timeout
    )

    it.effect("emulates more contrast and no preference on stock WebKit", () =>
      launched(Effect.gen(function*() {
        const context = yield* Browser.newContext({ emulation: { media: { contrast: "more" } } })
        const page = yield* context.newPage
        assert.isTrue(yield* page.evaluateInMainWorld(() => matchMedia("(prefers-contrast: more)").matches))
        const registration = yield* page.emulate({ media: { contrast: "noPreference" } })
        assert.isTrue(yield* page.evaluateInMainWorld(() => matchMedia("(prefers-contrast: no-preference)").matches))
        yield* registration.remove
        assert.isTrue(yield* page.evaluateInMainWorld(() => matchMedia("(prefers-contrast: more)").matches))
      })), timeout)

    it.effect(
      "returns a 100 MiB string from evaluateInMainWorld within the default deadline",
      () =>
        launched(Effect.gen(function*() {
          const page = yield* Browser.newPage()
          const length = 100 * 1024 * 1024
          const value = yield* page.evaluateInMainWorld((size) => "a".repeat(size), length)
          assert.strictEqual(value.length, length)
          assert.strictEqual(value[0], "a")
          assert.strictEqual(value[length - 1], "a")
        })),
      timeout
    )

    it.effect("refuses what stock WebKit can't do, saying so", () =>
      launched(Effect.gen(function*() {
        const { origin } = yield* site
        const capabilities = yield* (yield* Browser.Browser).capabilities
        const status = (name: string) => capabilities.entries.find((entry) => entry.name === name)?.status
        assert.strictEqual(status("userContexts"), "supported")
        assert.strictEqual(status("input.native"), "supported")
        assert.strictEqual(status("isolatedWorlds"), "unsupported")
        assert.strictEqual(status("navigation.traverse"), "unsupported")
        yield* Effect.scoped(Effect.gen(function*() {
          const page = yield* Browser.newPage()
          yield* page.goto(fixtureUrl(origin, "<title>one</title>"))
          yield* page.goto(fixtureUrl(origin, "<title>two</title>"), { waitUntil: "load" })
          // A traversal its inspector misreports (Q215)
          const back = reasonOf(yield* Effect.exit(page.back()))
          assert.strictEqual(back?.reason?.capability, "navigation.traverse")
          // A caller's function never moves to the page's world
          const evaluated = reasonOf(yield* Effect.exit(page.evaluate(() => document.title)))
          assert.strictEqual(evaluated?.reason?.capability, "isolatedWorlds")
          assert.strictEqual(yield* page.evaluateInMainWorld(() => document.title), "two")
        }))
      })), timeout)

    it.effect(
      "gives a popup its context's declared viewport under default system focus",
      () =>
        launched(Effect.gen(function*() {
          const { origin } = yield* site
          const context = yield* Browser.newContext({ emulation: { viewport: { width: 400, height: 500 } } })
          const page = yield* context.newPage
          yield* page.goto(fixtureUrl(origin, "<title>opener</title>"), { waitUntil: "load" })
          yield* page.evaluateInMainWorld(() => {
            ;(window as unknown as { _popup: Window | null })._popup = window.open("about:blank")
          }).pipe(Page.withUserGesture)
          const pages = yield* context.pages.waitFor((listed) => listed.length >= 2)
          const popup = pages.find((each) => each !== page)!
          assert.deepStrictEqual(yield* popup.viewportSize, Option.some({ width: 400, height: 500 }))
          assert.deepStrictEqual(yield* popup.evaluateInMainWorld(() => [innerWidth, innerHeight]), [400, 500])
        })),
      timeout
    )

    it.effect(
      "applies a context's extra headers, init script, and route when a discovered popup navigates",
      () =>
        launched(Effect.gen(function*() {
          const served = yield* site
          const context = yield* Browser.newContext({ emulation: { extraHTTPHeaders: { foo: "bar" } } })
          yield* context.addInitScript(() => {
            ;(window as unknown as { injected?: number }).injected = 123
          })
          const page = yield* context.newPage
          yield* page.goto(fixtureUrl(served.origin, "<title>opener</title>"), { waitUntil: "load" })
          const targetPath = `/fixture?html=${
            encodeURIComponent("<title>popup</title><script>window.__seenAtParse = window.injected</script>")
          }`
          let routed = 0
          yield* context.route(`${served.origin}/fixture*`, () =>
            Effect.sync(() => {
              routed++
            }).pipe(Effect.andThen(Route.continue)))
          yield* page.evaluateInMainWorld(() => {
            window.open("about:blank")
          }).pipe(Page.withUserGesture)
          const pages = yield* context.pages.waitFor((listed) => listed.length >= 2)
          const popup = pages.find((each) => each !== page)!
          yield* popup.goto(`${served.origin}${targetPath}`, { waitUntil: "load" })
          const request = served.served.find((each) => each.path === targetPath)
          const values = yield* popup.evaluateInMainWorld(() => ({
            injected: (window as unknown as { injected?: number }).injected,
            seenAtParse: (window as unknown as { __seenAtParse?: number }).__seenAtParse
          }))
          assert.deepStrictEqual(
            { foo: request?.headers["foo"], ...values, routed },
            { foo: "bar", injected: 123, seenAtParse: 123, routed: 1 }
          )
        })),
      timeout
    )

    it.effect(
      "loads a file: HTML page, renders WebGL/WebGL2 screenshots, and plays local HTTP MP3/MP4 media",
      () =>
        launched(Effect.gen(function*() {
          assert.strictEqual(process.env["GSK_RENDERER"], "cairo")
          const fs = yield* FileSystem.FileSystem
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "strider-webkit-env-" })
          const htmlFile = `${dir}/page.html`
          const mp3File = `${dir}/tone.mp3`
          const mp4File = `${dir}/clip.mp4`
          yield* fs.writeFileString(htmlFile, "<title>Local file</title><p>loaded</p>")
          const ffmpeg = process.env["STRIDER_FFMPEG"]!
          execFileSync(ffmpeg, [
            "-v",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:duration=1",
            "-c:a",
            "libmp3lame",
            "-b:a",
            "64k",
            mp3File
          ])
          execFileSync(ffmpeg, [
            "-v",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "color=c=green:s=64x64:d=1:r=10",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-movflags",
            "+faststart",
            mp4File
          ])
          const mp3 = yield* fs.readFile(mp3File)
          const mp4 = yield* fs.readFile(mp4File)
          const serveMedia = (
            request: http.IncomingMessage,
            response: http.ServerResponse,
            contentType: string,
            body: Uint8Array
          ) => {
            const range = request.headers.range
            if (range !== undefined) {
              const match = /^bytes=(\d+)-(\d*)$/.exec(range)
              if (match !== null) {
                const start = Number(match[1])
                const end = match[2] === "" ? body.length - 1 : Math.min(Number(match[2]), body.length - 1)
                const slice = body.subarray(start, end + 1)
                response.writeHead(206, {
                  "accept-ranges": "bytes",
                  "content-length": slice.length,
                  "content-range": `bytes ${start}-${end}/${body.length}`,
                  "content-type": contentType
                })
                response.end(slice)
                return
              }
            }
            response.writeHead(200, {
              "accept-ranges": "bytes",
              "content-length": body.length,
              "content-type": contentType
            })
            response.end(body)
          }
          const server = http.createServer((request, response) => {
            if (request.url === "/gl") {
              response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
              response.end(
                `<!DOCTYPE html><body style="margin:0">
                  <canvas id="gl" width="64" height="64" style="display:block"></canvas>
                  <canvas id="gl-default" width="64" height="64" style="display:block"></canvas>
                  <canvas id="gl2" width="64" height="64" style="display:block"></canvas>
                  <div id="ref" style="width:64px;height:64px;background:rgb(0,255,0)"></div>
                </body>`
              )
            } else if (request.url === "/media") {
              response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
              response.end(
                `<!DOCTYPE html><audio id="audio" src="/tone.mp3" muted></audio><video id="video" src="/clip.mp4" muted playsinline></video>`
              )
            } else if (request.url === "/tone.mp3") {
              serveMedia(request, response, "audio/mpeg", mp3)
            } else if (request.url === "/clip.mp4") {
              serveMedia(request, response, "video/mp4", mp4)
            } else {
              response.writeHead(404)
              response.end()
            }
          })
          yield* Effect.addFinalizer(() => Effect.sync(() => server.close()))
          yield* Effect.callback<void, Error>((resume) => {
            server.once("error", (error) => resume(Effect.fail(error)))
            server.listen(0, "127.0.0.1", () => resume(Effect.void))
          })
          const address = server.address() as { port: number }
          const origin = `http://127.0.0.1:${address.port}`
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* Browser.newPage()
            // Load local HTML in the integration shell, which provides the MIME database.
            yield* page.goto(pathToFileURL(htmlFile).href, { waitUntil: "load" })
            assert.strictEqual(yield* page.title, "Local file")
            assert.strictEqual(yield* page.locator("p").readText, "loaded")

            // WebGL and WebGL2 rendering + screenshot under software GL
            yield* page.goto(`${origin}/gl`, { waitUntil: "load" })
            const glInfo = yield* page.evaluateInMainWorld(() => {
              const c1 = document.getElementById("gl") as HTMLCanvasElement
              const c2 = document.getElementById("gl2") as HTMLCanvasElement
              const defaultCanvas = document.getElementById("gl-default") as HTMLCanvasElement
              const gl = c1.getContext("webgl", { preserveDrawingBuffer: true })
              const gl2 = c2.getContext("webgl2", { preserveDrawingBuffer: true })
              const defaultGl = defaultCanvas.getContext("webgl")
              const pixel = new Uint8Array(4)
              if (gl !== null) {
                gl.clearColor(0, 1, 0, 1)
                gl.clear(gl.COLOR_BUFFER_BIT)
                gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel)
              }
              if (gl2 !== null) {
                gl2.clearColor(0, 1, 0, 1)
                gl2.clear(gl2.COLOR_BUFFER_BIT)
              }
              if (defaultGl !== null) {
                defaultGl.clearColor(0, 1, 0, 1)
                defaultGl.clear(defaultGl.COLOR_BUFFER_BIT)
              }
              return {
                hasWebGL: gl !== null,
                hasWebGL2: gl2 !== null,
                pixel: [...pixel]
              }
            }).pipe(Deadline.within("15 seconds"))
            assert.isTrue(glInfo.hasWebGL, `WebGL unavailable: ${JSON.stringify(glInfo)}`)
            assert.isTrue(glInfo.hasWebGL2, `WebGL2 unavailable: ${JSON.stringify(glInfo)}`)
            // WebKit masks the actual driver even in WEBGL_debug_renderer_info.
            const threads = yield* webProcessThreads(fs, String(process.pid))
            assert.isTrue(
              threads.some((name) => /^llvmpipe-\d+$/.test(name)),
              `Expected llvmpipe workers in WebKitWebProcess. Found: ${threads.join(", ")}`
            )
            assert.deepStrictEqual(glInfo.pixel, [0, 255, 0, 255])
            const divPng = yield* page.screenshot({ area: { element: page.locator("#ref") } }).pipe(
              Deadline.within("15 seconds")
            )
            assert.deepStrictEqual([...divPng.subarray(1, 4)], [0x50, 0x4e, 0x47])
            for (const selector of ["#gl", "#gl-default"]) {
              const canvasPng = yield* page.screenshot({ area: { element: page.locator(selector) } }).pipe(
                Deadline.within("15 seconds")
              )
              assert.isTrue(
                Buffer.from(canvasPng).equals(Buffer.from(divPng)),
                `WebGL canvas ${selector} screenshot should match green div`
              )
            }

            // Local-HTTP MP3/MP4 playback requires pinned GStreamer plugins on GST_PLUGIN_SYSTEM_PATH_1_0
            yield* page.goto(`${origin}/media`, { waitUntil: "load" }).pipe(Deadline.within("15 seconds"))
            const media = yield* page.evaluateInMainWorld(async () => {
              const audio = document.getElementById("audio") as HTMLAudioElement
              const video = document.getElementById("video") as HTMLVideoElement
              await audio.play()
              await video.play()
              const deadline = Date.now() + 10_000
              while (Date.now() < deadline && !(audio.currentTime > 0.1 && video.readyState >= 3)) {
                await new Promise((resolve) => setTimeout(resolve, 50))
              }
              return {
                audioCurrentTime: audio.currentTime,
                videoReadyState: video.readyState,
                audioError: audio.error?.message ?? null,
                videoError: video.error?.message ?? null
              }
            }).pipe(Deadline.within("15 seconds"))
            assert.isAbove(media.audioCurrentTime, 0.1, JSON.stringify(media))
            assert.isAtLeast(media.videoReadyState, 3, JSON.stringify(media))
          }))
        })),
      timeout
    )
  })
})
