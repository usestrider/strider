import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import { spawn, spawnSync } from "node:child_process"
import * as fs from "node:fs"
import * as http from "node:http"
import * as net from "node:net"
import * as os from "node:os"
import * as path from "node:path"
import * as Client from "../src/internal/cli/client.ts"
import * as Session from "../src/internal/cli/session.ts"

const bin = new URL("../src/bin/strider.ts", import.meta.url).pathname

// A failed command, and the daemon, which inherits this flag, end by process.exit(). As it ends, Node can deadlock
// waiting for a thread still running a V8 background task (nodejs/node#64274), which the flag disables. Drop it once
// the pinned Node has the fix.
const singleThreaded = "--single-threaded"

/** The real command, with its environment replaced; a real child process on the real filesystem. */
const strider = (env: Readonly<Record<string, string>>, ...args: ReadonlyArray<string>) => {
  const { XDG_RUNTIME_DIR: _, ...inherited } = process.env
  return spawnSync(process.execPath, [singleThreaded, bin, ...args], {
    encoding: "utf8",
    timeout: 20_000,
    env: { ...inherited, NO_COLOR: "1", ...env }
  })
}

describe("session files", () => {
  // Linux-only: the fixture budgets a short Linux temp path and asserts Linux's 108-byte resolved socket limit.
  it.skipIf(process.platform !== "linux")(
    "binds and connects a 32-character session through a short trusted alias to a long path",
    async () => {
      const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "s-"))
      const previous = process.env.XDG_RUNTIME_DIR
      const server = net.createServer((socket) => {
        connected = true
        socket.destroy()
      })
      let connected = false
      try {
        const target = path.join(temporary, "long-target-".repeat(10))
        fs.mkdirSync(target, { mode: 0o700 })
        const alias = path.join(temporary, "a")
        fs.symlinkSync(target, alias)
        process.env.XDG_RUNTIME_DIR = alias
        const root = Session.root(process.env, os.tmpdir())
        fs.mkdirSync(root, { mode: 0o700 })
        const selected = await Effect.runPromise(Client.sessionRoot)
        assert.strictEqual(selected, root, "validation must retain the short trusted spelling")
        const name = "a".repeat(32)
        assert.isTrue(Session.nameRule.test(name))
        const paths = Session.paths(selected, name)
        fs.mkdirSync(paths.dir, { mode: 0o700 })
        assert.isBelow(Buffer.byteLength(paths.socket), 104)
        assert.isAbove(Buffer.byteLength(fs.realpathSync(paths.dir) + "/sock"), 108)
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject)
          server.listen(paths.socket, resolve)
        })
        await Effect.runPromiseExit(
          Effect.scoped(Effect.gen(function*() {
            const client = yield* Client.session(selected, name)
            yield* client.Info()
          })).pipe(Effect.timeout("1 second"))
        )
        assert.isTrue(connected, "the client must connect using the same short path the server bound")
        const marker = path.join(temporary, "startup-ran")
        const child = path.join(temporary, "daemon.cjs")
        fs.writeFileSync(
          child,
          "require('node:fs').writeFileSync(" + JSON.stringify(marker) + ", 'yes'); process.exitCode = 1"
        )
        await Effect.runPromiseExit(Client.start([], child).pipe(Effect.provide(NodeServices.layer)))
        assert.strictEqual(
          fs.readFileSync(marker, "utf8"),
          "yes",
          "the startup listener must also bind through the alias"
        )
      } finally {
        if (previous === undefined) delete process.env.XDG_RUNTIME_DIR
        else process.env.XDG_RUNTIME_DIR = previous
        server.close()
        fs.rmSync(temporary, { recursive: true, force: true })
      }
    }
  )

  // Linux-only: named prune discovers these real child processes through /proc/<pid>/cmdline.
  it.skipIf(process.platform !== "linux")(
    "prunes only complete session path arguments, including the intended leftover",
    async () => {
      const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "strider-files-"))
      const dir = path.join(temporary, "strider", "a")
      const argumentsToKeep = [
        dir + "b/profile",
        "/unrelated" + dir + "/profile",
        "--note=prefix" + dir + "/profile",
        "--note=" + dir + "b/profile",
        dir + "/../ab/profile"
      ]
      const children = [...argumentsToKeep, "--user-data-dir=" + dir + "/profile", dir + "/profile"].map((arg) =>
        spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)", "--", arg], { stdio: "ignore" })
      )
      const exits = children.map((child) =>
        new Promise<NodeJS.Signals | null>((resolve) => child.once("exit", (_, signal) => resolve(signal)))
      )
      try {
        await Promise.all(children.map((child) => new Promise((resolve) => child.once("spawn", resolve))))
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
        fs.chmodSync(path.dirname(dir), 0o700)
        const result = strider({ XDG_RUNTIME_DIR: temporary, XDG_STATE_HOME: temporary }, "prune", "a")
        assert.strictEqual(result.status, 0, result.stderr)
        assert.isFalse(fs.existsSync(dir))
        for (const exited of exits.slice(argumentsToKeep.length)) {
          assert.strictEqual(
            await Promise.race([exited, new Promise((resolve) => setTimeout(() => resolve("alive"), 1000))]),
            "SIGKILL"
          )
        }
        for (const exited of exits.slice(0, argumentsToKeep.length)) {
          assert.strictEqual(
            await Promise.race([exited, new Promise((resolve) => setTimeout(() => resolve("alive"), 20))]),
            "alive"
          )
        }
      } finally {
        for (const child of children) child.kill("SIGKILL")
        fs.rmSync(temporary, { recursive: true, force: true })
      }
    }
  )

  /**
   * Runs a command that attaches to an endpoint of a server here, which refuses it, and the command lines any local
   * user could read as the daemon asked the endpoint what browser it is: the daemon's, and the command's own.
   */
  const attaching = async (
    endpoint: (port: number) => string,
    command: (endpoint: string) => {
      readonly args: ReadonlyArray<string>
      readonly env?: Readonly<Record<string, string>>
    }
  ) => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "strider-files-"))
    const commandLine = (pid: number | string | undefined) => {
      try {
        return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0")
      } catch {
        return [] // The process ended, or is another user's
      }
    }
    const daemons = () =>
      fs.readdirSync("/proc").filter((pid) => /^\d+$/.test(pid)).map(commandLine).filter((args) =>
        args.includes("__daemon") && args.some((arg) => arg.startsWith(temporary + "/"))
      )
    // The daemon is running, with its arguments, as this answers, and so is the command that waits for it
    const seen: Array<{
      readonly url: string | undefined
      readonly daemons: ReadonlyArray<ReadonlyArray<string>>
      readonly command: ReadonlyArray<string>
    }> = []
    let pid: number | undefined
    const see = (url: string | undefined) => seen.push({ url, daemons: daemons(), command: commandLine(pid) })
    const server = http.createServer((request, response) => {
      see(request.url)
      response.writeHead(404).end()
    })
    server.on("upgrade", (request, socket) => {
      socket.on("error", () => socket.destroy())
      see(request.url)
      socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n")
    })
    try {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
      const { port } = server.address() as net.AddressInfo
      const { args, env } = command(endpoint(port))
      const { XDG_RUNTIME_DIR: _, ...inherited } = process.env
      const child = spawn(process.execPath, [singleThreaded, bin, ...args], {
        stdio: ["ignore", "ignore", "pipe"],
        timeout: 20_000,
        env: { ...inherited, NO_COLOR: "1", XDG_RUNTIME_DIR: temporary, XDG_STATE_HOME: temporary, ...env }
      })
      pid = child.pid
      let stderr = ""
      child.stderr.on("data", (data) => void (stderr += String(data)))
      await new Promise((resolve) => child.once("close", resolve))
      assert.lengthOf(seen, 1, `the daemon asks the endpoint once: ${stderr}`)
      assert.include(seen[0]!.url, "token=query-secret", "the daemon still gets the whole endpoint")
      assert.lengthOf(seen[0]!.daemons, 1, "the session's daemon is running")
      return { port, stderr, daemon: seen[0]!.daemons[0]!.join(" "), command: seen[0]!.command.join(" ") }
    } finally {
      server.close()
      fs.rmSync(temporary, { recursive: true, force: true })
    }
  }
  it("keeps a variable-sourced endpoint's path out of a failed HTTP probe's diagnostic", () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "strider-files-"))
    try {
      const result = strider(
        {
          XDG_RUNTIME_DIR: temporary,
          XDG_STATE_HOME: temporary,
          no_proxy: "127.0.0.1",
          REMOTE_BROWSER: "http://127.0.0.1:1/private-route"
        },
        "start",
        "--name",
        "remote",
        "--attach-env",
        "REMOTE_BROWSER"
      )
      assert.isUndefined(result.error)
      assert.notStrictEqual(result.status, 0)
      assert.include(result.stderr, "Cannot detect attachment backend")
      assert.notInclude(result.stderr, "private-route")
      assert.notInclude(result.stderr, "127.0.0.1")
      assert.include(result.stderr, "the endpoint in REMOTE_BROWSER")
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true })
    }
  })

  it(
    "keeps the WebSocket a variable-sourced endpoint resolved to out of a failed connection's diagnostic",
    async () => {
      const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "strider-files-"))
      const asked: Array<string | undefined> = []
      const server = http.createServer((request, response) => {
        asked.push(request.url)
        const { port } = server.address() as net.AddressInfo
        response.end(JSON.stringify({
          Browser: "Chrome/155",
          "Protocol-Version": "1.3",
          webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/private-id`
        }))
      })
      server.on("upgrade", (request, socket) => {
        socket.on("error", () => socket.destroy())
        asked.push(request.url)
        socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n")
      })
      try {
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
        const { port } = server.address() as net.AddressInfo
        const { XDG_RUNTIME_DIR: _, ...inherited } = process.env
        const child = spawn(process.execPath, [
          singleThreaded,
          bin,
          "start",
          "--name",
          "remote",
          "--attach-env",
          "REMOTE_BROWSER"
        ], {
          stdio: ["ignore", "ignore", "pipe"],
          timeout: 20_000,
          env: {
            ...inherited,
            NO_COLOR: "1",
            no_proxy: "127.0.0.1",
            XDG_RUNTIME_DIR: temporary,
            XDG_STATE_HOME: temporary,
            REMOTE_BROWSER: `http://127.0.0.1:${port}/private-route`
          }
        })
        let stderr = ""
        child.stderr.on("data", (data) => void (stderr += String(data)))
        await new Promise((resolve) => child.once("close", resolve))
        assert.deepStrictEqual(asked, ["/private-route/json/version", "/devtools/browser/private-id"])
        assert.include(stderr, "the endpoint in REMOTE_BROWSER")
        for (const part of ["private-route", "private-id", "127.0.0.1", String(port)]) assert.notInclude(stderr, part)
      } finally {
        server.close()
        fs.rmSync(temporary, { recursive: true, force: true })
      }
    },
    30_000
  )

  const credentials = ["user-secret", "password-secret", "query-secret", "fragment-secret"]
  const attachCases = [
    {
      command: "start",
      args: ["start", "--name", "a"],
      endpoint: (port: number) => `http://127.0.0.1:${port}/?token=query-secret#fragment-secret`
    },
    {
      command: "mcp --start",
      args: ["mcp", "--start", "--name", "a"],
      // Only a WebSocket endpoint may have a username and password: fetch refuses a URL with them
      endpoint: (port: number) =>
        `ws://user-secret:password-secret@127.0.0.1:${port}/devtools/browser/a?token=query-secret`
    }
  ]

  // Linux-only: the arguments are read from /proc/<pid>/cmdline, as any local user can.
  it.skipIf(process.platform !== "linux").each(attachCases)(
    "keeps an attached endpoint's credentials out of the session daemon's command line ($command)",
    async ({ args, endpoint }) => {
      const { daemon } = await attaching(endpoint, (endpoint) => ({ args: [...args, "--attach", endpoint] }))
      for (const part of credentials) assert.notInclude(daemon, part)
    },
    30_000
  )

  it.skipIf(process.platform !== "linux").each(attachCases)(
    "keeps an endpoint named by --attach-env out of every command line ($command)",
    async ({ args, endpoint }) => {
      const { command, daemon, port, stderr } = await attaching(endpoint, (endpoint) => ({
        args: [...args, "--attach-env", "REMOTE_BROWSER"],
        env: { REMOTE_BROWSER: endpoint }
      }))
      assert.include(command, "--attach-env REMOTE_BROWSER", "the command is still running")
      for (const part of [...credentials, "127.0.0.1", String(port)]) {
        assert.notInclude(command, part)
        assert.notInclude(daemon, part)
      }
      for (const part of [...credentials, "127.0.0.1", String(port)]) assert.notInclude(stderr, part)
      assert.include(stderr, "the endpoint in REMOTE_BROWSER")
    },
    30_000
  )

  it.each([
    { input: "no", text: "" },
    { input: "truncated", text: `["start","--attach","ws://127.0.0.1:1/?token=query-secret` },
    { input: "mistyped", text: `{"attach":"ws://127.0.0.1:1/?token=query-secret"}` }
  ])("answers that the start failed when the daemon gets $input arguments", async ({ text }) => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "strider-files-"))
    let answer = ""
    const server = net.createServer((socket) => void socket.on("data", (data) => void (answer += String(data))))
    try {
      const ready = path.join(temporary, "ready.sock")
      await new Promise<void>((resolve) => server.listen(ready, resolve))
      const child = spawn(process.execPath, [singleThreaded, bin, "__daemon", ready], {
        stdio: ["pipe", "ignore", "ignore"],
        timeout: 20_000
      })
      child.stdin.end(text)
      const code = await new Promise((resolve) => child.once("exit", resolve))
      assert.strictEqual(code, 0, "the daemon ends by itself")
      assert.deepStrictEqual(JSON.parse(answer), {
        _tag: "Failed",
        text: "InvalidStart: the session's daemon didn't get start's arguments on its standard input",
        code: 1
      })
    } finally {
      server.close()
      fs.rmSync(temporary, { recursive: true, force: true })
    }
  }, 30_000)

  it("rejects aliases beneath writable parents and aliases to unsafe ancestry", async () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "strider-files-"))
    try {
      const parent = path.join(temporary, "parent")
      const target = path.join(temporary, "target")
      fs.mkdirSync(parent, { mode: 0o700 })
      fs.mkdirSync(target, { mode: 0o700 })
      fs.symlinkSync(target, path.join(parent, "alias"))
      fs.chmodSync(parent, 0o777)
      assert.isTrue(
        Exit.isFailure(await Effect.runPromiseExit(Session.validateRoot(path.join(parent, "alias", "strider"))))
      )
      fs.chmodSync(parent, 0o700)
      fs.chmodSync(target, 0o777)
      assert.isTrue(
        Exit.isFailure(await Effect.runPromiseExit(Session.validateRoot(path.join(parent, "alias", "strider"))))
      )
      assert.isFalse(fs.existsSync(path.join(target, "strider")))
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true })
    }
  })

  it("checks alias target components before parent traversal", async () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "strider-files-"))
    try {
      fs.mkdirSync(path.join(temporary, "unsafe"))
      fs.chmodSync(path.join(temporary, "unsafe"), 0o777)
      fs.mkdirSync(path.join(temporary, "target"), { mode: 0o700 })
      // Preserve .. in the link text so every traversed component must be checked.
      fs.symlinkSync(temporary + "/unsafe/../target", path.join(temporary, "alias"))
      assert.isTrue(
        Exit.isFailure(await Effect.runPromiseExit(Session.validateRoot(path.join(temporary, "alias", "strider"))))
      )
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true })
    }
  })

  it("creates missing parents privately after validating their ancestors", async () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "strider-files-"))
    try {
      const root = path.join(temporary, "new", "runtime", "strider")
      assert.isTrue(Exit.isSuccess(await Effect.runPromiseExit(Session.validateRoot(root, true))))
      assert.strictEqual(fs.statSync(root).mode & 0o777, 0o700)
      assert.strictEqual(fs.statSync(path.dirname(root)).mode & 0o777, 0o700)
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true })
    }
  })

  // Seven real starts of the command in a row, about a second each on a hosted runner: 7.4 s, past the default 5 s.
  it("rejects traversal from flag, environment, fork and MCP name sources without stdout", () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "strider-files-"))
    try {
      const cases = [
        { args: ["-s", "../outside", "pages"], env: {} },
        { args: ["pages"], env: { STRIDER_SESSION: "../outside" } },
        { args: ["mcp", "-s", "../outside"], env: {} },
        { args: ["mcp"], env: { STRIDER_SESSION: "../outside" } },
        { args: ["start", "--name", "../outside"], env: {} },
        { args: ["start", "--fork", "../outside"], env: {} },
        { args: ["mcp", "--start", "--name", "../outside"], env: {} }
      ]
      for (const test of cases) {
        const result = strider({ XDG_RUNTIME_DIR: temporary, XDG_STATE_HOME: temporary, ...test.env }, ...test.args)
        assert.notStrictEqual(result.status, 0)
        assert.strictEqual(result.stdout, "", result.stdout)
        assert.match(result.stderr, /session name|a name is/)
      }
      assert.deepEqual(fs.readdirSync(temporary), [])
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true })
    }
  }, 60_000)

  it("still lists the running sessions when the named session has no directory", () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "strider-files-"))
    try {
      fs.mkdirSync(path.join(temporary, "strider", "other"), { recursive: true, mode: 0o700 })
      fs.chmodSync(path.join(temporary, "strider"), 0o700)
      fs.writeFileSync(Session.paths(path.join(temporary, "strider"), "other").socket, "")
      const result = strider({ XDG_RUNTIME_DIR: temporary, XDG_STATE_HOME: temporary }, "-s", "nope", "pages")
      assert.strictEqual(result.status, 20)
      assert.include(result.stderr, "running: other")
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true })
    }
  })

  // Linux-only: proving that a neighbour survives process selection requires the /proc command-line scan.
  it.skipIf(process.platform !== "linux")(
    "prunes a session without killing a process of another whose name starts the same",
    async () => {
      const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "strider-files-"))
      // A real process whose command line names the other session's profile, as a browser's does
      const other = path.join(temporary, "strider", "ab", "profile")
      const browser = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)", other], { stdio: "ignore" })
      const exited = new Promise<NodeJS.Signals | null>((resolve) =>
        browser.once("exit", (_, signal) => resolve(signal))
      )
      try {
        await new Promise((resolve) => browser.once("spawn", resolve))
        fs.mkdirSync(path.join(temporary, "strider", "a"), { recursive: true, mode: 0o700 })
        fs.chmodSync(path.join(temporary, "strider"), 0o700)
        strider({ XDG_RUNTIME_DIR: temporary, XDG_STATE_HOME: temporary }, "prune", "a")
        assert.isFalse(fs.existsSync(path.join(temporary, "strider", "a")))
        const killed = await Promise.race([exited, new Promise((resolve) => setTimeout(() => resolve("alive"), 500))])
        assert.strictEqual(killed, "alive")
      } finally {
        browser.kill("SIGKILL")
        fs.rmSync(temporary, { recursive: true, force: true })
      }
    }
  )

  it("keeps MCP filesystem failures off stdout", () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "strider-files-"))
    try {
      fs.mkdirSync(path.join(temporary, "strider"), { mode: 0o777 })
      fs.chmodSync(path.join(temporary, "strider"), 0o777)
      const result = strider({ XDG_RUNTIME_DIR: temporary }, "mcp", "-s", "example")
      assert.notStrictEqual(result.status, 0)
      assert.strictEqual(result.stdout, "")
      assert.include(result.stderr, "Unsafe session directory")
      assert.notMatch(result.stderr, /ERROR \(#\d+\)|\n\s+at /)
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true })
    }
  })

  it("rejects session directory symlinks before connecting", async () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "strider-files-"))
    try {
      const root = path.join(temporary, "strider")
      fs.mkdirSync(root, { mode: 0o700 })
      fs.mkdirSync(path.join(temporary, "target"), { mode: 0o700 })
      fs.symlinkSync(path.join(temporary, "target"), path.join(root, "example"))
      const result = await Effect.runPromiseExit(Effect.scoped(Client.session(root, "example")))
      assert.isTrue(Exit.isFailure(result))
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true })
    }
  })

  it("rejects wrong-owner metadata (mock; no second user)", () => {
    assert.isFalse(
      Session.trustedAlias({ uid: 42, mode: 0o777, isDirectory: () => false, isSymbolicLink: () => true }, 43)
    )
    assert.isFalse(
      Session.privateDirectory({ uid: 42, mode: 0o700, isDirectory: () => true, isSymbolicLink: () => false }, 43)
    )
  })

  it("accepts a private root and leaves a missing root absent", async () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "strider-files-"))
    try {
      const root = path.join(temporary, "strider")
      assert.deepEqual(await Effect.runPromise(Client.running(root).pipe(Effect.provide(NodeServices.layer))), [])
      assert.isFalse(fs.existsSync(root))
      fs.mkdirSync(root, { mode: 0o700 })
      assert.deepEqual(await Effect.runPromise(Client.running(root).pipe(Effect.provide(NodeServices.layer))), [])
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true })
    }
  })

  it("rejects unsafe ancestors before creating a missing root", async () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "strider-files-"))
    try {
      fs.chmodSync(temporary, 0o777)
      const root = path.join(temporary, "strider")
      assert.isTrue(Exit.isFailure(await Effect.runPromiseExit(Session.validateRoot(root, true))))
      assert.isFalse(fs.existsSync(root))
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true })
    }
  })

  it("rejects an unsafe root before connecting", async () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "strider-files-"))
    try {
      fs.chmodSync(temporary, 0o777)
      const result = await Effect.runPromiseExit(Effect.scoped(Client.session(temporary, "example")))
      assert.isTrue(Exit.isFailure(result))
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true })
    }
  })

  it("uses the current user identity in the fallback", () => {
    assert.strictEqual(Session.root({}, "/tmp"), `/tmp/strider-${process.getuid!()}`)
  })

  it("rejects a symlink root before listing", async () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "strider-files-"))
    try {
      fs.mkdirSync(path.join(temporary, "actual"), { mode: 0o700 })
      const root = path.join(temporary, "strider")
      fs.symlinkSync(path.join(temporary, "actual"), root)
      const result = await Effect.runPromiseExit(Client.running(root).pipe(Effect.provide(NodeServices.layer)))
      assert.isTrue(Exit.isFailure(result))
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true })
    }
  })

  it("refuses to list sessions in a pre-existing accessible root", async () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "strider-files-"))
    try {
      const root = Session.root({ XDG_RUNTIME_DIR: temporary }, temporary)
      fs.mkdirSync(root)
      fs.chmodSync(root, 0o777)
      fs.mkdirSync(path.join(root, "example"))
      fs.writeFileSync(Session.paths(root, "example").socket, "")
      const result = await Effect.runPromiseExit(Client.running(root).pipe(Effect.provide(NodeServices.layer)))
      assert.isTrue(Exit.isFailure(result), `Expected rejection, got ${JSON.stringify(result)}`)
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true })
    }
  })

  it("does not append startup stderr through a pre-existing log symlink", async () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "strider-files-"))
    const previous = process.env.XDG_RUNTIME_DIR
    try {
      process.env.XDG_RUNTIME_DIR = temporary
      const root = Session.root(process.env, temporary)
      fs.mkdirSync(root)
      fs.chmodSync(root, 0o700)
      const target = path.join(temporary, "target")
      fs.writeFileSync(target, "original\n")
      fs.symlinkSync(target, path.join(root, `.start-${process.pid}.log`))
      const plantedSocket = path.join(root, `.start-${process.pid}.sock`)
      fs.writeFileSync(plantedSocket, "leave untouched")
      const daemon = path.join(temporary, "daemon.cjs")
      const marker = path.join(temporary, "executed")
      fs.writeFileSync(
        daemon,
        "require('node:fs').writeFileSync(" + JSON.stringify(marker) +
          ", 'yes'); process.stderr.write('startup-marker\\n'); process.exitCode = 1\n"
      )
      await Effect.runPromiseExit(Client.start([], daemon).pipe(Effect.provide(NodeServices.layer)))
      assert.strictEqual(fs.readFileSync(target, "utf8"), "original\n")
      assert.strictEqual(fs.readFileSync(marker, "utf8"), "yes")
      assert.strictEqual(fs.readFileSync(plantedSocket, "utf8"), "leave untouched")
    } finally {
      if (previous === undefined) delete process.env.XDG_RUNTIME_DIR
      else process.env.XDG_RUNTIME_DIR = previous
      fs.rmSync(temporary, { recursive: true, force: true })
    }
  })

  it("does not reach a socket planted in a root that was missing when the client was made", async () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "strider-files-"))
    const planted = net.createServer((socket) => {
      connected = true
      socket.destroy()
    })
    let connected = false
    try {
      const root = path.join(temporary, "strider")
      await Effect.runPromiseExit(
        Effect.scoped(Effect.gen(function*() {
          const client = yield* Client.session(root, "example")
          // What another user could do in a shared /tmp once the check has found nothing: the mode stands in for
          // the owner, as the test runs as one user
          fs.mkdirSync(path.join(root, "example"), { recursive: true })
          fs.chmodSync(root, 0o777)
          fs.chmodSync(path.join(root, "example"), 0o777)
          yield* Effect.promise(() =>
            new Promise<void>((resolve) => planted.listen(Session.paths(root, "example").socket, resolve))
          )
          yield* client.Info()
        })).pipe(Effect.timeout("2 seconds"))
      )
      assert.isFalse(connected, "the client connected to a socket in a root it never validated")
    } finally {
      planted.close()
      fs.rmSync(temporary, { recursive: true, force: true })
    }
  })

  it("accepts an OS temporary directory reached through its owner's symlink, as macOS's /var and /tmp are", async () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "strider-files-"))
    try {
      fs.mkdirSync(path.join(temporary, "real"), { mode: 0o700 })
      fs.symlinkSync("real", path.join(temporary, "alias"))
      const result = strider({ TMPDIR: path.join(temporary, "alias"), XDG_STATE_HOME: temporary }, "sessions")
      assert.strictEqual(result.status, 0, result.stderr)
      assert.include(result.stdout, "No sessions")
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true })
    }
  })

  it("refuses a prune name that leaves the session root", () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "strider-files-"))
    try {
      fs.mkdirSync(path.join(temporary, "strider"), { mode: 0o700 })
      fs.mkdirSync(path.join(temporary, "outside"), { mode: 0o700 })
      fs.writeFileSync(path.join(temporary, "outside", "keep"), "keep")
      const result = strider({ XDG_RUNTIME_DIR: temporary, XDG_STATE_HOME: temporary }, "prune", "../outside")
      assert.isTrue(fs.existsSync(path.join(temporary, "outside", "keep")), result.stdout + result.stderr)
      assert.notStrictEqual(result.status, 0)
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true })
    }
  })

  it("explains an unsafe root without a defect's log line and stack", () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "strider-files-"))
    try {
      fs.mkdirSync(path.join(temporary, "strider"))
      fs.chmodSync(path.join(temporary, "strider"), 0o777)
      const result = strider({ XDG_RUNTIME_DIR: temporary, XDG_STATE_HOME: temporary }, "sessions")
      assert.notStrictEqual(result.status, 0)
      assert.include(result.stderr, path.join(temporary, "strider"))
      assert.notMatch(result.stderr, /ERROR \(#\d+\)|\n\s+at /)
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true })
    }
  })

  it("refuses strider start --webkit --user-data-dir before creating the directory or spawning MiniBrowser", () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "strider-files-"))
    try {
      const marker = path.join(temporary, "spawned")
      const executable = path.join(temporary, "MiniBrowser")
      fs.writeFileSync(executable, `#!/bin/sh\ntouch ${JSON.stringify(marker)}\nexit 1\n`)
      fs.chmodSync(executable, 0o755)
      const missingDir = path.join(temporary, "kept-profile")
      const result = strider(
        { XDG_RUNTIME_DIR: temporary, XDG_STATE_HOME: temporary },
        "start",
        "--name",
        "wk-uda",
        "--webkit",
        executable,
        "--user-data-dir",
        missingDir
      )
      assert.isUndefined(result.error)
      assert.notStrictEqual(result.status, 0)
      assert.include(result.stderr, "BrowserError")
      assert.include(result.stderr, "userDataDir is unsupported on WebKit")
      assert.include(result.stderr, "StorageState")
      assert.include(result.stderr, "WebKit.layerAttach")
      assert.isFalse(fs.existsSync(missingDir), "must not create --user-data-dir on WebKit")
      assert.isFalse(fs.existsSync(marker), "must not spawn MiniBrowser when --user-data-dir is refused")
      assert.isFalse(
        fs.existsSync(path.join(temporary, "strider", "wk-uda")),
        "must clean up the session directory after launch refusal"
      )
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform !== "linux")(
    "passes the session profile directory as temporaryDirectory when starting WebKit without --user-data-dir",
    () => {
      const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "strider-files-"))
      try {
        const recorded = path.join(temporary, "xdg-data-home")
        const executable = path.join(temporary, "MiniBrowser")
        fs.writeFileSync(
          executable,
          `#!/bin/sh\nprintf '%s' "$XDG_DATA_HOME" > ${JSON.stringify(recorded)}\nexit 1\n`
        )
        fs.chmodSync(executable, 0o755)
        const result = strider(
          { XDG_RUNTIME_DIR: temporary, XDG_STATE_HOME: temporary },
          "start",
          "--name",
          "wk-tmp",
          "--webkit",
          executable
        )
        assert.isUndefined(result.error)
        assert.notStrictEqual(result.status, 0)
        assert.isTrue(fs.existsSync(recorded), `MiniBrowser should have run: ${result.stderr}`)
        const xdgDataHome = fs.readFileSync(recorded, "utf8")
        const expectedProfile = path.join(temporary, "strider", "wk-tmp", "profile")
        assert.isTrue(
          xdgDataHome.startsWith(path.join(expectedProfile, "strider-webkit-")) && xdgDataHome.endsWith("/data"),
          `expected temporary profile under ${expectedProfile}, got ${xdgDataHome}`
        )
        assert.isFalse(
          fs.existsSync(path.join(temporary, "strider", "wk-tmp")),
          "must clean up the session directory after failed launch"
        )
      } finally {
        fs.rmSync(temporary, { recursive: true, force: true })
      }
    }
  )
})
