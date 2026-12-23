/**
 * Whose diagnostics an event's `TargetGone` or `EventOverflow` carries: a stream's, the operation that reads the
 * failure; a wait's, the wait's own.
 */
import { assert, describe, it } from "@effect/vitest"
import {
  Browser,
  ConsoleMessage,
  Deadline,
  NetworkConnection,
  NetworkRequest,
  type Page,
  Subscription,
  Target
} from "@usestrider/browser"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import { now } from "../src/internal/adapter.ts"
import * as Events from "../src/internal/events.ts"
import * as Handles from "../src/internal/handles.ts"
import type * as Model from "../src/internal/model.ts"
import * as Operation from "../src/internal/operation.ts"
import * as RequestBodies from "./utils/RequestBodyWorld.ts"

const kind: Events.Kind<string, string> = { operation: "test.next", noun: "an event", deliver: (value) => value }
const channel = () => Events.make<string>({ _tag: "Browser" }, () => 0)
const streamOf = (events: Events.Channel<string>) =>
  Events.stream<string, string, never, never>(kind, events, () => true, undefined)
const nextOf = (events: Events.Channel<string>) =>
  Events.next<string, string, never, never>(kind, events, () => true, undefined)
const crashed = () => ({ normal: false, reason: new Target.BrowserCrashed({}) })

/** Runs `self` as an operation of its own, and hands back that operation's id with its result. */
const inOperation = <A, E, R>(name: string, self: Effect.Effect<A, E, R>) =>
  Effect.gen(function*() {
    const id = Operation.idNow()
    return { id, value: yield* self }
  }).pipe(Operation.named(name))

const produce = (act: () => void) => inOperation("Produce", Effect.sync(act))

const read = <A, E, R>(events: Stream.Stream<A, E, R>) => inOperation("Read", Stream.runDrain(events).pipe(Effect.flip))

const gone = (error: unknown) => {
  assert(Target.isTargetGone(error), `expected TargetGone, got ${String(error)}`)
  return error
}

const overflow = (error: unknown) => {
  assert(Subscription.isEventOverflow(error), `expected EventOverflow, got ${String(error)}`)
  return error
}

/** The id `next` gives its wait: the one after the operation that calls it. */
const after = (id: string) => `OP${Number(id.slice(2)) + 1}`

