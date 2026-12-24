/**
 * The record of what happened that every failure carries, and the preset that decides how much of a URL is shown.
 *
 * Every failure carries its operation's record as `diagnostics`, which says, for an action, whether the input was
 * sent. `CurrentPreset` decides how much of a URL or URL pattern is shown: in an operation's span attributes, wherever
 * Effect's logger, formatter, or inspection shows a `NetworkRequest` or `NetworkResponse`, in the errors of connecting
 * to a browser's endpoint, in URL and URL-pattern validation errors, in navigation and tag insertion failures,
 * in `RouteError.pattern`, in route warnings and event-wait timeout hints, and in exported traces.
 * Under `"strict"`, the default, `url.full` keeps a URL's origin and path with each query value redacted. Diagnostics
 * such as validation errors, navigation and tag insertion failures, and event-wait hints also withhold unparseable
 * or unsafe inputs. Under `"local"`, these diagnostics show the full URL or pattern.
 *
 * @stability unstable
 * @since 0.1.0
 */
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import { dual } from "effect/Function"
import * as Schema from "effect/Schema"
import * as MonotonicInstant from "./MonotonicInstant.ts"

/**
 * Schema for the id of an operation, which its failures, its span, and its trace entry carry.
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const OperationId = Schema.String.pipe(Schema.brand("~@usestrider/browser/Diagnostics/OperationId"))

/**
 * Id of an operation, which links a failure's diagnostics to its span and its entry in a trace.
 *
 * **Details**
 *
 * The span carries it in the `browser.operation.id` attribute, and the operation's step in a trace in the parameter of
 * that name. Every run of an operation has an id of its own, and so does a step of another operation.
 *
 * **Gotchas**
 *
 * Some failures have an id that no span carries: those of an event wait or a `waitFor`, of a call refused before it
 * starts, such as `page.goto` with an invalid URL, of a route handler's own run, and of a connection's protocol
 * handshake under a `layerConnect`.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type OperationId = typeof OperationId.Type

/**
 * Schema for whether an operation's command reached the browser.
 *
 * **Details**
 *
 * `MayHaveBeenSent`: the command left and no answer came back, so it may have taken effect. Strider never sends
 * it again, since a second click isn't the same as one. `Acknowledged` records a successful adapter write or
 * creation reply, a dispatched evaluation's reply, an engine action's confirmation, or an explicit browser rejection. Local refusal and a missing
 * reply do not prove acknowledgement. A later write starts uncertain again; earlier replies do not confirm it.
 * Overlapping calls and steps stay uncertain if any write is still unanswered, including one whose wait ended
 * without a reply or was interrupted. When all writes in that overlap are acknowledged, any browser rejection
 * makes the result `"rejected"`. A subsequent sequential write starts with evidence of its own. Read-only steps
 * do not keep a write overlap open or replace later dispatch evidence when they finish. A guarded child reports
 * `NotSent` for its gesture; its cancellation does not erase earlier writes from the enclosing operation.
 *
 * Acknowledgement can describe a retried held-key or held-button release. It does not by itself prove that the
 * requested gesture was sent: recovery can fail, or the gesture can be refused before dispatch after recovery.
 * An adapter method can send several commands, so its reply does not describe each intermediate command.
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const DispatchState = Schema.Union([
  Schema.TaggedStruct("NotSent", {}),
  Schema.TaggedStruct("MayHaveBeenSent", {}),
  Schema.TaggedStruct("Acknowledged", { result: Schema.Literals(["ok", "rejected"]) })
])

/**
 * Whether an operation's command reached the browser.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type DispatchState = typeof DispatchState.Type

/**
 * Schema for one step of an operation and how far it got.
 *
 * **Details**
 *
 * `step` names what was attempted, such as "resolve locator" or a protocol command like
 * `Input.dispatchMouseEvent`.
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const StepEvidence = Schema.Struct({
  step: Schema.String,
  state: Schema.Literals(["unsent", "uncertain", "ok", "rejected"]),
  at: MonotonicInstant.MonotonicInstant
})

/**
 * One step of an operation and how far it got.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type StepEvidence = typeof StepEvidence.Type

/**
 * Schema for one de-duplicated observation, as kept by `Timeout` and `ExpectationFailed`.
 *
 * **Details**
 *
 * `value` is whatever was observed: a text, a count, a status.
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const ObservedValue = Schema.Struct({
  at: MonotonicInstant.MonotonicInstant,
  value: Schema.Unknown
})

/**
 * One de-duplicated observation, as kept by `Timeout` and `ExpectationFailed`.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type ObservedValue = typeof ObservedValue.Type

/**
 * Schema for what was known about cleanup owned by an operation and its steps when an error was built.
 *
 * **Details**
 *
 * A retried held-input release reports `Completed` or `Failed`. An abandoned page or context creation reports
 * `Pending`: its reply or release may still be outstanding. Reporting does not extend the deadline or transfer
 * cleanup ownership. For several outcomes, `Failed` takes precedence over `Pending`, then `Completed`, then
 * `NotNeeded`; the first known failure supplies the cause. Later scope finalizers do not change an earlier snapshot.
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const CleanupState = Schema.Union([
  Schema.TaggedStruct("NotNeeded", {}),
  Schema.TaggedStruct("Pending", {}),
  Schema.TaggedStruct("Completed", {}),
  Schema.TaggedStruct("Failed", { cause: Schema.String })
])

/**
 * What happened to the cleanup an operation needed.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type CleanupState = typeof CleanupState.Type

/**
 * The record of what an operation sent and saw, which every failure carries as `diagnostics`.
 *
 * **Details**
 *
 * `progress` lists the steps in order, so a failure shows where it stopped. `lastObserved` is the final
 * observation before the failure, when there was one. All fields are snapshots of the evidence then known.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export class Diagnostics extends Schema.Class<Diagnostics>("@usestrider/browser/Diagnostics")({
  operationId: OperationId,
  dispatch: DispatchState,
  progress: Schema.Array(StepEvidence),
  lastObserved: Schema.Option(ObservedValue),
  cleanup: CleanupState
}) {}

/**
 * Schema for how much of a URL or URL pattern Strider shows in spans, logs, diagnostic messages, and exported traces.
 *
 * **Details**
 *
 * - `"strict"`: ordinary URLs (`url.full`, logs, inspection) keep their origin and path, with each query value
 *   `REDACTED` and no credentials or fragment. URL and pattern validation diagnostics, navigation and tag insertion
 *   failures, route warnings, event-wait hints, invalid CLI `--site` errors, and toolkit `control` mismatches
 *   also redact or withhold unparseable or non-authority URLs, `javascript:` and unsafe `about:` URLs, `data:`
 *   payloads, and opaque patterns. For production, exported traces, and agents.
 * - `"local"`: URL and pattern redaction is off. For a developer's own machine.
 *
 * Chromium WebUI navigation refusals name the host under both presets.
 *
 * Text passed as `Redacted` stays redacted under both, except in an exported trace's DOM snapshots: there,
 * `"local"` shows the values of password inputs and of fields filled with `Redacted` text.
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const Preset = Schema.Literals(["local", "strict"])

/**
 * How much of a URL or URL pattern Strider shows in spans, logs, diagnostic messages, and exported traces.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type Preset = typeof Preset.Type

/**
 * Reference to the preset in effect, which Strider reads when it shows a URL or URL pattern.
 *
 * **Details**
 *
 * The default is `"strict"`, tests included; set it with `withPreset`. Each operation's span reads it as it
 * opens, for its `url.full`, a connection's `browser.endpoint`, and a route's `browser.route.pattern`, and so does the
 * operation's `Deadline.Timeout`, for the URL it names in its `url` field and its message. Connecting to a browser
 * reads it for the endpoint its errors name, and for the spans of the HTTP requests that look the browser up. URL and
 * URL-pattern validation (`InvalidInput` hints/expected text) reads it when validation fails, and `RouteError.pattern`
 * reads it at route registration or when a handler's `requestBody`/`responseBody` read fails: under `"strict"`,
 * credentials, query values, fragments, `data:` payloads, unparseable inputs, `javascript:`, unsafe `about:`,
 * non-authority URLs, non-hierarchical `URLPattern` objects, `RegExp` route patterns, and raw runtime `URLPattern`
 * error text are redacted or withheld.
 *
 * Navigation and tag insertion failures use the preset active when they occur for the reason's `url` or `blocked`
 * field and its message. Under `"strict"`, a withheld navigation URL is `None`, a withheld tag URL is `REDACTED`,
 * and CSP keywords such as `inline` stay visible.
 *
 * Locator descriptions in spans, errors, capture hints, handler diagnostics, and expectation subjects and
 * diagnostic observations follow the preset. Under `"strict"`, URL details follow the same rules and locator
 * RegExp arguments become `REDACTED`.
 * URL-bearing selector attributes such as `href` and `src` give relative and scheme-prefixed URLs context,
 * including with CSS namespace prefixes and XPath `contains` and `starts-with`. Strict keeps the relative
 * path and any explicit host and port, drops credentials and fragments, and redacts query values. CSS `*=` and
 * `$=` and XPath `contains` on URL attributes also redact bare query values and ambiguous value tails, such as
 * text before a query separator or a token ending in Base64 padding. The URL rules apply to each URL in
 * `ping` and `srcset` and to recognizable URLs in ordinary attributes. Labels such as `Tel:` or
 * `About: our team` stay visible.
 *
 * Route warnings use the preset at registration. A warning about a refused decision uses the deciding route's
 * preset. A warning about pending changes that couldn't be applied uses the preset of the last route to update
 * those changes. Event-wait hints use the preset at subscription. Invalid CLI `--site` values and toolkit
 * `control` mismatches use the preset in force when the command runs. Exported traces read it at `exportTrace` time
 * for step params (including `browser.route.pattern`) and recorded step error messages, including event-wait timeouts.
 *
 * @stability unstable
 * @category references
 * @since 0.1.0
 */
export const CurrentPreset: Context.Reference<Preset> = Context.Reference<Preset>(
  "@usestrider/browser/Diagnostics/CurrentPreset",
  { defaultValue: () => "strict" }
)

/**
 * Sets the preset for everything inside an effect.
 *
 * **When to use**
 *
 * Use to see whole URLs while developing locally, without changing what production shows.
 *
 * **Example** (Showing local detail while debugging)
 *
 * ```ts import.meta.vitest
 * import { Diagnostics, Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const openCart = Effect.fn("openCart")(function*(page: Page.Page) {
 *   yield* page.goto("https://shop.example.com/cart?session=abc")
 * }, Diagnostics.withPreset("local"))
 * ```
 *
 * @see {@link CurrentPreset} for the reference it sets
 *
 * @stability unstable
 * @category combinators
 * @since 0.1.0
 */
export const withPreset: {
  (preset: Preset): <A, E, R>(self: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
  <A, E, R>(self: Effect.Effect<A, E, R>, preset: Preset): Effect.Effect<A, E, R>
} = dual(
  2,
  <A, E, R>(self: Effect.Effect<A, E, R>, preset: Preset): Effect.Effect<A, E, R> =>
    Effect.provideService(self, CurrentPreset, preset)
)
