/**
 * The kinds of observation Strider's own operations record, the only ones a `Timeout`'s message names: what an
 * action's readiness checks found, and input held by another gesture. A value's `_tag` being one of them decides,
 * however the value was recorded, so one a caller records with such a tag is named too. Only the kind's name is
 * shown, never the value's fields, and any other value stays out of the message.
 */
import * as Predicate from "effect/Predicate"
import type * as Engine from "./engine.ts"

/** An observation of Strider's own, which an operation records with `observe`. */
export type Observation = Engine.NotReady | { readonly _tag: "InputBusy" }

/** Every kind, keyed by its tag, so a kind added to `Observation` must be listed here. */
const kinds: { readonly [K in Observation["_tag"]]: true } = {
  NoMatch: true,
  NotVisible: true,
  Disabled: true,
  ReadOnly: true,
  Inert: true,
  BlockedByModal: true,
  OutsideViewport: true,
  NotStable: true,
  NoRenderingOpportunity: true,
  Covered: true,
  NoPointerEvents: true,
  Intercepted: true,
  NoSuchOption: true,
  DisabledOption: true,
  PreparingFocus: true,
  UnmappableFrame: true,
  InputBusy: true
}

/** The kind of an observed value, when it is one of Strider's own. */
export const kindOf = (value: unknown): Observation["_tag"] | undefined =>
  Predicate.hasProperty(value, "_tag") && typeof value._tag === "string" && Object.hasOwn(kinds, value._tag)
    ? value._tag as Observation["_tag"]
    : undefined
