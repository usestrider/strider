/**
 * Host bindings: `window[name](...)` in a page's documents, answered by a host handler.
 *
 * A binding is an init script that carries a host transport of its own, the same one WebSocket routing uses: a CDP
 * `Runtime.addBinding`, a BiDi `script.channel`, or WebKit console messages marked with the binding's token. The
 * adapter opts in only the targets the declaration covers, so a context without a binding gets none of it.
 *
 * A call's arguments go with it, serialized in the page (`pageSerializer.ts`), so the host never reads anything back
 * from a document that may have gone.
 */
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import * as Queue from "effect/Queue"
import * as Schema from "effect/Schema"
import * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import * as Binding from "../Binding.ts"
import * as Deadline from "../Deadline.ts"
import * as Reason from "../Reason.ts"
import type * as Target from "../Target.ts"
import type * as Adapter from "./adapter.ts"
import * as BrowserClock from "./browserClock.ts"
import * as DeclarationCleanup from "./declarationCleanup.ts"
import * as Handlers from "./handlers.ts"
import type * as Model from "./model.ts"
import * as Operation from "./operation.ts"
import * as Serializer from "./pageSerializer.ts"
import * as Restoration from "./restoration.ts"
import * as Runtime from "./runtime.ts"
import * as Serialization from "./serialization.ts"

/**
 * The page side. This function is serialized; it must not close over host code. `serializerOf` is the source of
 * `pageSerializer.ts`, evaluated. `transport` is how a call leaves: a console message, a function on `window` (a
 * `binding`), or one the host replaces in a restored document (a `channel`). `identity` names the document where the
 * host evaluates this in it; a document the init script runs in makes its own.
 */
