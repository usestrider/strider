/**
 * Realms and evaluation on CDP: the `Runtime` domain's contexts as realms, what they log and throw, and calls in
 * them. Realms are keyed by `uniqueId`, since context ids repeat after a process swap, and a call names its realm
 * by `uniqueContextId`. Values come back in WebDriver BiDi's serialization, which CDP produces with
 * `serialization: "deep"`.
 */
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import * as DOM from "../../cdp/DOM.ts"
import * as Log from "../../cdp/Log.ts"
import * as Page from "../../cdp/Page.ts"
import * as Runtime from "../../cdp/Runtime.ts"
import * as ConsoleMessage from "../../ConsoleMessage.ts"
import * as Protocol from "../../protocol/Protocol.ts"
import * as L1Target from "../../Target.ts"
import * as UncaughtException from "../../UncaughtException.ts"
import * as Adapter from "../adapter.ts"
import * as Kit from "../adapterKit.ts"
import * as BrowserClock from "../browserClock.ts"
import * as ConsoleFormat from "../consoleFormat.ts"
import * as EpochTime from "../epochTime.ts"
import * as Argument from "../evaluationArgument.ts"
import * as Groups from "../objectGroups.ts"
import * as Operation from "../operation.ts"
import * as ProtocolClient from "../protocolClient.ts"
import * as Urls from "../urls.ts"
import * as HostBridge from "./hostBridge.ts"
import {
  closingOf,
  contextKey,
  documentOf,
  type Event,
  frameById,
  frameOf,
  placement,
  placementOf,
  realmEnd,
  realmOf,
  type State
} from "./state.ts"
import { addRealm, removeRealm } from "./tree.ts"

// ── Remote values ─────────────────────────────────────────────────────────────────────────────────────────

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null

const isSerialized = (value: unknown): value is Runtime.DeepSerializedValue =>
  isRecord(value) && typeof value.type === "string"

/** A value serialized as a handle alone, with no value of its own. */
type Opaque =
  | "symbol"
  | "function"
  | "weakmap"
  | "weakset"
  | "generator"
  | "error"
  | "proxy"
  | "promise"
  | "typedarray"
  | "arraybuffer"
  | "window"

const opaque: ReadonlySet<string> = new Set<Opaque>([
  "symbol",
  "function",
  "weakmap",
  "weakset",
  "generator",
  "error",
  "proxy",
  "promise",
  "typedarray",
  "arraybuffer",
  "window"
])

const isOpaque = (type: string): type is Opaque => opaque.has(type)

const numberValue = (value: unknown): number | "NaN" | "-0" | "Infinity" | "-Infinity" =>
  typeof value === "number"
    ? value
    : value === "NaN" || value === "-0" || value === "Infinity" || value === "-Infinity"
    ? value
    : Number(value)

/**
 * A remote object CDP didn't serialize deeply, such as a thrown exception, as a serialized value: `null` is an
 * object whose subtype is `null`, and a value JSON can't hold, such as `NaN` or `7n`, is in `unserializableValue`.
 */
const shallow = (object: Runtime.RemoteObject): Runtime.DeepSerializedValue =>
  object.subtype === "null" ? { type: "null" } : {
    type: object.type as Runtime.DeepSerializedValueType,
    value: object.value ?? (object.type === "bigint"
      ? object.unserializableValue?.replace(/n$/, "")
      : object.unserializableValue)
  }

