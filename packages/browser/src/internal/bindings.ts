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
import * as BoundedAdapter from "./boundedAdapter.ts"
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
  // Symbol, from a literal's own symbol key, as a page or a binding can replace the global
  const symbols = ({} as any).constructor.getOwnPropertySymbols(([] as any).constructor.prototype)[0].constructor
  const key = symbols.for("strider.binding." + token)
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
  const kept = global[symbols.for("@usestrider/browser/constructors")]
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
  // The host knows a call by its document and number, and a restored document by this name, which lasts through the
  // restore. A binding installed earlier gave the document its name, and may since have taken what one is made from
  let documentName = identity
  if (documentName === "") {
    for (const other of ({} as any).constructor.getOwnPropertySymbols(global)) {
      try {
        // Only this registry's: what another connection installed may give no name, or none this one can use
        if (other.description.startsWith("strider.binding." + token.slice(0, token.lastIndexOf(".") + 1))) {
          const given = global[other].document
          if (typeof given === "string") documentName = given
        }
      } catch {}
      if (documentName !== "") break
    }
  }
  // Else it is made as this installs, which in a new document is before its scripts can replace what makes it
  if (documentName === "") {
    try {
      const words = global.crypto.getRandomValues(new global.Uint32Array(4))
      for (let i = 0; i < 4; i++) documentName += words[i].toString(36) + "."
    } catch {
      try {
        documentName += global.performance.timeOrigin + "."
      } catch {}
      try {
        documentName += global.performance.now() + "."
      } catch {}
      try {
        documentName += global.Math.random()
      } catch {}
    }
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
    // Frozen, as a restore reads `document` to tell whose answers to send: it stays the name the calls were sent under
    value: ({} as any).constructor.freeze({
      document: documentName,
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
        // Whether the call has its answer, which the host takes as delivered
        if (waiting === undefined) return id <= next
        delete pending[id]
        waitingCount--
        if (ok) waiting.resolve(value)
        else waiting.reject(new E(value))
        return true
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
    })
  })
}

const source = (name: string, bridge: string, token: string, transport: string, identity = "") =>
  `(${install.toString()})(${
    [name, bridge, token, transport, identity].map((value) => JSON.stringify(value)).join(",")
  },${Serializer.source});`

/** The binding in a document, read through no global that a page, or a binding, can replace. */
const keyOf = (token: string) =>
  `(function () { return this })()[({}).constructor.getOwnPropertySymbols([].constructor.prototype)[0].constructor.for(${
    JSON.stringify("strider.binding." + token)
  })]`