export const install = (
  name: string,
  bridge: string,
  token: string,
  transport: string,
  identity: string,
  serializerOf: any
) => {
  const global = globalThis as any
  const key = global.Symbol.for("strider.binding." + token)
  if (global[key] !== undefined) return
  const P = global.Promise
  // Where a binding took Error's name, the one a thrown error inherits from. A binding's function has no prototype
  const E = global.Error?.prototype ? global.Error : (() => {
    try {
      return (null as any).message
    } catch (error) {
      return ({} as any).constructor.getPrototypeOf(({} as any).constructor.getPrototypeOf(error)).constructor
    }
  })()
  // From literals, as a binding can take Array's name
  const isArray = ([] as any).constructor.isArray
  const ownKeys = ({} as any).constructor.keys
  const stringify = global.JSON.stringify.bind(global.JSON)
  const debug = global.console.debug.bind(global.console)
  // The constructors kept as the document started come first (engine.ts, keepConstructors)
  const kept = global[global.Symbol.for("@usestrider/browser/constructors")]
  let serialize: any
  try {
    serialize = serializerOf((constructor: string) => {
      try {
        return kept?.[constructor] ?? global[constructor]
      } catch {
        return undefined
      }
    })
  } catch {}
  // Written out here, as `JSON.stringify` calls any `toJSON` the page has put on arrays or objects. Only
  // primitives are left to it.
  const json = (value: any): string => {
    if (typeof value !== "object" || value === null) {
      const primitive = stringify(value)
      // What has no JSON would leave a message the host can't read
      if (typeof primitive !== "string") throw new E("A part of the value can't be written")
      return primitive
    }
    let text = ""
    if (isArray(value)) {
      for (let i = 0; i < value.length; i++) text += (i === 0 ? "" : ",") + json(value[i])
      return "[" + text + "]"
    }
    const keys = ownKeys(value)
    for (let i = 0; i < keys.length; i++) {
      // Left out, as JSON.stringify does: the serializer's `ref` and `value` where it has none
      if (value[keys[i]] === undefined) continue
      text += (text === "" ? "" : ",") + stringify(keys[i]) + ":" + json(value[keys[i]])
    }
    return "{" + text + "}"
  }
  // Each call waits here until it is answered, by its number. A record, as a page can put its own class in Map's place
  const pending: Record<
    number,
    {
      // What it sends, kept once sent only where the channel can be replaced
      text: string | undefined
      // The channel it went over
      channel: unknown
      resolve: (value: unknown) => void
      reject: (error: unknown) => void
    }
  > = { __proto__: null } as any
  let waitingCount = 0
  let next = 0
  let live = true
  // Where the channel can be replaced, the host tells a call sent again by its document and number. Taken as this
  // installs, which in a new document is before its scripts can replace what makes it
  let documentName = identity
  if (transport === "channel" && documentName === "") {
    try {
      const words = global.crypto.getRandomValues(new global.Uint32Array(4))
      for (let i = 0; i < 4; i++) documentName += words[i].toString(36) + "."
    } catch {}
    documentName += global.performance?.timeOrigin + "." + global.performance?.now() + "." + global.Math.random()
  }
  const channel = () => transport === "console" ? debug : global[bridge]
  const send = (waiting: { text: string | undefined; channel: unknown }) => {
    const over = channel()
    try {
      if (transport === "console") debug({ __striderWebSocket: token }, waiting.text)
      else over(waiting.text)
    } catch {
      // A restored document before its channel is back: `resume` sends it
      return
    }
    waiting.channel = over
    if (transport !== "channel") waiting.text = undefined
  }
  // Read as the call is made. The arguments count as two levels down towards the depth that crosses.
  const textOf = (id: number, args: Array<unknown>) => {
    const head = "[" + stringify(documentName) + "," + id + ","
    try {
      return head + json(serialize(args, [], [], 2)) + "]"
    } catch (error) {
      let message = "The arguments couldn't be read"
      try {
        message = "" + error
      } catch {}
      return head + "null," + stringify(message) + "]"
    }
  }
  const call = (...args: Array<unknown>) =>
    new P((resolve: (value: unknown) => void, reject: (error: unknown) => void) => {
      if (!live) return reject(new E(`Binding "${name}" was removed`))
      if (waitingCount >= 4096) {
        return reject(new E(`Binding "${name}" has 4096 calls waiting for their answer; await some first`))
      }
      const id = ++next
      const waiting = { text: undefined as string | undefined, channel: undefined, resolve, reject }
      pending[id] = waiting
      waitingCount++
      waiting.text = textOf(id, args)
      send(waiting)
    })
  global.Object.defineProperty(global, name, { value: call, configurable: true, writable: true })
  global.Object.defineProperty(global, key, {
    configurable: true,
    value: {
      // Sends again every call that couldn't be sent, or went over a channel since replaced, as Firefox's is in a
      // restored document. The host ignores one it has already received.
      resume: () => {
        const now = channel()
        const ids = ownKeys(pending)
        for (let i = 0; i < ids.length; i++) {
          const waiting = pending[ids[i]]!
          if (waiting.text !== undefined && waiting.channel !== now) send(waiting)
        }
      },
      settle: (id: number, ok: boolean, value: unknown) => {
        const waiting = pending[id]
        if (waiting === undefined) return
        delete pending[id]
        waitingCount--
        if (ok) waiting.resolve(value)
        else waiting.reject(new E(value))
      },
      remove: () => {
        live = false
        if (global[name] === call) delete global[name]
        const ids = ownKeys(pending)
        for (let i = 0; i < ids.length; i++) {
          pending[ids[i]]!.reject(new E(`Binding "${name}" was removed`))
          delete pending[ids[i]]
        }
        waitingCount = 0
      }
    }
  })
}

const source = (name: string, bridge: string, token: string, transport: string, identity = "") =>
  `(${install.toString()})(${
    [name, bridge, token, transport, identity].map((value) => JSON.stringify(value)).join(",")
  },${Serializer.source});`

const keyOf = (token: string) => `globalThis[Symbol.for(${JSON.stringify("strider.binding." + token)})]`

/** A name exposed, with its script once declared. */
interface Exposed {
  readonly token: string
  readonly number: number
  /** The script that installs it in a document the host evaluates it in, named by `identity`. */
  script?: ((identity: string) => string) | undefined
}

/** What is exposed in a context now, by the context or by one of its pages. */
interface Registry {
  /** Starts each of its tokens, apart from those of any other connection to the browser. */
  readonly id: string
  /** The number of the newest token. */
  issued: number
  readonly context: Map<string, Exposed>
  readonly pages: Map<Target.NavigableId, Map<string, Exposed>>
}