describe("an event stream's failure", () => {
  it.effect("names the operation reading a target's end", () =>
    Effect.scoped(Effect.gen(function*() {
      const events = channel()
      const subscribed = yield* inOperation("Subscribe", streamOf(events))
      yield* produce(() => Events.end(events, crashed()))
      const failed = yield* read(subscribed.value)
      assert.strictEqual(gone(failed.value).diagnostics.operationId, failed.id)
    })))

  it.effect("names the operation reading an overflow, which keeps the time it happened", () =>
    Effect.scoped(Effect.gen(function*() {
      const events = channel()
      const subscribed = yield* inOperation(
        "Subscribe",
        streamOf(events).pipe(Subscription.withCapacity(1))
      )
      yield* produce(() => {
        Events.publish(events, "first")
        Events.publish(events, "second")
      })
      const overflowedBy = now()
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 5)))
      const failed = yield* read(subscribed.value)
      const error = overflow(failed.value)
      assert.strictEqual(error.diagnostics.operationId, failed.id)
      assert.isAtMost(error.at, overflowedBy)
    })))

  it.effect("names the operation reading a source's lost events", () =>
    Effect.scoped(Effect.gen(function*() {
      const events = channel()
      const subscribed = yield* inOperation("Subscribe", streamOf(events))
      yield* produce(() => Events.overflow(events))
      const failed = yield* read(subscribed.value)
      assert.strictEqual(overflow(failed.value).diagnostics.operationId, failed.id)
    })))

  it.effect("names the operation reading a channel that ended before the stream subscribed", () =>
    Effect.scoped(Effect.gen(function*() {
      const events = channel()
      yield* produce(() => Events.end(events, crashed()))
      const subscribed = yield* inOperation("Subscribe", streamOf(events))
      const failed = yield* read(subscribed.value)
      assert.strictEqual(gone(failed.value).diagnostics.operationId, failed.id)
    })))

  it.effect("has an id of its own when read outside any operation", () =>
    Effect.scoped(Effect.gen(function*() {
      const events = channel()
      const subscribed = yield* inOperation("Subscribe", streamOf(events))
      const producer = yield* produce(() => Events.end(events, crashed()))
      // Outside an operation each read of the id takes the next one, so the failure's comes after this
      const before = Operation.idNow()
      const error = gone(yield* Stream.runDrain(subscribed.value).pipe(Effect.flip))
      assert.notStrictEqual(error.diagnostics.operationId, subscribed.id)
      assert.notStrictEqual(error.diagnostics.operationId, producer.id)
      assert.strictEqual(error.diagnostics.operationId, after(before))
    })))

  it.effect("leaves a delivery's own TargetGone as the delivery built it", () =>
    Effect.scoped(Effect.gen(function*() {
      const events = channel()
      const own = new Target.TargetGone({
        target: { _tag: "Browser" },
        reason: new Target.BrowserCrashed({}),
        diagnostics: (yield* inOperation("Deliver", Operation.currentDiagnostics)).value
      })
      const subscribed = yield* Events.stream<string, string, never, never, Target.TargetGone>(
        kind,
        events,
        () => true,
        undefined,
        {
          deliver: () => Effect.fail(own),
          unfinished: () => ""
        }
      )
      yield* produce(() => Events.publish(events, "first"))
      const failed = yield* read(subscribed)
      assert.strictEqual(failed.value, own)
    })))

  it.effect("names the operation reading a page's console stream", () =>
    Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const subscribed = yield* inOperation("Subscribe", ConsoleMessage.stream(page))
      yield* produce(() => Events.end(Handles.target(page).behind.entry.events.console, crashed()))
      const failed = yield* read(subscribed.value)
      assert.strictEqual(gone(failed.value).diagnostics.operationId, failed.id)
    }).pipe(Effect.scoped, Effect.provide(Browser.layerTest(""))))

  it.live("names the operation reading a request stream that collects bodies", () =>
    Effect.scoped(Effect.gen(function*() {
      const world = RequestBodies.setup(RequestBodies.bytes("body"))
      const subscribed = yield* inOperation(
        "Subscribe",
        NetworkRequest.stream(world.page, { body: (message) => message.text })
      )
      yield* produce(() => Events.end(world.channel, crashed()))
      const failed = yield* read(subscribed.value)
      assert.strictEqual(gone(failed.value).diagnostics.operationId, failed.id)
    })))
})

describe("an event wait's TargetGone", () => {
  const cases = [
    { name: "its target ends while it waits", endedFirst: false },
    { name: "its target had already ended", endedFirst: true }
  ]
  for (const { endedFirst, name } of cases) {
    it.effect(`names the wait when ${name}`, () =>
      Effect.scoped(Effect.gen(function*() {
        const events = channel()
        if (endedFirst) yield* produce(() => Events.end(events, crashed()))
        const subscribed = yield* inOperation("Subscribe", nextOf(events))
        if (!endedFirst) yield* produce(() => Events.end(events, crashed()))
        const first = yield* inOperation("Read", Effect.flip(subscribed.value))
        const second = yield* inOperation("Read again", Effect.flip(subscribed.value))
        assert.strictEqual(gone(first.value).diagnostics.operationId, after(subscribed.id))
        assert.strictEqual(second.value, first.value)
      })))
  }

  it.live("names the wait when its target ended with events still queued", () =>
    Effect.scoped(Effect.gen(function*() {
      const events = channel()
      const subscribed = yield* inOperation(
        "Subscribe",
        Events.next(kind, events, () => true, () => Effect.succeed(false))
      )
      // Both happen before the wait's worker runs, so it reaches the end after the queued event
      yield* produce(() => {
        Events.publish(events, "rejected")
        Events.end(events, crashed())
      })
      const failed = yield* inOperation("Read", Effect.flip(subscribed.value))
      assert.strictEqual(gone(failed.value).diagnostics.operationId, after(subscribed.id))
    })))

  it.live("fails with a predicate's own EventOverflow rather than being interrupted", () =>
    Effect.scoped(Effect.gen(function*() {
      const events = channel()
      const own = new Subscription.EventOverflow({
        bound: 1,
        at: now(),
        diagnostics: yield* Operation.currentDiagnostics
      })
      const wait = yield* Events.next(kind, events, () => true, () => Effect.fail(own))
      Events.publish(events, "first")
      assert.strictEqual(yield* Effect.flip(wait), own)
    })))

  it.live("names the wait at its deadline", () =>
    Effect.scoped(Effect.gen(function*() {
      const events = channel()
      const subscribed = yield* inOperation(
        "Subscribe",
        nextOf(events).pipe(Deadline.within("20 millis"))
      )
      const failed = yield* inOperation("Read", Effect.flip(subscribed.value))
      const error = Option.liftPredicate(failed.value, Deadline.isTimeout)
      assert.strictEqual(Option.getOrThrow(error).diagnostics.operationId, after(subscribed.id))
    })))
})

