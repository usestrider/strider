/**
 * The ingestion pipeline under a fold (PROTOCOL.md, Ingestion pipeline): fold before publish, integrity,
 * resynchronization and overload. The fold here stands in for an adapter's model.
 */
import { assert, describe, it } from "@effect/vitest"
import * as Input from "@usestrider/browser/cdp/Input"
import * as Page from "@usestrider/browser/cdp/Page"
import * as Target from "@usestrider/browser/cdp/Target"
import { Protocol, Transport } from "@usestrider/browser/protocol"
import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Logger from "effect/Logger"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import * as TestClock from "effect/testing/TestClock"
import * as Tracer from "effect/Tracer"
import * as Script from "../src/bidi-protocol/Script.ts"
import * as Condition from "../src/Condition.ts"
import * as Deadline from "../src/Deadline.ts"
import * as Expect from "../src/Expect.ts"
import * as Adapter from "../src/internal/adapter.ts"
import * as Kit from "../src/internal/adapterKit.ts"
import * as Cleanup from "../src/internal/bidiAdapter/cleanup.ts"
import * as BidiWire from "../src/internal/bidiWire.ts"
import * as BoundedAdapter from "../src/internal/boundedAdapter.ts"
import * as BrowserClock from "../src/internal/browserClock.ts"
import { dispatchInput as dispatchCdpInput } from "../src/internal/cdpAdapter/input.ts"
import type { State as CdpState } from "../src/internal/cdpAdapter/state.ts"
import * as CdpWire from "../src/internal/cdpWire.ts"
import * as Ingestion from "../src/internal/ingestion.ts"
import * as Operation from "../src/internal/operation.ts"
import * as ProtocolClient from "../src/internal/protocolClient.ts"
import * as WebKitWire from "../src/internal/webkitWire.ts"
import type * as L1Target from "../src/Target.ts"
import * as WebKitWorker from "../src/webkit-stock-protocol/Worker.ts"
import { type FakeBrowser, makeBrowser } from "./utils/FakeBrowser.ts"

interface Recorder {
  readonly folded: Array<string>
  readonly lost: Array<ProtocolClient.IntegrityFailure>
  readonly ended: Array<string>
}

/**
 * A fold of `Page.loadEventFired` that records what it sees. It syncs each attached session with an empty
 * snapshot, and resyncs a lost one with `resync`, which fails unless scripted.
 */
const makeFold = (options?: {
  readonly sync?: (session: ProtocolClient.Session) => Effect.Effect<ProtocolClient.Synced, unknown>
  readonly resync?: (session: ProtocolClient.Session) => Effect.Effect<number, unknown>
  readonly apply?: (params: Page.LoadEventFiredParams) => Effect.Effect<void>
  readonly ended?: (session: ProtocolClient.Session) => Effect.Effect<void>
}) => {
  const recorder: Recorder = { folded: [], lost: [], ended: [] }
  const fold = (control: ProtocolClient.FoldControl): ProtocolClient.Fold => ({
    events: new Map<string, Protocol.EventDef<string, any>>([
      [Page.loadEventFired.method, Page.loadEventFired],
      [Target.attachedToTarget.method, Target.attachedToTarget]
    ]),
    apply: (_session, method, params) => {
      if (method === Target.attachedToTarget.method) {
        const session = control.session(
          (params as Target.AttachedToTargetParams).sessionId as string as Protocol.SessionKey
        )
        if (session !== undefined) {
          control.sync(session, options?.sync?.(session) ?? Effect.succeed({ through: 0, apply: Effect.void }))
        }
        return Effect.void
      }
      return Effect.andThen(
        Effect.sync(() => recorder.folded.push(String((params as Page.LoadEventFiredParams).timestamp))),
        options?.apply?.(params as Page.LoadEventFiredParams) ?? Effect.void
      )
    },
    lost: (session, failure) =>
      Effect.sync(() => {
        recorder.lost.push(failure)
        control.sync(
          session,
          (options?.resync ?? (() => Effect.fail("no snapshot")))(session).pipe(
            Effect.map((through) => ({ through, apply: Effect.void }))
          )
        )
      }),
    ended: (session, reason) =>
      Effect.andThen(
        Effect.sync(() => recorder.ended.push(`${session.key ?? "browser"} ${reason.why}`)),
        options?.ended?.(session) ?? Effect.void
      )
  })
  return { fold, recorder }
}

const attach = Effect.fnUntraced(function*(browser: FakeBrowser, client: ProtocolClient.Client, sessionId: string) {
  yield* browser.receive({
    method: "Target.attachedToTarget",
    params: {
      sessionId,
      targetInfo: { targetId: `T-${sessionId}`, type: "page", title: "", url: "about:blank", attached: true },
      waitingForDebugger: false
    }
  })
  yield* browser.delivered
  const session = client.session(sessionId as Protocol.SessionKey)
  assert.isDefined(session)
  return session
})

const load = (browser: FakeBrowser, timestamp: unknown) =>
  browser.receive({ method: "Page.loadEventFired", params: { timestamp }, sessionId: "S1" })

const reasonOf = <A>(exit: Exit.Exit<A, Protocol.ProtocolError>) => {
  assert(Exit.isFailure(exit))
  const error = Cause.findErrorOption(exit.cause)
  assert(error._tag === "Some")
  return error.value.reason
}

/** Only the reply timer advances time; operation-bound timers stay pending so they cannot hide an early reply. */
const earlyReplyClock = () => {
  let nanos = 1_000_000_000n
  let sleeps = 0
  const clock: Clock.Clock = {
    currentTimeMillisUnsafe: () => Number(nanos) / 1e6,
    currentTimeMillis: Effect.sync(() => Number(nanos) / 1e6),
    currentTimeNanosUnsafe: () => nanos,
    currentTimeNanos: Effect.sync(() => nanos),
    monotonicTimeNanosUnsafe: () => nanos,
    monotonicTimeNanos: Effect.sync(() => nanos),
    sleep: (duration) =>
      Effect.sync(() => {
        const asked = Duration.toNanos(duration)
        assert(asked._tag === "Some")
        nanos += sleeps++ === 0 ? asked.value - 400_000n : asked.value
      })
  }
  const reply = BrowserClock.fromClock(clock)
  return {
    clock,
    reply,
    operation: { now: reply.now, sleep: () => Effect.never } satisfies BrowserClock.BrowserClock,
    sleeps: () => sleeps
  }
}

describe("ProtocolClient reply deadlines", () => {
  it.effect("does not report NoReply when its timer fires before the command deadline", () =>
    Effect.gen(function*() {
      const timer = earlyReplyClock()
      const browser = yield* makeBrowser
      const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire, { replyClock: timer.clock })
      const at = timer.reply.now() + 250 * 1e6
      const error = yield* client.root.send(Page.enable()).pipe(
        Effect.provideService(Protocol.CommandTimeout, Duration.millis(250)),
        Effect.flip
      )
      assert.strictEqual(error.reason._tag, "NoReply")
      assert.isAtLeast(timer.reply.now(), at, "NoReply must wait for the monotonic deadline")
      assert.isAbove(timer.sleeps(), 1)
    }))

  it.effect("keeps the caller's command deadline after making the client inside a launch", () =>
    Effect.gen(function*() {
      const timer = earlyReplyClock()
      const browser = yield* makeBrowser
      const at = yield* BrowserClock.after(250).pipe(Effect.provideService(BrowserClock.CurrentClock, timer.reply))
      const error = yield* Effect.gen(function*() {
        const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire, { replyClock: timer.clock })
        return yield* client.root.send(Page.enable())
      }).pipe(
        Operation.named("Browser.launch"),
        Effect.provideService(ProtocolClient.CommandDeadline, Option.some(at)),
        Effect.provideService(Protocol.CommandTimeout, Duration.seconds(10)),
        Effect.flip
      )
      assert.strictEqual(error.reason._tag, "NoReply")
      assert.strictEqual(timer.reply.now(), at, "the launch command must not fall back to CommandTimeout")
    }).pipe(Effect.scoped))

  for (const shorter of [false, true]) {
    it.effect(
      shorter
        ? "preserves a shorter explicit subject deadline after an early reply timer"
        : "turns an inherited deadline into ExpectationFailed after an early reply timer",
      () =>
        Effect.gen(function*() {
          const timer = earlyReplyClock()
          const browser = yield* makeBrowser
          const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire, { replyClock: timer.clock })
          const noReplyAt: Array<number> = []
          const adapter = BoundedAdapter.make({
            cookies: () =>
              client.root.send(Page.enable()).pipe(
                Effect.mapError((error) => {
                  if (error.reason._tag === "NoReply") noReplyAt.push(timer.reply.now())
                  return new Adapter.AdapterError({ reason: { _tag: "Protocol", error } })
                })
              )
          } as unknown as Adapter.AdapterConnection)
          const started = timer.reply.now()
          const subject = adapter.cookies("context" as never).pipe(Operation.named("subject"))
          const error = yield* Expect.that(
            shorter ? subject.pipe(Deadline.within("100 millis")) : subject,
            Condition.make("never", () => false)
          ).pipe(
            Deadline.within("250 millis"),
            Effect.provideService(BrowserClock.CurrentClock, timer.operation),
            Effect.flip
          )
          if (shorter) {
            assert(Deadline.isTimeout(error), String(error))
            assert.strictEqual(error.phase, "resolving")
            assert.strictEqual(error.operation, "Expect.that")
          } else {
            assert(Expect.isExpectationFailed(error), String(error))
            assert.deepStrictEqual(error.history.map((entry) => entry.value), [
              { error: "a check was still running at the deadline" }
            ])
          }
          assert.deepStrictEqual(noReplyAt, [started + (shorter ? 100 : 250) * 1e6])
          assert.isAbove(timer.sleeps(), 1, "the protocol timer must re-check its clock")
        })
    )
  }
})

