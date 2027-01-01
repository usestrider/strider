/**
 * Realms and evaluation on stock WebKit. Realms are execution contexts, of the page's world only: stock WebKit's
 * inspector makes no other (QUIRKS.md, Q194). WebKit never says one is destroyed: a document's realms end when
 * another document commits in its frame, when the frame goes, or with their target.
 *
 * Evaluation runs through a helper installed in each realm (`webkitUtility.ts`), because WebKit calls functions only
 * on objects and serializes only JSON. The helper returns WebDriver BiDi's `RemoteValue`.
 */
import * as Cache from "effect/Cache"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import * as Semaphore from "effect/Semaphore"
import * as Protocol from "../../protocol/Protocol.ts"
import * as Reason from "../../Reason.ts"
import * as L1Target from "../../Target.ts"
import * as Console from "../../webkit-stock-protocol/Console.ts"
import * as Runtime from "../../webkit-stock-protocol/Runtime.ts"
import * as Adapter from "../adapter.ts"
import * as Kit from "../adapterKit.ts"
import * as Groups from "../objectGroups.ts"
import * as Operation from "../operation.ts"
import * as ThrownError from "../thrownError.ts"
import * as Utility from "../webkitUtility.ts"
import { waitFrameDiscovery } from "./frameDiscovery.ts"
import {
  anchorGroup,
  anchorKey,
  anchorRealm,
  closingOf,
  contextKey,
  documentOf,
  type Event,
  frameById,
  frameKey,
  initialized,
  type RealmEntry,
  realmOf,
  type State,
  targetOf
} from "./state.ts"
import { originOf } from "./tree.ts"

// ── Remote values ─────────────────────────────────────────────────────────────────────────────────────────

/** The `RemoteValue` type of a WebKit remote object, for a value kept as a handle. */
const remoteType = (object: Runtime.RemoteObject): Adapter.RemoteValue["type"] => {
  switch (object.type) {
    case "undefined":
    case "string":
    case "number":
    case "boolean":
    case "bigint":
    case "symbol":
    case "function":
      return object.type as Adapter.RemoteValue["type"]
  }
  switch (object.subtype) {
    case "null":
      return "null"
    case "array":
    case "node":
    case "regexp":
    case "date":
    case "error":
    case "map":
    case "set":
    case "weakmap":
    case "weakset":
    case "proxy":
      return object.subtype as Adapter.RemoteValue["type"]
    case "iterator":
      return "generator"
  }
  switch (object.className) {
    case "Promise":
      return "promise"
    case "Window":
      return "window"
    case "NodeList":
      return "nodelist"
    case "HTMLCollection":
      return "htmlcollection"
    case "ArrayBuffer":
      return "arraybuffer"
  }
  return object.className !== undefined && /^(Big)?(Int|Uint|Float)\d+(Clamped)?Array$/.test(object.className)
    ? "typedarray"
    : "object"
}

/** A primitive remote object's value. */
const primitive = (object: Runtime.RemoteObject): Adapter.RemoteValue => {
  switch (object.type) {
    case "undefined":
      return { type: "undefined" }
    case "string":
      return { type: "string", value: String(object.value) }
    case "boolean":
      return { type: "boolean", value: Boolean(object.value) }
    case "number": {
      // WebKit reports negative zero as value: 0 with description: "-0", so check the description first.
      const description = object.description ?? (Object.is(object.value, -0) ? "-0" : String(object.value))
      return {
        type: "number",
        value: description === "-0" || description === "NaN" || description === "Infinity" ||
            description === "-Infinity"
          ? description
          : typeof object.value === "number"
          ? object.value
          : Number(description)
      }
    }
    case "bigint":
      return { type: "bigint", value: (object.description ?? "0").replace(/n$/, "") }
    default:
      return object.subtype === "null" ? { type: "null" } : { type: remoteType(object) } as Adapter.RemoteValue
  }
}

/** A serialized value from the helper: nodes carry their index in the batch, replaced by their binding here. */
type Serialized = Adapter.RemoteValue & { readonly nodeIndex?: number }

