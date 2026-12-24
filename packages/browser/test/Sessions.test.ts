/**
 * The CLI sessions, without a browser: the ledger a program keeps, `strider mcp`'s arguments, and what an exported
 * test keeps of its session: a statement for every tool but the reads; a tab the session took with control, marked;
 * a page strider mcp opened; a renamed page; a removed declaration; secrets wherever the session put them in, but
 * not in a check's text, and a `%…%` that names none as text; a fork or profile, said; a wait's deadline; a dialog's
 * answer; and a page no command opened, declared where a step names it, from what the session recorded of it.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Declaration, Diagnostics, Ledger, Reason } from "@usestrider/browser"
import * as McpSchema from "effect/ai/McpSchema"
import * as Tool from "effect/ai/Tool"
import * as Command from "effect/cli/Command"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import type * as Scope from "effect/Scope"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import * as Daemon from "../src/internal/cli/daemon.ts"
import * as ExportTest from "../src/internal/cli/exportTest.ts"
import * as Mcp from "../src/internal/cli/mcp.ts"
import * as Recorder from "../src/internal/cli/recorder.ts"
import * as Session from "../src/internal/cli/session.ts"
import * as Operation from "../src/internal/operation.ts"
import * as Tools from "../src/internal/tools.ts"

describe("Session.scan", () => {
  it("reads the session before stop", () => {
    assert.deepStrictEqual(Session.scan(["-s", "checkout", "stop"]), { session: "checkout", command: "stop" })
  })

  it("reads the session after stop", () => {
    assert.deepStrictEqual(Session.scan(["stop", "-s", "checkout"]), { session: "checkout", command: "stop" })
  })
  it("reads long session flags on either side of the command", () => {
    for (const flags of [["--session", "checkout"], ["--session=checkout"], ["-s=checkout"]]) {
      for (const argv of [[...flags, "stop"], ["stop", ...flags]]) {
        assert.deepStrictEqual(Session.scan(argv), { session: "checkout", command: "stop" })
      }
    }
  })

  it("preserves inline command data and stops at the literal boundary", () => {
    for (
      const data of [
        ["fill", "css=input", "text containing --session=other"],
        ["expect", "css=p", "visible", "--text=--session=other"],
        ["fill", "css=input", "--", "-s", "other"],
        ["run", "file.ts", "--", "--session=other"]
      ]
    ) {
      const argv = ["-s", "checkout", ...data]
      assert.deepStrictEqual(Session.scan(argv), { session: "checkout", command: data[0] })
      assert.deepStrictEqual(Session.withoutSession(argv), data)
    }
    assert.deepStrictEqual(Session.scan(["--", "-s", "other"]), { session: undefined, command: undefined })
    assert.deepStrictEqual(Session.scan(["stop", "--", "--session=other"]), { session: undefined, command: "stop" })
    assert.deepStrictEqual(Session.scan(["-p", "stop", "pages", "--session=checkout"]), {
      session: "checkout",
      command: "pages"
    })
    assert.deepStrictEqual(Session.scan(["stop", "-p", "--", "-s", "other"]), {
      session: undefined,
      command: "stop"
    })
  })

  it("removes only session options before the literal boundary", () => {
    for (const flags of [["-s", "checkout"], ["--session", "checkout"], ["--session=checkout"]]) {
      const data = ["--page=stop", "fill", "css=input", "--", "--session=other", "-s", "literal"]
      const argv = [...data.slice(0, 2), ...flags, ...data.slice(2)]
      assert.deepStrictEqual(Session.scan(argv), { session: "checkout", command: "fill" })
      assert.deepStrictEqual(Session.withoutSession(argv), data)
    }
  })
})

describe("Ledger", () => {
  it.effect("records what a program owns while it owns it, and forgets it as the program ends", () =>
    Effect.gen(function*() {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), "strider-ledger-"))
      yield* Effect.scoped(Effect.gen(function*() {
        const context = yield* Layer.build(Ledger.layer(directory))
        const ledger = yield* Ledger.CurrentLedger.pipe(Effect.provideContext(context))
        yield* ledger.add({ _tag: "Directory", path: "/tmp/strider-downloads-a" })
        yield* ledger.add({
          _tag: "Browser",
          pid: 4242,
          executable: "/usr/bin/chromium",
          profile: "/tmp/strider-chromium-b"
        })
        yield* ledger.remove({ _tag: "Directory", path: "/tmp/strider-downloads-a" })
        const records = yield* Ledger.read(directory)
        assert.strictEqual(records.length, 1)
        assert.strictEqual(records[0]!.record.owner.pid, process.pid)
        assert.deepStrictEqual(records[0]!.record.items, [
          { _tag: "Browser", pid: 4242, executable: "/usr/bin/chromium", profile: "/tmp/strider-chromium-b" }
        ])
      }))
      // A program that ends cleanly leaves no record
      assert.deepStrictEqual(yield* Ledger.read(directory), [])
      yield* (yield* FileSystem.FileSystem).remove(directory, { recursive: true })
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("records nothing unless a program provides it", () =>
    Effect.gen(function*() {
      const ledger = yield* Ledger.CurrentLedger
      yield* ledger.add({ _tag: "Directory", path: "/tmp/nowhere" })
    }))
})

describe("strider mcp", () => {
  it("tells a client which tools only read and which act on a page as a person would", () => {
    const hints = (name: Tools.ToolName) => {
      const annotations = Tools.toolkit.tools[name].annotations
      return [Context.get(annotations, Tool.Readonly), Context.get(annotations, Tool.Destructive)]
    }
    for (const name of ["pages", "tabs", "snapshot", "find", "screenshot", "history", "expect"] as const) {
      assert.deepStrictEqual(hints(name), [true, false], name)
    }
    for (const name of ["newPage", "next", "await", "route", "dialog", "control", "release", "scroll"] as const) {
      assert.deepStrictEqual(hints(name), [false, false], name)
    }
    for (const name of ["goto", "back", "click", "fill", "press", "select"] as const) {
      assert.deepStrictEqual(hints(name), [false, true], name)
    }
  })

  it("gives a client a screenshot as an image, with the digest as text", () => {
    const structuredContent = { outcome: { mediaType: "image/png", data: "iVBORw0K" }, sinceLast: ["navigated"] }
    const answered = new McpSchema.CallToolResult({
      structuredContent,
      content: [{ type: "text", text: JSON.stringify(structuredContent) }]
    })
    const shown = Mcp.asImage(answered)
    assert.instanceOf(shown, McpSchema.CallToolResult)
    const [image, text] = (shown as McpSchema.CallToolResult).content
    assert.deepStrictEqual(image, {
      type: "image",
      mimeType: "image/png",
      data: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a])
    })
    assert.deepStrictEqual(text, { type: "text", text: JSON.stringify({ sinceLast: ["navigated"] }) })
    // The bytes cross once, as the image
    assert.deepStrictEqual((shown as McpSchema.CallToolResult).structuredContent, {
      outcome: { mediaType: "image/png" },
      sinceLast: ["navigated"]
    })
    // A failure is as it was
    const failed = new McpSchema.CallToolResult({ isError: true, content: [{ type: "text", text: "{}" }] })
    assert.strictEqual(Mcp.asImage(failed), failed)
  })

  const parse = (argv: ReadonlyArray<string>, env: Readonly<Record<string, string>>) =>
    Mcp.parse(argv, 7, env).pipe(Effect.provide(NodeServices.layer))

  it.effect("uses explicit session flags before environment defaults, and takes nothing after --", () =>
    Effect.gen(function*() {
      for (const flag of [["-s", "shop"], ["--session", "shop"], ["--session=shop"]]) {
        for (const argv of [[...flag, "mcp"], ["mcp", ...flag]]) {
          assert.deepStrictEqual(yield* parse(argv, { STRIDER_SESSION: "env" }), { _tag: "Serve", session: "shop" })
        }
        assert.deepStrictEqual(yield* parse(["mcp", ...flag, "--start"], {}), {
          _tag: "Start",
          session: "shop",
          start: ["start", "--name", "shop", "--owner-pid", "7"]
        })
      }
      // What follows -- is an operand, which mcp takes none of, never a session flag
      const literal = yield* Effect.exit(parse(["mcp", "--", "--session=other"], { STRIDER_SESSION: "env" }))
      assert.isTrue(literal._tag === "Failure")
    }))

  it.effect("serves a session it is named, or one it starts, which ends with it unless kept", () =>
    Effect.gen(function*() {
      assert.deepStrictEqual(yield* parse(["mcp", "-s", "shop"], {}), { _tag: "Serve", session: "shop" })
      assert.deepStrictEqual(yield* parse(["-s", "shop", "mcp"], {}), { _tag: "Serve", session: "shop" })
      assert.deepStrictEqual(yield* parse(["mcp"], { STRIDER_SESSION: "env" }), { _tag: "Serve", session: "env" })
      assert.strictEqual((yield* parse(["mcp"], {}))?._tag, "Invalid")
      assert.deepStrictEqual(
        yield* parse(["mcp", "--start", "--chromium", "/bin/chromium", "--viewport", "1440x1000"], {}),
        {
          _tag: "Start",
          session: "mcp-7",
          start: [
            "start",
            "--name",
            "mcp-7",
            "--chromium",
            "/bin/chromium",
            "--viewport",
            "1440x1000",
            "--owner-pid",
            "7"
          ]
        }
      )
      // Each browser argument goes on joined with =, as one that starts with -- must be
      assert.deepStrictEqual(
        yield* parse(
          [
            "mcp",
            "--start",
            "--chromium",
            "/bin/chromium",
            "--browser-arg=--lang=fr",
            "--browser-arg=--mute-audio",
            "--headed"
          ],
          {}
        ),
        {
          _tag: "Start",
          session: "mcp-7",
          start: [
            "start",
            "--name",
            "mcp-7",
            "--chromium",
            "/bin/chromium",
            "--browser-arg=--lang=fr",
            "--browser-arg=--mute-audio",
            "--headed",
            "--owner-pid",
            "7"
          ]
        }
      )
      assert.deepStrictEqual(
        yield* parse(["mcp", "--start", "--keep", "--name", "kept", "--firefox", "/bin/firefox"], {}),
        {
          _tag: "Start",
          session: "kept",
          start: ["start", "--name", "kept", "--firefox", "/bin/firefox"]
        }
      )
      assert.deepStrictEqual(
        yield* parse(
          [
            "mcp",
            "--start",
            "--chromium",
            "/bin/chromium",
            "--idle",
            "5 minutes",
            "--capture",
            "strict",
            "--ffmpeg",
            "/bin/ffmpeg",
            "--allow-video",
            "--secret",
            "pw=PW"
          ],
          {}
        ),
        {
          _tag: "Start",
          session: "mcp-7",
          start: [
            "start",
            "--name",
            "mcp-7",
            "--chromium",
            "/bin/chromium",
            "--idle",
            "5 minutes",
            "--capture",
            "strict",
            "--ffmpeg",
            "/bin/ffmpeg",
            "--allow-video",
            "--secret",
            "pw=PW",
            "--owner-pid",
            "7"
          ]
        }
      )
    }))
})

describe("strider state save diagnostics", () => {
  for (const preset of ["strict", "local"] as const) {
    it.effect(`formats an invalid --site under ${preset}`, () =>
      Effect.gen(function*() {
        const site = "https://fixture:site-password-marker@example.test:badport/?token=site-query-marker"
        // An invalid site is rejected before state save reads the session.
        const command = Daemon.commands(() => ({} as ReturnType<Parameters<typeof Daemon.commands>[0]>))
        const run = Command.runWith(command, { version: "" })(["state", "save", "unused.json", "--site", site])
        // The other commands in the tree require the daemon's private request and working-directory services.
        const services = (yield* Effect.context<Layer.Success<typeof NodeServices.layer>>()) as Context.Context<
          Effect.Services<typeof run>
        >
        const exit = yield* run.pipe(Effect.provideContext(services), Diagnostics.withPreset(preset), Effect.exit)
        const { code, message = "" } = Daemon.exitOf(exit)
        assert.notStrictEqual(code, 0)
        assert.include(message, "isn't a site, such as okta.com")
        if (preset === "local") {
          assert.include(message, site)
        } else {
          assert.notInclude(message, "site-password-marker")
          assert.notInclude(message, "site-query-marker")
        }
      }).pipe(Effect.provide(NodeServices.layer)))
  }
})

describe("strider start's launch flags", () => {
  type StartFlags = Command.Command.Config.Infer<typeof Daemon.startFlags>
  /** `start`'s flags as the daemon parses them, or the failure parsing them ended in. */
  const startFlags = Effect.fnUntraced(function*(argv: ReadonlyArray<string>) {
    let parsed: StartFlags | undefined
    const start = Command.make("start", Daemon.startFlags, (flags) => Effect.sync(() => void (parsed = flags)))
    yield* Command.runWith(Command.make("strider").pipe(Command.withSubcommands([start])), { version: "" })(
      ["start", "--name", "shop", ...argv]
    )
    return parsed
  }, Effect.provide(NodeServices.layer))

  it.effect("parses each --browser-arg as one argument, in order, and --headed", () =>
    Effect.gen(function*() {
      const parsed = yield* startFlags([
        "--chromium",
        "/bin/chromium",
        "--browser-arg=--lang=fr",
        "--headed",
        "--browser-arg=--window-size=800,600"
      ])
      assert.deepStrictEqual(parsed?.browserArgs, ["--lang=fr", "--window-size=800,600"])
      assert.isTrue(parsed?.headed)
      const plain = yield* startFlags(["--chromium", "/bin/chromium"])
      assert.deepStrictEqual(plain?.browserArgs, [])
      assert.isFalse(plain?.headed)
    }))

  it.effect("preserves literal browser arguments through MCP forwarding and test export", () =>
    Effect.gen(function*() {
      const args = ["--value=a=b=c", "a b", "a\"b", "", "`literal`", "${literal}", "a\\b"]
      const plan = yield* Mcp.parse(
        ["mcp", "--start", "--chromium", "/bin/chromium", ...args.map((arg) => `--browser-arg=${arg}`)],
        7,
        {}
      ).pipe(Effect.provide(NodeServices.layer))
      assert.strictEqual(plan?._tag, "Start")
      if (plan?._tag !== "Start") return
      const parsed = yield* startFlags(plan.start.slice(3))
      assert.deepStrictEqual(parsed?.browserArgs, args)
      if (parsed === undefined) return
      const { browser } = yield* Daemon.browserOf(parsed)
      assert.strictEqual(
        Daemon.launchSpec(browser),
        " · browser args --value=a=b=c \"a b\" \"a\\\"b\" \"\" `literal` ${literal} a\\b"
      )
      const { text } = ExportTest.render({ name: "shop", browser, secrets: {}, state: undefined, steps: [] })
      const literal = text.match(/args: (\[.*\])/u)?.[1]
      assert.isDefined(literal)
      assert.deepStrictEqual(JSON.parse(literal!), args)
    }))

  it.effect("refuses a spaced --browser-arg whose argument starts with --, which reads as a flag of its own", () =>
    Effect.gen(function*() {
      const refused = yield* Effect.flip(startFlags(["--chromium", "/bin/chromium", "--browser-arg", "--lang=fr"]))
      assert.strictEqual(refused._tag, "ShowHelp")
      const errors = refused._tag === "ShowHelp" ? refused.errors : []
      assert.deepStrictEqual(errors.map((error) => error._tag), ["InvalidValue", "UnrecognizedOption"])
      assert.include(errors[0], { option: "browser-arg" })
      assert.include(errors[1], { option: "--lang" })
      // An argument that doesn't start with - may follow it
      const spaced = yield* startFlags(["--chromium", "/bin/chromium", "--browser-arg", "about:blank"])
      assert.deepStrictEqual(spaced?.browserArgs, ["about:blank"])
    }))

  it.effect("keeps the query when attaching to a bare BiDi endpoint", () =>
    Effect.gen(function*() {
      const { browser } = yield* Daemon.browserOf({
        chromium: Option.none(),
        firefox: Option.none(),
        webkit: Option.none(),
        attach: Option.some("ws://localhost:9222?token=t"),
        attachEnv: Option.none(),
        browserArgs: [],
        headed: false
      })
      assert.deepStrictEqual(browser, {
        _tag: "Attach",
        backend: "bidi",
        endpoint: "ws://localhost:9222/session?token=t",
        supplied: "ws://localhost:9222?token=t"
      })
    }))

  it.effect("reads a fragment-bearing BiDi attachment from configuration after adding its session path", () =>
    Effect.gen(function*() {
      const parsed = yield* startFlags(["--attach", "ws://example.test#section"])
      assert.isDefined(parsed)
      const { browser } = yield* Daemon.browserOf(parsed!)
      const { endpointVariable, text } = ExportTest.render({
        name: "shop",
        browser,
        secrets: {},
        state: undefined,
        steps: []
      })
      assert.strictEqual(endpointVariable, "BROWSER_WS_ENDPOINT")
      assert.notInclude(text, "example.test")
      assert.match(text, /\/\/ Set .* path \/session/)
    }))

  it.effect("launches with the arguments and window it was given, and adds nothing when none were", () =>
    Effect.gen(function*() {
      const none = {
        chromium: Option.none(),
        firefox: Option.none(),
        webkit: Option.none(),
        attach: Option.none(),
        attachEnv: Option.none()
      }
      const { browser } = yield* Daemon.browserOf({
        ...none,
        firefox: Option.some("/bin/firefox"),
        browserArgs: ["--lang=fr"],
        headed: true
      })
      assert.deepStrictEqual(browser, {
        _tag: "Launch",
        backend: "firefox",
        executablePath: "/bin/firefox",
        args: ["--lang=fr"],
        headless: false
      })
      assert.strictEqual(Daemon.launchSpec(browser), " · headed · browser args --lang=fr")
      const plain = yield* Daemon.browserOf({
        ...none,
        chromium: Option.some("/bin/chromium"),
        browserArgs: [],
        headed: false
      })
      const launched = { _tag: "Launch", backend: "chromium", executablePath: "/bin/chromium" } as const
      assert.deepStrictEqual(plain.browser, launched)
      assert.strictEqual(Daemon.launchSpec(plain.browser), "")
      assert.strictEqual(
        Daemon.launchSpec({ ...launched, args: ["--lang=fr", "--user-agent=a b", ""] }),
        ` · browser args --lang=fr "--user-agent=a b" ""`
      )
    }))

  it.effect("refuses --browser-arg and --headed with --attach, which launches nothing", () =>
    Effect.gen(function*() {
      const attach = {
        chromium: Option.none(),
        firefox: Option.none(),
        webkit: Option.none(),
        attach: Option.some("ws://127.0.0.1:9222/session"),
        attachEnv: Option.none()
      }
      for (const launch of [{ browserArgs: ["--lang=fr"], headed: false }, { browserArgs: [], headed: true }]) {
        const refused = yield* Effect.flip(Daemon.browserOf({ ...attach, ...launch }))
        assert.strictEqual(refused.error, "InvalidInput")
        assert.include(refused.message, "--attach")
      }
      const { browser } = yield* Daemon.browserOf({ ...attach, browserArgs: [], headed: false })
      assert.strictEqual(browser._tag, "Attach")
    }))

  /** The browser `start` finds for its flags, run with these environment variables. */
  const browserIn = (env: Readonly<Record<string, string>>, ...argv: ReadonlyArray<string>) =>
    Effect.gen(function*() {
      const parsed = yield* startFlags(argv)
      assert.isDefined(parsed)
      return (yield* Daemon.browserOf(parsed!)).browser
    }).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))))

  it.effect("reads --attach-env's endpoint from the variable, and never exports it", () =>
    Effect.gen(function*() {
      // Each would be written into the test, or not, had --attach given it
      for (
        const [endpoint, backend] of [
          ["ws://browser.example/secret-path", "bidi"],
          ["ws://browser.example", "bidi"],
          ["ws://browser.example/devtools/browser/a", "chromium"],
          ["wss://u:PW@browser.example/session?token=t", "bidi"]
        ] as const
      ) {
        const browser = yield* browserIn({ REMOTE_BROWSER: endpoint }, "--attach-env", "REMOTE_BROWSER")
        assert.strictEqual(browser._tag, "Attach")
        assert.strictEqual(browser.backend, backend)
        if (browser._tag === "Attach") {
          assert.strictEqual(browser.endpoint, endpoint === "ws://browser.example" ? `${endpoint}/session` : endpoint)
          assert.strictEqual(browser.variable, "REMOTE_BROWSER")
        }
        const { endpointVariable, text } = ExportTest.render({
          name: "shop",
          browser,
          secrets: {},
          state: undefined,
          steps: []
        })
        assert.strictEqual(endpointVariable, "BROWSER_WS_ENDPOINT")
        assert.include(text, `Config.Redacted("BROWSER_WS_ENDPOINT")`)
        assert.notInclude(text, "browser.example")
        assert.notInclude(text, "secret-path")
      }
    }))

  it.effect("refuses --attach-env with another browser, with launch flags, or with no endpoint in the variable", () =>
    Effect.gen(function*() {
      const env = { REMOTE_BROWSER: "ws://u:PW@browser.example/session", EMPTY: "" }
      const refuse = Effect.fnUntraced(function*(...argv: ReadonlyArray<string>) {
        const refused = yield* Effect.flip(browserIn(env, ...argv))
        assert.strictEqual(refused._tag, "CommandFailed")
        if (refused._tag !== "CommandFailed") return ""
        assert.strictEqual(refused.error, "InvalidInput")
        assert.notInclude(refused.message, "PW")
        return refused.message
      })
      const attach = ["--attach-env", "REMOTE_BROWSER"]
      for (
        const other of [
          ["--attach", "ws://127.0.0.1:9222/session"],
          ["--chromium", "/bin/chromium"],
          ["--firefox", "/bin/firefox"],
          ["--webkit", "/bin/MiniBrowser"]
        ]
      ) {
        assert.match(yield* refuse(...attach, ...other), /exactly one of .*--attach-env/)
      }
      for (const launch of ["--headed", "--browser-arg=--lang=fr"]) {
        assert.match(yield* refuse(...attach, launch), /--headed .*--attach-env/)
      }
      for (const name of ["MISSING", "EMPTY"]) {
        assert.strictEqual(yield* refuse("--attach-env", name), `--attach-env ${name}: ${name} isn't set, or is empty`)
      }
      // The endpoint itself, given where its variable's name belongs, isn't repeated
      assert.include(yield* refuse("--attach-env", env.REMOTE_BROWSER), "takes the name of an environment variable")
    }))

  it.effect("forwards --attach-env's variable through MCP, not its endpoint", () =>
    Effect.gen(function*() {
      const plan = yield* Mcp.parse(["mcp", "--start", "--attach-env", "REMOTE_BROWSER"], 7, {
        REMOTE_BROWSER: "ws://browser.example/session"
      }).pipe(Effect.provide(NodeServices.layer))
      assert.deepStrictEqual(plan, {
        _tag: "Start",
        session: "mcp-7",
        start: ["start", "--name", "mcp-7", "--attach-env", "REMOTE_BROWSER", "--owner-pid", "7"]
      })
    }))
})

