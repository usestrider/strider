/**
 * Realms and evaluation on CDP: the `Runtime` domain's contexts as realms, what they log and throw, and calls in
 * them. Realms are keyed by `uniqueId`, since context ids repeat after a process swap, and a call names its realm
 * by `uniqueContextId`. Values come back in WebDriver BiDi's serialization, which CDP produces with
 * `serialization: "deep"`. CDP marks an object in several places of a reply with `weakLocalObjectReference` and sends
 * its contents at one of them; the mark is `RemoteValue`'s `ref`.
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
import { captureMarker } from "../webSocketShim.ts"
import * as WorldNames from "../worldNames.ts"
import * as HostBridge from "./hostBridge.ts"
import * as PendingWorkers from "./pendingWorkers.ts"
import * as Responses from "./responses.ts"
import {
  awaitingTree,
  callReportedBefore,
  canRestore,
  closingOf,
  contentId,
  contextKey,
  type Deferrable,
  deferred,
  documentOf,
  dropUnlisted,
  type Event,
  frameById,
  type FrameEntry,
  frameOf,
  handOverEnded,
  type HeardContext,
  keeper,
  leavingDocument,
  type Orphan,
  type PageEntry,
  placement,
  placementOf,
  realmEnd,
  type RealmEntry,
  realmOf,
  rendererGone,
  replaying,
  reportedBefore,
  restorePending,
  type State,
  type TargetEntry,
  traversing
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
  | "platformobject"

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
  "window",
  "platformobject"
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
  // CDP sends a repeated object's contents at one of its places, and this at all of them
  const ref = value.weakLocalObjectReference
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
      return { type: "date", ref, value: v === undefined ? undefined : String(v) }
    case "number":
      return { type: "number", value: numberValue(v) }
    case "regexp":
      return {
        type: "regexp",
        ref,
        value: isRecord(v)
          ? { pattern: String(v.pattern), ...(typeof v.flags === "string" ? { flags: v.flags } : {}) }
          : undefined
      }
    case "array":
    case "set":
    case "nodelist":
    case "htmlcollection":
      return { type, ref, value: Array.isArray(v) ? v.map(item) : undefined }
    case "object":
    case "map":
      return {
        type,
        ref,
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

/**
 * Whether native CDP would lose data inside this value, or can't carry it, as a handle nested in it. Top-level
 * undefined has a native argument form.
 */
const requiresDecoder = (value: Adapter.RemoteValue, nested = false): boolean => {
  // A handle nested in the value crosses beside it, for the decoder to put in place
  if ("handle" in value && value.handle !== undefined) return true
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
export const contextCreated = (params: Runtime.ExecutionContextCreatedParams, event: Event): void => {
  const { state, target } = event
  if (target === undefined) return
  const context = params.context
  if (target.contexts !== undefined) {
    const about = (context.auxData ?? {}) as { frameId?: string; isDefault?: boolean }
    const heard: HeardContext = {
      id: context.id as number,
      frame: about.frameId,
      leftOut: about.isDefault !== true && WorldNames.logical(state.worlds, context.name) === undefined
    }
    target.contexts.set(
      context.uniqueId ?? String(context.id),
      deferred(params, event, contextCreated, { context: heard })
    )
    if (target.cached === true) return
  }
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
    if (target.kind === "worker") PendingWorkers.stopWaiting(state, target)
    state.buffer.onDelivered(() => {
      if (realm.ended) return
      realm.delivered = true
      HostBridge.flush(state, target)
    })
    return
  }
  // Another connection's world is its own, not this one's
  const name = auxData.isDefault === true ? undefined : WorldNames.logical(state.worlds, context.name)
  if (auxData.isDefault !== true && name === undefined) {
    ;(target.leftOut ??= new Map()).set(context.id as number, context.uniqueId)
    return
  }
  const frame = frameOf(state, auxData.frameId)
  const document = frame?.document
  if (frame === undefined && auxData.frameId !== undefined && target.page !== undefined) {
    if (restorePending(state, target.page)) {
      ;(keeper(target).orphans ??= []).push({
        of: target,
        ...deferred(params, event, heldContextCreated),
        context: { id: context.id as number, frame: auxData.frameId, leftOut: false },
        contextId: context.id as number,
        uniqueId: context.uniqueId
      })
    }
    return
  }
  if (frame === undefined || document === undefined) return
  const realm = addRealm(state, {
    ...base,
    frame,
    world: name === undefined ? { _tag: "Main" } : { _tag: "Isolated", name }
  })
  if (realm.world._tag === "Main") {
    const pending = Array.from(frame.navigations.values())
    // Chromium reannounces the restored main context before its pageshow can start another traversal.
    // The later frameNavigated confirms the context belongs to the cached document under its old loader.
    const latest = pending.findLast((navigation) => !navigation.sameDocument)
    if (latest !== undefined && canRestore(latest) && context.uniqueId !== undefined) {
      latest.incomingMainContext = context.uniqueId
    }
    if (pending.some((navigation) => navigation.traversal)) {
      realm.pending = true
      frame.pendingRealms.push(realm)
      return
    }
    document.mainContextUniqueId = context.uniqueId
  }
  document.realms.add(realm)
  state.buffer.emit({
    _tag: "RealmAdded",
    realm: realm.id,
    origin: context.origin,
    kind: { _tag: "Window", navigable: frame.id, document: document.id, world: realm.world }
  })
  state.buffer.onDelivered(() => {
    if (realm.ended) return
    realm.delivered = true
    HostBridge.flush(state, target)
  })
}

/**
 * {@link contextCreated} of a context that was kept for a frame the model didn't have. Only another session's document
 * rules it out: an earlier document of the same session still gets a realm, which its held end removes in the same fold.
 */
function heldContextCreated(params: Runtime.ExecutionContextCreatedParams, event: Event): void {
  const auxData = params.context.auxData as { readonly frameId?: string } | undefined
  // The context's session has ended since, and its contexts with it
  if (event.target?.ended === true) return
  const document = frameOf(event.state, auxData?.frameId)?.document
  // The frame shows another session's document, so the context's own, which it replaced, is never listed
  if (document?.reportedBy !== undefined && document.reportedBy !== event.target) return
  contextCreated(params, event)
}

/** The frame of a context the model didn't have the frame of, while its creation is kept. */
const unlistedFrame = (target: TargetEntry, contextId: number): string | undefined =>
  // The last, as an id can be used again once its context has ended
  keeper(target).orphans?.findLast((orphan) => orphan.of === target && orphan.context?.id === contextId)?.context?.frame

/**
 * Reports a console call, exception, or `Log` entry, or keeps it. One of a context whose frame isn't listed is kept on
 * any session. A page's session also keeps one that `waits`, and one behind a kept message, so that they are reported
 * in the order received. While a restore is yet to read the page's frame tree, an out-of-process frame's also keeps one
 * behind a kept message, or whose own frame isn't listed; after that, only one behind a kept message of its own. What
 * is kept goes in the page's list, so the page's messages behind one wait with it. Otherwise a session's realm not yet
 * reported holds its own.
 */
const say = (
  state: State,
  target: TargetEntry,
  received: number,
  contextId: number | undefined,
  waits: () => boolean,
  report: (kept: boolean) => void,
  takeRealm?: () => void
) => {
  const queue = keeper(target)
  // Whether a message is kept, of the session given or of any
  const behind = (of?: TargetEntry) =>
    queue.orphans?.some((orphan) => orphan.waits !== undefined && (of === undefined || orphan.of === of)) === true
  // The page an out-of-process frame's message is ordered with, while its frame tree is awaited
  const restored = target.kind === "iframe" && target.page !== undefined && awaitingTree(state, target.page)
    ? target.page
    : undefined
  const keeps = (contextId !== undefined && unlistedFrame(target, contextId) !== undefined) ||
    (target.kind === "page" && (waits() || behind())) ||
    (restored !== undefined && (target.frame === undefined || behind())) ||
    (target.kind === "iframe" && behind(target))
  if (!keeps) return report(false)
  ;(queue.orphans ??= []).push({
    of: target,
    received,
    contextId,
    uniqueId: undefined,
    // The tree lists the frames before an out-of-process frame's message is reported
    waits: restored === undefined ? waits : () => awaitingTree(state, restored) || waits(),
    takeRealm,
    fold: () => report(true)
  })
}