const withBindings = (
  value: Serialized,
  binding: (index: number) => Adapter.NodeBinding | undefined
): Adapter.RemoteValue => {
  switch (value.type) {
    case "node": {
      const { nodeIndex, ...rest } = value as Serialized & { readonly type: "node" }
      const node = nodeIndex === undefined ? undefined : binding(nodeIndex)
      return node === undefined ? rest : { ...rest, node }
    }
    case "array":
    case "set":
    case "nodelist":
    case "htmlcollection":
      return value.value === undefined ? value : {
        ...value,
        value: value.value.map((item) => withBindings(item as Serialized, binding))
      }
    case "object":
    case "map":
      return value.value === undefined ? value : {
        ...value,
        value: value.value.map(([key, item]) =>
          [
            typeof key === "string" ? key : withBindings(key as Serialized, binding),
            withBindings(item as Serialized, binding)
          ] as const
        )
      }
    default:
      return value
  }
}

// ── Events ────────────────────────────────────────────────────────────────────────────────────────────────

export const register = (handlers: Kit.Handlers<Event>) =>
  handlers
    .on(Runtime.executionContextCreated, (params, { state, target }) => {
      // A provisional target's contexts are its empty first document's, which never commits in the page
      if (target === undefined || target.provisional || target.page.provisional === target) return
      const context = params.context
      if (context.type === "internal") return
      const frame = state.frames.get(frameKey(target, context.frameId))
      const document = frame?.document
      if (frame === undefined || document === undefined) return
      const realm: RealmEntry = {
        id: state.ids.realm(),
        session: target.session,
        contextId: context.id as number,
        target,
        document,
        world: context.type === "normal" ? { _tag: "Main" } : { _tag: "Isolated", name: context.name },
        ended: false,
        pending: false,
        held: []
      }
      state.realms.set(realm.id, realm)
      state.realmsByContext.set(contextKey(target, realm.contextId!), realm)
      document.realms.add(realm)
      state.buffer.emit({
        _tag: "RealmAdded",
        realm: realm.id,
        origin: originOf(document.url),
        kind: { _tag: "Window", navigable: frame.id, document: document.id, world: realm.world }
      })
    })

// ── Realms ────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * A document's realm in a world: the page's only, since stock WebKit's inspector makes no other (QUIRKS.md,
 * Q194). The page's world comes to each new document, reported a moment after it commits: its report is waited
 * for, or the document's end.
 */
export const realmFor = Effect.fnUntraced(function*(state: State, id: L1Target.DocumentId, world: Adapter.World) {
  if (world._tag !== "Main") {
    return yield* Effect.fail(Kit.unsupported("isolatedWorlds", "stock WebKit's inspector makes no worlds"))
  }
  const document = yield* documentOf(state, id)
  const found = yield* state.buffer.waitFor(() =>
    [...document.realms].find((realm) => !realm.ended && realm.world._tag === "Main") ??
      (state.documents.get(id) === document ? undefined : null)
  )
  if (found === null) return yield* Effect.fail(Kit.gone({ _tag: "Document", id }, new L1Target.DocumentReplaced({})))
  return found.id
})

/** A command in a realm that failed: `Gone` where it was refused, as a context that's gone is, or the realm ended. */
const madeIn = (state: State, realm: RealmEntry) => (error: Protocol.ProtocolError): Adapter.AdapterError =>
  error.reason._tag === "Rejected"
    ? Kit.realmGone(realm, closingOf(state, realm))
    : Kit.realmFailure(realm, closingOf(state, realm))(error)

/**
 * Observe the captured realm through acquisition and result processing, including an already-ended realm, in which
 * nothing is sent. With `outlivesPage`, for work whose result needs nothing more of the realm, a result stands though
 * the page closed before it was read, as when the call's own input closed the page. While the page's script closed it,
 * the work is waited for: its reply, its session's end, or its command's deadline settles it.
 */
