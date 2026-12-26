/**
 * What every launcher shares: checking the executable a launch names, and looking up nothing else, a profile
 * directory that lives as long as the browser, a child process whose stderr is kept for errors, and the `BrowserError`s a launch fails
 * with (API.md, Modules and backends).
 */
import * as Context from "effect/Context"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as FileSystem from "effect/FileSystem"
import * as Option from "effect/Option"
import * as ChildProcess from "effect/process/ChildProcess"
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import type * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import { readFileSync } from "node:fs"
import * as Browser from "../Browser.ts"
import * as Deadline from "../Deadline.ts"
import * as Diagnostics from "../Diagnostics.ts"
import * as Ledger from "../Ledger.ts"
import type * as MonotonicInstant from "../MonotonicInstant.ts"
import type * as Protocol from "../protocol/Protocol.ts"
import type * as Transport from "../protocol/Transport.ts"
import * as Reason from "../Reason.ts"
import * as Target from "../Target.ts"
import { now } from "./adapter.ts"
import type * as Adapter from "./adapter.ts"
import type * as Kit from "./adapterKit.ts"
import * as BrowserClock from "./browserClock.ts"
import * as EndpointSource from "./endpointSource.ts"
import * as Operation from "./operation.ts"
import * as Paths from "./paths.ts"
import * as ProtocolClient from "./protocolClient.ts"
import * as Spans from "./spans.ts"

/** A browser process, started. */
export interface Launched {
  readonly executable: string
  readonly args: ReadonlyArray<string>
  readonly userDataDir: string
  readonly handle: ChildProcessSpawner.ChildProcessHandle
  /** The last 8 KiB the browser wrote to stderr. */
  readonly stderrTail: Effect.Effect<string>
  /** Raw collector completion, including failure; `reportExited` bounds its wait by the readiness deadline. */
  readonly stderrDone: Effect.Effect<void>
  /**
   * Waits for a line of stderr that matches, and returns its match; `None` if stderr ends first. Made once, as
   * the browser starts: the first call also sees the lines before it (the newest 64 KiB of them), and a later one
   * only the lines that arrive while it waits.
   */
  readonly stderrLine: (pattern: RegExp) => Effect.Effect<Option.Option<RegExpMatchArray>>
}

/**
 * The id of the operation a launch's or connect's failure is made in: the innermost span's, else the record's,
 * else, as for a call refused before it starts, one of its own.
 */
const failedOperation = (): Diagnostics.OperationId => {
  const fiber = Fiber.getCurrent()
  return (fiber === undefined ? undefined : Context.get(fiber.context, Spans.CurrentId)) ?? Operation.idNow()
}

/** The `Diagnostics` of a launch: one step, never dispatched to a page. */
export const diagnostics = (step: string): Diagnostics.Diagnostics =>
  new Diagnostics.Diagnostics({
    operationId: failedOperation(),
    dispatch: { _tag: "NotSent" },
    progress: [{ step, state: "rejected", at: now() }],
    lastObserved: Option.none(),
    cleanup: { _tag: "NotNeeded" }
  })

/** What a launch fails with. */
export type LaunchError = Browser.BrowserError

/**
 * A backend's `connect`. Only a launched browser's connection runs under its operation's deadline
 * (`byCommandDeadline`), so only it can time out. The setup of the pages and workers the browser already has waits
 * for `Protocol.CommandTimeout`, or until that deadline if it is later (`setupWait.ts`).
 */
export interface Connect<Options> {
  (transport: Transport.Transport, options: Options & { readonly ownership: "attached" }): Effect.Effect<
    Adapter.AdapterConnection,
    Browser.BrowserError,
    Scope.Scope
  >
  (
    transport: Transport.Transport,
    options: Options
  ): Effect.Effect<Adapter.AdapterConnection, Browser.BrowserError | Deadline.Timeout, Scope.Scope>
}

/** What a launch fails with for a reason. */
export const failure = (reason: Browser.BrowserErrorReason, step: string): LaunchError =>
  new Browser.BrowserError({ reason, diagnostics: diagnostics(step) })

/** Fails a launch with a reason. */
export const fail = (reason: Browser.BrowserErrorReason, step: string) => Effect.fail(failure(reason, step))

/** Fails a launch whose browser refused the connection. */
export const refused = (hint: string) => fail(new Browser.ConnectionFailed({ stage: "refused", hint }), "connect")

/**
 * Fails a connection whose protocol handshake failed, with `advice` after why. For an endpoint that came from a
 * variable, why is Strider's own words, since the browser's can quote the endpoint.
 *
 * For a launched browser whose connection is lost, waits up to the launch deadline for confirmation of its exit.
 * A confirmed exit fails with `ProcessExited`, including the exit code and stderr collected by the deadline.
 * If no exit is confirmed by then, the failure is `ConnectionFailed`. Attached connections and other handshake
 * errors fail with `ConnectionFailed` immediately.
 */
export const handshakeFailed = Effect.fnUntraced(function*(
  error: Protocol.ProtocolError,
  advice = "",
  launched?: Launched | undefined
): Effect.fn.Return<never, LaunchError> {
  const variable = yield* EndpointSource.Variable
  const why = variable === undefined ? error.message : EndpointSource.handshakeFailure(variable, error)
  const connectionFailed = failure(
    new Browser.ConnectionFailed({ stage: "handshake", hint: `${why}${advice}` }),
    "connect"
  )
  if (launched === undefined || error.reason._tag !== "SessionEnded" || error.reason.why !== "connectionLost") {
    return yield* Effect.fail(connectionFailed)
  }
  return yield* connectionFailedOrExited(launched, connectionFailed, why, yield* deadlineOf(undefined))
})

