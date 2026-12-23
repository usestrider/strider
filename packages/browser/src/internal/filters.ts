/**
 * What every event module's filter shares: checking it, which fails `next`,
 * `stream` and `history` alike with `SubscriptionError` before any event, and matching it.
 *
 * - A filter that doesn't compile, such as a URL pattern, is `InvalidInput`.
 * - A filter that asks for events the backend can't report is `Unsupported`, naming the capability.
 */
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as SubscriptionRef from "effect/SubscriptionRef"
import * as Diagnostics from "../Diagnostics.ts"
import * as Reason from "../Reason.ts"
import * as Subscription from "../Subscription.ts"
import * as BaseUrl from "./baseUrl.ts"
import * as Operation from "./operation.ts"
import * as Redaction from "./redaction.ts"
import type * as Runtime from "./runtime.ts"
import * as UrlPattern from "./urlPattern.ts"

/** A filter that doesn't compile, or asks for something nothing could match. */
export const invalid = (operation: string, input: string, expected: string, hint: string) =>
  new Subscription.SubscriptionError({
    operation,
    reason: new Reason.InvalidInput({ input, expected, hint }),
    diagnostics: Operation.diagnosticsNow()
  })

/** A filter the backend can't serve. */
export const unsupported = (operation: string, capability: string, backend: string, hint: string) =>
  new Subscription.SubscriptionError({
    operation,
    reason: new Reason.Unsupported({ capability, backend, hint }),
    diagnostics: Operation.diagnosticsNow()
  })

/**
 * A URL filter, compiled; `None` for none. A relative pattern resolves against the base URL of the context the
 * subscription is on, or its page's.
 */
export const url = (
  operation: string,
  pattern: string | undefined,
  base: string | undefined,
  input = "filter.url"
): Effect.Effect<Option.Option<(url: string) => boolean>, Subscription.SubscriptionError> =>
  pattern === undefined
    ? Effect.succeed(Option.none())
    : Effect.gen(function*() {
      // A value that isn't a string reaches here only from untyped code, and fails to compile
      const resolved = typeof pattern === "string" ? BaseUrl.resolve(pattern, base) : undefined
      try {
        return Option.some(
          resolved === undefined ? UrlPattern.compileString(pattern) : UrlPattern.compileMatcher(resolved.matcher)
        )
      } catch (error) {
        const preset = yield* Diagnostics.CurrentPreset
        const snapshot = UrlPattern.snapshot(resolved === undefined ? pattern : resolved.text)
        const make = (p: Diagnostics.Preset) =>
          invalid(operation, input, "a URL, a glob, or a URLPattern", UrlPattern.compileHint(snapshot, error, p))
        return yield* Effect.fail(Redaction.withErrorMessage(make(preset), (p) => make(p).message, preset))
      }
    })

/** Whether a URL matches a compiled filter, or there is none. */
export const urlMatches = (matches: Option.Option<(url: string) => boolean>, url: string): boolean =>
  Option.isNone(matches) || matches.value(url)

/** A text filter: a substring or a regular expression, or anything when there is none. */
export const text = (match: string | RegExp | undefined) => (value: string): boolean =>
  match === undefined ? true : typeof match === "string" ? value.includes(match) : new RegExp(match).test(value)

/** One value or several, or anything when there are none. */
export const among = <A>(wanted: A | ReadonlyArray<A> | undefined): (value: A) => boolean => {
  if (wanted === undefined) return () => true
  const set = new Set<A>(Array.isArray(wanted) ? wanted as ReadonlyArray<A> : [wanted as A])
  return (value: A) => set.has(value)
}

/** Fails when the backend reports a capability as unsupported, with its limitations as the hint. */
/** Whether the backend has a capability: one its table doesn't call unsupported. */
export const supported = (runtime: Runtime.Runtime, capability: string): Effect.Effect<boolean> =>
  Effect.map(SubscriptionRef.get(runtime.model.adapter.capabilities), (capabilities) => {
    const entry = capabilities.entries.find((each) => each.name === capability)
    return entry === undefined || entry.status !== "unsupported"
  })

export const requires = (
  runtime: Runtime.Runtime,
  operation: string,
  capability: string
): Effect.Effect<void, Subscription.SubscriptionError> =>
  Effect.flatMap(SubscriptionRef.get(runtime.model.adapter.capabilities), (capabilities) => {
    const entry = capabilities.entries.find((each) => each.name === capability)
    return entry === undefined || entry.status !== "unsupported"
      ? Effect.void
      : Effect.fail(
        unsupported(
          operation,
          capability,
          runtime.backend,
          entry.limitations.length > 0 ? entry.limitations.join("; ") : `${runtime.backend} can't report these`
        )
      )
  })

/**
 * What a filter asks of an event, in words, for a timed-out wait's hint: each part present, in order, such as
 * `whose URL matches "**\/foo.css"`.
 */
export const described = (parts: ReadonlyArray<string | undefined>): ReadonlyArray<string> =>
  parts.filter((part): part is string => part !== undefined)

/** A URL filter in words. */
export const describeUrl = (pattern: string | undefined, preset: Diagnostics.Preset): string | undefined =>
  pattern === undefined ? undefined : `whose URL matches ${Redaction.describeUrl(pattern, preset, "the pattern")}`

/** One value or several in words, `"GET or POST"`, after what they are. */
export const describeAmong = <A>(label: string, wanted: A | ReadonlyArray<A> | undefined): string | undefined =>
  wanted === undefined ? undefined : `${label} ${(Array.isArray(wanted) ? wanted : [wanted]).join(" or ")}`

/** A text filter in words. */
export const describeText = (label: string, match: string | RegExp | undefined): string | undefined =>
  match === undefined
    ? undefined
    : typeof match === "string"
    ? `whose ${label} contains ${JSON.stringify(match)}`
    : `whose ${label} matches ${String(match)}`
