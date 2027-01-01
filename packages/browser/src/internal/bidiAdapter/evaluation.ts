/**
 * Realms and evaluation on BiDi: the `script` domain's realms, what they log and throw (`log.entryAdded`), and
 * calls in them. Firefox creates a new document's main-world realm before the document commits: one created for
 * a context whose document already has one is held with its sandboxes for the next commit, unless nothing could
 * commit another document, when it is the same document's window under a new id (`regainWindow`). Sandboxes are
 * placed origin-aware against a live non-opaque main realm so late cross-process sandboxes do not pollute the
 * current document and matching-origin sandboxes held behind transient conflicts are reclaimed once they clear
 * (`reclaimPendingSandboxes`). Values cross in BiDi's own serialization, which L1's `RemoteValue` follows. BiDi marks
 * an object in several places of a reply with `internalId` and sends its contents at one of them; the mark is
 * `RemoteValue`'s `ref`.
 */
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as BrowsingContext from "../../bidi-protocol/BrowsingContext.ts"
import * as Log from "../../bidi-protocol/Log.ts"
import * as Script from "../../bidi-protocol/Script.ts"
import * as ConsoleMessage from "../../ConsoleMessage.ts"
import type * as Protocol from "../../protocol/Protocol.ts"
import * as L1Target from "../../Target.ts"
import * as UncaughtException from "../../UncaughtException.ts"
import * as Adapter from "../adapter.ts"
import * as Kit from "../adapterKit.ts"
import * as ConsolePreview from "../consolePreview.ts"
import * as EpochTime from "../epochTime.ts"
import * as Argument from "../evaluationArgument.ts"
import * as Operation from "../operation.ts"
import * as ThrownError from "../thrownError.ts"
import * as Urls from "../urls.ts"
import * as WorldNames from "../worldNames.ts"
import { confirmFrameRemoval, endUnlisted } from "./contexts.ts"
import * as HostBridge from "./hostBridge.ts"
import * as RestoredWorkers from "./restoredWorkers.ts"
import {
  closingOf,
  closingReason,
  documentOf,
  type Event,
  isNullRealmLookup,
  messageId,
  type MessageKind,
  navigableById,
  type NavigableEntry,
  navigableOf,
  placement,
  type RealmEntry,
  realmOf,
  reportMessage,
  sendInRealm,
  type State
} from "./state.ts"
import { addWindowRealm, displaceRealm, endDisplaced, regainWindow, removeRealm } from "./tree.ts"

/** What an exception's result gets by reading the thrown value, not from the reply. */
type Thrown = Pick<Extract<Adapter.RemoteResult, { readonly _tag: "Exception" }>, "error" | "stack">

// ── Remote values ─────────────────────────────────────────────────────────────────────────────────────────

/** BiDi's number, whose special values are strings: one it doesn't name is read as a number. */
const numberValue = (value: number | string): number | "NaN" | "-0" | "Infinity" | "-Infinity" =>
  typeof value === "number"
    ? value
    : value === "NaN" || value === "-0" || value === "Infinity" || value === "-Infinity"
    ? value
    : Number(value)

/** How deep `script.callFunction` serializes a result by value. */
const valueDepth = 64

/**
 * A value BiDi serialized, as the contract's `RemoteValue`. With `keep`, an object's handle is held for the
 * caller; a node names its document by the realm's.
 *
 * Firefox serializes a built-in browser object, such as a `URL`, as an `object` with no value, no handle and no
 * `internalId`, as it does an object at the depth limit. Given the `maxObjectDepth` it was serialized with, `limit`,
 * such an object above the limit is a platform object. One with an `internalId` and no value is an object the
 * serialization reached before, in a cycle or twice.
 */
export const toRemote = (
  state: State,
  value: Script.RemoteValue,
  realm: RealmEntry,
  keep: boolean,
  limit?: number | undefined,
  depth = 0
): Adapter.RemoteValue => {
  const hold = (handle: Script.Handle | undefined) => {
    if (!keep || handle === undefined) return undefined
    const id = state.ids.handle()
    state.handles.set(id, { handle, realm: realm.bidi })
    return id
  }
  const item = (item: Script.RemoteValue) => toRemote(state, item, realm, keep, limit, depth + 1)
  switch (value.type) {
    case "undefined":
    case "null":
      return { type: value.type }
    case "string":
      return { type: "string", value: value.value }
    case "boolean":
      return { type: "boolean", value: value.value }
    case "bigint":
      return { type: "bigint", value: value.value }
    case "date":
      return { type: "date", ref: value.internalId, value: value.value }
    case "number":
      return { type: "number", value: numberValue(value.value) }
    case "regexp":
      return { type: "regexp", ref: value.internalId, value: value.value }
    case "array":
    case "set":
    case "nodelist":
    case "htmlcollection":
      return { type: value.type, handle: hold(value.handle), ref: value.internalId, value: value.value?.map(item) }
    case "object":
    case "map":
      if (
        value.type === "object" && value.value === undefined && value.handle === undefined &&
        value.internalId === undefined && limit !== undefined && depth < limit
      ) return { type: "platformobject" }
      return {
        type: value.type,
        handle: hold(value.handle),
        ref: value.internalId,
        value: value.value?.map(([key, member]) => [typeof key === "string" ? key : item(key), item(member)] as const)
      }
    case "node": {
      const handle = hold(value.handle)
      const document = realm.navigable?.document
      return {
        type: "node",
        handle,
        node: document !== undefined && value.sharedId !== undefined
          ? { document: document.id, binding: value.sharedId }
          : undefined,
        value: value.value === undefined
          ? undefined
          : {
            nodeType: value.value.nodeType,
            localName: value.value.localName,
            childNodeCount: value.value.childNodeCount,
            attributes: value.value.attributes
          }
      }
    }
    default:
      return { type: value.type, handle: hold(value.handle) }
  }
}

/** The channel the pointer guards in a page's documents report on (`Adapter.guardReports`). */
export const strayGuardChannel = "strider.strayGuard"

/**
 * A value as an argument, as `script.callFunction` takes one. A remote value nested in it that carries a handle is
 * that handle's reference, as `reference` gives it.
 */
