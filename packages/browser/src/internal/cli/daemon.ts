/**
 * A session's daemon (CLI.md). `strider start` starts one per session, in the session's
 * directory: it holds the browser, the session's one context and the toolkit's pages, snapshots, waits and
 * registrations, and serves the session's commands over its Unix socket, one connection each.
 *
 * - **Commands** are parsed here, with `effect/cli`, into the toolkit's tools and the session commands. Their
 *   output, and `effect/cli`'s help and errors, go back over the socket; the exit code is the command's.
 * - **Lifetime.** It ends at `strider stop`, after its idle timeout, or when `--owner-pid` exits, and deletes
 *   the session's directory unless told to keep it. A profile in `--user-data-dir` is never deleted.
 * - **Segments.** `strider run file.ts` imports the default segment, decodes its arguments and runs its callback
 *   with `CurrentSession` and a scope of its own; returned values are printed and pages named into the session.
 */
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import * as NodeSocketServer from "@effect/platform-node/NodeSocketServer"
import * as Cause from "effect/Cause"
import * as Argument from "effect/cli/Argument"
import * as Command from "effect/cli/Command"
import * as Flag from "effect/cli/Flag"
import * as Config from "effect/Config"
import * as Console from "effect/Console"
import * as Context from "effect/Context"
import * as Data from "effect/Data"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Encoding from "effect/encoding/Base64"
import * as Exit from "effect/Exit"
import * as FileSystem from "effect/FileSystem"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Layer from "effect/Layer"
import * as Logger from "effect/Logger"
import * as Option from "effect/Option"
import * as Path from "effect/Path"
import * as Predicate from "effect/Predicate"
import * as ChildProcess from "effect/process/ChildProcess"
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import * as Queue from "effect/Queue"
import * as Redacted from "effect/Redacted"
import * as Result from "effect/Result"
import * as RpcSerialization from "effect/rpc/RpcSerialization"
import * as RpcServer from "effect/rpc/RpcServer"
import * as Schema from "effect/Schema"
import * as Scope from "effect/Scope"
import type * as Socket from "effect/socket/Socket"
import * as Stdio from "effect/Stdio"
import * as Stream from "effect/Stream"
import * as CapturePolicy from "../../ai/CapturePolicy.ts"
import * as Bidi from "../../bidi/Bidi.ts"
import * as Browser from "../../Browser.ts"
import * as Capability from "../../Capability.ts"
import * as Chromium from "../../chromium/Chromium.ts"
import * as CurrentSession from "../../cli/CurrentSession.ts"
import * as Segment from "../../cli/Segment.ts"
import type * as Deadline from "../../Deadline.ts"
import * as Diagnostics from "../../Diagnostics.ts"
import * as Firefox from "../../firefox/Firefox.ts"
import * as Ledger from "../../Ledger.ts"
import * as Operation from "../../Operation.ts"
import * as Page from "../../Page.ts"
import type * as SocketConnector from "../../protocol/SocketConnector.ts"
import * as StorageState from "../../StorageState.ts"
import type * as UserContext from "../../UserContext.ts"
import * as VideoWriter from "../../VideoWriter.ts"
import * as WebKit from "../../webkit/WebKit.ts"
import * as ChromiumLauncher from "../chromiumLauncher.ts"
import * as EndpointSource from "../endpointSource.ts"
import * as EndpointUrl from "../endpointUrl.ts"
import * as Handles from "../handles.ts"
import * as NavigationOptions from "../navigationOptions.ts"
import * as OperationImpl from "../operation.ts"
import * as ProxyHttpClient from "../proxyHttpClient.ts"
import * as Redaction from "../redaction.ts"
import * as Secrets from "../secrets.ts"
import * as Serialization from "../serialization.ts"
import * as StorageStates from "../storageState.ts"
import * as ToolkitImpl from "../toolkit.ts"
import * as Tools from "../tools.ts"
import * as Attach from "./attach.ts"
import * as Client from "./client.ts"
import { closeSession, type Overrun } from "./closeSession.ts"
import * as ExportTest from "./exportTest.ts"
import * as Node from "./node.ts"
import * as Protocol from "./protocol.ts"
import * as Recorder from "./recorder.ts"
import * as SegmentResult from "./segmentResult.ts"
import * as Session from "./session.ts"
import * as Videos from "./videos.ts"

type Viewport = { readonly width: number; readonly height: number }

const parseViewport = (text: string) => {
  const match = /^([0-9]+)x([0-9]+)$/.exec(text)
  const width = Number(match?.[1])
  const height = Number(match?.[2])
  return match !== null && Number.isSafeInteger(width) && width > 0 && Number.isSafeInteger(height) && height > 0
    ? Effect.succeed({ width, height })
    : Effect.fail(
      new CommandFailed({
        error: "InvalidInput",
        message: "A viewport is WIDTHxHEIGHT in positive integer CSS pixels, such as 1440x1000"
      })
    )
}

/** Replaces a CLI override only after its successor has been accepted by the backend. */
export const setViewport = (
  owner: { readonly scope: Scope.Scope; readonly viewports: Map<string, Scope.Closeable> },
  page: { readonly id: string; readonly emulate: Page.Page["emulate"] },
  viewport: Viewport
) =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function*() {
      const scope = yield* Scope.fork(owner.scope)
      yield* page.emulate({ viewport }).pipe(
        Scope.provide(scope),
        restore,
        Effect.onError(() => Scope.close(scope, Exit.void))
      )
      const previous = owner.viewports.get(page.id)
      owner.viewports.set(page.id, scope)
      if (previous !== undefined) yield* Scope.close(previous, Exit.void)
    })
  )

// ── The session ──

/** How a command shows a tool's outcome: its text, and the files it wrote. */
type Present<K extends Tools.ToolName> = (
  outcome: Tools.Outcome<K>
) => Effect.Effect<{ readonly text: string; readonly files?: ReadonlyArray<string> }, never, FileSystem.FileSystem>

interface Daemon {
  readonly name: string
  readonly strictCapture: boolean
  /** Whether `video start` records: always under local capture, and under strict only with `--allow-video`. */
  readonly videoAllowed: boolean
  /** The ffmpeg that writes videos on Chromium and WebKit. */
  readonly ffmpeg: string | undefined
  readonly videos: Videos.Videos
  /** The session's directory with its symbolic links resolved, as a video's path is. */
  readonly realDir: string
  readonly paths: ReturnType<typeof Session.paths>
  readonly browser: ExportTest.Browser
  readonly secretVariables: Readonly<Record<string, string>>
  /** The state file the session started from, which the exported test reads too. */
  readonly state: string | undefined
  /** The session whose state this one started from, which the exported test can't read. */
  readonly fork: string | undefined
  /** Serialized before the fork context is created, never refreshed from live state. */
  readonly forkState: string | undefined
  /** The profile directory the session's browser runs on, when it isn't the session's own. */
  readonly userDataDir: string | undefined
  readonly viewport: Viewport | undefined
  readonly viewports: Map<string, Scope.Closeable>
  readonly context: UserContext.UserContext
  readonly session: ToolkitImpl.Session
  readonly scope: Scope.Scope
  /** The steps `export test` writes, and how the session came to know the pages no command opened. */
  readonly recorder: Recorder.Recorder
  /** Waits for session cleanup; the first stop chooses whether to retain the directory. */
  readonly stop: (keep: boolean, request: Request) => Effect.Effect<Stopped, CommandFailed>
  readonly lastActivity: () => number
  readonly idleTimeout: string
  readonly owner: number | undefined
  shots: number
}

/** How a session's cleanup ended: whether its directory stays, and whether its browser ran out of time. */
interface Stopped {
  readonly keep: boolean
  readonly overrun: Overrun | undefined
}

/**
 * A tool's final result, as the toolkit's `handle` gives it, its success decoded by the tool's Schema, or its
 * failure; the toolkit's tools give no preliminary results.
 */
const callTool = Effect.fnUntraced(function*<K extends Tools.ToolName>(daemon: Daemon, call: Tools.Call<K>) {
  const schemas = Tools.schemas[call.tool]
  const params = yield* Schema.encodeEffect(Schema.toCodecJson(schemas.parametersSchema))(call.params).pipe(
    Effect.mapError(ToolkitImpl.toFailure)
  )
  // A released tab has no name after, and records no more: it's the browser's again
  const releasing = call.tool === "release" ? pageOf(call) : undefined
  const released = releasing === undefined ? undefined : Option.getOrUndefined(daemon.session.named(releasing))?.id
  const results = yield* daemon.session.toolkit.handle(call.tool, params).pipe(Effect.mapError(ToolkitImpl.toFailure))
  const last = yield* Stream.runLast(results).pipe(Effect.mapError(ToolkitImpl.toFailure))
  if (Option.isNone(last)) {
    return yield* Effect.fail(new Tools.ToolFailure({ error: "NoResult", message: `${call.tool} gave no result` }))
  }
  if (last.value.isFailure) return yield* Effect.fail(ToolkitImpl.toFailure(last.value.result))
  if (released !== undefined) yield* daemon.videos.ended(released)
  return yield* Schema.decodeUnknownEffect(schemas.successSchema)(last.value.encodedResult).pipe(Effect.orDie)
})

/** The page a tool call names, if its tool takes one. */
const pageOf = (call: Tools.Call): string | undefined => "page" in call.params ? call.params.page : undefined

/** A tool call's target as a query on its page, for the exported test: a ref is the locator its snapshot names. */
const targetOf = (daemon: Daemon, call: Tools.Call) => {
  const page = pageOf(call)
  return "target" in call.params && call.params.target !== undefined && page !== undefined
    ? ExportTest.queryOf(call.params.target, Option.getOrUndefined(daemon.session.latest(page)))
    : undefined
}

/** The tools that act on a page, and so may open a popup as they run. */
const actions: ReadonlySet<Tools.ToolName> = new Set([
  "newPage",
  "goto",
  "back",
  "click",
  "fill",
  "press",
  "select",
  "scroll"
])

/** The page a command names, by id, as the session knows it now, or as its pages list it. */
const named = (daemon: Daemon, page: string | undefined): Effect.Effect<ReadonlyArray<string>> =>
  page === undefined ? Effect.succeed([]) : Option.match(daemon.session.named(page), {
    onSome: (found) => Effect.succeed([found.id]),
    onNone: () =>
      Effect.map(
        daemon.session.pages,
        (pages) => pages.filter((each) => each.name === page).map((each) => each.page.id)
      )
  })

/**
 * Runs a tool call or command that may open pages, as the recorder's: an action acts on the page it names and on a
 * page it opens, from the moment the toolkit opens it, and the popups of those are its own; a segment's pages are
 * its placeholder's. The page it names is taken by id as it starts, and given to `effect`, so its step names that
 * page even if the name has passed to another by the time it's recorded; so is the page the call gives the session,
 * by the id the toolkit reports as it takes it. A page an action opens holds the step's place in the recording from
 * the moment it opens, so the step that declares it comes before every other step that names it.
 */
const recording = <A, E, R>(
  daemon: Daemon,
  kind: Recorder.Running["kind"] | undefined,
  effect: (
    running: Recorder.Running | undefined,
    page: string | undefined,
    taken: () => string | undefined
  ) => Effect.Effect<A, E, R>,
  page?: string | undefined
) =>
  Effect.flatMap(
    named(daemon, page),
    (pages) => {
      let taken: string | undefined
      const take = (id: string) => void (taken = id)
      const run = (running: Recorder.Running | undefined) =>
        effect(running, pages[0], () => taken).pipe(Effect.provideService(ToolkitImpl.Taken, take))
      return kind === undefined ? run(undefined) : Effect.acquireUseRelease(
        Effect.sync(() => daemon.recorder.begin(kind, pages)),
        (running) =>
          run(running).pipe(
            Effect.provideService(ToolkitImpl.Opened, (opened) => {
              running.pages.add(opened)
              daemon.recorder.opening(running)
            })
          ),
        (running) => Effect.sync(() => daemon.recorder.end(running))
      )
    }
  )

/**
 * Records a successful tool call for `export test`, with the page it declares, by the id the toolkit reported as the
 * call took it, and the popup waits it starts.
 */
const record = (
  daemon: Daemon,
  call: Tools.Call,
  outcome: unknown,
  target: string | undefined,
  running: Recorder.Running | undefined,
  pageId: string | undefined,
  taken: string | undefined
) => {
  const result = typeof outcome === "string" ? outcome : handleOf(outcome)
  // A page newPage opened or control took, and a popup await collected, is declared by its step: the toolkit reports
  // the page as the call takes it, and an await that collected anything else reports none
  const declared = call.tool === "newPage" || call.tool === "control" || call.tool === "await" ? taken : undefined
  daemon.recorder.record({ _tag: "Tool", ...call, target, result, pageId, resultId: declared }, running)
  if (declared !== undefined) daemon.recorder.declared(declared)
  // A popup wait gives the next popup its page opens
  const opener = pageId
  if (call.tool === "next" && call.params.event === "popup" && result !== undefined && opener !== undefined) {
    daemon.recorder.waiting(result, opener)
  }
}