const inRealm = <A, E, R>(state: State, realm: RealmEntry, work: Effect.Effect<A, E, R>, outlivesPage = false) => {
  const gone = Effect.suspend(() => Effect.fail(Kit.realmGone(realm, closingOf(state, realm))))
  const pageClosed = () => outlivesPage && realm.endedWith?._tag === "PageClosed" ? realm.endedWith : undefined
  return Effect.suspend(() => realm.ended ? gone : Effect.void).pipe(
    Effect.andThen(work),
    Effect.tap(() => realm.ended && pageClosed() === undefined ? gone : Effect.void),
    Effect.raceFirst(
      state.buffer.waitFor(() => realm.ended ? true : undefined).pipe(
        Effect.flatMap(() => pageClosed()?.by === "script" ? Effect.never : gone)
      )
    )
  )
}

/**
 * An object an expression makes in a realm, by its id. An expression that throws in a realm that lives, as the
 * helper's install does where the page removed a global it takes, fails with what it threw: the realm is there.
 */
const make = (state: State, realm: RealmEntry, params: Omit<Runtime.EvaluateParams, "contextId">) =>
  inRealm(
    state,
    realm,
    Runtime.evaluate({
      ...params,
      ...(realm.contextId === undefined ? {} : { contextId: realm.contextId as Runtime.ExecutionContextId }),
      doNotPauseOnExceptionsAndMuteConsole: true
    }).pipe(
      Protocol.on(realm.session),
      Effect.mapError(madeIn(state, realm)),
      Effect.flatMap((reply) => {
        if (reply.wasThrown !== true && reply.result.objectId !== undefined) {
          return Effect.succeed(reply.result.objectId as string)
        }
        if (realm.ended) return Effect.fail(Kit.realmGone(realm, closingOf(state, realm)))
        const threw = reply.result.description ?? Kit.textOf(reply.result, "webkit")
        return Effect.fail(
          new Adapter.AdapterError({
            reason: new Reason.BackendFailure({
              kind: "Rejected",
              method: "Runtime.evaluate",
              hint: reply.wasThrown === true
                ? `The script that prepares the realm threw: ${threw}`
                : "The script that prepares the realm gave no object"
            })
          })
        )
      })
    )
  )

/** How long a cached object is kept: for good once made, and not at all if making it failed, so it's tried again. */
export const keepMade = (exit: Exit.Exit<string, Adapter.AdapterError>): Duration.Duration =>
  Exit.isFailure(exit) ? Duration.zero : Duration.infinity

/** The most realms' helpers, or groups' anchors, kept: an evicted one is made again. */
export const madeCapacity = 4096

/** A realm's helper (`webkitUtility.ts`), which every evaluation in it calls: `State.helpers`' lookup. */
export const installHelper = (state: State, id: L1Target.RealmId) =>
  Effect.flatMap(realmOf(state, id), (realm) => make(state, realm, { expression: Utility.source }))

/**
 * An object group's anchor in a realm: `State.anchors`' lookup. WebKit puts what a call returns in the object group
 * of the object it was called on, and its `callFunctionOn` names no group: a group's handles come from calls on an
 * object made in it.
 */
export const makeAnchor = (state: State, key: string) =>
  Effect.flatMap(
    realmOf(state, anchorRealm(key)),
    (realm) => make(state, realm, { expression: "({})", objectGroup: anchorGroup(key) })
  )

/** Forgets the anchors `drop` names, by realm and group. */
export const dropAnchors = (state: State, drop: (realm: L1Target.RealmId, group: string) => boolean) =>
  Effect.flatMap(
    Cache.keys(state.anchors),
    (keys) =>
      Effect.forEach(
        Array.from(keys).filter((key) => drop(anchorRealm(key), anchorGroup(key))),
        (key) => Cache.invalidate(state.anchors, key),
        { discard: true }
      )
  )

/** Forgets what was made in a realm that ended. */
export const forgetRealm = (state: State, id: L1Target.RealmId) =>
  Effect.andThen(Cache.invalidate(state.helpers, id), dropAnchors(state, (realm) => realm === id))

// ── Evaluation ────────────────────────────────────────────────────────────────────────────────────────────

/** The last key parts were staged under: unique across realms, so concurrent stagings never meet. */
let staged = 0

/** Each realm's turn to take a key and send its first part, so its helper sees an upload's keys in order. */
const opening = new WeakMap<RealmEntry, Semaphore.Semaphore>()

