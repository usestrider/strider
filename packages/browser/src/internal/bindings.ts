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
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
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
import * as Handlers from "./handlers.ts"
import type * as Model from "./model.ts"
import * as Operation from "./operation.ts"
import * as Serializer from "./pageSerializer.ts"
import * as Restoration from "./restoration.ts"
import * as Runtime from "./runtime.ts"
import * as Serialization from "./serialization.ts"

/**
 * The page side. This function is serialized; it must not close over host code. `serializerOf` is the source of
 * `pageSerializer.ts`, evaluated.
 */
export const install = (name: string, bridge: string, token: string, transport: string, serializerOf: any) => {
  const global = globalThis as any
  const key = global.Symbol.for("strider.binding." + token)
  if (global[key] !== undefined) return
  const P = global.Promise
  const E = global.Error
  const then = P.prototype.then
  const resolved = P.resolve()
  const apply = global.Reflect.apply
  const isArray = global.Array.isArray
  const ownKeys = global.Object.keys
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
    if (typeof value !== "object" || value === null) return stringify(value)
    let text = ""
    if (isArray(value)) {
      for (let i = 0; i < value.length; i++) text += (i === 0 ? "" : ",") + json(value[i])
      return "[" + text + "]"
    }
    const keys = ownKeys(value)
    for (let i = 0; i < keys.length; i++) {
      text += (i === 0 ? "" : ",") + stringify(keys[i]) + ":" + json(value[keys[i]])
    }
    return "{" + text + "}"
  }
  // Each call waits here, with what it sends, until it is answered
  const pending = new Map<
    number,
    {
      text: string | undefined
      // Whether it has been sent, and the channel it went over
      sent: boolean
      channel: unknown
      resolve: (value: unknown) => void
      reject: (error: unknown) => void
    }
  >()
  let next = 0
  let live = true
  let queued = false
  // Between `pagehide` and `pageshow`, when no later task or microtask may run
  let leaving = false
  // The last call made before the page was last restored from the back/forward cache
  let restoredAt: number | undefined
  const channel = () => transport === "console" ? debug : global[bridge]
  // Sends every call not yet sent, in one message
  const flush = () => {
    queued = false
    const calls: Array<string> = []
    const sending: Array<{ sent: boolean; channel: unknown }> = []
    for (const [, waiting] of pending) {
      if (waiting.sent || waiting.text === undefined) continue
      calls[calls.length] = waiting.text
      sending[sending.length] = waiting
    }
    if (calls.length === 0) return
    let payload = ""
    for (let i = 0; i < calls.length; i++) payload += (i === 0 ? "" : ",") + calls[i]
    payload = "[" + payload + "]"
    const over = channel()
    try {
      if (transport === "console") debug({ __striderWebSocket: token }, payload)
      else over(payload)
    } catch {
      // A restored document before its channel is back: `resume` sends them
      return
    }
    for (let i = 0; i < sending.length; i++) {
      sending[i]!.sent = true
      sending[i]!.channel = over
    }
  }
  const schedule = () => {
    if (leaving) return flush()
    if (queued) return
    queued = true
    apply(then, resolved, [flush])
  }
  global.addEventListener?.("pagehide", () => {
    leaving = true
    flush()
  }, true)
  global.addEventListener?.("pageshow", (event: any) => {
    leaving = false
    // Added as the document started, so ahead of the page's own listeners and the calls they make
    if (event.persisted) restoredAt = next
  }, true)
  // Read as the call is made. The arguments count as two levels down towards the depth that crosses.
  const textOf = (id: number, args: Array<unknown>) => {
    try {
      return "[" + id + "," + json(serialize(args, [], [], 2)) + "]"
    } catch (error) {
      let message = "The arguments couldn't be read"
      try {
        message = String(error)
      } catch {}
      return "[" + id + ",null," + stringify(message) + "]"
    }
  }
  const call = (...args: Array<unknown>) =>
    new P((resolve: (value: unknown) => void, reject: (error: unknown) => void) => {
      if (!live) return reject(new E(`Binding "${name}" was removed`))
      if (pending.size >= 4096) {
        return reject(new E(`Binding "${name}" has 4096 calls waiting for their answer; await some first`))
      }
      const id = ++next
      const waiting = { text: undefined as string | undefined, sent: false, channel: undefined, resolve, reject }
      pending.set(id, waiting)
      waiting.text = textOf(id, args)
      schedule()
    })
  global.Object.defineProperty(global, name, { value: call, configurable: true, writable: true })
  global.Object.defineProperty(global, key, {
    configurable: true,
    value: {
      // Sends what a restored document couldn't: calls made since the restore over a channel that has been
      // replaced since, as Firefox's is, and any not sent at all. A call from before it arrived, so is left alone.
      resume: () => {
        const now = channel()
        for (const [id, waiting] of pending) {
          if (restoredAt !== undefined && id > restoredAt && waiting.channel !== now) waiting.sent = false
        }
        flush()
      },
      settle: (id: number, ok: boolean, value: unknown) => {
        const waiting = pending.get(id)
        if (waiting === undefined) return
        pending.delete(id)
        if (ok) waiting.resolve(value)
        else waiting.reject(new E(value))
      },
      remove: () => {
        live = false
        if (global[name] === call) delete global[name]
        for (const waiting of pending.values()) waiting.reject(new E(`Binding "${name}" was removed`))
        pending.clear()
      }
    }
  })
}