describe("ProtocolClient", () => {
  const click = () =>
    ["mouseMoved", "mousePressed", "mouseReleased"].map((type) =>
      Input.dispatchMouseEvent({ type: type as "mouseMoved" | "mousePressed" | "mouseReleased", x: 10, y: 20 })
    )

  for (const terminal of ["success", "failure", "sessionEnded"] as const) {
    it.effect(`reports an abandoned resource command's ${terminal} exactly once`, () =>
      Effect.gen(function*() {
        const browser = yield* makeBrowser
        const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire)
        const session = yield* attach(browser, client, "S1")
        const outcomes: Array<string> = []
        const waiting = yield* Effect.forkScoped(
          session.send(Page.startScreencast()).pipe(
            Effect.provideService(ProtocolClient.ReplyOutcome, (outcome) => {
              outcomes.push(outcome)
            }),
            Protocol.withLateReplyHandler(() => Effect.void)
          )
        )
        const command = yield* browser.next
        yield* Fiber.interrupt(waiting)
        assert.deepStrictEqual(outcomes, [])
        if (terminal === "sessionEnded") {
          yield* browser.receive({ method: "Target.detachedFromTarget", params: { sessionId: "S1", targetId: "T-S1" } })
        } else {
          yield* browser.receive(
            terminal === "success"
              ? { id: command.id, sessionId: "S1", result: {} }
              : { id: command.id, sessionId: "S1", error: { code: -32000, message: "rejected" } }
          )
        }
        yield* browser.delivered
        assert.deepStrictEqual(outcomes, [terminal])
        yield* browser.receive({ id: command.id, sessionId: "S1", result: {} })
        yield* browser.receive({ method: "Target.detachedFromTarget", params: { sessionId: "S1", targetId: "T-S1" } })
        yield* browser.delivered
        assert.deepStrictEqual(outcomes, [terminal])
      }))
  }

  it.effect("does not overwrite a reply outcome when its transport write fails afterward", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const written = yield* Deferred.make<void, Transport.TransportError>()
      const client = yield* ProtocolClient.make({
        ...browser.transport,
        send: (message) => browser.transport.send(message).pipe(Effect.andThen(Deferred.await(written)))
      }, CdpWire.wire)
      const outcomes: Array<string> = []
      const waiting = yield* Effect.forkScoped(Effect.exit(
        client.root.send(Page.startScreencast()).pipe(
          Effect.provideService(ProtocolClient.ReplyOutcome, (outcome) => {
            outcomes.push(outcome)
          })
        )
      ))
      const command = yield* browser.next
      yield* browser.receive({ id: command.id, result: {} })
      yield* browser.delivered
      yield* Deferred.fail(
        written,
        new Transport.TransportError({
          reason: new Transport.ConnectionLost({ initiator: "remote", description: "write failed after reply" })
        })
      )
      assert(Exit.isFailure(yield* Fiber.join(waiting)))
      assert.deepStrictEqual(outcomes, ["success"])
    }))

  it.effect("keeps a late release pending when its command's write fails after the reply", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const written = yield* Deferred.make<void, Transport.TransportError>()
      const client = yield* ProtocolClient.make({
        ...browser.transport,
        send: (message) =>
          browser.transport.send(message).pipe(
            Effect.andThen(message.includes("Target.createTarget") ? Deferred.await(written) : Effect.void)
          )
      }, CdpWire.wire)
      const scope = yield* Scope.make()
      let open = 0
      const writing = yield* client.root.start(Target.createTarget({ url: "about:blank" }), scope).pipe(
        Effect.provideService(ProtocolClient.LateCommands, {
          add: () => {
            open++
            return () => void open--
          }
        }),
        Effect.exit,
        Effect.forkScoped
      )
      const command = yield* browser.next
      yield* Scope.close(scope, Exit.void)
      yield* browser.receive({ id: command.id, result: { targetId: "T" } })
      const close = yield* browser.next
      assert.strictEqual(close.method, "Target.closeTarget")
      assert.strictEqual(open, 1)
      yield* Deferred.fail(
        written,
        new Transport.TransportError({
          reason: new Transport.ConnectionLost({ initiator: "remote", description: "write failed after reply" })
        })
      )
      assert(Exit.isFailure(yield* Fiber.join(writing)))
      assert.strictEqual(open, 1, "the late handler is still waiting for the close")
      yield* browser.receive({ id: close.id, result: { success: true } })
      yield* browser.delivered
      for (let i = 0; i < 20; i++) yield* Effect.yieldNow
      assert.strictEqual(open, 0)
    }))

  it.effect("records a successful command outcome before its waiter consumes the result", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire)
      const outcomes: Array<string> = []
      const waiting = yield* Effect.forkScoped(
        client.root.send(Page.startScreencast()).pipe(
          Effect.provideService(ProtocolClient.ReplyOutcome, (outcome) => {
            outcomes.push(outcome)
          }),
          Effect.tap(() => Effect.sync(() => assert.deepStrictEqual(outcomes, ["success"])))
        )
      )
      const command = yield* browser.next
      yield* browser.receive({ id: command.id, result: {} })
      yield* Fiber.join(waiting)
    }))

  it.effect("reports success and error reply receipt sequences only to the requesting hook", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire)
      const receipts: Array<number> = []
      const observe = (received: number) => {
        receipts.push(received)
      }
      yield* browser.receive({ method: "Page.loadEventFired", params: { timestamp: 0 } })
      yield* browser.delivered
      const success = yield* Effect.forkScoped(
        client.root.sendSequenced(Page.enable()).pipe(
          Effect.provideService(ProtocolClient.ReplyReceived, observe)
        )
      )
      const command = yield* browser.next
      yield* browser.receive({ id: command.id, result: {} })
      assert.strictEqual((yield* Fiber.join(success)).received, 2)
      assert.deepStrictEqual(receipts, [2])
      const without = yield* Effect.forkScoped(client.root.sendSequenced(Page.enable()))
      yield* browser.receive({ id: (yield* browser.next).id, result: {} })
      assert.strictEqual((yield* Fiber.join(without)).received, 3)
      assert.deepStrictEqual(receipts, [2])
      const failure = yield* Effect.forkScoped(
        client.root.send(Page.enable()).pipe(
          Effect.provideService(ProtocolClient.ReplyReceived, observe),
          Effect.exit
        )
      )
      yield* browser.receive({ id: (yield* browser.next).id, error: { code: -32000, message: "native failure" } })
      assert.strictEqual(reasonOf(yield* Fiber.join(failure))._tag, "Rejected")
      assert.deepStrictEqual(receipts, [2, 4])
    }))

  it.effect("names the kind of target a rejected command was sent to", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire)
      ProtocolClient.setTargetKind(client.root, "iframe")
      const failure = yield* Effect.forkScoped(client.root.send(Page.enable()).pipe(Effect.exit))
      yield* browser.receive({
        id: (yield* browser.next).id,
        error: { code: -32000, message: "Command can only be executed on top-level targets" }
      })
      const reason = reasonOf(yield* Fiber.join(failure))
      assert.strictEqual(reason._tag, "Rejected")
      assert.strictEqual(reason._tag === "Rejected" ? reason.target : undefined, "iframe")
      assert.include(reason.message, "Page.enable rejected on the iframe target")
    }))

  it.effect("folds events apart from the operation that made the client, its deadline and its span", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const seen: Array<readonly [boolean, boolean, boolean]> = []
      const marker = Context.Reference("test/protocol-client-background-service", { defaultValue: () => "missing" })
      const tracer = { ...Tracer.nativeTracer }
      const loggers = new Set([Logger.defaultLogger])
      const { fold } = makeFold({
        apply: Effect.fnUntraced(function*() {
          const span = yield* Effect.serviceOption(Tracer.ParentSpan)
          const deadline = yield* Deadline.CurrentDeadline
          const operation = yield* Operation.current
          seen.push([Option.isSome(span), Option.isSome(deadline), Option.isSome(operation)])
          assert.strictEqual(yield* marker, "retained")
          assert.strictEqual(yield* Tracer.Tracer, tracer)
          assert.strictEqual(yield* Logger.CurrentLoggers, loggers)
        })
      })
      // Made inside an operation, as a launch makes its connection's client, which outlives it
      const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire, { fold }).pipe(
        Operation.named("Browser.launch"),
        Effect.provideService(marker, "retained"),
        Effect.provideService(Tracer.Tracer, tracer),
        Effect.provideService(Logger.CurrentLoggers, loggers)
      )
      yield* attach(browser, client, "S1")
      yield* load(browser, 1)
      yield* browser.delivered
      assert.deepStrictEqual(seen, [[false, false, false]])
    }).pipe(Effect.scoped))

  it.effect("folds only declared live decisions during sync and never replays them", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const sync = yield* Deferred.make<ProtocolClient.Synced>()
      const live = yield* Deferred.make<void>()
      const lastLive = yield* Deferred.make<void>()
      const replayed = yield* Deferred.make<void>()
      const seen: Array<string> = []
      const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire, {
        fold: (control) => ({
          events: new Map<string, Protocol.EventDef<string, any>>([
            [Target.attachedToTarget.method, Target.attachedToTarget],
            [Page.loadEventFired.method, Page.loadEventFired],
            [Page.domContentEventFired.method, Page.domContentEventFired]
          ]),
          apply: Effect.fnUntraced(function*(_, method, params) {
            if (method === Target.attachedToTarget.method) {
              const session = control.session(
                (params as Target.AttachedToTargetParams).sessionId as string as Protocol.SessionKey
              )!
              control.sync(session, Deferred.await(sync), (method) => method === Page.loadEventFired.method)
              return
            }
            const timestamp = (params as Page.LoadEventFiredParams).timestamp
            seen.push(`${method}:${timestamp}`)
            if (method === Page.loadEventFired.method) yield* Deferred.succeed(live, undefined)
            if (timestamp === 4) yield* Deferred.succeed(lastLive, undefined)
            if (timestamp === 3) yield* Deferred.succeed(replayed, undefined)
          }),
          lost: () => Effect.void,
          ended: () => Effect.void
        })
      })
      const session = yield* attach(browser, client, "S1")
      yield* load(browser, 1)
      yield* Deferred.await(live)
      yield* browser.receive({ method: Page.domContentEventFired.method, params: { timestamp: 2 }, sessionId: "S1" })
      yield* browser.receive({ method: Page.domContentEventFired.method, params: { timestamp: 3 }, sessionId: "S1" })
      yield* load(browser, 4)
      yield* Deferred.await(lastLive)
      assert.deepStrictEqual(seen, ["Page.loadEventFired:1", "Page.loadEventFired:4"])
      yield* Deferred.succeed(sync, {
        through: 3,
        apply: Effect.sync(() => {
          seen.push("snapshot")
        })
      })
      yield* Deferred.await(replayed)
      yield* session.drainObserved
      assert.deepStrictEqual(seen, [
        "Page.loadEventFired:1",
        "Page.loadEventFired:4",
        "snapshot",
        "Page.domContentEventFired:3"
      ])
    }).pipe(Effect.scoped))

  it.effect("abandons a staged resource reply when its scope closes before it is awaited", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire)
      const late = yield* Deferred.make<Protocol.LateReply>()
      const scope = yield* Scope.make()
      const pending = yield* client.root.start(Target.createTarget({ url: "about:blank" }), scope).pipe(
        Protocol.withLateReplyHandler((reply) => Deferred.succeed(late, reply).pipe(Effect.asVoid))
      )
      assert.isDefined(pending)
      const command = yield* browser.next
      yield* Scope.close(scope, Exit.void)
      yield* browser.receive({ id: command.id, result: { targetId: "late-target" } })
      assert.strictEqual((yield* Deferred.await(late)).method, "Target.createTarget")
    }).pipe(Effect.scoped))

  it.effect("writes staged commands before awaiting replies and keeps their receive sequences", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire)
      const scope = yield* Effect.scope
      const first = yield* client.root.start(Page.enable(), scope)
      const second = yield* client.root.start(Page.setLifecycleEventsEnabled({ enabled: true }), scope)
      const sent = [yield* browser.next, yield* browser.next]
      assert.deepStrictEqual(sent.map((command) => command.method), ["Page.enable", "Page.setLifecycleEventsEnabled"])
      yield* browser.receive({ id: sent[1]!.id, result: {} })
      yield* browser.receive({ id: sent[0]!.id, result: {} })
      assert.strictEqual((yield* first).received, 2)
      assert.strictEqual((yield* second).received, 1)
    }).pipe(Effect.scoped))

  it.effect("orders transport sends even when one suspends, and waits for every out-of-order reply", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const entered = yield* Deferred.make<void>()
      const proceed = yield* Deferred.make<void>()
      const attempts: Array<string> = []
      const written = yield* Deferred.make<void>()
      let notified = false
      const client = yield* ProtocolClient.make({
        ...browser.transport,
        send: Effect.fnUntraced(function*(message: string) {
          const type = JSON.parse(message).params.type
          attempts.push(type)
          if (type === "mouseMoved") {
            yield* Deferred.succeed(entered, undefined)
            yield* Deferred.await(proceed)
          }
          yield* browser.transport.send(message)
        })
      }, CdpWire.wire)
      const fiber = yield* client.root.sendOrdered(click(), () => {
        notified = true
        Deferred.doneUnsafe(written, Effect.void)
      }).pipe(Effect.forkChild)
      yield* Deferred.await(entered)
      yield* Effect.yieldNow
      assert.deepStrictEqual(attempts, ["mouseMoved"])
      assert.isFalse(notified)
      yield* Deferred.succeed(proceed, undefined)
      const sent = [yield* browser.next, yield* browser.next, yield* browser.next]
      assert.deepStrictEqual(sent.map((message) => message.params?.type), [
        "mouseMoved",
        "mousePressed",
        "mouseReleased"
      ])
      yield* Deferred.await(written)
      assert.isTrue(notified)
      for (const message of sent.slice(1).reverse()) yield* browser.receive({ id: message.id, result: {} })
      yield* browser.delivered
      assert.isUndefined(fiber.pollUnsafe())
      yield* browser.receive({ id: sent[0]!.id, result: {} })
      yield* Fiber.join(fiber)
    }))

  it.effect("a rejected reply still lets every send finish, so a press never goes without its release", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const entered = yield* Deferred.make<void>()
      const proceed = yield* Deferred.make<void>()
      const attempts: Array<string> = []
      const client = yield* ProtocolClient.make({
        ...browser.transport,
        send: Effect.fnUntraced(function*(message: string) {
          const type = JSON.parse(message).params.type
          attempts.push(type)
          if (type === "mousePressed") {
            yield* Deferred.succeed(entered, undefined)
            yield* Deferred.await(proceed)
          }
          yield* browser.transport.send(message)
        })
      }, CdpWire.wire)
      const fiber = yield* client.root.sendOrdered(click()).pipe(Effect.forkChild)
      const first = yield* browser.next
      yield* browser.receive({ id: first.id, error: { code: -32000, message: "rejected" } })
      yield* browser.delivered
      assert.isUndefined(fiber.pollUnsafe())
      yield* Deferred.succeed(proceed, undefined)
      assert.strictEqual(reasonOf(yield* Fiber.await(fiber))._tag, "Rejected")
      assert.deepStrictEqual(attempts, ["mouseMoved", "mousePressed", "mouseReleased"])
    }))

  it.effect("a partial transport failure stops unsent commands and abandons earlier replies", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const attempts: Array<string> = []
      let notified = false
      const client = yield* ProtocolClient.make({
        ...browser.transport,
        send: Effect.fnUntraced(function*(message: string) {
          const type = JSON.parse(message).params.type
          attempts.push(type)
          if (type === "mousePressed") {
            return yield* Effect.fail(
              new Transport.TransportError({
                reason: new Transport.ConnectionLost({ initiator: "remote", description: "send failed" })
              })
            )
          }
          yield* browser.transport.send(message)
        })
      }, CdpWire.wire)
      const fiber = yield* client.root.sendOrdered(click(), () => {
        notified = true
      }).pipe(Effect.forkChild)
      const first = yield* browser.next
      assert.strictEqual(reasonOf(yield* Fiber.await(fiber))._tag, "SessionEnded")
      assert.isFalse(notified)
      assert.deepStrictEqual(attempts, ["mouseMoved", "mousePressed"])
      yield* browser.receive({ id: first.id, result: {} })
      yield* browser.delivered
      assert.strictEqual(yield* browser.pending, 0)
    }))

  it.effect("interruption during a suspended send finishes every send, then stops waiting", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const entered = yield* Deferred.make<void>()
      const proceed = yield* Deferred.make<void>()
      const attempts: Array<string> = []
      const client = yield* ProtocolClient.make({
        ...browser.transport,
        send: Effect.fnUntraced(function*(message: string) {
          const type = JSON.parse(message).params.type
          attempts.push(type)
          if (type === "mousePressed") {
            yield* Deferred.succeed(entered, undefined)
            yield* Deferred.await(proceed)
          }
          yield* browser.transport.send(message)
        })
      }, CdpWire.wire)
      const fiber = yield* client.root.sendOrdered(click(), () => {
        attempts.push("written")
      }).pipe(Effect.forkChild)
      yield* Deferred.await(entered)
      const interrupted = yield* Fiber.interrupt(fiber).pipe(Effect.forkChild)
      yield* Effect.yieldNow
      assert.isUndefined(interrupted.pollUnsafe())
      assert.deepStrictEqual(attempts, ["mouseMoved", "mousePressed"])
      yield* Deferred.succeed(proceed, undefined)
      yield* Fiber.join(interrupted)
      assert.deepStrictEqual(attempts, ["mouseMoved", "mousePressed", "mouseReleased", "written"])
    }))

  it.effect("interruption while waiting for replies abandons them all without poisoning the next command", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire)
      const fiber = yield* client.root.sendOrdered(click()).pipe(Effect.forkChild)
      const sent = [yield* browser.next, yield* browser.next, yield* browser.next]
      yield* Fiber.interrupt(fiber)
      for (const message of sent) yield* browser.receive({ id: message.id, result: {} })
      const next = yield* client.root.send(Page.enable()).pipe(Effect.forkChild)
      const command = yield* browser.next
      yield* browser.receive({ id: command.id, result: {} })
      yield* Fiber.join(next)
    }))

  it.effect("an ordered batch timeout abandons all replies without poisoning the next command", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire)
      const fiber = yield* client.root.sendOrdered(click()).pipe(
        Protocol.withCommandTimeout("200 millis"),
        Effect.forkChild
      )
      const sent = [yield* browser.next, yield* browser.next, yield* browser.next]
      assert.strictEqual(reasonOf(yield* Fiber.await(fiber))._tag, "NoReply")
      for (const message of sent) yield* browser.receive({ id: message.id, result: {} })
      const next = yield* client.root.send(Page.enable()).pipe(Effect.forkChild)
      const command = yield* browser.next
      yield* browser.receive({ id: command.id, result: {} })
      yield* Fiber.join(next)
      assert.strictEqual(yield* browser.pending, 0)
    }))

  it.effect("folds an event before publishing it", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const { fold, recorder } = makeFold()
      const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire, { fold })
      const page = yield* attach(browser, client, "S1")
      const loaded = yield* page.subscribe(Page.loadEventFired)
      yield* load(browser, 1)
      yield* load(browser, 2)
      // Whether the fold had seen each event by the time it was published
      const seen = yield* loaded.pipe(
        Stream.take(2),
        Stream.map((event) => recorder.folded.includes(String(event.timestamp))),
        Stream.runCollect
      )
      assert.deepStrictEqual(seen, [true, true])
      assert.deepStrictEqual(recorder.folded, ["1", "2"])
    }))

  it.effect("holds a new session's events until the fold syncs it, then folds those after the snapshot", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const snapshot = yield* Deferred.make<number>()
      const folded: Array<string> = []
      const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire, {
        fold: (control) => ({
          events: new Map<string, Protocol.EventDef<string, any>>([
            [Page.loadEventFired.method, Page.loadEventFired],
            [Target.attachedToTarget.method, Target.attachedToTarget]
          ]),
          apply: (_session, method, params) =>
            Effect.sync(() => {
              if (method === Target.attachedToTarget.method) {
                const session = control.session("S1" as Protocol.SessionKey)!
                control.sync(
                  session,
                  Deferred.await(snapshot).pipe(
                    Effect.map((through) => ({ through, apply: Effect.sync(() => folded.push("snapshot")) }))
                  )
                )
              } else folded.push(String((params as Page.LoadEventFiredParams).timestamp))
            }),
          lost: () => Effect.void,
          ended: () => Effect.void
        })
      })
      const page = yield* attach(browser, client, "S1")
      const loaded = yield* page.subscribe(Page.loadEventFired)
      yield* load(browser, 1) // message 2: covered by the snapshot
      yield* load(browser, 2) // message 3: after it
      const published = yield* loaded.pipe(Stream.take(2), Stream.map((event) => event.timestamp), Stream.runCollect)
      assert.deepStrictEqual(published, [1, 2])
      assert.deepStrictEqual(folded, [])
      yield* Deferred.succeed(snapshot, 2)
      yield* page.drainObserved
      assert.deepStrictEqual(folded, ["snapshot", "2"])
    }))

  for (const sync of ["is still pending", "fails with the end", "succeeds behind the end"] as const) {
    it.effect(`folds a session's held events before its end, when its sync ${sync}`, () =>
      Effect.gen(function*() {
        const browser = yield* makeBrowser
        const detached = yield* Deferred.make<void>()
        const interrupted = yield* Deferred.make<void>()
        const folded: Array<string> = []
        const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire, {
          fold: (control) => ({
            events: new Map<string, Protocol.EventDef<string, any>>([
              [Page.loadEventFired.method, Page.loadEventFired],
              [Target.attachedToTarget.method, Target.attachedToTarget]
            ]),
            apply: (_session, method, params) => {
              if (method !== Target.attachedToTarget.method) {
                return Effect.sync(() => void folded.push(String((params as Page.LoadEventFiredParams).timestamp)))
              }
              const session = control.session("S1" as Protocol.SessionKey)!
              const snapshot = { through: 0, apply: Effect.sync(() => void folded.push("snapshot")) }
              const start = Effect.sync(() =>
                control.sync(
                  session,
                  sync === "succeeds behind the end"
                    ? Effect.succeed(snapshot)
                    : sync === "fails with the end"
                    ? session.send(Page.enable()).pipe(Effect.as(snapshot))
                    : Effect.never.pipe(Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)))
                )
              )
              // The sync's success is queued behind an end the reader has already queued
              return sync === "succeeds behind the end"
                ? Deferred.await(detached).pipe(Effect.andThen(start))
                : start
            },
            lost: () => Effect.void,
            ended: (session, reason) =>
              Effect.sync(() => {
                if (session.key !== undefined) folded.push(`${session.key} ${reason.why}`)
              })
          })
        })
        const page = yield* attach(browser, client, "S1")
        // As a dedicated worker that logs and closes at once: its events and its detach come in one read, before
        // the sync that the replies to its gate's commands complete
        yield* load(browser, 1)
        yield* load(browser, 2)
        yield* browser.receive({ method: "Target.detachedFromTarget", params: { sessionId: "S1", targetId: "T-S1" } })
        yield* browser.delivered
        yield* Deferred.succeed(detached, undefined)
        yield* page.ended
        if (sync === "is still pending") yield* Deferred.await(interrupted)
        // A round trip passes whatever the sync queued behind the end
        const barrier = yield* client.root.send(Page.enable()).pipe(Effect.forkChild)
        let command = yield* browser.next
        if (command.sessionId !== undefined) command = yield* browser.next
        yield* browser.receive({ id: command.id, result: {} })
        yield* Fiber.join(barrier)
        assert.deepStrictEqual(folded, ["1", "2", "S1 detached"])
      }))
  }

  for (
    const scenario of [
      { name: "a child is syncing", ancestors: ["P"], detachChild: false },
      { name: "a grandchild is syncing", ancestors: ["P", "C"], detachChild: false },
      { name: "the syncing child detached first", ancestors: ["P"], detachChild: true }
    ]
  ) {
    it.effect(`folds a parent's end after its descendants' when ${scenario.name}`, () =>
      Effect.gen(function*() {
        const browser = yield* makeBrowser
        const syncing = yield* Deferred.make<void>()
        const delivered: Array<string> = []
        const { fold } = makeFold({
          sync: (session) =>
            session.key === "S1"
              ? Deferred.succeed(syncing, undefined).pipe(Effect.andThen(Effect.never))
              : Effect.succeed({ through: 0, apply: Effect.void }),
          apply: ({ timestamp }) => Effect.sync(() => void delivered.push(String(timestamp))),
          ended: (session) => Effect.sync(() => void delivered.push(`end ${session.key}`))
        })
        const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire, { fold })
        const parent = yield* attach(browser, client, "P")
        const descendants = [...scenario.ancestors.slice(1), "S1"]
        let parentId = "P"
        for (const sessionId of descendants) {
          yield* browser.receive({
            sessionId: parentId,
            method: "Target.attachedToTarget",
            params: {
              sessionId,
              targetInfo: { targetId: `T-${sessionId}`, type: "worker", title: "", url: "", attached: true },
              waitingForDebugger: false
            }
          })
          parentId = sessionId
        }
        yield* Deferred.await(syncing)
        yield* load(browser, 1)
        if (scenario.detachChild) {
          yield* browser.receive({
            sessionId: "P",
            method: "Target.detachedFromTarget",
            params: { sessionId: "S1", targetId: "T-S1" }
          })
        }
        yield* browser.receive({ method: "Target.detachedFromTarget", params: { sessionId: "P", targetId: "T-P" } })
        // A command reply waits for the end messages to be handled, which the pending child sync doesn't delay
        const barrier = yield* client.root.send(Page.enable()).pipe(Effect.forkChild)
        const command = yield* browser.next
        yield* browser.receive({ id: command.id, result: {} })
        yield* Fiber.join(barrier)
        assert.strictEqual((yield* parent.ended).why, "detached")
        assert.deepStrictEqual(delivered, ["1", ...descendants.toReversed().map((id) => `end ${id}`), "end P"])
      }))
  }

  for (
    const scenario of [
      "the parent's snapshot is newer than it",
      "the parent's sync fails",
      "the parent ends first",
      "the replay loses integrity partway",
      "two parent syncs overlap"
    ] as const
  ) {
    it.effect(`tells the fold once of a child's end held with its parent's events when ${scenario}`, () =>
      Effect.gen(function*() {
        const browser = yield* makeBrowser
        const snapshot = yield* Deferred.make<number, string>()
        const second = yield* Deferred.make<number, string>()
        const resync = yield* Deferred.make<number, string>()
        const synced = (through: Deferred.Deferred<number, string>) =>
          Deferred.await(through).pipe(Effect.map((through) => ({ through, apply: Effect.void })))
        // The events folded and the ends told, in order
        const order: Array<string> = []
        const made = makeFold({
          apply: ({ timestamp }) => Effect.sync(() => void order.push(String(timestamp))),
          ended: (session) => Effect.sync(() => void order.push(`end ${session.key}`)),
          sync: (session) =>
            session.key === "P" ? synced(snapshot) : Effect.succeed({ through: 0, apply: Effect.void }),
          resync: () => Deferred.await(resync)
        })
        let control!: ProtocolClient.FoldControl
        const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire, {
          fold: (value) => made.fold(control = value)
        })
        const parent = yield* attach(browser, client, "P")
        if (scenario === "two parent syncs overlap") control.sync(parent, synced(second))
        const fromParent = (method: string, params: object) => browser.receive({ method, params, sessionId: "P" })
        yield* fromParent("Target.attachedToTarget", {
          sessionId: "S1",
          targetInfo: { targetId: "T-S1", type: "worker", title: "", url: "about:blank", attached: true },
          waitingForDebugger: false
        })
        yield* browser.delivered
        const child = client.session("S1" as Protocol.SessionKey)!
        yield* load(browser, 1)
        yield* load(browser, 2)
        if (scenario === "the replay loses integrity partway") {
          yield* fromParent("Page.loadEventFired", { timestamp: "bad" })
        }
        yield* fromParent("Target.detachedFromTarget", { sessionId: "S1", targetId: "T-S1" })
        yield* fromParent("Page.loadEventFired", { timestamp: 9 })
        // The end waits with the parent's events, without delaying the replies after it
        const barrier = yield* client.root.send(Page.enable()).pipe(Effect.forkChild)
        const command = yield* browser.next
        yield* browser.receive({ id: command.id, result: {} })
        yield* Fiber.join(barrier)
        assert.deepStrictEqual(made.recorder.ended, [])

        const detachParent = browser.receive({
          method: "Target.detachedFromTarget",
          params: { sessionId: "P", targetId: "T-P" }
        })
        let folded: Array<string> = ["1", "2", "end S1", "9"]
        if (scenario === "the parent's snapshot is newer than it") {
          yield* Deferred.succeed(snapshot, Number.MAX_SAFE_INTEGER)
          // The snapshot accounts for the parent's event, not for the child's attach: the child's own events fold
          folded = ["1", "2", "end S1"]
        } else if (scenario === "the parent's sync fails") {
          yield* Deferred.fail(snapshot, "the target is gone")
          folded = ["end S1"]
        } else if (scenario === "the parent ends first") {
          yield* detachParent
        } else if (scenario === "the replay loses integrity partway") {
          yield* Deferred.succeed(snapshot, 0)
          yield* Deferred.succeed(resync, 0)
        } else {
          yield* Deferred.succeed(snapshot, 0)
          yield* child.ended
          yield* Deferred.succeed(second, 0)
          // The parent's own event is replayed on each snapshot
          folded = ["1", "2", "end S1", "9", "9"]
        }
        yield* child.ended
        if (scenario !== "the parent's sync fails" && scenario !== "the parent ends first") yield* detachParent
        yield* parent.ended
        const why = scenario === "the parent's sync fails" ? "modelUnavailable" : "detached"
        assert.deepStrictEqual(made.recorder.ended, ["S1 detached", `P ${why}`])
        assert.strictEqual(made.recorder.lost.length, scenario === "the replay loses integrity partway" ? 1 : 0)
        assert.deepStrictEqual(order, [...folded, "end P"])
      }))
  }

  it.effect("ends an announced child in order when its parent's overlapping syncs lose integrity during replay", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const snapshot = yield* Deferred.make<void>()
      const recovering = yield* Deferred.make<void>()
      const order: Array<string> = []
      const made = makeFold({
        sync: (session) => {
          if (session.key === "P") return Deferred.await(snapshot).pipe(Effect.as({ through: 0, apply: Effect.void }))
          order.push("attach")
          return Effect.succeed({ through: 0, apply: Effect.void })
        },
        resync: () => Deferred.succeed(recovering, undefined).pipe(Effect.andThen(Effect.never)),
        ended: (session) =>
          Effect.sync(() => {
            if (session.key !== undefined) order.push(`end ${session.key}`)
          }),
        apply: ({ timestamp }) => Effect.sync(() => void order.push(`load ${timestamp}`))
      })
      let control!: ProtocolClient.FoldControl
      const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire, {
        fold: (value) => made.fold(control = value)
      })
      const parent = yield* attach(browser, client, "P")
      control.sync(parent, Effect.never)
      yield* browser.receive({
        sessionId: "P",
        method: "Target.attachedToTarget",
        params: {
          sessionId: "S1",
          targetInfo: { targetId: "T-S1", type: "worker", title: "", url: "", attached: true },
          waitingForDebugger: false
        }
      })
      yield* browser.receive({ sessionId: "P", method: "Page.loadEventFired", params: { timestamp: 1 } })
      yield* browser.receive({ sessionId: "P", method: "Page.loadEventFired", params: { timestamp: "bad" } })
      yield* browser.delivered
      yield* Deferred.succeed(snapshot, undefined)
      yield* Deferred.await(recovering)
      // The other snapshot still needs the attach in the replay buffer, but the fold already knows the child.
      assert.deepStrictEqual(order, ["attach", "load 1"])
      yield* browser.receive({
        sessionId: "P",
        method: "Target.detachedFromTarget",
        params: { sessionId: "S1", targetId: "T-S1" }
      })
      yield* browser.receive({ method: "Page.loadEventFired", params: { timestamp: 2 } })
      yield* browser.receive({ method: "Target.detachedFromTarget", params: { sessionId: "P", targetId: "T-P" } })
      yield* parent.ended
      assert.deepStrictEqual(order, ["attach", "load 1", "end S1", "load 2", "end P"])
    }))

  it.effect("waits for a session's last clear of contexts received, and no later event", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const first = yield* Deferred.make<void>()
      const second = yield* Deferred.make<void>()
      const made = makeFold({ apply: ({ timestamp }) => Deferred.await(timestamp === 1 ? first : second) })
      let control!: ProtocolClient.FoldControl
      const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire, {
        fold: (value) => made.fold(control = value)
      })
      const clear = browser.receive({ method: "Runtime.executionContextsCleared", params: {} })
      yield* browser.receive({ method: "Page.loadEventFired", params: { timestamp: 1 } })
      yield* browser.delivered
      // Events still queued, none of them a clear, leave nothing to wait for
      assert.isUndefined(control.pendingClear(client.root))
      yield* clear
      yield* browser.delivered
      const earlier = yield* control.pendingClear(client.root)!.pipe(Effect.forkChild({ startImmediately: true }))
      yield* browser.receive({ method: "Page.loadEventFired", params: { timestamp: 2 } })
      yield* clear
      yield* browser.delivered
      assert.isUndefined(earlier.pollUnsafe())
      yield* Deferred.succeed(first, undefined)
      yield* Fiber.join(earlier)
      const later = yield* control.pendingClear(client.root)!.pipe(Effect.forkChild({ startImmediately: true }))
      assert.isUndefined(later.pollUnsafe())
      yield* Deferred.succeed(second, undefined)
      yield* Fiber.join(later)
      assert.isUndefined(control.pendingClear(client.root))
    }).pipe(Effect.scoped))

  for (
    const { name, throughs } of [
      { name: "a snapshot that reaches past it", throughs: [1000] },
      { name: "two overlapping snapshots that stop short of it", throughs: [0, 0] },
      { name: "two overlapping snapshots that reach past it", throughs: [1000, 1000] }
    ]
  ) {
    it.effect(`folds a held child's attach once, under ${name}`, () =>
      Effect.gen(function*() {
        const browser = yield* makeBrowser
        const snapshots = yield* Effect.forEach(throughs, () => Deferred.make<void>())
        const snapshot = (index: number) =>
          Deferred.await(snapshots[index]!).pipe(Effect.as({ through: throughs[index]!, apply: Effect.void }))
        let attaches = 0
        const made = makeFold({
          sync: (session) => {
            if (session.key === "P") return snapshot(0)
            attaches++
            return Effect.succeed({ through: 0, apply: Effect.void })
          }
        })
        let control!: ProtocolClient.FoldControl
        const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire, {
          fold: (value) => made.fold(control = value)
        })
        const parent = yield* attach(browser, client, "P")
        if (throughs.length > 1) control.sync(parent, snapshot(1))
        yield* browser.receive({
          sessionId: "P",
          method: "Target.attachedToTarget",
          params: {
            sessionId: "S1",
            targetInfo: { targetId: "T-S1", type: "worker", title: "", url: "", attached: true },
            waitingForDebugger: false
          }
        })
        yield* browser.delivered
        for (const each of snapshots) {
          yield* Deferred.succeed(each, undefined)
          yield* browser.delivered
        }
        yield* control.settled(parent)
        assert.strictEqual(attaches, 1)
      }))
  }

  it.effect("folds a child's end before its parent's when a grandparent's held events hold both attaches", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const { fold, recorder } = makeFold({
        sync: (session) => session.key === "G" ? Effect.never : Effect.succeed({ through: 0, apply: Effect.void })
      })
      const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire, { fold })
      const grandparent = yield* attach(browser, client, "G")
      const child = (parent: string, method: string, sessionId: string) =>
        browser.receive({
          sessionId: parent,
          method,
          params: method === "Target.attachedToTarget"
            ? {
              sessionId,
              targetInfo: { targetId: `T-${sessionId}`, type: "worker", title: "", url: "", attached: true },
              waitingForDebugger: false
            }
            : { sessionId, targetId: `T-${sessionId}` }
        })
      yield* child("G", "Target.attachedToTarget", "P")
      yield* child("P", "Target.attachedToTarget", "S1")
      yield* load(browser, 1)
      yield* child("P", "Target.detachedFromTarget", "S1")
      yield* child("G", "Target.detachedFromTarget", "P")
      yield* browser.receive({ method: "Target.detachedFromTarget", params: { sessionId: "G", targetId: "T-G" } })
      yield* grandparent.ended
      assert.deepStrictEqual(recorder.ended, ["S1 detached", "P detached", "G detached"])
      assert.deepStrictEqual(recorder.folded, ["1"])
    }))

  it.effect("keeps a queued parent detach's receive number for its children when the connection scope closes", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const folding = yield* Deferred.make<void>()
      const ends = new Map<string, number>()
      yield* Effect.scoped(Effect.gen(function*() {
        const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire, {
          fold: () => ({
            events: new Map([[Page.loadEventFired.method, Page.loadEventFired]]),
            apply: () => Deferred.succeed(folding, undefined).pipe(Effect.andThen(Effect.never)),
            lost: () => Effect.void,
            ended: (session, _reason, received) =>
              Effect.sync(() => {
                if (session.key !== undefined) ends.set(session.key, received)
              })
          })
        })
        yield* attach(browser, client, "P")
        yield* browser.receive({
          sessionId: "P",
          method: "Target.attachedToTarget",
          params: {
            sessionId: "S1",
            targetInfo: { targetId: "T-S1", type: "worker", title: "", url: "", attached: true },
            waitingForDebugger: false
          }
        })
        yield* browser.receive({ method: "Page.loadEventFired", params: { timestamp: 1 } })
        yield* Deferred.await(folding)
        // Message four ends both sessions. The reader takes a fifth message before scope cleanup delivers the ends.
        yield* browser.receive({ method: "Target.detachedFromTarget", params: { sessionId: "P", targetId: "T-P" } })
        yield* browser.receive({ method: "Page.loadEventFired", params: { timestamp: 2 } })
        yield* browser.delivered
      }))
      assert.deepStrictEqual(Object.fromEntries(ends), { P: 4, S1: 4 })
    }))

  for (const outcome of ["succeeds", "fails", "loses integrity again"] as const) {
    it.effect(`settles a detached session when its pending resync ${outcome}`, () =>
      Effect.gen(function*() {
        const browser = yield* makeBrowser
        const snapshot = yield* Deferred.make<number, string>()
        const { fold, recorder } = makeFold({ resync: () => Deferred.await(snapshot) })
        const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire, { fold })
        const page = yield* attach(browser, client, "S1")
        yield* load(browser, "bad timestamp")
        yield* browser.delivered
        assert.strictEqual(recorder.lost.length, 1)
        yield* load(browser, 2)
        if (outcome === "loses integrity again") yield* load(browser, "another bad timestamp")
        yield* load(browser, 3)
        yield* browser.receive({ method: "Target.detachedFromTarget", params: { sessionId: "S1", targetId: "T-S1" } })
        yield* browser.delivered
        // The end doesn't wait for the resync, and what the resync would have returned changes nothing
        assert.strictEqual((yield* page.ended).why, "detached")
        if (outcome === "fails") yield* Deferred.fail(snapshot, "target gone")
        else yield* Deferred.succeed(snapshot, 0)
        assert.deepStrictEqual(recorder.ended, ["S1 detached"])
        // Once integrity is lost again the remaining event is discarded, but the end must still settle.
        assert.deepStrictEqual(recorder.folded, outcome === "loses integrity again" ? ["2"] : ["2", "3"])
        assert.strictEqual(recorder.lost.length, outcome === "loses integrity again" ? 2 : 1)
      }))
  }

  it.effect("folds events when attach and detach arrive before the worker handles the attach", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const ended = yield* Deferred.make<void>()
      const { fold, recorder } = makeFold({
        ended: (session) => session.key === undefined ? Effect.void : Deferred.succeed(ended, undefined)
      })
      const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire, { fold })
      // A single reader turn can contain the whole lifetime of an already-running worker.
      yield* browser.receive({
        method: "Target.attachedToTarget",
        params: {
          sessionId: "S1",
          targetInfo: { targetId: "T-S1", type: "worker", title: "", url: "about:blank", attached: true },
          waitingForDebugger: false
        }
      })
      yield* load(browser, 1)
      yield* load(browser, 2)
      yield* browser.receive({ method: "Target.detachedFromTarget", params: { sessionId: "S1", targetId: "T-S1" } })
      yield* browser.delivered
      // A root command reply is a barrier for all the events but the held ones, and the child's end waits on its
      // sync, which its attach starts though the reader has already removed the session
      const barrier = yield* client.root.send(Page.enable()).pipe(Effect.forkChild)
      const sent = yield* browser.next
      yield* browser.receive({ id: sent.id, result: {} })
      yield* Fiber.join(barrier)
      yield* Deferred.await(ended)
      assert.deepStrictEqual(recorder.ended, ["S1 detached"])
      assert.deepStrictEqual(recorder.folded, ["1", "2"])
    }))

  it.effect("folds a WebKit worker's events when its creation and termination arrive before the worker handles them", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const ended = yield* Deferred.make<void>()
      const targetSynced = yield* Deferred.make<void>()
      const folded: Array<string> = []
      const event = (method: string) => ({ method, Params: undefined }) as unknown as Protocol.EventDef<string, any>
      const worker = WebKitWire.workerKey(WebKitWire.route(WebKitWire.targetKey("5", "t")), "w")!
      const client = yield* ProtocolClient.make(browser.transport, WebKitWire.wire, {
        fold: (control) => {
          // Each session is synced as its announcement folds, from the session the fold finds by its key
          const announced: Record<string, Protocol.SessionKey> = {
            "Envelope.pageProxyCreated": WebKitWire.pageProxyKey("5"),
            "Target.targetCreated": WebKitWire.targetKey("5", "t"),
            "Worker.workerCreated": worker
          }
          return {
            events: new Map(
              [...Object.keys(announced), "Page.loadEventFired"].map((method) => [method, event(method)])
            ),
            apply: (_session, method, params) =>
              Effect.sync(() => {
                const key = announced[method]
                if (key === undefined) {
                  folded.push(String((params as Page.LoadEventFiredParams).timestamp))
                  return
                }
                const session = control.session(key)
                const apply = method === "Target.targetCreated"
                  ? Deferred.succeed(targetSynced, undefined).pipe(Effect.asVoid)
                  : Effect.void
                if (session !== undefined) control.sync(session, Effect.succeed({ through: 0, apply }))
              }),
            lost: () => Effect.void,
            ended: (session, reason) =>
              session.key === worker
                ? Effect.andThen(Effect.sync(() => folded.push(reason.why)), Deferred.succeed(ended, undefined))
                : Effect.void
          }
        }
      })
      const fromTarget = (message: object) => ({
        pageProxyId: "5",
        method: "Target.dispatchMessageFromTarget",
        params: { targetId: "t", message: JSON.stringify(message) }
      })
      const fromWorker = (message: object) =>
        fromTarget({
          method: "Worker.dispatchMessageFromWorker",
          params: { workerId: "w", message: JSON.stringify(message) }
        })
      yield* browser.receive({ method: "Envelope.pageProxyCreated", params: { pageProxyId: "5" } })
      yield* browser.receive({
        pageProxyId: "5",
        method: "Target.targetCreated",
        params: { targetInfo: { targetId: "t", type: "page" } }
      })
      // The page's target is synced, as it is long before a worker it runs
      yield* Deferred.await(targetSynced)
      // A worker that logs and closes at once: its whole life in one read
      yield* browser.receive(fromTarget({ method: "Worker.workerCreated", params: { workerId: "w", url: "" } }))
      yield* browser.receive(fromWorker({ method: "Page.loadEventFired", params: { timestamp: 1 } }))
      yield* browser.receive(fromWorker({ method: "Page.loadEventFired", params: { timestamp: 2 } }))
      yield* browser.receive(fromTarget({ method: "Worker.workerTerminated", params: { workerId: "w" } }))
      yield* browser.delivered
      assert.strictEqual(client.session(worker), undefined)
      yield* Deferred.await(ended)
      assert.deepStrictEqual(folded, ["1", "2", "targetDestroyed"])
    }))

  it.effect("folds a WebKit worker's events before its end when its parent's sync still holds its creation", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const ended = yield* Deferred.make<void>()
      const targetAnnounced = yield* Deferred.make<void>()
      const releaseTarget = yield* Deferred.make<void>()
      const folded: Array<string> = []
      const event = (method: string) => ({ method, Params: undefined }) as unknown as Protocol.EventDef<string, any>
      const worker = WebKitWire.workerKey(WebKitWire.route(WebKitWire.targetKey("5", "t")), "w")!
      const client = yield* ProtocolClient.make(browser.transport, WebKitWire.wire, {
        fold: (control) => {
          const announced: Record<string, Protocol.SessionKey> = {
            "Envelope.pageProxyCreated": WebKitWire.pageProxyKey("5"),
            "Target.targetCreated": WebKitWire.targetKey("5", "t"),
            "Worker.workerCreated": worker
          }
          return {
            events: new Map(
              [...Object.keys(announced), "Page.loadEventFired"].map((method) => [method, event(method)])
            ),
            apply: (_session, method, params) =>
              Effect.sync(() => {
                const key = announced[method]
                if (key === undefined) {
                  folded.push(String((params as Page.LoadEventFiredParams).timestamp))
                  return
                }
                const session = control.session(key)
                if (session === undefined) return
                const snapshot = { through: 0, apply: Effect.void }
                if (method !== "Target.targetCreated") return control.sync(session, Effect.succeed(snapshot))
                // The page's target stays held in its gate until the test releases it
                control.sync(session, Effect.as(Deferred.await(releaseTarget), snapshot))
                Deferred.doneUnsafe(targetAnnounced, Effect.void)
              }),
            lost: () => Effect.void,
            ended: (session, reason) =>
              session.key === worker
                ? Effect.andThen(Effect.sync(() => folded.push(reason.why)), Deferred.succeed(ended, undefined))
                : Effect.void
          }
        }
      })
      const fromTarget = (message: object) => ({
        pageProxyId: "5",
        method: "Target.dispatchMessageFromTarget",
        params: { targetId: "t", message: JSON.stringify(message) }
      })
      const fromWorker = (message: object) =>
        fromTarget({
          method: "Worker.dispatchMessageFromWorker",
          params: { workerId: "w", message: JSON.stringify(message) }
        })
      yield* browser.receive({ method: "Envelope.pageProxyCreated", params: { pageProxyId: "5" } })
      yield* browser.receive({
        pageProxyId: "5",
        method: "Target.targetCreated",
        params: { targetInfo: { targetId: "t", type: "page" } }
      })
      yield* Deferred.await(targetAnnounced)
      // A worker that logs and closes at once, while its page is still in its gate
      yield* browser.receive(fromTarget({ method: "Worker.workerCreated", params: { workerId: "w", url: "" } }))
      yield* browser.receive(fromWorker({ method: "Page.loadEventFired", params: { timestamp: 1 } }))
      yield* browser.receive(fromWorker({ method: "Page.loadEventFired", params: { timestamp: 2 } }))
      yield* browser.receive(fromTarget({ method: "Worker.workerTerminated", params: { workerId: "w" } }))
      yield* browser.delivered
      assert.strictEqual(client.session(worker), undefined)
      yield* Deferred.succeed(releaseTarget, undefined)
      yield* Deferred.await(ended)
      assert.deepStrictEqual(folded, ["1", "2", "targetDestroyed"])
    }))

  it.effect("folds a WebKit worker end before the replacing commit while its initialization reply is pending", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const targetReady = yield* Deferred.make<void>()
      const workerEnded = yield* Deferred.make<void>()
      const committed = yield* Deferred.make<void>()
      const order: Array<string> = []
      const workerKey = WebKitWire.workerKey(WebKitWire.route(WebKitWire.targetKey("5", "t")), "w")!
      const targetKey = WebKitWire.targetKey("5", "t")
      const event = (method: string) => ({ method, Params: undefined }) as unknown as Protocol.EventDef<string, any>
      const client = yield* ProtocolClient.make(browser.transport, WebKitWire.wire, {
        fold: (control) => ({
          events: new Map([
            "Envelope.pageProxyCreated",
            "Target.targetCreated",
            "Worker.workerCreated",
            "Page.frameNavigated"
          ].map((method) => [method, event(method)])),
          apply: (_session, method) =>
            Effect.sync(() => {
              if (method === "Page.frameNavigated") {
                order.push("commit")
                Deferred.doneUnsafe(committed, Effect.void)
                return
              }
              const key = method === "Envelope.pageProxyCreated" ?
                WebKitWire.pageProxyKey("5")
                : method === "Target.targetCreated"
                ? targetKey
                : workerKey
              const session = control.session(key)!
              if (method === "Worker.workerCreated") {
                // The final phase of the real worker gate waits for Worker.initialized on the parent target.
                control.sync(
                  session,
                  WebKitWorker.initialized({ workerId: "w" }).pipe(
                    Protocol.on(control.session(targetKey)!),
                    Effect.ignore,
                    Effect.as({ through: 0, apply: Effect.void })
                  )
                )
              } else {
                control.sync(
                  session,
                  Effect.succeed({
                    through: 0,
                    apply: method === "Target.targetCreated" ? Deferred.succeed(targetReady, undefined) : Effect.void
                  })
                )
              }
            }),
          lost: () => Effect.void,
          ended: (session) =>
            session.key !== workerKey ? Effect.void : Effect.sync(() => {
              order.push("worker ended")
              Deferred.doneUnsafe(workerEnded, Effect.void)
            })
        })
      })
      const fromTarget = (message: object) => ({
        pageProxyId: "5",
        method: "Target.dispatchMessageFromTarget",
        params: { targetId: "t", message: JSON.stringify(message) }
      })
      yield* browser.receive({ method: "Envelope.pageProxyCreated", params: { pageProxyId: "5" } })
      yield* browser.receive({
        pageProxyId: "5",
        method: "Target.targetCreated",
        params: { targetInfo: { targetId: "t", type: "page" } }
      })
      yield* Deferred.await(targetReady)
      yield* browser.receive(
        fromTarget({ method: "Worker.workerCreated", params: { workerId: "w", url: "http://localhost/worker.js" } })
      )
      const initializing = yield* browser.next
      const inner = JSON.parse(initializing.params!.message as string) as { id: number }
      // Captured WebKitGTK 2.54.1 ordering: workerTerminated, frameNavigated, then the initialization error.
      // The worker session ends before the commit is queued, but its gate is still waiting on the target reply.
      yield* browser.receive(fromTarget({ method: "Worker.workerTerminated", params: { workerId: "w" } }))
      yield* browser.receive(fromTarget({
        method: "Page.frameNavigated",
        params: {
          frame: {
            id: "main",
            loaderId: "next",
            url: "http://localhost/next",
            securityOrigin: "http://localhost",
            mimeType: "text/html"
          }
        }
      }))
      yield* browser.receive(
        fromTarget({ id: inner.id, error: { code: -32000, message: "Missing worker for given workerId" } })
      )
      yield* Deferred.await(committed)
      yield* Deferred.await(workerEnded)
      assert.isUndefined(client.session(workerKey))
      assert.deepStrictEqual(order, ["worker ended", "commit"])
    }))

  it.effect("releases a session from the fold lookup after its end notification", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      let control!: ProtocolClient.FoldControl
      const key = "S1" as Protocol.SessionKey
      const { fold } = makeFold({
        ended: (session) =>
          Effect.sync(() => {
            if (session.key !== key) return
            assert.strictEqual(control.session(key), session)
            assert.strictEqual(control.received(key), undefined)
          })
      })
      const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire, {
        fold: (value) => {
          control = value
          return fold(value)
        }
      })
      const page = yield* attach(browser, client, "S1")
      yield* browser.receive({ method: "Target.detachedFromTarget", params: { sessionId: "S1", targetId: "T-S1" } })
      yield* page.ended
      assert.strictEqual(control.session(key), undefined)
      assert.strictEqual(control.received(key), undefined)
      assert.strictEqual(client.session(key), undefined)
    }))

  it.effect("settled waits for a session's sync to be applied, or to fail", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const snapshots = new Map<string, Deferred.Deferred<void, string>>()
      const applied: Array<string> = []
      let control!: ProtocolClient.FoldControl
      const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire, {
        fold: (value) => {
          control = value
          return {
            events: new Map([[Target.attachedToTarget.method, Target.attachedToTarget]]),
            apply: (_parent, _method, params) =>
              Effect.sync(() => {
                const key = (params as Target.AttachedToTargetParams).sessionId as string
                const snapshot = Deferred.makeUnsafe<void, string>()
                snapshots.set(key, snapshot)
                control.sync(
                  control.session(key as Protocol.SessionKey)!,
                  Deferred.await(snapshot).pipe(
                    Effect.as({ through: 0, apply: Effect.sync(() => void applied.push(key)) })
                  )
                )
              }),
            lost: () => Effect.void,
            ended: () => Effect.void
          }
        }
      })
      const applies = yield* attach(browser, client, "S1")
      const fails = yield* attach(browser, client, "S2")
      const first = yield* control.settled(applies).pipe(Effect.forkChild)
      const second = yield* control.settled(fails).pipe(Effect.forkChild)
      yield* Effect.yieldNow
      assert.isUndefined(first.pollUnsafe())
      yield* Deferred.succeed(snapshots.get("S1")!, undefined)
      yield* Fiber.join(first)
      assert.deepStrictEqual(applied, ["S1"])
      assert.isUndefined(second.pollUnsafe())
      yield* Deferred.fail(snapshots.get("S2")!, "refused")
      yield* Fiber.join(second)
      assert.deepStrictEqual(applied, ["S1"])
      // With no sync pending, it returns at once
      yield* control.settled(applies)
    }))

  for (const outcome of ["replies", "detaches"] as const) {
    it.effect(`settled waits for overlapping syncs when the session ${outcome}`, () =>
      Effect.gen(function*() {
        const browser = yield* makeBrowser
        let control!: ProtocolClient.FoldControl
        const applied: Array<number> = []
        const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire, {
          fold: (value) => {
            control = value
            return {
              events: new Map([[Target.attachedToTarget.method, Target.attachedToTarget]]),
              apply: (_parent, _method, params) =>
                Effect.sync(() => {
                  const key = (params as Target.AttachedToTargetParams).sessionId as string
                  const session = control.session(key as Protocol.SessionKey)!
                  control.sync(
                    session,
                    session.send(Page.enable()).pipe(
                      Effect.as({ through: 0, apply: Effect.sync(() => void applied.push(1)) })
                    )
                  )
                }),
              lost: () => Effect.void,
              ended: () => Effect.void
            }
          }
        })
        const session = yield* attach(browser, client, "S1")
        const first = yield* browser.next
        const waiter = yield* control.settled(session).pipe(Effect.forkChild)
        yield* Effect.yieldNow
        // A further sync starts while a caller is already waiting for the first.
        control.sync(
          session,
          session.send(Page.enable()).pipe(
            Effect.as({ through: 0, apply: Effect.sync(() => void applied.push(2)) })
          )
        )
        const second = yield* browser.next
        // Finish the newer sync first. The older one's reply is still outstanding.
        yield* browser.receive({ id: second.id, sessionId: "S1", result: {} })
        yield* control.run(Effect.void)
        assert.isUndefined(waiter.pollUnsafe())
        if (outcome === "replies") {
          yield* browser.receive({ id: first.id, sessionId: "S1", result: {} })
        } else {
          yield* browser.receive({ method: "Target.detachedFromTarget", params: { sessionId: "S1", targetId: "T-S1" } })
        }
        yield* Fiber.join(waiter)
        assert.deepStrictEqual(applied, outcome === "replies" ? [2, 1] : [2])
        yield* control.settled(session)
      }))
  }

  it.effect("finds the new session for a key reused after the old session ended during its sync", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const snapshot = yield* Deferred.make<void>()
      const attached: Array<ProtocolClient.Session> = []
      const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire, {
        fold: (control) => ({
          events: new Map([[Target.attachedToTarget.method, Target.attachedToTarget]]),
          apply: () =>
            Effect.sync(() => {
              const session = control.session("S1" as Protocol.SessionKey)!
              attached.push(session)
              control.sync(session, Deferred.await(snapshot).pipe(Effect.as({ through: 0, apply: Effect.void })))
            }),
          lost: () => Effect.void,
          ended: () => Effect.void
        })
      })
      const first = yield* attach(browser, client, "S1")
      yield* browser.receive({ method: "Target.detachedFromTarget", params: { sessionId: "S1", targetId: "T-S1" } })
      yield* browser.delivered
      const second = yield* attach(browser, client, "S1")
      assert.notStrictEqual(first, second)
      assert.strictEqual(attached.length, 2)
      assert.strictEqual(attached[0], first)
      assert.strictEqual(attached[1], second)
    }))

  it.effect("never resolves a replayed attach to the session that reused its key", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const firstSnapshot = yield* Deferred.make<void>()
      const secondSnapshot = yield* Deferred.make<void>()
      const childSnapshot = yield* Deferred.make<void>()
      const attached: Array<ProtocolClient.Session | undefined> = []
      let control!: ProtocolClient.FoldControl
      const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire, {
        fold: (value) => {
          control = value
          return {
            events: new Map([[Target.attachedToTarget.method, Target.attachedToTarget]]),
            apply: () =>
              Effect.sync(() => {
                const session = control.session("S1" as Protocol.SessionKey)
                attached.push(session)
                if (session !== undefined) {
                  control.sync(
                    session,
                    Deferred.await(childSnapshot).pipe(Effect.as({ through: 0, apply: Effect.void }))
                  )
                }
              }),
            lost: () => Effect.void,
            ended: () => Effect.void
          }
        }
      })
      // Both attaches are held when the first snapshot replays them, after the key is reused; the second snapshot
      // replays neither
      for (const snapshot of [firstSnapshot, secondSnapshot]) {
        control.sync(client.root, Deferred.await(snapshot).pipe(Effect.as({ through: 0, apply: Effect.void })))
      }
      const first = yield* attach(browser, client, "S1")
      yield* browser.receive({ method: "Target.detachedFromTarget", params: { sessionId: "S1", targetId: "T-S1" } })
      yield* browser.delivered
      const second = yield* attach(browser, client, "S1")
      assert.strictEqual(attached.length, 0)
      yield* Deferred.succeed(firstSnapshot, undefined)
      yield* Deferred.succeed(secondSnapshot, undefined)
      yield* control.settled(client.root)
      assert.strictEqual(attached.length, 2)
      assert.strictEqual(attached[0], first)
      assert.strictEqual(attached[1], second)
      assert.notStrictEqual(first, second)
    }))

  it.effect("resolves a replayed attach as of itself when the parent ends during its sync after the key is reused", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const attached: Array<ProtocolClient.Session | undefined> = []
      let control!: ProtocolClient.FoldControl
      const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire, {
        fold: (value) => {
          control = value
          return {
            events: new Map([[Target.attachedToTarget.method, Target.attachedToTarget]]),
            apply: (parent, _method, params) =>
              Effect.sync(() => {
                const key = (params as Target.AttachedToTargetParams).sessionId as string as Protocol.SessionKey
                const session = control.session(key)
                if (key === "P") {
                  control.sync(
                    session!,
                    Effect.never
                  )
                } else if (parent.key === "P") attached.push(session)
              }),
            lost: () => Effect.void,
            ended: () => Effect.void
          }
        }
      })
      const child = (method: string, params: object) => browser.receive({ method, params, sessionId: "P" })
      const attachChild = child("Target.attachedToTarget", {
        sessionId: "S1",
        targetInfo: { targetId: "T-S1", type: "worker", title: "", url: "about:blank", attached: true },
        waitingForDebugger: false
      })
      const parent = yield* attach(browser, client, "P")
      // The parent's sync holds the child's attach and detach. The key is reused by a session attached at the root,
      // which outlives the parent.
      yield* attachChild
      yield* browser.delivered
      const first = client.session("S1" as Protocol.SessionKey)
      yield* child("Target.detachedFromTarget", { sessionId: "S1", targetId: "T-S1" })
      yield* browser.delivered
      const second = yield* attach(browser, client, "S1")
      yield* browser.receive({ method: "Target.detachedFromTarget", params: { sessionId: "P", targetId: "T-P" } })
      yield* browser.delivered
      // With no snapshot, the held attach folds on its own, as of itself: it never finds the session that reused its
      // key, even though that one is still attached
      yield* parent.ended
      assert.strictEqual(client.session("S1" as Protocol.SessionKey), second)
      assert.strictEqual(attached.length, 1)
      assert.strictEqual(attached[0], first)
      assert.notStrictEqual(first, second)
    }))

  for (const applied of ["neither snapshot", "the first snapshot"] as const) {
    it.effect(`keeps held events in the model when an end finds two syncs, having applied ${applied}`, () =>
      Effect.gen(function*() {
        const browser = yield* makeBrowser
        const first = yield* Deferred.make<void>()
        const second = yield* Deferred.make<void>()
        const firstApplied = yield* Deferred.make<void>()
        const model: Array<number> = []
        let atEnd: Array<number> = []
        const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire, {
          fold: (control) => ({
            events: new Map<string, Protocol.EventDef<string, any>>([
              [Page.loadEventFired.method, Page.loadEventFired],
              [Target.attachedToTarget.method, Target.attachedToTarget]
            ]),
            apply: (_session, method, params) =>
              Effect.sync(() => {
                if (method === Target.attachedToTarget.method) {
                  const session = control.session("S1" as Protocol.SessionKey)!
                  // Both snapshots describe the state before either load event. Installing a snapshot replaces
                  // that state, so the events after it must still be represented when the session ends.
                  for (const ready of [first, second]) {
                    control.sync(
                      session,
                      Deferred.await(ready).pipe(Effect.as({
                        through: 0,
                        apply: Effect.sync(() => {
                          model.length = 0
                        }).pipe(
                          Effect.andThen(ready === first ? Deferred.succeed(firstApplied, undefined) : Effect.void)
                        )
                      }))
                    )
                  }
                } else model.push((params as Page.LoadEventFiredParams).timestamp)
              }),
            lost: () => Effect.void,
            ended: (session) =>
              Effect.sync(() => {
                if (session.key !== undefined) atEnd = [...model]
              })
          })
        })
        const page = yield* attach(browser, client, "S1")
        yield* load(browser, 1)
        yield* load(browser, 2)
        if (applied === "the first snapshot") {
          yield* Deferred.succeed(first, undefined)
          yield* Deferred.await(firstApplied)
        }
        yield* browser.receive({ method: "Target.detachedFromTarget", params: { sessionId: "S1", targetId: "T-S1" } })
        yield* page.ended
        assert.deepStrictEqual(atEnd, [1, 2])
      }))
  }

  it.effect("runs Synced.after only after apply and held-event replay unhold the session", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const snapshot = yield* Deferred.make<void>()
      const order: Array<string> = []
      const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire, {
        fold: (control) => ({
          events: new Map<string, Protocol.EventDef<string, any>>([
            [Page.loadEventFired.method, Page.loadEventFired],
            [Target.attachedToTarget.method, Target.attachedToTarget]
          ]),
          apply: (_session, method, params) =>
            Effect.sync(() => {
              if (method === Target.attachedToTarget.method) {
                const session = control.session("S1" as Protocol.SessionKey)!
                control.sync(
                  session,
                  Deferred.await(snapshot).pipe(
                    Effect.as({
                      through: 0,
                      apply: Effect.sync(() => {
                        order.push("snapshot")
                      }),
                      after: Effect.sync(() => {
                        order.push("after")
                      }).pipe(Effect.andThen(session.send(Page.enable()).pipe(Effect.ignore)))
                    })
                  )
                )
              } else order.push(String((params as Page.LoadEventFiredParams).timestamp))
            }),
          lost: () => Effect.void,
          ended: () => Effect.void
        })
      })
      yield* attach(browser, client, "S1")
      yield* load(browser, 1)
      yield* browser.delivered
      assert.deepStrictEqual(order, [])
      const pending = yield* client.root.send(Page.enable()).pipe(Effect.forkChild)
      const rootCommand = yield* browser.next
      yield* Deferred.succeed(snapshot, undefined)
      const afterCommand = yield* browser.next
      assert.strictEqual(afterCommand.sessionId, "S1")
      assert.strictEqual(afterCommand.method, "Page.enable")
      assert.deepStrictEqual(order, ["snapshot", "1", "after"])
      // An event triggered by `after` must fold immediately on the unheld session, before the root reply returns
      yield* load(browser, 2)
      yield* browser.receive({ id: afterCommand.id, sessionId: "S1", result: {} })
      yield* browser.receive({ id: rootCommand.id, result: {} })
      yield* Fiber.join(pending)
      assert.deepStrictEqual(order, ["snapshot", "1", "after", "2"])
    }))

  it.effect("waits to run Synced.after across overlapping syncs and resyncs from replay integrity loss", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const first = yield* Deferred.make<void>()
      const second = yield* Deferred.make<void>()
      const resync = yield* Deferred.make<void>()
      const lost = yield* Deferred.make<void>()
      const after1 = yield* Deferred.make<void>()
      const after2 = yield* Deferred.make<void>()
      const events: Array<string> = []
      let control!: ProtocolClient.FoldControl
      const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire, {
        fold: (value) => {
          control = value
          return {
            events: new Map<string, Protocol.EventDef<string, any>>([
              [Page.loadEventFired.method, Page.loadEventFired],
              [Target.attachedToTarget.method, Target.attachedToTarget]
            ]),
            apply: (_session, method, params) =>
              Effect.sync(() => {
                if (method === Target.attachedToTarget.method) {
                  const session = control.session("S1" as Protocol.SessionKey)!
                  control.sync(
                    session,
                    Deferred.await(first).pipe(
                      Effect.as({
                        through: 0,
                        apply: Effect.sync(() => void events.push("apply-1")),
                        after: Effect.sync(() => void events.push("after-1")).pipe(
                          Effect.andThen(Deferred.succeed(after1, undefined)),
                          Effect.asVoid
                        )
                      })
                    )
                  )
                  control.sync(
                    session,
                    Deferred.await(second).pipe(
                      Effect.as({
                        through: 0,
                        apply: Effect.sync(() => void events.push("apply-2")),
                        after: Effect.sync(() => void events.push("after-2")).pipe(
                          Effect.andThen(Deferred.succeed(after2, undefined)),
                          Effect.asVoid
                        )
                      })
                    )
                  )
                } else events.push(String((params as Page.LoadEventFiredParams).timestamp))
              }),
            lost: (session) =>
              Effect.sync(() => {
                events.push("lost")
                control.sync(
                  session,
                  Deferred.await(resync).pipe(
                    Effect.as({ through: 0, apply: Effect.sync(() => void events.push("apply-resync")) })
                  )
                )
              }).pipe(Effect.andThen(Deferred.succeed(lost, undefined)), Effect.asVoid),
            ended: () => Effect.void
          }
        }
      })
      const session = yield* attach(browser, client, "S1")
      yield* load(browser, 1)
      yield* load(browser, "bad")
      yield* load(browser, 2)
      yield* browser.delivered
      // First overlapping sync hits integrity loss on "bad" during replay, which starts a resync
      yield* Deferred.succeed(first, undefined)
      yield* Deferred.await(lost)
      yield* control.run(Effect.void)
      assert.deepStrictEqual(events, ["apply-1", "1", "lost"])
      // Second overlapping sync completes while the resync is still pending: neither `after` may run yet
      yield* Deferred.succeed(second, undefined)
      yield* control.run(Effect.void)
      assert.deepStrictEqual(events, ["apply-1", "1", "lost", "apply-2", "1", "2"])
      // Once the resync finishes and the session unholds, both queued `after` effects run in order
      yield* Deferred.succeed(resync, undefined)
      yield* control.settled(session)
      yield* Deferred.await(after1)
      yield* Deferred.await(after2)
      assert.deepStrictEqual(
        events,
        ["apply-1", "1", "lost", "apply-2", "1", "2", "apply-resync", "1", "2", "after-1", "after-2"]
      )
    }))

  it.effect("keeps post-sync work until a later snapshot recovers a session held after replay lost integrity", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const lost = yield* Deferred.make<void>()
      const recovered = yield* Deferred.make<void>()
      const events: Array<string> = []
      let control!: ProtocolClient.FoldControl
      const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire, {
        fold: (value) => {
          control = value
          return {
            events: new Map([[Page.loadEventFired.method, Page.loadEventFired]]),
            apply: () => Effect.sync(() => void events.push("load")),
            lost: () => Deferred.succeed(lost, undefined).pipe(Effect.asVoid),
            ended: () => Effect.void
          }
        }
      })
      const session = yield* attach(browser, client, "S1")
      yield* load(browser, "bad")
      yield* load(browser, 2)
      yield* browser.delivered
      yield* control.run(Effect.void)
      control.sync(
        session,
        Effect.succeed({
          through: 0,
          apply: Effect.void,
          after: Effect.sync(() => void events.push("after"))
        })
      )
      yield* Deferred.await(lost)
      yield* control.settled(session)
      assert.deepStrictEqual(events, [])
      control.sync(
        session,
        Effect.succeed({
          through: 0,
          apply: Effect.void,
          after: Deferred.succeed(recovered, undefined).pipe(Effect.asVoid)
        })
      )
      yield* Deferred.await(recovered)
      assert.deepStrictEqual(events, ["load", "after"])
    }))

  for (const action of ["ends", "resyncs"] as const) {
    it.effect(`checks the session before the next post-sync effect when the first one ${action} it`, () =>
      Effect.gen(function*() {
        const browser = yield* makeBrowser
        const snapshot = yield* Deferred.make<void>()
        const events: Array<string> = []
        let control!: ProtocolClient.FoldControl
        const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire, {
          fold: (value) => {
            control = value
            return { events: new Map(), apply: () => Effect.void, lost: () => Effect.void, ended: () => Effect.void }
          }
        })
        const session = yield* attach(browser, client, "S1")
        control.sync(
          session,
          Effect.succeed({
            through: 0,
            apply: Effect.void,
            after: Effect.sync(() => {
              events.push(action)
              if (action === "ends") control.end(session, "modelUnavailable")
              else {
                control.sync(
                  session,
                  Deferred.await(snapshot).pipe(Effect.as({
                    through: 0,
                    apply: Effect.sync(() => void events.push("recovered"))
                  }))
                )
              }
            })
          })
        )
        control.sync(
          session,
          Effect.succeed({
            through: 0,
            apply: Effect.void,
            after: Effect.sync(() => void events.push("next"))
          })
        )
        yield* control.run(Effect.void)
        assert.deepStrictEqual(events, [action])
        if (action === "resyncs") {
          yield* Deferred.succeed(snapshot, undefined)
          yield* control.settled(session)
          assert.deepStrictEqual(events, [action, "recovered", "next"])
        }
      }))
  }

  it.effect("settled inside post-sync work waits for the new sync it just started", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const snapshot = yield* Deferred.make<void>()
      const settled = yield* Deferred.make<void>()
      let applied = false
      let control!: ProtocolClient.FoldControl
      const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire, {
        fold: (value) => {
          control = value
          return { events: new Map(), apply: () => Effect.void, lost: () => Effect.void, ended: () => Effect.void }
        }
      })
      const session = yield* attach(browser, client, "S1")
      control.sync(
        session,
        Effect.succeed({
          through: 0,
          apply: Effect.void,
          after: Effect.gen(function*() {
            control.sync(
              session,
              Deferred.await(snapshot).pipe(Effect.as({
                through: 0,
                apply: Effect.sync(() => {
                  applied = true
                })
              }))
            )
            yield* control.settled(session)
            yield* Deferred.succeed(settled, undefined)
          })
        })
      )
      yield* control.run(Effect.void)
      yield* Effect.yieldNow
      assert.isFalse(yield* Deferred.isDone(settled))
      yield* Deferred.succeed(snapshot, undefined)
      yield* Deferred.await(settled)
      assert.isTrue(applied)
    }))

  it.effect("resolves a pre-existing settled waiter even if post-sync work starts a follow-up sync", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const first = yield* Deferred.make<void>()
      const followUp = yield* Deferred.make<void>()
      const followUpStarted = yield* Deferred.make<void>()
      const afterSettled = yield* Deferred.make<void>()
      let followUpApplied = false
      let control!: ProtocolClient.FoldControl
      const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire, {
        fold: (value) => {
          control = value
          return { events: new Map(), apply: () => Effect.void, lost: () => Effect.void, ended: () => Effect.void }
        }
      })
      const session = yield* attach(browser, client, "S1")
      control.sync(
        session,
        Deferred.await(first).pipe(
          Effect.as({
            through: 0,
            apply: Effect.void,
            after: Effect.gen(function*() {
              control.sync(
                session,
                Deferred.await(followUp).pipe(
                  Effect.as({
                    through: 0,
                    apply: Effect.sync(() => {
                      followUpApplied = true
                    })
                  })
                )
              )
              yield* Deferred.succeed(followUpStarted, undefined)
              yield* control.settled(session)
              yield* Deferred.succeed(afterSettled, undefined)
            })
          })
        )
      )
      const preExisting = yield* control.settled(session).pipe(Effect.forkChild)
      yield* Effect.yieldNow
      assert.isUndefined(preExisting.pollUnsafe())
      yield* Deferred.succeed(first, undefined)
      yield* Fiber.join(preExisting)
      yield* Deferred.await(followUpStarted)
      yield* Effect.yieldNow
      assert.isFalse(followUpApplied)
      assert.isFalse(yield* Deferred.isDone(afterSettled))
      yield* Deferred.succeed(followUp, undefined)
      yield* Deferred.await(afterSettled)
      assert.isTrue(followUpApplied)
    }))

  for (const cause of ["ended", "failed"] as const) {
    it.effect(`does not run Synced.after when the session ${cause} during the sync`, () =>
      Effect.gen(function*() {
        const browser = yield* makeBrowser
        const first = yield* Deferred.make<void>()
        const second = yield* Deferred.make<void, string>()
        let afterRan = false
        let control!: ProtocolClient.FoldControl
        const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire, {
          fold: (value) => {
            control = value
            return {
              events: new Map([[Target.attachedToTarget.method, Target.attachedToTarget]]),
              apply: () =>
                Effect.sync(() => {
                  const session = control.session("S1" as Protocol.SessionKey)!
                  control.sync(
                    session,
                    Deferred.await(first).pipe(
                      Effect.as({
                        through: 0,
                        apply: Effect.void,
                        after: Effect.sync(() => {
                          afterRan = true
                        })
                      })
                    )
                  )
                  if (cause === "failed") {
                    control.sync(
                      session,
                      Deferred.await(second).pipe(Effect.as({ through: 0, apply: Effect.void }))
                    )
                  }
                }),
              lost: () => Effect.void,
              ended: () => Effect.void
            }
          }
        })
        const session = yield* attach(browser, client, "S1")
        if (cause === "ended") {
          yield* browser.receive({ method: "Target.detachedFromTarget", params: { sessionId: "S1", targetId: "T-S1" } })
          yield* browser.delivered
          yield* control.run(Effect.void)
          yield* Deferred.succeed(first, undefined)
          assert.strictEqual((yield* session.ended).why, "detached")
        } else {
          yield* Deferred.succeed(first, undefined)
          yield* control.run(Effect.void)
          yield* Deferred.fail(second, "sync failed")
          assert.strictEqual((yield* session.ended).why, "modelUnavailable")
        }
        yield* Effect.yieldNow
        assert.isFalse(afterRan)
      }))
  }

  it.effect("waits in drainObserved again as an earlier wait ends, with events still to fold", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const gate = yield* Deferred.make<void>()
      const { fold, recorder } = makeFold({ apply: () => Deferred.await(gate) })
      const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire, { fold })
      const page = yield* attach(browser, client, "S1")
      yield* load(browser, 1)
      yield* browser.delivered
      const waiting = yield* page.drainObserved.pipe(Effect.andThen(page.drainObserved), Effect.forkChild)
      yield* Effect.yieldNow
      yield* load(browser, 2)
      yield* browser.delivered
      yield* Deferred.succeed(gate, undefined)
      for (let i = 0; i < 20; i++) yield* Effect.yieldNow
      assert.deepStrictEqual(recorder.folded, ["1", "2"])
      assert.isDefined(waiting.pollUnsafe(), "the second wait must not wait forever")
    }).pipe(Effect.scoped))

  it.effect("waits in drainObserved until the fold has processed what was received", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const gate = yield* Deferred.make<void>()
      const { fold, recorder } = makeFold({ apply: () => Deferred.await(gate) })
      const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire, { fold })
      const page = yield* attach(browser, client, "S1")
      yield* load(browser, 1)
      yield* browser.delivered
      const drained = yield* page.drainObserved.pipe(Effect.forkChild)
      yield* Effect.yieldNow
      assert.isUndefined(drained.pollUnsafe())
      yield* Deferred.succeed(gate, undefined)
      yield* Fiber.join(drained)
      assert.deepStrictEqual(recorder.folded, ["1"])
    }))

  it.effect("routes frameless input after a nested attachment received on the parent session before the page's replies", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const original = makeFold().fold
      let addNested = () => {}
      const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire, {
        fold: (control) => {
          const fold = original(control)
          return {
            ...fold,
            apply: (session, method, params, received) => {
              const apply = fold.apply(session, method, params, received)
              if (
                method !== Target.attachedToTarget.method ||
                (params as Target.AttachedToTargetParams).sessionId !== "S3"
              ) return apply
              return Effect.gen(function*() {
                // The fold takes some turns of the scheduler; a reply must not reach its caller first
                for (let i = 0; i < 50; i++) yield* Effect.yieldNow
                addNested()
                yield* apply
              })
            }
          }
        }
      })
      const pageSession = yield* attach(browser, client, "S1")
      const parentSession = yield* attach(browser, client, "S2")
      yield* client.root.drainObserved
      const id = "page-1" as L1Target.NavigableId
      const pageTarget = { targetId: "T-S1", session: pageSession }
      const parentTarget = { targetId: "T-S2", session: parentSession }
      // A page whose initial sync is applied, as the input's page lookup waits for that
      const ready = yield* Deferred.make<void>()
      yield* Deferred.succeed(ready, undefined)
      const page = { id, target: pageTarget, ended: false, ready }
      const rootFrame = { page, owner: pageTarget, parent: undefined }
      const parentFrame = { page, owner: parentTarget, parent: rootFrame }
      const frames = new Map<string, unknown>([["T-S1", rootFrame], ["T-S2", parentFrame]])
      const buffer = yield* Kit.makeFactBuffer(() => Effect.void)
      const state = { ids: {}, buffer, pages: new Map([[id, page]]), frames, drags: new Map() } as unknown as CdpState
      addNested = () =>
        frames.set("T-S3", {
          page,
          parent: parentFrame,
          owner: { targetId: "T-S3", session: client.session("S3" as Protocol.SessionKey)! }
        })
      // A nested attachment is received on the parent OOPIF, not on the page session.
      yield* browser.receive({
        method: "Target.attachedToTarget",
        sessionId: "S2",
        params: {
          sessionId: "S3",
          targetInfo: { targetId: "T-S3", type: "iframe", title: "", url: "http://nested.test", attached: true },
          waitingForDebugger: false
        }
      })
      const input = yield* dispatchCdpInput(state, id, [{
        _tag: "Wheel",
        x: 150,
        y: 100,
        deltaX: 0,
        deltaY: 10,
        modifiers: { alt: false, control: false, meta: false, shift: false }
      }]).pipe(Effect.forkChild)
      const reply = (command: Awaited<Effect.Success<typeof browser.next>>) => {
        const child = command.sessionId === "S1" ? "T-S2" : "T-S3"
        const result = command.method === "DOM.getNodeForLocation" ?
          { backendNodeId: 1, frameId: command.sessionId === "S1" ? "T-S1" : "T-S2" }
          : command.method === "DOM.describeNode" ?
          {
            node: {
              nodeId: 1,
              backendNodeId: 1,
              nodeType: 1,
              nodeName: "IFRAME",
              localName: "iframe",
              nodeValue: "",
              frameId: child
            }
          }
          : command.method === "DOM.getBoxModel"
          ? {
            model: {
              content: [10, 10, 210, 10, 210, 210, 10, 210],
              padding: [],
              border: [10, 10, 210, 10, 210, 210, 10, 210],
              margin: [],
              width: 200,
              height: 200
            }
          }
          : {}
        return browser.receive({ id: command.id, sessionId: command.sessionId, result })
      }
      // The page's replies arrive after the nested attachment, so the input reads the frame tree only once that
      // attachment is folded, though it was received on another session
      let command = yield* browser.next
      while (command.method !== "Input.dispatchMouseEvent") {
        yield* reply(command)
        command = yield* browser.next
      }
      yield* reply(command)
      yield* Fiber.join(input)
      assert.strictEqual(command.sessionId, "S3", "the wheel must reach the nested frame, not its parent")
    }))

  it.effect("sends frameless input outside every frame box on the page's session with no hit test", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire, { fold: makeFold().fold })
      const pageSession = yield* attach(browser, client, "S1")
      const frameSession = yield* attach(browser, client, "S2")
      yield* client.root.drainObserved
      const id = "page-1" as L1Target.NavigableId
      const pageTarget = { targetId: "T-S1", session: pageSession }
      const frameTarget = { targetId: "T-S2", session: frameSession }
      const ready = yield* Deferred.make<void>()
      yield* Deferred.succeed(ready, undefined)
      const page = { id, target: pageTarget, ended: false, ready }
      const rootFrame: Record<string, unknown> = { page, owner: pageTarget, parent: undefined }
      const childFrame = { page, owner: frameTarget, parent: rootFrame }
      const realm = {
        id: "realm-1",
        ended: false,
        world: { _tag: "Isolated", name: "__strider_utility__" },
        contextId: 7,
        target: pageTarget
      }
      const document = { id: "document-1", frame: rootFrame, realms: new Set([realm]) }
      rootFrame.document = document
      const buffer = yield* Kit.makeFactBuffer(() => Effect.void)
      const state = {
        ids: {},
        buffer,
        pages: new Map([[id, page]]),
        frames: new Map<string, unknown>([["T-S1", rootFrame], ["T-S2", childFrame]]),
        documents: new Map([["document-1", document]]),
        realms: new Map([["realm-1", realm]]),
        heldButtons: new Map(),
        drags: new Map(),
        pendingDrag: new Map(),
        pressedOn: new Map(),
        pressedIn: new Map(),
        interceptingDrags: new Set(["page-1"]),
        navigables: new Map()
      } as unknown as CdpState
      const input = yield* dispatchCdpInput(state, id, [{
        _tag: "Wheel",
        x: 300,
        y: 300,
        deltaX: 0,
        deltaY: 10,
        modifiers: { alt: false, control: false, meta: false, shift: false }
      }]).pipe(Effect.forkChild)
      const methods: Array<string> = []
      let command = yield* browser.next
      while (true) {
        methods.push(`${command.sessionId} ${command.method}`)
        // The frame's element covers 10 to 210 on each axis; the point is outside it
        const result = command.method === "Runtime.evaluate"
          ? { result: { type: "object", value: [1, [10, 10, 210, 210]] } }
          : {}
        yield* browser.receive({ id: command.id, sessionId: command.sessionId, result })
        if (command.method === "Input.dispatchMouseEvent") break
        command = yield* browser.next
      }
      yield* Fiber.join(input)
      assert.deepStrictEqual(methods, ["S1 Runtime.evaluate", "S1 Input.dispatchMouseEvent"])
    }))

  it.effect("returns a command's result only after the fold has applied every event received before its reply", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const gate = yield* Deferred.make<void>()
      const { fold, recorder } = makeFold({ apply: () => Deferred.await(gate) })
      const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire, { fold })
      const page = yield* attach(browser, client, "S1")
      const fiber = yield* page.send(Page.enable()).pipe(Effect.forkChild)
      const sent = yield* browser.next
      yield* load(browser, 1)
      yield* browser.receive({ id: sent.id, result: {}, sessionId: "S1" })
      yield* browser.delivered
      // The event is still being folded, so the command it preceded on the wire must not have returned
      assert.isUndefined(fiber.pollUnsafe())
      yield* Deferred.succeed(gate, undefined)
      yield* Fiber.join(fiber)
      assert.deepStrictEqual(recorder.folded, ["1"])
    }))

  it.effect("returns a reply awaited as an earlier one returns, with events still to fold between them", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const gate = yield* Deferred.make<void>()
      const { fold, recorder } = makeFold({ apply: () => Deferred.await(gate) })
      const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire, { fold })
      const page = yield* attach(browser, client, "S1")
      const scope = yield* Effect.scope
      const first = yield* page.start(Page.enable(), scope)
      const second = yield* page.start(Page.setLifecycleEventsEnabled({ enabled: true }), scope)
      const sent = [yield* browser.next, yield* browser.next]
      const waiting = yield* first.pipe(Effect.andThen(second), Effect.forkChild)
      yield* load(browser, 1)
      yield* browser.receive({ id: sent[0]!.id, result: {}, sessionId: "S1" })
      yield* load(browser, 2)
      yield* browser.receive({ id: sent[1]!.id, result: {}, sessionId: "S1" })
      yield* browser.delivered
      yield* Deferred.succeed(gate, undefined)
      yield* page.drainObserved
      for (let i = 0; i < 20; i++) yield* Effect.yieldNow
      assert.deepStrictEqual(recorder.folded, ["1", "2"])
      assert.isDefined(waiting.pollUnsafe(), "the second reply must not wait forever")
    }).pipe(Effect.scoped))

  it.effect("bounds the wait for earlier events by the command timeout", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const gate = yield* Deferred.make<void>()
      const { fold } = makeFold({ apply: () => Deferred.await(gate) })
      const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire, {
        fold,
        replyClock: yield* Clock.Clock
      })
      const page = yield* attach(browser, client, "S1")
      const fiber = yield* page.send(Page.enable()).pipe(
        Protocol.withCommandTimeout("1 second"),
        Effect.forkChild
      )
      const sent = yield* browser.next
      yield* load(browser, 1)
      yield* TestClock.adjust("600 millis")
      yield* browser.receive({ id: sent.id, result: {}, sessionId: "S1" })
      yield* browser.delivered
      yield* TestClock.adjust("500 millis")
      const completed = fiber.pollUnsafe()
      yield* Deferred.succeed(gate, undefined)
      yield* Fiber.await(fiber)
      assert.isDefined(completed, "the command must stop waiting when its budget expires")
      assert(Exit.isFailure(completed!))
    }))

  it.effect("settles a late command whose handler the closed client never runs", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const clientScope = yield* Scope.make()
      const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire).pipe(Scope.provide(clientScope))
      const commandScope = yield* Scope.make()
      let open = 0
      yield* Effect.asVoid(
        client.root.start(Target.createTarget({ url: "about:blank" }), commandScope).pipe(
          Effect.provideService(ProtocolClient.LateCommands, {
            add: () => {
              open++
              return () => void open--
            }
          })
        )
      )
      const sent = yield* browser.next
      // The reply arrives, and nothing consumes it before the client closes
      yield* browser.receive({ id: sent.id, result: { targetId: "late-target" } })
      yield* browser.delivered
      yield* Scope.close(clientScope, Exit.void)
      yield* Scope.close(commandScope, Exit.void)
      for (let i = 0; i < 20; i++) yield* Effect.yieldNow
      assert.strictEqual(open, 0, "late commands left unsettled")
    }))

  it.effect("hands a resource reply that arrived to the late-reply handler when the wait for earlier events runs out", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const gate = yield* Deferred.make<void>()
      const { fold } = makeFold({ apply: () => Deferred.await(gate) })
      const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire, {
        fold,
        replyClock: yield* Clock.Clock
      })
      yield* attach(browser, client, "S1")
      const late = yield* Deferred.make<Protocol.LateReply>()
      const fiber = yield* client.root.send(Target.createTarget({ url: "about:blank" })).pipe(
        Protocol.withCommandTimeout("1 second"),
        Protocol.withLateReplyHandler((reply) => Deferred.succeed(late, reply).pipe(Effect.asVoid)),
        Effect.forkChild
      )
      const sent = yield* browser.next
      yield* load(browser, 1)
      yield* browser.receive({ id: sent.id, result: { targetId: "late-target" } })
      yield* browser.delivered
      yield* TestClock.adjust("2 seconds")
      const exit = yield* Fiber.await(fiber)
      assert.strictEqual(reasonOf(exit)._tag, "NoReply")
      const reply = yield* Deferred.await(late)
      assert.strictEqual(reply.method, "Target.createTarget")
      assert.deepStrictEqual(reply.result, { targetId: "late-target" })
      yield* Deferred.succeed(gate, undefined)
    }))

  it.effect("hands a staged resource reply to cleanup only once after its barrier times out", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const gate = yield* Deferred.make<void>()
      const { fold } = makeFold({ apply: () => Deferred.await(gate) })
      const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire, {
        fold,
        replyClock: yield* Clock.Clock
      })
      yield* attach(browser, client, "S1")
      const scope = yield* Scope.make()
      const calls: Array<Protocol.LateReply> = []
      const firstCleanup = yield* Deferred.make<void>()
      const reply = yield* client.root.start(Target.createTarget({ url: "about:blank" }), scope).pipe(
        Protocol.withCommandTimeout("1 second"),
        Protocol.withLateReplyHandler((late) =>
          Effect.andThen(
            Effect.sync(() => calls.push(late)),
            Deferred.succeed(firstCleanup, undefined)
          ).pipe(Effect.asVoid)
        )
      )
      const waiting = yield* reply.pipe(Effect.forkChild)
      const sent = yield* browser.next
      yield* load(browser, 1)
      yield* browser.receive({ id: sent.id, result: { targetId: "late-target" } })
      yield* browser.delivered
      yield* TestClock.adjust("2 seconds")
      assert.strictEqual(reasonOf(yield* Fiber.await(waiting))._tag, "NoReply")
      yield* Deferred.await(firstCleanup)
      yield* Scope.close(scope, Exit.void)
      yield* Effect.yieldNow
      yield* Deferred.succeed(gate, undefined)
      assert.strictEqual(calls.length, 1)
    }))

  it.effect("returns the receive sequence of a reply from sendSequenced", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire)
      const page = yield* attach(browser, client, "S1")
      const fiber = yield* page.sendSequenced(Page.enable()).pipe(Effect.forkChild)
      const sent = yield* browser.next
      yield* load(browser, 1)
      yield* browser.receive({ id: sent.id, result: {}, sessionId: "S1" })
      // Message 1 attached S1, message 2 was the event, message 3 the reply
      assert.strictEqual((yield* Fiber.join(fiber)).received, 3)
    }))

  it.effect("on an event that won't decode, resyncs and folds what arrived since the snapshot", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const snapshot = yield* Deferred.make<number>()
      const { fold, recorder } = makeFold({ resync: () => Deferred.await(snapshot) })
      const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire, { fold })
      const page = yield* attach(browser, client, "S1")
      const loaded = yield* page.subscribe(Page.loadEventFired, { buffer: { lossless: 10 } })
      yield* load(browser, "soon") // message 2: undecodable
      yield* load(browser, 3) //      message 3: covered by the snapshot
      yield* load(browser, 4) //      message 4: after it
      yield* browser.delivered
      assert.strictEqual(recorder.lost.length, 1)
      assert.deepInclude(recorder.lost[0], { _tag: "Undecodable", method: "Page.loadEventFired" })
      // Published while the model is unavailable, but not folded
      const published = yield* loaded.pipe(Stream.take(1), Stream.runCollect, Effect.exit)
      assert.strictEqual(reasonOf(published)._tag, "Decode")
      assert.deepStrictEqual(recorder.folded, [])
      yield* Deferred.succeed(snapshot, 3)
      yield* page.drainObserved
      assert.deepStrictEqual(recorder.folded, ["4"])
    }))

  it.effect("ends the session with modelUnavailable when it can't resync", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const { fold, recorder } = makeFold()
      const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire, { fold })
      const page = yield* attach(browser, client, "S1")
      yield* load(browser, "soon")
      assert.strictEqual((yield* page.ended).why, "modelUnavailable")
      assert.deepStrictEqual(recorder.ended, ["S1 modelUnavailable"])
      assert.strictEqual(reasonOf(yield* page.send(Page.enable()).pipe(Effect.exit))._tag, "SessionEnded")
    }))

  it.effect("discards a session's queued events when it falls too far behind, and resyncs", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const started = yield* Deferred.make<void>()
      const gate = yield* Deferred.make<void>()
      const { fold, recorder } = makeFold({
        apply: (params) =>
          params.timestamp === 1
            ? Effect.andThen(Deferred.succeed(started, undefined), Deferred.await(gate))
            : Effect.void,
        resync: () => Effect.succeed(5)
      })
      const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire, {
        fold,
        limits: { events: 2, bytes: 1024 * 1024 }
      })
      const page = yield* attach(browser, client, "S1")
      const lossless = yield* page.subscribe(Page.loadEventFired)
      const sliding = yield* page.subscribe(Page.loadEventFired, { buffer: { sliding: 10 } })
      // The fold is stuck on 1 (message 2) while 2, 3 and 4 queue up behind it; the third is one too many
      yield* load(browser, 1)
      yield* Deferred.await(started)
      for (const timestamp of [2, 3, 4]) yield* load(browser, timestamp)
      yield* browser.delivered
      yield* load(browser, 6) // message 6, after the snapshot
      yield* browser.delivered
      yield* Deferred.succeed(gate, undefined)
      yield* page.drainObserved
      assert.strictEqual(recorder.lost.length, 1)
      assert.deepInclude(recorder.lost[0], { _tag: "Overloaded", events: 3 })
      assert.deepStrictEqual(recorder.folded, ["1", "6"])
      const kept = yield* sliding.pipe(
        Stream.take(3),
        Stream.map((event) => Protocol.isGap(event) ? `${event.dropped} dropped` : event.timestamp),
        Stream.runCollect
      )
      assert.deepStrictEqual(kept, [1, "3 dropped", 6])
      const first = yield* Stream.runHead(lossless)
      assert(first._tag === "Some" && first.value.timestamp === 1)
      assert.strictEqual(reasonOf(yield* lossless.pipe(Stream.runDrain, Effect.exit))._tag, "EventOverflow")
    }))

  it.effect("ends the connection when the fold fails", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const { fold } = makeFold({ apply: () => Effect.die("a bug in the fold") })
      const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire, { fold })
      const page = yield* attach(browser, client, "S1")
      yield* load(browser, 1)
      const closed = yield* client.closed
      assert.strictEqual(closed.initiator, "local")
      assert.include(closed.description, "a bug in the fold")
      assert.strictEqual((yield* page.ended).why, "connectionLost")
      assert.strictEqual(
        reasonOf(yield* client.root.send(Page.enable()).pipe(Effect.exit))._tag,
        "SessionEnded"
      )
    }))

  it.effect("tells the fold of every session's end, in order, when the connection is lost", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const { fold, recorder } = makeFold()
      const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire, { fold })
      const page = yield* attach(browser, client, "S1")
      yield* load(browser, 1)
      yield* browser.delivered
      yield* browser.lose("The browser exited with code 0")
      yield* page.ended
      yield* client.root.ended
      assert.deepStrictEqual(recorder.folded, ["1"])
      assert.sameMembers(recorder.ended, ["browser connectionLost", "S1 connectionLost"])
    }))

  it.effect("quotes what ended the connection in the end of a command still waiting, and of a later one", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire)
      const page = yield* attach(browser, client, "S1")
      const fiber = yield* page.send(Page.enable()).pipe(Effect.forkChild)
      yield* browser.next
      yield* browser.lose("The WebSocket closed with code 4123: Oh my!")
      const pending = reasonOf(yield* Fiber.await(fiber))
      assert.deepInclude(pending, {
        _tag: "SessionEnded",
        why: "connectionLost",
        description: "The WebSocket closed with code 4123: Oh my!"
      })
      assert.strictEqual(
        pending.message,
        "The session ended: connectionLost: The WebSocket closed with code 4123: Oh my!"
      )
      assert.strictEqual((yield* page.ended).description, "The WebSocket closed with code 4123: Oh my!")
      const later = reasonOf(yield* client.root.send(Page.enable()).pipe(Effect.exit))
      assert.include(later.message, "The WebSocket closed with code 4123: Oh my!")
    }))

  it.effect("checks only what needs no transformation under trust", () =>
    Effect.sync(() => {
      assert.isTrue(ProtocolClient.checksOnly(Page.LoadEventFiredParams.ast))
      assert.isTrue(ProtocolClient.checksOnly(Page.FrameNavigatedParams.ast))
      assert.isFalse(ProtocolClient.checksOnly(Protocol.Gap.ast))
    }))

  it.effect("finds every value a release pointer names", () =>
    Effect.sync(() => {
      const result = { result: [{ value: { objectId: "A" } }, { get: { objectId: "B" } }, {}] }
      assert.deepStrictEqual(ProtocolClient.valuesAt(result, "/result/*/value/objectId"), ["A"])
      assert.deepStrictEqual(ProtocolClient.valuesAt(result, "/result/*/get/objectId"), ["B"])
      assert.deepStrictEqual(ProtocolClient.valuesAt({ targetId: "T" }, "/targetId"), ["T"])
      assert.deepStrictEqual(ProtocolClient.valuesAt({}, "/exceptionDetails/exception/objectId"), [])
      // Code generation validates pointers with their JSON-pointer escapes decoded, so they must be followed the same way
      assert.deepStrictEqual(ProtocolClient.valuesAt({ "a/b": { "c~d": "E" } }, "/a~1b/c~0d"), ["E"])
      assert.strictEqual(Ingestion.utf8Length("aé😀"), 1 + 2 + 4)
    }))
})