export const localValue = (
  value: Adapter.RemoteValue,
  reference: (handle: Adapter.HandleId) => Script.LocalValue
): Script.LocalValue => {
  if ("handle" in value && value.handle !== undefined) return reference(value.handle)
  const nested = (item: Adapter.RemoteValue) => localValue(item, reference)
  switch (value.type) {
    case "undefined":
    case "null":
      return { type: value.type }
    case "string":
      return { type: "string", value: value.value }
    case "boolean":
      return { type: "boolean", value: value.value }
    case "bigint":
      return { type: "bigint", value: value.value }
    case "date":
      // Only a reply's repeated date has no time, and an argument is never one
      return value.value === undefined ? { type: "undefined" } : {
        type: "date",
        value: typeof value.value === "number" ? new Date(value.value).toISOString() : value.value
      }
    case "number":
      return { type: "number", value: value.value }
    case "regexp":
      return value.value === undefined ? { type: "undefined" } : { type: "regexp", value: value.value }
    case "array":
    case "set":
    case "nodelist":
    case "htmlcollection":
      return { type: value.type === "set" ? "set" : "array", value: (value.value ?? []).map(nested) }
    case "object":
    case "map":
      return {
        type: value.type,
        value: (value.value ?? []).map(([key, item]) =>
          [typeof key === "string" ? key : nested(key), nested(item)] as const
        )
      }
    case "node":
      // A shared id names a node in every realm of its document
      return value.node === undefined ? { type: "undefined" } : { sharedId: value.node.binding as Script.SharedId }
    default:
      return { type: "undefined" }
  }
}

/** The names `Object.prototype` has in Firefox, `__proto__` among them. */
const prototypeKeys: ReadonlySet<string> = new Set([
  "__defineGetter__",
  "__defineSetter__",
  "__lookupGetter__",
  "__lookupSetter__",
  "__proto__",
  "constructor",
  "hasOwnProperty",
  "isPrototypeOf",
  "propertyIsEnumerable",
  "toLocaleString",
  "toSource",
  "toString",
  "valueOf"
])

/**
 * Whether Firefox can't build this value from its BiDi form: it holds, at any depth, an object with one of
 * `prototypeKeys`. Firefox sets each key of an object as `object[key] = value` on a security wrapper, which refuses
 * such a name, and makes no key of `__proto__`. A map's string keys are set another way, and cross.
 */
const refusedByFirefox = (value: Adapter.RemoteValue): boolean => {
  if ("handle" in value && value.handle !== undefined) return false
  switch (value.type) {
    case "array":
    case "set":
    case "nodelist":
    case "htmlcollection":
      return (value.value ?? []).some(refusedByFirefox)
    case "object":
    case "map":
      return (value.value ?? []).some(([key, item]) =>
        (typeof key === "string" ? value.type === "object" && prototypeKeys.has(key) : refusedByFirefox(key)) ||
        refusedByFirefox(item)
      )
    default:
      return false
  }
}

/**
 * An argument as the page makes it (`Argument.make`): each value, as `localValue` built it, described as the decoder's
 * `{ type, value }`, whose own keys are none of `prototypeKeys`. A handle or a node can't be described, so it goes
 * beside, as it is, added to `references`, and its index takes its place.
 */
const encodedValue = (local: Script.LocalValue, references: Array<Script.LocalValue>): Script.LocalValue => {
  const text = (value: string): Script.LocalValue => ({ type: "string", value })
  const described = (type: string, value?: Script.LocalValue): Script.LocalValue => ({
    type: "object",
    value: [["type", text(type)], ...(value === undefined ? [] : [["value", value] as const])]
  })
  const encoded = (item: Script.LocalValue) => encodedValue(item, references)
  const entry = (key: string | Script.LocalValue, item: Script.LocalValue): Script.LocalValue => ({
    type: "array",
    value: [typeof key === "string" ? text(key) : encoded(key), encoded(item)]
  })
  if ("type" in local) {
    switch (local.type) {
      case "undefined":
      case "null":
        return described(local.type)
      // The page makes each from its own BiDi form, -0 and NaN included
      case "string":
      case "boolean":
      case "number":
      case "bigint":
        return described(local.type, local)
      case "date":
        return described(local.type, text(local.value))
      case "regexp":
        return described(local.type, {
          type: "object",
          value: Object.entries(local.value).flatMap(([key, item]) =>
            item === undefined ? [] : [[key, text(item)] as const]
          )
        })
      case "array":
      case "set":
        return described(local.type, { type: "array", value: local.value.map(encoded) })
      case "object":
      case "map":
        return described(local.type, { type: "array", value: local.value.map(([key, item]) => entry(key, item)) })
    }
  }
  references.push(local)
  return {
    type: "object",
    value: [["type", text("handle")], ["index", { type: "number", value: references.length - 1 }]]
  }
}

// ── Events ────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * A console call's text from its arguments. Firefox applies the call's format itself, `%f` as printf does (QUIRKS.md,
 * Q33), and sends what it made of the format and the values it took as string arguments, with each object a `%o` or
 * `%O` took kept as an argument of its own between them, so the arguments are joined as they are. An `Error`'s serialization has neither its name nor its message, so a call with one keeps
 * Firefox's own text.
 */
const textOf = (entry: {
  readonly args?: ReadonlyArray<ConsolePreview.Serialized> | undefined
  readonly text: string | null
}): string => {
  const texts = (entry.args ?? []).map(ConsolePreview.serialized)
  return texts.length === 0 || texts.some((text) => text === undefined) ? entry.text ?? "" : texts.join(" ")
}

// How Firefox's text begins for a thrown value that isn't an object
const uncaughtValue = "uncaught exception: "

/**
 * The frame whose document wrote a console message from `realm`, its source. Firefox names a dedicated worker's
 * messages by its owner's window realm, so a window realm that owns a live dedicated worker can't say which wrote
 * one, and names none. Nor can a replaced window that ever had one: the commit ended its workers, and one's message
 * can still arrive. Nor can a window of a page that may own a restored worker whose owner is unknown.
 */
const frameOf = (state: State, realm: RealmEntry): Option.Option<L1Target.NavigableId> =>
  realm.navigable === undefined ||
    RestoredWorkers.mayOwn(state, realm.navigable.page) ||
    realm.workers.size > 0 ||
    (realm.replaced && realm.hadWorker)
    ? Option.none()
    : Option.some(realm.navigable.id)

/** The suffix Firefox gives the URL of code run by `eval`, `Function`, or the like. */
const introduced = / line \d+ > \w+$/