/** Fails a launch given what it can't take. */
export const invalidInput = (
  input: { readonly input: string; readonly expected: string; readonly hint: string },
  step: string
) => fail(new Reason.InvalidInput(input), step)

/**
 * A launch's span: the executable it named and, where the backend has them, the launch profile it used. The launch
 * adds, once it knows them, the arguments it passes (`browser.launch.args`) and, on Firefox, the preferences it
 * writes to `user.js` (`browser.launch.prefs`, as JSON).
 */
export const span = (
  name: string,
  options: { readonly executablePath?: string | undefined; readonly profile?: string | undefined },
  profiled = true
) =>
  Spans.operation(name, {
    attributes: {
      "browser.executable": options.executablePath,
      ...(profiled ? { "browser.launch.profile": options.profile ?? "automation" } : {})
    }
  })

/** Whether a path is absolute, on POSIX or Windows; the package doesn't assume Node's `path`. */
export const isAbsolute = Paths.isAbsolute

const lookup = "`strider browsers` lists the browsers it can find, by absolute path"

/**
 * The executable a launch names, checked: an absolute path to a file that exists. Nothing else is looked up,
 * so a launch never runs a browser nobody named. A relative path, whose meaning depends on
 * the working directory, and a bare command name, which the process spawner would look up on `PATH`, fail with
 * `InvalidInput`, as does a missing path from a caller the types don't reach, such as plain JavaScript.
 */
export const executable = Effect.fnUntraced(function*(executablePath: string | undefined) {
  if (typeof executablePath !== "string" || !isAbsolute(executablePath)) {
    return yield* fail(
      new Reason.InvalidInput({
        input: "executablePath",
        expected: "an absolute path to the browser's executable",
        hint: typeof executablePath !== "string"
          ? `A launch names its browser, and nothing is looked up or downloaded in its place; ${lookup}`
          : `${
            JSON.stringify(executablePath)
          } isn't absolute, so it would depend on the working directory or on PATH; ${lookup}`
      }),
      "check the executable"
    )
  }
  const fs = yield* FileSystem.FileSystem
  if (yield* fs.exists(executablePath).pipe(Effect.orElseSucceed(() => false))) return executablePath
  return yield* fail(
    new Browser.ExecutableNotFound({
      searched: [executablePath],
      hint: `Nothing is at the executablePath given; ${lookup}`
    }),
    "check the executable"
  )
})

/**
 * Switches a launch manages itself, which the caller's arguments can't also name: the browser would read only one
 * copy, so the caller's would be dropped or the launch's own replaced without a word.
 */
export type OwnedSwitches =
  & {
    /** Each switch as the browser reads it, with its dashes, such as `--user-data-dir`. */
    readonly switches: ReadonlyArray<string>
    /** What the switches set, such as "the profile directory". */
    readonly sets: string
  }
  & (
    | {
      /** The launch option that sets it instead. */
      readonly option: string
    }
    | {
      /** Guidance shown when no launch option replaces the switch. */
      readonly instead: string
    }
  )

/** How a browser reads its command line, as far as finding a switch in it needs. */
export interface CommandLine {
  /** Whether the browser reads a switch in any case, as Firefox does. */
  readonly ignoreCase: boolean
  /** Whether the browser trims ASCII whitespace from an argument before reading it, as Chromium does. */
  readonly trims: boolean
  /** Whether every `--` ends the switches, so each argument after it is an operand, never a switch. */
  readonly terminator: boolean
  readonly owned: ReadonlyArray<OwnedSwitches>
}

/** Arguments a launch passes, under the launch option they came from. */
export interface Arguments {
  readonly input: string
  readonly args: ReadonlyArray<string> | undefined
}

const asciiWhitespace = /^[\t\n\v\f\r ]+|[\t\n\v\f\r ]+$/g

const sameSwitch = (commandLine: CommandLine, a: string, b: string) =>
  commandLine.ignoreCase ? a.toLowerCase() === b.toLowerCase() : a === b

/**
 * Each argument before any terminator, in order, with the switch name the browser reads from it (ASCII whitespace
 * trimmed when `commandLine.trims`, and everything before the first `=`).
 */
function* switchesOf(
  inputs: ReadonlyArray<Arguments>,
  commandLine: CommandLine
): Iterable<{ readonly input: string; readonly raw: string; readonly name: string }> {
  for (const { args, input } of inputs) {
    for (const raw of args ?? []) {
      const arg = commandLine.trims ? raw.replace(asciiWhitespace, "") : raw
      if (commandLine.terminator && arg === "--") return
      yield { input, raw, name: arg.split("=", 1)[0]! }
    }
  }
}

/**
 * The first argument in `inputs` that matches one of `switches` under `commandLine`'s rules, or `undefined` if none
 * does. Stops at `--` when `commandLine.terminator` is true.
 */
export const findSwitch = (
  inputs: ReadonlyArray<Arguments>,
  commandLine: CommandLine,
  switches: ReadonlyArray<string>
): { readonly input: string; readonly raw: string } | undefined => {
  for (const { input, name, raw } of switchesOf(inputs, commandLine)) {
    if (switches.some((target) => sameSwitch(commandLine, target, name))) return { input, raw }
  }
  return undefined
}

/**
 * Checks the arguments a launch takes from its caller before anything starts, in the order the launch passes them,
 * refusing a switch the launch manages itself, whether alone, with its value as the next argument, or as
 * `switch=value`. Every argument spelled as such a switch is refused, even where the browser would read it as the
 * value of the option before it, such as a cookie file named `--profile-dir`: which options take the next argument
 * as their value isn't read. Such a value passes joined to its option with `=` (`--cookies-file=--profile-dir`),
 * which the browser reads as one argument. Every argument after a terminator is an operand and not checked.
 */