/** The handle a tool call printed: a wait's, a route's or dialog handler's registration, or a page's name. */
const handleOf = (outcome: unknown): string | undefined => {
  for (const key of ["wait", "registration", "page"]) {
    if (Predicate.hasProperty(outcome, key) && typeof outcome[key] === "string") return outcome[key]
  }
  return undefined
}

/** Why a command failed: the error's tag, its reason's, and its message. */
class CommandFailed extends Data.TaggedError("CommandFailed")<{
  readonly error: string
  readonly reason?: string | undefined
  readonly message: string
  readonly output?: string | undefined
}> {
  /** The exit code of its module's error, or 1. */
  get code(): number {
    return Session.exitCodes[this.error] ?? 1
  }
}

const elapsedSince = (started: number) => `${Math.round(performance.now() - started)} ms`

/** The session's flags, accepted before and after the command. */
export const selectors = {
  session: Flag.String("session").pipe(Flag.withAlias("s"), Flag.withDescription("The session"), Flag.optional),
  page: Flag.String("page").pipe(Flag.withAlias("p"), Flag.withDescription("The page, by name"), Flag.optional)
}
export const output = {
  json: Flag.Boolean("json").pipe(Flag.withDescription("Print the result as JSON"), Flag.withDefault(false))
}
/** How far page new and goto wait: the document committed, its HTML parsed (the default), or its resources loaded. */
const waitUntilFlag = Flag.Literals("wait-until", NavigationOptions.LoadState.literals).pipe(
  Flag.withDescription(
    "Return when the document commits, when its HTML is parsed, or when it has loaded; domContentLoaded by default"
  ),
  Flag.optional
)

const root = Command.make("strider").pipe(Command.withSharedFlags({ ...selectors, ...output }))

