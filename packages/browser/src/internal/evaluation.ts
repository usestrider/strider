/**
 * Evaluation in a page's documents. A function crosses as its source; its arguments
 * and its result cross by value through the serializer workers share, or the result stays where it
 * is, as a handle the caller's scope owns.
 *
 * - **`page.evaluate`** calls in the isolated world for the caller's code, `__strider_isolated__`, which
 *   isolated init scripts share, in the page's current document. Each connection names it on the wire with a
 *   suffix of its own (`worldNames.ts`), so two connections to one browser never share it. `evaluateInMainWorld` calls in the page's own
 *   world, with user activation inside `Page.withUserGesture`.
 * - **A document that ends before the call** is no failure: nothing ran, so the call goes to the new one. One
 *   that ends during it is `TargetGone`, since the function may have run partly, and nothing runs it again.
 * - **A handle** is a remote object in one realm, released by `release` or when its scope closes, once.
 *   A primitive result has no remote object, and its handle holds the value. A scope's handles in a realm are
 *   one object group, which its close releases in one command (QUIRKS.md, Q132).
 */
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Inspectable from "effect/Inspectable"
import * as Option from "effect/Option"
import { pipeArguments } from "effect/Pipeable"
import * as Scope from "effect/Scope"
import * as Deadline from "../Deadline.ts"
import type * as Diagnostics from "../Diagnostics.ts"
import * as JSHandle from "../JSHandle.ts"
import type * as MonotonicInstant from "../MonotonicInstant.ts"
import * as Reason from "../Reason.ts"
import type * as Target from "../Target.ts"
import type * as Adapter from "./adapter.ts"
import * as BrowserClock from "./browserClock.ts"
import * as FunctionSource from "./functionSource.ts"
import { isolatedWorld } from "./initScripts.ts"
import type * as Model from "./model.ts"
import * as Operation from "./operation.ts"
import * as Runtime from "./runtime.ts"
import * as Serialization from "./serialization.ts"

export { isolatedWorld }

/** The reasons an evaluation fails with, before a module names the operation in its own error. */
export type EvaluationReason =
  | Reason.EvaluationThrown
  | Reason.NotSerializable
  | Reason.Unsupported
  | Reason.BackendFailure
  | Reason.PromptBlocking

/** The reasons a call in a realm, or finding the realm, fails with: a value that can't cross is the helpers'. */
export type CallReason = Exclude<EvaluationReason, Reason.NotSerializable>

/** Why an evaluation didn't produce a value. An adapter deadline retains its original timeout;
 * a local evaluation timer has no adapter timeout, so the consuming operation supplies its own.
 */
export type Failure<R extends EvaluationReason = EvaluationReason> =
  | { readonly _tag: "Gone"; readonly error: Target.TargetGone; readonly unsent?: true | undefined }
  | { readonly _tag: "Reason"; readonly reason: R }
  | {
    readonly _tag: "Deadline"
    readonly error?: Deadline.Timeout | undefined
    readonly hint?: string | undefined
    readonly pendingNavigation?: true | undefined
  }

/** Converts a runtime `SendFailure` (such as from `Runtime.awaitNavigations`) into an `Evaluation.Failure`. */
export const fromSend = (failure: Runtime.SendFailure): Failure<CallReason> => {
  switch (failure._tag) {
    case "Gone":
    case "Reason":
      return failure
    case "Deadline":
      return {
        _tag: "Deadline",
        error: failure.error,
        hint: failure.hint,
        ...(failure.pendingNavigation === true ? { pendingNavigation: true } : {})
      }
  }
}

/** An adapter's failure, as an evaluation's: a call the browser didn't answer before the deadline is `Deadline`. */
export const fromAdapter = (
  error: Adapter.AdapterError | Deadline.Timeout,
  id: Diagnostics.OperationId,
  backend: string
): Failure<CallReason> => {
  const mapped = Operation.fromAdapter(error, id, backend)
  if (mapped._tag === "Timeout") return { _tag: "Deadline", error: mapped.error }
  if (mapped._tag === "Gone" && !Deadline.isTimeout(error) && error.unsent === true) {
    return { ...mapped, unsent: true }
  }
  return mapped
}