/** A value CDP serialized deeply, as the contract's `RemoteValue`; a node names its document by loader id. */
const toRemoteValue = (
  value: Runtime.DeepSerializedValue | undefined,
  documentOf: (loaderId: string) => L1Target.DocumentId | undefined
): Adapter.RemoteValue => {
  if (value === undefined) return { type: "undefined" }
  const v = value.value
  const item = (item: unknown) => toRemoteValue(isSerialized(item) ? item : undefined, documentOf)
  const type: string = value.type
  switch (type) {
    case "undefined":
      return { type: "undefined" }
    case "null":
      return { type: "null" }
    case "string":
      return { type: "string", value: String(v) }
    case "boolean":
      return { type: "boolean", value: v === true }
    case "bigint":
      return { type: "bigint", value: String(v) }
    case "date":
      return { type: "date", value: String(v) }
    case "number":
      return { type: "number", value: numberValue(v) }
    case "regexp":
      return {
        type: "regexp",
        value: isRecord(v)
          ? { pattern: String(v.pattern), ...(typeof v.flags === "string" ? { flags: v.flags } : {}) }
          : { pattern: "" }
      }
    case "array":
    case "set":
    case "nodelist":
    case "htmlcollection":
      return { type, value: Array.isArray(v) ? v.map(item) : undefined }
    case "object":
    case "map":
      return {
        type,
        value: Array.isArray(v)
          ? v.map((entry: unknown) => {
            const [key, member] = Array.isArray(entry) ? entry : []
            return [typeof key === "string" ? key : item(key), item(member)] as const
          })
          : undefined
      }
    case "node": {
      if (!isRecord(v)) return { type: "node", node: undefined, value: undefined }
      const document = typeof v.loaderId === "string" ? documentOf(v.loaderId) : undefined
      return {
        type: "node",
        node: document !== undefined && v.backendNodeId !== undefined
          ? { document, binding: String(v.backendNodeId) }
          : undefined,
        value: {
          nodeType: Number(v.nodeType),
          localName: typeof v.localName === "string" ? v.localName : undefined,
          childNodeCount: typeof v.childNodeCount === "number" ? v.childNodeCount : undefined,
          attributes: isRecord(v.attributes) ? v.attributes as Readonly<Record<string, string>> : undefined
        }
      }
    }
    default:
      // An opaque value, or a kind CDP added since: a handle with no value
      return { type: isOpaque(type) ? type : "object" }
  }
}

/** Whether native CDP would lose data inside this value. Top-level undefined has a native argument form. */
const requiresDecoder = (value: Adapter.RemoteValue, nested = false): boolean => {
  switch (value.type) {
    case "undefined":
      return nested
    case "null":
    case "string":
    case "boolean":
      return false
    case "number":
      return typeof value.value !== "number" || !Number.isFinite(value.value) || Object.is(value.value, -0)
    case "array":
      return (value.value ?? []).some((item) => requiresDecoder(item, true))
    case "object":
      return (value.value ?? []).some(([key, item]) =>
        typeof key !== "string" || key === "__proto__" || requiresDecoder(item, true)
      )
    default:
      return true
  }
}

// ── Events ────────────────────────────────────────────────────────────────────────────────────────────────

/** Folds a native context, as its `Runtime.executionContextCreated` event arrives in sequence. */
export const contextCreated = (params: Runtime.ExecutionContextCreatedParams, { state, target }: Event): void => {
  if (target === undefined) return
  const context = params.context
  const auxData = (context.auxData ?? {}) as { frameId?: string; isDefault?: boolean; type?: string }
  const base = {
    uniqueId: context.uniqueId ?? contextKey(target, context.id as number),
    contextId: context.id as number,
    target,
    origin: context.origin
  }
  if (target.kind === "worker" || target.kind === "service_worker" || target.kind === "shared_worker") {
    const realm = addRealm(state, { ...base, frame: undefined, world: { _tag: "Main" } })
    target.realm = realm
    state.buffer.emit({
      _tag: "RealmAdded",
      realm: realm.id,
      origin: context.origin,
      kind: {
        _tag: "Worker",
        worker: target.kind === "worker"
          ? { _tag: "Dedicated", owner: Option.none() }
          : target.kind === "shared_worker"
          ? { _tag: "Shared" }
          : { _tag: "Service", scope: Option.none() },
        url: Urls.reported(target.url),
        page: Option.fromUndefinedOr(target.page?.id),
        context: Option.fromUndefinedOr((target.page?.context ?? state.workerContexts.get(target))?.id)
      }
    })
    HostBridge.flush(state, target)
    return
  }
  const frame = frameOf(state, auxData.frameId)
  const document = frame?.document
  if (frame === undefined || document === undefined) return
  const realm = addRealm(state, {
    ...base,
    frame,
    world: auxData.isDefault === true ? { _tag: "Main" } : { _tag: "Isolated", name: context.name }
  })
  // During a traversal, Chromium creates a restored document's realm before its commit
  if (realm.world._tag === "Main" && [...frame.navigations.values()].some((pending) => pending.traversal)) {
    realm.pending = true
    frame.pendingRealms.push(realm)
    return
  }
  document.realms.add(realm)
  state.buffer.emit({
    _tag: "RealmAdded",
    realm: realm.id,
    origin: context.origin,
    kind: { _tag: "Window", navigable: frame.id, document: document.id, world: realm.world }
  })
  HostBridge.flush(state, target)
}