describe("Wire.decode", () => {
  const wires = { cdp: CdpWire.wire, bidi: BidiWire.wire, webkit: WebKitWire.wire }
  const fromTarget = (message: string) =>
    JSON.stringify({ pageProxyId: "5", method: "Target.dispatchMessageFromTarget", params: { targetId: "t", message } })

  it("fails, without throwing, on a message that isn't a JSON object, on every wire", () => {
    for (const [name, wire] of Object.entries(wires)) {
      for (const message of ["{", "[]", "1", "null"]) {
        assert(Result.isFailure(wire.decode(message)), `${name} decodes ${message}`)
      }
    }
  })

  it("fails on an envelope that is neither a reply nor an event, saying why", () => {
    assert.deepStrictEqual(
      CdpWire.wire.decode("{\"id\":1,\"error\":\"nope\"}"),
      Result.fail("reply 1 has a malformed error")
    )
    assert.deepStrictEqual(BidiWire.wire.decode("{\"type\":\"other\"}"), Result.fail("an envelope of type other"))
    assert(Result.isFailure(WebKitWire.wire.decode(fromTarget("{"))))
  })

  it("unwraps a WebKit target's event to its session", () => {
    const decoded = WebKitWire.wire.decode(
      fromTarget(JSON.stringify({ method: "Page.loadEventFired", params: { timestamp: 1 } }))
    )
    assert.deepStrictEqual(
      decoded,
      Result.succeed<ProtocolClient.Incoming>({
        _tag: "Event",
        key: WebKitWire.targetKey("5", "t"),
        method: "Page.loadEventFired",
        params: { timestamp: 1 }
      })
    )
  })

  it("routes a WebKit worker that a worker started through its starter, both ways", () => {
    const target = WebKitWire.route(WebKitWire.targetKey("5", "t"))
    const outer = WebKitWire.workerKey(target, "w1")!
    const nested = WebKitWire.workerKey(WebKitWire.route(outer), "w2")!
    const fromWorker = (workerId: string, message: string) =>
      JSON.stringify({ method: "Worker.dispatchMessageFromWorker", params: { workerId, message } })
    assert.deepStrictEqual(
      WebKitWire.wire.decode(
        fromTarget(fromWorker("w1", fromWorker("w2", JSON.stringify({ method: "Console.messageAdded", params: {} }))))
      ),
      Result.succeed<ProtocolClient.Incoming>({
        _tag: "Event",
        key: nested,
        method: "Console.messageAdded",
        params: {}
      })
    )
    const toTarget = JSON.parse(WebKitWire.wire.encode(3, "Runtime.enable", {}, nested))
    assert.deepStrictEqual([toTarget.pageProxyId, toTarget.method], ["5", "Target.sendMessageToTarget"])
    const toOuter = JSON.parse(toTarget.params.message)
    assert.deepStrictEqual([toOuter.method, toOuter.params.workerId], ["Worker.sendMessageToWorker", "w1"])
    const toNested = JSON.parse(toOuter.params.message)
    assert.deepStrictEqual([toNested.method, toNested.params.workerId], ["Worker.sendMessageToWorker", "w2"])
    assert.deepStrictEqual(JSON.parse(toNested.params.message), { id: 3, method: "Runtime.enable", params: {} })
  })
})