/**
 * Runs `use` with `parts` staged in a realm's helper under a new key, which it is given. The parts belong to the
 * upload: when staging or `use` fails or is interrupted, they are released, as cleanup no deadline cuts short. `use`
 * takes them once it reaches the page. The release runs apart from the caller, which never waits on it: a page whose
 * thread is busy answers neither the upload nor it.
 *
 * The helper refuses a part for a key it holds nothing for, at or below the highest it released, so a released
 * upload stays released with nothing kept for it. That holds because the inspector runs a target's commands in the
 * order they were sent: a realm's keys are taken in turn, each with its first part sent and answered before the
 * next is taken, and the release is sent only once every part's send has finished or been interrupted, after which
 * none can be sent.
 */
const withStaged = <A, E, R>(
  state: State,
  realm: RealmEntry,
  helper: string,
  parts: ReadonlyArray<string>,
  concurrency: number | "unbounded",
  use: (key: number) => Effect.Effect<A, E, R>
) => {
  let turn = opening.get(realm)
  if (turn === undefined) opening.set(realm, turn = Semaphore.makeUnsafe(1))
  let key = 0
  const on = <M extends string, P, A>(command: Protocol.Command<M, P, A>) =>
    inRealm(
      state,
      realm,
      Protocol.on(command, realm.session).pipe(Effect.mapError(Kit.realmFailure(realm, closingOf(state, realm))))
    )
  const stage = (index: number) =>
    Runtime.callFunctionOn({
      objectId: helper as Runtime.RemoteObjectId,
      functionDeclaration: Utility.stage,
      arguments: [{ value: key }, { value: index }, { value: parts[index] }]
    }).pipe(on)
  return Effect.suspend(() => {
    key = ++staged
    return parts.length === 0 ? Effect.void : stage(0)
  }).pipe(
    turn.withPermits(1),
    Effect.andThen(Effect.forEach(parts.slice(1), (_, index) => stage(index + 1), { concurrency, discard: true })),
    Effect.andThen(Effect.suspend(() => use(key))),
    Effect.onExit((exit) =>
      Exit.isSuccess(exit) || key === 0 ? Effect.void : Effect.sync(() =>
        state.buffer.start(
          Runtime.callFunctionOn({
            objectId: helper as Runtime.RemoteObjectId,
            functionDeclaration: Utility.release,
            arguments: [{ value: key }]
          }).pipe(on, Operation.detached)
        )
      )
    )
  )
}

/**
 * The frames of JSC's `error.stack`, one `fn@url:line:column` a line, without the helper's own last two, `run@` and
 * `@`, only when they are the stack's last two lines: after an `await` they are gone. Code run by
 * `Runtime.callFunctionOn` has no URL or position (`fn@`), and native code none either (`fn@[native code]`).
 */
export const ownFrames = (stack: string): ReadonlyArray<Kit.V8Frame> => {
  const lines = stack.split("\n").filter((line) => line !== "")
  const own = lines.length >= 2 && lines.at(-2) === "run@" && lines.at(-1) === "@" ? lines.slice(0, -2) : lines
  return own.map((line) => {
    const parts = Kit.frameParts(line)
    const { functionName } = parts
    const place = /^(.*):(\d+):(\d+)$/.exec(parts.place)
    return place === null
      ? { functionName, url: Option.none() }
      : {
        functionName,
        url: place[1] === "" ? Option.none() : Option.some(place[1]!),
        line: Number(place[2]),
        column: Number(place[3])
      }
  })
}