/** The categories of the `Log.entryAdded` sources that name one; the application cache's count as `storage`. */
const logCategories: Readonly<Record<string, ConsoleMessage.Category>> = {
  network: "network",
  security: "security",
  deprecation: "deprecation",
  intervention: "intervention",
  violation: "violation",
  rendering: "rendering",
  storage: "storage",
  appcache: "storage"
}

/**
 * What a `Log.entryAdded` entry is about. A CORS failure comes on the `javascript` source with the `cors` category,
 * and counts as `security`, where WebKit puts its own; the failed load it causes comes on `network`, with the same
 * category, and stays `network`, as on WebKit.
 */
const categoryOf = (entry: Log.LogEntry): ConsoleMessage.Category =>
  entry.source === "javascript" && entry.category === "cors"
    ? "security"
    : Object.hasOwn(logCategories, entry.source)
    ? logCategories[entry.source]!
    : "other"

export const register = (handlers: Kit.Handlers<Event>) =>
  handlers
    .on(Runtime.executionContextCreated, contextCreated)
    .on(Runtime.executionContextDestroyed, (params, { state, target }) => {
      if (target === undefined || params.executionContextUniqueId === undefined) return
      const realm = state.realmsByUnique.get(params.executionContextUniqueId)
      // Chromium destroys a closing page's realms before its session ends, and they end with the page
      if (realm !== undefined) removeRealm(state, realm, realmEnd(state, realm))
    })
    .on(Runtime.executionContextsCleared, (_params, { state, target }) => {
      for (const realm of Array.from(state.realms.values())) {
        if (realm.target === target && realm.frame !== undefined) {
          removeRealm(state, realm, realmEnd(state, realm))
        }
      }
    })
    .on(Runtime.consoleAPICalled, (params, { state, target }) => {
      if (target === undefined) return
      const realm = state.realmsByContext.get(contextKey(target, params.executionContextId as number))
      if (realm === undefined) return
      const stackTrace = Kit.stackFrames(params.stackTrace?.callFrames, 0)
      // Only where a subscriber asked for them does a message keep its arguments, each object as a handle: a
      // service or shared worker's messages where its context's subscriber did
      const where = realm.frame !== undefined ? placement(realm.frame.page) : placementOf(state, realm.target)
      const args = where !== undefined && state.registry.consoleArguments(where)
        ? {
          values: params.args.map((object): Adapter.RemoteValue => {
            const value = toRemoteValue(shallow(object), (loaderId) => state.documentsByLoader.get(loaderId)?.id)
            if (object.objectId === undefined) return value
            const handle = state.ids.handle()
            state.handles.set(handle, { target: realm.target, realm, objectId: object.objectId, group: undefined })
            return withHandle(value, handle)
          }),
          release: (handles: ReadonlyArray<Adapter.HandleId>) => releaseHandles(state, handles)
        }
        : undefined
      state.buffer.emitFrom(realm, {
        _tag: "ConsoleMessage",
        realm: Option.some(realm.id),
        args,
        message: new ConsoleMessage.ConsoleMessage({
          level: Kit.consoleLevel(params.type),
          text: ConsoleFormat.format(params.args.map(Kit.argumentOf)),
          location: Kit.topLocation(stackTrace),
          stackTrace,
          origin: realm.frame !== undefined
            ? { _tag: "Page", page: realm.frame.page.id }
            : { _tag: "Worker", realm: realm.id },
          frame: Option.fromUndefinedOr(realm.frame?.id),
          source: { _tag: "Page", method: Kit.consoleMethod(params.type) },
          timestamp: EpochTime.fromMillis(params.timestamp),
          at: Adapter.now()
        })
      })
    })
    // What the browser itself writes to the console, such as a CSP violation, a blocked or failed load, or a
    // deprecation. An entry names no execution context, so it belongs to its worker or else to its page
    .on(Log.entryAdded, (params, { state, target }) => {
      if (target === undefined) return
      const entry = params.entry
      if (entry.args !== undefined && entry.args.length > 0) {
        const on = Protocol.on(target.session)
        for (const arg of entry.args) {
          if (arg.objectId !== undefined) {
            state.buffer.later(Runtime.releaseObject({ objectId: arg.objectId }).pipe(on, Effect.ignore))
          }
        }
      }
      // A worker's own console calls come again on its page's session as `worker` entries
      if (entry.source === "worker") return
      // Only a worker's target has a realm of its own
      const realm = target.realm
      const page = target.page
      if (realm === undefined && page === undefined) return
      const stackTrace = Kit.stackFrames(entry.stackTrace?.callFrames, 0)
      // CDP's lines are 0-based; a location is 1-based. An entry with no stack names only a line
      const location = stackTrace.length > 0
        ? Kit.topLocation(stackTrace)
        : Option.map(Urls.reportedOption(entry.url ?? ""), (url) => ({
          url,
          line: (entry.lineNumber ?? 0) + 1,
          column: 1,
          scriptId: Option.none()
        }))
      const fact: Adapter.Fact = {
        _tag: "ConsoleMessage",
        realm: Option.fromUndefinedOr(realm?.id),
        message: new ConsoleMessage.ConsoleMessage({
          level: entry.level === "verbose" ? "debug" : Kit.consoleLevel(entry.level),
          text: entry.text,
          location,
          stackTrace,
          origin: realm !== undefined
            ? { _tag: "Worker", realm: realm.id }
            : { _tag: "Page", page: page!.id },
          // An entry names no frame: it is its session's, an out-of-process frame's or else the page's main frame's
          frame: realm !== undefined ? Option.none() : Option.some(target.frame?.id ?? page!.id),
          source: { _tag: "Browser", category: categoryOf(entry) },
          timestamp: EpochTime.fromMillis(entry.timestamp),
          at: Adapter.now()
        })
      }
      if (realm === undefined) state.buffer.emit(fact)
      else state.buffer.emitFrom(realm, fact)
    })
    .on(Runtime.exceptionThrown, (params, { state, target }) => {
      if (target === undefined) return
      const details = params.exceptionDetails
      const realm = details.executionContextId === undefined
        ? target.realm
        : state.realmsByContext.get(contextKey(target, details.executionContextId as number))
      const exception = details.exception
      // `Uncaught TypeError: …`, or with no exception object, as for a timer an evaluation set, `Uncaught a string`
      const text = details.text.replace(/^Uncaught (\(in promise\) )?/, "")
      const thrown = exceptionParts(exception, text)
      const stackTrace = Kit.stackFrames(details.stackTrace?.callFrames, 0)
      // A script that doesn't parse has no frames, and the details name its script and where it failed, 0-based
      const location = stackTrace.length > 0
        ? Kit.topLocation(stackTrace)
        : Option.map(Urls.reportedOption(details.url ?? ""), (url) => ({
          url,
          line: details.lineNumber + 1,
          column: details.columnNumber + 1,
          scriptId: details.scriptId === undefined ? Option.none() : Option.some(details.scriptId as string)
        }))
      const fact: Adapter.Fact = {
        _tag: "UncaughtException",
        realm: Option.fromUndefinedOr(realm?.id),
        exception: new UncaughtException.UncaughtException({
          kind: details.text.startsWith("Uncaught (in promise)") ? "unhandledRejection" : "thrown",
          name: thrown.name,
          message: thrown.message,
          stack: thrown.stack,
          stackTrace,
          location,
          origin: realm?.frame !== undefined
            ? { _tag: "Page", page: realm.frame.page.id }
            : realm !== undefined
            ? { _tag: "Worker", realm: realm.id }
            : { _tag: "Page", page: target.page?.id ?? ("" as L1Target.NavigableId) },
          at: Adapter.now()
        })
      }
      // Read from the event alone: a read in the page would wait while it shows a dialog or runs a busy loop
      const objectId = exception?.objectId
      if (objectId !== undefined) {
        state.buffer.later(Runtime.releaseObject({ objectId }).pipe(Protocol.on(target.session), Effect.ignore))
      }
      if (realm === undefined) state.buffer.emit(fact)
      else state.buffer.emitFrom(realm, fact)
    })