/** The text of a thrown value that isn't an object, as `String` gives it, or `undefined` for an object. */
const primitiveText = (value: Adapter.RemoteValue): string | undefined => {
  switch (value.type) {
    case "undefined":
    case "null":
      return value.type
    case "string":
    case "bigint":
      return value.value
    case "number":
    case "boolean":
      return String(value.value)
    default:
      return undefined
  }
}

/**
 * An exception's name and message: an Error's as its adapter gives them, with an empty name as `Error`. Otherwise
 * they are from the text the browser gives (`Uncaught TypeError: boom`), and a thrown value that isn't an object,
 * such as a string, reads as an `Error` whose message is the value.
 */
export const exception = (result: Extract<Adapter.RemoteResult, { readonly _tag: "Exception" }>) => {
  const primitive = primitiveText(result.exception)
  if (primitive !== undefined) return { name: "Error", message: primitive, stack: Option.none<string>() }
  if (result.error !== undefined) {
    return { name: result.error.name || "Error", message: result.error.message, stack: result.stack }
  }
  // Chromium's text ends with the stack, which `stack` has
  const text = result.text.replace(/^Uncaught (\(in promise\) )?/, "").replace(/\n\s+at [\s\S]*$/, "")
  const colon = text.indexOf(": ")
  const named = colon > 0 && /^[A-Za-z_$][\w$]*$/.test(text.slice(0, colon))
  return {
    name: named ? text.slice(0, colon) : "Error",
    message: named ? text.slice(colon + 2) : text,
    stack: result.stack
  }
}

const notSerializable = (error: Serialization.Unserializable): Failure => ({
  _tag: "Reason",
  reason: new Reason.NotSerializable({ path: error.path, hint: error.hint })
})

/** What a handle stands for in a call: its remote object, or the primitive it holds. */
const localOf = (handle: HandleImpl<unknown>): Adapter.LocalValue =>
  handle.value.type !== "undefined" && "handle" in handle.value && handle.value.handle !== undefined
    ? { _tag: "Handle", handle: handle.value.handle }
    : { _tag: "Value", value: handle.value }