const source = (name: string, bridge: string, token: string, transport: string) =>
  `(${install.toString()})(${
    [name, bridge, token, transport].map((value) => JSON.stringify(value)).join(",")
  },${Serializer.source});`

const keyOf = (token: string) => `globalThis[Symbol.for(${JSON.stringify("strider.binding." + token)})]`

/** A name exposed, with its script once declared. */
interface Exposed {
  readonly token: string
  readonly number: number
  script?: string | undefined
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
              ...live.flatMap((each) => each.script === undefined ? [] : [`try {\n${each.script}\n} catch {}`])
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
    const taken: "page" | "context" | undefined = names.context.has(name)
      ? "context"
      : page === undefined
      ? ([...names.pages.values()].some((set) => set.has(name)) ? "page" : undefined)
      : names.pages.get(page.id)?.has(name)
      ? "page"
      : undefined
    if (taken !== undefined) {
      return yield* Effect.fail(fail(
        new Binding.NameTaken({
          name,
          by: taken,
          hint: `Release the binding that exposes it on the ${taken} first, or choose another name`
        })
      ))
    }
    const owned = page === undefined ? names.context : (() => {
      let set = names.pages.get(page.id)
      if (set === undefined) names.pages.set(page.id, set = new Map())
      return set
    })()
    const number = ++names.issued
    const token = `${names.id}.${number}`
    const entry: Exposed = { token, number }
    owned.set(name, entry)
    const services = yield* Effect.context<R>()
    const environment = yield* Effect.context<never>()
    const budget = yield* Deadline.DefaultBudget
    const clock = yield* BrowserClock.CurrentClock
    const scope = yield* Scope.fork(yield* Effect.scope)
    // Apart from the bridge's, to unregister the init script before the function is removed from open documents,
    // while the calls made meanwhile still find their channel
    const declarationScope = yield* Scope.fork(scope)
    const bridgeScope = yield* Scope.fork(scope)
    const bridgeName = `__strider_binding_${token.replaceAll(/[-.]/g, "")}`
    const transport = adapter.info.protocol === "webkit" ? "console" : "binding"
    const script = source(name, bridgeName, token, transport)
    const mapped = (error: Adapter.AdapterError | Deadline.Timeout) => {
      const failure = Operation.fromAdapter(error, record.id, runtime.backend)
      return failure._tag === "Reason" ? fail(failure.reason as Binding.BindingErrorReason) : failure.error
    }
    let live = true
    interface Call {
      readonly realm: Target.RealmId
      readonly payload: Effect.Effect<string, Adapter.AdapterError>
      readonly source: Binding.Source
      readonly ownership: { readonly isAlive: () => boolean; readonly release?: Effect.Effect<void> | undefined }
    }
    // Calls whose answer hasn't been settled. Each document bounds its own (`install`), so none is refused here.
    const calls = new Set<Call>()
    const incoming = yield* Queue.unbounded<Call>()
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
        Effect.asVoid,
        // The calling document has gone, and there is no one to answer
        Effect.catch((error) =>
          error._tag === "AdapterError" && error.reason._tag === "Gone" ? Effect.void : Effect.fail(error)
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
          Effect.provideContext(services),
          Effect.exit
        )
        if (Exit.isSuccess(exit)) return yield* settle(realm, id, true, exit.value)
        const error = Cause.findErrorOption(exit.cause)
        if (Option.isSome(error)) return yield* settle(realm, id, false, messageOf(error.value))
        yield* Handlers.report(failed, exit.cause)
        yield* settle(realm, id, false, failed)
      }).pipe(
        Effect.catchCause((cause) =>
          Handlers.report(failed, cause).pipe(
            Effect.andThen(settle(realm, id, false, failed)),
            Effect.ignore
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
        const call: Call = { realm, payload, source: { page: origin.page, frame: origin.frame }, ownership }
        calls.add(call)
        Queue.offerUnsafe(incoming, call)
        return true
      },
      failed: () => {},
      ended: () => {}
    }
    // The calls of one message, each as [id, arguments], or [id, null, why] where the page couldn't read them
    const answerAll = Effect.fnUntraced(function*(call: Call, payload: string) {
      const entries: unknown = JSON.parse(payload)
      for (const entry of Array.isArray(entries) ? entries : []) {
        if (!Array.isArray(entry) || typeof entry[0] !== "number") continue
        const [id, args, why] = entry as [number, Adapter.RemoteValue | null, unknown]
        const each = args === null
          ? Handlers.report(`Binding "${name}" call failed`, Cause.die(why)).pipe(
            Effect.andThen(settle(call.realm, id, false, failed)),
            Effect.ignore
          )
          : answer(call.realm, id, args, call.source)
        yield* each.pipe(Effect.forkIn(scope))
      }
    })
    yield* Stream.fromQueue(incoming).pipe(
      Stream.runForEach((call) =>
        call.payload.pipe(
          Effect.interruptible,
          BrowserClock.timeoutOn(clock, Duration.toMillis(budget)),
          Effect.flatMap((result) =>
            Option.isNone(result)
              ? Effect.die("payload fetch did not complete")
              : answerAll(call, result.value)
          ),
          Effect.catchCause((cause) => !live ? Effect.void : Handlers.report(`Binding "${name}" call failed`, cause)),
          Effect.ensuring(Effect.suspend(() => {
            calls.delete(call)
            return call.ownership.release ?? Effect.void
          })),
          Effect.forkIn(scope)
        )
      ),
      Operation.detached,
      Effect.provideContext(environment),
      Effect.forkIn(scope)
    )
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
      owned.delete(name)
      // First, so that no document opened from here on gets the function after the open ones are listed
      yield* Scope.close(declarationScope, Exit.void).pipe(
        Effect.catchCause((cause) => Handlers.report(`Binding "${name}" unregistration failed`, cause))
      )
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
    }).pipe(
      Effect.ensuring(
        Scope.close(scope, Exit.void).pipe(
          Effect.catchCause((cause) => Handlers.report(`Binding "${name}" teardown failed`, cause))
        )
      ),
      Operation.detached
    )
    let removing: Fiber.Fiber<void, never> | undefined
    const remove: Effect.Effect<void> = Effect.suspend(() =>
      removing === undefined
        ? cleanup.pipe(
          Effect.forkIn(runtime.model.scope),
          Effect.flatMap((fiber) => {
            removing = fiber
            return Fiber.join(fiber)
          })
        )
        : Fiber.join(removing)
    )
    yield* Effect.addFinalizer(() => remove)
    yield* Effect.gen(function*() {
      yield* adapter.declare(
        page === undefined ? { _tag: "UserContext", context: context.id } : { _tag: "Page", page: page.id },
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
      entry.script = script
      // Documents already open get the binding now; the declaration covers the ones that follow.
      // Read as each script is sent: one released after is removed by what follows. One released meanwhile isn't
      // installed, and is removed again from a document that opened before its declaration was in
      for (const each of yield* pagesNow) {
        yield* inDocumentsOf(each, () => live ? `() => { ${script} }` : removal)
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