/**
 * The name, message and stack of an uncaught exception, from the event alone. For an Error, `name` and `message` are
 * the preview's own properties where it has them whole. Otherwise they come from the description, whose first line
 * V8 makes `name: message` from the error's current `name`, inherited or its own, whatever its `stack` reads, or from
 * its class's name where that `name` is empty, not a string, or the `Error` a subclass inherits. With no exception
 * object, as for one thrown by evaluated code, the event's text is read the same way. A thrown value that isn't an
 * Error, such as a string, `undefined` or a plain object, reads as an Error whose message is the value.
 */
const exceptionParts = (exception: Runtime.RemoteObject | undefined, text: string): {
  readonly name: string
  readonly message: string
  readonly stack: Option.Option<string>
} => {
  if (exception !== undefined && exception.type !== "object" && exception.type !== "function") {
    return {
      name: "Error",
      message: exception.description ??
        (exception.type === "undefined" ? "undefined" : String(exception.value ?? exception.unserializableValue)),
      stack: Option.none()
    }
  }
  if (exception?.subtype === "null") return { name: "Error", message: "null", stack: Option.none() }
  if (exception !== undefined && exception.subtype !== "error") {
    return { name: "Error", message: exception.description ?? "", stack: Option.none() }
  }
  const description = exception?.description ?? text
  const own = (key: string) => {
    const property = exception?.preview?.properties.find((each) => each.name === key)
    return property !== undefined && property.type !== "object" && property.type !== "function" &&
        property.type !== "accessor" && property.value !== undefined
      ? property
      : undefined
  }
  const ownName = own("name")?.value
  const name = ownName !== undefined && !shortened(ownName) ? ownName : undefined
  const ownMessageProperty = own("message")
  const ownMessage = ownMessageProperty?.value
  const message = ownMessageProperty !== undefined && ownMessageProperty.type === "string" && ownMessage !== undefined
    ? messageAt(description, ownMessage, name)
    : undefined
  if (message !== undefined) {
    return {
      name: name ?? description.slice(0, message.start - 2),
      message: description.slice(message.start, message.end),
      stack: description.startsWith(frameLine, message.end) ? Option.some(description) : Option.none()
    }
  }
  // The frames start at the first `    at ` line
  const frames = description.indexOf(frameLine)
  const head = frames < 0 ? description : description.slice(0, frames)
  const stack = frames >= 0 ? Option.some(description) : Option.none()
  // An empty or non-string own message isn't in the description, so `head` is the bare name and must not split on `: `
  if (ownMessage !== undefined && !shortened(ownMessage)) {
    return { name: name ?? head, message: ownMessage, stack }
  }
  if (ownMessage === undefined && name !== undefined && head === name) {
    return { name, message: "", stack }
  }
  const colon = head.indexOf(": ")
  // An Error with no message renders as its bare name; text with no `name: ` is a thrown value's own
  return {
    name: name ?? (colon >= 0 ? head.slice(0, colon) : exception !== undefined ? head : "Error"),
    message: colon >= 0 ? head.slice(colon + 2) : exception !== undefined ? "" : head,
    stack
  }
}