/** A frame's URL, or none for code run by `eval` or the like, which has no URL of its own. */
const ownUrl = <F extends { readonly url: string }>(frame: F): F =>
  introduced.test(frame.url) ? { ...frame, url: "" } : frame

/**
 * What tells a message from others of its kind: the fields Firefox sends the same each time it sends it, the
 * timestamp kept whole so that only messages of one millisecond can share a key. A console call's text and arguments
 * aren't among them, since Firefox renders an object as it is when it sends the call.
 */
const messageKey = (params: Log.Entry): string =>
  `${params.timestamp} ${
    messageId([
      params.source.context,
      params.level,
      "method" in params ? params.method : "",
      params.type === "javascript" ? params.text : "",
      params.stackTrace?.callFrames.map((frame) => [
        frame.url,
        frame.functionName,
        frame.lineNumber,
        frame.columnNumber
      ]) ?? []
    ])
  }`

/**
 * Records a live realm's message for its page and says whether to report it. A pending realm's is held with what
 * `addWindowRealm` checks or records it by: its key, and whether the frame of a main-world console message is
 * unknown, as it is where a dedicated worker was alive on the same origin.
 */
const admit = (realm: RealmEntry, kind: MessageKind, key: string): boolean => {
  const page = realm.navigable?.page
  if (page === undefined || realm.pending) return true
  return reportMessage(page, kind, key, realm.takenOver === undefined ? undefined : realm.bidi)
}

const holdMessage = (realm: RealmEntry, kind: MessageKind, fact: Adapter.Fact, key: string): void => {
  if (!realm.pending) return
  const document = realm.navigable?.document
  if (document === undefined) return
  const suppressFrame = fact._tag === "ConsoleMessage" && realm.world._tag === "Main" && (
    realm.workers.size > 0 ||
    Array.from(document.realms).some((current) =>
      !current.ended && current.origin === realm.origin && current.workers.size > 0
    ) ||
    Array.from(document.displaced).some((displaced) => displaced.origin === realm.origin && displaced.workers.size > 0)
  )
  realm.heldMessages.set(fact, { kind, key, suppressFrame })
}