describe("an observation whose source lost events", () => {
  /** What a page script's observer does when it can no longer report a realm's WebSockets. */
  const lose = (page: Page.Page) =>
    Events.lose(
      Handles.target(page).behind.entry.events.connection,
      "observer",
      { kind: "webSocket", observedBy: "script" } as unknown as Model.ConnectionEntry
    )
  const timedOut = (error: unknown) => {
    assert(Deadline.isTimeout(error), `expected Timeout, got ${String(error)}`)
  }

  it.live("fails its streams, and leaves its waits to their deadline", () =>
    Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const connections = yield* inOperation("Subscribe", NetworkConnection.stream(page))
      const live = yield* NetworkConnection.next(page).pipe(Deadline.within("100 millis"))
      yield* produce(() => lose(page))
      const later = yield* NetworkConnection.next(page).pipe(Deadline.within("100 millis"))
      const failed = yield* read(connections.value)
      assert.strictEqual(overflow(failed.value).diagnostics.operationId, failed.id)
      timedOut(yield* Effect.flip(live))
      timedOut(yield* Effect.flip(later))
    }).pipe(Effect.scoped, Effect.provide(Browser.layerTest(""))))

  it.effect("reports a source loss to the reader even when the connection stream has no buffer limit", () =>
    Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const connections = yield* NetworkConnection.stream(page).pipe(
        Subscription.withCapacity(Number.POSITIVE_INFINITY)
      )
      yield* produce(() => lose(page))
      const failed = yield* read(connections)
      const error = overflow(failed.value)
      assert.strictEqual(error.diagnostics.operationId, failed.id)
      assert.strictEqual(error.bound, Number.POSITIVE_INFINITY)
      assert.strictEqual(error.message, "The source of a stream's events stopped reporting them")
      const codec = Schema.toCodecJson(Subscription.EventOverflow)
      const json = JSON.stringify(yield* Schema.encodeEffect(codec)(error))
      assert.include(json, `"bound":"Infinity"`)
      const decoded = yield* Schema.decodeEffect(codec)(JSON.parse(json))
      assert.strictEqual(decoded.bound, Number.POSITIVE_INFINITY)
    }).pipe(Effect.scoped, Effect.provide(Browser.layerTest(""))))

  it.live("still interrupts a wait whose scope closes", () =>
    Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const scope = yield* Scope.make()
      const wait = yield* NetworkConnection.next(page).pipe(Scope.provide(scope))
      const reader = yield* Effect.forkChild(wait)
      yield* produce(() => lose(page))
      // Long enough for the wait's worker to take the loss from its queue
      yield* Effect.sleep("10 millis")
      assert.isUndefined(reader.pollUnsafe(), "the loss must not end the wait")
      yield* Scope.close(scope, Exit.void)
      const result = yield* Fiber.await(reader)
      assert(Exit.isFailure(result) && Cause.hasInterruptsOnly(result.cause), String(result))
    }).pipe(Effect.scoped, Effect.provide(Browser.layerTest(""))))
})