const frameLine = "\n    at "

/** Whether V8 shortened a preview's string, which it does past 100 characters: its first 50, `…`, and its last 49. */
const shortened = (value: string): boolean => value.length === 100 && value[50] === "…"

/**
 * Where an Error's message is in its description, after `name: `, from the preview's message, whole or shortened: it
 * ends where the frames start, or at the end, so a message line that looks like a frame stays in it.
 */
const messageAt = (
  description: string,
  message: string,
  name: string | undefined
): { readonly start: number; readonly end: number } | undefined => {
  // An empty message leaves nothing to find; the description is then the bare name
  if (message === "") return undefined
  const [prefix, suffix] = shortened(message) ? [message.slice(0, 50), message.slice(51)] : [message, undefined]
  const match = (found: number): { readonly start: number; readonly end: number } | undefined => {
    const start = found + 2
    if (suffix === undefined) {
      const end = start + prefix.length
      return end === description.length || description.startsWith(frameLine, end) ? { start, end } : undefined
    }
    const firstFrame = description.indexOf(frameLine, start)
    if (firstFrame >= 0) {
      // V8 builds an Error's description as `name: message` plus `stack` from its first `\n    at `; when `message`
      // itself contains `\n    at `, the tail from that line repeats verbatim right after the message.
      for (
        let at = description.lastIndexOf(suffix);
        at >= start + prefix.length;
        at = description.lastIndexOf(suffix, at - 1)
      ) {
        const end = at + suffix.length
        if (end <= firstFrame) break
        if (!description.startsWith(frameLine, end)) continue
        const tail = description.slice(firstFrame, end)
        const after = end + tail.length
        if (
          description.startsWith(tail, end) &&
          (after === description.length || description.startsWith(frameLine, after))
        ) {
          return { start, end }
        }
      }
    }
    for (
      let at = description.lastIndexOf(suffix);
      at >= start + prefix.length;
      at = description.lastIndexOf(suffix, at - 1)
    ) {
      const end = at + suffix.length
      if (end === description.length || description.startsWith(frameLine, end)) return { start, end }
    }
    return undefined
  }
  if (name !== undefined && description.startsWith(`${name}: ${prefix}`)) {
    const atName = match(name.length)
    if (atName !== undefined) return atName
  }
  for (
    let found = description.indexOf(`: ${prefix}`);
    found >= 0;
    found = description.indexOf(`: ${prefix}`, found + 1)
  ) {
    const hit = match(found)
    if (hit !== undefined) return hit
  }
  return undefined
}