export const register = (handlers: Kit.Handlers<Event>) =>
  handlers
    .on(Script.realmCreated, (params, { state }) => {
      if (state.realms.has(params.realm) || RestoredWorkers.hold(state, params)) return
      state.ownerlessWorkers.delete(params.realm)
      if (params.type === "window") {
        const navigable = navigableOf(state, params.context)
        if (navigable === undefined) return
        // Another connection's sandbox is its own, not this one's
        const sandbox = params.sandbox === undefined ? undefined : WorldNames.logical(state.worlds, params.sandbox)
        if (params.sandbox !== undefined && sandbox === undefined) return
        const realm: RealmEntry = {
          id: state.ids.realm(),
          bidi: params.realm,
          aliases: new Set(),
          aliasIds: new Set(),
          navigable,
          world: sandbox === undefined ? { _tag: "Main" } : { _tag: "Isolated", name: sandbox },
          origin: params.origin,
          ended: false,
          pending: false,
          delivered: false,
          held: [],
          workers: new Set(),
          heldMessages: new Map()
        }
        state.realms.set(realm.bidi, realm)
        state.realmsById.set(realm.id, realm)
        const document = navigable.document
        const liveMain = document === undefined
          ? undefined
          : Array.from(document.realms).find((current) => !current.ended && current.world._tag === "Main")
        const duplicateSandbox = document !== undefined && realm.world._tag === "Isolated" &&
          Array.from(document.realms).some((current) =>
            !current.ended && current.world._tag === "Isolated" && realm.world._tag === "Isolated" &&
            current.world.name === realm.world.name
          )
        const originMismatch = liveMain !== undefined && realm.world._tag === "Isolated" &&
          liveMain.origin !== "null" && realm.origin !== liveMain.origin
        const conflictingPending = realm.world._tag === "Isolated"
          ? (liveMain === undefined || liveMain.origin === "null")
            ? navigable.pendingRealms.length > 0
            : navigable.pendingRealms.some((pending) => !pending.ended && pending.origin === realm.origin)
          : navigable.pendingRealms.some((pending) =>
            !pending.ended && (
              pending.world._tag === "Main" ||
              pending.origin === "null" ||
              realm.origin === "null" ||
              pending.origin === realm.origin
            )
          )
        // A replacement main realm and its sandboxes belong to the next document. A duplicate sandbox or a
        // mismatched-origin sandbox against a live non-opaque main realm is also held pending rather than
        // polluting the current document; unrelated-origin pending realms (even a same-name sandbox from another
        // origin) do not hold back a matching-origin sandbox for the current document.
        if (
          document === undefined ||
          (realm.world._tag === "Main" && document.hadMainRealm) ||
          originMismatch ||
          duplicateSandbox ||
          conflictingPending
        ) {
          const alone = navigable.pendingRealms.length === 0
          realm.pending = true
          navigable.pendingRealms.push(realm)
          // Unless it's the same window under a new realm id
          if (alone && regainWindow(state, navigable)) return
          if (realm.world._tag === "Main") navigable.restoring?.arrived(realm)
        } else {
          addWindowRealm(state, realm, document)
        }
        return
      }
      // Firefox keeps naming the original window realm id in `owners` for new dedicated workers even after a download
      // replaces or displaces that window realm. Resolve live realms, then recovered aliases, then displaced realms.
      const ownerId = params.type === "dedicated-worker" ? params.owners[0] : undefined
      const owner = ownerId === undefined ? undefined : state.realms.get(ownerId) ?? state.realmAliases.get(ownerId)
      const displacedOwner = ownerId !== undefined && owner === undefined
        ? state.displacedRealms.get(ownerId)
        : undefined
      if (owner !== undefined) owner.hadWorker = true
      if (displacedOwner !== undefined) displacedOwner.hadWorker = true
      // One announced after its owner's document was replaced is never listed (`replaceDocument`)
      if (owner?.replaced) return
      const realm: RealmEntry = {
        id: state.ids.realm(),
        bidi: params.realm,
        aliases: new Set(),
        aliasIds: new Set(),
        navigable: undefined,
        owner,
        displacedOwner,
        world: { _tag: "Main" },
        origin: params.origin,
        ended: false,
        pending: false,
        delivered: false,
        held: [],
        workers: new Set(),
        heldMessages: new Map()
      }
      owner?.workers.add(realm)
      displacedOwner?.workers.add(realm)
      state.realms.set(realm.bidi, realm)
      state.realmsById.set(realm.id, realm)
      // A dedicated worker belongs to its owner's page; BiDi names no context for shared and service workers
      const page = owner !== undefined
        ? owner.navigable?.page ?? state.workerPages.get(owner)
        : displacedOwner?.document.navigable.page
      if (page !== undefined) state.workerPages.set(realm, page)
      state.buffer.emit({
        _tag: "RealmAdded",
        realm: realm.id,
        origin: params.origin,
        kind: {
          _tag: "Worker",
          worker: params.type === "dedicated-worker"
            ? { _tag: "Dedicated", owner: Option.fromUndefinedOr(owner?.id) }
            : params.type === "shared-worker"
            ? { _tag: "Shared" }
            : { _tag: "Service", scope: Option.none() },
          // A worker realm's origin is its script's URL
          url: Urls.reported(params.origin),
          page: Option.fromUndefinedOr(page?.id),
          context: Option.fromUndefinedOr(page?.context.id)
        }
      })
      state.buffer.onDelivered(() => {
        realm.delivered = true
        HostBridge.flush(state, realm)
      })
    })
    .on(Script.message, (params, { state }) => {
      // Host bridges read their own channels (`hostBridge.ts`)
      if (params.channel === strayGuardChannel && params.data.type === "string") {
        state.buffer.emit({ _tag: "GuardReported", report: params.data.value })
      }
    })
    .on(Script.realmDestroyed, (params, { state }) => {
      // One that ends before its owner is known is never reported
      state.ownerlessWorkers.delete(params.realm)
      const realm = state.realms.get(params.realm)
      // One created and destroyed before its document committed never reached the model. Firefox destroys a closing
      // page's realms before its context, and they end with the page. It can leave out a dedicated worker's, which
      // ends with its owner's (`removeRealm`), or send it after its owner's, when the worker has ended already
      if (realm !== undefined) {
        const closing = closingOf(state, realm)()
        removeRealm(state, realm, closing ?? new L1Target.RealmDestroyed({}))
        // A child frame's window ends when it navigates or is removed; Firefox can lose the removal's event
        if (
          closing === undefined && realm.world._tag === "Main" && !realm.pending &&
          realm.navigable?.parent !== undefined
        ) state.buffer.later(confirmFrameRemoval(state, realm.navigable))
        return
      }
      const displaced = state.displacedRealms.get(params.realm)
      // A delayed destruction for an older aliased id does not end a recovered or subsequently displaced realm.
      if (displaced !== undefined && displaced.bidi === params.realm) {
        const navigable = displaced.document.navigable
        const closing = closingReason(state, navigable.page)
        endDisplaced(state, displaced, closing ?? new L1Target.RealmDestroyed({}))
        if (closing === undefined && displaced.main && navigable.parent !== undefined) {
          state.buffer.later(confirmFrameRemoval(state, navigable))
        }
      }
    })
    .on(Log.entryAdded, (params, { state }) => {
      const realm = state.realms.get(params.source.realm)
      // Firefox sends what it keeps for a window again to a realm that takes the window over, with the same millisecond
      // timestamps and stack frames: a restored page's, or the new id a download gives the same window, which also has
      // every later entry sent twice (in either order), once for the retired or displaced id (or an earlier alias).
      // Drop copies addressed to retired or displaced ids here; `reportMessage` drops the rest.
      if (
        realm === undefined &&
        (state.realmAliases.has(params.source.realm) || state.displacedRealms.has(params.source.realm))
      ) return
      const navigable = navigableOf(state, params.source.context)
      // BiDi's frames name no script. Firefox names code run by `eval` or `Function` by the script that ran it
      // (`https://example.com/ line 1 > eval`), which is not the code's own URL, and an evaluation's code by the
      // page's address
      const wireFrames = params.stackTrace?.callFrames.map(ownUrl)
      const stackTrace = Kit.stackFrames(wireFrames, 0)
      const location = Kit.topLocation(stackTrace)
      const origin: L1Target.EventOrigin = navigable !== undefined
        ? { _tag: "Page", page: navigable.page.id }
        : realm !== undefined
        ? { _tag: "Worker", realm: realm.id }
        : { _tag: "Page", page: "" as L1Target.NavigableId }
      if (params.type === "console") {
        if (realm === undefined) return
        const text = textOf(params)
        const key = messageKey(params)
        if (!admit(realm, "console", key)) return
        // Only where a subscriber asked for them does a message keep its arguments: BiDi gives them by value, with no
        // handle to own, and a node by its shared id
        const args = navigable !== undefined && state.registry.consoleArguments(placement(navigable))
          ? {
            values: ("args" in params ? params.args : []).map((value) => toRemote(state, value, realm, false)),
            release: () => Effect.void
          }
          : undefined
        const fact: Adapter.Fact = {
          _tag: "ConsoleMessage",
          realm: Option.some(realm.id),
          args,
          message: new ConsoleMessage.ConsoleMessage({
            // The console method says what the page wrote; BiDi's level is coarser (`console.log` is `info`)
            level: Kit.consoleLevel("method" in params ? params.method : "log"),
            text,
            location,
            stackTrace,
            origin,
            frame: frameOf(state, realm),
            // The browser's own messages come as `javascript` entries, which read as uncaught exceptions
            source: { _tag: "Page", method: Kit.consoleMethod("method" in params ? params.method : undefined) },
            timestamp: EpochTime.fromMillis(params.timestamp),
            at: Adapter.now()
          })
        }
        holdMessage(realm, "console", fact, key)
        state.buffer.emitFrom(realm, fact)
        return
      }
      if (params.type === "javascript") {
        const text = params.text ?? ""
        const key = messageKey(params)
        // Firefox sends a restored page's exceptions again, some under realms the adapter doesn't hold, as a cached
        // iframe's before its realm is read
        if (
          realm === undefined
            ? navigable !== undefined && !reportMessage(navigable.page, "javascript", key, params.source.realm)
            : !admit(realm, "javascript", key)
        ) return
        // A thrown value that isn't an Error, such as a string, reads as an Error whose message is the value
        const primitive = text.startsWith(uncaughtValue)
        // Firefox renders an Error as `name: message`, and one whose name is empty as `: message`
        const colon = primitive ? -1 : text.indexOf(": ")
        const name = colon >= 0 ? text.slice(0, colon) : "Error"
        const message = primitive ? text.slice(uncaughtValue.length) : colon >= 0 ? text.slice(colon + 2) : text
        const split = text.indexOf(": ")
        const header = split >= 0 && split === text.length - 2 ? text.slice(0, split) : text
        const fact: Adapter.Fact = {
          _tag: "UncaughtException",
          realm: Option.fromUndefinedOr(realm?.id),
          exception: new UncaughtException.UncaughtException({
            // Firefox reports a rejection exactly as a throw
            kind: "unknown",
            name,
            message,
            // WebDriver BiDi sends only the exception's text and frames, not the thrown value, so any exception with
            // frames keeps a stack written under the wire text (without Firefox's trailing `": "` on an empty-message
            // Error)
            stack: stackTrace.length === 0
              ? Option.none()
              : Option.some(Kit.v8Stack(header, Kit.v8Frames(wireFrames, 0))),
            stackTrace,
            location,
            origin,
            at: Adapter.now()
          })
        }
        if (realm === undefined) state.buffer.emit(fact)
        else {
          holdMessage(realm, "javascript", fact, key)
          state.buffer.emitFrom(realm, fact)
        }
      }
    })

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
    // The main world's realm may be reported after the document commits: wait for it, or the document's end
    const found = yield* state.buffer.waitFor(() =>
      find() ?? (state.documents.has(id) ? undefined : ("ended" as const))
    )
    return found === "ended" ? yield* Effect.fail(replaced()) : found.id
  }
  const existing = find()
  if (existing !== undefined) return existing.id
  // Evaluating in a sandbox creates its realm
  const result = yield* Kit.protocol(state.send(Script.evaluate({
    expression: "0",
    target: { context: document.navigable.bidi, sandbox: WorldNames.wire(state.worlds, world.name) },
    awaitPromise: false
  })))
  yield* state.root().drainObserved
  const created = state.realms.get(result.realm)
  // The creation is addressed to the frame, not the document: a commit meanwhile makes the new realm the
  // replacement's, which is not the realm asked for, and the requested document is gone.
  if (created === undefined || created.ended || !state.documents.has(id) || !document.realms.has(created)) {
    return yield* Effect.fail(replaced())
  }
  return created.id
})

