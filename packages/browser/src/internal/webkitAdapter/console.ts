/**
 * The console on stock WebKit: what a page or a worker logged, what the browser wrote to its console itself (a CSP
 * violation, a blocked or failed load), and what it threw that nothing caught, which WebKit reports as a console
 * error. A worker message uses the worker's realm. A page message uses the realm of an object it logged or the
 * main frame's realm, when known.
 */
import * as Option from "effect/Option"
import * as ConsoleMessage from "../../ConsoleMessage.ts"
import * as UncaughtException from "../../UncaughtException.ts"
import * as Console from "../../webkit-stock-protocol/Console.ts"
import * as Adapter from "../adapter.ts"
import * as Kit from "../adapterKit.ts"
import * as ConsoleFormat from "../consoleFormat.ts"
import * as EpochTime from "../epochTime.ts"
import * as Urls from "../urls.ts"
import { consoleArguments } from "./evaluation.ts"
import {
  contextKey,
  type Event,
  placement,
  type RealmEntry,
  type State,
  type TargetEntry,
  type WorkerEntry
} from "./state.ts"

// ── Frames ────────────────────────────────────────────────────────────────────────────────────────────────

/** JavaScriptCore's names for a frame that runs no function, which the other engines leave unnamed. */
const topLevel = new Set(["global code", "module code", "eval code"])

/**
 * WebKit's frames as the wire's frames, with JavaScriptCore's name for a script's top level, `global code` (or a
 * module's or an `eval`'s), read as no name, as the other engines send it, and its `"undefined"` URL placeholder for
 * an unnamed script's throwing frame read as no URL.
 */
export const wireFrames = <Frame extends Kit.WireFrame>(
  frames: ReadonlyArray<Frame> | undefined
): ReadonlyArray<Frame> | undefined =>
  frames?.map((frame) => {
    const functionName = topLevel.has(frame.functionName) ? "" : frame.functionName
    const url = frame.url === "undefined" ? "" : frame.url
    return functionName === frame.functionName && url === frame.url ? frame : { ...frame, functionName, url }
  })

/** WebKit's frames, innermost first; its lines and columns are 1-based. */
const stackFrames = (frames: ReadonlyArray<Kit.WireFrame> | undefined) => Kit.stackFrames(wireFrames(frames), 1)

// ── Messages ──────────────────────────────────────────────────────────────────────────────────────────────

/** The realm of a page's main frame, for what WebKit doesn't attribute to one. */
export const mainRealmOf = (target: TargetEntry): RealmEntry | undefined =>
  [...(target.page.main.document?.realms ?? [])].find((realm) => realm.world._tag === "Main" && realm.target === target)

/** The realm an object was made in, which its id names. */
const realmOfObject = (state: State, target: TargetEntry, objectId: string | undefined): RealmEntry | undefined => {
  if (objectId === undefined) return undefined
  try {
    const parsed = JSON.parse(objectId) as { readonly injectedScriptId?: number }
    return parsed.injectedScriptId === undefined
      ? undefined
      : state.realmsByContext.get(contextKey(target, parsed.injectedScriptId))
  } catch {
    return undefined
  }
}

/** The categories of the channels that name one. */
const channelCategories: Readonly<Record<string, ConsoleMessage.Category>> = {
  network: "network",
  security: "security",
  rendering: "rendering",
  storage: "storage"
}

/** Who wrote a message: the page with the `console` method it called, or the browser on one of its own channels. */
const sourceOf = (message: Console.ConsoleMessage): ConsoleMessage.Source =>
  message.source === "console-api" ? { _tag: "Page", method: Kit.consoleMethod(message.type, message.level) } : {
    _tag: "Browser",
    category: Object.hasOwn(channelCategories, message.source) ? channelCategories[message.source]! : "other"
  }

/** Where a message with no stack says it was written: its document's or script's URL, line, and column, 1-based. */
const messageLocation = (message: Console.ConsoleMessage): Option.Option<ConsoleMessage.SourceLocation> =>
  Option.map(
    Urls.reportedOption(message.url ?? ""),
    (url) => ({ url, line: message.line ?? 0, column: message.column ?? 0, scriptId: Option.none() })
  )

