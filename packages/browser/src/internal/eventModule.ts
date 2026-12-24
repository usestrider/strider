/**
 * The wiring every event module repeats: `next`, `stream` and `history` over one channel of `events.ts`.
 *
 * A module says what differs: how a target and a filter become a channel, the entries that match and how an
 * entry is delivered. `make` gives it the three operations, named as the module names them (`"Popup.next"`).
 * The public module keeps each operation's signature, overloads and documentation, and delegates to these.
 */
import * as Effect from "effect/Effect"
import type * as Scope from "effect/Scope"
import type * as Stream from "effect/Stream"
import type * as Deadline from "../Deadline.ts"
import type * as Diagnostics from "../Diagnostics.ts"
import type * as Subscription from "../Subscription.ts"
import type * as Target from "../Target.ts"
import * as Events from "./events.ts"
import * as Operation from "./operation.ts"
import type * as Spans from "./spans.ts"

/** What a module resolves from a target and a filter, before it subscribes or reads. */
export interface Prepared<A, B, DE = never> {
  readonly channel: Events.Channel<A>
  /** The entries `stream` and `history` take, and `next` waits for unless `waitsFor` is given. */
  readonly accepts: (entry: Events.Entry<A>) => boolean
  /** The entries `next` waits for, when they are not the ones the others take. */
  readonly waitsFor?: ((entry: Events.Entry<A>) => boolean) | undefined
  /** The event a caller sees, made as it is delivered, and as `history` reads it. */
  readonly deliver: (value: A) => B
  /** Delivery that takes an effect, for `next` alone. */
  readonly delivery?: Events.Delivery<A, B, DE> | undefined
}

/** What differs between event modules. */
export interface Spec<T, F, A, B, DE = never, LE = never> {
  /** The module's name, as its operations are: `"Popup"`. */
  readonly name: string
  /** What one event is called in a hint: `"a popup"`. */
  readonly noun: string
  /** What a filter asks of an event, as a timed-out `next`'s hint names it after the noun: `"whose URL matches …"`. */
  readonly describe?: ((filter: F | undefined, preset: Diagnostics.Preset) => ReadonlyArray<string>) | undefined
  /**
   * Resolves the target, checks what the backend must support, and compiles the filter, failing with
   * `SubscriptionError` for either. `operation` is the operation being run: `"Popup.next"`.
   * `forNext` indicates whether setup is for a one-shot wait, including `nextIn`.
   */
  readonly prepare: (
    target: T,
    filter: F | undefined,
    operation: string,
    forNext: boolean
  ) => Effect.Effect<Prepared<A, B, DE>, Subscription.SubscriptionError>
  /** What `next` fails with when the source of its events lost some (`Events.Kind.sourceLost`). */
  readonly sourceLost?: Events.Kind<A, B, LE>["sourceLost"]
  /** Span attributes of `next`, from its filter. */
  readonly attributes?: ((filter: F | undefined) => Spans.Options["attributes"]) | undefined
}

/** The three operations of an event module. */
export interface EventModule<T, F, B, DE = never, LE = never> {
  readonly next: <PE = never, PR = never>(
    target: T,
    filter?: F | undefined,
    where?: Subscription.Where<B, PE, PR> | undefined,
    /** Told once that the wait ended, and whether it failed. */
    ended?: ((failed: boolean) => void) | undefined
  ) => Effect.Effect<
    Effect.Effect<B, PE | DE | LE | Target.TargetGone | Deadline.Timeout>,
    Subscription.SubscriptionError,
    Scope.Scope | PR
  >
  /**
   * `next` as a step of the caller's own operation, `operation`, which the caller opens: the wait it returns is
   * named after it too.
   */
  readonly nextIn: <PE = never, PR = never>(
    operation: string,
    target: T,
    filter?: F | undefined,
    where?: Subscription.Where<B, PE, PR> | undefined,
    ended?: ((failed: boolean) => void) | undefined
  ) => Effect.Effect<
    Effect.Effect<B, PE | DE | LE | Target.TargetGone | Deadline.Timeout>,
    Subscription.SubscriptionError,
    Scope.Scope | PR
  >
  readonly stream: <PE = never, PR = never>(
    target: T,
    filter?: F | undefined,
    where?: Subscription.Where<B, PE, PR> | undefined,
    /** Told once that the stream's subscription ended, with the event that overflowed it, if it did. */
    ended?: ((overflowed: B | undefined) => void) | undefined
  ) => Effect.Effect<
    Stream.Stream<B, PE | Subscription.EventOverflow | Target.TargetGone>,
    Subscription.SubscriptionError,
    Scope.Scope | PR
  >
  readonly history: (
    target: T,
    filter?: F | undefined,
    options?: { readonly sinceNavigation?: boolean | undefined } | undefined
  ) => Effect.Effect<Subscription.History<B>, Subscription.SubscriptionError>
  /** Empties the target's log of the module's events, and forgets what it dropped. */
  readonly clearHistory: (target: T) => Effect.Effect<void, Subscription.SubscriptionError>
}

/** Makes the `next`, `stream` and `history` of an event module. */
export const make = <T, F, A, B, DE = never, LE = never>(
  spec: Spec<T, F, A, B, DE, LE>
): EventModule<T, F, B, DE, LE> => {
  const prepare = (target: T, filter: F | undefined, operation: string, forNext = false) =>
    Effect.suspend(() => spec.prepare(target, filter, operation, forNext)).pipe(
      Effect.map((prepared) => ({
        prepared,
        kind: {
          operation,
          noun: spec.noun,
          waitingFor: forNext
            ? Events.describe(spec.noun, (preset) => spec.describe?.(filter, preset) ?? [])
            : undefined,
          deliver: prepared.deliver,
          sourceLost: spec.sourceLost
        } satisfies Events.Kind<A, B, LE>
      }))
    )
  const nextIn: EventModule<T, F, B, DE, LE>["nextIn"] = (operation, target, filter, where, ended) =>
    Effect.flatMap(
      prepare(target, filter, operation, true),
      ({ kind, prepared }) =>
        Events.next(kind, prepared.channel, prepared.waitsFor ?? prepared.accepts, where, prepared.delivery, ended)
    )
  return {
    next: (target, filter, where, ended) => {
      const operation = `${spec.name}.next`
      return nextIn(operation, target, filter, where, ended).pipe(
        Operation.named(operation, { attributes: spec.attributes?.(filter) })
      )
    },
    nextIn,
    stream: (target, filter, where, ended) =>
      Effect.flatMap(
        prepare(target, filter, `${spec.name}.stream`),
        ({ kind, prepared }) =>
          Events.stream(
            kind,
            prepared.channel,
            prepared.accepts,
            where,
            undefined,
            ended === undefined
              ? undefined
              : (overflowed) => ended(overflowed === undefined ? undefined : prepared.deliver(overflowed))
          )
      ),
    history: (target, filter, options) =>
      Effect.flatMap(
        prepare(target, filter, `${spec.name}.history`),
        ({ kind, prepared }) => Events.history(kind, prepared.channel, prepared.accepts, options)
      ),
    clearHistory: (target) =>
      Effect.flatMap(
        prepare(target, undefined, `${spec.name}.clearHistory`),
        ({ prepared }) => Effect.sync(() => Events.clear(prepared.channel))
      )
  }
}