/**
 * Settles what an awaited call returned, given as its `this`, as `await` would: a thenable is awaited, anything else
 * is returned as it is, at once. Firefox's `awaitPromise` waits only for a native promise, so a call whose result
 * might be a thenable is followed by this one. It reads `then` once and keeps it on `home`, an object of its own; a
 * thenable is awaited through a fresh one whose `then` calls the kept function as `super.then`, which passes the
 * method's `this`, the result. Only syntax calls it, so nothing the page can replace, such as
 * `Function.prototype.call`, is involved. A result that isn't a thenable queues no job, so a page whose scripts are
 * off still answers.
 */
const settle = `(() => {
  const home = { __proto__: null }
  return ({
    __proto__: home,
    settle() {
      const then = this.then
      if (typeof then !== "function") return this
      home.then = then
      return (async () => await { __proto__: null, then: (resolve, reject) => { super.then(resolve, reject) } })()
    }
  }).settle
})()`

// How Firefox's refusal begins for an exception it can't describe, before the exception as a string
const missingStack = "Error: Missing stack, unable to build exceptionDetails for exception: "

/**
 * The exception in a refusal of `script.callFunction` that stands for one, as the reply the protocol has for it.
 * Firefox describes a rejected promise only with a stack it recorded for the promise, and may have recorded none:
 * after a page with a preload script navigates, for a browser API's promise called from a sandbox, or for a promise
 * the page made before the first evaluation. It then refuses the command with the exception's text, which is all
 * there is to report: no stack. A rejected string such as "TypeError: x" reads as a `TypeError`, as the refusal
 * doesn't say it was a string, and a rejected -0 reads as "0", which is all its text says.
 */
const refusedException = (error: Protocol.ProtocolError, realm: Script.Realm): Option.Option<Script.EvaluateResult> =>
  error.reason._tag === "Rejected" && error.reason.code === "unknown error" &&
    error.reason.description.startsWith(missingStack)
    ? Option.some({
      type: "exception",
      realm,
      exceptionDetails: {
        text: error.reason.description.slice(missingStack.length),
        exception: { type: "error" },
        stackTrace: { callFrames: [] },
        lineNumber: 0,
        columnNumber: 0
      }
    })
    : Option.none()

/** Follows `regainedBy` replacements to the live recovered main realm for the same window, if any. */
const currentRegained = (realm: RealmEntry): RealmEntry => {
  let current = realm
  while (current.regainedBy !== undefined && current.regainedBy !== current) {
    current = current.regainedBy
  }
  return current
}