const consoleMessage = (
  state: State,
  message: Console.ConsoleMessage,
  target: TargetEntry,
  worker: WorkerEntry | undefined,
  timestamp: number
) => {
  if (message.source === "javascript" && message.level === "error") {
    uncaught(state, message, target, worker)
    return
  }
  const realm = worker !== undefined
    ? worker.realm
    : realmOfObject(
      state,
      target,
      message.parameters?.find((parameter) => parameter.objectId !== undefined)?.objectId
    ) ??
      mainRealmOf(target)
  if (worker !== undefined && realm === undefined) return
  const stackTrace = stackFrames(message.stackTrace?.callFrames)
  // A closing page can report a message before its realm is known. Its text still belongs to the page.
  // Keep arguments only when a realm can own their handles and a subscriber asked for them.
  const args = realm !== undefined && message.parameters !== undefined &&
      state.registry.consoleArguments(placement(target.page))
    ? consoleArguments(state, realm, message.parameters)
    : undefined
  state.buffer.emit({
    _tag: "ConsoleMessage",
    realm: Option.fromUndefinedOr(realm?.id),
    args,
    message: new ConsoleMessage.ConsoleMessage({
      level: Kit.consoleLevel(message.level),
      text: message.parameters !== undefined && message.parameters.length > 0
        ? ConsoleFormat.format(message.parameters.map(Kit.argumentOf("webkit")))
        : message.text,
      location: stackTrace.length > 0 ? Kit.topLocation(stackTrace) : messageLocation(message),
      stackTrace,
      origin: worker !== undefined && realm !== undefined
        ? { _tag: "Worker", realm: realm.id }
        : { _tag: "Page", page: target.page.id },
      // A message names no frame or execution context, and the realm an object argument was made in needn't be the
      // caller's, so the frame that wrote it is unknown
      frame: Option.none(),
      source: sourceOf(message),
      timestamp: EpochTime.fromSeconds(timestamp),
      at: Adapter.now()
    })
  })
}

/** An error stock WebKit logged as uncaught: a thrown exception, or a rejection nothing handled. */
const uncaught = (
  state: State,
  message: Console.ConsoleMessage,
  target: TargetEntry,
  worker: WorkerEntry | undefined
) => {
  const rejection = message.text.startsWith("Unhandled Promise Rejection: ")
  const text = rejection ? message.text.slice("Unhandled Promise Rejection: ".length) : message.text
  // An Error renders as `name: message`, its name with no whitespace in it; one whose name is empty renders as the
  // bare message and one whose message is empty renders as its bare name (such as `new TypeError()`), each
  // indistinguishable on the wire from a thrown string, so text with no such name reads as an Error whose message is
  // the text
  const colon = text.indexOf(": ")
  const named = colon > 0 && !/\s/.test(text.slice(0, colon))
  const realm = worker?.realm ?? mainRealmOf(target)
  const frames = wireFrames(message.stackTrace?.callFrames)
  const stackTrace = Kit.stackFrames(frames, 1)
  state.buffer.emit({
    _tag: "UncaughtException",
    realm: Option.fromUndefinedOr(realm?.id),
    exception: new UncaughtException.UncaughtException({
      kind: rejection ? "unhandledRejection" : "thrown",
      name: named ? text.slice(0, colon) : "Error",
      message: named ? text.slice(colon + 2) : text,
      // WebKit sends the exception's text and frames but not the thrown value, so nothing tells an Error from another
      // value, such as a string: the stack is written from the frames, under the text WebKit reports, which is the
      // value as a string
      stack: stackTrace.length > 0 ? Option.some(Kit.v8Stack(text, Kit.v8Frames(frames, 1))) : Option.none(),
      stackTrace,
      location: stackTrace.length > 0 ? Kit.topLocation(stackTrace) : messageLocation(message),
      origin: worker?.realm !== undefined
        ? { _tag: "Worker", realm: worker.realm.id }
        : { _tag: "Page", page: target.page.id },
      at: Adapter.now()
    })
  })
}

// ── Events ────────────────────────────────────────────────────────────────────────────────────────────────

export const register = (handlers: Kit.Handlers<Event>) =>
  handlers
    .on(Console.messageAdded, (params, { state, target, worker }) => {
      const holder = worker ?? target
      if (holder === undefined) return
      holder.lastConsole = params.message
      consoleMessage(state, params.message, worker?.target ?? target!, worker, params.message.timestamp)
    })
    // WebKit reports a message logged again as a repeat of the last, at the time it was logged again
    .on(Console.messageRepeatCountUpdated, (params, { state, target, worker }) => {
      const holder = worker ?? target
      const message = holder?.lastConsole
      if (holder === undefined || message === undefined) return
      consoleMessage(state, message, worker?.target ?? target!, worker, params.timestamp)
    })
