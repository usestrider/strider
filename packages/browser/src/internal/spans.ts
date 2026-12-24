/**
 * The span every operation opens. One helper, so `Browser.SpanNameGenerator` names each
 * span and `Browser.TracerDisabledWhen` can suppress it, attributes are written as OpenTelemetry writes them
 * (`browser.operation`, `url.full` under the diagnostics preset, and `error.type` when the operation fails), and
 * recordings learn of each operation.
 */
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Predicate from "effect/Predicate"
import * as Diagnostics from "../Diagnostics.ts"
import type * as Target from "../Target.ts"
import type * as Adapter from "./adapter.ts"
import * as Recorders from "./recorders.ts"
import * as Redaction from "./redaction.ts"
import * as Tracing from "./tracing.ts"

let operations = 0

/** A new operation id, unique within the process. */
export const newId = (): Diagnostics.OperationId => `OP${++operations}` as Diagnostics.OperationId

/**
 * The id of the launch or connect whose span the current fiber is inside, which has no record to carry one. An
 * operation with a record clears it, so its failures take the record's.
 */
export const CurrentId = Context.Reference<Diagnostics.OperationId | undefined>(
  "@usestrider/browser/internal/Spans/CurrentId",
  { defaultValue: () => undefined }
)

/** An operation's span settings, as `Effect.withSpan` takes them. */
export interface Options {
  readonly attributes?: Readonly<Record<string, unknown>> | undefined
}

/** The target an operation's attributes name: its page, its context or its realm, or the browser. */
const targetOf = (attributes: Options["attributes"]): Target.Description => {
  const page = attributes?.["browser.page.id"]
  if (typeof page === "string") return { _tag: "Page", id: page as Target.NavigableId }
  const realm = attributes?.["browser.realm.id"]
  if (typeof realm === "string") return { _tag: "Realm", id: realm as Target.RealmId }
  if (attributes?.["browser.context.id"] !== undefined) return { _tag: "UserContext" }
  return { _tag: "Browser" }
}

/** The attribute that names a declaration's scope, from which its span's target is read. */
export const scopeAttributes = (scope: Adapter.DeclarationScope): Readonly<Record<string, string>> =>
  scope._tag === "Page"
    ? { "browser.page.id": scope.page }
    : scope._tag === "UserContext"
    ? { "browser.context.id": scope.context }
    : {}

/** A URL as the preset shows it (`redaction.ts`). */
export const redactUrl = Redaction.url

/**
 * OpenTelemetry's `error.type` for a failure: its tag, then its reason's where it has one, as
 * `LocatorError.StrictViolation`; `_OTHER`, OpenTelemetry's fallback, for a failure without a tag.
 */
export const errorType = (error: unknown): string => {
  const tag = Predicate.hasProperty(error, "_tag") && typeof error._tag === "string" ? error._tag : "_OTHER"
  const reason = Predicate.hasProperty(error, "reason") && Predicate.hasProperty(error.reason, "_tag")
    ? error.reason._tag
    : undefined
  return typeof reason === "string" ? `${tag}.${reason}` : tag
}

/**
 * Wraps an operation in its span, which carries `id` as `browser.operation.id`, as do the attributes its recordings
 * get. A caller with a record gives its id; one without, such as a launch, gives none, and each run gets a new one,
 * which `CurrentId` holds for its failures.
 */
export const operation =
  (name: string, options: Options = {}, id?: Diagnostics.OperationId) => <A, E, R>(self: Effect.Effect<A, E, R>) =>
    Effect.suspend(() => {
      const own = id ?? newId()
      const identified = Effect.provideService(self, CurrentId, id === undefined ? own : undefined)
      return wrap(name, options, identified, identified, own)
    })

/** Records a diagnostic event on its own span, without writing to an inherited span when suppressed. */
export const event = (name: string, attributes: Readonly<Record<string, unknown>>) =>
  wrap(
    name,
    { attributes },
    Effect.gen(function*() {
      const span = yield* Effect.currentSpan
      span.event(name, yield* Clock.currentTimeNanos, attributes)
    }),
    Effect.void
  )

const wrap = Effect.fnUntraced(function*<A, E, R>(
  name: string,
  options: Options,
  self: Effect.Effect<A, E, R>,
  suppressed: Effect.Effect<A, E, R>,
  id?: Diagnostics.OperationId
) {
  const operation: Tracing.Operation = { name, target: targetOf(options.attributes) }
  // Over a caller's attribute of the same name, so it stays the id the operation's failures carry
  const identity = id === undefined ? {} : { "browser.operation.id": id }
  const raw = { ...options.attributes, ...identity }
  if ((yield* Tracing.TracerDisabledWhen)(operation)) return yield* Recorders.observe(name, raw, false, suppressed)
  const preset = yield* Diagnostics.CurrentPreset
  const attributes: Record<string, unknown> = { "browser.operation": name }
  for (const [key, value] of Object.entries(options.attributes ?? {})) {
    attributes[key] = Redaction.attribute(key, value, preset)
  }
  Object.assign(attributes, identity)
  return yield* Effect.withSpan(
    Recorders.observe(name, raw, true, self).pipe(
      Effect.tapError((error) => Effect.annotateCurrentSpan("error.type", errorType(error)))
    ),
    (yield* Tracing.SpanNameGenerator)(operation),
    // The frame a span captures would be this line's, for every operation: `Operation.fn` adds its caller's instead
    { attributes, captureStackTrace: false }
  )
})