/**
 * Emits a message's fact. A message that was kept is never handed to a realm that is still pending: it names no realm,
 * and a console call keeps no arguments. It leaves the page's list that way only where its realm ended or the list was
 * emptied early, and a pending realm that ends drops what it holds. Only a message never kept is held by its realm.
 */
const deliver = (
  state: State,
  kept: boolean,
  realm: RealmEntry | undefined,
  fact: Extract<Adapter.Fact, { readonly _tag: "ConsoleMessage" | "UncaughtException" }>
) => {
  if (realm === undefined) state.buffer.emit(fact)
  else if (kept && realm.pending) state.buffer.emit({ ...fact, realm: Option.none() })
  else state.buffer.emitFrom(realm, fact)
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

/**
 * Holds the end of a context of a cached iframe: its creation joins what was heard, and its end follows, so that what it
 * logged and threw meanwhile has a realm to be reported with. Returns whether that is all there is to do: a context whose
 * realm is still listed, as between the iframe's detach and its page's commit, also ends at once.
 */
const heldEnd = (state: State, target: TargetEntry, uniqueId: string, end: Deferrable): boolean => {
  const creation = target.cached === true ? target.contexts?.get(uniqueId) : undefined
  if (creation === undefined) return false
  target.contexts!.delete(uniqueId)
  ;(target.heard ??= []).push(creation, end)
  return !state.realmsByUnique.has(uniqueId)
}

/** Keeps the end of a context whose creation is kept, to end the context's realm in its turn. */
const keepEnd = (creation: Orphan, event: Event): void => {
  creation.over = true
  const destroyed = { executionContextUniqueId: creation.uniqueId } as Runtime.ExecutionContextDestroyedParams
  keeper(creation.of).orphans!.push({
    of: creation.of,
    ...deferred(destroyed, event, contextDestroyed),
    contextId: creation.contextId,
    uniqueId: undefined
  })
}

function contextDestroyed(params: Runtime.ExecutionContextDestroyedParams, event: Event): void {
  const { state, target } = event
  if (target === undefined || params.executionContextUniqueId === undefined) return
  if (heldEnd(state, target, params.executionContextUniqueId, deferred(params, event, contextDestroyed))) return
  target.contexts?.delete(params.executionContextUniqueId)
  for (const [id, uniqueId] of target.leftOut ?? []) {
    if (uniqueId === params.executionContextUniqueId) target.leftOut!.delete(id)
  }
  // A context whose creation is still kept may have logged, which takes its realm to report: its end is kept too, and
  // ends the realm in its turn
  const kept = keeper(target).orphans?.find((orphan) =>
    orphan.of === target && orphan.uniqueId === params.executionContextUniqueId
  )
  if (kept !== undefined) return keepEnd(kept, event)
  const realm = state.realmsByUnique.get(params.executionContextUniqueId)
  // Chromium destroys a closing page's realms before its session ends, and they end with the page
  if (realm !== undefined) removeRealm(state, realm, realmEnd(state, realm))
}

/** A console call reported without its realm, and so without its arguments. */
const goneCall = (
  params: Runtime.ConsoleAPICalledParams,
  page: L1Target.NavigableId,
  frame: L1Target.NavigableId | undefined,
  text: string,
  at: ReturnType<typeof Adapter.now>
): Adapter.Fact => {
  const stackTrace = Kit.stackFrames(params.stackTrace?.callFrames, 0)
  return {
    _tag: "ConsoleMessage",
    realm: Option.none(),
    args: undefined,
    message: new ConsoleMessage.ConsoleMessage({
      level: Kit.consoleLevel(params.type),
      text,
      location: Kit.topLocation(stackTrace),
      stackTrace,
      origin: { _tag: "Page", page },
      frame: Option.fromUndefinedOr(frame),
      source: { _tag: "Page", method: Kit.consoleMethod(params.type) },
      timestamp: EpochTime.fromMillis(params.timestamp),
      at
    })
  }
}

const formatted = (params: Runtime.ConsoleAPICalledParams): string =>
  ConsoleFormat.format(params.args.map(Kit.argumentOf("v8")))

/** Chromium's text for a call whose context is destroyed, which it sends as one string. */
const textOfGone = (params: Runtime.ConsoleAPICalledParams): string => {
  const first = params.args[0]?.value
  return params.args.length === 1 && typeof first === "string" ? first : formatted(params)
}

/** Whether a console call is Strider's own, the WebSocket capture's. */
const isCapture = (params: Runtime.ConsoleAPICalledParams): boolean => {
  const first = params.args[0]?.value
  return params.type === "debug" && typeof first === "string" && first.startsWith(captureMarker)
}

/**
 * Reports a console call whose context is destroyed, which Chromium sends with context 0 and its arguments as one
 * string. Nothing says which frame wrote it, so it is the page's, with no realm, frame, or arguments.
 */
const calledInGoneContext = (params: Runtime.ConsoleAPICalledParams, event: Event): void => {
  const { state, target } = event
  const page = target?.page
  if (target === undefined || page === undefined) return
  const at = Adapter.now()
  const report = (kept: boolean) => {
    if (callReportedBefore(target, params.timestamp, 0, event.received)) return
    const fact = goneCall(params, page.id, undefined, textOfGone(params), at)
    // A call never kept is held by a realm of its session not yet reported, which it was sent among. A kept one is
    // never handed to a pending realm, which would drop it if it ended
    const holding = kept ? undefined : pendingRealm()
    if (holding === undefined) state.buffer.emit(fact)
    else state.buffer.emitFrom(holding, fact)
  }
  const pendingRealm = () =>
    Array.from(state.realms.values()).findLast((realm) => realm.target === target && realm.pending)
  const waits = () => pendingRealm() !== undefined
  say(state, target, event.received, undefined, waits, report)
}

/**
 * The frame of a message whose session ended before its iframe was listed: the iframe's, if it is listed by now and the
 * message is of the iframe's own document.
 */
const frameLeft = (state: State, target: TargetEntry, own: boolean): L1Target.NavigableId | undefined =>
  own ? state.frames.get(target.targetId)?.id : undefined

/** {@link Deferrable.outlived} for a console call. */
const calledBeforeEnd = (params: Runtime.ConsoleAPICalledParams, event: Event) => {
  const at = Adapter.now()
  return (contexts: ReadonlyMap<number, HeardContext>) => {
    const { state, target } = event
    const page = target?.page
    if (target === undefined || page === undefined || isCapture(params)) return
    const contextId = params.executionContextId as number
    const context = contexts.get(contextId)
    const leftOut = context?.leftOut === true
    // A context the session never reported names nothing, as in a live session
    if (contextId !== 0 && context === undefined && !leftOut) return
    // One of another connection's world counts as reported, so that it isn't once it comes with context 0
    if (callReportedBefore(target, params.timestamp, contextId, event.received) || leftOut) return
    state.buffer.emit(goneCall(
      params,
      page.id,
      frameLeft(state, target, context?.frame === target.targetId),
      contextId === 0 ? textOfGone(params) : formatted(params),
      at
    ))
  }
}

const heardAfresh = (_params: unknown, { target }: Event) => {
  if (target !== undefined) replaying(target)
}

/** Whether an entry is one to report. */
const isReportable = (entry: Log.LogEntry): boolean =>
  // A worker's own console calls come again on its page's session as `worker` entries
  entry.source !== "worker" &&
  // With a timestamp of 0, Chromium's note of how many entries its full store no longer shows
  entry.timestamp !== 0

const entryId = (entry: Log.LogEntry): string =>
  contentId([entry.source, entry.level, entry.text, entry.url, entry.lineNumber])

const entryFact = (
  entry: Log.LogEntry,
  realm: RealmEntry | undefined,
  page: L1Target.NavigableId | undefined,
  frame: L1Target.NavigableId | undefined,
  at: ReturnType<typeof Adapter.now>
): Extract<Adapter.Fact, { readonly _tag: "ConsoleMessage" }> => {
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
  return {
    _tag: "ConsoleMessage",
    realm: Option.fromUndefinedOr(realm?.id),
    message: new ConsoleMessage.ConsoleMessage({
      level: entry.level === "verbose" ? "debug" : Kit.consoleLevel(entry.level),
      text: entry.text,
      location,
      stackTrace,
      origin: realm !== undefined ? { _tag: "Worker", realm: realm.id } : { _tag: "Page", page: page! },
      frame: Option.fromUndefinedOr(frame),
      source: { _tag: "Browser", category: categoryOf(entry) },
      timestamp: EpochTime.fromMillis(entry.timestamp),
      at
    })
  }
}

/** {@link Deferrable.outlived} for a `Log` entry, which names no context, and so is taken as the iframe's. */
const addedBeforeEnd = ({ entry }: Log.EntryAddedParams, event: Event) => {
  const at = Adapter.now()
  return () => {
    const { state, target } = event
    const page = target?.page
    if (target === undefined || page === undefined || !isReportable(entry)) return
    if (reportedBefore(target, "entry", entry.timestamp, entryId(entry), event.received)) return
    state.buffer.emit(entryFact(entry, undefined, page.id, frameLeft(state, target, true), at))
  }
}

const exceptionFact = (
  { exceptionDetails: details }: Runtime.ExceptionThrownParams,
  realm: RealmEntry | undefined,
  page: PageEntry | undefined,
  at: ReturnType<typeof Adapter.now>
): Extract<Adapter.Fact, { readonly _tag: "UncaughtException" }> => {
  const exception = details.exception
  // `Uncaught TypeError: …`, or with no exception object, as for a script from another origin without CORS or a
  // timer an evaluation set, `Uncaught a string`
  const text = details.text.replace(/^Uncaught (\(in promise\) )?/, "")
  const stackTrace = Kit.stackFrames(details.stackTrace?.callFrames, 0)
  const thrown = exceptionParts(exception, text, details.stackTrace?.callFrames)
  // A script that doesn't parse has no frames, and the details name its script and where it failed, 0-based
  const location = stackTrace.length > 0
    ? Kit.topLocation(stackTrace)
    : Option.map(Urls.reportedOption(details.url ?? ""), (url) => ({
      url,
      line: details.lineNumber + 1,
      column: details.columnNumber + 1,
      scriptId: details.scriptId === undefined ? Option.none() : Option.some(details.scriptId as string)
    }))
  return {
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
        : { _tag: "Page", page: page?.id ?? ("" as L1Target.NavigableId) },
      at
    })
  }
}