export const evaluate = Effect.fnUntraced(function*(
  state: State,
  id: L1Target.RealmId,
  call: Adapter.EvaluationCall
) {
  const realm = yield* realmOf(state, id)
  yield* initialized(realm.target.page)
  // A handle goes with its realm, so a call that returns one ends with the realm however it ended
  const byValue = call.result !== "handle"
  return yield* inRealm(
    state,
    realm,
    Effect.gen(function*() {
      const helper = yield* Cache.get(state.helpers, id)
      const anchor = call.result === "handle" && call.group !== undefined
        ? yield* Cache.get(state.anchors, anchorKey(id, call.group))
        : undefined
      const realmGone = Kit.realmFailure(realm, closingOf(state, realm))
      const on = <M extends string, P, A>(command: Protocol.Command<M, P, A>, outlivesPage = false) =>
        inRealm(state, realm, Protocol.on(command, realm.session).pipe(Effect.mapError(realmGone)), outlivesPage)
      // A node crosses as its binding: stock WebKit has one world, the page's, whose object the binding already is,
      // and its `DOM.resolveNode` takes only a node id (QUIRKS.md, Q229)
      const handle = (handle: Adapter.HandleId): Runtime.CallArgument | undefined => {
        const entry = state.handles.get(handle)
        return entry === undefined ? undefined : { objectId: entry.objectId as Runtime.RemoteObjectId }
      }
      // The handles nested in values, passed after the arguments
      const references: Array<Runtime.CallArgument> = []
      const args = yield* Effect.forEach(call.arguments, (local) =>
        Kit.argument<Runtime.CallArgument>(local, {
          ids: state.ids,
          realm: id,
          value: (value) => {
            const decoded = Kit.withReferences(value, references.length)
            for (const nested of decoded.handles) references.push(handle(nested) ?? {})
            return { value: decoded.value }
          },
          handle,
          node: (node) => ({ objectId: node.binding as Runtime.RemoteObjectId })
        }))
      // A declaration too large for one inspector message is staged in the helper in parts, then compiled there
      const parts = Utility.parts(call.functionDeclaration)
      const send = (key: number | undefined) =>
        Runtime.callFunctionOn({
          objectId: (anchor ?? helper) as Runtime.RemoteObjectId,
          functionDeclaration: key !== undefined
            ? anchor === undefined
              ? Utility.callStaged(call.result, call.awaitPromise)
              : Utility.callStagedBeside(call.result, call.awaitPromise)
            : anchor === undefined
            ? Utility.call(call.functionDeclaration, call.result, call.awaitPromise)
            : Utility.callBeside(call.functionDeclaration, call.result, call.awaitPromise),
          arguments: [
            ...(anchor === undefined ? [] : [{ objectId: helper as Runtime.RemoteObjectId }]),
            ...(key === undefined ? [] : [{ value: key }]),
            { value: call.arguments.map((argument) => argument._tag === "Value" ? "v" : "h") },
            ...args,
            ...references
          ],
          awaitPromise: call.awaitPromise,
          returnByValue: false,
          emulateUserGesture: call.userActivation
        }).pipe((command) => on(command, byValue))
      const reply = yield* (parts === undefined
        ? send(undefined)
        : withStaged(state, realm, helper, parts, "unbounded", send))
      yield* waitFrameDiscovery(state, realm.target)
      const document = realm.document
      const handleOf = (object: Runtime.RemoteObject): Adapter.RemoteValue => {
        const type = remoteType(object)
        if (object.objectId === undefined || object.subtype === "null") return primitive(object)
        const handle = state.ids.handle()
        state.handles.set(handle, { session: realm.session, realm: id, objectId: object.objectId, group: call.group })
        if (call.group !== undefined) Groups.join(state.groups, call.group, handle)
        return type === "node"
          ? {
            type,
            handle,
            ...(document === undefined ? {} : { node: { document: document.id, binding: object.objectId } }),
            value: Adapter.describedNode(object.description)
          }
          : { type, handle } as Adapter.RemoteValue
      }
      if (reply.wasThrown === true) {
        const thrown = reply.result
        const text = thrown.description ?? Kit.textOf(thrown, "webkit")
        // The reply has no name, message or frames: an object's are read from it, only on a throw, where it is an Error.
        // A read the browser refused, or whose realm went, leaves them to the text; one that got no reply, as when the
        // operation's deadline passed, fails the evaluation
        const error = (thrown.type === "object" || thrown.type === "function") && thrown.objectId !== undefined
          ? yield* Runtime.callFunctionOn({
            objectId: thrown.objectId,
            functionDeclaration: ThrownError.read,
            arguments: [{ value: thrown.subtype === "error" }],
            returnByValue: true
          }).pipe(
            on,
            Effect.map((read) => {
              if (read.wasThrown === true || !Array.isArray(read.result.value)) return undefined
              const [name, message, stack] = read.result.value as [string, string, string]
              return { name, message, stack }
            }),
            Effect.catchIf(
              (error) => !(error.reason._tag === "Protocol" && error.reason.error.reason._tag === "NoReply"),
              () => Effect.succeed(undefined)
            )
          )
          : undefined
        const frames = error === undefined ? [] : ownFrames(error.stack)
        return {
          _tag: "Exception",
          ...(error === undefined ? {} : { error: { name: error.name, message: error.message } }),
          text,
          exception: thrown.objectId === undefined
            ? primitive(thrown)
            : { type: remoteType(thrown) } as Adapter.RemoteValue,
          stack: frames.length === 0 ? Option.none() : Option.some(Kit.v8Stack(text, frames))
        } satisfies Adapter.RemoteResult
      }
      if (call.result === "handle") {
        return { _tag: "Value", value: handleOf(reply.result) } satisfies Adapter.RemoteResult
      }
      const encoded = yield* Effect.try({
        try: () => JSON.parse(String(reply.result.value)) as { readonly batch: number; readonly value: Serialized },
        catch: () => Kit.undecodable("Runtime.callFunctionOn", "the helper's result isn't JSON")
      })
      if (encoded.batch === 0 || document === undefined) {
        return { _tag: "Value", value: withBindings(encoded.value, () => undefined) } satisfies Adapter.RemoteResult
      }
      // The nodes it holds, as remote objects: WebKit's handle on a node. They go with the realm, so a realm that ends
      // before they are all read and their batch is released ends the call, its page closed or not
      return yield* inRealm(
        state,
        realm,
        Effect.gen(function*() {
          const batch = yield* Runtime.callFunctionOn({
            objectId: helper as Runtime.RemoteObjectId,
            functionDeclaration: Utility.takeNodes,
            arguments: [{ value: encoded.batch }]
          }).pipe(on)
          const objectIds = new Map<number, string>()
          if (batch.result.objectId !== undefined) {
            const { properties } = yield* Runtime.getProperties({
              objectId: batch.result.objectId,
              ownProperties: true
            })
              .pipe(on)
            for (const property of properties) {
              const index = Number(property.name)
              if (Number.isInteger(index) && property.value?.objectId !== undefined) {
                objectIds.set(index, property.value.objectId)
              }
            }
            yield* Runtime.releaseObject({ objectId: batch.result.objectId }).pipe(on, Effect.ignore)
          }
          return {
            _tag: "Value",
            value: withBindings(encoded.value, (index) => {
              const objectId = objectIds.get(index)
              return objectId === undefined ? undefined : { document: document.id, binding: objectId }
            })
          } satisfies Adapter.RemoteResult
        })
      )
    }),
    byValue
  )
})