/** The commands of a session, bound to it. */
export const commands = (getDaemon: () => Daemon) => {
  const pageFlag = Effect.flatMap(root, (config) =>
    Option.match(config.page, {
      onNone: () =>
        Effect.fail(
          new CommandFailed({
            error: "InvalidInput",
            message: "Every page command names its page with -p; strider pages lists them"
          })
        ),
      onSome: Effect.succeed
    }))

  const plain = (outcome: unknown) =>
    Effect.succeed({ text: typeof outcome === "string" ? outcome : JSON.stringify(outcome) })
  /** Runs a tool and prints its result, as text or JSON; a failed one fails the command. */
  const tool = <K extends Tools.ToolName>(
    name: K,
    params: Tools.Params<K>,
    present: Present<K> = plain
  ) => {
    const call = Tools.call(name, params)
    return recording(
      getDaemon(),
      actions.has(name) ? "action" : undefined,
      (running, pageId, taken) => toolIn(call, present, running, pageId, taken),
      pageOf(call)
    )
  }
  const toolIn = Effect.fnUntraced(function*<K extends Tools.ToolName>(
    call: Tools.Call<K>,
    present: Present<K>,
    running: Recorder.Running | undefined,
    pageId: string | undefined,
    taken: () => string | undefined
  ) {
    const config = yield* root
    const started = performance.now()
    const page = pageOf(call)
    // Read before the call: a ref is the locator its snapshot named, which the call may replace
    const target = targetOf(getDaemon(), call)
    const result = yield* Effect.result(callTool(getDaemon(), call))
    if (Result.isFailure(result)) {
      const failure = result.failure
      const sinceLast = "sinceLast" in failure ? failure.sinceLast ?? [] : []
      if (config.json) {
        yield* Console.log(
          JSON.stringify({ page, outcome: { _tag: "Failed", ...failure }, elapsed: elapsedSince(started) })
        )
      }
      return yield* Effect.fail(
        new CommandFailed(
          config.json || sinceLast.length === 0
            ? failure
            : { ...failure, output: `${failure.error}: ${failure.message}\nsince last: ${sinceLast.join(" · ")}` }
        )
      )
    }
    const value = result.success
    const shown = yield* present(value.outcome)
    record(getDaemon(), call, value.outcome, target, running, pageId, taken())
    if (config.json) {
      yield* Console.log(JSON.stringify({
        page,
        outcome: { _tag: "Ok", value: value.outcome },
        elapsed: elapsedSince(started),
        sinceLast: value.sinceLast,
        files: shown.files ?? []
      }))
      return
    }
    // A one-line outcome carries where and how long; a longer one has them after it
    const where = `${page === undefined ? "" : `${page} · `}${elapsedSince(started)}`
    yield* Console.log(
      shown.text.includes("\n")
        ? `${shown.text}\n(${where})`
        : `${shown.text}${page === undefined ? "" : ` on ${page}`} · ${elapsedSince(started)}`
    )
    for (const file of shown.files ?? []) yield* Console.log(`  ${file}`)
    if (value.sinceLast.length > 0) yield* Console.log(`since last: ${value.sinceLast.join(" · ")}`)
  })

  const target = Argument.String("target").pipe(
    Argument.withDescription("A ref from the page's latest snapshot, or role=…, text=…, label=…, testid=…, css=…")
  )
  const onPage = <A extends object>(build: (page: string) => A) => Effect.map(pageFlag, build)

  const pages = Command.make(
    "pages",
    {},
    () =>
      tool("pages", {}, (outcome) =>
        Effect.succeed({
          text: outcome.map((each) => `${each.page}  ${each.url}`).join("\n") || "no pages"
        }))
  )
  const snapshot = Command.make(
    "snapshot",
    {},
    () => Effect.flatMap(pageFlag, (page) => tool("snapshot", { page }, (text) => Effect.succeed({ text })))
  )
  const find = Command.make(
    "find",
    {
      query: Argument.String("query").pipe(Argument.withDescription("Text a name contains, or equals with --exact")),
      role: Flag.String("role").pipe(Flag.withDescription("Only elements with this role"), Flag.optional),
      exact: Flag.Boolean("exact").pipe(Flag.withDefault(false))
    },
    ({ exact, query, role }) =>
      Effect.flatMap(
        onPage((page) => ({
          page,
          query,
          ...(Option.isSome(role) ? { role: role.value } : {}),
          ...(exact ? { exact } : {})
        })),
        (params) =>
          tool(
            "find",
            params,
            (found) =>
              Effect.succeed({
                text: found.length === 0
                  ? `nothing in the latest snapshot matches ${JSON.stringify(query)}`
                  : found.map((each) =>
                    `${each.ref}  ${each.role}${each.name === "" ? "" : ` "${each.name}"`}${
                      each.path === "" ? "" : `  (${each.path})`
                    }`
                  ).join("\n")
              })
          )
      )
  )
  const screenshot = Command.make(
    "screenshot",
    {},
    () =>
      Effect.flatMap(
        pageFlag,
        (page) =>
          tool("screenshot", { page }, (outcome) =>
            Effect.gen(function*() {
              const fs = yield* FileSystem.FileSystem
              const file = `${getDaemon().paths.artifacts}/${artifactName(page, ++getDaemon().shots, "png")}`
              const bytes = Encoding.decode(outcome.data)
              if (bytes._tag === "Success") yield* Effect.orDie(fs.writeFile(file, bytes.success))
              return { text: `screenshot of ${page}`, files: [file] }
            }))
      )
  )
  const goto = Command.make(
    "goto",
    { url: Argument.String("url"), waitUntil: waitUntilFlag },
    ({ url, waitUntil }) =>
      Effect.flatMap(
        onPage((page) => ({ page, url, ...(Option.isSome(waitUntil) ? { waitUntil: waitUntil.value } : {}) })),
        (params) =>
          tool("goto", params, (outcome) =>
            Effect.succeed({ text: `at ${outcome.url}${outcome.status === undefined ? "" : ` (${outcome.status})`}` }))
      )
  )
  const back = Command.make(
    "back",
    {},
    () =>
      Effect.flatMap(pageFlag, (page) =>
        tool("back", { page }, (outcome) =>
          Effect.succeed({
            text: outcome.url === undefined ? "no history entry to go back to" : `back at ${outcome.url}`
          })))
  )
  const click = Command.make(
    "click",
    { target },
    ({ target }) => Effect.flatMap(onPage((page) => ({ page, target })), (params) => tool("click", params))
  )
  const fill = Command.make(
    "fill",
    { target, value: Argument.String("value") },
    ({ target, value }) => Effect.flatMap(onPage((page) => ({ page, target, value })), (params) => tool("fill", params))
  )
  const press = Command.make(
    "press",
    { key: Argument.String("key"), target: Flag.String("target").pipe(Flag.optional) },
    ({ key, target }) =>
      Effect.flatMap(
        onPage((page) => ({ page, key, ...(Option.isSome(target) ? { target: target.value } : {}) })),
        (params) => tool("press", params)
      )
  )
  const select = Command.make(
    "select",
    { target, values: Argument.String("label").pipe(Argument.variadic()) },
    ({ target, values }) =>
      Effect.flatMap(onPage((page) => ({ page, target, values })), (params) => tool("select", params))
  )
  const scroll = Command.make(
    "scroll",
    { target },
    ({ target }) => Effect.flatMap(onPage((page) => ({ page, target })), (params) => tool("scroll", params))
  )
  const next = Command.make(
    "next",
    {
      event: Argument.Literals("event", Tools.Event.literals),
      url: Flag.String("url").pipe(Flag.optional),
      within: Flag.String("within").pipe(Flag.optional)
    },
    ({ event, url, within }) =>
      Effect.flatMap(
        onPage((page) => ({
          page,
          event,
          ...(Option.isSome(url) ? { url: url.value } : {}),
          ...(Option.isSome(within) ? { within: within.value } : {})
        })),
        (params) =>
          tool("next", params, (outcome) =>
            Effect.succeed({
              text: `${outcome.wait}: waiting for the next ${event} from now${
                Option.isSome(within) ? `, for at most ${within.value}` : ""
              }`
            }))
      )
  )
  const awaitCommand = Command.make("await", { wait: Argument.String("wait") }, ({ wait }) => tool("await", { wait }))
  const expect = Command.make(
    "expect",
    {
      target,
      state: Argument.Literals("state", Tools.ExpectedState.literals),
      text: Flag.String("text").pipe(Flag.optional)
    },
    ({ target, state, text }) =>
      Effect.flatMap(
        onPage((page) => ({ page, target, state, ...(Option.isSome(text) ? { text: text.value } : {}) })),
        (params) => tool("expect", params)
      )
  )
  const history = Command.make(
    "history",
    {
      kind: Argument.Literals("kind", Tools.HistoryKind.literals),
      level: Flag.Literals("level", Tools.ConsoleLevel.literals).pipe(
        Flag.withDescription("Console messages at this level"),
        Flag.optional
      ),
      failed: Flag.Boolean("failed").pipe(
        Flag.withDescription("Network requests that failed, or were answered 400 or more"),
        Flag.withDefault(false)
      )
    },
    ({ failed, kind, level }) =>
      Effect.flatMap(
        onPage((page) => ({
          page,
          kind,
          ...(Option.isSome(level) ? { level: level.value } : {}),
          ...(failed ? { failed } : {})
        })),
        (params) =>
          tool("history", params, (entries) =>
            Effect.succeed({ text: entries.length === 0 ? `no ${kind} recorded` : entries.join("\n") }))
      )
  )
  const route = Command.make(
    "route",
    {
      pattern: Argument.String("pattern"),
      action: Argument.Literals("action", Tools.RouteAction.literals),
      status: Flag.Int("status").pipe(Flag.optional),
      body: Flag.String("body").pipe(Flag.optional),
      contentType: Flag.String("content-type").pipe(Flag.optional)
    },
    ({ pattern, action, status, body, contentType }) =>
      Effect.flatMap(
        onPage((page) => ({
          page,
          pattern,
          action,
          ...(Option.isSome(status) ? { status: status.value } : {}),
          ...(Option.isSome(body) ? { body: body.value } : {}),
          ...(Option.isSome(contentType) ? { contentType: contentType.value } : {})
        })),
        (params) =>
          tool("route", params, (outcome) =>
            Effect.succeed({
              text: `${outcome.registration}: ${action} ${pattern}; strider remove ${outcome.registration} ends it`
            }))
      )
  )
  const dialog = Command.make("dialog").pipe(
    Command.withSubcommands([
      Command.make(
        "handle",
        {
          decision: Argument.Literals("decision", Tools.DialogDecision.literals),
          text: Flag.String("text").pipe(Flag.optional)
        },
        ({ decision, text }) =>
          Effect.flatMap(
            onPage((page) => ({ page, decision, ...(Option.isSome(text) ? { text: text.value } : {}) })),
            (params) =>
              tool("dialog", params, (outcome) =>
                Effect.succeed({
                  text: `${outcome.registration}: dialogs ${decision}ed; strider remove ${outcome.registration} ends it`
                }))
          )
      ).pipe(Command.withDescription(Tools.dialog.description!))
    ])
  )
  const remove = Command.make(
    "remove",
    { registration: Argument.String("registration") },
    ({ registration }) =>
      Effect.gen(function*() {
        yield* getDaemon().session.remove(registration).pipe(Effect.mapError((failure) => new CommandFailed(failure)))
        getDaemon().recorder.record({ _tag: "Remove", registration })
        yield* Console.log(`removed ${registration}`)
      })
  )

  // ── Session commands ──
  const page = Command.make("page").pipe(
    Command.withSubcommands([
      Command.make("viewport", { size: Argument.String("size") }, ({ size }) =>
        Effect.gen(function*() {
          const viewport = yield* parseViewport(size)
          const name = yield* pageFlag
          const daemon = getDaemon()
          const page = yield* daemon.session.pageNamed(name).pipe(
            Effect.mapError((failure) => new CommandFailed(failure))
          )
          yield* setViewport(daemon, page, viewport).pipe(Effect.mapError(failedWith))
          daemon.recorder.record({ _tag: "Viewport", page: name, id: page.id, viewport })
          yield* Console.log(`${name} viewport ${viewport.width}x${viewport.height}`)
        })).pipe(Command.withDescription("Set the selected page's viewport in CSS pixels")),
      Command.make(
        "new",
        {
          name: Flag.String("name").pipe(Flag.optional),
          url: Argument.String("url").pipe(Argument.optional),
          waitUntil: waitUntilFlag
        },
        ({ name, url, waitUntil }) =>
          recording(getDaemon(), "action", (running) =>
            Effect.gen(function*() {
              // The name is checked before the page opens, and a page whose navigation fails is closed, so a
              // page new that failed leaves no page, as the exported test, which leaves it out, has none. A
              // secret's %name% in the URL is its value, as goto puts it in, and a failure names it again
              const { name: named, page: opened } = yield* getDaemon().session.open({
                name: Option.getOrUndefined(name),
                url: Option.getOrUndefined(url),
                waitUntil: Option.getOrUndefined(waitUntil)
              }).pipe(Effect.mapError((failure) =>
                new CommandFailed(
                  {
                    ...failure,
                    message: [
                      failure.message,
                      ...getDaemon().session.conceal(Secrets.diagnostics(
                        Option.getOrUndefined(url),
                        Object.keys(getDaemon().secretVariables)
                      ))
                    ].join("\n")
                  }
                )
              ))
              getDaemon().recorder.record({
                _tag: "NewPage",
                page: named,
                id: opened.id,
                url: Option.getOrUndefined(url),
                waitUntil: Option.getOrUndefined(waitUntil)
              }, running)
              getDaemon().recorder.declared(opened.id)
              yield* Console.log(`${named}${Option.isSome(url) ? ` at ${url.value}` : ""}`)
              for (
                const diagnostic of Secrets.diagnostics(
                  Option.getOrUndefined(url),
                  Object.keys(getDaemon().secretVariables)
                )
              ) {
                yield* Console.log(diagnostic)
              }
            }))
      ).pipe(Command.withDescription(Tools.newPage.description!)),
      Command.make("name", { name: Argument.String("name") }, ({ name }) =>
        Effect.gen(function*() {
          const from = yield* pageFlag
          yield* getDaemon().session.rename(from, name).pipe(Effect.mapError((failure) => new CommandFailed(failure)))
          const renamed = Option.getOrUndefined(getDaemon().session.named(name))
          if (renamed !== undefined) {
            getDaemon().videos.renamed(renamed.id, name)
            getDaemon().recorder.record({ _tag: "Rename", from, to: name, id: renamed.id })
          }
          yield* Console.log(`${from} is now ${name}`)
        })).pipe(Command.withDescription("Give an existing page a new name"))
    ])
  )
  // The browser's own tabs: an attached browser's, or a launched one's first
  const tabs = Command.make(
    "tabs",
    {},
    () =>
      tool("tabs", {}, (outcome) =>
        Effect.succeed({
          text: outcome.map((each) => `${each.tab}  ${each.url}`).join("\n") ||
            "no tabs beyond the session's pages"
        }))
  )
  const control = Command.make(
    "control",
    {
      tab: Argument.String("tab").pipe(Argument.withDescription("A tab's id, from strider tabs"), Argument.optional),
      url: Flag.String("url").pipe(Flag.withDescription("A URL pattern that matches exactly one tab"), Flag.optional),
      name: Flag.String("name").pipe(Flag.optional)
    },
    ({ name, tab, url }) =>
      Effect.gen(function*() {
        const params = {
          ...(Option.isSome(tab) ? { tab: tab.value } : {}),
          ...(Option.isSome(url) ? { url: url.value } : {}),
          ...(Option.isSome(name) ? { name: name.value } : {})
        }
        yield* tool("control", params, (outcome) =>
          Effect.succeed({
            text: `${outcome.page} at ${outcome.url}, controlled until strider release -p ${outcome.page}`
          }))
      })
  )
  const release = Command.make(
    "release",
    {},
    () => Effect.flatMap(pageFlag, (page) => tool("release", { page }))
  )
  const evaluate = Command.make("eval", {
    expression: Argument.String("expression").pipe(Argument.optional),
    file: Flag.String("file").pipe(
      Flag.optional,
      Flag.withDescription("UTF-8 browser function expression, relative to the caller working directory")
    ),
    mainWorld: Flag.Boolean("main-world").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Run among the page's own scripts instead of in an isolated world")
    )
  }, ({ expression, file, mainWorld }) =>
    Effect.gen(function*() {
      const daemon = getDaemon()
      const { json } = yield* root
      yield* presentResult(daemon, "eval", json, (status) =>
        Effect.gen(function*() {
          if (Option.isSome(expression) === Option.isSome(file)) {
            return yield* new CommandFailed({
              error: "InvalidInput",
              message: "eval requires exactly one expression or --file"
            })
          }
          const source = Option.isSome(file)
            ? yield* Effect.flatMap(
              resolvePath(file.value),
              (path) => Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readFileString(path))
            ).pipe(
              Effect.mapError(() =>
                new CommandFailed({ error: "InvalidInput", message: "Could not read eval function file" })
              )
            )
            : Option.getOrThrow(expression)
          // Accept one final statement terminator; keep all earlier source and trailing whitespace intact.
          const expressionSource = source.replace(/;(\s*)$/, "$1")
          const name = yield* pageFlag
          const page = yield* daemon.session.pageNamed(name)
          // The callable only supplies browser source. It is never compiled or invoked in the daemon.
          const fn = Object.assign((): unknown => undefined, {
            toString: () =>
              Option.isSome(file) ?
                `async () => await (
${expressionSource}
)()` :
                `async () => (
${expressionSource}
)`
          })
          status.phase = "execute"
          return yield* recording(daemon, "segment", (running) =>
            Effect.gen(function*() {
              // Keep even failed evaluations: a throw can follow side effects. Source never enters export metadata.
              const before = new Set((yield* daemon.session.pages).map((each) => each.page.id))
              const ran = yield* Effect.exit(mainWorld ? page.evaluateInMainWorld(fn) : page.evaluate(fn))
              const pages = (yield* daemon.session.pages).filter((each) => !before.has(each.page.id))
              daemon.recorder.record({
                _tag: "Eval",
                page: name,
                id: page.id,
                pages: pages.map((each) => ({ name: each.name, id: each.page.id }))
              }, running)
              for (const each of pages) daemon.recorder.declared(each.page.id)
              return yield* ran
            }))
        }))
    })).pipe(
      Command.withDescription(
        "Evaluate one browser JavaScript expression and await its value. Strict capture masks output, not side effects."
      )
    )
  const run = Command.make(
    "run",
    {
      file: Argument.String("file"),
      args: Flag.String("arg").pipe(
        Flag.withDescription("A segment argument: key=value, key=@file.json, or key=@@literal"),
        Flag.atLeast(0)
      )
    },
    ({ args, file }) =>
      Effect.gen(function*() {
        // Every page named first, so what's new after the segment is its own
        const before = new Map((yield* getDaemon().session.pages).map((each) => [each.page.id, each.name]))
        return yield* recording(getDaemon(), "segment", (running) =>
          Effect.gen(function*() {
            const { json } = yield* root
            const ran = yield* Effect.exit(segment(getDaemon(), file, args, json))
            const after = yield* getDaemon().session.pages
            // The pages it gave the session, which its placeholder declares, by the names they have now
            const pages = after.filter((each) =>
              !before.has(each.page.id) && !getDaemon().recorder.declares(each.page.id)
            )
            if (Exit.isSuccess(ran)) {
              getDaemon().recorder.record({
                _tag: "Segment",
                file,
                pages: pages.map((each) => ({ name: each.name, id: each.page.id }))
              }, running)
              for (const each of pages) getDaemon().recorder.declared(each.page.id)
            }
            // A page it renamed, as keeping one under a new name does, is renamed in the test too
            for (const each of after) {
              const from = before.get(each.page.id)
              if (from !== undefined && from !== each.name) {
                getDaemon().recorder.record({ _tag: "Rename", from, to: each.name, id: each.page.id })
              }
            }
            return yield* ran
          }))
      })
  )
  const state = Command.make("state").pipe(
    Command.withSubcommands([
      Command.make("save", {
        path: Argument.String("path"),
        all: Flag.Boolean("all").pipe(
          Flag.withDescription("From a browser's context: save all of it, every login in it, not the held tabs' state"),
          Flag.withDefault(false)
        ),
        sites: Flag.String("site").pipe(
          Flag.withDescription("From a browser's context: also save this domain's state and its subdomains'"),
          Flag.atLeast(0)
        )
      }, ({ all, path, sites }) =>
        Effect.gen(function*() {
          const { page } = yield* root
          const { summary, text } = yield* exportState(getDaemon(), {
            page: Option.getOrUndefined(page),
            all,
            sites
          }).pipe(
            Effect.mapError((failure) => new CommandFailed(failure))
          )
          const resolved = yield* resolvePath(path)
          yield* writeStateFile(resolved, text)
          yield* Console.log(`saved ${summary} to ${resolved}, readable by you alone`)
        })).pipe(Command.withDescription("Save storage state to a file"))
    ])
  )
  const exportCommand = Command.make("export").pipe(
    Command.withSubcommands([
      Command.make("test", {
        path: Argument.String("path"),
        state: Flag.String("state").pipe(
          Flag.withDescription(
            "Write the initial fork snapshot here for replay; only for --fork without --user-data-dir"
          ),
          Flag.optional
        )
      }, ({ path, state }) =>
        Effect.gen(function*() {
          const resolved = yield* resolvePath(path)
          let savedState = getDaemon().state
          if (Option.isSome(state)) {
            const snapshot = getDaemon().forkState
            if (snapshot === undefined || getDaemon().userDataDir !== undefined) {
              return yield* Effect.fail(
                new CommandFailed({
                  error: "InvalidInput",
                  message: "export test --state requires a session started with --fork without --user-data-dir"
                })
              )
            }
            savedState = yield* resolvePath(state.value)
            if (yield* sameDestination(resolved, savedState)) {
              return yield* Effect.fail(
                new CommandFailed({
                  error: "InvalidInput",
                  message: "The test and state destinations must be different files"
                })
              )
            }
            yield* writeStateFile(savedState, snapshot)
          }
          const { endpointVariable, placeholders, text } = ExportTest.render({
            name: getDaemon().name,
            browser: getDaemon().browser,
            viewport: getDaemon().viewport,
            secrets: getDaemon().secretVariables,
            state: savedState,
            fork: Option.isSome(state) ? undefined : getDaemon().fork,
            userDataDir: getDaemon().userDataDir,
            steps: getDaemon().recorder.steps
          })
          yield* writeUserFile(resolved, text)
          // The commands it repeats, not what the session saw of its pages
          const commands = getDaemon().recorder.steps.filter((step) => step._tag !== "Popup" && step._tag !== "Listed")
          yield* Console.log(`wrote ${commands.length} steps to ${resolved}`)
          for (const placeholder of placeholders) yield* Console.log(`  a placeholder for ${placeholder}`)
          if (endpointVariable !== undefined) {
            yield* Console.log(
              `  set ${endpointVariable} to the attached browser's endpoint, which may hold a credential`
            )
          }
        })).pipe(Command.withDescription("Write the recorded session as a TypeScript test"))
    ])
  )
  /** Runs a command that names one page's video, and prints its result as a tool's is. */
  const videoCommand = Effect.fnUntraced(function*<R>(
    verb: string,
    run: (page: string) => Effect.Effect<string, CommandFailed, R>
  ) {
    const config = yield* root
    const started = performance.now()
    const page = yield* pageFlag
    const ran = yield* Effect.result(run(page))
    const elapsed = elapsedSince(started)
    if (Result.isFailure(ran)) {
      const { error, message, reason } = ran.failure
      if (config.json) {
        yield* Console.log(
          JSON.stringify({ page, outcome: { _tag: "Failed", error, reason, message }, elapsed })
        )
      }
      return yield* Effect.fail(ran.failure)
    }
    const file = ran.success
    yield* Console.log(
      config.json
        ? JSON.stringify({ page, outcome: { _tag: "Ok", value: { file } }, elapsed, files: [file] })
        : `${verb} ${page} · ${elapsed}\n  ${file}`
    )
  })
  const video = Command.make("video").pipe(
    Command.withSubcommands([
      Command.make("start", {
        path: Flag.String("path").pipe(
          Flag.withDescription(
            "The WebM file to write, relative to the working directory, replacing one already there; by default a new file in the session's artifacts directory, which strider stop deletes without --keep"
          ),
          Flag.optional
        )
      }, ({ path }) => videoCommand("recording", (page) => startVideo(getDaemon(), page, path))).pipe(
        Command.withDescription(
          "Record the page to a WebM file until video stop, release, the page closing, or the session stopping; in Firefox, a popup that closes first leaves no video. Chromium and WebKit need start --ffmpeg"
        )
      ),
      Command.make("stop", {}, () =>
        videoCommand("recorded", (page) =>
          Effect.flatMap(
            named(getDaemon(), page),
            ([id]) => getDaemon().videos.stop(page, id).pipe(Effect.mapError(failedWith))
          ))).pipe(Command.withDescription("Finish the page's video and print its file"))
    ])
  )
  const stop = Command.make(
    "stop",
    { keep: Flag.Boolean("keep").pipe(Flag.withDefault(false)) },
    ({ keep }) =>
      Effect.gen(function*() {
        const daemon = getDaemon()
        const fs = yield* FileSystem.FileSystem
        const stopped = yield* Effect.result(daemon.stop(keep, yield* CurrentRequest))
        const overrun = Result.isSuccess(stopped) ? stopped.success.overrun : undefined
        if (Result.isSuccess(stopped)) {
          yield* Console.log(
            stopped.success.keep
              ? `stopping ${daemon.name}; its directory stays at ${daemon.paths.dir}`
              : `stopping ${daemon.name}`
          )
        }
        const failures = Result.isFailure(stopped) ? [stopped.failure.message] : []
        // An ended browser leaves nothing behind, so that stop succeeds; one disconnected from may
        if (overrun?.owned === "launched") yield* Console.error(overrun.message)
        else if (overrun !== undefined) failures.push(overrun.message)
        // What the stop finished, or a closed page left: a file in the session's directory went with it
        for (const { exit, name, path } of daemon.videos.finished) {
          const deleted = path.startsWith(`${daemon.realDir}/`) && (Result.isSuccess(stopped)
            ? !stopped.success.keep
            : !(yield* fs.exists(path).pipe(Effect.orElseSucceed(() => false))))
          if (Exit.isFailure(exit)) {
            const error = Cause.squash(exit.cause)
            // A finished recording that couldn't be moved to its path is worth naming only if the cleanup left it
            const unmoved = Capability.isCapabilityError(error) && error.reason._tag === "BackendFailure" &&
                error.reason.file !== undefined
              ? { file: error.reason.file, hint: error.reason.hint }
              : undefined
            const gone = unmoved !== undefined &&
              !(yield* fs.exists(unmoved.file).pipe(Effect.orElseSucceed(() => false)))
            failures.push(`the video of ${name} failed: ${gone ? unmoved.hint : failedWith(error).message}`)
          } else if (deleted) {
            yield* Console.error(`the video of ${name} was deleted with the session's directory`)
          } else yield* Console.log(`recorded ${name}\n  ${path}`)
        }
        if (failures.length > 0) {
          return yield* Effect.fail(
            new CommandFailed({
              error: Result.isFailure(stopped)
                ? stopped.failure.error
                : overrun?.owned === "attached"
                ? "SessionFailed"
                : "VideoFailed",
              message: failures.join("\n")
            })
          )
        }
      })
  )

  return root.pipe(
    Command.withSubcommands([
      pages.pipe(Command.withDescription(Tools.pages.description!)),
      snapshot.pipe(Command.withDescription(Tools.snapshot.description!)),
      find.pipe(Command.withDescription(Tools.find.description!)),
      screenshot.pipe(Command.withDescription(Tools.screenshot.description!)),
      goto.pipe(Command.withDescription(Tools.goto.description!)),
      back.pipe(Command.withDescription(Tools.back.description!)),
      click.pipe(Command.withDescription(Tools.click.description!)),
      fill.pipe(Command.withDescription(Tools.fill.description!)),
      press.pipe(Command.withDescription(Tools.press.description!)),
      select.pipe(Command.withDescription(Tools.select.description!)),
      scroll.pipe(Command.withDescription(Tools.scroll.description!)),
      next.pipe(Command.withDescription(Tools.next.description!)),
      awaitCommand.pipe(Command.withDescription(Tools.await.description!)),
      expect.pipe(Command.withDescription(Tools.expect.description!)),
      history.pipe(Command.withDescription(Tools.history.description!)),
      route.pipe(Command.withDescription(Tools.route.description!)),
      dialog.pipe(Command.withDescription("Register how the page handles dialogs.")),
      remove.pipe(Command.withDescription("Remove a route or dialog handler by its registration.")),
      page.pipe(Command.withDescription("Open or name pages in the session.")),
      tabs.pipe(Command.withDescription(Tools.tabs.description!)),
      control.pipe(Command.withDescription(Tools.control.description!)),
      release.pipe(Command.withDescription(Tools.release.description!)),
      evaluate,
      run.pipe(Command.withDescription("Run a TypeScript segment in the session.")),
      state.pipe(Command.withDescription("Save the session’s storage state.")),
      video.pipe(Command.withDescription("Record a page to a WebM file.")),
      exportCommand.pipe(Command.withDescription("Export the recorded session as a test.")),
      stop.pipe(Command.withDescription("Stop the session; optionally keep its directory."))
    ])
  )
}