export const checkArgs = (inputs: ReadonlyArray<Arguments>, commandLine: CommandLine) => {
  for (const { input, name, raw } of switchesOf(inputs, commandLine)) {
    for (const entry of commandLine.owned) {
      if (entry.switches.some((owned) => sameSwitch(commandLine, owned, name))) {
        const guidance = "option" in entry ? `use the ${entry.option} option instead` : entry.instead
        return invalidInput({
          input,
          expected: `no ${entry.switches.join(" or ")} switch: the launch manages ${entry.sets}`,
          hint: `${JSON.stringify(raw)} names ${entry.sets}, which the launch manages; ${guidance}`
        }, "check the arguments")
      }
    }
  }
  return Effect.void
}

/** Where a launch's profile lives: a directory the caller keeps, or where its temporary one is made. */
export interface ProfileLocation {
  readonly userDataDir?: string | undefined
  readonly temporaryDirectory?: string | undefined
}

/**
 * Checks where a launch's profile lives before anything starts: `temporaryDirectory` must be an absolute path, and
 * names where a temporary profile is made, so it can't be given with `userDataDir`, which is never temporary.
 */
export const checkProfileLocation = (location: ProfileLocation) => {
  const { temporaryDirectory, userDataDir } = location
  if (temporaryDirectory === undefined) return Effect.void
  if (userDataDir !== undefined) {
    return invalidInput({
      input: "temporaryDirectory",
      expected: "no temporaryDirectory when userDataDir is set",
      hint:
        "temporaryDirectory is where a temporary profile is made, and a userDataDir is a profile you keep, never temporary; set one of them"
    }, "check the profile")
  }
  if (typeof temporaryDirectory !== "string" || !isAbsolute(temporaryDirectory)) {
    return invalidInput({
      input: "temporaryDirectory",
      expected: "an absolute path to a directory",
      hint: `${JSON.stringify(temporaryDirectory)} isn't absolute, so it would depend on the working directory`
    }, "check the profile")
  }
  return Effect.void
}

/**
 * A profile directory: the caller's, made with its parents if it's missing, a relative one as an absolute path from
 * the working directory; or a temporary one, made in `temporaryDirectory` or the system's temporary directory, and
 * deleted after the browser exits.
 */
export const profileDirectory = Effect.fnUntraced(function*(location: ProfileLocation, prefix: string) {
  yield* checkProfileLocation(location)
  const fs = yield* FileSystem.FileSystem
  const { userDataDir } = location
  if (userDataDir !== undefined) {
    yield* fs.makeDirectory(userDataDir, { recursive: true }).pipe(
      Effect.catch((error) =>
        fail(
          new Browser.ProfileUnavailable({
            path: userDataDir,
            hint: `Couldn't create the profile directory: ${error.message}`,
            cause: error
          }),
          "create the profile"
        )
      )
    )
    if (isAbsolute(userDataDir)) return userDataDir
    return yield* fs.realPath(userDataDir).pipe(
      Effect.catch((error) =>
        fail(
          new Browser.ProfileUnavailable({
            path: userDataDir,
            hint: `Couldn't resolve the profile directory: ${error.message}`,
            cause: error
          }),
          "create the profile"
        )
      )
    )
  }
  // In the ledger while it exists: the finalizer that forgets it runs after the one that removes it
  const ledger = yield* Ledger.CurrentLedger
  let made: string | undefined
  yield* Effect.addFinalizer(() => made === undefined ? Effect.void : ledger.remove({ _tag: "Directory", path: made }))
  const directory = yield* fs.makeTempDirectoryScoped({
    prefix,
    ...(location.temporaryDirectory === undefined ? {} : { directory: location.temporaryDirectory })
  }).pipe(
    Effect.catch((error) =>
      fail(
        new Browser.ProfileUnavailable({
          path: location.temporaryDirectory ?? (
            error.reason._tag !== "BadArgument" && typeof error.reason.pathOrDescriptor === "string"
              ? error.reason.pathOrDescriptor
              : ""
          ),
          hint: `Couldn't create a temporary profile: ${error.message}`,
          cause: error
        }),
        "create the profile"
      )
    )
  )
  made = directory
  yield* ledger.add({ _tag: "Directory", path: directory })
  return directory
})

const tailBytes = 8 * 1024

/** The most text of stderr's lines kept for a launcher before it first looks. */
const keptLimit = 64 * 1024

/**
 * The command that starts a browser, and its arguments. Core dumps are off unless asked for: a browser that
 * crashes would otherwise not exit until the host has written its core, which takes tens of seconds, so Strider
 * wouldn't report the crash until then. A child process can't set its own resource limits from Node, so the
 * browser starts through `sh`, which lowers the limit and becomes the browser (`exec`): the process started is the
 * browser, with the same pid, file descriptors and signals. The executable and its arguments are the shell's
 * positional parameters, never part of its script. Windows has no limit to lower and no `sh`, so the browser
 * starts as it is.
 */
export const command = (
  executable: string,
  args: ReadonlyArray<string>,
  coreDumps: boolean,
  platform: string = process.platform
): readonly [string, ReadonlyArray<string>] =>
  coreDumps || platform === "win32"
    ? [executable, args]
    : ["/bin/sh", ["-c", "ulimit -c 0; exec \"$@\"", "sh", executable, ...args]]