const exposed = new WeakMap<Model.ContextEntry, Registry>()

/**
 * Brings the registry's bindings that a document holds up to date: each one `kept` sends again what it has waiting,
 * and the others are removed, except those newer than `issued`, whose install may reach the document first. A page,
 * or a binding, can replace any global, so this reads none by name.
 */
const sweep = (prefix: string, issued: number, kept: ReadonlyArray<number>) =>
  `const global = (function () { return this })()
for (const key of ({}).constructor.getOwnPropertySymbols(global)) {
try {
const name = key.description
if (!name?.startsWith(${JSON.stringify(prefix)})) continue
const number = +name.slice(${prefix.length})
if (number > ${issued}) continue
if (${JSON.stringify(kept)}.includes(number)) global[key].resume()
else {
global[key].remove()
delete global[key]
}
} catch {}
}`

/** Runs a function in a document's main world, unless the document has gone. */
const evaluateIn = (
  runtime: Runtime.Runtime,
  owner: Model.PageEntry,
  document: Target.DocumentId,
  functionDeclaration: () => string
) => {
  const adapter = runtime.model.adapter
  const call = adapter.realm(document, { _tag: "Main" }).pipe(
    Effect.flatMap((realm) =>
      adapter.evaluate(realm, {
        functionDeclaration: functionDeclaration(),
        arguments: [],
        awaitPromise: false,
        result: "value",
        userActivation: false
      })
    ),
    Effect.catch((error) =>
      error._tag === "AdapterError" && error.reason._tag === "Gone" ? Effect.void : Effect.fail(error)
    )
  )
  // A page that is closing takes the binding with it, so its answer needn't be waited for
  return runtime.model.inPage(owner, call)
}

const documentsIn = (state: Model.PageState): ReadonlyArray<Target.DocumentId> => [
  ...(state.status._tag === "Open" ? [state.status.document.id] : []),
  ...state.frames.flatMap((frame) => Option.toArray(frame.document))
]

/**
 * Gives a restored page's documents the bindings exposed now: those removed while it was cached go, those added come,
 * and those it kept are told to send again what they have waiting.
 */
const catchUp = (runtime: Runtime.Runtime, registry: Registry) => (page: Model.PageEntry) =>
  Effect.flatMap(
    page.state.get,
    (state) =>
      Effect.forEach(documentsIn(state), (document) =>
        evaluateIn(runtime, page, document, () => {
          // Read as the script is sent, so that a change made since the restore began is in it
          const live = [...registry.context.values(), ...registry.pages.get(page.id)?.values() ?? []]
          return `() => {\n${
            [
              sweep(`strider.binding.${registry.id}.`, registry.issued, live.map((each) => each.number)),
              // Each on its own, as on an open page: one that throws leaves the others to install
              ...live.flatMap((each) =>
                each.script === undefined ? [] : [`try {\n${each.script(crypto.randomUUID())}\n} catch {}`]
              )
            ].join("\n")
          }\n}`
        }).pipe(
          Effect.catchCause((cause) =>
            Handlers.report("Bringing a restored document's bindings up to date failed", cause)
          )
        ), { concurrency: "unbounded", discard: true })
  )

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : typeof error === "string" ? error : String(error)