/** A library error as a command fails with it: the toolkit's failure. A command's own failure stays as it is. */
export const failedWith = (error: unknown) =>
  error instanceof CommandFailed ? error : new CommandFailed(ToolkitImpl.toFailure(error))

/** The request's working directory, against which paths are resolved. */
class WorkingDirectory
  extends Context.Service<WorkingDirectory, string>()("@usestrider/browser/cli/WorkingDirectory")
{}

const resolvePath = Effect.fnUntraced(function*(path: string) {
  const paths = yield* Path.Path
  const cwd = yield* WorkingDirectory
  return paths.resolve(cwd, path)
})

/** A file of a page's in the session's artifacts: the page's name is any text, so what a file's name can't be is replaced. */
export const artifactName = (page: string, count: number, extension: string): string =>
  // A file's name has at most 255 bytes, and a character at most 4
  `${[...page.replace(/[/\\\p{Cc}]/gu, "-")].slice(0, 50).join("")}-${count}.${extension}`

/**
 * Starts recording a page, to the file given or a new one in the session's artifacts, and gives its path. Not a step
 * of an exported test, which a video changes nothing in.
 */
const startVideo = Effect.fnUntraced(function*(daemon: Daemon, name: string, given: Option.Option<string>) {
  const pages = yield* daemon.session.pages
  const found = pages.find((each) => each.name === name)
  if (found === undefined) {
    return yield* Effect.fail(
      new CommandFailed({
        error: "PageNotFound",
        message: `No page named ${name}; the pages are ${pages.map((each) => each.name).join(", ") || "none"}`
      })
    )
  }
  // Read again once the recording is listed: a release before that found nothing to end, and one after ends it
  const held = Effect.flatMap(
    daemon.session.pages,
    (pages) =>
      pages.some((each) => each.page.id === found.page.id) ? Effect.void : Effect.fail(
        new CommandFailed({
          error: "PageNotFound",
          message: `The session gave up ${name} before its recording started`
        })
      )
  )
  if (!daemon.videoAllowed) {
    return yield* Effect.fail(
      new CommandFailed({
        error: "NotPermitted",
        message: "The capture policy records no video; start the session with --allow-video to allow it"
      })
    )
  }
  const fs = yield* FileSystem.FileSystem
  const paths = yield* Path.Path
  const asked = Option.isSome(given)
    ? yield* resolvePath(given.value)
    : paths.join(daemon.paths.artifacts, artifactName(name, ++daemon.shots, "webm"))
  const directory = paths.dirname(asked)
  if (Option.isSome(given)) yield* fs.makeDirectory(directory, { recursive: true }).pipe(Effect.mapError(failedWith))
  // The file is replaced by its name, so its directory alone is resolved, not a link that is at the path
  const path = paths.join(yield* fs.realPath(directory).pipe(Effect.mapError(failedWith)), paths.basename(asked))
  yield* daemon.videos.start({
    name,
    page: found.page,
    path,
    record: Effect.map(
      held.pipe(Effect.andThen(found.page.capability(Capability.Video, { path }))),
      (recording) => recording.file
    )
  }).pipe(
    Effect.mapError((error) => {
      const failure = failedWith(error)
      const hint = failure.reason === "Unsupported" ? videoHint(daemon) : undefined
      return hint === undefined ? failure : new CommandFailed({
        error: failure.error,
        reason: failure.reason,
        message: `${failure.message}\n  hint: ${hint}`
      })
    })
  )
  return path
})

/** How to start a session that can record, when this one's browser can't. */
const videoHint = ({ browser, ffmpeg }: Daemon): string | undefined =>
  browser.backend === "bidi"
    ? "an attached Firefox writes videos on its own machine; a session started with --firefox records them"
    : browser.backend !== "firefox" && ffmpeg === undefined
    ? "start the session with --ffmpeg and the absolute path of ffmpeg to record videos"
    : undefined

/** Writes a file the user named, creating the directories on the way to it. */
const writeUserFile = Effect.fnUntraced(function*(path: string, text: string, options?: { readonly mode?: number }) {
  const fs = yield* FileSystem.FileSystem
  const paths = yield* Path.Path
  yield* fs.makeDirectory(paths.dirname(path), { recursive: true }).pipe(Effect.mapError(failedWith))
  yield* fs.writeFileString(path, text, options).pipe(Effect.mapError(failedWith))
})

/** Compare existing aliases too, before either destination can be overwritten. */
const sameDestination = Effect.fnUntraced(function*(left: string, right: string) {
  const fs = yield* FileSystem.FileSystem
  const paths = yield* Path.Path
  const canonical = (path: string): Effect.Effect<string, CommandFailed> =>
    fs.realPath(path).pipe(
      Effect.catch((error) =>
        error.reason._tag === "NotFound"
          ? fs.readLink(path).pipe(
            Effect.catch((error) =>
              error.reason._tag === "NotFound"
                ? Effect.succeed(undefined)
                : Effect.fail(failedWith(error))
            ),
            Effect.flatMap((target) =>
              target === undefined
                ? Effect.map(canonical(paths.dirname(path)), (parent) => paths.join(parent, paths.basename(path)))
                : canonical(paths.resolve(paths.dirname(path), target))
            )
          )
          : Effect.fail(failedWith(error))
      )
    )
  if ((yield* canonical(left)) === (yield* canonical(right))) return true
  if (
    !(yield* fs.exists(left).pipe(Effect.mapError(failedWith))) ||
    !(yield* fs.exists(right).pipe(Effect.mapError(failedWith)))
  ) return false
  const a = yield* fs.stat(left).pipe(Effect.mapError(failedWith))
  const b = yield* fs.stat(right).pipe(Effect.mapError(failedWith))
  return a.dev === b.dev && Option.isSome(a.ino) && Option.isSome(b.ino) && a.ino.value === b.ino.value
})

/** Both explicit credential writes share permissions and the advisory Git warning. */
const writeStateFile = Effect.fnUntraced(function*(path: string, text: string) {
  const fs = yield* FileSystem.FileSystem
  if (yield* fs.exists(path).pipe(Effect.mapError(failedWith))) {
    yield* fs.chmod(path, 0o600).pipe(Effect.mapError(failedWith))
  }
  yield* writeUserFile(path, text, { mode: 0o600 })
  if (yield* stateFileCouldBeCommitted(path)) {
    yield* Console.error(
      `Warning: ${path} contains plaintext credentials and Git could commit it. Save outside the work tree or ensure the file is untracked and ignored.`
    )
  }
})

/** Repository identity must come from the saved destination, not the daemon's launching Git command. */
const gitRepositoryEnvironment = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_CEILING_DIRECTORIES",
  "GIT_DISCOVERY_ACROSS_FILESYSTEM",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_PREFIX",
  "GIT_INTERNAL_SUPER_PREFIX",
  "GIT_GRAFT_FILE",
  "GIT_SHALLOW_FILE",
  "GIT_NAMESPACE",
  "GIT_NO_REPLACE_OBJECTS",
  "GIT_REPLACE_REF_BASE"
])