/**
 * Steps written by page name alone, keyed as the recorder keys them: a name means one page, given an id where a step
 * first names it, and a renamed page keeps its id under its new name. An id a step gives is kept.
 */
type Unkeyed = { readonly _tag: ExportTest.Step["_tag"]; readonly [key: string]: unknown }
const keyed = (steps: ReadonlyArray<Unkeyed>): Array<ExportTest.Step> => {
  const ids = new Map<string, string>()
  const id = (name: string, given?: unknown): string => {
    if (typeof given === "string") ids.set(name, given)
    else if (!ids.has(name)) ids.set(name, `${name}@${ids.size}`)
    return ids.get(name)!
  }
  const pages = (list: any) =>
    list?.map((page: any) =>
      typeof page === "string" ? { name: page, id: id(page) } : { ...page, id: id(page.name, page.id) }
    )
  const opened = (list: any) =>
    list?.map((popup: any) => ({
      ...popup,
      openerId: id(popup.opener, popup.openerId),
      id: id(popup.page, popup.id)
    }))
  return steps.map((step: any): ExportTest.Step => {
    switch (step._tag) {
      case "Rename": {
        const page = id(step.from, step.id)
        ids.delete(step.from)
        ids.set(step.to, page)
        return { ...step, id: page }
      }
      case "Segment":
        return step.pages === undefined ? step : { ...step, pages: pages(step.pages) }
      case "Eval":
        return {
          ...step,
          id: id(step.page, step.id),
          ...(step.pages === undefined ? {} : { pages: pages(step.pages) })
        }
      case "NewPage":
        return {
          ...step,
          id: id(step.page, step.id),
          ...(step.popups === undefined ? {} : { popups: opened(step.popups) })
        }
      case "Tool": {
        const pageId = step.pageId ?? (step.params.page === undefined ? undefined : id(step.params.page))
        const gives = step.tool === "newPage"
          ? step.result ?? step.params.name ?? "page"
          : step.tool === "control"
          ? step.result
          : undefined
        return {
          ...step,
          pageId,
          resultId: step.resultId ?? (gives === undefined ? undefined : id(gives)),
          ...(step.popups === undefined ? {} : { popups: opened(step.popups) })
        }
      }
      case "Remove":
        return step
      default:
        return { ...step, id: id(step.page, step.id) }
    }
  })
}
const render = (
  options: Omit<Parameters<typeof ExportTest.render>[0], "steps"> & { readonly steps: ReadonlyArray<Unkeyed> }
) => ExportTest.render({ ...options, steps: keyed(options.steps) })