describe("BiDi errors", () => {
  const bidi = (method: string, code: string, message: string) =>
    new Protocol.ProtocolError({ reason: ProtocolClient.classify(BidiWire.errors, method, { code, message }) })

  it("classifies Firefox's refusal of a too-wide or too-tall capture as a refused argument, with its message", () => {
    for (const dimension of ["height", "width"]) {
      const message = `70000 exceeds the maximum allowed screenshot ${dimension} of 65535 pixels`
      const error = bidi("browsingContext.captureScreenshot", "unsupported operation", message)
      assert.deepInclude(error.reason, {
        _tag: "Rejected",
        method: "browsingContext.captureScreenshot",
        reason: "InvalidArgument",
        code: "unsupported operation",
        description: message
      })
      assert.deepStrictEqual(Adapter.protocolError(error).reason, { _tag: "Protocol", error })
    }
  })

  it("gives an unsupported command's hint as the browser's description, where it gave one", () => {
    const message = "Argument \"ignoreCache\" is not supported yet."
    const error = bidi("browsingContext.reload", "unsupported operation", message)
    assert.deepStrictEqual(Adapter.protocolError(error).reason, {
      _tag: "Unsupported",
      capability: "browsingContext.reload",
      hint: message
    })
    assert.deepStrictEqual(Adapter.protocolError(bidi("Nope.nothing", "unknown command", "")).reason, {
      _tag: "Unsupported",
      capability: "Nope.nothing",
      hint: "This browser doesn't implement it"
    })
  })
})