/** Checks a file after saving; Git inspection is advisory and must never prevent a save. */
export const stateFileCouldBeCommitted = Effect.fnUntraced(
  function*(path: string) {
    const fs = yield* FileSystem.FileSystem
    const paths = yield* Path.Path
    // Resolve symlinked directories and files to the destination Git would actually see.
    const real = yield* fs.realPath(path)
    const cwd = paths.dirname(real)
    // Keep HOME, XDG_CONFIG_HOME and Git configuration, including global ignore settings.
    const env = Object.fromEntries(
      Object.entries(Node.process.env).filter(([key]) => !gitRepositoryEnvironment.has(key))
    )
    const run = (args: ReadonlyArray<string>) =>
      Effect.scoped(Effect.gen(function*() {
        const child = yield* ChildProcess.make("git", args, {
          cwd,
          env,
          extendEnv: false,
          // Advisory reads have no pending writes to preserve; scope cleanup must not wait for SIGTERM cooperation.
          killSignal: "SIGKILL",
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore"
        })
        return yield* child.exitCode
      }))
    if ((yield* run(["rev-parse", "--show-toplevel"])) !== 0) return false
    // Without --no-index, tracked files are never considered ignored.
    return (yield* run(["check-ignore", "--quiet", "--", real])) === 1
  },
  Effect.timeoutOrElse({ duration: "5 seconds", orElse: () => Effect.succeed(false) }),
  Effect.orElseSucceed(() => false)
)

/** A `--site`'s host, with or without a scheme, or nothing if it names none. */
const siteHost = (site: string) =>
  Option.fromNullishOr(URL.parse(site.includes("://") ? site : `https://${site}`)).pipe(
    Option.map((url) => url.hostname.replace(/^\.+/, "")),
    Option.filter((host) => host !== "")
  )

/** A state's count of something, as `state save` says it. */
const counted = (count: number, what: string) => `${count} ${what}${count === 1 ? "" : "s"}`

/** The hosts a state holds, without those a domain listed covers, the first few of them. */
const stateHosts = (state: StorageState.StorageState) => {
  const hosts = new Set([
    ...state.cookies.map((cookie) => cookie.domain.replace(/^\./, "")),
    ...state.origins.map((origin) => new URL(origin.origin).hostname)
  ])
  const covering = [...hosts].filter((host) => ![...hosts].some((other) => host.endsWith(`.${other}`))).sort()
  return covering.length <= 5
    ? covering.join(", ")
    : `${covering.slice(0, 5).join(", ")}, and ${covering.length - 5} more`
}

/**
 * The storage state of the context the session's pages are in, or the named page's. A tab taken with control stays
 * in its browser's context, which holds that browser's every login: control lasts as long as the read, which takes
 * only what the held tabs' hosts are sent, and what `sites` adds, unless `all` asks for the whole context. The
 * session's own context is its own, and is read whole. Pages in several contexts, or an attached session with
 * nothing to read, are refused rather than saved as a state that looks whole.
 */
const exportState = Effect.fnUntraced(function*(
  daemon: Daemon,
  options: {
    readonly page?: string | undefined
    readonly all?: boolean | undefined
    readonly sites?: ReadonlyArray<string> | undefined
  } = {}
) {
  const refuse = (error: string, message: string) => Effect.fail(new Tools.ToolFailure({ error, message }))
  const { all = false, page, sites = [] } = options
  if (all && sites.length > 0) {
    return yield* refuse("InvalidInput", "--all saves the whole context, so --site has nothing to add; give one")
  }
  const added: Array<string> = []
  for (const site of sites) {
    const host = siteHost(site)
    if (Option.isNone(host)) {
      const preset = yield* Diagnostics.CurrentPreset
      return yield* refuse(
        "InvalidInput",
        `${Redaction.describeUrl(site, preset, "That value")} isn't a site, such as okta.com`
      )
    }
    added.push(host.value)
  }
  const pages = yield* daemon.session.pages
  const chosen = page === undefined ? pages : pages.filter((each) => each.name === page)
  if (page !== undefined && chosen.length === 0) {
    return yield* refuse(
      "PageNotFound",
      `No page named ${page}; the pages are ${pages.map((each) => each.name).join(", ") || "none"}`
    )
  }
  const contexts = new Map(chosen.map((each) => [each.page.context.id, each.page.context]))
  if (contexts.size > 1) {
    return yield* refuse(
      "InvalidInput",
      `The session's pages are in ${contexts.size} contexts, each with its own state; name one with -p: ${
        chosen.map((each) => each.name).join(", ")
      }`
    )
  }
  const [context] = contexts.values()
  const source = context ?? daemon.context
  const inspector = daemon.browser._tag === "Attach" && daemon.browser.backend === "webkit"
  const own = !inspector && source.id === daemon.context.id
  if (own && (all || sites.length > 0)) {
    return yield* refuse(
      "InvalidInput",
      "--all and --site choose from a browser's context, and this session holds no tab of one: its own context is saved whole. strider control takes a tab"
    )
  }
  const held = yield* Effect.forEach(chosen, (each) => each.page.url).pipe(Effect.mapError(ToolkitImpl.toFailure))
  const hosts = all
    ? undefined
    : [
      ...held.flatMap((url) => Option.toArray(Option.fromNullishOr(URL.parse(String(url))))).map((url) => url.hostname),
      ...added
    ]
  const state = yield* Effect.scoped(
    own
      ? daemon.context.exportStorageState
      : Effect.flatMap(
        source.control,
        (controlled) => {
          const { entry, runtime } = Handles.context(controlled)
          return StorageStates.exportState(runtime, controlled, entry, { hosts })
        }
      )
  ).pipe(Effect.mapError(ToolkitImpl.toFailure))
  const empty = state.cookies.length === 0 && state.origins.length === 0
  if (chosen.length === 0 && daemon.browser._tag === "Attach" && empty) {
    return yield* refuse(
      "InvalidInput",
      "This session holds no page, so it has no state to save; strider tabs lists the browser's, and strider control takes one"
    )
  }
  const unmatched = added.filter((host) =>
    !state.cookies.some((cookie) => StorageStates.related(cookie.domain, host)) &&
    !state.origins.some((origin) => StorageStates.related(new URL(origin.origin).hostname, host))
  )
  return {
    // The codec for saving, which writes each Redacted value in full
    text: yield* Schema.encodeEffect(StorageState.Json)(state).pipe(Effect.orDie),
    summary: `${counted(state.cookies.length, "cookie")} and ${counted(state.origins.length, "origin")}${
      empty ? "" : ` for ${stateHosts(state)}`
    }${unmatched.length === 0 ? "" : `, nothing for ${unmatched.join(", ")}`}`
  }
})

/** `strider run`: the file's default export, with `CurrentSession` and a scope of its own. */
const segment = Effect.fnUntraced(function*(daemon: Daemon, file: string, args: ReadonlyArray<string>, json: boolean) {
  const resolved = yield* resolvePath(file)
  return yield* presentResult(daemon, resolved, json, (status) =>
    executeSegment(daemon, resolved, args, (next) => {
      status.phase = next
    }))
})

/** Shared serialization, capture and typed failure presentation for run and eval. */
const presentResult = Effect.fnUntraced(function*<E, R>(
  daemon: Daemon,
  resolved: string,
  json: boolean,
  execute: (status: { phase: typeof SegmentResult.Failure.Type["phase"] }) => Effect.Effect<unknown, E, R>
) {
  const started = performance.now()
  const status: { phase: typeof SegmentResult.Failure.Type["phase"] } = { phase: "load" }
  const operation = yield* OperationImpl.start(resolved === "eval" ? "strider eval" : "strider run")
  const ran = yield* execute(status).pipe(
    Effect.provideService(Operation.Current, operation),
    Effect.flatMap((value) => {
      status.phase = "serialize"
      return Effect.map(SegmentResult.serialize(value, daemon.session, daemon.strictCapture), (result) => ({
        result,
        handle: Page.isPage(value)
      }))
    }),
    Effect.exit
  )
  const durationMs = Math.round(performance.now() - started)
  if (Exit.isFailure(ran)) {
    if (Cause.hasInterruptsOnly(ran.cause)) return yield* Effect.failCause(ran.cause)
    const error = Cause.squash(ran.cause)
    const failure = error instanceof CommandFailed ? error : error instanceof Serialization.Unserializable
      ? { error: "NotSerializable", message: `${error.path}: ${error.hint}` }
      : ToolkitImpl.toFailure(error ?? String(error))
    const detail = error as {
      readonly hint?: unknown
      readonly reason?: { readonly hint?: unknown }
      readonly operation?: unknown
    }
    const givenHint = detail?.hint ?? detail?.reason?.hint
    const hint = Option.isOption(givenHint) ? Option.getOrUndefined(givenHint) : givenHint
    const lastStep = operation.progress.at(-1)
    const step = typeof detail?.operation === "string" ?
      detail.operation :
      status.phase === "execute" && lastStep?.state !== "ok"
      ? lastStep?.step
      : undefined
    const result = daemon.session.conceal({
      file: resolved,
      error: failure.error,
      ...("reason" in failure && typeof failure.reason === "string" ? { reason: failure.reason } : {}),
      message: daemon.strictCapture
        ? `${resolved === "eval" ? "Evaluation" : "Segment"} failed; details masked by capture strict`
        : failure.message,
      ...(typeof hint === "string" ? { hint: daemon.strictCapture ? "•••" : hint } : {}),
      phase: status.phase,
      ...(step === undefined ? {} : { step }),
      durationMs
    })
    return yield* Effect.fail(
      new CommandFailed({
        ...result,
        output: json ?
          yield* Schema.encodeEffect(Schema.fromJsonString(SegmentResult.Failure))(result).pipe(Effect.orDie) :
          `${result.error}${result.reason === undefined ? "" : `{${result.reason}}`}: ${result.message}${
            result.hint === undefined || result.message.includes(result.hint) ? "" : `\n  hint: ${result.hint}`
          }\n  ${result.file}: ${result.phase}${step === undefined ? "" : ` at ${result.step}`}${
            result.phase === "execute" || result.phase === "serialize" ? "; earlier steps remain done" : ""
          }`
      })
    )
  }
  const result = { file: daemon.session.conceal(resolved), ...ran.value.result, durationMs }
  yield* Console.log(
    json
      ? yield* Schema.encodeEffect(Schema.fromJsonString(SegmentResult.Result))(result).pipe(Effect.orDie)
      : `ran ${result.file} → ${SegmentResult.preview(result.value, ran.value.handle)}`
  )
})

const segmentArguments = Effect.fnUntraced(function*(given: ReadonlyArray<string>) {
  const fs = yield* FileSystem.FileSystem
  const args = new Map<string, unknown>()
  for (const argument of given) {
    const equals = argument.indexOf("=")
    if (equals < 1) {
      return yield* Effect.fail(
        new CommandFailed({ error: "InvalidInput", message: "--arg expects key=value or key=@file.json" })
      )
    }
    const key = argument.slice(0, equals)
    if (args.has(key)) {
      return yield* Effect.fail(
        new CommandFailed({ error: "InvalidInput", message: `--arg ${key} was given more than once` })
      )
    }
    const value = argument.slice(equals + 1)
    if (value.startsWith("@@")) args.set(key, value.slice(1))
    else if (value.startsWith("@")) {
      const file = yield* resolvePath(value.slice(1))
      const text = yield* fs.readFileString(file).pipe(
        Effect.mapError((error) =>
          new CommandFailed({ error: "InvalidInput", message: `--arg ${key}: ${error.message}` })
        )
      )
      args.set(
        key,
        yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))(text).pipe(
          Effect.mapError((error) =>
            new CommandFailed({ error: "InvalidInput", message: `--arg ${key}: ${file}: ${error.message}` })
          )
        )
      )
    } else args.set(key, value)
  }
  return Object.fromEntries(args)
})