/**
 * Closes a browser a layer launched, as the scope that connected to it closes: sends `close`, and waits up to five
 * seconds on the browser's clock for `exited`, the process's exit, before the scope's later finalizers, such as the
 * process release's signals, run. It waits for the exit, not the reply: Firefox answers `browser.close` before it
 * has written its profile's cookies and localStorage. Only the exit, by a signal too, or the five seconds end the
 * wait: a close that fails or a connection lost first doesn't, since the browser may still be writing its profile.
 * Neither the caller's interruption nor its deadline shortens the five seconds. A Firefox whose temporary profile goes
 * with it has nothing to write, so its `close` signals it in place of asking, unless its startup cache is to be saved.
 */
export const closeGracefully: (
  name: string,
  close: Effect.Effect<unknown, unknown>,
  exited: Effect.Effect<unknown, unknown>
) => Effect.Effect<void> = Effect.fnUntraced(
  function*(_name: string, close: Effect.Effect<unknown, unknown>, exited: Effect.Effect<unknown, unknown>) {
    const closing = yield* close.pipe(Effect.ignore, Effect.interruptible, Effect.forkChild)
    yield* Effect.exit(exited).pipe(Effect.ensuring(Fiber.interrupt(closing)))
  },
  (effect, name) =>
    effect.pipe(
      Effect.interruptible,
      BrowserClock.timeoutOption(5000),
      Operation.apart(name, Duration.seconds(5)),
      Effect.ignore
    )
)

/**
 * Sends `signal` to the process group `pid` leads: `"sent"` if something in it got it, `"gone"` if nothing is
 * left to signal, because the group is gone or holds only processes that can't be signaled, such as zombies on
 * macOS, and `"unknown"` for any other failure.
 */
const signalGroup = (pid: number, signal: NodeJS.Signals | 0): "sent" | "gone" | "unknown" => {
  try {
    process.kill(-pid, signal)
    return "sent"
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return code === "ESRCH" || code === "EPERM" ? "gone" : "unknown"
  }
}

/** The name of the executable of Chromium's crash handler. */
const crashHandler = "chrome_crashpad_handler"

/**
 * A process's group and when it started, in clock ticks since the system did, from the text of its
 * `/proc/<pid>/stat`; `undefined` if the text doesn't say. The start time tells the process from a later one that was
 * given the same pid.
 */
const statOf = (text: string) => {
  // The third field follows the command, which may itself hold spaces and parentheses
  const fields = text.slice(text.lastIndexOf(")") + 2).split(" ")
  const group = fields[2]
  const start = fields[19]
  return group === undefined || start === undefined ? undefined : { group: Number(group), start }
}

/** The pid of the process tracing one, 0 if none is, from the text of its `/proc/<pid>/status`. */
const tracerOf = (text: string) => Number(/^TracerPid:\s+(\d+)$/m.exec(text)?.[1] ?? 0)

/** A file's text, read without yielding, or nothing if it can't be read, as when its process has exited. */
const readNow = (file: string) => {
  try {
    return readFileSync(file, "utf8")
  } catch {
    return ""
  }
}

/**
 * On Linux, ends each Chromium crash handler that traces a process of the group `pgid` leads. The handler runs
 * outside the group. When a renderer exits while the handler attaches to its threads, the two can wait for each other
 * forever: the kernel holds the renderer's last thread until the handler has reaped the others, and the handler waits
 * for that thread. No signal to the group ends that, and the handler's end frees the group at once.
 *
 * A handler is found only as the tracer `/proc` names for a process of the group. Its own `stat` must name another
 * group, and its executable must be the crash handler's; one whose files can't be read is left alone. Any of these
 * processes can exit between two reads, and its pid go to another process, so the last step before the signal reads
 * three files again, without yielding: the group process's `status`, which must still name that pid as its tracer,
 * then its `stat` and the tracer's, which must each give the group and start time read before.
 *
 * These are separate reads, not one snapshot, and the processes run on between them. The handler can detach after the
 * `status` is read, with both groups and start times still matching, and is then signaled though it no longer traces
 * the process. Node can signal a process only by its pid, so a handler that exits after the last read, and whose pid
 * is reused at once, would pass the signal on to the process that got the pid.
 */
const endCrashHandlers = Effect.fnUntraced(function*(fs: FileSystem.FileSystem, pgid: number) {
  // A process can exit between the listing and a read
  const read = (file: string) => fs.readFileString(file).pipe(Effect.orElseSucceed(() => ""))
  const pids = (yield* fs.readDirectory("/proc")).filter((name) => /^\d+$/.test(name))
  const found = yield* Effect.forEach(pids, (pid) =>
    Effect.gen(function*() {
      const stat = statOf(yield* read(`/proc/${pid}/stat`))
      if (stat?.group !== pgid) return undefined
      return { pid, start: stat.start, tracer: tracerOf(yield* read(`/proc/${pid}/status`)) }
    }), { concurrency: 16 })
  const ended = new Set<number>()
  for (const member of found) {
    if (member === undefined || member.tracer === 0 || ended.has(member.tracer)) continue
    const { pid, start, tracer } = member
    const handler = statOf(yield* read(`/proc/${tracer}/stat`))
    if (handler === undefined || handler.group === pgid) continue
    const executable = yield* fs.readLink(`/proc/${tracer}/exe`).pipe(Effect.orElseSucceed(() => ""))
    // Linux adds the suffix once the file is replaced, as by an update while the browser runs
    if (executable.replace(/ \(deleted\)$/, "").split("/").at(-1) !== crashHandler) continue
    // Nothing may yield from here to the signal
    if (tracerOf(readNow(`/proc/${pid}/status`)) !== tracer) continue
    const memberNow = statOf(readNow(`/proc/${pid}/stat`))
    if (memberNow?.group !== pgid || memberNow.start !== start) continue
    const handlerNow = statOf(readNow(`/proc/${tracer}/stat`))
    if (handlerNow?.group !== handler.group || handlerNow.start !== handler.start) continue
    try {
      process.kill(tracer, "SIGKILL")
      ended.add(tracer)
    } catch {
      // Exited since, or not ours to signal
    }
  }
})

