/** CLI help is discoverable before a session or browser has been started. */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { afterAll, assert, beforeAll, describe, it, vi } from "@effect/vitest"
import * as CliOutput from "effect/cli/CliOutput"
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Result from "effect/Result"
import { spawnSync } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
// `Main.run` imports these as it needs them: loading them with the file keeps that time out of the first case's limit
/* oxlint-disable import/no-unassigned-import -- loaded for their load time alone */
import "../src/internal/cli.ts"
import "../src/internal/cli/daemon.ts"
import "../src/internal/cli/mcp.ts"
/* oxlint-enable import/no-unassigned-import */
import * as Main from "../src/internal/cli/main.ts"
import * as Tools from "../src/internal/tools.ts"

const bin = new URL("../src/bin/strider.ts", import.meta.url).pathname

/** Starts the command in a process of its own, for what only a process has: an exit code, streams, and files. */
const invoke = (...args: ReadonlyArray<string>) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "strider-help-"))
  try {
    const started = performance.now()
    // A failed command ends by process.exit(), which can deadlock on Node's background threads (nodejs/node#64274)
    const result = spawnSync(process.execPath, ["--single-threaded", bin, ...args], {
      encoding: "utf8",
      timeout: 10_000,
      env: {
        ...process.env,
        XDG_RUNTIME_DIR: root,
        XDG_STATE_HOME: root,
        NO_COLOR: "1",
        // Node warns on stderr when both are set
        FORCE_COLOR: undefined
      }
    })
    if (process.env.STRIDER_HELP_TIMINGS === "1") {
      process.stderr.write(`strider ${args.join(" ")}: ${(performance.now() - started).toFixed(3)} ms\n`)
    }
    assert.isUndefined(result.error)
    assert.isNull(result.signal)
    return {
      code: result.status,
      text: result.stdout + result.stderr,
      stdout: result.stdout,
      stderr: result.stderr,
      files: fs.readdirSync(root)
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}

// The commands run in this process must not see the machine's own sessions
let sessionRoot: string
beforeAll(() => {
  sessionRoot = fs.mkdtempSync(path.join(os.tmpdir(), "strider-help-"))
  vi.stubEnv("XDG_RUNTIME_DIR", sessionRoot)
  vi.stubEnv("XDG_STATE_HOME", sessionRoot)
})
afterAll(() => {
  vi.unstubAllEnvs()
  fs.rmSync(sessionRoot, { recursive: true, force: true })
})

const plain = Layer.mergeAll(NodeServices.layer, CliOutput.layer(CliOutput.defaultFormatter({ colors: false })))

/** Runs the command in this process, as `bin/strider.ts` does, and collects what it prints. */
const run = Effect.fnUntraced(function*(...args: ReadonlyArray<string>) {
  const console = yield* Console.Console
  let stdout = ""
  let stderr = ""
  let text = ""
  const result = yield* Main.run(args, bin).pipe(
    Effect.provideService(Console.Console, {
      ...console,
      log: (...values: ReadonlyArray<unknown>) => {
        const line = `${values.join(" ")}\n`
        stdout += line
        text += line
      },
      error: (...values: ReadonlyArray<unknown>) => {
        const line = `${values.join(" ")}\n`
        stderr += line
        text += line
      }
    }),
    Effect.provide(plain),
    Effect.result
  )
  return { failed: Result.isFailure(result), stdout, stderr, text }
})

const help = Effect.fnUntraced(function*(...args: ReadonlyArray<string>) {
  const result = yield* run(...args, "--help")
  assert.isFalse(result.failed, result.text)
  assert.strictEqual(result.stderr, "", result.text)
  return result.stdout
})

describe("strider help", () => {
  it.effect("does not describe find as reusing a snapshot until explicitly refreshed", () =>
    Effect.gen(function*() {
      const text = (yield* help("find")).replace(/\s+/g, " ")
      assert.notInclude(text, "taking one if there is none")
      assert.notInclude(Tools.find.description!, "taking one if there is none")
    }))

  it("shows root help without a session selector", () => {
    const result = invoke("--help")
    assert.strictEqual(result.code, 0, result.text)
    assert.strictEqual(result.stderr, "", result.text)
    const text = result.stdout
    assert.match(text, /^\s+select\b/m)
    assert.match(text, /^\s+mcp\b/m)
    assert.match(text, /^\s+agent\b/m)
    for (const tool of Object.values(Tools.toolkit.tools)) {
      if (tool.name !== "newPage" && tool.name !== "dialog") {
        assert.include(text.replace(/\s+/g, " "), tool.description!.slice(0, 65), tool.name)
      }
    }
  })

  it.effect("shows short select help without a session selector", () =>
    Effect.gen(function*() {
      const result = yield* run("select", "-h")
      assert.isFalse(result.failed, result.text)
      assert.strictEqual(result.stderr, "", result.text)
      assert.include(result.stdout, "role=")
    }))

  for (const args of [["select", "target", "label"], ["fill", "target", "--", "--help"]]) {
    it(`forwards ${args.join(" ")} to the selected session`, () => {
      const result = invoke("-s", "help-check", ...args)
      assert.strictEqual(result.code, 20, result.text)
      assert.include(result.stderr, "No session named help-check is running", result.text)
    })
  }

  it.effect("keeps local argument errors after the argument terminator", () =>
    Effect.gen(function*() {
      const result = yield* run("sessions", "--", "--help")
      assert.isTrue(result.failed)
      assert.include(result.stderr, "Unexpected positional argument: \"--help\"", result.text)
    }))

  for (const args of [["browsers"], ["sessions"], ["select"], ["page", "new"]]) {
    it.effect(`preserves local flags in ${args.join(" ")} help`, () =>
      Effect.gen(function*() {
        const text = yield* help(...args)
        assert.include(text, "--json")
        if (args.length === 2) {
          assert.include(text.replace(/\s+/g, " "), Tools.toolkit.tools.newPage.description!.slice(0, 65), "newPage")
        }
      }))
  }
  it.effect("discovers session and page commands with a session selector before starting a browser", () =>
    Effect.gen(function*() {
      const text = yield* help("-s", "help-check")
      for (const command of ["page", "find", "snapshot", "select", "click", "history", "stop"]) {
        assert.match(text, new RegExp(`^\\s+${command}\\b`, "m"), `Missing ${command} from help:\n${text}`)
      }
    }))

  it.effect("shows select's target and labels through command help without connecting to a session", () =>
    Effect.gen(function*() {
      const text = yield* help("-s", "help-check", "select")
      assert.match(text, /USAGE/)
      assert.match(text, /\btarget\b/)
      assert.match(text, /\blabel\b/)
      assert.include(text, "role=")
    }))

  it.effect("discovers page subcommands and reaches page new's argument help without a session", () =>
    Effect.gen(function*() {
      const pages = yield* help("-s", "help-check", "page")
      assert.match(pages, /^\s+new\b/m)
      assert.match(pages, /^\s+viewport\b/m)
      const text = yield* help("-s", "help-check", "page", "new")
      assert.match(text, /USAGE/)
      assert.match(text, /\burl\b/)
      assert.include(text, "--name")
    }))

  it.effect("describes every start flag, beyond its type", () =>
    Effect.gen(function*() {
      const text = yield* help("start")
      for (
        const flag of [
          "name",
          "chromium",
          "firefox",
          "webkit",
          "attach",
          "attach-env",
          "user-data-dir",
          "state",
          "fork",
          "viewport",
          "idle",
          "owner-pid",
          "secret"
        ]
      ) {
        const row = text.split("\n").find((line) => line.trimStart().startsWith(`--${flag} `))
        assert.isDefined(row, `Missing --${flag} from help:\n${text}`)
        assert.match(row!, /^\s+--\S+\s+\S+\s{2,}\S/, `Missing description for --${flag}:\n${text}`)
      }
    }))

  it.effect("describes each command in the root listing, as the toolkit's tools are described", () =>
    Effect.gen(function*() {
      const text = yield* help("-s", "help-check")
      for (
        const command of [
          "start",
          "browsers",
          "sessions",
          "prune",
          "mcp",
          "pages",
          "snapshot",
          "find",
          "screenshot",
          "goto",
          "back",
          "click",
          "fill",
          "press",
          "select",
          "scroll",
          "next",
          "await",
          "expect",
          "history",
          "route",
          "dialog",
          "remove",
          "page",
          "tabs",
          "control",
          "release",
          "run",
          "state",
          "export",
          "stop"
        ]
      ) {
        assert.match(text, new RegExp(`^ +${command} +\\S`, "m"), `Missing description for ${command}`)
      }
    }))

  it.effect("shows mcp help and describes its flags", () =>
    Effect.gen(function*() {
      const text = yield* help("mcp")
      assert.include(text, "strider mcp")
      for (
        const flag of [
          "start",
          "keep",
          "session",
          "name",
          "chromium",
          "firefox",
          "webkit",
          "attach",
          "attach-env",
          "user-data-dir",
          "state",
          "fork",
          "viewport",
          "idle",
          "owner-pid",
          "secret"
        ]
      ) {
        const row = text.split("\n").find((line) => new RegExp(`^\\s+--${flag}(?:, -s)? `).test(line))
        assert.isDefined(row, `Missing --${flag}:\n${text}`)
        assert.match(
          row!,
          flag === "start" || flag === "keep" ? /^\s+--\S+\s{2,}\S/ : /^\s+--\S+(?: -s)?\s+\S+\s{2,}\S/,
          `Missing description for --${flag}`
        )
      }
      assert.include(text, "-s")
      assert.include(text, "STRIDER_SESSION")
      assert.include(text, "mcp-<pid>")
      assert.include(text, "--keep")
    }))

  it.effect("shows mcp help with a session selector", () =>
    Effect.gen(function*() {
      assert.include(yield* help("-s", "help-check", "mcp"), "strider mcp")
    }))

  it.effect("shows mcp help with start and keep flags", () =>
    Effect.gen(function*() {
      assert.include(yield* help("mcp", "--start", "--chromium", "/no/browser", "--keep"), "strider mcp")
    }))
  for (
    const [group, commands] of [
      ["page", ["new", "name"]],
      ["dialog", ["handle"]],
      ["state", ["save"]],
      ["export", [
        "test"
      ]]
    ] as const
  ) {
    it.effect(`describes nested ${group} commands`, () =>
      Effect.gen(function*() {
        const text = yield* help(group)
        for (const command of commands) {
          assert.match(text, new RegExp(`^ +${command} +\\S`, "m"), `Missing description for ${group} ${command}`)
        }
      }))
  }

  it.effect("explains the explicit fork state destination in export test help", () =>
    Effect.gen(function*() {
      const text = (yield* help("export", "test")).replace(/\s+/g, " ")
      assert.include(text, "--state")
      assert.include(text, "initial fork snapshot")
      assert.include(text, "--user-data-dir")
    }))

  it.effect("reuses the dialog toolkit description in dialog handle help", () =>
    Effect.gen(function*() {
      const text = yield* help("dialog", "handle")
      assert.include(text.replace(/\s+/g, " "), Tools.toolkit.tools.dialog.description!.slice(0, 65), "dialog")
    }))
})

describe("strider agent instructions", () => {
  it("prints a versioned guide to stdout without creating a session", () => {
    const result = invoke("agent", "instructions")
    const manifest = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"))
    assert.strictEqual(result.code, 0, result.text)
    assert.strictEqual(result.stderr, "")
    assert.deepStrictEqual(result.files, [])
    assert.include(result.stdout, `@usestrider/browser v${manifest.version}`)
  })

  it.effect("emits the same guide as a skill, with metadata and no extra output", () =>
    Effect.gen(function*() {
      const guide = yield* run("agent", "instructions")
      const skill = invoke("agent", "instructions", "--skill")
      assert.isFalse(guide.failed, guide.text)
      assert.strictEqual(skill.code, 0, skill.text)
      assert.strictEqual(skill.stderr, "")
      assert.deepStrictEqual(skill.files, [])
      const parts = skill.stdout.split("---\n")
      assert.strictEqual(parts[0], "")
      assert.include(parts[1]!, "name: strider\n")
      assert.match(parts[1]!, /^description: .+/m)
      assert.strictEqual(parts.slice(2).join("---\n"), `\n${guide.stdout}`)
    }))

  it.effect("discovers the command and its skill flag through help", () =>
    Effect.gen(function*() {
      assert.match(yield* help("agent"), /^\s+instructions\b/m)
      assert.include(yield* help("agent", "instructions"), "--skill")
    }))

  it("rejects unknown flags locally instead of trying to contact a session", () => {
    const result = invoke("agent", "instructions", "--unknown")
    assert.notStrictEqual(result.code, 0)
    assert.include(result.stderr, "--unknown", result.text)
    assert.notInclude(result.stdout, "No session", result.text)
    assert.notInclude(result.stderr, "No session", result.text)
    assert.deepStrictEqual(result.files, [])
  })
})