export const evaluate = Effect.fnUntraced(function*(state: State, id: L1Target.RealmId, call: Adapter.EvaluationCall) {
  const realm = yield* realmOf(state, id)
  const keep = call.result === "handle"
  const reference = (handle: Adapter.HandleId): Script.RemoteReference | undefined => {
    const entry = state.handles.get(handle)
    return entry === undefined ? undefined : { handle: entry.handle }
  }
  const args = yield* Effect.forEach(call.arguments, (local) =>
    Kit.argument<Script.LocalValue>(local, {
      ids: state.ids,
      realm: id,
      value: (value) => localValue(value, (handle) => reference(handle) ?? { type: "undefined" }),
      handle: reference,
      // A shared id names a node in every realm of its document
      node: (node) => ({ sharedId: node.binding as Script.SharedId }),
      channel: (name) => ({ type: "channel", value: { channel: name as Script.Channel } })
    }))
  const disown = (handles: Array<Script.Handle>, target: Script.Realm) =>
    state.buffer.start(
      Operation.detached(sendInRealm(state, target, Script.disown({ handles, target: { realm: target } })))
    )
  // Firefox may never answer an awaited promise in a realm that a navigation destroyed: the realm's end ends the
  // call, and interrupting send preserves protocol late-reply cleanup. A page that closes is different: Firefox
  // reports the realm's end first, then answers every call it was sent, with the result of one that ran, as when the
  // call's own handler closed the page, or with `NoSuchFrame` for one that didn't finish. Only that answer says
  // whether the call ran, so a call by value waits for it until the command's deadline; a handle (whether an object
  // or a primitive JSHandle) is bound to its owning realm, so a call that returns one always watches `realm.ended`
  // and ends with `realm` (including on `regainWindow`), never returning a handle for a retired realm. Only an
  // initial by-value call (`initial && !keep`) follows `currentRegained(realm).ended` across `regainWindow` so
  // already-running promises (including primitive answers) survive same-document download recovery; `settle`
  // (`!initial`) always watches `realm.ended` and is never marked `unsent` because the caller's function has already
  // run. Racing `state.send` against `waitFor` before running `drainObserved` on `NoSuchFrame` lets an initial
  // pre-execution `NoSuchFrame` rejection (by value or handle) fold `regainWindow` and report `unsent` without
  // `realm.ended` interrupting the error path.
  const send = (
    functionDeclaration: string,
    args: ReadonlyArray<Script.LocalValue>,
    owned: boolean,
    depth: number,
    receiver: Script.LocalValue | undefined,
    initial: boolean,
    // A call that makes an argument awaits nothing and takes none of the user's activation
    making = false
  ) =>
    Effect.raceFirst(
      sendInRealm(
        state,
        realm,
        Script.callFunction({
          functionDeclaration,
          awaitPromise: !making && call.awaitPromise,
          target: { realm: realm.bidi },
          arguments: [...args],
          ...(receiver === undefined ? {} : { this: receiver }),
          resultOwnership: owned ? "root" : "none",
          serializationOptions: { maxObjectDepth: depth, maxDomDepth: 0 },
          userActivation: !making && call.userActivation
        })
      ).pipe(
        Effect.map((reply) => ({ _tag: "Reply" as const, reply })),
        Effect.catch((error) => Effect.succeed({ _tag: "ProtocolError" as const, error }))
      ),
      state.buffer.waitFor(() => (initial && !keep ? currentRegained(realm) : realm).ended ? true : undefined).pipe(
        Effect.flatMap(() => {
          const watch = initial && !keep ? currentRegained(realm) : realm
          return !keep && watch.endedWith?._tag === "PageClosed"
            ? Effect.never
            : Effect.succeed({
              _tag: "RealmEnded" as const,
              error: Kit.gone(
                { _tag: "Realm", id: realm.id },
                watch.endedWith ?? closingOf(state, watch)() ?? new L1Target.RealmDestroyed({})
              )
            })
        })
      )
    ).pipe(
      Effect.flatMap((outcome) => {
        if (outcome._tag === "Reply") return Effect.succeed(outcome.reply)
        if (outcome._tag === "RealmEnded") return Effect.fail(outcome.error)
        const error = outcome.error
        // A refusal that stands for the function's exception is its answer: the function ran
        const refused = refusedException(error, realm.bidi)
        if (Option.isSome(refused)) return Effect.succeed(refused.value)
        // callFunction targets this exact realm. Firefox can reject it before sending realmDestroyed, and the realm
        // ends then, with its page's or the browser's reason while either closes. The reply bypasses the fold worker, so
        // the events received before it are folded first: one may be the window's new realm, which takes its workers.
        // If a same-origin main realm is still held pending for an in-flight navigation, retiring this realm displaces
        // it rather than ending its workers yet, so a navigation that keeps the document can still hand them over.
        const missing = error.reason._tag === "Rejected" && error.reason.reason === "NoSuchFrame"
        const lookupEnded = isNullRealmLookup(error) && realm.ended
        return (missing
          ? Effect.andThen(
            state.root().drainObserved,
            state.buffer.run(() => {
              const closing = closingOf(state, realm)()
              if (closing === undefined && displaceRealm(state, realm)) return
              removeRealm(state, realm, closing ?? new L1Target.RealmDestroyed({}))
            })
          )
          : Effect.void).pipe(
            Effect.andThen(Effect.suspend(() => {
              const live = initial && !keep ? currentRegained(realm) : realm
              const closing = closingOf(state, live)()
              const failure = error.reason._tag !== "NoReply" && (
                  live.ended || missing || lookupEnded || error.reason._tag === "SessionEnded" ||
                  (error.reason._tag === "Rejected" && error.reason.reason === "NoSuchObject")
                )
                ? Kit.gone(
                  { _tag: "Realm", id: realm.id },
                  live.endedWith ?? closing ?? new L1Target.RealmDestroyed({})
                )
                : Kit.protocolError(error)
              const recovered = initial ? currentRegained(realm) : realm
              const recoveredClosing = closingOf(state, recovered)()
              const unexecuted = initial &&
                (
                  (error.reason._tag === "Rejected" &&
                    error.reason.reason === "NoSuchFrame" &&
                    !error.reason.description.includes("DiscardedBrowsingContext")) ||
                  lookupEnded
                ) &&
                state.regainedIds.get(realm.id) === recovered &&
                !recovered.ended &&
                recoveredClosing === undefined
              return Effect.fail(unexecuted ? Adapter.unsent(failure) : failure)
            }))
          )
      })
    )
  const unread: Thrown = { stack: Option.none() }
  // `depth` is the one the reply was serialized with
  const resultOf = (
    reply: Script.EvaluateResult,
    owned: boolean,
    depth: number,
    read: Thrown
  ): Adapter.RemoteResult => {
    if (reply.type === "exception") {
      const details = reply.exceptionDetails
      if (owned && "handle" in details.exception && details.exception.handle !== undefined) {
        // The exception is returned by value: its root handle has no caller to release it.
        disown([details.exception.handle], reply.realm)
      }
      return {
        _tag: "Exception",
        text: details.text,
        exception: toRemote(state, details.exception, realm, false, depth),
        ...read
      }
    }
    if (owned && !keep && "handle" in reply.result && reply.result.handle !== undefined) {
      disown([reply.result.handle], reply.realm)
    }
    return { _tag: "Value", value: toRemote(state, reply.result, realm, keep, depth) }
  }
  // The reply has no name or message, and its frames are where the value was thrown or a promise was rejected, not
  // where an Error was made. So an object's are read from it, only on a throw, where it is an Error; any other value
  // has no stack. A read the browser refused leaves them to the text, not the error; one that got no reply, as when the
  // operation's deadline passed, fails the evaluation
  const thrownOf = Effect.fnUntraced(function*(reply: Script.EvaluateResult) {
    if (reply.type !== "exception") return unread
    const { exception, stackTrace, text } = reply.exceptionDetails
    if (!("handle" in exception) || exception.handle === undefined) return unread
    const handle = exception.handle
    const read = yield* sendInRealm(
      state,
      realm,
      Script.callFunction({
        functionDeclaration: ThrownError.read,
        arguments: [{ type: "boolean", value: exception.type === "error" }],
        awaitPromise: false,
        target: { realm: realm.bidi },
        this: { handle },
        resultOwnership: "none",
        serializationOptions: { maxObjectDepth: 1, maxDomDepth: 0 }
      })
    ).pipe(
      Effect.mapError(Kit.realmFailure(realm, closingOf(state, realm))),
      Effect.catchIf(
        (error) => !(error.reason._tag === "Protocol" && error.reason.error.reason._tag === "NoReply"),
        () => Effect.succeed(undefined)
      ),
      Effect.onError(() => Effect.sync(() => disown([handle], reply.realm)))
    )
    if (read?.type !== "success" || read.result.type !== "array") return unread
    const [name = "", message = "", stack = ""] = (read.result.value ?? []).map((each) =>
      each.type === "string" ? each.value : ""
    )
    const frames = ownFrames(stack, call.functionDeclaration, stackTrace.callFrames)
    return {
      error: { name, message },
      stack: frames.length === 0 ? Option.none() : Option.some(Kit.v8Stack(text, frames))
    } satisfies Thrown
  })
  const invoke = Effect.fnUntraced(function*(passed: ReadonlyArray<Script.LocalValue>) {
    const depth = keep ? 0 : valueDepth
    if (!call.awaitPromise) {
      const reply = yield* send(call.functionDeclaration, passed, keep, depth, undefined, true)
      if (keep && realm.ended && reply.type === "success") {
        if ("handle" in reply.result && reply.result.handle !== undefined) {
          disown([reply.result.handle], reply.realm)
        }
        return yield* Effect.fail(Kit.realmGone(realm, closingOf(state, realm)))
      }
      return resultOf(reply, keep, depth, keep ? yield* thrownOf(reply) : unread)
    }
    // Firefox has awaited a native promise. What it returned may still be a thenable, which only an object or a
    // function can be: that is read through a handle, and settled by a second call.
    const reply = yield* send(call.functionDeclaration, passed, true, 0, undefined, true)
    if (keep && realm.ended && reply.type === "success") {
      if ("handle" in reply.result && reply.result.handle !== undefined) {
        disown([reply.result.handle], reply.realm)
      }
      return yield* Effect.fail(Kit.realmGone(realm, closingOf(state, realm)))
    }
    const first = reply.type === "success" ? reply.result : undefined
    if (
      first === undefined || first.type === "symbol" || !("handle" in first) || first.handle === undefined
    ) {
      return resultOf(reply, true, 0, yield* thrownOf(reply))
    }
    const handle = first.handle
    // The second call's reply is owned for the Error it may hold; a value's handle goes with the first's, in one command
    const handles = [handle]
    return yield* Effect.gen(function*() {
      const settled = yield* send(settle, [], true, depth, { handle }, false)
      if (settled.type === "success") {
        if (keep && realm.ended) {
          if (
            "handle" in settled.result && settled.result.handle !== undefined &&
            !handles.includes(settled.result.handle)
          ) {
            handles.push(settled.result.handle)
          }
          return yield* Effect.fail(Kit.realmGone(realm, closingOf(state, realm)))
        }
        if (!keep && "handle" in settled.result && settled.result.handle !== undefined) {
          handles.push(settled.result.handle)
          // `toRemote` knows a built-in browser object by its having no handle, as a value that isn't owned has none
          const result = { ...settled.result, handle: undefined } as Script.RemoteValue
          return resultOf({ ...settled, result }, keep, depth, unread)
        }
        return resultOf(settled, keep, depth, unread)
      }
      return resultOf(settled, true, depth, yield* thrownOf(settled))
    }).pipe(Effect.ensuring(Effect.sync(() => disown(handles, reply.realm))))
  })
  // An argument Firefox would refuse is made by the page first, from a form whose keys are array elements, and passed
  // as the object made. The function itself is called as it is, so an error's stack is the same either way
  const made: Array<Script.Handle> = []
  return yield* Effect.gen(function*() {
    const passed = [...args]
    for (const [index, local] of call.arguments.entries()) {
      if (local._tag !== "Value" || !refusedByFirefox(local.value)) continue
      // Encoded from what was built before anything was sent: a handle released since is still sent, not lost
      const references: Array<Script.LocalValue> = []
      const encoded = encodedValue(args[index]!, references)
      const reply = yield* send(
        Argument.make,
        [encoded, ...references],
        true,
        0,
        undefined,
        true,
        true
      )
      if (reply.type === "exception") return resultOf(reply, true, 0, unread)
      if ("handle" in reply.result && reply.result.handle !== undefined) {
        made.push(reply.result.handle)
        passed[index] = { handle: reply.result.handle }
      }
    }
    return yield* invoke(passed)
  }).pipe(Effect.ensuring(Effect.sync(() => {
    if (made.length > 0) disown(made, realm.bidi)
  })))
})