// ── Operations ────────────────────────────────────────────────────────────────────────────────────────────

export const realm = Effect.fnUntraced(function*(state: State, id: L1Target.DocumentId, world: Adapter.World) {
  const document = yield* documentOf(state, id)
  const find = () =>
    [...document.realms].find((realm) =>
      !realm.ended && realm.world._tag === world._tag &&
      (world._tag === "Main" || (realm.world._tag === "Isolated" && realm.world.name === world.name))
    )
  const replaced = () => Kit.gone({ _tag: "Document", id }, new L1Target.DocumentReplaced({}))
  if (world._tag === "Main") {
    // The main world's realm is reported a moment after the document commits: wait for it, or the document's end
    const found = yield* state.buffer.waitFor(() =>
      find() ?? (state.documents.has(id) ? undefined : ("ended" as const))
    )
    return found === "ended" ? yield* Effect.fail(replaced()) : found.id
  }
  const existing = find()
  if (existing !== undefined) return existing.id
  const frame = document.frame
  const { executionContextId } = yield* Kit.protocol(
    Page.createIsolatedWorld({ frameId: frame.frameId as Page.FrameId, worldName: world.name }).pipe(
      Protocol.on(frame.owner.session)
    )
  )
  yield* frame.owner.session.drainObserved
  const created = state.realmsByContext.get(contextKey(frame.owner, executionContextId as number))
  // The creation is addressed to the frame, not the document: a commit meanwhile makes the new realm the
  // replacement's, which is not the realm asked for, and the requested document is gone.
  if (created === undefined || !state.documents.has(id) || !document.realms.has(created)) {
    return yield* Effect.fail(replaced())
  }
  return created.id
})