/** {@link Deferrable.outlived} for an exception, which names no frame once its realm is gone. */
const thrownBeforeEnd = (params: Runtime.ExceptionThrownParams, event: Event) => {
  const at = Adapter.now()
  return () => {
    const { state, target } = event
    if (target?.page === undefined) return
    const id = params.exceptionDetails.exceptionId
    if (reportedBefore(target, "exception", params.timestamp, id, event.received)) return
    state.buffer.emit(exceptionFact(params, undefined, target.page, at))
  }
}

export const register = (handlers: Kit.Handlers<Event>) =>
  handlers
    .on(Runtime.executionContextCreated, contextCreated)
    .on(Runtime.executionContextDestroyed, contextDestroyed)
    // A worker's realm goes too: a service worker started again on its session clears it before its new one
    .on(Runtime.executionContextsCleared, (params, event) => {
      const { state, target } = event
      // What is kept was said before this, and its realms go below. An out-of-process frame's session keeps with its
      // page's, which says more: only its own contexts end, each in its turn
      if (target !== undefined && keeper(target) === target) dropUnlisted(target, true)
      else if (target !== undefined) {
        for (const each of Array.from(keeper(target).orphans ?? [])) {
          if (each.of === target && each.uniqueId !== undefined && each.over !== true) keepEnd(each, event)
        }
      }
      // What Chromium keeps for the incoming document follows, which a cached iframe's session holds in order
      if (target?.cached === true) {
        const outlived = () => replaying(target)
        ;(target.heard ??= []).push(deferred(params, event, heardAfresh, { outlived, afresh: true }))
      } else heardAfresh(params, event)
      for (const uniqueId of Array.from(target?.contexts?.keys() ?? [])) {
        const destroyed = { executionContextUniqueId: uniqueId } as Runtime.ExecutionContextDestroyedParams
        heldEnd(state, target!, uniqueId, deferred(destroyed, event, contextDestroyed))
      }
      target?.contexts?.clear()
      if (target !== undefined) target.leftOut = undefined
      // With a traversal in flight, what follows on the page's session is the incoming document's
      const page = target?.kind === "page" ? target.page : undefined
      if (page !== undefined && leavingDocument(state, page)) page.swapping = true
      if (page !== undefined && traversing(state, page)) {
        // After what was kept is dropped above, which would report these before the page is restored
        handOverEnded(page, page.incoming ??= { kept: [], unlisted: [] })
      }
      for (const realm of Array.from(state.realms.values())) {
        if (realm.target === target) {
          removeRealm(state, realm, realmEnd(state, realm))
        }
      }
    })
    .on(Runtime.consoleAPICalled, function called(params, event) {
      const { state, target } = event
      if (target === undefined) return
      if (target.cached === true) {
        ;(target.heard ??= []).push(deferred(params, event, called, { outlived: calledBeforeEnd(params, event) }))
        return
      }
      // Strider's own call, which reaches here once no host bridge is there to take it: as a replay after its route
      // is released
      if (isCapture(params)) {
        const objectId = params.args[1]?.objectId
        if (objectId !== undefined) {
          state.buffer.later(Runtime.releaseObject({ objectId }).pipe(Protocol.on(target.session), Effect.ignore))
        }
        return
      }
      const contextId = params.executionContextId as number
      // Chromium's id for a context destroyed since the call. A worker's is left to find no realm
      if (contextId === 0 && (target.kind === "page" || target.kind === "iframe")) {
        calledInGoneContext(params, event)
        return
      }
      const key = contextKey(target, contextId)
      const listed = state.realmsByContext.get(key)
      // The frame of a message kept for one the model doesn't have
      const ofUnlisted = listed === undefined ? unlistedFrame(target, contextId) : undefined
      if (listed === undefined && ofUnlisted === undefined) {
        // Counted as reported, so that it isn't once it comes with context 0
        if (target.leftOut?.has(contextId)) callReportedBefore(target, params.timestamp, contextId, event.received)
        return
      }
      const at = Adapter.now()
      // Held from when it exists: a frame added meanwhile may be gone again by the time its call is reported
      let held = listed
      const takeRealm = () => {
        held ??= state.realmsByContext.get(key)
      }
      const report = (kept: boolean) => {
        takeRealm()
        const realm = held
        if (realm === undefined) {
          // The frame can be listed by now without the context's document: by its next one's commit, or by its new
          // process's session
          const frame = ofUnlisted === undefined ? undefined : state.frames.get(ofUnlisted)
          if (frame === undefined || callReportedBefore(target, params.timestamp, contextId, event.received)) return
          state.buffer.emit(goneCall(params, frame.page.id, frame.id, formatted(params), at))
          return
        }
        if (callReportedBefore(target, params.timestamp, contextId, event.received)) return
        const stackTrace = Kit.stackFrames(params.stackTrace?.callFrames, 0)
        // Only where a subscriber asked for them does a message keep its arguments, each object as a handle: a
        // service or shared worker's messages where its context's subscriber did
        const where = realm.frame !== undefined ? placement(realm.frame.page) : placementOf(state, realm.target)
        // None for a kept call whose realm is still pending, which names no realm (`deliver`)
        const args = !(kept && realm.pending) && where !== undefined &&
            state.registry.consoleArguments(where)
          ? {
            values: params.args.map((object): Adapter.RemoteValue => {
              const value = toRemoteValue(shallow(object), (loaderId) => state.documentsByLoader.get(loaderId)?.id)
              if (object.objectId === undefined) return value
              const handle = state.ids.handle()
              // One whose realm has ended since has nothing to name: a later use of it fails as `Gone`
              if (!realm.ended) {
                state.handles.set(handle, {
                  target: realm.target,
                  realm,
                  objectId: object.objectId,
                  group: undefined
                })
              }
              return withHandle(value, handle)
            }),
            release: (handles: ReadonlyArray<Adapter.HandleId>) => releaseHandles(state, handles)
          }
          : undefined
        deliver(state, kept, realm, {
          _tag: "ConsoleMessage",
          realm: Option.some(realm.id),
          args,
          message: new ConsoleMessage.ConsoleMessage({
            level: Kit.consoleLevel(params.type),
            text: formatted(params),
            location: Kit.topLocation(stackTrace),
            stackTrace,
            origin: realm.frame !== undefined
              ? { _tag: "Page", page: realm.frame.page.id }
              : { _tag: "Worker", realm: realm.id },
            frame: Option.fromUndefinedOr(realm.frame?.id),
            source: { _tag: "Page", method: Kit.consoleMethod(params.type) },
            timestamp: EpochTime.fromMillis(params.timestamp),
            at
          })
        })
      }
      const waits = () =>
        held !== undefined ? held.pending && !held.ended : unlistedFrame(target, contextId) !== undefined
      say(state, target, event.received, contextId, waits, report, takeRealm)
    })
    // What the browser itself writes to the console, such as a CSP violation, a blocked or failed load, or a
    // deprecation. An entry names no execution context, so it belongs to its worker or else to its page
    .on(Log.entryAdded, function added(params, event) {
      const { state, target } = event
      if (target === undefined) return
      if (target.cached === true) {
        ;(target.heard ??= []).push(deferred(params, event, added, { outlived: addedBeforeEnd(params, event) }))
        return
      }
      const entry = params.entry
      if (entry.args !== undefined && entry.args.length > 0) {
        const on = Protocol.on(target.session)
        for (const arg of entry.args) {
          if (arg.objectId !== undefined) {
            state.buffer.later(Runtime.releaseObject({ objectId: arg.objectId }).pipe(on, Effect.ignore))
          }
        }
      }
      if (!isReportable(entry)) return
      // Only a worker's target has a realm of its own
      const realm = target.realm
      const page = target.page
      if (realm === undefined && page === undefined) return
      const at = Adapter.now()
      const report = (kept: boolean) => {
        if (reportedBefore(target, "entry", entry.timestamp, entryId(entry), event.received)) return
        // An entry names no frame: it is its session's, an out-of-process frame's or else the page's main frame's
        // A session that ended while its entry was kept has no frame of its own: the iframe's is listed by now
        const own = target.frame ?? (target.kind === "iframe" ? state.frames.get(target.targetId) : undefined)
        const frame = realm !== undefined ? undefined : own?.id ?? page!.id
        deliver(state, kept, realm, entryFact(entry, realm, page?.id, frame, at))
      }
      say(state, target, event.received, undefined, () => false, report)
    })
    .on(Runtime.exceptionThrown, function thrownIn(params, event) {
      const { state, target } = event
      if (target === undefined) return
      if (target.cached === true) {
        ;(target.heard ??= []).push(deferred(params, event, thrownIn, { outlived: thrownBeforeEnd(params, event) }))
        return
      }
      const details = params.exceptionDetails
      const contextId = details.executionContextId as number | undefined
      const key = contextId === undefined ? undefined : contextKey(target, contextId)
      const listed = key === undefined ? target.realm : state.realmsByContext.get(key)
      const at = Adapter.now()
      // The frame of a message kept for one the model doesn't have
      const ofUnlisted = listed === undefined && contextId !== undefined
        ? unlistedFrame(target, contextId)
        : undefined
      let held = listed
      // Only one of a frame that wasn't listed as received: an id unknown otherwise names no realm later
      const takeRealm = () => {
        if (ofUnlisted !== undefined) held ??= state.realmsByContext.get(key!)
      }
      const report = (kept: boolean) => {
        takeRealm()
        const realm = held
        // Of a frame never listed. One listed without the context's document still has it reported
        if (realm === undefined && ofUnlisted !== undefined && !state.frames.has(ofUnlisted)) return
        if (reportedBefore(target, "exception", params.timestamp, details.exceptionId, event.received)) return
        const fact = exceptionFact(params, realm, target.page, at)
        // Read from the event alone: a read in the page would wait while it shows a dialog or runs a busy loop
        const objectId = details.exception?.objectId
        if (objectId !== undefined) {
          state.buffer.later(Runtime.releaseObject({ objectId }).pipe(Protocol.on(target.session), Effect.ignore))
        }
        deliver(state, kept, realm, fact)
      }
      const waits = () =>
        held !== undefined
          ? held.pending && !held.ended
          : contextId !== undefined && unlistedFrame(target, contextId) !== undefined
      say(state, target, event.received, contextId, waits, report, takeRealm)
    })