const executeSegment = Effect.fnUntraced(function*(
  daemon: Daemon,
  resolved: string,
  args: ReadonlyArray<string>,
  phase: (phase: "arguments" | "execute") => void
) {
  const paths = yield* Path.Path
  const url = yield* paths.toFileUrl(resolved).pipe(Effect.mapError(failedWith))
  // A query of its own, so an edited file is imported again
  const module = (yield* Effect.tryPromise({
    try: () => import(`${url.href}?run=${Date.now()}`),
    catch: (error) =>
      new CommandFailed({ error: "SegmentFailed", message: `${resolved} didn't load: ${String(error)}` })
  })) as { readonly default?: unknown }
  if (!Segment.isSegment(module.default)) {
    return yield* Effect.fail(
      new CommandFailed({
        error: "InvalidInput",
        message: `${resolved} must default-export Segment.make(schema, args => effect) from @usestrider/browser/cli`
      })
    )
  }
  const current: CurrentSession.CurrentSession = {
    context: daemon.context,
    page: (name) =>
      daemon.session.keptPage(name).pipe(
        Effect.mapError((failure) => new CurrentSession.PageNotFound({ name, hint: failure.message }))
      ),
    // The page's ownership moves to the session's scope, which then closes it
    keep: Effect.fnUntraced(function*(page: Page.Page, name?: CurrentSession.PageName | string) {
      const named = yield* daemon.session.name(page, name).pipe(
        Effect.mapError((failure) => new CurrentSession.NameTaken({ name: name ?? "", hint: failure.message }))
      )
      yield* Handles.page(page).runtime.model.transfer(page.id, daemon.scope)
      daemon.videos.renamed(page.id, named)
      return CurrentSession.PageName.make(named)
    })
  }
  const segment = module.default
  return yield* Effect.scoped(
    (Effect.gen(function*() {
      phase("arguments")
      const input = yield* segmentArguments(args)
      const decoded = yield* Schema.decodeUnknownEffect(segment.schema, { onExcessProperty: "error" })(input).pipe(
        Effect.mapError((error) => new CommandFailed({ error: "InvalidInput", message: error.message }))
      )
      phase("execute")
      return yield* segment.run(decoded)
    }) as Effect.Effect<
      unknown,
      unknown,
      CurrentSession.CurrentSession | Scope.Scope | FileSystem.FileSystem | Path.Path | WorkingDirectory
    >).pipe(
      Effect.provideService(CurrentSession.CurrentSession, current)
    )
  )
})

// ── Serving ──

/** The call whose response must stay connected while stop finishes cleanup. */
class CurrentRequest extends Context.Service<CurrentRequest, Request>()("@usestrider/browser/cli/CurrentRequest") {}

interface Request {
  readonly client: number
  readonly id: string
}

/** A Console that sends what a command prints over its call. */
const capture = (send: (line: Protocol.Output) => void): Console.Console => {
  const text = (args: ReadonlyArray<unknown>) =>
    args.map((each) => typeof each === "string" ? each : String(each)).join(" ")
  const out = (...args: ReadonlyArray<unknown>) => send({ _tag: "Out", text: text(args) })
  const err = (...args: ReadonlyArray<unknown>) => send({ _tag: "Err", text: text(args) })
  const nothing = () => {}
  return {
    assert: nothing,
    clear: nothing,
    count: nothing,
    countReset: nothing,
    debug: err,
    dir: out,
    dirxml: out,
    error: err,
    group: nothing,
    groupCollapsed: nothing,
    groupEnd: nothing,
    info: out,
    log: out,
    table: out,
    time: nothing,
    timeEnd: nothing,
    timeLog: nothing,
    trace: err,
    warn: err
  }
}

/**
 * A command's exit code, from how it ended, and what to print about it: a failed command's tag and message, with
 * its module's code; effect/cli's own errors, which it printed, 2; an interruption 130; a defect 1.
 */
export const exitOf = (exit: Exit.Exit<unknown, unknown>): { readonly code: number; readonly message?: string } => {
  if (Exit.isSuccess(exit)) return { code: 0 }
  const error = Cause.findErrorOption(exit.cause)
  if (Option.isSome(error)) {
    return error.value instanceof CommandFailed
      ? { code: error.value.code, message: error.value.output ?? `${error.value.error}: ${error.value.message}` }
      : { code: Session.exitCodes.CliError! }
  }
  return Cause.hasInterruptsOnly(exit.cause)
    ? { code: 130, message: "interrupted; the session goes on" }
    : { code: 1, message: `the command died: ${Cause.pretty(exit.cause)}` }
}

/**
 * A tool called as a model calls it, for strider mcp: its parameters, encoded, decoded by its Schema, and its result
 * encoded by its Schema, or its failure.
 */
const callAsModel = Effect.fnUntraced(function*<K extends Tools.ToolName>(
  daemon: Daemon,
  tool: K,
  encoded: unknown,
  touch: () => void
) {
  const params = yield* Schema.decodeUnknownEffect(Tools.schemas[tool].parametersSchema)(encoded).pipe(
    Effect.mapError((error) => new Tools.ToolFailure({ error: "InvalidInput", message: error.message }))
  )
  const call = Tools.call(tool, params)
  return yield* recording(
    daemon,
    actions.has(tool) ? "action" : undefined,
    (running, pageId, taken) =>
      Effect.gen(function*() {
        touch()
        const target = targetOf(daemon, call)
        const success = yield* callTool(daemon, call)
        record(daemon, call, success.outcome, target, running, pageId, taken())
        return yield* Schema.encodeEffect(Tools.schemas[tool].successSchema)(success).pipe(Effect.orDie)
      }).pipe(Effect.ensuring(Effect.sync(touch))),
    pageOf(call)
  )
})

/** The session's calls: its commands, its tools as a model calls them, what it is, and its state. */
const handlers = (daemon: Daemon, tree: ReturnType<typeof commands>, version: string, touch: () => void) =>
  Protocol.Rpcs.of({
    Command: ({ argv, cwd }, { client, requestId }) =>
      Stream.callback<Protocol.Output, Protocol.CommandExit, Command.Environment>((queue) =>
        Effect.gen(function*() {
          touch()
          const send = (line: Protocol.Output) => void Queue.offerUnsafe(queue, line)
          const exit = yield* Command.runWith(tree, { version })(argv).pipe(
            Effect.provideService(Console.Console, capture(send)),
            Effect.provideService(WorkingDirectory, cwd),
            Effect.provideService(CurrentRequest, { client: client.id, id: String(requestId) }),
            Effect.exit
          )
          const { code, message } = exitOf(exit)
          if (message !== undefined) send({ _tag: "Err", text: message })
          if (code !== 0) return yield* new Protocol.CommandExit({ code })
          yield* Queue.end(queue)
        }).pipe(Effect.ensuring(Effect.sync(touch)))
      ),
    Tool: ({ params, tool }) => callAsModel(daemon, tool, params, touch),
    Info: () =>
      Effect.map(daemon.session.pages, (pages) => ({
        name: daemon.name,
        browser: daemon.browser._tag === "Launch" ? daemon.browser.backend : `attached ${daemon.browser.backend}`,
        pages: pages.map((each) => each.name),
        idle: Math.round((performance.now() - daemon.lastActivity()) / 1000),
        idleTimeout: daemon.idleTimeout,
        owner: daemon.owner ?? null,
        dir: daemon.paths.dir
      })),
    State: () => Effect.map(exportState(daemon), (saved) => saved.text)
  })

/**
 * Tracks stop responses and disconnected clients so shutdown can release the transport after cleanup.
 */
const protocolTelling = (written: (request: Request) => void, disconnected: (client: number) => void) =>
  Layer.effect(RpcServer.Protocol)(Effect.gen(function*() {
    const protocol = yield* RpcServer.makeProtocolSocketServer
    const disconnects = yield* Queue.make<number>()
    yield* Effect.gen(function*() {
      while (true) {
        const client = yield* Queue.take(protocol.disconnects)
        disconnected(client)
        yield* Queue.offer(disconnects, client)
      }
    }).pipe(Effect.forkScoped)
    return RpcServer.Protocol.of({
      ...protocol,
      disconnects,
      send: (client, response, transferables) =>
        Effect.tap(protocol.send(client, response, transferables), () =>
          Effect.sync(() => {
            if (response._tag === "Exit") written({ client, id: String(response.requestId) })
          }))
    })
  }))

// ── Starting ──

/**
 * A WebDriver BiDi endpoint as the session connects to it: Firefox's remote agent answers at `/session`, which an
 * endpoint with no path leaves out, so it's added, as `Firefox.layerConnect` adds it; any other is taken as given.
 * One it's added to comes with the endpoint supplied, from which `export test` decides whether the file can hold it.
 */
const bidiEndpoint = (endpoint: string): { readonly endpoint: string; readonly supplied?: string } => {
  const url = URL.parse(endpoint)
  return url !== null && /^wss?:$/.test(url.protocol) && (url.pathname === "" || url.pathname === "/")
    ? { endpoint: EndpointUrl.under(url, "session").href, supplied: endpoint }
    : { endpoint }
}

/** What a launched session adds to its browser's command line and window: only what the flags gave. */
const launchOf = (flags: {
  readonly browserArgs: ReadonlyArray<string>
  readonly headed: boolean
}): { readonly args?: ReadonlyArray<string>; readonly headless?: false } => ({
  ...(flags.browserArgs.length > 0 ? { args: flags.browserArgs } : {}),
  ...(flags.headed ? { headless: false } as const : {})
})

/**
 * The endpoint `--attach-env` names, from the environment the command ran in, where an empty variable counts as unset.
 * The failure names the variable, unless it couldn't be a variable's name: that may be the endpoint itself, given in
 * its place.
 */
const endpointIn = (variable: string) =>
  Config.Redacted(variable).pipe(
    Effect.map(Redacted.value),
    Effect.mapError(() =>
      new CommandFailed({
        error: "InvalidInput",
        message: /^[a-z_]\w*$/i.test(variable)
          ? `--attach-env ${variable}: ${variable} isn't set, or is empty`
          : "--attach-env takes the name of an environment variable that holds the endpoint, and no variable has the name it was given; --attach takes the endpoint itself"
      })
    )
  )

/**
 * The browser of an endpoint, its backend read from the endpoint: HTTP is detected with a request, and a WebSocket is
 * Chromium's when its path says so, and WebDriver BiDi's otherwise. The browser keeps the variable the endpoint came
 * from, if it came from one, which is named wherever the endpoint would be shown.
 */
const attachedTo = Effect.fnUntraced(function*(endpoint: string, variable?: string) {
  const source = variable === undefined ? {} : { variable }
  if (/^https?:/.test(endpoint)) {
    const { browser, connectionEndpoint } = yield* Attach.detect(endpoint).pipe(
      Effect.provide(ProxyHttpClient.layer),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.provideService(EndpointSource.Variable, variable),
      Effect.mapError((error) => new CommandFailed({ error: "InvalidInput", message: error.message }))
    )
    return { browser: { ...browser, ...source }, connectionEndpoint }
  }
  const browser = /\/devtools\//.test(endpoint)
    ? { _tag: "Attach", backend: "chromium", endpoint, ...source } as const
    : { _tag: "Attach", backend: "bidi", ...bidiEndpoint(endpoint), ...source } as const
  return { browser, connectionEndpoint: undefined }
})

/** The browser a start names: exactly one. */
export const browserOf = Effect.fnUntraced(function*(flags: {
  readonly chromium: Option.Option<string>
  readonly firefox: Option.Option<string>
  readonly webkit: Option.Option<string>
  readonly attach: Option.Option<string>
  readonly attachEnv: Option.Option<string>
  readonly browserArgs: ReadonlyArray<string>
  readonly headed: boolean
}) {
  const launch = launchOf(flags)
  const given = [
    ...Option.toArray(
      Option.map(
        flags.chromium,
        (path) => ({ _tag: "Launch", backend: "chromium", executablePath: path, ...launch }) as const
      )
    ),
    ...Option.toArray(
      Option.map(
        flags.firefox,
        (path) => ({ _tag: "Launch", backend: "firefox", executablePath: path, ...launch }) as const
      )
    ),
    ...Option.toArray(
      Option.map(
        flags.webkit,
        (path) => ({ _tag: "Launch", backend: "webkit", executablePath: path, ...launch }) as const
      )
    ),
    ...Option.toArray(Option.map(flags.attach, (endpoint) => ({ _tag: "Attach", endpoint }) as const)),
    ...Option.toArray(Option.map(flags.attachEnv, (variable) => ({ _tag: "AttachEnv", variable }) as const))
  ]
  if (given.length !== 1) {
    return yield* Effect.fail(
      new CommandFailed({
        error: "InvalidInput",
        message:
          "A session names its browser: exactly one of --chromium, --firefox, or --webkit with an absolute path, --attach with an endpoint, or --attach-env with the variable that holds one; strider browsers lists the paths"
      })
    )
  }
  const named = given[0]!
  if (named._tag === "Launch") return { browser: named, connectionEndpoint: undefined }
  if (flags.browserArgs.length > 0 || flags.headed) {
    // An attached browser is already running, with the command line and window it was started with
    return yield* Effect.fail(
      new CommandFailed({
        error: "InvalidInput",
        message:
          "--browser-arg and --headed set how a session launches its browser; --attach and --attach-env connect to one already running, so start that browser with them instead"
      })
    )
  }
  if (named._tag === "Attach") return yield* attachedTo(named.endpoint)
  return yield* attachedTo(yield* endpointIn(named.variable), named.variable)
})