export const expose = <A extends ReadonlyArray<unknown>, B, E, R>(
  runtime: Runtime.Runtime,
  context: Model.ContextEntry,
  page: Model.PageEntry | undefined,
  name: string,
  schemas: Binding.Schemas<A, B>,
  handler: Binding.Handler<A, B, E, R>
): Effect.Effect<Binding.Registration, Binding.BindingError | Target.TargetGone | Deadline.Timeout, Scope.Scope | R> =>
  Effect.gen(function*() {
    const fail = (reason: Binding.BindingErrorReason) =>
      new Binding.BindingError({ name, reason, diagnostics: Operation.diagnosticsNow() })
    const record = yield* Operation.record
    const adapter = runtime.model.adapter
    if (!/^[A-Za-z_$][\w$]*$/.test(name)) {
      return yield* Effect.fail(
        fail(new Reason.InvalidInput({ input: "name", expected: "a JavaScript identifier", hint: name }))
      )
    }
    let names = exposed.get(context)
    if (names === undefined) {
      names = { id: crypto.randomUUID(), issued: 0, context: new Map(), pages: new Map() }
      exposed.set(context, names)
      Restoration.addStep(context, catchUp(runtime, names))
    }
    const number = ++names.issued
    const token = `${names.id}.${number}`
    const entry: Exposed = { token, number }
    // Set as the name is reserved; only while it is this registration's, as once freed another may hold the name
    let owned: Map<string, Exposed> | undefined
    const free = () => {
      if (owned?.get(name) === entry) owned.delete(name)
    }
    const services = yield* Effect.context<R>()
    const environment = yield* Effect.context<never>()
    const budget = yield* Deadline.DefaultBudget
    const clock = yield* BrowserClock.CurrentClock
    // Not the caller's child: closing that must not wait for a handler where one of them is what closes it
    const scope = yield* Scope.make()
    // Apart from the bridge's, to unregister the init script before the function is removed from open documents,
    // while the calls made meanwhile still find their channel
    const declarationScope = yield* Scope.fork(scope)
    const bridgeScope = yield* Scope.fork(scope)
    const bridgeName = `__strider_binding_${token.replaceAll(/[-.]/g, "")}`
    // BiDi's channel is replaced in a restored document (`reconnects`), so a call may have to be sent again
    const transport = adapter.info.protocol === "webkit"
      ? "console"
      : adapter.info.protocol === "bidi"
      ? "channel"
      : "binding"
    const script = source(name, bridgeName, token, transport)
    const scriptFor = (identity: string) => source(name, bridgeName, token, transport, identity)
    const mapped = (error: Adapter.AdapterError | Deadline.Timeout) => {
      const failure = Operation.fromAdapter(error, record.id, runtime.backend)
      return failure._tag === "Reason" ? fail(failure.reason as Binding.BindingErrorReason) : failure.error
    }
    let live = true
    interface Call {
      readonly realm: Target.RealmId
      readonly payload: Effect.Effect<string, Adapter.AdapterError>
      readonly source: Binding.Source
      readonly release: Effect.Effect<void>
    }
    const incoming = yield* Queue.unbounded<Call>()
    /** The releases of the calls received and not yet let go of. */
    const held = new Set<Effect.Effect<void>>()
    /** A call's release, run once, however it is let go of. */
    const releaseOf = (release: Effect.Effect<void>) => {
      let released = false
      const once: Effect.Effect<void> = Effect.suspend(() => {
        if (released) return Effect.void
        released = true
        held.delete(once)
        return release.pipe(
          Effect.interruptible,
          BrowserClock.timeoutOn(clock, Duration.toMillis(budget)),
          Effect.flatMap((result) =>
            Option.isSome(result)
              ? Effect.void
              : Handlers.report(`Binding "${name}" call release failed`, Cause.die("release did not complete"))
          ),
          Effect.catchCause((cause) => Handlers.report(`Binding "${name}" call release failed`, cause))
        )
      }).pipe(Effect.uninterruptible)
      held.add(once)
      return once
    }
    const settle = (realm: Target.RealmId, id: number, ok: boolean, value: unknown) => {
      let remote: Adapter.RemoteValue
      try {
        remote = Serialization.toRemote(value, "result")
      } catch (error) {
        if (!(error instanceof Serialization.Unserializable)) throw error
        ok = false
        remote = { type: "string", value: new Reason.NotSerializable({ path: error.path, hint: error.hint }).message }
      }
      return adapter.evaluate(realm, {
        functionDeclaration: `(id, ok, value) => { ${keyOf(token)}?.settle(id, ok, value) }`,
        arguments: [
          { _tag: "Value", value: { type: "number", value: id } },
          { _tag: "Value", value: { type: "boolean", value: ok } },
          { _tag: "Value", value: remote }
        ],
        awaitPromise: false,
        result: "value",
        userActivation: false
      }).pipe(
        Effect.as(true),
        // The calling document has gone, and there is no one to answer
        Effect.catch((error) =>
          error._tag === "AdapterError" && error.reason._tag === "Gone" ? Effect.succeed(false) : Effect.fail(error)
        )
      )
    }
    const failed = `Binding "${name}" handler failed`
    const notSerializable = (error: Serialization.Unserializable) =>
      new Reason.NotSerializable({ path: error.path, hint: error.hint }).message
    // Every exit of a call it has an id for settles the page's promise: a rejection carries a failure's message, and
    // anything else, a defect or an interruption, the fixed one, after it is logged.
    const answer = (realm: Target.RealmId, id: number, remote: Adapter.RemoteValue, source: Binding.Source) =>
      Effect.gen(function*() {
        const read = { value: remote }
        // As in an evaluation's arguments, a function or symbol is refused where it is an argument itself
        const items = read.value.type === "array" ? read.value.value ?? [] : []
        const refused = items.findIndex((item) => item.type === "function" || item.type === "symbol")
        if (refused !== -1) {
          return yield* settle(
            realm,
            id,
            false,
            notSerializable(
              new Serialization.Unserializable(`args[${refused}]`, `A ${items[refused]!.type} can't cross by value`)
            )
          )
        }
        let given: unknown
        try {
          given = Serialization.fromRemote(read.value, "args")
        } catch (error) {
          if (!(error instanceof Serialization.Unserializable)) throw error
          return yield* settle(realm, id, false, notSerializable(error))
        }
        const args = yield* Schema.decodeUnknownEffect(schemas.arguments)(given).pipe(Effect.exit)
        if (Exit.isFailure(args)) {
          const issue = Cause.findErrorOption(args.cause)
          return yield* settle(realm, id, false, Option.isSome(issue) ? issue.value.message : "Invalid arguments")
        }
        const exit = yield* Effect.suspend(() => handler(args.value, source)).pipe(
          Effect.flatMap(Schema.encodeEffect(schemas.result)),
          registration.handler,
          Effect.provideContext(services),
          Effect.exit
        )
        if (Exit.isSuccess(exit)) return yield* settle(realm, id, true, exit.value)
        const error = Cause.findErrorOption(exit.cause)
        if (Option.isSome(error)) {
          const delivered = yield* settle(realm, id, false, messageOf(error.value))
          // With no page to hear of it, the failure is logged
          if (!delivered) yield* Handlers.report(failed, exit.cause)
          return delivered
        }
        yield* Handlers.report(failed, exit.cause)
        return yield* settle(realm, id, false, failed)
      }).pipe(
        Effect.catchCause((cause) =>
          Handlers.report(failed, cause).pipe(
            Effect.andThen(settle(realm, id, false, failed)),
            Effect.orElseSucceed(() => false)
          )
        )
      )
    const bridge: Adapter.HostBridge = {
      name: bridgeName,
      token,
      scope: bridgeScope,
      // The page's side reads the channel off `window` as it sends, so a restored document needs it there again
      reconnects: true,
      captured: (_realm, handle) => adapter.releaseHandles([handle]).pipe(Effect.ignore),
      receive: (realm, payload, origin, ownership) => {
        if (!live || origin._tag !== "Frame") return false
        const call: Call = {
          realm,
          payload,
          source: { page: origin.page, frame: origin.frame },
          release: releaseOf(ownership.release ?? Effect.void)
        }
        Queue.offerUnsafe(incoming, call)
        return true
      },
      failed: () => {},
      ended: () => {}
    }
    // Where the channel can be replaced, the calls received and not yet answered, by the document that made them, so
    // that one a restored document sends again is ignored. An answer drops its record, as does its page closing and
    // the binding going. A document that has gone before its answer keeps one, up to `departedLimit` of them.
    const departedLimit = 64
    const documents = new Map<string, { readonly page: Target.NavigableId; readonly ids: Set<number> }>()
    const departed = new Set<string>()
    const watched = new Set<Target.NavigableId>()
    const forget = (document: string) => {
      documents.delete(document)
      departed.delete(document)
    }
    const forgetPage = Effect.fnUntraced(function*(id: Target.NavigableId) {
      const owner = (yield* context.state.get).pages.find((each) => each.id === id)
      // One the context doesn't list can't be waited for; its records go with the binding
      if (owner === undefined) return
      yield* Deferred.await(owner.closed)
      for (const [document, record] of documents) if (record.page === id) forget(document)
      watched.delete(id)
    })
    /** One message's call: [document, id, arguments], or [document, id, null, why] where the page couldn't read them. */
    const receiveCall = Effect.fnUntraced(function*(call: Call, payload: string) {
      const entry: unknown = JSON.parse(payload)
      if (!Array.isArray(entry) || typeof entry[0] !== "string" || typeof entry[1] !== "number") return
      const [document, id, args, why] = entry as [string, number, Adapter.RemoteValue | null, unknown]
      const page = call.source.page
      if (transport === "channel") {
        let record = documents.get(document)
        if (record?.ids.has(id)) return
        if (record === undefined) documents.set(document, record = { page, ids: new Set() })
        record.ids.add(id)
        if (!watched.has(page)) {
          watched.add(page)
          yield* forgetPage(page).pipe(Effect.forkIn(scope))
        }
      }
      const each = args === null
        ? Handlers.report(`Binding "${name}" call failed`, Cause.die(why)).pipe(
          Effect.andThen(settle(call.realm, id, false, failed)),
          Effect.orElseSucceed(() => false)
        )
        : answer(call.realm, id, args, call.source)
      yield* each.pipe(
        Effect.tap((delivered) =>
          Effect.sync(() => {
            const record = documents.get(document)
            if (record === undefined) return
            if (delivered) {
              record.ids.delete(id)
              if (record.ids.size === 0) forget(document)
              return
            }
            departed.add(document)
            if (departed.size > departedLimit) forget(departed.values().next().value!)
          })
        ),
        Effect.forkIn(registration.handlers)
      )
    })
    const intake = Stream.fromQueue(incoming).pipe(
      // In the order they came, so that a call sent again is checked before an answer sent since drops its record
      Stream.runForEach((call) =>
        call.payload.pipe(
          Effect.interruptible,
          BrowserClock.timeoutOn(clock, Duration.toMillis(budget)),
          Effect.flatMap((result) =>
            Option.isNone(result)
              ? Effect.die("payload fetch did not complete")
              : receiveCall(call, result.value)
          ),
          Effect.catchCause((cause) => !live ? Effect.void : Handlers.report(`Binding "${name}" call failed`, cause)),
          Effect.ensuring(call.release)
        )
      ),
      Operation.detached,
      Effect.provideContext(environment),
      Effect.forkIn(scope)
    )
    const declarationTarget: Adapter.DeclarationScope = page === undefined
      ? { _tag: "UserContext", context: context.id }
      : { _tag: "Page", page: page.id }
    const pagesNow = page === undefined
      ? Effect.map(context.state.get, (state) => state.pages)
      : Effect.succeed([page])
    /** Runs a function in each of one page's documents. */
    const inDocumentsOf = Effect.fnUntraced(function*(owner: Model.PageEntry, functionDeclaration: () => string) {
      // A page still opening, such as a tab adopted by this operation, has documents the model doesn't hold yet,
      // and the init script registered meanwhile doesn't run in them: wait for it to open, as evaluation does.
      yield* Runtime.openState(owner, record.id).pipe(BrowserClock.until(record.budget.at), Effect.ignore)
      const visited = new Set<Target.DocumentId>()
      const visit = Effect.gen(function*() {
        for (const document of documentsIn(yield* owner.state.get)) {
          if (visited.has(document)) continue
          visited.add(document)
          yield* evaluateIn(runtime, owner, document, functionDeclaration)
        }
      })
      yield* visit
      // A frame's document can have the init script before the model lists it: bring in what the browser has sent,
      // and visit what that adds. Only after the first visit, so that a page that doesn't answer is waited for once.
      yield* runtime.model.inPage(owner, adapter.settled(owner.id, Option.none()))
      yield* visit
    })
    const removal = `() => { ${keyOf(token)}?.remove() }`
    const cleanup = Effect.gen(function*() {
      if (!live) return
      live = false
      free()
      // First, so that no document opened from here on gets the function after the open ones are listed
      yield* Scope.close(declarationScope, Exit.void).pipe(
        Effect.catchCause((cause) => Handlers.report(`Binding "${name}" unregistration failed`, cause))
      )
      yield* Runtime.announcedPages(runtime, declarationTarget)
      // Each page on its own, so that one that doesn't answer leaves the others to lose the function
      const removeFrom = (owner: Model.PageEntry) =>
        inDocumentsOf(owner, () => removal).pipe(
          Effect.catchCause((cause) => Handlers.report(`Binding "${name}" removal failed`, cause))
        )
      // One page at a time, as Firefox can take some 40 ms longer to answer several pages asked at once. Those with
      // a dialog open come last and together, so that several cost one timeout.
      const blocked: Array<Model.PageEntry> = []
      for (const each of yield* pagesNow) {
        if (Option.isSome((yield* each.state.get).dialog)) blocked.push(each)
        else yield* removeFrom(each)
      }
      yield* Effect.forEach(blocked, removeFrom, { concurrency: "unbounded", discard: true })
    }).pipe(Operation.detached)
    const registration = DeclarationCleanup.registration(
      cleanup,
      Effect.sync(() => {
        live = false
        free()
      }),
      // Calls still queued as the intake stops are released here, each apart, so that one holds up no other
      Effect.all([
        Scope.close(scope, Exit.void).pipe(
          Effect.catchCause((cause) => Handlers.report(`Binding "${name}" teardown failed`, cause))
        ),
        Effect.suspend(() =>
          Effect.forEach([...held], (release) => release, { concurrency: "unbounded", discard: true })
        )
      ], { concurrency: "unbounded", discard: true }),
      runtime.model.scope
    )
    const remove = registration.remove
    // Checked and reserved in one step, and nothing interrupts before the finalizer that frees the name is added
    yield* Effect.suspend(() => {
      const taken: "page" | "context" | undefined = names.context.has(name)
        ? "context"
        : page === undefined
        ? ([...names.pages.values()].some((set) => set.has(name)) ? "page" : undefined)
        : names.pages.get(page.id)?.has(name)
        ? "page"
        : undefined
      if (taken !== undefined) {
        return Effect.fail(fail(
          new Binding.NameTaken({
            name,
            by: taken,
            hint: `Release the binding that exposes it on the ${taken} first, or choose another name`
          })
        ))
      }
      if (page === undefined) owned = names.context
      else {
        owned = names.pages.get(page.id)
        if (owned === undefined) names.pages.set(page.id, owned = new Map())
      }
      owned.set(name, entry)
      return registration.addFinalizer
    }).pipe(Effect.uninterruptible)
    yield* intake
    yield* Effect.gen(function*() {
      yield* adapter.declare(
        declarationTarget,
        {
          _tag: "InitScript",
          source: script,
          world: { _tag: "Main" },
          phase: "environment",
          workers: false,
          timing: adapter.info.protocol === "webkit" ? "bestEffort" : "beforeAuthorScript",
          after: [],
          hostBridge: bridge
        }
      ).pipe(Scope.provide(declarationScope))
      entry.script = scriptFor
      yield* Runtime.announcedPages(runtime, declarationTarget)
      // Documents already open get the binding now; the declaration covers the ones that follow.
      // Read as each script is sent: one released after is removed by what follows. One released meanwhile isn't
      // installed, and is removed again from a document that opened before its declaration was in
      for (const each of yield* pagesNow) {
        yield* inDocumentsOf(each, () => live ? `() => { ${scriptFor(crypto.randomUUID())} }` : removal)
      }
    }).pipe(
      Effect.mapError(mapped),
      Effect.onError(() => remove)
    )
    return { remove }
  }).pipe(
    Operation.named(page === undefined ? "UserContext.exposeBinding" : "Page.exposeBinding", {
      attributes: page === undefined ? { "browser.context.id": context.id } : { "browser.page.id": page.id }
    })
  )