/**
 * The name, message and stack of an uncaught exception, from the event alone. For an Error, `name` and `message` are
 * the preview's own properties where it has them whole. Otherwise they come from the description, whose first line
 * V8 makes `name: message` from the error's current `name`, inherited or its own, whatever its `stack` reads, or from
 * its class's name where that `name` is empty, not a string, or the `Error` a subclass inherits. With no exception
 * object, as for a cross-origin script loaded without CORS or a timer started by evaluated code, `name` and `message`
 * come from the event's text (`name: message`, or `Error` and the text) and `stack` is built from `callFrames` under
 * that text, since nothing distinguishes an Error from another thrown value. When an exception object is sent, a thrown
 * value that isn't an Error, such as a string, `undefined`, a function or a plain object, reads as an Error whose
 * message is the value and has no stack.
 */
const exceptionParts = (
  exception: Runtime.RemoteObject | undefined,
  text: string,
  callFrames: ReadonlyArray<Runtime.CallFrame> | undefined
): {
  readonly name: string
  readonly message: string
  readonly stack: Option.Option<string>
} => {
  if (exception === undefined) {
    const colon = text.indexOf(": ")
    return {
      name: colon >= 0 ? text.slice(0, colon) : "Error",
      message: colon >= 0 ? text.slice(colon + 2) : text,
      stack: callFrames !== undefined && callFrames.length > 0
        ? Option.some(Kit.v8Stack(text, Kit.v8Frames(callFrames, 0)))
        : Option.none()
    }
  }
  if (exception.type !== "object" && exception.type !== "function") {
    return {
      name: "Error",
      message: exception.description ??
        (exception.type === "undefined" ? "undefined" : String(exception.value ?? exception.unserializableValue)),
      stack: Option.none()
    }
  }
  if (exception.subtype === "null") return { name: "Error", message: "null", stack: Option.none() }
  if (exception.type !== "object" || exception.subtype !== "error") {
    return { name: "Error", message: exception.description ?? "", stack: Option.none() }
  }
  const description = exception.description ?? text
  const ownProperty = (key: string) => exception.preview?.properties.find((each) => each.name === key)
  const own = (key: string) => {
    const property = ownProperty(key)
    return property !== undefined && property.type !== "object" && property.type !== "function" &&
        property.type !== "accessor" && property.value !== undefined
      ? property
      : undefined
  }
  const ownName = own("name")?.value
  const name = ownName !== undefined && !shortened(ownName) ? ownName : undefined
  const ownMessageProperty = own("message")
  const ownMessage = ownMessageProperty?.value
  const hint = stackHint(description, ownProperty("stack"))
  const message = ownMessageProperty !== undefined && ownMessageProperty.type === "string" && ownMessage !== undefined
    ? messageAt(description, ownMessage, name, hint, callFrames)
    : undefined
  if (message !== undefined) {
    return {
      name: name ?? description.slice(0, message.start - 2),
      message: description.slice(message.start, message.end),
      stack: description.startsWith(frameLine, message.end) ? Option.some(description) : Option.none()
    }
  }
  const frames = stackStart(description, name, hint, callFrames, exception.preview !== undefined)
  const head = description.slice(0, frames)
  const stack = frames < description.length ? Option.some(description) : Option.none()
  // An empty or non-string own message isn't in the description, so `head` is the bare name and must not split on `: `
  if (ownMessage !== undefined && !shortened(ownMessage)) {
    return { name: name ?? head, message: ownMessage, stack }
  }
  if (ownMessage === undefined && name !== undefined && head === name) {
    return { name, message: "", stack }
  }
  const colon = head.indexOf(": ")
  // An Error with no message renders as its bare name
  return {
    name: name ?? (colon >= 0 ? head.slice(0, colon) : head),
    message: colon >= 0 ? head.slice(colon + 2) : "",
    stack
  }
}

const frameLine = "\n    at "
const v8FrameLine = /^    at .+(?::\d+:\d+\)?| \((?:<anonymous>|native)\))$/

/**
 * Whether a preview string has V8's shortened shape (100 UTF-16 code units with `…` at index 50), which covers both
 * strings past 100 code units and a literal 100-code-unit string with `…` at index 50.
 */
const shortened = (value: string): boolean => value.length === 100 && value[50] === "…"

type StackHint =
  | { readonly _tag: "Exact"; readonly index: number }
  | {
    readonly _tag: "Prefix"
    readonly header: string
    readonly prefix: string
    readonly exact: string
    readonly maxIndex: number
  }
  | {
    readonly _tag: "Unknown"
    readonly headerPrefix: string | undefined
    readonly maxIndex: number | undefined
  }