/** How many checks find a group that isn't empty before its tracers are looked for, about 15 ms after the first. */
const checksBeforeTracers = 4

/**
 * Once the browser itself has exited cleanly, ends what is left of its process group, such as Chromium's zygotes,
 * which outlive it by about a millisecond. The child-process release that runs next signals the group of a process
 * that exited too, but then checks every 10 ms whether it has emptied, so every close would wait up to 10 ms for
 * processes already gone. This signals the group and checks it at 1 ms, backing off to 10 ms. On Linux, a group still
 * there at the fourth check may be held by Chromium's crash handler, which is then ended (`endCrashHandlers`). The
 * handler is looked for again each time the count of checks doubles, since it can attach later, and never for a group
 * that empties sooner. Once it has seen the group gone, it unreferences the handle, which makes the release skip the
 * group: a group id that is gone may be reused by an unrelated group, which must never be signaled. A group not seen
 * gone within five seconds on the browser's clock is left to the release, which then signals it and kills it after its
 * own `forceKillAfter`, so a group that won't empty takes this five seconds more. A browser still running, one that
 * exited with an error or by a signal, and Windows are left to the release as they were.
 */
const emptyGroup: (
  handle: ChildProcessSpawner.ChildProcessHandle,
  fs: FileSystem.FileSystem
) => Effect.Effect<void> = Effect.fnUntraced(
  function*(handle: ChildProcessSpawner.ChildProcessHandle, fs: FileSystem.FileSystem) {
    if (process.platform === "win32" || (yield* handle.isRunning)) return
    const code = yield* Effect.option(handle.exitCode)
    if (Option.getOrUndefined(code) !== 0) return
    const pid = Number(handle.pid)
    let result = signalGroup(pid, "SIGTERM")
    let interval = 1
    let checks = 0
    let lookAt = checksBeforeTracers
    while (result === "sent") {
      yield* BrowserClock.sleep(interval)
      interval = Math.min(interval * 2, 10)
      result = signalGroup(pid, 0)
      if (process.platform === "linux" && result === "sent" && ++checks === lookAt) {
        lookAt *= 2
        yield* Effect.ignore(endCrashHandlers(fs, pid))
      }
    }
    if (result === "gone") yield* Effect.asVoid(handle.unref)
  },
  (effect) => effect.pipe(BrowserClock.timeoutOption(5000), Effect.ignore)
)

/**
 * Starts the browser in the scope. Closing the scope terminates it, killing it after `forceKillAfter` if it
 * hasn't exited. This raw process release sends a signal immediately; a connected Chromium or Firefox layer first
 * ends the browser and waits for it to exit (`closeGracefully`), with its own five-second budget, asking it to close,
 * or signaling a Firefox whose temporary profile nothing is to be saved from. A
 * browser that has exited cleanly by then has what is left of its process group ended first, and on Linux a crash
 * handler of Chromium's that holds it (`emptyGroup`). Core dumps are off unless `coreDumps` is true (see `command`).
 */
export const spawn = Effect.fnUntraced(function*(
  executable: string,
  args: ReadonlyArray<string>,
  userDataDir: string,
  options: {
    readonly additionalFds?: ChildProcess.CommandOptions["additionalFds"]
    /** The process's whole environment, replacing the launching process's; otherwise it inherits that one. */
    readonly environment?: Readonly<Record<string, string | undefined>> | undefined
    /** Variables the launch needs, set over the environment. */
    readonly env?: Readonly<Record<string, string>> | undefined
    readonly coreDumps?: boolean | undefined
  }
) {
  const fs = yield* FileSystem.FileSystem
  // In the ledger while it runs, known by the profile its command line names
  const ledger = yield* Ledger.CurrentLedger
  let launched: Ledger.Item | undefined
  yield* Effect.addFinalizer(() => launched === undefined ? Effect.void : ledger.remove(launched))
  const [file, fileArgs] = command(executable, args, options.coreDumps ?? false)
  const handle = yield* ChildProcess.make(file, fileArgs, {
    additionalFds: options.additionalFds ?? {},
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
    forceKillAfter: "5 seconds",
    ...(options.environment !== undefined
      ? { env: { ...options.environment, ...options.env }, extendEnv: false }
      : options.env === undefined
      ? {}
      : { env: options.env, extendEnv: true })
  }).pipe(
    Effect.catch((error) =>
      fail(
        new Browser.ProcessExited({
          code: Option.none(),
          stderrTail: "",
          hint: `${executable} didn't start: ${error.message}`
        }),
        "start the browser"
      )
    )
  )
  // Runs before the process release, which `ChildProcess.make` registered just before it
  yield* Effect.addFinalizer(() => emptyGroup(handle, fs))
  launched = { _tag: "Browser", pid: Number(handle.pid), executable, profile: userDataDir }
  yield* ledger.add(launched)
  let tail = ""
  // Lines are kept for the first `stderrLine`, which a launcher makes as the browser starts: the newest of them
  // until it is made, and none after, so a browser that runs for hours doesn't fill memory with its stderr.
  let kept: Array<string> | undefined = []
  let keptBytes = 0
  let finished = false
  /** Each hears every line from when it is added, and `undefined` once stderr ends. */
  const waiters = new Set<(line: string | undefined) => void>()
  const stderrCollector = yield* handle.stderr.pipe(
    Stream.decodeText,
    Stream.tap((text) => Effect.sync(() => (tail = (tail + text).slice(-tailBytes)))),
    Stream.splitLines,
    Stream.runForEach((line) =>
      Effect.sync(() => {
        if (kept !== undefined) {
          kept.push(line)
          keptBytes += line.length
          while (keptBytes > keptLimit) keptBytes -= kept.shift()!.length
        }
        for (const waiter of waiters) waiter(line)
      })
    ),
    Effect.ignore,
    Effect.ensuring(Effect.sync(() => {
      finished = true
      for (const waiter of waiters) waiter(undefined)
    })),
    Effect.forkScoped
  )
  const stderrLine = (pattern: RegExp) =>
    Effect.callback<Option.Option<RegExpMatchArray>>((resume) => {
      const earlier = kept ?? []
      kept = undefined
      keptBytes = 0
      for (const line of earlier) {
        const match = line.match(pattern)
        if (match !== null) return resume(Effect.succeed(Option.some(match)))
      }
      if (finished) return resume(Effect.succeed(Option.none()))
      const check = (line: string | undefined) => {
        const match = line === undefined ? null : line.match(pattern)
        if (line !== undefined && match === null) return
        waiters.delete(check)
        resume(Effect.succeed(Option.fromNullishOr(match)))
      }
      waiters.add(check)
      return Effect.sync(() => waiters.delete(check))
    })
  return {
    executable,
    args,
    userDataDir,
    handle,
    stderrTail: Effect.sync(() => tail),
    stderrDone: Fiber.await(stderrCollector).pipe(Effect.asVoid),
    stderrLine
  } satisfies Launched
})