it.effect("publishes scoped-out events to explicit protocol subscribers without folding them", () =>
  Effect.gen(function*() {
    const browser = yield* makeBrowser
    const model = makeFold()
    const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire, {
      fold: (control) => ({
        ...model.fold(control),
        eventScopes: new Map([[Page.loadEventFired.method, () => false]])
      })
    })
    const page = yield* attach(browser, client, "S1")
    const loaded = yield* page.subscribe(Page.loadEventFired)
    yield* load(browser, 7)
    const event = yield* Stream.runHead(loaded)
    assert(event._tag === "Some")
    assert.strictEqual(event.value.timestamp, 7)
    assert.deepStrictEqual(model.recorder.folded, [])
    assert.deepStrictEqual(model.recorder.lost, [])
  }).pipe(Effect.scoped))

describe("FoldControl.failPending", () => {
  it.effect("fails pending commands with SessionEnded without ending the session, and ignores late replies", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      let control!: ProtocolClient.FoldControl
      const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire, {
        fold: (value) => {
          control = value
          return {
            events: new Map(),
            apply: () => Effect.void,
            lost: () => Effect.void,
            ended: () => Effect.void
          }
        }
      })
      const parent = yield* attach(browser, client, "S1")
      // Child session under S1 must remain unaffected by failPending on S1
      yield* browser.receive({
        sessionId: "S1",
        method: "Target.attachedToTarget",
        params: {
          sessionId: "S2",
          targetInfo: { targetId: "T-S2", type: "worker", title: "", url: "", attached: true },
          waitingForDebugger: false
        }
      })
      yield* browser.delivered
      const child = client.session("S2" as Protocol.SessionKey)!
      assert.isDefined(child)
      const pendingParent = yield* Page.enable().pipe(Protocol.on(parent), Effect.exit, Effect.forkChild)
      const first = yield* browser.next
      const pendingChild = yield* Page.enable().pipe(Protocol.on(child), Effect.exit, Effect.forkChild)
      const childCommand = yield* browser.next
      control.failPending(parent, "crashed")
      const failed = yield* Fiber.join(pendingParent)
      assert(Exit.isFailure(failed))
      const err = Cause.squash(failed.cause) as Protocol.ProtocolError
      assert.strictEqual(err.reason._tag, "SessionEnded")
      if (err.reason._tag === "SessionEnded") assert.strictEqual(err.reason.why, "crashed")
      // Late reply to the non-resource command is ignored
      yield* browser.receive({ id: first.id, sessionId: "S1", result: {} })
      yield* browser.delivered
      // Session remains open and answers subsequent commands
      assert.strictEqual(client.session("S1" as Protocol.SessionKey), parent)
      const next = yield* Page.enable().pipe(Protocol.on(parent), Effect.forkChild)
      const second = yield* browser.next
      yield* browser.receive({ id: second.id, sessionId: "S1", result: {} })
      yield* Fiber.join(next)
      // Child command was not failed by parent's failPending
      yield* browser.receive({ id: childCommand.id, sessionId: "S2", result: {} })
      const childExit = yield* Fiber.join(pendingChild)
      assert(Exit.isSuccess(childExit))
    }).pipe(Effect.scoped))

  it.effect("preserves createsResource late-reply handler once across failPending and cleans up on detach", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      let control!: ProtocolClient.FoldControl
      const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire, {
        fold: (value) => {
          control = value
          return {
            events: new Map(),
            apply: () => Effect.void,
            lost: () => Effect.void,
            ended: () => Effect.void
          }
        }
      })
      const session = yield* attach(browser, client, "S1")
      const lateReplies: Array<Protocol.LateReply> = []
      const handler = (reply: Protocol.LateReply) =>
        Effect.sync(() => {
          lateReplies.push(reply)
        }).pipe(Effect.andThen(reply.release))
      // Started command whose scope closes after the late reply arrives must invoke the late handler only once
      const startScope = yield* Scope.make()
      const replyEffect = yield* session.start(
        Page.addScriptToEvaluateOnNewDocument({ source: "window.__a = 1" }),
        startScope
      ).pipe(Effect.provideService(Protocol.CurrentLateReplyHandler, handler))
      const first = yield* browser.next
      const waiting = yield* replyEffect.pipe(Effect.exit, Effect.forkChild)
      yield* Effect.yieldNow
      control.failPending(session, "crashed")
      const exit = yield* Fiber.join(waiting)
      assert(Exit.isFailure(exit))
      // Late browser reply arrives on the still-open session -> late handler runs and releases the script
      yield* browser.receive({ id: first.id, sessionId: "S1", result: { identifier: "script-1" } })
      const releaseCommand = yield* browser.next
      assert.strictEqual(releaseCommand.method, "Page.removeScriptToEvaluateOnNewDocument")
      assert.deepStrictEqual(releaseCommand.params, { identifier: "script-1" })
      yield* browser.receive({ id: releaseCommand.id, sessionId: "S1", result: {} })
      // Closing startScope afterward must not invoke the late handler a second time
      yield* Scope.close(startScope, Exit.void)
      yield* Effect.yieldNow
      assert.lengthOf(lateReplies, 1)
      // A second createsResource command failed by failPending whose session ends before a late reply arrives is dropped
      const pending2 = yield* Page.addScriptToEvaluateOnNewDocument({ source: "window.__b = 2" }).pipe(
        Protocol.on(session),
        Effect.provideService(Protocol.CurrentLateReplyHandler, handler),
        Effect.exit,
        Effect.forkChild
      )
      const second = yield* browser.next
      control.failPending(session, "crashed")
      assert(Exit.isFailure(yield* Fiber.join(pending2)))
      control.end(session, "detached")
      yield* browser.receive({ id: second.id, sessionId: "S1", result: { identifier: "script-2" } })
      yield* browser.delivered
      yield* Effect.yieldNow
      assert.lengthOf(lateReplies, 1)
    }).pipe(Effect.scoped))
})