/** A name exposed, with its script once declared. */
interface Exposed {
  readonly token: string
  readonly number: number
  /** The script that installs it in a document the host evaluates it in, named by `identity`. */
  script?: ((identity: string) => string) | undefined
  /** Whether a call from one of the page's documents still waits for its answer. */
  holds?: ((page: Target.NavigableId) => boolean) | undefined
  /** Sends what a restored document of the page, known by its name, has waiting for it to its new `realm`. */
  restored?: ((page: Target.NavigableId, document: string, realm: Target.RealmId) => Effect.Effect<void>) | undefined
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
const sweep = (
  prefix: string,
  issued: number,
  kept: ReadonlyArray<number>
) => `const global = (function () { return this })()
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
  functionDeclaration: () => string,
  kind?: "removal",
  failure?: string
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
  return runtime.model.inPage(owner, call, kind, failure)
}

const documentsIn = (state: Model.PageState): ReadonlyArray<Target.DocumentId> => [
  ...(state.status._tag === "Open" ? [state.status.document.id] : []),
  ...state.frames.flatMap((frame) => Option.toArray(frame.document))
]

/**
 * The names a document gives the registry's bindings numbered in `numbers`, one `number name` to a line. It reads no
 * global by name, as `sweep` doesn't.
 */
export const namesOf = (prefix: string, numbers: ReadonlyArray<number>) => `() => {
const global = (function () { return this })()
let found = ""
for (const key of ({}).constructor.getOwnPropertySymbols(global)) {
try {
const name = key.description
if (!name?.startsWith(${JSON.stringify(prefix)})) continue
const number = +name.slice(${prefix.length})
if (${JSON.stringify(numbers)}.includes(number)) found += number + " " + global[key].document + "\\n"
} catch {}
}
return found
}`

/**
 * Sends a restored document the answers kept for it, and those still to come. Before the document is told to send
 * its calls again, so that none it has an answer for is sent.
 */
const answerRestored = (
  runtime: Runtime.Runtime,
  registry: Registry,
  page: Model.PageEntry,
  document: Target.DocumentId
) =>
  Effect.suspend(() => {
    const waiting = [...registry.context.values(), ...registry.pages.get(page.id)?.values() ?? []].filter((each) =>
      each.holds?.(page.id) === true
    )
    if (waiting.length === 0) return Effect.void
    const adapter = runtime.model.adapter
    const call = Effect.gen(function*() {
      const realm = yield* adapter.realm(document, { _tag: "Main" })
      const result = yield* adapter.evaluate(realm, {
        functionDeclaration: namesOf(`strider.binding.${registry.id}.`, waiting.map((each) => each.number)),
        arguments: [],
        awaitPromise: false,
        result: "value",
        userActivation: false
      })
      if (result._tag !== "Value" || result.value.type !== "string") return
      const names = new Map(
        result.value.value.split("\n").map((line) => {
          const [number, name] = line.split(" ")
          return [Number(number), name]
        })
      )
      yield* Effect.forEach(waiting, (each) => {
        const name = names.get(each.number)
        return name === undefined ? Effect.void : each.restored!(page.id, name, realm)
      }, { concurrency: "unbounded", discard: true })
    }).pipe(
      Effect.catch((error) =>
        error._tag === "AdapterError" && error.reason._tag === "Gone" ? Effect.void : Effect.fail(error)
      )
    )
    return runtime.model.inPage(page, call)
  }).pipe(
    Effect.catchCause((cause) => Handlers.report("Answering a restored document's binding calls failed", cause))
  )

/**
 * Gives a restored page's documents the bindings exposed now: those removed while it was cached go, those added come,
 * and those it kept are given the answers they missed and told to send again what they still have waiting.
 */
const catchUp = (runtime: Runtime.Runtime, registry: Registry) => (page: Model.PageEntry) =>
  Effect.flatMap(
    page.state.get,
    (state) =>
      Effect.forEach(documentsIn(state), (document) => {
        const sweeping = evaluateIn(runtime, page, document, () => {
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
        )
        return Effect.andThen(answerRestored(runtime, registry, page, document), sweeping)
      }, { concurrency: "unbounded", discard: true })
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
    interface Answer {
      readonly ok: boolean
      readonly value: Adapter.RemoteValue
    }
    /** A call not yet answered in its document. */
    interface Waiting {
      /** The realm the document is in: the one the call came from, until a restore gives the document another. */
      realm: Target.RealmId
      /** Set while the answer is kept for a document that wasn't there to take it. */
      answer?: Answer | undefined
    }
    /** A document's calls not yet answered in it, by number. */
    interface Documented {
      readonly page: Target.NavigableId
      readonly calls: Map<number, Waiting>
    }
    // By page and the name the document gives itself, which lasts through a restore from the back/forward cache, as
    // neither its realm nor its id does. A call a restored document sends again is ignored, and an answer it wasn't
    // there to take is kept. A record goes once every call is answered, as its page closes, and as the binding goes.
    // A document that wasn't there for an answer keeps one, up to `departedLimit` of them, as no browser says when it
    // drops a cached document.
    const departedLimit = 64
    const documents = new Map<string, Documented>()
    const departed = new Set<string>()
    const watched = new Set<Target.NavigableId>()
    const forget = (key: string) => {
      documents.delete(key)
      departed.delete(key)
    }
    const depart = (key: string) => {
      departed.add(key)
      if (departed.size > departedLimit) forget(departed.values().next().value!)
    }
    /** One call of a document, being answered. */
    interface Answering {
      readonly key: string
      readonly id: number
      readonly record: Documented
      readonly call: Waiting
    }
    const failed = `Binding "${name}" handler failed`
    const answerFailed = `Binding "${name}" answer failed`
    /** What a call is rejected with where its own answer can't reach the page. */
    const refusal: Answer = { ok: false, value: { type: "string", value: failed } }
    /**
     * What became of an answer sent to a document: it says the call has it, it isn't there, no reply came, so it may
     * still arrive, or it never will.
     */
    type Sent =
      | { readonly _tag: "Taken" }
      | { readonly _tag: "Gone" }
      | { readonly _tag: "Unanswered" | "Refused"; readonly cause: Cause.Cause<unknown> }
    const send = (realm: Target.RealmId, id: number, answer: Answer) =>
      adapter.evaluate(realm, {
        functionDeclaration: `(id, ok, value) => ${keyOf(token)}?.settle(id, ok, value) === true`,
        arguments: [
          { _tag: "Value", value: { type: "number", value: id } },
          { _tag: "Value", value: { type: "boolean", value: answer.ok } },
          { _tag: "Value", value: answer.value }
        ],
        awaitPromise: false,
        result: "value",
        userActivation: false
      }).pipe(
        Effect.map((result): Sent =>
          result._tag === "Value" && result.value.type === "boolean" && result.value.value
            ? { _tag: "Taken" }
            : { _tag: "Refused", cause: Cause.die(result) }
        ),
        Effect.catch((error) =>
          Effect.succeed<Sent>(
            Deadline.isTimeout(error) || BoundedAdapter.noReply(error)
              ? { _tag: "Unanswered", cause: Cause.fail(error) }
              // The document isn't there: it has gone, or it is cached
              : error.reason._tag === "Gone"
              ? { _tag: "Gone" }
              : { _tag: "Refused", cause: Cause.fail(error) }
          )
        ),
        Effect.catchDefect((defect) => Effect.succeed<Sent>({ _tag: "Refused", cause: Cause.die(defect) }))
      )
    /**
     * Sends a call's answer to its document, or keeps it for a restore while the document isn't there or no reply
     * comes, as the document ignores an answer it already has. An answer that can never arrive is replaced by a
     * rejection. Succeeds with whether the document has this answer.
     */
    const deliver = (answering: Answering, answer: Answer): Effect.Effect<boolean> =>
      Effect.suspend(() => {
        const { call, id, key, record } = answering
        const realm = call.realm
        const keep = Effect.sync(() => {
          call.answer = answer
          if (documents.get(key) === record) depart(key)
          return false
        })
        return send(realm, id, answer).pipe(Effect.flatMap((sent) => {
          if (sent._tag === "Taken") {
            record.calls.delete(id)
            if (record.calls.size === 0 && documents.get(key) === record) forget(key)
            return Effect.succeed(true)
          }
          // Restored while the answer was on its way to where the document was
          if (call.realm !== realm) return deliver(answering, answer)
          // The rejection that replaces an answer is kept or counted without a second report
          if (sent._tag === "Gone" || answer === refusal) return keep
          return Handlers.report(answerFailed, sent.cause).pipe(
            Effect.andThen(
              sent._tag === "Unanswered" ? keep : deliver(answering, refusal).pipe(Effect.as(false))
            )
          )
        }))
      })
    const settle = (answering: Answering, ok: boolean, value: unknown) =>
      Effect.suspend(() => {
        let remote: Adapter.RemoteValue
        try {
          remote = Serialization.toRemote(value, "result")
        } catch (error) {
          if (!(error instanceof Serialization.Unserializable)) throw error
          ok = false
          remote = {
            type: "string",
            value: new Reason.NotSerializable({ path: error.path, hint: error.hint }).message
          }
        }
        return deliver(answering, { ok, value: remote })
      })
    entry.holds = (page) => [...documents.values()].some((record) => record.page === page)
    entry.restored = (page, document, realm) =>
      Effect.suspend(() => {
        const key = `${page} ${document}`
        const record = documents.get(key)
        if (record === undefined) return Effect.void
        departed.delete(key)
        const kept: Array<readonly [Answering, Answer]> = []
        for (const [id, call] of record.calls) {
          call.realm = realm
          // Taken here, so that only one restore sends it
          if (call.answer !== undefined) kept.push([{ key, id, record, call }, call.answer])
          call.answer = undefined
        }
        return Effect.forEach(kept, ([answering, answer]) =>
          deliver(answering, answer).pipe(
            Effect.catchCause((cause) => Handlers.report(answerFailed, cause))
          ), { concurrency: "unbounded", discard: true })
      })
    const notSerializable = (error: Serialization.Unserializable) =>
      new Reason.NotSerializable({ path: error.path, hint: error.hint }).message
    // Every exit of a call it has an id for settles the page's promise: a rejection carries a failure's message, and
    // anything else, a defect or an interruption, the fixed one, after it is logged.
    const answer = (answering: Answering, remote: Adapter.RemoteValue, source: Binding.Source) =>
      Effect.gen(function*() {
        const read = { value: remote }
        // As in an evaluation's arguments, a function or symbol is refused where it is an argument itself
        const items = read.value.type === "array" ? read.value.value ?? [] : []
        const refused = items.findIndex((item) => item.type === "function" || item.type === "symbol")
        if (refused !== -1) {
          return yield* settle(
            answering,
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
          return yield* settle(answering, false, notSerializable(error))
        }
        const args = yield* Schema.decodeUnknownEffect(schemas.arguments)(given).pipe(Effect.exit)
        if (Exit.isFailure(args)) {
          const issue = Cause.findErrorOption(args.cause)
          return yield* settle(answering, false, Option.isSome(issue) ? issue.value.message : "Invalid arguments")
        }
        const exit = yield* Effect.suspend(() => handler(args.value, source)).pipe(
          Effect.flatMap(Schema.encodeEffect(schemas.result)),
          registration.handler,
          Effect.provideContext(services),
          Effect.exit
        )
        if (Exit.isSuccess(exit)) return yield* settle(answering, true, exit.value)
        const error = Cause.findErrorOption(exit.cause)
        if (Option.isSome(error)) {
          const delivered = yield* settle(answering, false, messageOf(error.value))
          // With no page to hear of it now, and maybe none to come, the failure is logged
          if (!delivered) yield* Handlers.report(failed, exit.cause)
          return delivered
        }
        yield* Handlers.report(failed, exit.cause)
        return yield* settle(answering, false, failed)
      }).pipe(
        Effect.catchCause((cause) =>
          Handlers.report(failed, cause).pipe(
            Effect.andThen(settle(answering, false, failed))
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
    const forgetPage = Effect.fnUntraced(function*(id: Target.NavigableId) {
      const owner = (yield* context.state.get).pages.find((each) => each.id === id)
      // One the context doesn't list can't be waited for; its records go with the binding
      if (owner === undefined) return
      yield* Deferred.await(owner.closed)
      for (const [key, record] of documents) if (record.page === id) forget(key)
      watched.delete(id)
    })
    /** One message's call: [document, id, arguments], or [document, id, null, why] where the page couldn't read them. */
    const receiveCall = Effect.fnUntraced(function*(call: Call, payload: string) {
      const entry: unknown = JSON.parse(payload)
      if (!Array.isArray(entry) || typeof entry[0] !== "string" || typeof entry[1] !== "number") return
      const [document, id, args, why] = entry as [string, number, Adapter.RemoteValue | null, unknown]
      const page = call.source.page
      // A document that could make no name is told apart by its realm, so a restore finds nothing of it
      const key = `${page} ${document || call.realm}`
      let record = documents.get(key)
      if (record?.calls.has(id)) return
      if (record === undefined) documents.set(key, record = { page, calls: new Map() })
      const waiting: Waiting = { realm: call.realm }
      record.calls.set(id, waiting)
      const answering: Answering = { key, id, record, call: waiting }
      if (!watched.has(page)) {
        watched.add(page)
        yield* forgetPage(page).pipe(Effect.forkIn(scope))
      }
      const each = args === null
        ? Handlers.report(`Binding "${name}" call failed`, Cause.die(why)).pipe(
          Effect.andThen(settle(answering, false, failed))
        )
        : answer(answering, args, call.source)
      yield* each.pipe(Effect.forkIn(registration.handlers))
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
    const inDocumentsOf = Effect.fnUntraced(function*(
      owner: Model.PageEntry,
      functionDeclaration: () => string,
      kind?: "removal"
    ) {
      // A page still opening, such as a tab adopted by this operation, has documents the model doesn't hold yet,
      // and the init script registered meanwhile doesn't run in them: wait for it to open, as evaluation does.
      yield* Runtime.openState(owner, record.id).pipe(BrowserClock.until(record.budget.at), Effect.ignore)
      const visited = new Set<Target.DocumentId>()
      const visit = Effect.gen(function*() {
        for (const document of documentsIn(yield* owner.state.get)) {
          if (visited.has(document)) continue
          visited.add(document)
          yield* evaluateIn(runtime, owner, document, functionDeclaration, kind, removalFailed)
        }
      })
      yield* visit
      // A frame's document can have the init script before the model lists it: bring in what the browser has sent,
      // and visit what that adds. Only after the first visit, so that a page that doesn't answer is waited for once.
      yield* runtime.model.inPage(owner, adapter.settled(owner.id, Option.none()), kind, removalFailed)
      yield* visit
    })
    const removal = `() => { ${keyOf(token)}?.remove() }`
    const removalFailed = `Binding "${name}" removal failed`
    const cleanup = Effect.gen(function*() {
      if (!live) return
      live = false
      free()
      documents.clear()
      departed.clear()
      // First, so that no document opened from here on gets the function after the open ones are listed
      yield* Scope.close(declarationScope, Exit.void).pipe(
        Effect.catchCause((cause) => Handlers.report(`Binding "${name}" unregistration failed`, cause))
      )
      yield* Runtime.announcedPages(runtime, declarationTarget)
      // Each page on its own, so that one that doesn't answer leaves the others to lose the function
      const removeFrom = (owner: Model.PageEntry) =>
        inDocumentsOf(owner, () => removal, "removal").pipe(
          Effect.catchCause((cause) => Handlers.report(removalFailed, cause))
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