/** A launch's known outcome, by its operation: the failure its deadline gives way to, such as a browser's exit. */
const decided = new WeakMap<Operation.Record, Effect.Effect<LaunchError>>()

/**
 * Notes on the launch operation, if any, the failure it already knows, such as its browser's exit: if the operation's
 * deadline passes before the launch fails with it, as while it collects the browser's stderr, `bound` fails with this
 * in place of the `Timeout`. A later note replaces an earlier one.
 */
export const decide = (known: Effect.Effect<LaunchError>): Effect.Effect<void> =>
  Effect.map(Operation.current, (record) => {
    if (Option.isSome(record)) decided.set(record.value, known)
  })

/** What each launch operation waits for now. */
const waits = new WeakMap<Operation.Record, string>()

/** Notes on the launch operation, if any, what the launch waits for now, so its `Timeout` says where it stopped. */
export const waiting = (what: string): Effect.Effect<void> =>
  Effect.map(Operation.current, (record) => {
    if (Option.isNone(record)) return
    waits.set(record.value, what)
    record.value.observeValue(`Waiting for ${what}`)
  })

/** The command each launch operation's browser left unanswered at its deadline. */
const unanswering = new WeakMap<Operation.Record, string>()

/** Where a launch stopped, for its `Timeout`: what it was waiting for, and the command its browser never answered. */
const stoppedIn = (record: Operation.Record): Option.Option<string> => {
  const what = waits.get(record)
  const method = unanswering.get(record)
  const parts = [
    ...(what === undefined ? [] : [`The launch was waiting for ${what}`]),
    ...(method === undefined ? [] : [`The browser didn't answer ${method} before the deadline`])
  ]
  return parts.length === 0 ? Option.none() : Option.some(parts.join(". "))
}

/**
 * Runs `self`, the commands that connect a browser an operation starts, such as a protocol handshake: each waits for
 * its reply until the operation's deadline, in place of `Protocol.CommandTimeout`. Outside an operation, as when
 * attaching, `self` runs as it is.
 *
 * Once a command goes unanswered by then, no other is sent, and `self` fails with the operation's `Timeout`, naming
 * that command, even where it ignores the command's failure or goes on to succeed. A browser's exit, and a failure
 * noted through `decide`, still win.
 *
 * A finalizer `self` registers, or a fiber it forks, keeps the deadline unless it provides
 * `ProtocolClient.CommandDeadline` itself, and one that outlives the operation must.
 */
export const byCommandDeadline = <A, E, R>(
  self: Effect.Effect<A, E, R>
): Effect.Effect<A, E | LaunchError | Deadline.Timeout, R> =>
  Effect.flatMap(Operation.current, (current): Effect.Effect<A, E | LaunchError | Deadline.Timeout, R> => {
    if (Option.isNone(current)) return self
    const record = current.value
    // What `self` leaves running has the client fail no command once `self` has ended
    let running = true
    const timedOut = Effect.suspend((): Effect.Effect<never, LaunchError | Deadline.Timeout> => {
      const known = decided.get(record)
      return known === undefined ? Effect.fail(record.timeout(stoppedIn(record))) : Effect.flatMap(known, Effect.fail)
    })
    return self.pipe(
      Effect.provideService(ProtocolClient.CommandDeadline, Option.some(record.budget.at)),
      Effect.provideService(ProtocolClient.Unanswered, {
        first: () => running ? unanswering.get(record) : undefined,
        note: (method) => {
          if (running && !unanswering.has(record)) unanswering.set(record, method)
        }
      }),
      Effect.matchEffect({
        onFailure: (error): Effect.Effect<never, E | LaunchError | Deadline.Timeout> =>
          unanswering.has(record) && error instanceof Browser.BrowserError && error.reason._tag !== "ProcessExited"
            ? timedOut
            : Effect.fail(error),
        onSuccess: (value): Effect.Effect<A, LaunchError | Deadline.Timeout> =>
          unanswering.has(record) ? timedOut : Effect.succeed(value)
      }),
      Effect.ensuring(Effect.sync(() => {
        running = false
      }))
    )
  })