/**
 * An image re-encoded in a realm by the browser's own encoder (`webkitUtility.ts`, `encodeImage`), from its base64
 * and type to `type`, at a quality from 0 to 1. Its base64 goes in parts, as a large function does: one inspector
 * message carries at most 128 KiB to the page. A browser that can't, or writes another type, is `Unsupported` as
 * `capability`, with the browser's reason.
 */
export const encodeImage = Effect.fnUntraced(function*(
  state: State,
  id: L1Target.RealmId,
  image: { readonly base64: string; readonly type: string },
  type: string,
  quality: number | undefined,
  capability: string
) {
  const realm = yield* realmOf(state, id)
  yield* initialized(realm.target.page)
  const reply = yield* inRealm(
    state,
    realm,
    Effect.gen(function*() {
      const helper = yield* Cache.get(state.helpers, id)
      const realmGone = Kit.realmFailure(realm, closingOf(state, realm))
      const on = <M extends string, P, A>(command: Protocol.Command<M, P, A>) =>
        inRealm(state, realm, Protocol.on(command, realm.session).pipe(Effect.mapError(realmGone)))
      const parts: Array<string> = []
      for (let at = 0; at < image.base64.length; at += Utility.base64PartLength) {
        parts.push(image.base64.slice(at, at + Utility.base64PartLength))
      }
      return yield* withStaged(state, realm, helper, parts, 8, (key) =>
        Runtime.callFunctionOn({
          objectId: helper as Runtime.RemoteObjectId,
          functionDeclaration: Utility.encodeImage,
          arguments: [
            { value: key },
            { value: image.type },
            { value: type },
            quality === undefined ? {} : { value: quality }
          ],
          awaitPromise: true,
          returnByValue: true
        }).pipe(on))
    })
  )
  if (reply.wasThrown === true || typeof reply.result.value !== "string") {
    const reason = reply.result.description ?? Kit.textOf(reply.result, "webkit")
    return yield* Effect.fail(
      Kit.unsupported(capability, `stock WebKit couldn't encode ${type} in the page: ${reason}`)
    )
  }
  return yield* Kit.decodeBase64(reply.result.value, "Runtime.callFunctionOn")
})