/** The most frames Firefox keeps of a stack, innermost first. */
const stackLimit = 128

/** The frames of `settle`'s own in the stack of an Error made in a thenable's `then`, before Firefox's call of it. */
const settleFrames = ["then", "settle/<", "settle"]

/** Where `settle` reads `then`: its only frame in the stack of an Error made in a `then` getter. */
const settleRead = (() => {
  const before = settle.slice(0, settle.indexOf("this.then")).split("\n")
  return { line: before.length, column: before.at(-1)!.length + 1 }
})()

/**
 * What Firefox puts before the name of a frame an asynchronous call resumed from, as `async*` after an `await`,
 * `promise callback*`, `setTimeout handler*`, or a Web IDL callback's name, such as `FrameRequestCallback*`. Only those
 * are taken off, since a method's own name may hold a `*`, and `withoutCause` says when one of those is a name's own.
 */
const asyncCause =
  /^(?:async|promise callback|\w+ handler|VoidFunction|EventListener\.handleEvent|[A-Z]\w*(?:Callback|HandlerNonNull))\*/

/**
 * A line of Firefox's `error.stack` without its asynchronous cause. A method may be named as a cause is written, such as
 * `async*file`, so two lines are kept whole: one in `named`, the exception's own frames, whose names never have a cause;
 * and a first line that starts with `async*`, since a function resumed after an `await` is itself the innermost frame,
 * above the caller the cause is written on. Another cause may come first, as where a promise calls native code that throws.
 */