/**
 * Whether `description` at `index` can be the appended tail of a shortened `ownStack` `Prefix` hint: an actual
 * over-100-character stack starts before `hint.maxIndex` with `hint.prefix`, while a literal 100-character stack
 * with `…` at index 50 starts at `hint.maxIndex` and matches `hint.exact` verbatim.
 */
const matchesPrefix = (
  description: string,
  hint: Extract<StackHint, { readonly _tag: "Prefix" }>,
  index: number
): boolean =>
  index < hint.maxIndex
    ? description.startsWith(hint.prefix, index)
    : index === hint.maxIndex && description.startsWith(hint.exact, index)

/** Whether `index` in `description` is a valid boundary for V8's appended stack frames under `hint`. */
const matchesStackBoundary = (
  description: string,
  hint: StackHint,
  index: number
): boolean => {
  switch (hint._tag) {
    case "Exact":
      return index === hint.index
    case "Prefix":
      return matchesPrefix(description, hint, index)
    case "Unknown":
      return hint.maxIndex !== undefined
        ? index <= hint.maxIndex && description.startsWith(frameLine, index)
        : index === description.length || description.startsWith(frameLine, index)
  }
}

/**
 * What an Error preview's own `stack` property tells us about where V8 appended stack frames to `description`: V8
 * appends `e.stack.slice(e.stack.indexOf("\n    at "))` only when `e.stack` is a primitive string containing
 * `"\n    at "`. Any non-string own `stack` (objects including `null` and boxed strings, functions, user accessors,
 * and non-string primitives) causes V8 to append no frames (`Exact` at `description.length`). For a shortened-shape
 * string `stack`, `!description.endsWith(stackSuffix)` still yields `Exact` when `stackPrefix` has no `"\n    at "`
 * and `stackSuffix` either has no `"\n    at "` or ends `description` from its first `"\n    at "`. Otherwise,
 * `Prefix` carries the header before its first `"\n    at "` alongside the frame prefix, and `Unknown` retains both
 * the 50-character `headerPrefix` and the upper bound `maxIndex` of any `"\n    at "` visible in `stackSuffix`.
 */
const stackHint = (
  description: string,
  ownStackProperty: Runtime.PropertyPreview | undefined
): StackHint => {
  if (ownStackProperty === undefined) return { _tag: "Unknown", headerPrefix: undefined, maxIndex: undefined }
  if (ownStackProperty.type !== "string") return { _tag: "Exact", index: description.length }
  const ownStack = ownStackProperty.value
  if (ownStack === undefined) return { _tag: "Unknown", headerPrefix: undefined, maxIndex: undefined }
  if (!shortened(ownStack)) {
    const at = ownStack.indexOf(frameLine)
    if (at < 0) return { _tag: "Exact", index: description.length }
    const tail = ownStack.slice(at)
    return description.endsWith(tail)
      ? { _tag: "Exact", index: description.length - tail.length }
      : { _tag: "Unknown", headerPrefix: undefined, maxIndex: undefined }
  }
  const stackPrefix = ownStack.slice(0, 50)
  const stackSuffix = ownStack.slice(51)
  const at = stackPrefix.indexOf(frameLine)
  const suffixAt = stackSuffix.indexOf(frameLine)
  if (!description.endsWith(stackSuffix)) {
    if (at >= 0) return { _tag: "Unknown", headerPrefix: undefined, maxIndex: undefined }
    if (suffixAt < 0) return { _tag: "Exact", index: description.length }
    const tail = stackSuffix.slice(suffixAt)
    return description.endsWith(tail)
      ? { _tag: "Exact", index: description.length - tail.length }
      : { _tag: "Unknown", headerPrefix: undefined, maxIndex: undefined }
  }
  if (at >= 0) {
    return {
      _tag: "Prefix",
      header: stackPrefix.slice(0, at),
      prefix: stackPrefix.slice(at),
      exact: ownStack.slice(at),
      maxIndex: description.length - (100 - at)
    }
  }
  return {
    _tag: "Unknown",
    headerPrefix: stackPrefix,
    maxIndex: suffixAt >= 0 ? description.length - (stackSuffix.length - suffixAt) : undefined
  }
}

/**
 * Whether `e.stack` could have included the error's message before its first `"\n    at "` so that V8's
 * `description` repeats the message's tail after `firstFrame`. When `ownStack`'s header disagrees with the message
 * prefix in `description` (for example, an inherited `E.prototype.message` whose V8 `stack` starts with bare
 * `"Error\n    at ..."`, or a rewritten stack with an unrelated header), no repeated tail can exist.
 */
const canRepeatTail = (
  description: string,
  hint: StackHint,
  firstFrame: number,
  messageStart: number | undefined
): boolean => {
  if (messageStart === undefined || messageStart > firstFrame || hint._tag === "Exact") return false
  if (hint._tag === "Prefix") {
    const msgBefore = description.slice(messageStart, firstFrame)
    return hint.header === msgBefore || hint.header.endsWith(`: ${msgBefore}`)
  }
  if (hint.headerPrefix === undefined) return true
  const msg = description.slice(messageStart)
  if (msg.startsWith(hint.headerPrefix) || description.startsWith(hint.headerPrefix)) return true
  for (
    let colon = hint.headerPrefix.indexOf(": ");
    colon >= 0;
    colon = hint.headerPrefix.indexOf(": ", colon + 1)
  ) {
    if (msg.startsWith(hint.headerPrefix.slice(colon + 2))) return true
  }
  return false
}

const isNativeFrameLine = (line: string): boolean => line.endsWith(" (<anonymous>)") || line.endsWith(" (native)")

const matchesCallFrame = (line: string, frame: Runtime.CallFrame): boolean => {
  const lineNumber = frame.lineNumber + 1
  const columnNumber = frame.columnNumber + 1
  if (lineNumber <= 0 && columnNumber <= 0) return line.startsWith("    at ")
  const place = `${frame.url === "" ? "<anonymous>" : frame.url}:${lineNumber}:${columnNumber}`
  return line.endsWith(` ${place}`) || line.endsWith(`(${place})`) || line.endsWith(`, ${place})`)
}

/**
 * Offset in `description` where the real V8 stack frames matching `details.stackTrace.callFrames` begin. Walks
 * backward over trailing contiguous `"\n    at "` lines, skipping native frames omitted from `callFrames` after the
 * top frame matches. Prefers the earliest trailing offset matching every frame in `callFrames`; falls back to
 * `firstFrame` when `description`'s complete frame list starts at `firstFrame` and matches either a prefix of
 * `callFrames` (e.g. `Error.stackTraceLimit` truncation) or a trailing suffix of `callFrames` (e.g. a stack captured
 * with `Error.captureStackTrace(tmp, leaf)` that omits leading throw-site frames).
 */
const realFramesStart = (
  description: string,
  firstFrame: number,
  callFrames: ReadonlyArray<Runtime.CallFrame> | undefined
): number | undefined => {
  if (callFrames === undefined || callFrames.length === 0) return undefined
  const offsets: Array<number> = []
  const lines: Array<string> = []
  let lineEnd = description.length
  while (lineEnd > 0) {
    const nl = description.lastIndexOf("\n", lineEnd - 1)
    if (nl < 0 || !description.startsWith(frameLine, nl)) break
    offsets.push(nl)
    lines.push(description.slice(nl + 1, lineEnd))
    lineEnd = nl
  }
  if (offsets.length === 0) return undefined
  offsets.reverse()
  lines.reverse()
  const matchFrom = (start: number, frameOffset = 0): number | undefined => {
    let frameIndex = frameOffset
    for (let i = start; i < lines.length; i++) {
      const line = lines[i]!
      if (frameIndex < callFrames.length && matchesCallFrame(line, callFrames[frameIndex]!)) {
        frameIndex++
        continue
      }
      if (frameIndex > frameOffset && isNativeFrameLine(line)) continue
      return undefined
    }
    return frameIndex > frameOffset ? frameIndex : undefined
  }
  for (let start = 0; start < lines.length; start++) {
    if (matchFrom(start) === callFrames.length) return offsets[start]
  }
  if (offsets[0] === firstFrame) {
    if (matchFrom(0) !== undefined) return offsets[0]
    for (let frameOffset = 1; frameOffset < callFrames.length; frameOffset++) {
      if (matchFrom(0, frameOffset) === callFrames.length) return offsets[0]
    }
  }
  return undefined
}

