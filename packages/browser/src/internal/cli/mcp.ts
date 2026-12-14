/**
 * `strider mcp`: an MCP server over standard input and output, for a client that runs no
 * commands of its own, such as Claude Desktop, which launches it from its configuration. It is a front end to a
 * session, never a second way to hold a browser: each tool call goes to the session's daemon, so the client and
 * the CLI share pages, refs and waits.
 *
 * - `strider mcp -s shop` serves session `shop`, started with `strider start`.
 * - `strider mcp --start --chromium <path>` starts a session for the client, named `--name` or `mcp-<pid>`,
 *   which ends when this process does, unless `--keep`. `start`'s other flags go to `start`.
 *
 * Standard output is the client's, so what `start` reports goes to standard error.
 */
import * as McpProtocol from "effect/ai/McpProtocol"
import * as McpSchema from "effect/ai/McpSchema"
import * as McpServer from "effect/ai/McpServer"
import * as Tool from "effect/ai/Tool"
import type * as Toolkit from "effect/ai/Toolkit"
import * as Cause from "effect/Cause"
import * as Command from "effect/cli/Command"
import * as Flag from "effect/cli/Flag"
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import * as Base64 from "effect/encoding/Base64"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Logger from "effect/Logger"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import type * as Stdio from "effect/Stdio"
import * as Tools from "../tools.ts"
import * as Client from "./client.ts"
import * as Daemon from "./daemon.ts"
import * as Node from "./node.ts"
import * as Session from "./session.ts"

/** What `strider mcp` was asked for: the session to serve, and the `start` arguments that start it, if it does. */
export type Plan =
  | { readonly _tag: "Serve"; readonly session: string }
  | { readonly _tag: "Start"; readonly session: string; readonly start: ReadonlyArray<string> }
  | { readonly _tag: "Invalid"; readonly message: string }

/** `start`'s flags, with the name and idle timeout optional, and `mcp`'s own. */
const flags = {
  ...Daemon.startFlags,
  name: Flag.String("name").pipe(
    Flag.withDescription("Name the started session; defaults to -s or mcp-<pid>"),
    Flag.optional
  ),
  idle: Flag.String("idle").pipe(
    Flag.withDescription("Stop the started session after this duration without commands (default: 1 hour)"),
    Flag.optional
  ),
  capture: Flag.Literals("capture", ["local", "strict"]).pipe(
    Flag.withDescription(
      "What the started session's snapshots, screenshots, and digests may hold: local or strict (default: local)"
    ),
    Flag.optional
  ),
  start: Flag.Boolean("start").pipe(
    Flag.withDescription("Start a session with the launch options below; otherwise serve -s or STRIDER_SESSION"),
    Flag.withDefault(false)
  ),
  keep: Flag.Boolean("keep").pipe(
    Flag.withDescription("With --start, keep the session running after this MCP process exits"),
    Flag.withDefault(false)
  )
}

type Flags = Command.Command.Config.Infer<typeof flags>

/** `strider start`'s arguments for the flags given, which end the session with `pid` unless it's kept. */
const startArgs = (name: string, given: Flags, pid: number): ReadonlyArray<string> => {
  const option = (flag: string, value: Option.Option<string | number>) =>
    Option.match(value, { onNone: () => [], onSome: (value) => [`--${flag}`, String(value)] })
  return [
    "start",
    "--name",
    name,
    ...option("chromium", given.chromium),
    ...option("firefox", given.firefox),
    ...option("webkit", given.webkit),
    ...option("attach", given.attach),
    // The variable's name: the daemon reads the endpoint from the environment it shares with this process
    ...option("attach-env", given.attachEnv),
    ...option("user-data-dir", given.userDataDir),
    ...option("state", given.state),
    ...option("fork", given.fork),
    ...option("viewport", given.viewport),
    // Joined with =, as an argument that starts with -- must be
    ...given.browserArgs.map((arg) => `--browser-arg=${arg}`),
    ...(given.headed ? ["--headed"] : []),
    ...option("idle", given.idle),
    ...option("capture", given.capture),
    ...option("ffmpeg", given.ffmpeg),
    ...(given.allowVideo ? ["--allow-video"] : []),
    ...Object.entries(given.secret).flatMap(([secret, variable]) => ["--secret", `${secret}=${variable}`]),
    // The session ends with this process unless it is kept
    ...option("owner-pid", Option.orElse(given.ownerPid, () => given.keep ? Option.none() : Option.some(pid)))
  ]
}