/** The executable `--ffmpeg` names, checked now rather than at the first frame a page paints. */
const ffmpegOf = Effect.fnUntraced(function*(given: Option.Option<string>) {
  if (Option.isNone(given)) return undefined
  const fs = yield* FileSystem.FileSystem
  const paths = yield* Path.Path
  const refuse = (problem: string) =>
    Effect.fail(new CommandFailed({ error: "InvalidInput", message: `--ffmpeg ${given.value} ${problem}` }))
  if (!paths.isAbsolute(given.value)) return yield* refuse("isn't an absolute path")
  const type = yield* fs.stat(given.value).pipe(Effect.map((info) => info.type), Effect.orElseSucceed(() => undefined))
  if (type !== "File") return yield* refuse("isn't a file")
  return given.value
})

/** How long stock WebKit's video waits after each picture; it has no frames of its own to record. */
const webkitVideoInterval = "100 millis"

const layerOf = (
  browser: ExportTest.Browser,
  explicitUserDataDir: string | undefined,
  profileDirectory: string,
  connectionEndpoint: string | undefined,
  ffmpeg: string | undefined,
  artifacts: string
): Layer.Layer<
  Browser.Browser,
  Browser.BrowserError | UserContext.UserContextError | Deadline.Timeout,
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | Socket.WebSocketConstructor
  | SocketConnector.SocketConnector
> => {
  // Chromium and WebKit read the writer as they're built, and WebKit records only when told how often to look
  const written = <A, E, R>(layer: Layer.Layer<A, E, R>) =>
    ffmpeg === undefined ? layer : layer.pipe(Layer.provide(VideoWriter.layerFfmpeg({ path: ffmpeg })))
  const polled = ffmpeg === undefined ? {} : { video: { polled: webkitVideoInterval, directory: artifacts } } as const
  if (browser._tag === "Attach") {
    return browser.backend === "chromium"
      ? written(Chromium.layerConnect(connectionEndpoint ?? browser.endpoint))
      : browser.backend === "webkit"
      ? written(WebKit.layerAttach(browser.endpoint, polled))
      : Bidi.layerConnect(browser.endpoint)
  }
  const common = {
    executablePath: browser.executablePath,
    ...(browser.args === undefined ? {} : { args: browser.args }),
    ...(browser.headless === undefined ? {} : { headless: browser.headless })
  }
  switch (browser.backend) {
    case "chromium":
      // The session keeps Chromium's first tab, which `tabs` lists, unless its arguments remove the window
      return written(
        Chromium.layer({
          ...common,
          userDataDir: explicitUserDataDir ?? profileDirectory,
          startupWindow: !ChromiumLauncher.removesStartupWindow(browser.args)
        })
      )
    case "firefox":
      return Firefox.layer({ ...common, userDataDir: explicitUserDataDir ?? profileDirectory })
    case "webkit":
      return written(
        WebKit.layer({
          ...common,
          ...(explicitUserDataDir === undefined
            ? { temporaryDirectory: profileDirectory }
            : { userDataDir: explicitUserDataDir }),
          ...polled
        })
      )
  }
}

/** An argument as the ready line shows it: quoted when it is empty or has spaces, so each one reads apart. */
const shownArg = (arg: string) => arg === "" || /\s|"/.test(arg) ? JSON.stringify(arg) : arg

/** What the session's ready line says of how its browser was launched: headed, and the arguments it added. */
export const launchSpec = (browser: ExportTest.Browser): string =>
  browser._tag === "Launch"
    ? `${browser.headless === false ? " · headed" : ""}${
      browser.args === undefined ? "" : ` · browser args ${browser.args.map(shownArg).join(" ")}`
    }`
    : ""

/** The state of a running session, for `--fork`. */
const forked = (rootDir: string, name: string) =>
  Effect.scoped(Effect.flatMap(Client.session(rootDir, name), (client) => client.State())).pipe(
    Effect.mapError((error) =>
      new CommandFailed({
        error: "InvalidInput",
        message: error instanceof Tools.ToolFailure
          ? `${name} couldn't export its state: ${error.message}`
          : `No session named ${name} to fork: ${error.message}`
      })
    )
  )

const decodeState = (text: string, from: string) =>
  Schema.decodeEffect(StorageState.Json)(text.trim()).pipe(
    Effect.mapError((error) =>
      new CommandFailed({ error: "InvalidInput", message: `${from} isn't a saved state: ${error.message}` })
    )
  )

/** The capture policies `--capture` names, `CapturePolicy`'s presets. */
const captures = ["local", "strict"] as const

/** Launch and lifetime flags shared with MCP help. */
export const startFlags = {
  name: Flag.String("name").pipe(Flag.withDescription("The session's name: lowercase letters, digits, and dashes")),
  chromium: Flag.String("chromium").pipe(
    Flag.withDescription(
      "Launch Chromium from this executable path; choose exactly one browser, --attach, or --attach-env"
    ),
    Flag.optional
  ),
  firefox: Flag.String("firefox").pipe(
    Flag.withDescription(
      "Launch Firefox from this executable path; choose exactly one browser, --attach, or --attach-env"
    ),
    Flag.optional
  ),
  webkit: Flag.String("webkit").pipe(
    Flag.withDescription(
      "Launch stock WebKit from this MiniBrowser executable path; choose exactly one browser, --attach, or --attach-env"
    ),
    Flag.optional
  ),
  attach: Flag.String("attach").pipe(
    Flag.withDescription(
      "Attach to the browser at this endpoint instead of launching one; other users can read it in this command's arguments, so give one with credentials through --attach-env"
    ),
    Flag.optional
  ),
  attachEnv: Flag.String("attach-env").pipe(
    Flag.withDescription(
      "Attach to the browser at the endpoint this environment variable holds, which keeps its credentials off the command line; give the variable's name"
    ),
    Flag.optional
  ),
  userDataDir: Flag.String("user-data-dir").pipe(
    Flag.withDescription("Use this profile directory; it is kept when the session stops (unsupported on stock WebKit)"),
    Flag.optional
  ),
  state: Flag.String("state").pipe(
    Flag.withDescription("Load initial storage state from this file; cannot be combined with --fork"),
    Flag.optional
  ),
  fork: Flag.String("fork").pipe(
    Flag.withDescription("Copy initial storage state from this running session; cannot be combined with --state"),
    Flag.optional
  ),
  viewport: Flag.String("viewport").pipe(
    Flag.withDescription("Viewport WIDTHxHEIGHT in positive integer CSS pixels for new pages"),
    Flag.optional
  ),
  idle: Flag.String("idle").pipe(
    Flag.withDescription("Stop after this duration without commands (default: 1 hour)"),
    Flag.withDefault("1 hour")
  ),
  browserArgs: Flag.String("browser-arg").pipe(
    Flag.withDescription(
      "Add this argument to the launched browser's command line, as --browser-arg=--accept-lang=fr; repeat for more, in order"
    ),
    Flag.atLeast(0)
  ),
  headed: Flag.Boolean("headed").pipe(
    Flag.withDescription("Show the launched browser's window instead of running it headless; WebKit always shows one"),
    Flag.withDefault(false)
  ),
  ownerPid: Flag.Int("owner-pid").pipe(Flag.withDescription("Stop when this process exits"), Flag.optional),
  secret: Flag.KeyValuePair("secret").pipe(
    Flag.withDescription("Bind a secret name to an environment variable, as name=VARIABLE; repeat for more secrets"),
    Flag.withDefault({})
  ),
  capture: Flag.Literals("capture", captures).pipe(
    Flag.withDescription(
      "What snapshots, screenshots, and digests may hold: local allows everything, for pages you trust; strict denies screenshots and video, masks fields' text, and leaves console text out (default: local)"
    ),
    Flag.withDefault("local")
  ),
  ffmpeg: Flag.String("ffmpeg").pipe(
    Flag.withDescription(
      "Write video start's files with the ffmpeg at this absolute path, which Chromium and WebKit need; WebKit's are pictures taken 100 ms apart. A launched Firefox writes its own"
    ),
    Flag.optional
  ),
  allowVideo: Flag.Boolean("allow-video").pipe(
    Flag.withDescription("Let video start record under --capture strict; local capture already does"),
    Flag.withDefault(false)
  )
}

/** `strider start`, run in the daemon: the session, from its start to its end. */
export const start = Command.make(
  "start",
  startFlags,
  (flags) =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const process = Node.process
      yield* Session.validateName(flags.name).pipe(
        Effect.mapError((error) => new CommandFailed({ error: "InvalidInput", message: error.message }))
      )
      if (Option.isSome(flags.fork)) {
        yield* Session.validateName(flags.fork.value).pipe(
          Effect.mapError((error) => new CommandFailed({ error: "InvalidInput", message: error.message }))
        )
      }
      const viewport = Option.isSome(flags.viewport) ? yield* parseViewport(flags.viewport.value) : undefined
      const { browser, connectionEndpoint } = yield* browserOf(flags)
      const ffmpeg = yield* ffmpegOf(flags.ffmpeg)
      // What Duration.fromInput reads, as a Schema decodes it from text
      const parsed = Schema.decodeUnknownOption(Schema.DurationFromString)(flags.idle)
      if (Option.isNone(parsed)) {
        return yield* Effect.fail(
          new CommandFailed({
            error: "InvalidInput",
            message: `--idle ${flags.idle} isn't a duration, such as "30 minutes"`
          })
        )
      }
      const idle = parsed.value
      const version = yield* Session.version
      const os = yield* Effect.promise(() => Node.os())
      const selectedRoot = yield* Effect.try({
        try: () => Session.root(process.env, os.tmpdir()),
        catch: Session.failure
      }).pipe(Effect.mapError(failedWith))
      const rootDir = (yield* Session.validateRoot(selectedRoot, true).pipe(Effect.mapError(failedWith)))!
      const paths = Session.paths(rootDir, flags.name)
      // The directory is the session's claim: taken when it exists
      if (yield* fs.exists(paths.dir).pipe(Effect.orElseSucceed(() => false))) {
        yield* Session.validateRoot(paths.dir).pipe(Effect.mapError(failedWith))
        // Its lock names the daemon holding it, which a process reusing its id isn't
        const running = Option.isSome(yield* Session.holder(fs, paths.dir))
        return yield* Effect.fail(
          new CommandFailed({
            error: "InvalidInput",
            message: running
              ? `A session named ${flags.name} is running; strider stop -s ${flags.name} ends it`
              : `A session named ${flags.name} ended without cleaning up, and its directory remains at ${paths.dir}; strider prune ${flags.name} removes it`
          })
        )
      }
      // Secrets are read from this environment, which the command's shell gave it
      const secrets: Record<string, Redacted.Redacted<string>> = {}
      for (const [name, variable] of Object.entries(flags.secret)) {
        secrets[name] = yield* Config.Redacted(variable).pipe(
          Effect.mapError(() =>
            new CommandFailed({ error: "InvalidInput", message: `--secret ${name}=${variable}: ${variable} isn't set` })
          )
        )
      }
      const stateFile = flags.state
      const forkOf = flags.fork
      const initial = Option.isSome(stateFile)
        ? Option.some(
          yield* Effect.flatMap(
            fs.readFileString(stateFile.value).pipe(Effect.mapError(failedWith)),
            (text) => decodeState(text, stateFile.value)
          )
        )
        : Option.isSome(forkOf)
        ? Option.some(yield* Effect.flatMap(forked(rootDir, forkOf.value), (text) => decodeState(text, forkOf.value)))
        : Option.none<StorageState.StorageState>()
      yield* fs.makeDirectory(paths.dir, { mode: 0o700 }).pipe(Effect.mapError(failedWith))
      let keep = false
      let directoryReleased = false
      yield* Effect.addFinalizer(() =>
        directoryReleased ? Effect.void : keep
          // The socket may be gone with its server already, which leaves the lock to remove still
          ? Effect.forEach([paths.socket, paths.lock], (path) => fs.remove(path).pipe(Effect.ignore), { discard: true })
          : fs.remove(paths.dir, { recursive: true }).pipe(Effect.ignore)
      )
      yield* fs.writeFileString(paths.lock, Schema.encodeSync(Session.Lock)(Session.self())).pipe(
        Effect.mapError(failedWith)
      )
      // What the daemon logs goes to the session's log, as it has no output of its own
      const log = yield* Logger.toFile(Logger.formatSimple, paths.log).pipe(Effect.mapError(failedWith))
      keep = yield* serve(flags, {
        browser,
        connectionEndpoint,
        ffmpeg,
        idle,
        paths,
        initial,
        stateFile,
        forkOf,
        secrets,
        version,
        viewport,
        released: () => {
          directoryReleased = true
        },
        retain: (value) => {
          keep = value
        }
      }).pipe(
        Effect.provide(Logger.layer([log]))
      )
    }).pipe(Effect.scoped)
).pipe(Command.withDescription("Start a named browser session"))

