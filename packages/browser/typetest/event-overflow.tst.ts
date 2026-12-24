/**
 * A `next` wait fails with `EventOverflow` only where its events' source can lose some.
 */
import {
  type Deadline,
  type NetworkConnection,
  type Page,
  Popup,
  type Subscription,
  type Target
} from "@usestrider/browser"
import type { Effect } from "effect"
import { describe, expect, it } from "tstyche"

declare const page: Page.Page

type Wait<A> = A extends Effect.Effect<infer W, any, any> ? W : never

describe("a wait's errors", () => {
  it("include EventOverflow for a connection", () => {
    type Connection = Wait<ReturnType<typeof NetworkConnection.next<never, never>>>
    expect<Effect.Error<Connection>>().type.toBe<
      Subscription.EventOverflow | Target.TargetGone | Deadline.Timeout
    >()
  })

  it("don't for an event whose source loses none", () => {
    const wait = Popup.next(page)
    expect<Effect.Error<Wait<typeof wait>>>().type.toBe<Target.TargetGone | Deadline.Timeout>()
  })
})