describe("BiDi cleanup of several items", () => {
  // Preload scripts are removed last to first, so what's left is the start of their order
  const scripts = Array.from({ length: 20 }, (_, index) => `P${20 - index}` as Script.PreloadScript)
  const removeAll = Effect.gen(function*() {
    const browser = yield* makeBrowser
    const client = yield* ProtocolClient.make(browser.transport, BidiWire.wire, { replyClock: yield* Clock.Clock })
    const removing = yield* Cleanup.boundedEach(
      scripts,
      (script) => client.root.send(Script.removePreloadScript({ script }))
    ).pipe(
      Effect.provideService(BrowserClock.CurrentClock, BrowserClock.fromClock(yield* Clock.Clock)),
      Effect.forkChild({ startImmediately: true })
    )
    return { browser, removing }
  })

  it.effect("sends each command once the one before it is answered, in the items' order", () =>
    Effect.gen(function*() {
      const { browser, removing } = yield* removeAll
      for (const script of scripts) {
        const command = yield* browser.next
        assert.strictEqual(command.params?.script, script)
        const next = yield* browser.next.pipe(Effect.forkChild({ startImmediately: true }))
        for (let i = 0; i < 20; i++) yield* Effect.yieldNow
        assert.isUndefined(next.pollUnsafe(), `sent before ${script} was answered`)
        yield* Fiber.interrupt(next)
        yield* browser.receive({ type: "success", id: command.id, result: {} })
      }
      assert.isTrue((yield* Fiber.join(removing)).every(Exit.isSuccess))
    }).pipe(Effect.scoped))

  it.effect("sends every command still waiting its turn once 40 ms have passed unanswered", () =>
    Effect.gen(function*() {
      const { browser, removing } = yield* removeAll
      const first = yield* browser.next
      const second = yield* browser.next.pipe(Effect.forkChild({ startImmediately: true }))
      yield* TestClock.adjust("39 millis")
      assert.isUndefined(second.pollUnsafe(), "sent before the turns ran out")
      yield* TestClock.adjust("1 millis")
      const rest = [yield* Fiber.join(second), ...yield* Effect.forEach(scripts.slice(2), () => browser.next)]
      assert.deepStrictEqual([first, ...rest].map((command) => command.params?.script), scripts)
      yield* TestClock.adjust("5 seconds")
      assert.isTrue((yield* Fiber.join(removing)).every(Exit.isFailure))
    }).pipe(Effect.scoped))
})