const withoutCause = (line: string, index: number, named: ReadonlySet<string>): string =>
  named.has(line) || (index === 0 && line.startsWith("async*")) ? line : line.replace(asyncCause, "")

/**
 * Whether `frame` is Firefox's own call of `declaration`. Firefox runs `(declaration).apply(…)`, so the call is an
 * unnamed frame at `apply`: on the declaration's last line, two characters past its end, and one more on a first line,
 * which the bracket opens. That is past the declaration's code, so no frame of its own is there.
 */
const isCallOf = (frame: Kit.V8Frame | undefined, declaration: string): boolean => {
  // JavaScript ends a line at LF, CR, U+2028 or U+2029, and at CRLF once
  const lines = declaration.split(/\r\n|[\n\r\u2028\u2029]/)
  return frame !== undefined && frame.functionName === "" && frame.line === lines.length &&
    frame.column === lines.at(-1)!.length + (lines.length === 1 ? 4 : 3)
}

/**
 * The frames of Firefox's `error.stack`, one `fn@url:line:column` a line, an async caller's after its cause
 * (`async*fn@…`), without Firefox's call of the declaration, or of `settle` with `settle`'s own frames. Those are
 * outermost, so a stack as long as Firefox keeps may have lost them, and keeps every frame it has. `thrown` is the frames
 * the exception came with, where it was thrown, which may not be where the Error was made.
 */
export const ownFrames = (
  stack: string,
  declaration: string,
  thrown: ReadonlyArray<Script.StackFrame>
): ReadonlyArray<Kit.V8Frame> => {
  // The protocol counts lines and columns from 0, and `error.stack` from 1
  const named = new Set(
    thrown.map((frame) => `${frame.functionName}@${frame.url}:${frame.lineNumber + 1}:${frame.columnNumber + 1}`)
  )
  const frames = stack.split("\n").flatMap((line, index): Array<Kit.V8Frame> => {
    const { functionName, place } = Kit.frameParts(withoutCause(line, index, named))
    const found = /^(.*):(\d+):(\d+)$/.exec(place)
    if (found === null) return []
    const { url } = ownUrl({ url: found[1]! })
    return [{
      functionName,
      url: url === "" ? Option.none() : Option.some(url),
      line: Number(found[2]),
      column: Number(found[3])
    }]
  })
  if (frames.length >= stackLimit) return frames
  const last = frames.at(-1)
  if (isCallOf(last, settle)) {
    const own = settleFrames.length + 1
    if (settleFrames.every((name, index) => frames.at(index - own)?.functionName === name)) {
      return frames.slice(0, -own)
    }
    const read = frames.at(-2)
    if (read?.functionName === "settle" && read.line === settleRead.line && read.column === settleRead.column) {
      return frames.slice(0, -2)
    }
  }
  return isCallOf(last, declaration) ? frames.slice(0, -1) : frames
}

/** A realm's handles go in one command (QUIRKS.md, Q132). */
export const releaseHandles = (state: State, list: ReadonlyArray<Adapter.HandleId>) =>
  Effect.suspend(() => {
    const byRealm = new Map<Script.Realm, Array<Script.Handle>>()
    for (const id of list) {
      const handle = state.handles.get(id)
      if (handle === undefined) continue
      state.handles.delete(id)
      byRealm.set(handle.realm, [...(byRealm.get(handle.realm) ?? []), handle.handle])
    }
    return Effect.forEach(
      byRealm,
      ([realm, owned]) =>
        sendInRealm(state, realm, Script.disown({ handles: owned, target: { realm } })).pipe(Effect.ignore),
      { concurrency: "unbounded", discard: true }
    )
  })

/**
 * Whether a child frame has navigated past the document whose realm a caller lost, so is still attached: a window
 * realm is live in it, held for its next document or in a document other than that one. A new document alone doesn't
 * show it, since one can keep the initial `about:blank`'s realms, which a removal then ends.
 */
const navigatedPast = (navigable: NavigableEntry, lost: L1Target.DocumentId) => {
  const window = (realm: RealmEntry) => realm.world._tag === "Main" && !realm.ended
  return navigable.pendingRealms.some(window) ||
    (navigable.document !== undefined && navigable.document.id !== lost &&
      Array.from(navigable.document.realms).some(window))
}

/**
 * Once it returns, what Firefox sent about the navigable before now has been folded into the model, its removal
 * included.
 *
 * A page is asked for its tree, which changes nothing. A child frame's removal is reported by its parent's process,
 * which a tree read doesn't reach, so each frame from this one up is checked through its parent (`endUnlisted`): an
 * outer frame's removal ends the frames in it, with no event of their own. A parent running a script answers only
 * once it's done, so this stops waiting when the frame is removed, or has navigated past the `lost` document.
 */
export const settled = Effect.fnUntraced(function*(
  state: State,
  id: L1Target.NavigableId,
  lost: Option.Option<L1Target.DocumentId>
) {
  const found = yield* Effect.option(navigableById(state, id))
  if (Option.isSome(found)) {
    const navigable = found.value
    if (navigable.parent === undefined) {
      yield* Effect.ignore(state.send(BrowsingContext.getTree({ root: navigable.bidi, maxDepth: 0 })))
    } else {
      const over = () => navigable.removed || (Option.isSome(lost) && navigatedPast(navigable, lost.value))
      if (!over()) {
        const checks: Array<Effect.Effect<void>> = []
        for (let frame = navigable; frame.parent !== undefined; frame = frame.parent) {
          const each = frame
          const asks = () => !each.removed && closingReason(state, each.page) === undefined
          checks.push(Effect.ignore(endUnlisted(state, each, frame.parent, asks)))
        }
        yield* Effect.raceFirst(
          Effect.all(checks, { concurrency: "unbounded", discard: true }),
          state.buffer.waitFor(() => over() || undefined)
        )
      }
    }
  }
  yield* state.buffer.run(() => {})
})