/** A console message's arguments, each object with a handle the model owns, and their release. */
export const consoleArguments = (state: State, realm: RealmEntry, objects: ReadonlyArray<Runtime.RemoteObject>) => ({
  values: objects.map((object): Adapter.RemoteValue => {
    const type = remoteType(object)
    if (object.objectId === undefined || object.subtype === "null") return primitive(object)
    const handle = state.ids.handle()
    state.handles.set(handle, { session: realm.session, realm: realm.id, objectId: object.objectId, group: undefined })
    const document = realm.document
    return type === "node"
      ? {
        type,
        handle,
        ...(document === undefined ? {} : { node: { document: document.id, binding: object.objectId } })
      }
      : { type, handle } as Adapter.RemoteValue
  }),
  release: (handles: ReadonlyArray<Adapter.HandleId>) => releaseHandles(state, handles)
})

/** A group given whole goes in one command, its anchors with it (QUIRKS.md, Q132). */
export const releaseHandles = (state: State, list: ReadonlyArray<Adapter.HandleId>) =>
  Effect.forEach(Groups.release(state.groups, state.handles, list), (released) =>
    (released._tag === "Group"
      ? dropAnchors(state, (_, group) => group === released.group).pipe(
        Effect.andThen(
          Runtime.releaseObjectGroup({ objectGroup: released.group }).pipe(Protocol.on(released.first.session))
        )
      )
      : Runtime.releaseObject({ objectId: released.handle.objectId as Runtime.RemoteObjectId }).pipe(
        Protocol.on(released.handle.session)
      )).pipe(Effect.ignore), { concurrency: "unbounded", discard: true })

/** Temporary node reads own their inspector objects only until the read ends. */
export const releaseNodes = (state: State, nodes: ReadonlyArray<Adapter.NodeBinding>) =>
  Effect.forEach(nodes, (node) => {
    const document = state.documents.get(node.document)
    const realm = document === undefined ? undefined : [...document.realms].find((realm) => !realm.ended)
    return realm === undefined
      ? Effect.void
      : Runtime.releaseObject({ objectId: node.binding as Runtime.RemoteObjectId }).pipe(
        Protocol.on(realm.session),
        Effect.ignore
      )
  }, { discard: true })

/**
 * A round trip on the frame's page: `Console.getLoggingChannels` changes nothing, and once its reply is in, the
 * worker folds every event received before it.
 */
export const settled = Effect.fnUntraced(function*(state: State, id: L1Target.NavigableId) {
  const page = yield* Effect.option(Effect.map(frameById(state, id), (frame) => frame.page))
  const target = Option.isSome(page) ? yield* Effect.option(targetOf(page.value)) : Option.none()
  if (Option.isSome(target)) {
    yield* Effect.ignore(Console.getLoggingChannels().pipe(Protocol.on(target.value.session)))
  }
  yield* state.buffer.run(() => {})
  if (Option.isSome(target)) {
    yield* waitFrameDiscovery(state, target.value)
  }
  if (Option.isSome(page) && page.value.target !== undefined && page.value.target !== Option.getOrUndefined(target)) {
    yield* waitFrameDiscovery(state, page.value.target)
  }
})