describe("strider export test", () => {
  const launched = { _tag: "Launch", backend: "chromium", executablePath: "/usr/bin/chromium" } as const
  it("keeps startup sizing and replaces overrides across page renames", () => {
    const { text, placeholders } = render({
      name: "sized",
      browser: launched,
      secrets: {},
      state: undefined,
      viewport: { width: 1440, height: 1000 },
      steps: [
        { _tag: "NewPage", page: "main", url: undefined },
        { _tag: "Viewport", page: "main", viewport: { width: 800, height: 600 } },
        { _tag: "Rename", from: "main", to: "shop" },
        { _tag: "Viewport", page: "shop", viewport: { width: 640, height: 480 } }
      ]
    })
    assert.deepStrictEqual(placeholders, [])
    assert.include(text, "emulation: { viewport: { width: 1440, height: 1000 } }")
    assert.include(text, "const mainViewport = yield* main.emulate({ viewport: { width: 800, height: 600 } })")
    assert.include(
      text,
      "const shopViewport = yield* shop.emulate({ viewport: { width: 640, height: 480 } })\n        yield* mainViewport.remove"
    )
  })
  // `pnpm check` type-checks each fixture, so an export that is rendered as one has every service and import it needs
  for (
    const [fixture, browser, state] of [
      ["chromium-state", launched, "/tmp/state.json"],
      ["firefox-state", { _tag: "Launch", backend: "firefox", executablePath: "/usr/bin/firefox" }, "/tmp/state.json"],
      ["firefox", { _tag: "Launch", backend: "firefox", executablePath: "/usr/bin/firefox" }, undefined],
      ["webkit-state", { _tag: "Launch", backend: "webkit", executablePath: "/bin/MiniBrowser" }, "/tmp/state.json"],
      ["attached-state", { _tag: "Attach", backend: "chromium", endpoint: "http://localhost:9222/" }, "/tmp/state.json"]
    ] as const
  ) {
    it(`writes the type-checked export ${fixture}`, () => {
      const { placeholders, text } = render({
        name: "shop",
        browser,
        secrets: {},
        state,
        steps: [{ _tag: "NewPage", page: "main", url: "about:blank" }]
      })
      assert.deepStrictEqual(placeholders, [])
      assert.strictEqual(text, fs.readFileSync(new URL(`fixtures/exportTest/${fixture}.ts`, import.meta.url), "utf8"))
    })
  }
  it("launches the exported test's browser with the session's arguments and window", () => {
    const layerOf = (browser: ExportTest.Browser) =>
      render({ name: "shop", browser, secrets: {}, state: undefined, steps: [] }).text
    assert.include(layerOf(launched), `Chromium.layer({ executablePath: "/usr/bin/chromium" })`)
    assert.include(
      layerOf({ ...launched, args: ["--lang=fr", "--user-agent=\"a b\""], headless: false }),
      `Chromium.layer({ executablePath: "/usr/bin/chromium", args: ["--lang=fr", "--user-agent=\\"a b\\""], headless: false })`
    )
    assert.include(
      layerOf({ _tag: "Launch", backend: "webkit", executablePath: "/bin/MiniBrowser", headless: false }),
      `WebKit.layer({ executablePath: "/bin/MiniBrowser", headless: false })`
    )
  })
  it("exports the detected WebKit attachment layer", () => {
    const { text } = render({
      name: "remote",
      browser: { _tag: "Attach", backend: "webkit", endpoint: "http://localhost:9222/" },
      secrets: {},
      state: undefined,
      steps: []
    })
    assert.include(text, "WebKit.layerAttach(\"http://localhost:9222/\")")
    assert.include(text, "@usestrider/browser/webkit")
    assert.include(text, "const context = yield* (yield* Browser.Browser).defaultContext.control")
  })
  // WebKit.layerAttach requires a WebSocketConstructor, which NodeServices.layer doesn't provide
  it("exports a WebKit attachment that provides its WebSocket constructor", () => {
    const { text } = render({
      name: "remote",
      browser: { _tag: "Attach", backend: "webkit", endpoint: "http://localhost:9222/" },
      secrets: {},
      state: undefined,
      steps: []
    })
    assert.include(text, "NodeSocket.layerWebSocketConstructor")
  })
  const attached = (
    backend: "chromium" | "bidi" | "webkit",
    endpoint: string,
    secrets: Readonly<Record<string, string>> = {}
  ) =>
    render({
      name: "remote",
      browser: { _tag: "Attach", backend, endpoint },
      secrets,
      state: undefined,
      steps: []
    })
  const attaches = {
    chromium: "Chromium.layerConnect",
    bidi: "Bidi.layerConnect",
    webkit: "WebKit.layerAttach"
  } as const
  for (const backend of ["chromium", "bidi", "webkit"] as const) {
    it(`reads a ${backend} endpoint that carries a credential from configuration`, () => {
      const { endpointVariable, text } = attached(backend, "wss://u:PW@h.example/session?token=SECRET")
      assert.notInclude(text, "PW")
      assert.notInclude(text, "SECRET")
      assert.notInclude(text, "h.example")
      assert.strictEqual(endpointVariable, "BROWSER_WS_ENDPOINT")
      assert.match(text, /\/\/ Set BROWSER_WS_ENDPOINT to .*\nconst browser = /)
      assert.include(text, `import { Config, Effect, Layer, Redacted } from "effect"`)
      assert.include(
        text,
        `const browser = Layer.unwrap(Effect.gen(function*() {
  const endpoint = yield* Config.Redacted("BROWSER_WS_ENDPOINT")
  return ${attaches[backend]}(Redacted.value(endpoint))
})).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeSocket.layerWebSocketConstructor)))`
      )
    })
    it(`writes a ${backend} endpoint without a credential as it was given`, () => {
      const { endpointVariable, text } = attached(backend, "ws://127.0.0.1:9222/session")
      assert.isUndefined(endpointVariable)
      assert.include(
        text,
        `\n\nconst browser = ${
          attaches[backend]
        }("ws://127.0.0.1:9222/session").pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeSocket.layerWebSocketConstructor)))`
      )
      assert.include(text, `import { Effect, Layer } from "effect"`)
    })
  }
  it("takes any part of an endpoint but its origin and path for a credential, and one it can't read", () => {
    for (
      const endpoint of [
        "wss://u:SECRET@h.example/session",
        "wss://SECRET@h.example/session",
        "wss://:SECRET@h.example/session",
        "wss://h.example/session?token=SECRET",
        "wss://h.example/session?SECRET",
        "wss://h.example/session#SECRET",
        // Parsed, its scheme is `u:` and the password is in its path
        "u:SECRET@h.example",
        "wss://u:SECRET@h.example:port/session"
      ]
    ) {
      const { endpointVariable, text } = attached("bidi", endpoint)
      assert.notInclude(text, "SECRET", endpoint)
      assert.strictEqual(endpointVariable, "BROWSER_WS_ENDPOINT", endpoint)
    }
  })
  for (const endpoint of ["ws://example.test/session?", "ws://example.test/session#", "ws:example.test/session"]) {
    it(`reads ${endpoint} from configuration even when URL parsing normalizes its spelling`, () => {
      const { endpointVariable, text } = attached("bidi", endpoint)
      assert.strictEqual(endpointVariable, "BROWSER_WS_ENDPOINT")
      assert.notInclude(text, "example.test")
    })
  }
  // The session adds /session to a BiDi endpoint without a path, which Bidi.layerConnect doesn't
  it("says a BiDi endpoint read from configuration needs the path the session connected to", () => {
    assert.match(attached("bidi", "ws://h.example/session?token=SECRET").text, /\/\/ Set .* path \/session/)
    assert.notMatch(attached("bidi", "ws://h.example/other?token=SECRET").text, /path \/session/)
    assert.notMatch(attached("chromium", "ws://h.example/session?token=SECRET").text, /path \/session/)
  })
  it("reads the endpoint from a variable none of the session's secrets is read from", () => {
    const { endpointVariable, text } = attached("chromium", "wss://h.example/?token=SECRET", {
      password: "BROWSER_WS_ENDPOINT",
      other: "BROWSER_WS_ENDPOINT_2"
    })
    assert.strictEqual(endpointVariable, "BROWSER_WS_ENDPOINT_3")
    assert.include(text, `Config.Redacted("BROWSER_WS_ENDPOINT_3")`)
    assert.notInclude(text, `"BROWSER_WS_ENDPOINT"`)
  })
  const tool = <K extends Tools.ToolName>(name: K, params: Tools.Params<K>, result?: string): Unkeyed => {
    const call: Tools.Call = Tools.call(name, params)
    return { _tag: "Tool", ...call, target: undefined, result }
  }

  it("does not declare a page when a navigation wait mentions a page named 'popup preview,'", () => {
    const page = "popup preview,"
    const { text } = ExportTest.render({
      name: "navigation",
      browser: launched,
      secrets: {},
      state: undefined,
      steps: [
        { _tag: "NewPage", page, id: "main", url: undefined },
        {
          _tag: "Tool",
          ...Tools.call("next", { page, event: "navigation", within: "1 minute" }),
          target: undefined,
          pageId: "main",
          result: "w1",
          resultId: undefined
        },
        {
          _tag: "Tool",
          ...Tools.call("goto", { page, url: "data:text/html,preview" }),
          target: undefined,
          pageId: "main",
          result: undefined,
          resultId: undefined
        },
        {
          _tag: "Tool",
          ...Tools.call("await", { wait: "w1" }),
          target: undefined,
          pageId: undefined,
          result: "popup preview, navigated to data:text/html,preview",
          resultId: undefined
        }
      ]
    })
    assert.match(text, /^ +yield\* w1$/m)
  })

  it("writes the waitUntil a navigation was given, and none for commit, which Page.goto does by default", () => {
    const { text } = render({
      name: "waits",
      browser: { _tag: "Attach", backend: "chromium", endpoint: "http://127.0.0.1:9222" },
      secrets: {},
      state: undefined,
      steps: [
        { _tag: "NewPage", page: "main", url: "https://shop.example.com", waitUntil: "commit" },
        tool("goto", { page: "main", url: "https://shop.example.com/cart", waitUntil: "load" })
      ]
    })
    assert.include(text, `yield* main.goto("https://shop.example.com")\n`)
    assert.include(text, `yield* main.goto("https://shop.example.com/cart", { waitUntil: "load" })\n`)
  })

  it("marks a tab the session took with control, until its release, which a test takes itself", () => {
    const { placeholders, text } = render({
      name: "attached",
      browser: { _tag: "Attach", backend: "chromium", endpoint: "http://127.0.0.1:9222" },
      secrets: {},
      state: undefined,
      steps: [
        tool("control", { tab: "N7", name: "mail" }, "mail"),
        tool("goto", { page: "mail", url: "https://mail.example.com/inbox" }),
        tool("release", { page: "mail" }, "released mail; the tab stays open")
      ]
    })
    assert.deepStrictEqual(placeholders, [
      "strider control N7, a tab of the browser's own",
      "strider release -p mail, which gives back a tab the test takes by hand"
    ])
    assert.include(
      text,
      "// TODO strider control N7: a tab of the browser's own; take it with page.control in the test, as mail\n"
    )
    assert.include(text, `yield* mail.goto("https://mail.example.com/inbox", { waitUntil: "domContentLoaded" })\n`)
    assert.include(text, "// TODO strider release -p mail: the session gave the tab back here")
  })

  it("opens a page that newPage opened through strider mcp, under the name it printed", () => {
    const { text } = render({
      name: "shop",
      browser: launched,
      secrets: {},
      state: undefined,
      steps: [
        tool("newPage", { name: "shop", url: "https://shop.example.com" }, "shop"),
        tool("newPage", {}, "p2"),
        tool("goto", { page: "p2", url: "https://shop.example.com/cart" })
      ]
    })
    assert.include(
      text,
      [
        `        const shop = yield* context.newPage`,
        `        yield* shop.goto("https://shop.example.com", { waitUntil: "domContentLoaded" })`,
        `        const p2 = yield* context.newPage`,
        `        yield* p2.goto("https://shop.example.com/cart", { waitUntil: "domContentLoaded" })`,
        ``
      ].join("\n")
    )
  })

  it("presses a chord as its key with the modifiers held, with and without a target", () => {
    const { text } = render({
      name: "shop",
      browser: launched,
      secrets: {},
      state: undefined,
      steps: [
        tool("newPage", { name: "main" }, "main"),
        tool("press", { page: "main", key: "Meta+k" }),
        tool("press", { page: "main", key: "Control+Shift++", target: "css=#field" }),
        tool("press", { page: "main", key: "Enter" })
      ]
    })
    assert.include(text, `yield* main.keyboard.press("k", { modifiers: ["Meta"] })\n`)
    assert.include(text, `.press("+", { modifiers: ["Control", "Shift"] })\n`)
    assert.include(text, `yield* main.keyboard.press("Enter")\n`)
  })

  it("writes a statement for every tool the session records, from the CLI or strider mcp, but the reads", () => {
    const reads = ["find", "history", "pages", "screenshot", "snapshot", "tabs"]
    const params = {
      page: "main",
      target: "css=#field",
      url: "https://shop.example.com",
      value: "Ada",
      key: "Enter",
      values: ["Blue"],
      event: "navigation",
      wait: "w1",
      state: "visible",
      pattern: "**/api/**",
      action: "abort",
      decision: "accept",
      tab: "N1"
    }
    const exported = (steps: ReadonlyArray<Unkeyed>) =>
      render({ name: "shop", browser: launched, secrets: {}, state: undefined, steps }).text
    const opened: Unkeyed = { _tag: "NewPage", page: "main", url: undefined }
    for (const name of Tools.ToolName.literals) {
      // One set of parameters that every tool's statement finds what it needs in
      const step: Unkeyed = {
        _tag: "Tool",
        ...Tools.call(name, params as Tools.Params<typeof name> & typeof params),
        target: `locator("#field")`,
        result: "w1"
      }
      const text = exported([opened, step])
      if (reads.includes(name)) assert.strictEqual(text, exported([opened]), `${name} is a read`)
      else assert.notStrictEqual(text, exported([opened]), `${name} has no statement`)
    }
  })

  it("keeps a wait's deadline, as Deadline.within around its next", () => {
    const { text } = render({
      name: "shop",
      browser: launched,
      secrets: {},
      state: undefined,
      steps: [
        { _tag: "NewPage", page: "main", url: "https://shop.example.com/orders" },
        tool("next", { page: "main", event: "download", within: "2 minutes" }, "w1"),
        tool("next", { page: "main", event: "response", url: "**/api/orders", within: "30  seconds" }, "w2"),
        tool("next", { page: "main", event: "navigation" }, "w3")
      ]
    })
    assert.include(
      text,
      `import { Browser, Deadline, Download, NetworkResponse, PageNavigation } from "@usestrider/browser"`
    )
    assert.include(text, `const w1 = yield* Download.next(main).pipe(Deadline.within("2 minutes"))`)
    // Written as Duration.Input's type takes it, with one space before the unit
    assert.include(
      text,
      `const w2 = yield* NetworkResponse.next(main, { url: "**/api/orders" }).pipe(Deadline.within("30 seconds"))`
    )
    // A wait without one takes the default budget, as it did in the session
    assert.include(text, `const w3 = yield* PageNavigation.next(main)\n`)
  })

  it("imports Deadline only for a wait that had a deadline", () => {
    const { text } = render({
      name: "shop",
      browser: launched,
      secrets: {},
      state: undefined,
      steps: [
        { _tag: "NewPage", page: "main", url: undefined },
        tool("next", { page: "main", event: "popup" }, "w1")
      ]
    })
    assert.include(text, `import { Browser, Popup } from "@usestrider/browser"`)
    assert.notInclude(text, "Deadline")
  })

  it("ends a route or dialog handler where the session removed it, with its handle's remove", () => {
    const { text } = render({
      name: "shop",
      browser: launched,
      secrets: {},
      state: undefined,
      steps: [
        { _tag: "NewPage", page: "main", url: undefined },
        tool("route", { page: "main", pattern: "**/analytics/**", action: "abort" }, "r1"),
        tool("dialog", { page: "main", decision: "dismiss" }, "r2"),
        tool("route", { page: "main", pattern: "**/ads/**", action: "abort" }, "r3"),
        { _tag: "Remove", registration: "r1" },
        { _tag: "Remove", registration: "r2" }
      ]
    })
    assert.include(
      text,
      `const r1 = yield* main.route("**/analytics/**", () => Route.abort())\n`
    )
    assert.include(text, `const r2 = yield* Dialog.handle(main, Dialog.dismissAll)\n`)
    // One the session kept on ends with the test's scope, so it needs no name
    assert.include(text, `        yield* main.route("**/ads/**", () => Route.abort())\n`)
    assert.include(text, `        yield* r1.remove\n        yield* r2.remove\n`)
  })

  it("gives a page the session renamed a variable of its new name, which later steps use", () => {
    const { text } = render({
      name: "shop",
      browser: launched,
      secrets: {},
      state: undefined,
      steps: [
        { _tag: "NewPage", page: "main", url: undefined },
        tool("next", { page: "main", event: "popup" }, "w1"),
        {
          _tag: "Tool",
          tool: "click",
          params: { page: "main", target: `role=button[name="Open"]` },
          target: `getByRole("button", { name: "Open", exact: true })`,
          result: undefined
        },
        // The daemon records the id of the popup the toolkit reported collecting
        { ...tool("await", { wait: "w1" }, "popup p2, at about:blank so far"), resultId: "popup" },
        { _tag: "Rename", from: "p2", to: "consent-form", id: "popup" },
        {
          _tag: "Tool",
          tool: "click",
          params: { page: "consent-form", target: "e3" },
          target: `getByRole("button", { name: "Accept", exact: true })`,
          result: undefined
        },
        // A name a page gave up is a new page's, with a variable of its own
        { _tag: "Rename", from: "main", to: "shop" },
        { _tag: "NewPage", page: "main", url: undefined },
        tool("goto", { page: "main", url: "https://shop.example.com/help" }),
        tool("goto", { page: "shop", url: "https://shop.example.com/cart" })
      ]
    })
    assert.include(text, `const p2 = yield* w1\n        const consentForm = p2\n`)
    assert.include(text, `yield* consentForm.getByRole("button", { name: "Accept", exact: true }).click()`)
    assert.include(text, `const shop = main\n        const main_2 = yield* context.newPage\n`)
    assert.include(text, `yield* main_2.goto("https://shop.example.com/help", { waitUntil: "domContentLoaded" })\n`)
    assert.include(text, `yield* shop.goto("https://shop.example.com/cart", { waitUntil: "domContentLoaded" })\n`)
  })

  it("builds a secret into a fill's value or a URL wherever the session put it in", () => {
    const fill = (target: string, value: string): Unkeyed => ({
      _tag: "Tool",
      tool: "fill",
      params: { page: "main", target: "label=…", value },
      target,
      result: undefined
    })
    const { text } = render({
      name: "shop",
      browser: launched,
      secrets: { password: "APP_PASSWORD", token: "API_TOKEN" },
      state: undefined,
      steps: [
        { _tag: "NewPage", page: "main", url: undefined },
        fill(`getByLabel("Password")`, "%password%"),
        fill(`getByLabel("Login")`, "ada:%password%"),
        // Template-literal syntax in the text is text
        fill(`getByLabel("Note")`, "%token%`${x}`\\"),
        fill(`getByLabel("Name")`, "100% Ada"),
        tool("goto", { page: "main", url: "https://shop.example.com/login?token=%token%&next=/cart" }),
        tool("goto", { page: "main", url: "%token%" }),
        tool("newPage", { name: "admin", url: "https://%token%@admin.example.com" }, "admin")
      ]
    })
    assert.include(text, `import { Config, Effect, Layer, Redacted } from "effect"`)
    const token = `\${Redacted.value(yield* Config.Redacted("API_TOKEN"))}`
    assert.include(text, `yield* main.getByLabel("Password").fill(yield* Config.Redacted("APP_PASSWORD"))\n`)
    // Filled redacted, as the session filled a value with a secret in it
    assert.include(
      text,
      `yield* main.getByLabel("Login").fill(Redacted.make(\`ada:\${Redacted.value(yield* Config.Redacted("APP_PASSWORD"))}\`))\n`
    )
    assert.include(text, `yield* main.getByLabel("Note").fill(Redacted.make(\`${token}\\\`\\\${x}\\\`\\\\\`))\n`)
    assert.include(text, `yield* main.getByLabel("Name").fill("100% Ada")\n`)
    assert.include(
      text,
      `yield* main.goto(\`https://shop.example.com/login?token=${token}&next=/cart\`, { waitUntil: "domContentLoaded" })\n`
    )
    assert.include(
      text,
      `yield* main.goto(Redacted.value(yield* Config.Redacted("API_TOKEN")), { waitUntil: "domContentLoaded" })\n`
    )
    assert.include(
      text,
      `yield* admin.goto(\`https://${token}@admin.example.com\`, { waitUntil: "domContentLoaded" })\n`
    )
  })

  it("builds a secret into the URL page new opened a page at, as into goto's", () => {
    const { text } = render({
      name: "shop",
      browser: launched,
      secrets: { token: "API_TOKEN" },
      state: undefined,
      steps: [
        { _tag: "NewPage", page: "account", url: "https://shop.example.com/account?token=%token%" },
        { _tag: "NewPage", page: "help", url: "https://shop.example.com/help" }
      ]
    })
    assert.include(
      text,
      [
        `        const account = yield* context.newPage`,
        `        yield* account.goto(\`https://shop.example.com/account?token=\${Redacted.value(yield* Config.Redacted("API_TOKEN"))}\`, { waitUntil: "domContentLoaded" })`,
        `        const help = yield* context.newPage`,
        `        yield* help.goto("https://shop.example.com/help", { waitUntil: "domContentLoaded" })`,
        ``
      ].join("\n")
    )
    assert.include(text, `import { Config, Effect, Layer, Redacted } from "effect"`)
  })

  it("keeps a %…% that names no secret as the text the session sent, such as a URL's percent-escapes", () => {
    const { text } = render({
      name: "shop",
      browser: launched,
      secrets: { token: "API_TOKEN" },
      state: undefined,
      steps: [
        { _tag: "NewPage", page: "main", url: undefined },
        tool("goto", { page: "main", url: "https://shop.example.com/caf%C3%A9" }),
        tool("goto", { page: "main", url: "https://shop.example.com/caf%C3%A9?token=%token%" }),
        // A mistyped name is text too, as the session filled it
        {
          _tag: "Tool",
          tool: "fill",
          params: { page: "main", target: "label=Token", value: "%tokn%" },
          target: `getByLabel("Token")`,
          result: undefined
        },
        {
          _tag: "Tool",
          tool: "expect",
          params: { page: "main", target: "css=#sale", state: "visible", text: "50%off%" },
          target: `locator("#sale")`,
          result: undefined
        }
      ]
    })
    assert.include(text, `yield* main.goto("https://shop.example.com/caf%C3%A9", { waitUntil: "domContentLoaded" })\n`)
    assert.include(
      text,
      `yield* main.goto(\`https://shop.example.com/caf%C3%A9?token=\${Redacted.value(yield* Config.Redacted("API_TOKEN"))}\`, { waitUntil: "domContentLoaded" })\n`
    )
    assert.include(text, `yield* main.getByLabel("Token").fill("%tokn%")\n`)
    assert.include(text, "// %tokn% names no secret")
    assert.include(text, "Did you mean %token%?")
    assert.notInclude(text, "%C3% names no secret")
    assert.include(text, `yield* main.locator("#sale").pipe(Expect.toContainText("50%off%"))\n`)
  })

  it("escapes configured names in diagnostic comments and deduplicates each step", () => {
    const { text } = render({
      name: "shop",
      browser: launched,
      secrets: { "line\n// injected\u2028": "ENV_NAME" },
      state: undefined,
      steps: [
        { _tag: "NewPage", page: "main", url: "https://example.test/?x=%typo%&y=%typo%" }
      ]
    })
    assert.lengthOf(text.match(/names no secret/g) ?? [], 1)
    assert.notInclude(text, "\n// injected")
    assert.notInclude(text, "\u2028")
    assert.include(text, "// %typo% names no secret")
  })

  it("leaves out a check of a text with a secret in it, which a failure would print, and says so", () => {
    const expect = (text: string): Unkeyed => ({
      _tag: "Tool",
      tool: "expect",
      params: { page: "main", target: "css=#out", state: "visible", text },
      target: `locator("#out")`,
      result: undefined
    })
    const { text } = render({
      name: "shop",
      browser: launched,
      secrets: { password: "APP_PASSWORD", user: "APP_USER" },
      state: undefined,
      steps: [
        { _tag: "NewPage", page: "main", url: undefined },
        expect("%password%"),
        expect("Welcome, %user%"),
        expect("Saved")
      ]
    })
    assert.include(
      text,
      [
        `        yield* main.locator("#out").pipe(Expect.toBeVisible)`,
        `        // Left out: the session's check that this contains "%password%", which has a secret in it, since a failed check prints the text it expected`,
        `        yield* main.locator("#out").pipe(Expect.toBeVisible)`,
        `        // Left out: the session's check that this contains "Welcome, %user%", which has a secret in it, since a failed check prints the text it expected`,
        `        yield* main.locator("#out").pipe(Expect.toBeVisible)`,
        `        yield* main.locator("#out").pipe(Expect.toContainText("Saved"))`,
        ``
      ].join("\n")
    )
    assert.notInclude(text, "Config")
  })

  it("says when the session started from a fork or a profile, which the test starts without", () => {
    const exported = (origin: { readonly fork?: string; readonly userDataDir?: string }) =>
      render({
        name: "twin",
        browser: launched,
        secrets: {},
        state: undefined,
        ...origin,
        steps: [{ _tag: "NewPage", page: "main", url: "https://shop.example.com" }]
      }).text
    const context = `        const context = yield* Browser.newContext()\n`
    assert.include(
      exported({ fork: "login" }),
      `      Effect.scoped(Effect.gen(function*() {\n        // The session started from session login's state (start --fork), which no file holds: this test's context starts empty\n${context}`
    )
    assert.include(
      exported({ userDataDir: "/home/ada/profiles/shop" }),
      `        // The session's browser ran on the profile at /home/ada/profiles/shop (start --user-data-dir), which that browser keeps locked: profile replay is unsupported; this test's starts with an empty one\n${context}`
    )
    const both = exported({ fork: "login", userDataDir: "/home/ada/profiles/shop" })
    assert.match(both, /\(start --fork\).*\n.*\(start --user-data-dir\).*\n.*Browser\.newContext/)
    assert.notInclude(exported({}), "// The session")
  })

  it("answers a dialog of unknown kind with the text, as the session did", () => {
    const { text } = render({
      name: "shop",
      browser: launched,
      secrets: {},
      state: undefined,
      steps: [
        { _tag: "NewPage", page: "main", url: undefined },
        tool("dialog", { page: "main", decision: "accept", text: "Ada" })
      ]
    })
    assert.include(
      text,
      `dialog._tag === "Prompt" || dialog._tag === "Unknown" ? dialog.respond("Ada") : dialog._tag === "BeforeUnload" ? dialog.leave : dialog.accept`
    )
  })

  const open = (page: string, popups?: ReadonlyArray<object>): Unkeyed => ({
    _tag: "Tool",
    tool: "click",
    params: { page, target: `role=button[name="Open"]` },
    target: `getByRole("button", { name: "Open", exact: true })`,
    result: undefined,
    ...(popups === undefined ? {} : { popups })
  })

  it("waits for a popup the session never waited for from just before the command that opened it", () => {
    const { placeholders, text } = render({
      name: "shop",
      browser: launched,
      secrets: {},
      state: undefined,
      steps: [
        // Its first document opened one
        {
          _tag: "NewPage",
          page: "shop",
          url: "https://shop.example.com",
          popups: [{ page: "p1", opener: "shop" }]
        },
        // A click opened three, the last of which no step names
        open("shop", [{ page: "p2", opener: "shop" }, { page: "p3", opener: "shop" }, { page: "p4", opener: "shop" }]),
        { _tag: "Rename", from: "p2", to: "help" },
        tool("goto", { page: "help", url: "https://shop.example.com/help/faq" }),
        tool("goto", { page: "p1", url: "https://shop.example.com/offers" }),
        tool("goto", { page: "p3", url: "https://shop.example.com/chat" })
      ]
    })
    assert.include(
      text,
      [
        `        const shop = yield* context.newPage`,
        `        const shopPopups = yield* Popup.next(shop)`,
        `        yield* shop.goto("https://shop.example.com", { waitUntil: "domContentLoaded" })`,
        `        const p1 = yield* shopPopups`,
        `        const shopPopups_2 = yield* Popup.next(shop)`,
        `        yield* shop.getByRole("button", { name: "Open", exact: true }).click()`,
        `        const p2 = yield* shopPopups_2`,
        // Popup.next gives an opener's first popup alone
        `        // TODO page p3: one of several popups the command above opened, which Popup.next can't single out; declare it here, as p3`,
        `        const help = p2`,
        `        yield* help.goto("https://shop.example.com/help/faq", { waitUntil: "domContentLoaded" })`,
        `        yield* p1.goto("https://shop.example.com/offers", { waitUntil: "domContentLoaded" })`,
        `        yield* p3.goto("https://shop.example.com/chat", { waitUntil: "domContentLoaded" })`,
        ``
      ].join("\n")
    )
    assert.include(text, `import { Browser, Popup } from "@usestrider/browser"`)
    assert.notInclude(text, "p4")
    assert.deepStrictEqual(placeholders, ["page p3, a popup that Popup.next can't single out"])
  })

  it("declares a popup from the wait the session started where a step first names it, and a listed page by its place", () => {
    const { text } = render({
      name: "shop",
      browser: launched,
      secrets: {},
      state: undefined,
      steps: [
        { _tag: "NewPage", page: "main", url: undefined },
        tool("next", { page: "main", event: "popup" }, "w1"),
        open("main"),
        { _tag: "Popup", page: "p1", id: "popup", wait: "w1" },
        tool("goto", { page: "p1", url: "https://shop.example.com/help" }),
        // Collected after a step named it, so declared already
        { ...tool("await", { wait: "w1" }, "popup p1, at https://shop.example.com/help so far"), resultId: "popup" },
        // Found among the context's pages with no event that said what opened it, as on stock WebKit
        { _tag: "Listed", page: "p2", index: 2 },
        tool("goto", { page: "p2", url: "https://shop.example.com/chat" }),
        { _tag: "Listed", page: "p3", index: 3 }
      ]
    })
    assert.include(
      text,
      [
        `        yield* main.getByRole("button", { name: "Open", exact: true }).click()`,
        `        const p1 = yield* w1`,
        `        yield* p1.goto("https://shop.example.com/help", { waitUntil: "domContentLoaded" })`,
        `        yield* w1`,
        `        const p2 = (yield* context.pages.waitFor((pages) => pages.length >= 3))[2]!`,
        `        yield* p2.goto("https://shop.example.com/chat", { waitUntil: "domContentLoaded" })`,
        ``
      ].join("\n")
    )
    assert.notInclude(text, "p3")
  })

  it("declares a segment's pages in its placeholder, and marks a page no command it repeats opened", () => {
    const { placeholders, text } = render({
      name: "shop",
      browser: launched,
      secrets: {},
      state: undefined,
      steps: [
        { _tag: "NewPage", page: "main", url: undefined },
        { _tag: "Segment", file: "pay.ts", pages: ["receipt", "p2"] },
        tool("goto", { page: "receipt", url: "https://shop.example.com/receipt" }),
        // Such as one a command opened before it failed
        tool("goto", { page: "lost", url: "https://shop.example.com/lost" }),
        tool("goto", { page: "lost", url: "https://shop.example.com/found" })
      ]
    })
    assert.include(
      text,
      [
        `        // TODO strider run pay.ts: a segment runs only in a session; put its steps here, declaring receipt`,
        `        yield* receipt.goto("https://shop.example.com/receipt", { waitUntil: "domContentLoaded" })`,
        `        // TODO page lost: the session had it, but no command the test repeats opened it; declare it here, as lost`,
        `        yield* lost.goto("https://shop.example.com/lost", { waitUntil: "domContentLoaded" })`,
        `        yield* lost.goto("https://shop.example.com/found", { waitUntil: "domContentLoaded" })`,
        ``
      ].join("\n")
    )
    assert.deepStrictEqual(placeholders, [
      "strider run pay.ts, which runs only in a session, declaring receipt",
      "page lost, which no command the test repeats opened"
    ])
  })

  it("names the page an evaluation ran on in its placeholder, declaring it from the popup wait that gives it", () => {
    const { placeholders, text } = render({
      name: "shop",
      browser: launched,
      secrets: {},
      state: undefined,
      steps: [
        { _tag: "NewPage", page: "main", url: undefined },
        tool("next", { page: "main", event: "popup" }, "w1"),
        open("main"),
        { _tag: "Popup", page: "p1", wait: "w1" },
        // The evaluation is the only step that names the popup
        { _tag: "Eval", page: "p1", pages: ["p2"] }
      ]
    })
    assert.include(
      text,
      [
        `        yield* main.getByRole("button", { name: "Open", exact: true }).click()`,
        `        const p1 = yield* w1`,
        `        // TODO strider eval on p1: restore browser evaluation and its side effects; source omitted for capture`,
        ``
      ].join("\n")
    )
    assert.deepStrictEqual(placeholders, ["strider eval on p1: restore browser evaluation and its side effects"])
  })
  describe("a name a closed page freed, given to a later page", () => {
    const render = (steps: ReadonlyArray<Unkeyed>) =>
      ExportTest.render({ name: "shop", browser: launched, secrets: {}, state: undefined, steps: keyed(steps) })
    const newPage = (page: string, id: string): ExportTest.Step => ({ _tag: "NewPage", page, id, url: undefined })
    const clickOn = (page: string, pageId: string, popups?: ReadonlyArray<ExportTest.Opened>): ExportTest.Step => ({
      _tag: "Tool",
      tool: "click",
      params: { page, target: `role=button[name="Open"]` },
      target: `getByRole("button", { name: "Open", exact: true })`,
      result: undefined,
      pageId,
      resultId: undefined,
      ...(popups === undefined ? {} : { popups })
    })
    const gotoOn = (page: string, pageId: string): ExportTest.Step => {
      const call: Tools.Call = Tools.call("goto", { page, url: "https://shop.example.com/help" })
      return { _tag: "Tool", ...call, target: undefined, result: undefined, pageId, resultId: undefined }
    }

    it("keeps a page's variable apart from a page whose name spells its name and a number", () => {
      const { text } = render([
        newPage("p1", "A"),
        newPage("p1#1", "B"),
        { _tag: "Eval", page: "p1#1", id: "B", pages: [{ name: "p1", id: "A" }] }
      ])
      assert.notInclude(text, "source omitted for capture, declaring")
    })

    it("keeps a closing command on its original page when another command takes its name", () => {
      const recorder = Recorder.make()
      recorder.record(newPage("shop", "original"))
      const closing = recorder.begin("action", ["original"])
      // The page closes as the click runs, and another command gives its name to a new page
      recorder.record(newPage("shop", "replacement"))
      recorder.record(clickOn("shop", "original"), closing)
      recorder.end(closing)
      recorder.record(gotoOn("shop", "replacement"))
      const { text } = render(recorder.steps)
      assert.include(
        text,
        [
          `        const shop = yield* context.newPage`,
          `        const shop_2 = yield* context.newPage`,
          `        yield* shop.getByRole("button", { name: "Open", exact: true }).click()`,
          `        yield* shop_2.goto(`
        ].join("\n")
      )
    })

    it("replays overlapping page opens in the order the pages opened", () => {
      const recorder = Recorder.make()
      const slow = recorder.begin("action")
      const fast = recorder.begin("action")
      // Both pages open before either navigation finishes. The second request got its page first.
      recorder.opening(fast)
      recorder.opening(slow)
      recorder.record(newPage("first", "A"), fast)
      recorder.end(fast)
      recorder.record(newPage("second", "B"), slow)
      recorder.end(slow)
      assert.deepStrictEqual(recorder.steps, [newPage("first", "A"), newPage("second", "B")])
    })

    it("declares a page where it opened, before a rename recorded while it navigated", () => {
      const recorder = Recorder.make()
      const opening = recorder.begin("action")
      opening.pages.add("first")
      recorder.opening(opening)
      // A command that fails after opening its page leaves nothing in the place it held
      const failing = recorder.begin("action")
      failing.pages.add("failed")
      recorder.opening(failing)
      recorder.record({ _tag: "Rename", from: "shop", to: "original", id: "first" })
      recorder.record(newPage("shop", "replacement"))
      recorder.end(failing)
      recorder.record(newPage("shop", "first"), opening)
      recorder.end(opening)
      recorder.record(gotoOn("original", "first"))
      recorder.record(gotoOn("shop", "replacement"))
      assert.deepStrictEqual(recorder.steps.map((step) => step._tag), [
        "NewPage",
        "Rename",
        "NewPage",
        "Tool",
        "Tool"
      ])
      const { text } = render(recorder.steps)
      assert.notInclude(text, "TODO page")
      const receivers = [...text.matchAll(/yield\* (\w+)\.goto\(/g)].map((match) => match[1])
      assert.strictEqual(receivers.length, 2, text)
      assert.strictEqual(receivers[0], "original", text)
      assert.notStrictEqual(receivers[1], receivers[0], text)
    })

    it("keeps an overlapping command on the tab that release gave back", () => {
      const { text } = render([
        { ...tool("control", { tab: "N7", name: "mail" }, "mail"), resultId: "old" },
        { ...tool("release", { page: "mail" }), pageId: "old" },
        newPage("mail", "replacement"),
        gotoOn("mail", "old"),
        gotoOn("mail", "replacement")
      ])
      assert.include(text, "yield* mail.goto(\"https://shop.example.com/help\"")
      assert.include(text, "yield* mail_2.goto(\"https://shop.example.com/help\"")
      assert.notInclude(text, "TODO page mail")
    })

    it("keeps a closing click on its page if its original name was reused before the close", () => {
      const recorder = Recorder.make()
      recorder.record(newPage("shop", "original"))
      const clicking = recorder.begin("action", ["original"])
      recorder.record({ _tag: "Rename", from: "shop", to: "store", id: "original" })
      recorder.record(newPage("shop", "second"))
      // The page closes, and its new name goes to another page before the click ends
      recorder.record(newPage("store", "third"))
      recorder.record(clickOn("shop", "original"), clicking)
      recorder.end(clicking)
      recorder.record(gotoOn("shop", "second"))
      const { text } = render(recorder.steps)
      assert.include(
        text,
        [
          `        const shop = yield* context.newPage`,
          `        const store = shop`,
          `        const shop_2 = yield* context.newPage`,
          `        const store_2 = yield* context.newPage`,
          `        yield* store.getByRole("button", { name: "Open", exact: true }).click()`,
          `        yield* shop_2.goto(`
        ].join("\n")
      )
    })

    it("declares a popup that took a closed opener's name during the click once, apart from the opener", () => {
      const recorder = Recorder.make()
      recorder.record(newPage("p2", "original"))
      const clicking = recorder.begin("action", ["original"])
      recorder.popup({ id: "child", name: "p1", opener: "original", openerName: "p2" })
      // The opener closes, and a popup of its popup takes its name, while the click runs
      recorder.popup({ id: "replacement", name: "p2", opener: "child", openerName: "p1" })
      recorder.record(clickOn("p2", "original"), clicking)
      recorder.end(clicking)
      recorder.record(gotoOn("p2", "replacement"))
      assert.deepStrictEqual(
        recorder.steps[1],
        clickOn("p2", "original", [
          { page: "p1", id: "child", opener: "p2", openerId: "original" },
          { page: "p2", id: "replacement", opener: "p1", openerId: "child" }
        ])
      )
      const { text } = render(recorder.steps)
      assert.include(
        text,
        [
          `        const p2Popups = yield* Popup.next(p2)`,
          `        yield* p2.getByRole("button", { name: "Open", exact: true }).click()`,
          `        const p1 = yield* p2Popups`,
          `        // TODO page p2: one of several popups the command above opened, which Popup.next can't single out; declare it here, as p2_2`,
          `        yield* p2_2.goto(`
        ].join("\n")
      )
      assert.notInclude(text, "p2_3")
    })

    it("does not collect the first popup for a later popup that reused its name", () => {
      const recorder = Recorder.make()
      recorder.record(newPage("shop", "opener"))
      const clicking = recorder.begin("action", ["opener"])
      recorder.popup({ id: "first", name: "p2", opener: "opener", openerName: "shop" })
      // The first popup closes before a second popup from the same click takes its name.
      recorder.popup({ id: "second", name: "p2", opener: "opener", openerName: "shop" })
      recorder.record(clickOn("shop", "opener"), clicking)
      recorder.end(clicking)
      recorder.record(gotoOn("p2", "second"))
      const { placeholders, text } = render(recorder.steps)
      assert.deepStrictEqual(placeholders, ["page p2, a popup that Popup.next can't single out"])
      assert.include(text, "yield* p2.goto(")
    })

    it("waits on the renamed opener of a popup seen before the click that opened it finished", () => {
      const recorder = Recorder.make()
      recorder.record(newPage("shop", "opener"))
      const clicking = recorder.begin("action", ["opener"])
      // The opener is renamed while the click runs; then its first popup
      recorder.record({ _tag: "Rename", from: "shop", to: "store", id: "opener" })
      recorder.popup({ id: "popup", name: "p2", opener: "opener", openerName: "store" })
      recorder.record(clickOn("shop", "opener"), clicking)
      recorder.end(clicking)
      recorder.record(gotoOn("p2", "popup"))
      const { text } = render(recorder.steps)
      assert.notInclude(text, "TODO page")
      assert.include(
        text,
        [
          `        const storePopups = yield* Popup.next(store)`,
          `        yield* store.getByRole("button", { name: "Open", exact: true }).click()`,
          `        const p2 = yield* storePopups`,
          `        yield* p2.goto(`
        ].join("\n")
      )
    })

    it("leaves a renamed opener's second popup to a placeholder when its first closed and its name was reused", () => {
      const recorder = Recorder.make()
      recorder.record(newPage("shop", "opener"))
      const clicking = recorder.begin("action", ["opener"])
      recorder.popup({ id: "first", name: "p1", opener: "opener", openerName: "shop" })
      // The first popup closes and its name goes to a new page; the opener is renamed; then a second popup
      recorder.record(newPage("p1", "other"))
      recorder.record({ _tag: "Rename", from: "shop", to: "store", id: "opener" })
      recorder.popup({ id: "second", name: "p2", opener: "opener", openerName: "store" })
      recorder.record(clickOn("shop", "opener"), clicking)
      recorder.end(clicking)
      recorder.record(gotoOn("p2", "second"))
      const { placeholders, text } = render(recorder.steps)
      assert.deepStrictEqual(placeholders, ["page p2, a popup that Popup.next can't single out"])
      assert.notInclude(text, "TODO page shop")
      assert.notInclude(text, "TODO page store")
      assert.notInclude(text, "yield* Popup.next(")
      assert.include(text, "yield* p2.goto(")
    })

    it("keeps every command on a page that closed as it ran, whatever step gives its name to another page", () => {
      const givers: ReadonlyArray<ExportTest.Step> = [
        newPage("p2", "N"),
        { _tag: "Rename", from: "shop", to: "p2", id: "N" },
        {
          _tag: "Tool",
          tool: "newPage",
          params: { name: "p2" },
          target: undefined,
          result: undefined,
          pageId: undefined,
          resultId: "N"
        },
        {
          _tag: "Tool",
          tool: "newPage",
          params: {},
          target: undefined,
          result: "p2",
          pageId: undefined,
          resultId: "N"
        },
        {
          _tag: "Tool",
          tool: "control",
          params: { tab: "0" },
          target: undefined,
          result: "p2",
          pageId: undefined,
          resultId: "N"
        }
      ]
      for (const giver of givers) {
        const recorder = Recorder.make()
        if (giver._tag === "Rename") recorder.record(newPage("shop", "N"))
        recorder.record(newPage("p2", "C"))
        // Two commands on p2 at once; it closes, and another command gives its name to a page, before they end
        const first = recorder.begin("action", ["C"])
        const second = recorder.begin("action", ["C"])
        recorder.record(giver)
        recorder.record(clickOn("p2", "C"), first)
        recorder.end(first)
        recorder.record(clickOn("p2", "C"), second)
        recorder.end(second)
        recorder.record(gotoOn("p2", "N"))
        const { text } = render(recorder.steps)
        const click = `        yield* p2.getByRole("button", { name: "Open", exact: true }).click()`
        assert.include(text, [click, click, `        yield* p2_2.goto(`].join("\n"), JSON.stringify(giver))
      }
    })

    it("declares a page found under a closed page's name by its place, after the click that closed it", () => {
      const recorder = Recorder.make()
      recorder.record(newPage("shop", "A"))
      recorder.declared("A")
      const clicking = recorder.begin("action", ["A"])
      recorder.listed({ id: "D", name: "shop", index: 1 })
      recorder.record(clickOn("shop", "A"), clicking)
      recorder.end(clicking)
      recorder.record(gotoOn("shop", "D"))
      const { text } = render(recorder.steps)
      assert.include(
        text,
        [
          `        const shop_2 = (yield* context.pages.waitFor((pages) => pages.length >= 2))[1]!`,
          `        yield* shop.getByRole("button", { name: "Open", exact: true }).click()`,
          `        yield* shop_2.goto(`
        ].join("\n")
      )
    })

    it("gives a popup seen late, under a name a page had that was renamed since, to the command that opened it", () => {
      const recorder = Recorder.make()
      recorder.record(newPage("shop", "A"))
      recorder.record(newPage("p2", "C"))
      const clicking = recorder.begin("action", ["A"])
      recorder.record(clickOn("shop", "A"), clicking)
      recorder.end(clicking)
      recorder.record({ _tag: "Rename", from: "p2", to: "old", id: "C" })
      recorder.record(gotoOn("old", "C"))
      recorder.popup({ id: "D", name: "p2", opener: "A", openerName: "shop" })
      recorder.record(gotoOn("p2", "D"))
      const { text } = render(recorder.steps)
      assert.include(
        text,
        [
          `        const shopPopups = yield* Popup.next(shop)`,
          `        yield* shop.getByRole("button", { name: "Open", exact: true }).click()`,
          `        const p2_2 = yield* shopPopups`,
          `        const old = p2`,
          `        yield* old.goto("https://shop.example.com/help", { waitUntil: "domContentLoaded" })`,
          `        yield* p2_2.goto(`
        ].join("\n")
      )
    })

    it("declares the page an evaluation opened under it in the evaluation's placeholder", () => {
      const { text } = render([
        newPage("main", "M"),
        clickOn("main", "M", [{ page: "p1", id: "P", opener: "main", openerId: "M" }]),
        { _tag: "Rename", from: "p1", to: "p2", id: "P" },
        { _tag: "Eval", page: "p2", id: "P" },
        { _tag: "Eval", page: "main", id: "M", pages: [{ name: "p2", id: "Q" }] },
        { _tag: "Eval", page: "p2", id: "Q" }
      ])
      assert.include(
        text,
        [
          `        // TODO strider eval on p2: restore browser evaluation and its side effects; source omitted for capture`,
          `        // TODO strider eval on main: restore browser evaluation and its side effects; source omitted for capture, declaring p2_2`,
          `        // TODO strider eval on p2_2: restore browser evaluation and its side effects; source omitted for capture`,
          ``
        ].join("\n")
      )
    })

    it("declares a popup a wait gave from that wait, and a listed page by its place", () => {
      const { text } = render([
        newPage("main", "M"),
        tool("next", { page: "main", event: "popup" }, "w1"),
        open("main"),
        { _tag: "Popup", page: "p1", id: "A", wait: "w1" },
        gotoOn("p1", "A"),
        tool("next", { page: "main", event: "popup" }, "w2"),
        open("main"),
        { _tag: "Popup", page: "p1", id: "B", wait: "w2" },
        gotoOn("p1", "B"),
        { _tag: "Listed", page: "p1", id: "C", index: 1 },
        gotoOn("p1", "C")
      ])
      assert.include(
        text,
        [
          `        const p1 = yield* w1`,
          `        yield* p1.goto("https://shop.example.com/help", { waitUntil: "domContentLoaded" })`,
          `        const w2 = yield* Popup.next(main)`,
          `        yield* main.getByRole("button", { name: "Open", exact: true }).click()`,
          `        const p1_2 = yield* w2`,
          `        yield* p1_2.goto("https://shop.example.com/help", { waitUntil: "domContentLoaded" })`,
          `        const p1_3 = (yield* context.pages.waitFor((pages) => pages.length >= 2))[1]!`,
          `        yield* p1_3.goto("https://shop.example.com/help", { waitUntil: "domContentLoaded" })`,
          ``
        ].join("\n")
      )
    })

    it("declares a popup an await collected from it", () => {
      const { text } = render([
        newPage("main", "M"),
        clickOn("main", "M", [{ page: "p1", id: "A", opener: "main", openerId: "M" }]),
        gotoOn("p1", "A"),
        tool("next", { page: "main", event: "popup" }, "w1"),
        open("main"),
        { _tag: "Popup", page: "p1", id: "B", wait: "w1" },
        { ...tool("await", { wait: "w1" }, "popup p1, at about:blank so far"), resultId: "B" },
        gotoOn("p1", "B")
      ])
      assert.include(
        text,
        [
          `        const p1_2 = yield* w1`,
          `        yield* p1_2.goto("https://shop.example.com/help", { waitUntil: "domContentLoaded" })`,
          ``
        ].join("\n")
      )
    })

    it("leaves a closed page's wait and popup to it alone", () => {
      const { placeholders, text } = render([
        newPage("main", "M"),
        // Neither popup is named while it's open
        tool("next", { page: "main", event: "popup" }, "w1"),
        open("main"),
        { _tag: "Popup", page: "p1", id: "A", wait: "w1" },
        clickOn("main", "M", [{ page: "p2", id: "B", opener: "main", openerId: "M" }]),
        // Pages no command the test repeats opened
        gotoOn("p1", "C"),
        { _tag: "Listed", page: "p2", id: "D", index: 1 },
        gotoOn("p2", "D")
      ])
      assert.notInclude(text, "yield* w1\n")
      assert.notInclude(text, "mainPopups")
      assert.include(
        text,
        [
          `        // TODO page p1: the session had it, but no command the test repeats opened it; declare it here, as p1`,
          `        yield* p1.goto("https://shop.example.com/help", { waitUntil: "domContentLoaded" })`,
          `        const p2 = (yield* context.pages.waitFor((pages) => pages.length >= 2))[1]!`,
          `        yield* p2.goto("https://shop.example.com/help", { waitUntil: "domContentLoaded" })`,
          ``
        ].join("\n")
      )
      assert.deepStrictEqual(placeholders, ["page p1, which no command the test repeats opened"])
    })
  })
})

describe("strider export test's recorder", () => {
  const click: ExportTest.Step = {
    _tag: "Tool",
    tool: "click",
    params: { page: "shop", target: "css=#open" },
    target: `locator("#open")`,
    result: undefined,
    pageId: "A",
    resultId: undefined
  }

  it("gives a popup to the command that opened it, as it ran or after it, by its opener's id", () => {
    const recorder = Recorder.make()
    const opening = recorder.begin("action")
    // The page it opens, as the toolkit opens it
    opening.pages.add("A")
    recorder.record({ _tag: "NewPage", page: "shop", id: "A", url: "https://shop.example.com" }, opening)
    recorder.declared("A")
    // Opened by its first document, as page new ran
    recorder.popup({ id: "B", name: "p1", opener: "A", openerName: "shop" })
    recorder.end(opening)
    const clicking = recorder.begin("action", ["A"])
    recorder.record(click, clicking)
    recorder.end(clicking)
    // Seen once the click was over, its opener renamed since
    recorder.record({ _tag: "Rename", from: "shop", to: "store", id: "A" })
    recorder.popup({ id: "C", name: "p2", opener: "A", openerName: "store" })
    // Known already: told again, it's nothing new
    recorder.popup({ id: "B", name: "p1", opener: "A", openerName: "store" })
    assert.deepStrictEqual(recorder.steps, [
      {
        _tag: "NewPage",
        page: "shop",
        id: "A",
        url: "https://shop.example.com",
        popups: [{ page: "p1", id: "B", opener: "shop", openerId: "A" }]
      },
      { ...click, popups: [{ page: "p2", id: "C", opener: "store", openerId: "A" }] },
      { _tag: "Rename", from: "shop", to: "store", id: "A" }
    ])
  })

  it("gives a popup to the wait pending on its opener, and none to a command that failed", () => {
    const recorder = Recorder.make()
    recorder.declared("A")
    recorder.waiting("w1", "A")
    const clicking = recorder.begin("action", ["A"])
    // The wait gives the first popup after it started, and the click opened the next
    recorder.popup({ id: "B", name: "p1", opener: "A", openerName: "shop" })
    recorder.popup({ id: "C", name: "p2", opener: "A", openerName: "shop" })
    recorder.record(click, clicking)
    recorder.end(clicking)
    // A click that failed isn't repeated, so its popup is left to a placeholder, even seen after it
    const failing = recorder.begin("action", ["A"])
    recorder.popup({ id: "D", name: "p3", opener: "A", openerName: "shop" })
    recorder.end(failing)
    recorder.popup({ id: "E", name: "p4", opener: "A", openerName: "shop" })
    // A page found among the context's pages, and one known already
    recorder.listed({ id: "F", name: "p5", index: 3 })
    recorder.listed({ id: "B", name: "p1", index: 1 })
    assert.deepStrictEqual(recorder.steps, [
      { _tag: "Popup", page: "p1", id: "B", wait: "w1" },
      { ...click, popups: [{ page: "p2", id: "C", opener: "shop", openerId: "A" }] },
      { _tag: "Listed", page: "p5", id: "F", index: 3 }
    ])
    assert.isTrue(recorder.declares("D"))
  })

  it("gives a popup to the command acting on its opener, of two at once, and to none when both act on it", () => {
    const recorder = Recorder.make()
    recorder.declared("A")
    recorder.declared("B")
    const toCart: ExportTest.Step = { ...click, params: { page: "cart", target: "css=#open" }, pageId: "B" }
    const onShop = recorder.begin("action", ["A"])
    const onCart = recorder.begin("action", ["B"])
    // Shop's popup, as the click on cart, which started later, still runs
    recorder.popup({ id: "C", name: "p1", opener: "A", openerName: "shop" })
    recorder.record(toCart, onCart)
    recorder.end(onCart)
    recorder.record(click, onShop)
    recorder.end(onShop)
    // After both: a popup of the popup is the command's that opened the popup, and cart's is cart's command's
    recorder.popup({ id: "D", name: "p2", opener: "C", openerName: "p1" })
    recorder.popup({ id: "E", name: "p3", opener: "B", openerName: "cart" })
    // Two commands at once on one page, which the session can't tell apart: a placeholder
    const first = recorder.begin("action", ["A"])
    const second = recorder.begin("action", ["A"])
    recorder.popup({ id: "F", name: "p4", opener: "A", openerName: "shop" })
    recorder.record(click, first)
    recorder.end(first)
    recorder.record(click, second)
    recorder.end(second)
    assert.deepStrictEqual(recorder.steps, [
      { ...toCart, popups: [{ page: "p3", id: "E", opener: "cart", openerId: "B" }] },
      {
        ...click,
        popups: [
          { page: "p1", id: "C", opener: "shop", openerId: "A" },
          { page: "p2", id: "D", opener: "p1", openerId: "C" }
        ]
      },
      click,
      click
    ])
    assert.isTrue(recorder.declares("F"))
  })

  it("leaves the pages a segment opened to its placeholder, and a popup seen after it", () => {
    const recorder = Recorder.make()
    const running = recorder.begin("segment")
    recorder.listed({ id: "B", name: "p1", index: 1 })
    recorder.popup({ id: "C", name: "p2", opener: "A", openerName: "shop" })
    // The daemon finds what's new after it
    const pages = [{ name: "p1", id: "B" }, { name: "p2", id: "C" }]
    recorder.record({ _tag: "Segment", file: "pay.ts", pages }, running)
    recorder.end(running)
    recorder.popup({ id: "D", name: "p3", opener: "A", openerName: "shop" })
    assert.deepStrictEqual(recorder.steps, [
      { _tag: "Segment", file: "pay.ts", pages: [...pages, { name: "p3", id: "D" }] }
    ])
  })
})

describe("CLI artifact names", () => {
  it("keeps every page name in one file of the artifacts directory", () => {
    assert.strictEqual(Daemon.artifactName("shop", 1, "png"), "shop-1.png")
    assert.strictEqual(Daemon.artifactName("checkout/receipt", 2, "webm"), "checkout-receipt-2.webm")
    assert.strictEqual(Daemon.artifactName("../..\\a\0b", 3, "webm"), "..-..-a-b-3.webm")
    assert.strictEqual(Daemon.artifactName("..", 4, "webm"), "..-4.webm")
    assert.isAtMost(Buffer.byteLength(Daemon.artifactName("🎬".repeat(300), 12345, "webm")), 255)
  })
})

describe("CLI viewport overrides", () => {
  it.effect("releases replaced scopes and preserves the last override on capability failure", () =>
    Effect.gen(function*() {
      const active = new Set<number>()
      const unsupported = new Declaration.DeclarationError({
        declaration: "Page.emulate",
        diagnostics: Operation.diagnostics(Operation.idNow()),
        reason: new Reason.Unsupported({ capability: "emulation.viewport", backend: "test", hint: "unavailable" })
      })
      yield* Effect.scoped(Effect.gen(function*() {
        const owner = { scope: yield* Effect.scope, viewports: new Map<string, Scope.Closeable>() }
        const page = {
          id: "page",
          emulate: Effect.fnUntraced(
            function*(settings: { readonly viewport?: { readonly width: number } | undefined }) {
              const width = settings.viewport!.width
              if (width === 999) return yield* Effect.fail(unsupported)
              active.add(width)
              yield* Effect.addFinalizer(() =>
                Effect.sync(() => {
                  active.delete(width)
                })
              )
              return { remove: Effect.void }
            }
          )
        }
        yield* Daemon.setViewport(owner, page, { width: 800, height: 600 })
        for (const width of [900, 1000, 1100]) {
          yield* Daemon.setViewport(owner, page, { width, height: 600 })
          assert.deepStrictEqual([...active], [width])
          assert.strictEqual(owner.viewports.size, 1)
        }
        const failed = yield* Daemon.setViewport(owner, page, { width: 999, height: 600 }).pipe(Effect.flip)
        assert.strictEqual(failed, unsupported)
        assert.deepStrictEqual([...active], [1100])
      }))
      assert.strictEqual(active.size, 0)
    }))
})