/** The kinds of value that cross only by reference, so a handle that holds one without a remote object can't cross. */
const byReferenceOnly: ReadonlySet<Adapter.RemoteValue["type"]> = new Set([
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

/**
 * What a handle at `path` of the arguments crosses as, or why it can't. It crosses only into its own realm, and one
 * that holds its value rather than a remote object, as a console argument may, can't when the value has no by-value
 * form, such as a function, which would otherwise cross as `undefined`. Only the value itself is checked: what such a
 * value holds is left out as it is when read. A released handle is a defect.
 */
const admit = (handle: HandleImpl<unknown>, path: string, realm: Target.RealmId): Adapter.LocalValue => {
  if (handle.realm !== realm) {
    throw new Serialization.Unserializable(
      path,
      "A handle crosses only into its own realm; read its value, or evaluate in the handle's realm"
    )
  }
  if (handle.released) throw new Error("A JSHandle was used after it was released")
  const local = localOf(handle)
  if (local._tag === "Value" && byReferenceOnly.has(local.value.type)) {
    throw new Serialization.Unserializable(
      path,
      `A ${local.value.type} has no by-value form, and this handle holds no reference to it`
    )
  }
  return local
}

/**
 * The arguments as local values, and whether any argument (directly or nested, including a primitive handle) was a
 * `JSHandle` bound to `realm`. A handle crosses as itself into its own realm; anything else crosses by value, and the
 * first that can't fails with the path to it.
 */
export const toLocalWithHandles = (
  args: ReadonlyArray<unknown>,
  realm: Target.RealmId,
  offset = 0,
  name?: string
): Effect.Effect<{ readonly values: ReadonlyArray<Adapter.LocalValue>; readonly hasHandles: boolean }, Failure> =>
  Effect.suspend(() => {
    let hasHandles = false
    // A nested handle stands as the remote value it holds, which carries its handle when it has a remote object
    const nested = (value: object, path: string) => {
      if (!(value instanceof HandleImpl)) return undefined
      hasHandles = true
      admit(value, path, realm)
      return value.value
    }
    try {
      const values = args.map((arg, index): Adapter.LocalValue => {
        const path = name ?? `args[${index + offset}]`
        if (arg instanceof HandleImpl) {
          hasHandles = true
          return admit(arg, path, realm)
        }
        return { _tag: "Value", value: Serialization.toRemote(arg, path, nested) }
      })
      return Effect.succeed({ values, hasHandles })
    } catch (error) {
      if (!(error instanceof Serialization.Unserializable)) throw error
      return Effect.fail(notSerializable(error))
    }
  })

/**
 * The arguments as local values. A handle crosses as itself into its own realm, whether it is an argument or nested
 * anywhere inside one; anything else crosses by value, and the first that can't fails with the path to it. `name`
 * is what a path calls a lone argument that the caller passed as part of something else.
 */
export const toLocal = (
  args: ReadonlyArray<unknown>,
  realm: Target.RealmId,
  offset = 0,
  name?: string
): Effect.Effect<ReadonlyArray<Adapter.LocalValue>, Failure> =>
  Effect.map(toLocalWithHandles(args, realm, offset, name), ({ values }) => values)

/** A result by value, as a JavaScript value. */
export const fromRemote = (value: Adapter.RemoteValue): Effect.Effect<unknown, Failure> =>
  Effect.suspend(() => {
    try {
      return Effect.succeed(Serialization.fromRemote(value))
    } catch (error) {
      if (!(error instanceof Serialization.Unserializable)) throw error
      return Effect.fail(notSerializable(error))
    }
  })

/**
 * A library function's answer, read as one of the strings it can return. The remote value is checked as it came,
 * not materialized first, so any other answer, whatever its type, is a backend's answer the library can't read:
 * `BackendFailure{kind: "IncompatibleResponse"}` naming the operation, its hint naming the type that came back.
 */
export const fromRemoteLiteral =
  <const Literals extends ReadonlyArray<string>>(
    literals: Literals,
    method: string
  ) =>
  (value: Adapter.RemoteValue): Effect.Effect<Literals[number], Failure> => {
    if (value.type === "string" && literals.includes(value.value)) {
      return Effect.succeed(value.value as Literals[number])
    }
    const answer = value.type === "string"
      ? `the string ${JSON.stringify(value.value)}`
      : `a value of type ${value.type}`
    return Effect.fail({
      _tag: "Reason" as const,
      reason: new Reason.BackendFailure({
        kind: "IncompatibleResponse",
        method,
        hint: `The page answered ${answer}, not one of ${literals.join(", ")}`
      })
    })
  }

export interface Call {
  readonly releaseResult?: boolean | undefined
  /** The operation sending a write; absent for read-only queries. */
  readonly dispatch?: Operation.Record | undefined
  readonly realm: Target.RealmId
  readonly functionDeclaration: string
  readonly arguments: ReadonlyArray<Adapter.LocalValue>
  readonly result: "value" | "handle"
  /** Waits for a returned promise, and so assimilates a thenable; without it, the promise is the result. */
  readonly awaitPromise?: boolean | undefined
  /** The object group a handle result joins (`groupOf`). */
  readonly group?: string | undefined
  readonly userActivation: boolean
  /** The page whose dialogs can pause the call: one nothing will decide fails it at once. */
  readonly page: Option.Option<Model.PageEntry>
  readonly at: MonotonicInstant.MonotonicInstant
  readonly id: Diagnostics.OperationId
}

/** Calls a function in a realm, until the deadline: its result, or why there is none. */
export const call = (
  runtime: Runtime.Runtime,
  options: Call
): Effect.Effect<Adapter.RemoteValue, Failure<CallReason>> =>
  Effect.gen(function*() {
    if (options.dispatch !== undefined) {
      yield* Operation.applyingInput
      yield* Operation.sending(options.dispatch)
    }
    const call = runtime.model.adapter.evaluate(options.realm, {
      functionDeclaration: options.functionDeclaration,
      arguments: options.arguments,
      awaitPromise: options.awaitPromise ?? true,
      result: options.result,
      ...(options.releaseResult === true ? { releaseResult: true } : {}),
      ...(options.group === undefined ? {} : { group: options.group }),
      userActivation: options.userActivation
    })
    const evaluated = (options.dispatch === undefined ? call : Operation.answered(options.dispatch, call)).pipe(
      Effect.mapError((error) => fromAdapter(error, options.id, runtime.backend)),
      BrowserClock.until(options.at),
      Effect.flatMap(Option.match({
        onNone: () => Effect.fail<Failure<CallReason>>({ _tag: "Deadline" }),
        onSome: Effect.succeed
      }))
    )
    const result = yield* unlessPromptBlocked(options.page, evaluated)
    if (result._tag === "Exception") {
      return yield* Effect.fail<Failure<CallReason>>({
        _tag: "Reason",
        reason: new Reason.EvaluationThrown({
          exception: exception(result),
          hint: "The function threw, or returned a promise that rejected"
        })
      })
    }
    return result.value
  })

/**
 * Ends `self` at once when the page has or gets an open dialog nothing will decide. A browser can leave a request
 * unanswered while a dialog is open, as Chromium does one that makes an isolated world.
 */
export const unlessPromptBlocked = <A, E, R>(
  page: Option.Option<Model.PageEntry>,
  self: Effect.Effect<A, E, R>,
  blocks?: () => boolean
): Effect.Effect<A, E | Failure<CallReason>, R> =>
  Option.match(page, {
    onNone: () => self,
    onSome: (page) =>
      Effect.raceFirst(
        self,
        Effect.mapError(
          Runtime.promptBlocked(page, false, blocks),
          (failure): Failure<CallReason> => failure._tag === "Reason" ? failure : { _tag: "Deadline" }
        )
      )
  })

/** A deadline that passed with the browser yet to give a document's realm, saying so and naming an open dialog. */
export const unanswered = <R extends EvaluationReason>(
  failure: Failure<R>,
  page: Model.PageEntry,
  noun: "page" | "frame"
): Failure<R> => {
  if (failure._tag !== "Deadline") return failure
  const status = page.state.getUnsafe().status
  const dialog = status._tag === "Open" && Option.isSome(status.prompt)
    ? ` while it showed ${
      /^(alert|unknown)$/.test(status.prompt.value.kind) ? "an" : "a"
    } ${status.prompt.value.kind} dialog`
    : ""
  return { ...failure, hint: `The ${noun} didn't answer before the deadline${dialog}` }
}

/**
 * The realm of a world in a page's current document. A document that ends before the realm is found is
 * followed to the next one: nothing ran in it. Under a dialog nothing will decide it fails with `PromptBlocking`,
 * or with `underPrompt: "whenHeld"` only where that dialog keeps the browser from making the world.
 */
export const pageRealm = (
  runtime: Runtime.Runtime,
  page: Model.PageEntry,
  world: Adapter.World,
  id: Diagnostics.OperationId,
  at: MonotonicInstant.MonotonicInstant,
  underPrompt: "fail" | "whenHeld" = "fail"
): Effect.Effect<Target.RealmId, Failure> =>
  Effect.gen(function*() {
    const follow = Runtime.followDocuments(runtime, page, at)
    while (true) {
      yield* Runtime.awaitNavigations(page, page.id, id, at).pipe(Effect.mapError(fromSend))
      if ((yield* BrowserClock.left(at)) <= 0) return yield* Effect.fail<Failure>({ _tag: "Deadline" })
      const open = yield* Effect.raceFirst(
        Runtime.openState(page, id).pipe(
          Effect.mapError(fromSend),
          Effect.map((state) => ({ _tag: "Open" as const, state }))
        ),
        Effect.as(Runtime.navigationPending(page, page.id), { _tag: "Navigating" as const })
      ).pipe(
        BrowserClock.until(at),
        Effect.flatMap(
          Option.match({ onNone: () => Effect.fail<Failure>({ _tag: "Deadline" }), onSome: Effect.succeed })
        )
      )
      if (open._tag === "Navigating") continue
      const again = follow()
      const answer = runtime.model.adapter.realm(open.state.document.id, world).pipe(
        Effect.map((id) => ({ _tag: "Realm" as const, id })),
        Effect.catch((error) => {
          const reason = Deadline.isTimeout(error) ? undefined : error.reason
          if (reason?._tag === "Gone" && (reason.target._tag === "Document" || reason.target._tag === "Realm")) {
            return Effect.succeed(new Runtime.Again(Runtime.reportedGone(open.state.document.id, error)))
          }
          return Effect.fail(unanswered(fromAdapter(error, id, runtime.backend), page, "page"))
        })
      )
      const realm = yield* Effect.raceFirst(
        unlessPromptBlocked(
          Option.some(page),
          answer,
          underPrompt === "whenHeld"
            ? () => runtime.model.adapter.worldHeld(open.state.document.id, world)
            : undefined
        ),
        Effect.as(Runtime.navigationPending(page, page.id), new Runtime.Again())
      )
      if (realm._tag === "Realm") return realm.id
      yield* again(realm.gone).pipe(Effect.mapError(fromSend))
    }
  })

/** The realm of a world in one document, failing with `PromptBlocking` under a dialog of `page` nothing will decide. */
export const documentRealm = (
  runtime: Runtime.Runtime,
  page: Option.Option<Model.PageEntry>,
  document: Target.DocumentId,
  world: Adapter.World,
  id: Diagnostics.OperationId
): Effect.Effect<Target.RealmId, Failure<CallReason>> =>
  unlessPromptBlocked(
    page,
    runtime.model.adapter.realm(document, world).pipe(
      Effect.mapError((error) => fromAdapter(error, id, runtime.backend))
    )
  )

// ── Handles ───────────────────────────────────────────────────────────────────────────────────────────────

const TypeId = "~@usestrider/browser/JSHandle"

const handleError = (operation: string, reason: JSHandle.JSHandleErrorReason, id: Diagnostics.OperationId) =>
  new JSHandle.JSHandleError({ operation, reason, diagnostics: Operation.diagnostics(id) })

/** A handle operation's failure, as the handle's error, its realm's end, or the deadline. */
const asHandleFailure = (operation: string, record: Operation.Record) => (failure: Failure) => {
  const id = record.id
  return failure._tag === "Gone"
    ? failure.error
    : failure._tag === "Deadline"
    ? record.timeout(
      record.dispatch._tag === "MayHaveBeenSent"
        ? Option.some("The realm didn't answer before the deadline; the function may still be running")
        : Option.none()
    )
    : failure.reason._tag === "PromptBlocking"
    // A handle's operations have no `PromptBlocking`: a dialog nothing decides holds the realm as a failure would
    ? handleError(
      operation,
      new Reason.BackendFailure({ kind: "Rejected", method: operation, hint: failure.reason.message }),
      id
    )
    : handleError(operation, failure.reason, id)
}

/**
 * What a handle holds, from the response that made it: a primitive's value, a node's tag or name, and another
 * object's kind.
 */
const preview = (value: Adapter.RemoteValue): string => {
  switch (value.type) {
    case "undefined":
    case "null":
      return value.type
    case "string":
      return JSON.stringify(value.value)
    case "bigint":
      return `${value.value}n`
    case "number":
    case "boolean":
      return String(value.value)
    case "node": {
      const name = value.value?.localName === undefined ? value.value?.nodeName : `<${value.value.localName}>`
      return name === undefined ? "node" : `node ${name}`
    }
    default:
      return value.type
  }
}

/** A handle: a remote object in one realm, or a primitive held here; released once. */
/** The kinds of value with no properties of their own to hold. */
const primitive: ReadonlySet<Adapter.RemoteValue["type"]> = new Set([
  "undefined",
  "null",
  "string",
  "number",
  "boolean",
  "bigint"
])

export class HandleImpl<A> implements JSHandle.JSHandle<A> {
  readonly [TypeId] = TypeId as typeof TypeId
  readonly realm: Target.RealmId
  readonly value: Adapter.RemoteValue
  readonly runtime: Runtime.Runtime
  readonly page: Option.Option<Model.PageEntry>
  released = false
  /** What its release does instead of releasing its object, for a handle that shares it with other owners. */
  disown: Effect.Effect<void> | undefined = undefined
  constructor(
    runtime: Runtime.Runtime,
    realm: Target.RealmId,
    value: Adapter.RemoteValue,
    page: Option.Option<Model.PageEntry>
  ) {
    this.runtime = runtime
    this.realm = realm
    this.value = value
    this.page = page
  }

  get remote(): Option.Option<Adapter.HandleId> {
    return "handle" in this.value && this.value.handle !== undefined ? Option.some(this.value.handle) : Option.none()
  }

  private run<B, R>(
    operation: string,
    fn: Function,
    args: ReadonlyArray<unknown>,
    result: "value" | "handle",
    then: (value: Adapter.RemoteValue) => Effect.Effect<B, Failure, R>,
    awaitPromise = true
  ): Effect.Effect<B, JSHandle.JSHandleError | Target.TargetGone | Deadline.Timeout, R> {
    return Effect.gen({ self: this }, function*() {
      if (this.released) return yield* Effect.die(new Error(`${operation}: the handle was released`))
      const record = yield* Operation.record
      const id = record.id
      const budget = record.budget
      const group = yield* groupFor(this.runtime, this.realm, result)
      return yield* Effect.gen({ self: this }, function*() {
        // The handle is the function's first argument, under the rules of any other
        const local = yield* toLocal([this, ...args], this.realm)
        // The call is on its way: a deadline after it can't say the function didn't run
        const value = yield* call(this.runtime, {
          dispatch: record,
          realm: this.realm,
          functionDeclaration: FunctionSource.declaration(fn),
          arguments: local,
          result,
          awaitPromise,
          group,
          userActivation: false,
          page: this.page,
          at: budget.at,
          id
        })
        return yield* then(value)
      }).pipe(Effect.mapError(asHandleFailure(operation, record)))
    }).pipe(Operation.named(operation, { attributes: { "browser.realm.id": this.realm } }))
  }

  evaluate<Args extends ReadonlyArray<unknown>, B>(fn: (value: A, ...args: Args) => B | Promise<B>, ...args: Args) {
    return this.run("JSHandle.evaluate", fn, args, "value", fromRemote) as Effect.Effect<
      JSHandle.Serialized<B>,
      JSHandle.JSHandleError | Target.TargetGone | Deadline.Timeout
    >
  }

  evaluateHandle<Args extends ReadonlyArray<unknown>, B>(
    fn: (value: A, ...args: Args) => B | Promise<B>,
    ...args: Args
  ) {
    return this.run(
      "JSHandle.evaluateHandle",
      fn,
      args,
      "handle",
      (value) => own<Awaited<B>>(this.runtime, this.realm, value, this.page)
    )
  }

  /**
   * `fn`'s result as a handle, as it is: a promise it returns is held, not waited for, and a thenable's `then`
   * isn't called.
   */
  private hold<Args extends ReadonlyArray<unknown>, B>(fn: (value: A, ...args: Args) => B, ...args: Args) {
    return this.run(
      "JSHandle.evaluateHandle",
      fn,
      args,
      "handle",
      (value) => own<B>(this.runtime, this.realm, value, this.page),
      false
    )
  }

  /**
   * The value's own enumerable string-keyed properties, each a handle in the caller's scope. One call collects
   * every key with its value, so each getter runs once, and one call per key hands its value out; the collection
   * is released after. Neither call waits for a promise, so a promise property is held as itself and a
   * thenable's `then` never runs. A primitive, which has no properties of its own to hold, gives an empty map at
   * once.
   */
  get properties(): Effect.Effect<
    ReadonlyMap<string, JSHandle.JSHandle>,
    JSHandle.JSHandleError | Target.TargetGone | Deadline.Timeout,
    Scope.Scope
  > {
    const operation = "JSHandle.properties"
    return Effect.gen({ self: this }, function*() {
      if (this.released) return yield* Effect.die(new Error(`${operation}: the handle was released`))
      const properties = new Map<string, JSHandle.JSHandle>()
      if (primitive.has(this.value.type)) return properties as ReadonlyMap<string, JSHandle.JSHandle>
      const collected = yield* Scope.make()
      return yield* Effect.gen({ self: this }, function*() {
        const entries =
          (yield* this.hold((value): ReadonlyArray<readonly [string, unknown]> =>
            Object.keys(value as object).map((key) => [key, (value as Record<string, unknown>)[key]] as const)
          ).pipe(Scope.provide(collected))) as unknown as HandleImpl<ReadonlyArray<readonly [string, unknown]>>
        const keys = yield* entries.evaluate((entries) => entries.map(([key]) => key))
        for (const [index, key] of keys.entries()) {
          properties.set(key, yield* entries.hold((entries, at: number) => entries[at]![1], index))
        }
        return properties as ReadonlyMap<string, JSHandle.JSHandle>
      }).pipe(Effect.ensuring(Scope.close(collected, Exit.void)))
    }).pipe(Operation.named(operation, { attributes: { "browser.realm.id": this.realm } }))
  }

  /** The value, read in its realm, which says whether the realm is still there. */
  get read() {
    return this.run("JSHandle.read", (value: unknown) => value, [], "value", fromRemote) as Effect.Effect<
      JSHandle.Serialized<A>,
      JSHandle.JSHandleError | Target.TargetGone | Deadline.Timeout
    >
  }

  get release(): Effect.Effect<void> {
    return Effect.suspend(() => {
      if (this.released) return Effect.void
      this.released = true
      if (this.disown !== undefined) return this.disown
      return Option.match(this.remote, {
        onNone: () => Effect.void,
        onSome: (handle) => releaseIn(this.runtime, this.realm, [handle])
      })
    })
  }

  pipe() {
    return pipeArguments(this, arguments)
  }
  toString() {
    return `JSHandle(${this.realm} ${preview(this.value)})`
  }
  toJSON() {
    return { _id: "JSHandle", realm: this.realm, type: this.value.type, preview: preview(this.value) }
  }
  [Inspectable.NodeInspectSymbol]() {
    return this.toJSON()
  }
}

/**
 * Releases a realm's handles. A page's script can hold the answer, a worker's realm's too on stock WebKit, so on a
 * closing page it is only waited for while the page answers.
 */
const releaseIn = (runtime: Runtime.Runtime, realm: Target.RealmId, handles: ReadonlyArray<Adapter.HandleId>) =>
  Effect.suspend(() => {
    const releasing = runtime.model.adapter.releaseHandles(handles)
    return Option.match(runtime.model.realmPage(realm), {
      onNone: () => releasing,
      onSome: (page) => Effect.asVoid(runtime.model.inPage(page, releasing))
    })
  })

/** A scope's handles in one realm: an object group, released together as the scope closes (Q132). */
export interface Group {
  readonly name: string
  readonly handles: Set<HandleImpl<unknown>>
}

const groups = new WeakMap<Scope.Scope, Map<Target.RealmId, Group>>()
let made = 0

/** The group of a scope's handles in a realm, made with the finalizer that releases them in one command. */
export const groupOf = (runtime: Runtime.Runtime, scope: Scope.Scope, realm: Target.RealmId): Effect.Effect<Group> =>
  Effect.suspend(() => {
    let realms = groups.get(scope)
    if (realms === undefined) {
      realms = new Map()
      groups.set(scope, realms)
    }
    const found = realms.get(realm)
    if (found !== undefined) return Effect.succeed(found)
    const group: Group = { name: `strider-${++made}`, handles: new Set() }
    const own = realms
    own.set(realm, group)
    return Scope.addFinalizer(
      scope,
      Effect.suspend(() => {
        own.delete(realm)
        const remote: Array<Adapter.HandleId> = []
        for (const handle of group.handles) {
          if (handle.released) continue
          handle.released = true
          remote.push(...Option.toArray(handle.remote))
        }
        return remote.length === 0 ? Effect.void : releaseIn(runtime, realm, remote)
      })
    ).pipe(Effect.as(group))
  })

/** The group a call's handle result joins: its scope's in the realm, where it asks for a handle. */
export const groupFor = (
  runtime: Runtime.Runtime,
  realm: Target.RealmId,
  result: "value" | "handle"
): Effect.Effect<string | undefined> =>
  result === "value" ?
    Effect.undefined :
    Effect.flatMap(Effect.serviceOption(Scope.Scope), (scope) =>
      Option.match(scope, {
        onNone: () => Effect.undefined,
        onSome: (scope) => Effect.map(groupOf(runtime, scope, realm), (group) => group.name)
      }))

/** A handle for a result, released with its group when the caller's scope closes. */
export const own = <A>(
  runtime: Runtime.Runtime,
  realm: Target.RealmId,
  value: Adapter.RemoteValue,
  page: Option.Option<Model.PageEntry>
): Effect.Effect<JSHandle.JSHandle<A>, never, Scope.Scope> =>
  Effect.gen(function*() {
    const handle = new HandleImpl<A>(runtime, realm, value, page)
    const group = yield* groupOf(runtime, yield* Effect.scope, realm)
    group.handles.add(handle as HandleImpl<unknown>)
    return handle
  })