/** The session `-s` or `STRIDER_SESSION` names, which `strider mcp` serves, or starts with `--start`. */
const plan = (
  given: Flags,
  selected: Option.Option<string>,
  pid: number,
  env: Readonly<Record<string, string | undefined>>
): Plan => {
  if (given.start) {
    const name = Option.getOrElse(Option.orElse(given.name, () => selected), () => `mcp-${pid}`)
    return { _tag: "Start", session: name, start: startArgs(name, given, pid) }
  }
  const name = Option.getOrElse(selected, () => env.STRIDER_SESSION ?? "")
  return name === ""
    ? { _tag: "Invalid", message: "strider mcp serves a session: name it with -s, or start one with --start" }
    : { _tag: "Serve", session: name }
}

const root = Command.make("strider").pipe(Command.withSharedFlags(Daemon.selectors))

/** `strider mcp`, whose plan `serve` carries out. */
export const command = <E, R>(
  serve: (plan: Plan) => Effect.Effect<void, E, R>,
  pid: number = Node.process.pid,
  env: Readonly<Record<string, string | undefined>> = Node.process.env
) =>
  Command.make(
    "mcp",
    flags,
    (given) => Effect.flatMap(root, ({ session }) => serve(plan(given, session, pid, env)))
  ).pipe(Command.withDescription("Serve a session's tools over MCP on standard input and output"))

/** What `strider mcp`'s arguments ask for, as its command parses them. */
export const parse = Effect.fnUntraced(function*(
  argv: ReadonlyArray<string>,
  pid: number,
  env: Readonly<Record<string, string | undefined>>
) {
  let planned: Plan | undefined
  yield* Command.runWith(
    root.pipe(Command.withSubcommands([command((plan) => Effect.sync(() => void (planned = plan)), pid, env)])),
    { version: "" }
  )(argv)
  return planned
})

/** A tool call, forwarded to the session's daemon, and its result decoded by the tool's own Schemas. */
const forward =
  <K extends Tools.ToolName>(client: Client.Client, session: string, name: K) => (params: Tools.Params<K>) =>
    Effect.gen(function*() {
      const schemas = Tools.schemas[name]
      const encoded = yield* Schema.encodeEffect(schemas.parametersSchema)(params).pipe(Effect.orDie)
      const value = yield* client.Tool({ tool: name, params: encoded }).pipe(
        Effect.catchTag("RpcClientError", (error) =>
          Effect.fail(
            new Tools.ToolFailure({
              error: "NoSession",
              message: Client.unreachable(error)
                ? `The session ${session} isn't running: ${error.message}`
                : `The session ${session} didn't answer: ${error.message}`
            })
          ))
      )
      return yield* Schema.decodeUnknownEffect(schemas.successSchema)(value).pipe(Effect.orDie)
    })

/**
 * A screenshot's result as a client shows a model an image: its PNG as `ImageContent`, and the rest of its result as
 * text, rather than the whole result as JSON text, base64 and all. Its structured result is the tool's without the
 * bytes (`Tools.screenshotWithoutBytes`), so the image crosses once. Any other result, a failure's included, is as
 * it was.
 */
export const asImage = (result: McpSchema.CallToolResult | McpSchema.InputRequired) => {
  if (!(result instanceof McpSchema.CallToolResult) || result.isError === true) return result
  const shot = Schema.decodeUnknownOption(Tools.schemas.screenshot.successSchema)(result.structuredContent)
  if (Option.isNone(shot)) return result
  const bytes = Base64.decode(shot.value.outcome.data)
  if (bytes._tag === "Failure") return result
  const image: McpSchema.ImageContent = { type: "image", data: bytes.success, mimeType: shot.value.outcome.mediaType }
  const rest: McpSchema.TextContent = { type: "text", text: JSON.stringify({ sinceLast: shot.value.sinceLast }) }
  const structuredContent = { outcome: { mediaType: shot.value.outcome.mediaType }, sinceLast: shot.value.sinceLast }
  return new McpSchema.CallToolResult({ ...result, structuredContent, content: [image, rest] })
}