export const evaluate = Effect.fnUntraced(function*(state: State, id: L1Target.RealmId, call: Adapter.EvaluationCall) {
  // A dedicated worker's evaluations wait until its script has loaded or it has ended (`workerGate` in
  // targets.ts); the operation's deadline bounds the wait, and an ended worker's realm is gone when looked up again
  const held = (yield* realmOf(state, id)).target.scriptLoaded
  if (held !== undefined) yield* Deferred.await(held)
  const realm = yield* realmOf(state, id)
  const on = Protocol.on(realm.target.session)
  const deadline = yield* ProtocolClient.CommandDeadline
  const timeout = Option.isSome(deadline)
    ? Duration.millis(yield* BrowserClock.left(deadline.value))
    : yield* Protocol.CommandTimeout
  const at = Option.isSome(deadline) ? deadline.value : yield* BrowserClock.after(Duration.toMillis(timeout))
  const failed = Kit.realmFailure(realm, closingOf(state, realm))
  // Install cleanup before acquiring the first node. Each interruptible wire wait returns into the mask,
  // so its object ids are recorded before interruption can skip ownership registration.
  const nodes = new Map<string, string>()
  const resultIds = new Set<string>()
  let cleanup: Fiber.Fiber<void> | undefined
  const handoff = Effect.suspend(() => {
    const ids = new Set([...nodes.values(), ...resultIds])
    // A closing connection owns teardown of its realms; never start unowned work or wait here.
    if (ids.size === 0 || state.cleanupScope.state._tag === "Closed") return Effect.void
    const work = Effect.forEach(
      ids,
      (objectId) => Runtime.releaseObject({ objectId: objectId as Runtime.RemoteObjectId }).pipe(on, Effect.ignore),
      { discard: true }
    ).pipe(
      Operation.detached,
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : Effect.logWarning("CDP evaluation object cleanup failed", cause)
      ),
      Effect.interruptible
    )
    return work.pipe(
      Effect.forkIn(state.cleanupScope, { startImmediately: true }),
      Effect.tap((fiber) =>
        Effect.sync(() => {
          cleanup = fiber
        })
      ),
      Effect.asVoid
    )
  })
  return yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function*() {
      for (const argument of call.arguments) {
        if (argument._tag !== "Node" || nodes.has(argument.node.binding)) continue
        const { object } = yield* DOM.resolveNode({
          backendNodeId: Number(argument.node.binding) as DOM.BackendNodeId,
          executionContextId: realm.contextId as Runtime.ExecutionContextId
        }).pipe(on, Effect.mapError(failed), restore)
        if (object.objectId !== undefined) nodes.set(argument.node.binding, object.objectId)
      }
      // Decide from values, never callback source: ordinary engine requests are strings (or have no arguments).
      const reconstruct = call.arguments.some((local) => local._tag === "Value" && requiresDecoder(local.value))
      const reply = yield* Effect.forEach(call.arguments, (local) =>
        Kit.argument<Runtime.CallArgument>(local, {
          ids: state.ids,
          realm: id,
          value: (value) => reconstruct ? { value } : value.type === "undefined" ? {} : { value: Kit.plain(value) },
          handle: (handle) => {
            const entry = state.handles.get(handle)
            return entry === undefined ? undefined : { objectId: entry.objectId as Runtime.RemoteObjectId }
          },
          node: (node) => {
            const objectId = nodes.get(node.binding)
            return objectId === undefined ? undefined : { objectId: objectId as Runtime.RemoteObjectId }
          }
        })).pipe(
          Effect.flatMap((args) =>
            Runtime.callFunctionOn({
              functionDeclaration: reconstruct ? Argument.call(call.functionDeclaration) : call.functionDeclaration,
              uniqueContextId: realm.uniqueId,
              arguments: reconstruct ?
                [
                  { value: call.arguments.map((argument) => argument._tag === "Value" ? "v" : "h") },
                  ...args
                ] :
                args,
              awaitPromise: call.awaitPromise,
              userGesture: call.userActivation,
              ...(call.group === undefined ? {} : { objectGroup: call.group }),
              returnByValue: false,
              serializationOptions: call.result === "value"
                ? { serialization: "deep", maxDepth: 64 }
                : { serialization: "idOnly" }
            }).pipe(
              on,
              Effect.catch((error) => {
                const reason = error.reason
                if (
                  reason._tag !== "Rejected" || reason.method !== "Runtime.callFunctionOn" ||
                  !((reason.code === -32000 &&
                    (reason.description === "Inspected target navigated or closed" ||
                      reason.description === "Execution context was destroyed.")) ||
                    // A call naming a context a frame's process swap destroyed before it ran
                    (reason.code === -32602 && reason.description === "uniqueContextId not found"))
                ) return Effect.fail(error)
                // CDP can reject before contexts-cleared or target-detached reaches the fold. Wait for that
                // evidence before reporting Gone; only the engine's caller may reroute, never this evaluation.
                // Keep the command's original deadline while those lifecycle events catch up.
                if (reason.description === "Inspected target navigated or closed") {
                  return state.buffer.waitFor(() => realm.ended ? true : undefined).pipe(
                    BrowserClock.until(at),
                    Effect.flatMap((ended) =>
                      Effect.fail(
                        Option.isSome(ended) ? error : new Protocol.ProtocolError({
                          reason: new Protocol.NoReply({ method: reason.method, timeout })
                        })
                      )
                    )
                  )
                }
                // "Execution context was destroyed." and "uniqueContextId not found" arrive after the destroy event
                // on the wire, and are no evidence by themselves: fold the events received before the reply, then
                // fail at once. `failed` reports Gone only if the realm ended, and the rejection otherwise.
                return state.buffer.run(() => {}).pipe(
                  BrowserClock.until(at),
                  Effect.flatMap((folded) =>
                    Effect.fail(
                      Option.isSome(folded) ? error : new Protocol.ProtocolError({
                        reason: new Protocol.NoReply({ method: reason.method, timeout })
                      })
                    )
                  )
                )
              }),
              Effect.mapError(failed),
              restore
            )
          )
        )
      if (call.result === "value" && call.releaseResult === true) {
        if (reply.result.objectId !== undefined) resultIds.add(reply.result.objectId)
        const exception = reply.exceptionDetails?.exception?.objectId
        if (exception !== undefined) resultIds.add(exception)
      }
      const documentOf = (loaderId: string) => state.documentsByLoader.get(loaderId)?.id
      const value = (object: Runtime.RemoteObject): Adapter.RemoteValue => {
        const serialized = object.deepSerializedValue ?? shallow(object)
        if (call.result === "handle" && object.objectId !== undefined) {
          const handle = state.ids.handle()
          state.handles.set(handle, { target: realm.target, realm, objectId: object.objectId, group: call.group })
          if (call.group !== undefined) Groups.join(state.groups, call.group, handle)
          const held = withHandle(
            toRemoteValue(object.deepSerializedValue ?? { type: heldType(object) }, documentOf),
            handle
          )
          // `idOnly` serializes no node: its description names it, for the handle's preview
          return held.type === "node" && held.value === undefined
            ? { ...held, value: Adapter.describedNode(object.description) }
            : held
        }
        return toRemoteValue(serialized, documentOf)
      }
      if (reply.exceptionDetails !== undefined) {
        const details = reply.exceptionDetails
        return {
          _tag: "Exception",
          text: details.exception?.description ?? details.text,
          exception: details.exception === undefined ? { type: "undefined" } : value(details.exception),
          stack: Option.fromUndefinedOr(details.exception?.description)
        } satisfies Adapter.RemoteResult
      }
      return { _tag: "Value", value: value(reply.result) } satisfies Adapter.RemoteResult
    }).pipe(
      // Ownership transfers while masked; the caller's finalizer never waits for the browser.
      Effect.ensuring(handoff),
      Effect.flatMap((result) =>
        cleanup === undefined
          ? Effect.succeed(result)
          : restore(Fiber.await(cleanup)).pipe(Effect.as(result))
      )
    )
  )
})