/** Whether every line in a candidate repeated tail has V8's location-frame or native-frame shape. */
const allV8Frames = (tail: string): boolean =>
  tail.startsWith(frameLine) && tail.slice(1).split("\n").every((line) => v8FrameLine.test(line))

/**
 * Where V8's appended stack frames start in `description` when `message` wasn't matched from the preview (`0` to
 * `description.length`, where `description.length` means no frames were appended). Uses `stackHint`, `callFrames`,
 * and `canRepeatTail` so repeated recursive frames are not absorbed into `message`, while genuine V8 repeated-tail
 * messages split at the boundary between the message and its echoed tail: when `realFramesStart` cannot locate the
 * real frames and `stackHint` resolves to neither a known boundary (`Exact`, whether unshortened or resolved from
 * `!description.endsWith(stackSuffix)`) nor a shortened `Prefix` reaching past the first frame, a repeated tail of V8
 * location-frame lines is byte-for-byte indistinguishable on the wire from a copied recursive stack, so
 * `!allV8Frames(tail)` resolves the tie by treating those lines as stack frames (`firstFrame`).
 */
const stackStart = (
  description: string,
  name: string | undefined,
  hint: StackHint,
  callFrames: ReadonlyArray<Runtime.CallFrame> | undefined,
  previewed: boolean
): number => {
  if (hint._tag === "Exact") return hint.index
  const firstFrame = description.indexOf(frameLine)
  if (firstFrame < 0) return description.length
  const colon = name !== undefined && description.startsWith(`${name}: `)
    ? name.length
    : description.indexOf(": ")
  const messageStart = colon >= 0 && colon + 2 <= firstFrame ? colon + 2 : undefined
  const boundary = hint._tag === "Prefix" ? hint.prefix : frameLine
  const maxStart = hint.maxIndex ?? description.length
  const matchesHint = (index: number): boolean => matchesStackBoundary(description, hint, index)
  const repeatable = canRepeatTail(description, hint, firstFrame, messageStart)
  const realStart = realFramesStart(description, firstFrame, callFrames)
  if (realStart !== undefined) {
    if (repeatable && firstFrame < realStart) {
      const length = realStart - firstFrame
      if (length % 2 === 0) {
        const half = length / 2
        const end = firstFrame + half
        if (
          description.slice(firstFrame, end) === description.slice(end, realStart) &&
          matchesHint(end)
        ) {
          return end
        }
      }
    }
    if (matchesHint(realStart)) return realStart
  }
  if (repeatable) {
    // V8 builds an Error's description as `name: message` plus `stack` from its first `\n    at `; when `message`
    // itself contains `\n    at `, the tail from that line repeats verbatim right after the message.
    for (
      let end = description.indexOf(boundary, firstFrame + frameLine.length);
      end >= 0 && end <= maxStart;
      end = description.indexOf(boundary, end + 1)
    ) {
      if (!matchesHint(end)) continue
      const tail = description.slice(firstFrame, end)
      const after = end + tail.length
      // Without a preview of the error, as in an evaluation's reply, frames must follow the repeat: one that ends the
      // description can as well be lines a replaced `stack` repeats. An uncaught exception's preview keeps it
      const followed = previewed
        ? after === description.length || description.startsWith(frameLine, after)
        : description.startsWith(frameLine, after) && v8FrameLine.test(description.slice(after + 1).split("\n", 1)[0]!)
      if (
        !allV8Frames(tail) &&
        description.startsWith(tail, end) &&
        followed &&
        !description.startsWith(tail, after)
      ) {
        return end
      }
    }
  }
  if (hint._tag === "Prefix") {
    const at = description.indexOf(hint.prefix)
    if (at >= 0 && matchesPrefix(description, hint, at)) return at
  }
  return firstFrame
}

/**
 * Where an Error's message is in its description, after `name: `, from the preview's message, whole or shortened: it
 * ends where the frames start, or at the end, so a message line that looks like a frame stays in it. Combines
 * `stackHint`, `callFrames`, `canRepeatTail`, and `allV8Frames` so duplicated top frames are not absorbed into a
 * shortened message while genuine repeated-tail messages keep their full text: when `realFramesStart` and
 * `ownStack`'s preview cannot disambiguate a shortened message where both `firstFrame` and a later repeated V8
 * location-frame boundary produce the same shortened 100-character message preview (over 100 characters, or an exact
 * 100-character literal with `…` at index 50), `!allV8Frames(tail)` resolves the wire-ambiguous tie by treating
 * those repeated frame lines as stack frames rather than message text.
 */
