/** The hint of an event wait that times out: what it waited for, and what it missed. */
import { assert, describe, it } from "@effect/vitest"
import { Browser, ConsoleMessage, Deadline } from "@usestrider/browser"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Events from "../src/internal/events.ts"

const kind: Events.Kind<string, string> = { operation: "test.next", noun: "an event", deliver: (value) => value }
const channel = () => Events.make<string>({ _tag: "Browser" }, () => 10)

const hintOf = Effect.fnUntraced(function*<A, E>(wait: Effect.Effect<A, E>) {
  const error = yield* Effect.flip(wait)
  assert(Deadline.isTimeout(error))
  assert.strictEqual(error.phase, "waitingForEvent")
  return Option.getOrUndefined(error.hint)
})

describe("event wait hints", () => {
  it.live("name the event a wait was for when nothing matched", () =>
    Effect.scoped(Effect.gen(function*() {
      const wait = yield* Events.next<string, string, never, never>(kind, channel(), () => true, undefined).pipe(
        Deadline.within("20 millis")
      )
      assert.strictEqual(yield* hintOf(wait), "waited for an event")
    })))

  it.live("follow it with an event that came before the wait subscribed", () =>
    Effect.scoped(Effect.gen(function*() {
      const events = channel()
      Events.publish(events, "early")
      const wait = yield* Events.next<string, string, never, never>(kind, events, () => true, undefined).pipe(
        Deadline.within("20 millis")
      )
      assert.match(
        (yield* hintOf(wait)) ?? "",
        /^waited for an event; an event came \d+ ms before test\.next subscribed; call test\.next before the action that causes it$/
      )
    })))

  it.live("name a module's event and its filter", () =>
    Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const all = yield* ConsoleMessage.next(page).pipe(Deadline.within("20 millis"))
      assert.strictEqual(yield* hintOf(all), "waited for a console message")
      const filtered = yield* ConsoleMessage.next(page, { level: "error", text: "boom" }).pipe(
        Deadline.within("20 millis")
      )
      assert.strictEqual(
        yield* hintOf(filtered),
        "waited for a console message at level error, whose text contains \"boom\""
      )
    })).pipe(Effect.provide(Browser.layerTest(""))))
})