/** The MCP server, with each screenshot it answers given to the client as an image, and its output schema to match. */
const screenshotsAsImages = (server: McpServer.McpServer["Service"]): McpServer.McpServer["Service"] =>
  McpServer.McpServer.of({
    ...server,
    addTool: (options) =>
      server.addTool(
        options.tool.name === Tools.screenshot.name
          ? {
            ...options,
            tool: new McpSchema.Tool({
              ...options.tool,
              outputSchema: Tool.getJsonSchemaFromSchema(Tools.screenshotWithoutBytes)
            }),
            handle: (payload) => Effect.map(options.handle(payload), asImage)
          }
          : options
      )
  })

/** Serves a session's tools over standard input and output, starting it first if asked, until the client goes. */
const serve = Effect.fnUntraced(
  function*(plan: Plan, bin: string, stdio: Layer.Layer<Stdio.Stdio>) {
    if (plan._tag === "Invalid") {
      yield* Console.error(plan.message)
      return yield* new Client.Exit({ code: Session.exitCodes.CliError! })
    }
    yield* Session.validateName(plan.session)
    // Standard output is the client's: what start reports goes to standard error
    if (plan._tag === "Start") yield* Client.start(plan.start, bin, Console.error)
    const rootDir = yield* Client.sessionRoot
    // A handshake needs no daemon. Acquire the client only for a tool call, after validating existing paths.
    const to = <K extends Tools.ToolName>(name: K) => (params: Tools.Params<K>) =>
      Effect.scoped(
        Effect.flatMap(Client.session(rootDir, plan.session), (client) => forward(client, plan.session, name)(params))
      ).pipe(
        Effect.catchTag("SessionError", (error) =>
          Effect.fail(
            new Tools.ToolFailure({
              error: error.reason === "Missing" ? "NoSession" : "InvalidInput",
              message: error.message
            })
          ))
      )
    // Each tool's call goes to the session's daemon
    const handlers: Toolkit.HandlersFrom<Tools.Tools> = {
      pages: to("pages"),
      newPage: to("newPage"),
      tabs: to("tabs"),
      control: to("control"),
      release: to("release"),
      goto: to("goto"),
      back: to("back"),
      snapshot: to("snapshot"),
      find: to("find"),
      screenshot: to("screenshot"),
      click: to("click"),
      fill: to("fill"),
      press: to("press"),
      select: to("select"),
      scroll: to("scroll"),
      next: to("next"),
      await: to("await"),
      expect: to("expect"),
      history: to("history"),
      route: to("route"),
      dialog: to("dialog")
    }
    const server = Layer.effectDiscard(
      McpServer.registerToolkit(Tools.toolkit).pipe(Effect.updateService(McpServer.McpServer, screenshotsAsImages))
    ).pipe(
      Layer.provide(Tools.toolkit.toLayer(handlers)),
      Layer.provide(McpServer.layerStdio({
        name: "strider",
        version: yield* Session.version,
        instructions:
          `Browser tools for the strider session ${plan.session}. Every page tool names its page; snapshot gives refs to target, and find searches it.`,
        protocols: [McpProtocol.v2025_11_25, McpProtocol.v2025_06_18, McpProtocol.v2025_03_26, McpProtocol.v2024_11_05]
      })),
      Layer.provide(stdio)
    )
    // Standard output is the client's: what the server logs goes to standard error. Effect's stdio transport ends
    // the fiber that built the server, as an interruption, when the client closes standard input; the server runs
    // in a fiber of its own, so its client going is how this finishes, with code 0, where a signal interrupting the
    // process still interrupts it
    const serving = yield* Layer.launch(server).pipe(Effect.provideService(Logger.LogToStderr, true), Effect.forkChild)
    const exit = yield* Effect.exit(Fiber.join(serving))
    if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) return yield* Effect.failCause(exit.cause)
  },
  Effect.scoped
)

/** Runs `strider mcp` with its arguments: `bin` starts a session's daemon, and `stdio` is the client's. */
export const run = Effect.fnUntraced(
  function*(argv: ReadonlyArray<string>, bin: string, stdio: Layer.Layer<Stdio.Stdio>) {
    return yield* Command.runWith(
      root.pipe(Command.withSubcommands([command((plan) => serve(plan, bin, stdio))])),
      { version: yield* Session.version }
    )(argv)
  }
)