const messageAt = (
  description: string,
  message: string,
  name: string | undefined,
  hint: StackHint,
  callFrames: ReadonlyArray<Runtime.CallFrame> | undefined
): { readonly start: number; readonly end: number } | undefined => {
  // An empty message leaves nothing to find; the description is then the bare name
  if (message === "") return undefined
  const [prefix, suffix] = shortened(message) ? [message.slice(0, 50), message.slice(51)] : [message, undefined]
  const match = (found: number): { readonly start: number; readonly end: number } | undefined => {
    const start = found + 2
    if (suffix === undefined) {
      const end = start + prefix.length
      return matchesStackBoundary(description, hint, end) ? { start, end } : undefined
    }
    const fitsMessage = (end: number): boolean =>
      end - start > 100
        ? description.startsWith(suffix, end - suffix.length)
        : end - start === 100 && description.startsWith(message, start)
    if (hint._tag === "Exact") {
      return fitsMessage(hint.index) ? { start, end: hint.index } : undefined
    }
    const fitsBoundary = (end: number): boolean => matchesStackBoundary(description, hint, end)
    const maxEnd = hint.maxIndex ?? description.length
    const firstFrame = description.indexOf(frameLine, start)
    if (firstFrame >= 0) {
      const firstFrameFits = fitsMessage(firstFrame) && fitsBoundary(firstFrame)
      const repeatable = canRepeatTail(description, hint, firstFrame, start)
      const realStart = realFramesStart(description, firstFrame, callFrames)
      if (realStart !== undefined) {
        if (repeatable && firstFrame < realStart) {
          const length = realStart - firstFrame
          if (length % 2 === 0) {
            const half = length / 2
            const end = firstFrame + half
            if (
              fitsMessage(end) &&
              fitsBoundary(end) &&
              description.slice(firstFrame, end) === description.slice(end, realStart)
            ) {
              return { start, end }
            }
          }
        }
        if (fitsMessage(realStart) && fitsBoundary(realStart)) {
          return { start, end: realStart }
        }
      }
      if (repeatable) {
        // V8 builds an Error's description as `name: message` plus `stack` from its first `\n    at `; when `message`
        // itself contains `\n    at `, the tail from that line repeats verbatim right after the message.
        const searchFrom = Math.min(maxEnd, description.length) - suffix.length
        if (searchFrom >= start + prefix.length + 1) {
          for (
            let at = description.lastIndexOf(suffix, searchFrom);
            at >= start + prefix.length + 1;
            at = description.lastIndexOf(suffix, at - 1)
          ) {
            const end = at + suffix.length
            if (end <= firstFrame) break
            if (!fitsMessage(end) || !fitsBoundary(end)) continue
            const tail = description.slice(firstFrame, end)
            const after = end + tail.length
            if (
              (!firstFrameFits || !allV8Frames(tail)) &&
              description.startsWith(tail, end) &&
              (after === description.length || description.startsWith(frameLine, after))
            ) {
              return { start, end }
            }
          }
        }
      }
    }
    const maxAt = maxEnd - suffix.length
    for (
      let at = description.indexOf(suffix, start + prefix.length + 1);
      at >= 0 && at <= maxAt;
      at = description.indexOf(suffix, at + 1)
    ) {
      const end = at + suffix.length
      if (fitsMessage(end) && fitsBoundary(end)) return { start, end }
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

const matchesWorld = (realm: RealmEntry, world: Adapter.World): boolean =>
  realm.world._tag === world._tag &&
  (world._tag === "Main" || (realm.world._tag === "Isolated" && realm.world.name === world.name))

let mainWorldGroups = 0

/**
 * Has Chromium make a child frame's main world, if it hasn't yet, by resolving the frame's document node with no
 * context, which Chromium does in that frame's main world. A frame its session has no parent document for is the
 * session's top frame, whose main world is made as it commits. Each command can be interrupted; the node is resolved
 * into an object group of its own, released after on the same session, which handles commands in order, so an object
 * whose reply comes after an interruption is released too.
 */
const createMainWorld = (state: State, frame: FrameEntry): Effect.Effect<void, Protocol.ProtocolError> => {
  const parent = frame.parent
  if (parent === undefined || parent.owner !== frame.owner) return Effect.void
  const on = Protocol.on(frame.owner.session)
  const objectGroup = `__strider_main_world_${++mainWorldGroups}`
  let resolving = false
  const release = Effect.suspend(() => {
    // A closing connection owns teardown of its realms; never start unowned work or wait here.
    if (!resolving || state.cleanupScope.state._tag === "Closed") return Effect.void
    const work = Runtime.releaseObjectGroup({ objectGroup }).pipe(
      on,
      Effect.ignore,
      Operation.detached,
      Effect.interruptible
    )
    return Effect.asVoid(Effect.forkIn(work, state.cleanupScope, { startImmediately: true }))
  })
  return Effect.gen(function*() {
    const { backendNodeId } = yield* DOM.getFrameOwner({ frameId: frame.frameId as Page.FrameId }).pipe(on)
    const { node } = yield* DOM.describeNode({ backendNodeId }).pipe(on)
    const content = node.contentDocument?.backendNodeId
    if (content === undefined) return
    resolving = true
    yield* DOM.resolveNode({ backendNodeId: content, objectGroup }).pipe(on)
  }).pipe(Effect.ensuring(release))
}

/** Finds or creates a document's realm without waiting for held facts to reach the model. */
export const ensureRealm = Effect.fnUntraced(function*(state: State, id: L1Target.DocumentId, world: Adapter.World) {
  const document = yield* documentOf(state, id)
  const find = () => [...document.realms].find((realm) => !realm.ended && matchesWorld(realm, world))
  const replaced = () => Kit.gone({ _tag: "Document", id }, new L1Target.DocumentReplaced({}))
  if (world._tag === "Main") {
    // Chromium makes a target's top document's main world as it commits, but a child frame's only on its first use:
    // one whose script ran has it, while one whose `javascript:` source the page's policy blocked never gets it.
    // Resolving the child's document node with no context makes it there, without running script in the page.
    // A command's failure fails the lookup while the document is live with no main realm, since none may come.
    if (find() === undefined) {
      yield* createMainWorld(state, document.frame).pipe(
        Effect.catch((error) =>
          Effect.gen(function*() {
            yield* document.frame.owner.session.drainObserved
            if (!state.documents.has(id)) return yield* Effect.fail(replaced())
            if (find() === undefined) return yield* Effect.fail(Kit.protocolError(error))
          })
        )
      )
    }
    // The main world's realm is reported as it's made: wait for it, or the document's end
    const found = yield* state.buffer.waitFor(() =>
      find() ?? (state.documents.has(id) ? undefined : ("ended" as const))
    )
    return found === "ended" ? yield* Effect.fail(replaced()) : found.id
  }
  const existing = find()
  if (existing !== undefined) return existing.id
  const frame = document.frame
  const { executionContextId } = yield* Kit.protocol(
    Page.createIsolatedWorld({
      frameId: frame.frameId as Page.FrameId,
      worldName: WorldNames.wire(state.worlds, world.name)
    }).pipe(
      Protocol.on(frame.owner.session)
    )
  )
  yield* frame.owner.session.drainObserved
  const created = state.realmsByContext.get(contextKey(frame.owner, executionContextId as number))
  // The creation is addressed to the frame, not the document: a commit meanwhile makes the new realm the
  // replacement's, which is not the realm asked for, and the requested document is gone.
  if (created === undefined || created.ended || !state.documents.has(id) || !document.realms.has(created)) {
    return yield* Effect.fail(replaced())
  }
  return created.id
})

export const realm = Effect.fnUntraced(function*(state: State, id: L1Target.DocumentId, world: Adapter.World) {
  const found = yield* ensureRealm(state, id, world)
  yield* Responses.waitDelivered(
    state,
    world._tag === "Main" ? "Runtime.executionContextCreated" : "Page.createIsolatedWorld"
  )
  const document = yield* documentOf(state, id)
  const entry = yield* realmOf(state, found)
  if (!document.realms.has(entry) || !matchesWorld(entry, world)) {
    return yield* Effect.fail(Kit.gone({ _tag: "Document", id }, new L1Target.DocumentReplaced({})))
  }
  return entry.id
})

/**
 * Chromium makes no world in a process a dialog blocks. Every dialog is reported on the page's session, so the frame
 * that opened it says which process that is, and only a frame of the same session is known to share it. A frame with a
 * session of its own may run in another process whatever its site or origin, as under Document-Isolation-Policy, so
 * neither is used. A dialog whose frame isn't known doesn't count: the world may be made.
 */
export const worldHeld = (state: State, id: L1Target.DocumentId, world: Adapter.World) => {
  const document = state.documents.get(id)
  if (document === undefined || [...document.realms].some((realm) => !realm.ended && matchesWorld(realm, world))) {
    return false
  }
  return [...state.obligations.values()].some((obligation) =>
    obligation._tag === "Prompt" && obligation.target.page === document.frame.page &&
    obligation.frame?.owner === document.frame.owner
  )
}

/** An argument a call of its own makes: what `Argument.make` is passed. */
interface Making {
  readonly make: Array<Runtime.CallArgument>
}

/** The frame a realm runs under: its own, or for a worker that of the iframe that started it. */
const frameUnder = (realm: RealmEntry): FrameEntry | undefined => {
  if (realm.frame !== undefined) return realm.frame
  for (let target = realm.target.attachedBy; target !== undefined; target = target.attachedBy) {
    if (target.frame !== undefined) return target.frame
  }
  return undefined
}

/**
 * Whether a script call in the realm must wait: Chromium drops a page from its back/forward cache when script runs in
 * it, and an iframe or worker with a session of its own is usable until the page's commit is folded. It waits from the
 * response for the page's next document, which comes before Chromium starts to switch, and where a navigation has no
 * response, from the clear of the page's contexts. A worker of an iframe that commit removed waits for its own end.
 */
const callHeld = (state: State, page: PageEntry, realm: RealmEntry): boolean => {
  if (realm.ended) return false
  for (let frame = frameUnder(realm); frame !== undefined; frame = frame.parent) {
    if (frame.removed) return true
    // The incoming document's own
    if (frame.incoming) return false
  }
  return Array.from(state.navigables.get(page.id)?.navigations.values() ?? []).some((navigation) =>
    !navigation.sameDocument && !navigation.ended && (navigation.responded || page.swapping === true)
  )
}

const runEvaluate = Effect.fnUntraced(function*(
  state: State,
  id: L1Target.RealmId,
  call: Adapter.EvaluationCall,
  waitForDelivery: boolean
) {
  // A dedicated worker's evaluations wait until its script has loaded or it has ended (`attached` / `workerGate` in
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
  // The arguments made in calls of their own
  const made = new Set<string>()
  const resultIds = new Set<string>()
  let cleanup: Fiber.Fiber<void> | undefined
  const releaseObjects = (ids: ReadonlySet<string>): Effect.Effect<Fiber.Fiber<void> | undefined> =>
    Effect.suspend(() => {
      // A closing connection owns teardown of its realms; never start unowned work or wait here.
      if (ids.size === 0 || state.cleanupScope.state._tag === "Closed") return Effect.succeed(undefined)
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
      return Effect.forkIn(work, state.cleanupScope, { startImmediately: true })
    })
  const handoff = Effect.suspend(() => {
    const ids = new Set([...nodes.values(), ...made, ...resultIds])
    return releaseObjects(ids).pipe(
      Effect.tap((fiber) =>
        Effect.sync(() => {
          cleanup = fiber
        })
      ),
      Effect.asVoid
    )
  })
  // Chromium may never answer a call into a realm that ends, so a followed call ends with its realm. Any other waits
  // for its reply, which can follow its context's end and still be a result or the page's own exception
  const endsWithRealm = yield* ProtocolClient.EndsWithRealm
  const inRealm = <A, E, R>(wait: Effect.Effect<A, E, R>) =>
    !endsWithRealm ? wait : Effect.raceFirst(
      wait,
      state.buffer.waitFor(() => realm.ended ? true : undefined).pipe(
        Effect.andThen(Effect.suspend(() => Effect.fail(Kit.realmGone(realm, closingOf(state, realm)))))
      )
    )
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
      // The page's own session is moved to the incoming document, so only the others need holding
      const owner = realm.target.page
      const awaitPage = owner === undefined || realm.target === owner.target ? undefined : Effect.suspend(() => {
        // Nothing runs between this check and the send of a call that isn't held
        if (!callHeld(state, owner, realm)) return Effect.void
        return state.buffer.waitFor(() => callHeld(state, owner, realm) ? undefined : true).pipe(
          BrowserClock.until(at),
          Effect.flatMap((released) => {
            if (Option.isNone(released)) {
              const reason = new Protocol.NoReply({ method: "Runtime.callFunctionOn", timeout })
              return Effect.fail(failed(new Protocol.ProtocolError({ reason })))
            }
            return realm.ended ? Effect.fail(Kit.realmGone(realm, closingOf(state, realm))) : Effect.void
          })
        )
      })
      const dispatch = (params: Runtime.CallFunctionOnParams) =>
        Runtime.callFunctionOn(params).pipe(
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
          inRealm,
          restore
        )
      const send = (params: Runtime.CallFunctionOnParams) =>
        awaitPage === undefined
          ? dispatch(params)
          : awaitPage.pipe(restore, Effect.andThen(dispatch(params)))
      const handle = (handle: Adapter.HandleId): Runtime.CallArgument | undefined => {
        const entry = state.handles.get(handle)
        return entry === undefined ? undefined : { objectId: entry.objectId as Runtime.RemoteObjectId }
      }
      // Every handle and node is looked up before anything more is sent, so one released meanwhile isn't lost
      const args = yield* Effect.forEach(call.arguments, (local) =>
        Kit.argument<Runtime.CallArgument | Making>(local, {
          ids: state.ids,
          realm: id,
          value: (value) => {
            // Decided from values, never callback source: ordinary engine requests are strings
            if (!requiresDecoder(value)) return value.type === "undefined" ? {} : { value: Kit.plain(value) }
            const encoded = Kit.withReferences(value)
            // An expression can't refer to a handle, so an argument that holds one is made by a call
            if (encoded.handles.length > 0) {
              // A literal, as below, so the encoding's own depth isn't the message's
              return {
                make: [
                  { unserializableValue: `(${JSON.stringify(encoded.value)})` },
                  ...encoded.handles.map((nested) => handle(nested)!)
                ]
              }
            }
            // Chromium evaluates this as an expression, as it does a `value`'s JSON, before it calls the function
            return { unserializableValue: `(${Argument.decoder})(${JSON.stringify(encoded.value)})` }
          },
          handle,
          node: (node) => {
            const objectId = nodes.get(node.binding)
            return objectId === undefined ? undefined : { objectId: objectId as Runtime.RemoteObjectId }
          }
        }))
      // The function is called as it is, never from inside one of the library's, which a stack would show
      const invoke = Effect.gen(function*() {
        const passed: Array<Runtime.CallArgument> = []
        for (const argument of args) {
          if (!("make" in argument)) {
            passed.push(argument)
            continue
          }
          const making = yield* send({
            functionDeclaration: Argument.make,
            uniqueContextId: realm.uniqueId,
            arguments: argument.make,
            awaitPromise: false,
            userGesture: false,
            returnByValue: false,
            serializationOptions: { serialization: "idOnly" }
          })
          if (making.exceptionDetails !== undefined) return making
          const objectId = making.result.objectId!
          made.add(objectId)
          passed.push({ objectId })
        }
        return yield* send({
          functionDeclaration: call.functionDeclaration,
          uniqueContextId: realm.uniqueId,
          arguments: passed,
          awaitPromise: call.awaitPromise,
          userGesture: call.userActivation,
          ...(call.group === undefined ? {} : { objectGroup: call.group }),
          returnByValue: false,
          serializationOptions: call.result === "value"
            ? { serialization: "deep", maxDepth: 64 }
            : { serialization: "idOnly" }
        })
      })
      const reply = yield* invoke
      if (call.result === "handle" || (call.result === "value" && call.releaseResult === true)) {
        if (reply.result.objectId !== undefined) resultIds.add(reply.result.objectId)
        const exception = reply.exceptionDetails?.exception?.objectId
        if (exception !== undefined) resultIds.add(exception)
      }
      if (waitForDelivery && state.buffer.hasPending()) {
        // Any facts folded before the reply that a held document response kept back must reach the model before the
        // evaluation returns. Handle objects stay in `resultIds` until ownership transfers below, so a deadline,
        // interruption, or realm end releases any un-handed object through `handoff` without registering a handle.
        yield* Responses.waitDelivered(state, "Runtime.callFunctionOn", { at, timeout }).pipe(inRealm, restore)
      }
      const transferred = call.result === "handle"
        ? reply.exceptionDetails !== undefined
          ? reply.exceptionDetails.exception?.objectId
          : reply.result.objectId
        : undefined
      if (transferred !== undefined) {
        if (realm.ended || !state.realms.has(id)) {
          return yield* Effect.fail(Kit.realmGone(realm, closingOf(state, realm)))
        }
        resultIds.delete(transferred)
      }
      return { reply, transferred }
    }).pipe(
      // Un-handed objects are released while masked; the caller's finalizer never waits for the browser.
      Effect.ensuring(handoff),
      Effect.flatMap(({ reply, transferred }) =>
        Effect.gen(function*() {
          if (cleanup !== undefined) {
            yield* restore(Fiber.await(cleanup)).pipe(
              Effect.onInterrupt(() =>
                transferred === undefined ? Effect.void : Effect.asVoid(releaseObjects(new Set([transferred])))
              )
            )
          }
          if (transferred !== undefined && (realm.ended || !state.realms.has(id))) {
            yield* releaseObjects(new Set([transferred]))
            return yield* Effect.fail(Kit.realmGone(realm, closingOf(state, realm)))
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
            // From the reply alone: another read could wait behind a dialog or a busy page
            const parts = details.exception?.subtype === "error"
              ? exceptionParts(
                details.exception,
                details.text.replace(/^Uncaught (\(in promise\) )?/, ""),
                details.stackTrace?.callFrames
              )
              : undefined
            return {
              _tag: "Exception",
              ...(parts === undefined ? {} : { error: { name: parts.name, message: parts.message } }),
              text: details.exception?.description ?? details.text,
              exception: details.exception === undefined ? { type: "undefined" } : value(details.exception),
              stack: Option.fromUndefinedOr(details.exception?.description)
            } satisfies Adapter.RemoteResult
          }
          return { _tag: "Value", value: value(reply.result) } satisfies Adapter.RemoteResult
        })
      )
    )
  )
})