/**
 * Runs `self`, a launch, as the operation `record` until its deadline. If the launch noted a known failure through
 * `decide` before the deadline passes — such as a browser exit still collecting its stderr, or an ownership or access
 * refusal while waiting for exit — it fails with that failure instead; any other fails with the operation's `Timeout`,
 * its hint naming the wait it stopped in.
 */
export const bound = <A, E, R>(
  record: Operation.Record,
  self: Effect.Effect<A, E, R>
): Effect.Effect<A, E | LaunchError | Deadline.Timeout, R> =>
  record.bound(self, () => stoppedIn(record)).pipe(
    Effect.catchIf(
      (error): error is Deadline.Timeout =>
        Deadline.isTimeout(error) && error.diagnostics.operationId === record.id && decided.has(record),
      () => Effect.flatMap(decided.get(record)!, Effect.fail)
    )
  )

/** A live deadline `timeout` from now, which a test gives a launch's readiness waits in place of the operation's. */
export const readinessDeadline = (timeout: Duration.Input): MonotonicInstant.MonotonicInstant =>
  (BrowserClock.live.now() +
    Duration.toMillis(Duration.fromInputUnsafe(timeout)) * 1e6) as MonotonicInstant.MonotonicInstant

/**
 * When a launch's endpoint readiness and any final stderr collection end: `timeout` from now where a test gives one,
 * else the deadline in force, the launch operation's.
 */
export const deadlineOf = (
  timeout: Duration.Input | undefined
): Effect.Effect<MonotonicInstant.MonotonicInstant> =>
  timeout === undefined
    ? Effect.map(Operation.budget, ({ at }) => at)
    : Effect.sync(() => readinessDeadline(timeout))

/**
 * What a launch whose browser is still running but didn't answer fails with: the operation's `Timeout` once its
 * deadline has passed, or `ConnectionFailed` when a shorter wait a test gave ended first, or outside any operation.
 */
export const unanswered = (description: string): Effect.Effect<never, LaunchError | Deadline.Timeout> =>
  Effect.flatMap(
    Operation.current,
    (record): Effect.Effect<never, LaunchError | Deadline.Timeout> =>
      Option.isSome(record) && record.value.left() === 0
        ? Effect.fail(record.value.timeout(Option.some(`The browser didn't answer: ${description}`)))
        : fail(
          new Browser.ConnectionFailed({ stage: "handshake", hint: `The browser didn't answer: ${description}` }),
          "connect"
        )
  )

/** Reads a process's exit code as an `Option`, so signal exits and read failures yield `None` without swallowing interrupts. */
const exitCodeOf = (launched: Launched): Effect.Effect<Option.Option<number>> =>
  launched.handle.exitCode.pipe(Effect.map((code) => code as number), Effect.option)

/** Classifies an owned process before disconnect cleanup can signal it. */
export const disconnectReason = Effect.fnUntraced(function*(
  handle: Pick<ChildProcessSpawner.ChildProcessHandle, "exitCode" | "isRunning">
) {
  const status = handle.exitCode.pipe(
    Effect.map(() => new Target.BrowserClosed({})),
    Effect.catch((error) => {
      const reason = error.reason
      // The spawner can also fail exitCode on a write to the child's input. Only its signal-exit error confirms a crash.
      return Effect.succeed(
        reason._tag === "Unknown" && reason.module === "ChildProcess" && reason.method === "exitCode" &&
          reason.cause instanceof Error &&
          /^Process interrupted due to receipt of signal: 'SIG[A-Z0-9]+'$/.test(reason.cause.message)
          ? new Target.BrowserCrashed({})
          : undefined
      )
    })
  )
  if (!(yield* handle.isRunning.pipe(Effect.orElseSucceed(() => true)))) {
    return (yield* status) ?? new Target.ConnectionLost({})
  }
  const observed = yield* status.pipe(
    Effect.flatMap((reason) => reason === undefined ? Effect.never : Effect.succeed(reason)),
    BrowserClock.timeoutOn(BrowserClock.live, 50)
  )
  return Option.getOrElse(observed, () => new Target.ConnectionLost({}))
})

/** Stores the reason before the protocol client ends its sessions, unless Strider is already closing the browser. */
export const observeDisconnect = (
  ending: Kit.Ending,
  classify: Effect.Effect<Target.CloseReason>
): Effect.Effect<void> =>
  Effect.suspend(() =>
    ending.browserEnd !== undefined ? Effect.void : Effect.map(classify, (reason) => {
      ending.processEnd = reason
    })
  )

/** Builds the lazy `ProcessExited` failure for `launched`, reading its current `stderrTail` when evaluated. */
const processExited = (
  launched: Launched,
  code: Option.Option<number>,
  description: string
): Effect.Effect<LaunchError> =>
  Effect.map(launched.stderrTail, (stderrTail) =>
    failure(
      new Browser.ProcessExited({
        code,
        stderrTail,
        hint: `The message ends with the browser's last lines of standard error. ${description}`
      }),
      "connect"
    ))

/**
 * Waits for `launched` to exit, bounded by `deadline`: returns `Some(code)` once the process has exited (`code` is
 * `None` for a signal exit or an unreadable exit code), or `None` if it is still running when `deadline` passes.
 *
 * On POSIX, the kernel closes a dying process's file descriptors (`fd4`, `stderr`) before delivering `SIGCHLD`, so
 * `isRunning` can still be `true` when EOF arrives. Waiting on `exitCode` while budget remains bridges that reaping
 * race without adding any wait once `deadline` has already passed.
 */