/**
 * The kind of an object an `idOnly` call holds, which CDP gives as a type and a subtype (`object`, `array`), as a
 * deep-serialized value's type (`array`).
 */
const heldType = (object: Runtime.RemoteObject): string => {
  if (object.type !== "object") return object.type
  switch (object.subtype) {
    case "array":
    case "node":
    case "regexp":
    case "date":
    case "map":
    case "set":
    case "weakmap":
    case "weakset":
    case "error":
    case "proxy":
    case "promise":
    case "typedarray":
    case "arraybuffer":
    case "generator":
      return object.subtype
    case "null":
      return "null"
    default:
      return "object"
  }
}

/** A value with the handle the caller holds on it; a primitive, which has no object id, has none to hold. */
const withHandle = (value: Adapter.RemoteValue, handle: Adapter.HandleId): Adapter.RemoteValue => {
  switch (value.type) {
    case "undefined":
    case "null":
    case "string":
    case "number":
    case "boolean":
    case "bigint":
      return value
    default:
      return { ...value, handle }
  }
}

/** A group given whole goes in one command (QUIRKS.md, Q132). */
export const releaseHandles = (state: State, list: ReadonlyArray<Adapter.HandleId>) =>
  Effect.forEach(Groups.release(state.groups, state.handles, list), (released) => {
    const target = released._tag === "Group" ? released.first.target : released.handle.target
    if (target.ended) return Effect.void
    const on = Protocol.on(target.session)
    return (released._tag === "Group"
      ? Runtime.releaseObjectGroup({ objectGroup: released.group }).pipe(on)
      : Runtime.releaseObject({ objectId: released.handle.objectId as Runtime.RemoteObjectId }).pipe(on)).pipe(
        Effect.ignore
      )
  }, { concurrency: "unbounded", discard: true })

/**
 * A round trip on the frame's session: `Runtime.getIsolateId` changes nothing, and once its reply is in, the
 * worker folds every event received before it, on any session of the connection.
 */
export const settled = Effect.fnUntraced(function*(state: State, id: L1Target.NavigableId) {
  const frame = yield* Effect.option(frameById(state, id))
  if (Option.isSome(frame)) yield* Effect.ignore(Runtime.getIsolateId().pipe(Protocol.on(frame.value.owner.session)))
  yield* state.buffer.run(() => {})
})