/** Evaluates in a realm without waiting for held facts to reach the model; for adapter-internal callers. */
export const evaluateNow = (state: State, id: L1Target.RealmId, call: Adapter.EvaluationCall) =>
  runEvaluate(state, id, call, false)

export const evaluate = (state: State, id: L1Target.RealmId, call: Adapter.EvaluationCall) =>
  runEvaluate(state, id, call, true)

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
    if (target.ended || rendererGone(target)) return Effect.void
    const on = Protocol.on(target.session)
    return (released._tag === "Group"
      ? Runtime.releaseObjectGroup({ objectGroup: released.group }).pipe(on)
      : Runtime.releaseObject({ objectId: released.handle.objectId as Runtime.RemoteObjectId }).pipe(on)).pipe(
        Effect.ignore
      )
  }, { concurrency: "unbounded", discard: true })

/**
 * A round trip on the frame's session: `Runtime.getIsolateId` changes nothing, and once its reply is in, the
 * worker folds every event received before it, on any session of the connection, and waits for any held facts to
 * reach the model. Because `settled` has error type `never`, inside an operation `boundedAdapter.ts` interrupts the
 * delivery wait at the active operation's deadline (`ProtocolClient.CommandDeadline`); outside an operation, the wait
 * runs under `Protocol.CommandTimeout` and ignores expiry so it still returns cleanly.
 */
export const settled = Effect.fnUntraced(function*(state: State, id: L1Target.NavigableId) {
  const frame = yield* Effect.option(frameById(state, id))
  if (Option.isSome(frame)) yield* Effect.ignore(Runtime.getIsolateId().pipe(Protocol.on(frame.value.owner.session)))
  yield* state.buffer.run(() => {})
  if (!state.buffer.hasPending()) return
  const deadline = yield* ProtocolClient.CommandDeadline
  if (Option.isSome(deadline)) yield* state.buffer.delivered
  else yield* Effect.ignore(Responses.waitDelivered(state, "Runtime.getIsolateId"))
})