const awaitExit = Effect.fnUntraced(function*(
  launched: Launched,
  deadline: MonotonicInstant.MonotonicInstant
): Effect.fn.Return<Option.Option<Option.Option<number>>> {
  const running = yield* launched.handle.isRunning.pipe(Effect.orElseSucceed(() => false))
  if (!running) return Option.some(yield* exitCodeOf(launched))
  const remaining = BrowserClock.millisLeft(BrowserClock.live, deadline)
  if (remaining === 0) return Option.none()
  return yield* exitCodeOf(launched).pipe(BrowserClock.timeoutOn(BrowserClock.live, remaining))
})

/**
 * Reports an already-observed exit of `launched`: notes `ProcessExited` through `decide` before draining `stderrDone`
 * within the remaining `deadline`, so a descendant that keeps stderr open past the launch deadline still fails the
 * launch with `ProcessExited` rather than `Deadline.Timeout`.
 */
const reportExited = Effect.fnUntraced(function*(
  launched: Launched,
  code: Option.Option<number>,
  description: string,
  deadline: MonotonicInstant.MonotonicInstant
): Effect.fn.Return<never, LaunchError> {
  const exited = processExited(launched, code, description)
  // The exit is known: if the operation's deadline passes while stderr drains, the launch fails with it
  yield* decide(exited)
  // Exit can precede pipe EOF, but descendants can keep stderr open indefinitely. Drain only within the
  // readiness budget that remains; an expired budget takes the collected tail immediately, with no grace delay.
  // Timing out or interrupting this wait leaves collection owned by the launch scope.
  const remaining = BrowserClock.millisLeft(BrowserClock.live, deadline)
  if (remaining > 0) yield* launched.stderrDone.pipe(BrowserClock.timeoutOn(BrowserClock.live, remaining))
  return yield* Effect.flatMap(exited, Effect.fail)
})

/** Keeps the connection failure at the deadline unless the browser's exit is confirmed first. */
const connectionFailedOrExited = Effect.fnUntraced(function*(
  launched: Launched,
  connectionFailed: LaunchError,
  description: string,
  deadline: MonotonicInstant.MonotonicInstant
): Effect.fn.Return<never, LaunchError> {
  yield* decide(Effect.succeed(connectionFailed))
  const exited = yield* awaitExit(launched, deadline)
  if (Option.isSome(exited)) return yield* reportExited(launched, exited.value, description, deadline)
  return yield* Effect.fail(connectionFailed)
})

/** Waits for a confirmed exit after a WebSocket refusal, keeping the original refusal if the deadline passes. */
export const webSocketRefused = (
  launched: Launched,
  hint: string,
  deadline: MonotonicInstant.MonotonicInstant
): Effect.Effect<never, LaunchError> =>
  connectionFailedOrExited(
    launched,
    failure(new Browser.ConnectionFailed({ stage: "refused", hint }), "connect"),
    hint,
    deadline
  )

/**
 * Runs a launched browser's protocol handshake `self` while watching `launched.handle.exitCode`. If the browser
 * exits while a descendant inherits and holds the transport descriptors open (so the transport sees no EOF), the
 * exit wins the race and `reportExited` runs once outside the race (so `decide` is never raced across branches) to
 * fail with `ProcessExited`. If `self` completes or fails first, its outcome stands.
 */
export const duringHandshake = <A, E, R>(
  launched: Launched,
  description: string,
  self: Effect.Effect<A, E, R>
): Effect.Effect<A, E | LaunchError, R> =>
  Effect.flatMap(
    Effect.raceFirst(
      Effect.map(self, (value) => ({ _tag: "Completed" as const, value })),
      Effect.map(exitCodeOf(launched), (code) => ({ _tag: "Exited" as const, code }))
    ),
    (outcome) =>
      outcome._tag === "Completed"
        ? Effect.succeed(outcome.value)
        : Effect.flatMap(
          deadlineOf(undefined),
          (deadline) => reportExited(launched, outcome.code, description, deadline)
        )
  )

/**
 * Waits up to `deadline` for a line of `launched`'s stderr matching `pattern`, while a forked watcher notes
 * `ProcessExited` through `decide` if the browser exits. That way, an early exit whose descendant holds stderr open
 * fails a `bound` launch with `ProcessExited` instead of `Deadline.Timeout`, without racing buffered stderr lines
 * (such as `Cannot start http server for devtools`) against process exit.
 */
export const awaitStderrLine = (
  launched: Launched,
  pattern: RegExp,
  description: string,
  deadline: MonotonicInstant.MonotonicInstant
): Effect.Effect<Option.Option<RegExpMatchArray>> =>
  Effect.acquireUseRelease(
    exitCodeOf(launched).pipe(
      Effect.flatMap((code) => decide(processExited(launched, code, description))),
      Effect.interruptible,
      Effect.forkChild
    ),
    () =>
      launched.stderrLine(pattern).pipe(
        BrowserClock.timeoutOn(BrowserClock.live, BrowserClock.millisLeft(BrowserClock.live, deadline)),
        Effect.map(Option.flatten),
        // The browser starts in real time, whatever clock the program's fiber has (QUIRKS.md, Q235)
        BrowserClock.onLive
      ),
    Fiber.interrupt
  )

/**
 * What a launch that couldn't connect failed with: `ProcessExited` if the browser is gone (including an exit reaped
 * within the remaining readiness deadline), with its exit code and stderr collected before `deadline`, or, if it is
 * still running, what `unanswered` says.
 */
export const notReady = Effect.fnUntraced(function*(
  launched: Launched,
  description: string,
  deadline: MonotonicInstant.MonotonicInstant
) {
  const exited = yield* awaitExit(launched, deadline)
  if (Option.isSome(exited)) return yield* reportExited(launched, exited.value, description, deadline)
  return yield* unanswered(description)
})