/** What `start` found before the session's browser: where the session lives, its browser, and how it starts. */
interface Prepared {
  readonly released: () => void
  readonly retain: (keep: boolean) => void
  readonly viewport: Viewport | undefined
  readonly browser: ExportTest.Browser
  /** The probed socket for this startup only; a replay connects to the endpoint `browser` holds. */
  readonly connectionEndpoint: string | undefined
  readonly ffmpeg: string | undefined
  readonly idle: Duration.Duration
  readonly paths: ReturnType<typeof Session.paths>
  readonly initial: Option.Option<StorageState.StorageState>
  readonly stateFile: Option.Option<string>
  readonly forkOf: Option.Option<string>
  readonly secrets: Readonly<Record<string, Redacted.Redacted<string>>>
  readonly version: string
}

/** The session: its browser, context and toolkit, served until it stops; whether to keep its directory then. */
const serve = Effect.fnUntraced(
  function*(flags: Command.Command.Config.Infer<typeof startFlags>, prepared: Prepared) {
    const fs = yield* FileSystem.FileSystem
    const process = Node.process
    const { browser, connectionEndpoint, ffmpeg, forkOf, idle, initial, paths, secrets, stateFile, version, viewport } =
      prepared
    for (const dir of [paths.downloads, paths.artifacts]) {
      yield* fs.makeDirectory(dir).pipe(Effect.mapError(failedWith))
    }
    // The session's own profile directory, made here: Chromium and Firefox use it as userDataDir, and WebKit uses
    // it as temporaryDirectory when --user-data-dir is omitted
    if (Option.isNone(flags.userDataDir)) yield* fs.makeDirectory(paths.profile).pipe(Effect.mapError(failedWith))
    const realDir = yield* fs.realPath(paths.dir).pipe(Effect.mapError(failedWith))
    const explicitUserDataDir = Option.getOrUndefined(flags.userDataDir)
    const forkState = Option.isSome(forkOf) && Option.isNone(stateFile) && Option.isSome(initial)
      ? yield* Schema.encodeEffect(StorageState.Json)(initial.value).pipe(Effect.orDie)
      : undefined
    // What the session launches and makes is in the CLI's ledger, which strider prune reads if it dies
    const os = yield* Effect.promise(() => Node.os())
    // The browser's scope closes apart from, and after, the one holding what the session made in it, so a browser that
    // stops answering can be ended without waiting for that. Forked first, it is also closed last if the start fails
    const browserScope = yield* Scope.fork(yield* Effect.scope)
    const scope = yield* Scope.fork(yield* Effect.scope)
    const ledger = yield* Layer.buildWithScope(
      Ledger.layer(Session.ledgerRoot(process.env, os.homedir())),
      browserScope
    )
    const services = yield* Layer.buildWithScope(
      layerOf(browser, explicitUserDataDir, paths.profile, connectionEndpoint, ffmpeg, paths.artifacts),
      browserScope
    ).pipe(
      Effect.provideContext(ledger),
      Effect.provideService(EndpointSource.Variable, browser._tag === "Attach" ? browser.variable : undefined),
      Effect.mapError(failedWith)
    )
    const instance = Context.get(services, Browser.Browser)
    // The context takes the backend's own focus, as the exported test's does: emulated on Chromium, which opens its
    // pages as tabs that keep rendering behind one another; the system's on Firefox, which opens them as windows,
    // and on stock WebKit, whose emulation holds only where no window manager takes focus (QUIRKS.md, Q19 and Q71)
    const focus = browser.backend === "chromium" ? "emulated" : "system"
    const capabilities = yield* instance.capabilities
    const reportsDownloads = capabilities.entries.every((entry) =>
      entry.name !== "downloads" || entry.status !== "unsupported"
    )
    const inspector = browser._tag === "Attach" && browser.backend === "webkit"
    if (inspector && (Option.isSome(initial) || viewport !== undefined)) {
      return yield* Effect.fail(
        new CommandFailed({
          error: "InvalidInput",
          message:
            "An attached WebKit inspector uses its existing default context; --state, --fork, and --viewport require a browser that can create contexts"
        })
      )
    }
    const context = yield* (inspector ? instance.defaultContext.control : instance.newContext({
      ...Option.match(initial, { onNone: () => ({}), onSome: (storageState) => ({ storageState }) }),
      ...(viewport === undefined ? {} : { emulation: { viewport } }),
      // The session's own directory, which strider stop --keep keeps
      downloads: reportsDownloads ? { directory: paths.downloads } : undefined
    })).pipe(Scope.provide(scope), Effect.mapError(failedWith))
    const recorder = Recorder.make()
    const session = yield* ToolkitImpl.makeSession({
      context,
      secrets,
      capture: flags.capture === "strict" ? CapturePolicy.strict : CapturePolicy.local,
      // The inspector shares the default context; its tabs still require explicit control.
      discoverContextPages: !inspector,
      // The session can take the browser's own tabs with control
      browser: instance,
      // A page no command opened, for the exported test to declare
      seen: (seen) =>
        seen._tag === "Listed"
          ? recorder.listed({ id: seen.page.id, name: seen.name, index: seen.index })
          : recorder.popup({ id: seen.page.id, name: seen.name, opener: seen.opener.id, openerName: seen.openerName })
    }).pipe(Scope.provide(scope))
    const stopped = yield* Deferred.make<boolean>()
    const cleaned = yield* Deferred.make<Stopped, CommandFailed>()
    const answered = yield* Queue.make<void>()
    const pending = new Map<string, Request>()
    const key = (request: Request) => `${request.client}:${request.id}`
    // All stop callers share cleanup; the first caller chooses directory retention.
    let stopping = false
    let last = performance.now()
    const daemon: Daemon = {
      name: flags.name,
      strictCapture: flags.capture === "strict",
      videoAllowed: flags.capture !== "strict" || flags.allowVideo,
      ffmpeg,
      videos: Videos.make(scope),
      realDir,
      viewport,
      viewports: new Map(),
      paths,
      browser,
      secretVariables: flags.secret,
      state: Option.getOrUndefined(Option.map(stateFile, (file) => file)),
      // --state wins over --fork, as the context above was made
      fork: Option.isSome(stateFile) ? undefined : Option.getOrUndefined(forkOf),
      forkState,
      userDataDir: Option.getOrUndefined(flags.userDataDir),
      context,
      session,
      scope,
      recorder,
      shots: 0,
      stop: (keepIt, request) =>
        Effect.suspend(() => {
          pending.set(key(request), request)
          if (!stopping) {
            stopping = true
            Deferred.doneUnsafe(stopped, Exit.succeed(keepIt))
          }
          return Deferred.await(cleaned)
        }),
      lastActivity: () => last,
      idleTimeout: flags.idle.replace(/\s+/g, " "),
      owner: Option.getOrUndefined(flags.ownerPid)
    }
    const touch = () => void (last = performance.now())
    const written = (request: Request) => {
      if (pending.delete(key(request))) Queue.offerUnsafe(answered, undefined)
    }
    const disconnected = (client: number) => {
      for (const request of pending.values()) if (request.client === client) written(request)
    }
    const listener = new AbortController()
    yield* Layer.build(
      RpcServer.layer(Protocol.Rpcs, { disableTracing: true }).pipe(
        Layer.provide(Protocol.Rpcs.toLayer(handlers(daemon, commands(() => daemon), version, touch))),
        Layer.provide(protocolTelling(written, disconnected)),
        Layer.provide(RpcSerialization.layerNdjson),
        Layer.provide(NodeSocketServer.layer({ path: paths.socket, signal: listener.signal }))
      )
    ).pipe(Effect.mapError(failedWith))
    yield* Effect.gen(function*() {
      while (true) {
        yield* Effect.sleep("1 second")
        if (performance.now() - last > Duration.toMillis(idle)) return yield* Deferred.succeed(stopped, false)
        if (Option.isSome(flags.ownerPid) && !Node.alive(flags.ownerPid.value)) {
          return yield* Deferred.succeed(stopped, false)
        }
      }
    }).pipe(Effect.forkScoped)
    const where = browser._tag === "Launch"
      ? `at ${browser.executablePath}`
      : `attached to ${
        browser.variable === undefined
          ? Redaction.endpoint(browser.endpoint, yield* Diagnostics.CurrentPreset)
          : EndpointSource.named(browser.variable)
      }`
    const launched = launchSpec(browser)
    yield* ready(
      yield* Announce,
      `session ${flags.name} · ${browser.backend} · ${instance.info.product} ${where}${launched} · focus ${focus} · idle timeout ${daemon.idleTimeout}${
        Option.isSome(flags.ownerPid) ? ` · ends with process ${flags.ownerPid.value}` : ""
      }${flags.capture === "strict" ? ` · capture strict${flags.allowVideo ? " · video allowed" : ""}` : ""}${
        Option.isSome(flags.state)
          ? ` · state from ${flags.state.value}`
          : Option.isSome(flags.fork)
          ? ` · forked from ${flags.fork.value}`
          : ""
      }${viewport === undefined ? "" : ` · requested viewport default ${viewport.width}x${viewport.height}`}`
    )
    const keep = yield* Deferred.await(stopped)
    prepared.retain(keep)
    const cleanup = yield* Effect.gen(function*() {
      // A video's file is whole only once its recording has ended, while the browser and the directory are there
      yield* daemon.videos.finish
      const overrun = yield* closeSession(scope, browserScope, browser._tag === "Launch" ? "launched" : "attached")
      if (overrun !== undefined) yield* Effect.logWarning(overrun.message)
      // Stop accepting before releasing the name. Closing the listener unlinks its own socket now;
      // accepted RPC connections remain open for their responses, and a later close owns no path.
      yield* Effect.sync(() => listener.abort())
      if (keep) {
        for (const file of [paths.socket, paths.lock]) {
          yield* fs.remove(file, { force: true })
        }
      } else {
        yield* fs.remove(paths.dir, { recursive: true, force: true })
      }
      prepared.released()
      // Ledger intentionally tolerates I/O errors; stop must still detect an incomplete removal.
      const owner = Session.self()
      const record = `${Session.ledgerRoot(process.env, os.homedir())}/${owner.pid}-${owner.startedAt}.json`
      if (yield* fs.exists(record)) {
        return yield* Effect.fail(
          new CommandFailed({ error: "SessionFailed", message: "The session's ledger record could not be removed" })
        )
      }
      return { keep, overrun } satisfies Stopped
    }).pipe(Effect.catchCause((cause) => Effect.fail(failedWith(Cause.pretty(cause)))), Effect.exit)
    yield* Deferred.done(cleaned, cleanup)
    while (pending.size > 0) yield* Queue.take(answered)
    yield* cleanup
    return keep
  }
)

let announced = false

/**
 * Tells the client that started the daemon what became of the start, over the socket it listens on: the spec,
 * once the session serves, or why it couldn't start.
 */
const announce = (path: string, started: Protocol.Started) =>
  Effect.scoped(Effect.gen(function*() {
    const socket = yield* NodeSocket.makeNet({ path })
    // Reading opens the connection, which writing waits for
    yield* socket.reader
    const writer = yield* socket.writer
    yield* writer.write(`${Schema.encodeSync(Protocol.StartedJson)(started)}\n`)
  })).pipe(Effect.ignore, Effect.ensuring(Effect.sync(() => void (announced = true))))

/** Tells the client the session serves. */
const ready = (path: string, text: string) => announce(path, { _tag: "Ready", text })

/** Where the client that started the daemon listens for what became of the start. */
class Announce extends Context.Service<Announce, string>()("@usestrider/browser/cli/Announce") {}

/** `strider start`'s arguments, which the client writes to standard input and closes. */
const startArguments = Effect.flatMap(Stdio.Stdio, (stdio) => stdio.stdin.pipe(Stream.decodeText(), Stream.mkString))
  .pipe(
    Effect.flatMap(Schema.decodeEffect(Protocol.StartArgumentsJson)),
    // The error would show what was read, which can hold a credential
    Effect.mapError(() =>
      new CommandFailed({
        error: "InvalidStart",
        message: "the session's daemon didn't get start's arguments on its standard input"
      })
    )
  )

/**
 * The daemon: `strider start`'s flags, the session they describe, and its end. `announceTo` is the socket the
 * client that started it listens on. The flags come on standard input, since a command line shows to other users;
 * when they are missing or malformed, the client hears that the start failed.
 */
export const daemon = (announceTo: string) => {
  const lines: Array<string> = []
  return Effect.gen(function*() {
    const version = yield* Session.version
    const argv = yield* startArguments
    yield* Command.runWith(Command.make("strider").pipe(Command.withSubcommands([start])), { version })(argv)
  }).pipe(
    Effect.provideService(Console.Console, capture((line) => void lines.push(line.text))),
    Effect.provideService(Announce, announceTo),
    Effect.exit,
    Effect.flatMap((exit) => {
      if (announced) return Effect.void
      const { code, message } = exitOf(exit)
      const text = [...lines, ...(message === undefined ? [] : [message])].join("\n")
      return announce(announceTo, { _tag: "Failed", text: text === "" ? "the session didn't start" : text, code })
    })
  )
}
