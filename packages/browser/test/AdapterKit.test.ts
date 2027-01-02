/**
 * The adapter kit: what every adapter does the same way. An id a connection minted that ended is `Gone`, one it
 * didn't `Foreign`; facts reach the sink in order, a pending realm's after it; what waits on the model is woken by
 * the flush that satisfies it; commands the fold can't wait for die with the connection; a navigation that never
 * started can't race the event that announces it; and nothing is sent or returned for what didn't resolve.
 */
import { assert, describe, it } from "@effect/vitest"
import { Protocol } from "@usestrider/browser/protocol"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Base64 from "effect/encoding/Base64"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import * as Ref from "effect/Ref"
import * as Scheduler from "effect/Scheduler"
import * as Scope from "effect/Scope"
import * as TestClock from "effect/testing/TestClock"
import { vi } from "vitest"
import * as CdpBrowser from "../src/cdp/Browser.ts"
import * as Network from "../src/cdp/Network.ts"
import * as Page from "../src/cdp/Page.ts"
import type * as Adapter from "../src/internal/adapter.ts"
import * as Kit from "../src/internal/adapterKit.ts"
import * as CdpWire from "../src/internal/cdpWire.ts"
import * as Declarations from "../src/internal/declarations.ts"
import * as Operation from "../src/internal/operation.ts"
import * as ProtocolClient from "../src/internal/protocolClient.ts"
import * as Target from "../src/Target.ts"
import { makeBrowser } from "./utils/FakeBrowser.ts"
import { withProtocolScheduler } from "./utils/ProtocolScheduler.ts"

/** A client's control whose `run` runs `before` first, as events received ahead of it would be folded. */
const control = (before: () => void = () => {}): ProtocolClient.FoldControl => ({
  sync: () => {},
  settled: () => Effect.void,
  pendingClear: () => undefined,
  session: () => undefined,
  received: () => undefined,
  end: () => {},
  failPending: () => {},
  run: (effect) =>
    Effect.suspend(() => {
      before()
      return effect
    })
})

/** A fact buffer whose sink keeps what it was given. */
const recording = Effect.fnUntraced(function*(before?: () => void) {
  const facts: Array<Adapter.Fact> = []
  const buffer = yield* Kit.makeFactBuffer((fact) => Effect.sync(() => void facts.push(fact)))
  buffer.connect(control(before))
  return { buffer, facts }
})

const reasonOf = (error: Adapter.AdapterError) => error.reason._tag

describe("AdapterKit", () => {
  describe("ids", () => {
    it("knows what its connection minted, and not another's, across interleaved connections", () => {
      const ours = Kit.makeIds()
      const theirs = Kit.makeIds()
      const first = ours.navigable()
      const other = theirs.navigable()
      const second = ours.navigable()
      const request = ours.request()
      assert.isTrue(ours.owns(first))
      assert.isTrue(ours.owns(second))
      assert.isFalse(ours.owns(other))
      assert.isTrue(theirs.owns(other))
      assert.isTrue(ours.owns(ours.hop(request, 2)))
      assert.isFalse(theirs.owns(ours.hop(request, 0)))
      assert.isFalse(ours.owns("not an id"))
    })

    it.effect("fails an ended id this connection minted as Gone, and another connection's as Foreign", () =>
      Effect.gen(function*() {
        const ours = Kit.makeIds()
        const theirs = Kit.makeIds()
        const ended = ours.document()
        const table = new Map<Target.DocumentId, string>()
        const gone = () => Kit.gone({ _tag: "Document", id: ended }, new Target.DocumentReplaced({}))
        const own = yield* Kit.lookup(ours, table, ended, gone).pipe(Effect.flip)
        assert.strictEqual(reasonOf(own), "Gone")
        const foreign = yield* Kit.lookup(ours, table, theirs.document(), gone).pipe(Effect.flip)
        assert.strictEqual(reasonOf(foreign), "Foreign")
        // L1 maps a Gone to the target's end; only a Foreign is a defect
        assert.strictEqual(Operation.fromAdapter(own, "op" as never, "cdp")._tag, "Gone")
        assert.throws(() => Operation.fromAdapter(foreign, "op" as never, "cdp"))
      }))

    it.effect("fails an entry that is still in its table but has ended as Gone", () =>
      Effect.gen(function*() {
        const ids = Kit.makeIds()
        const page = ids.navigable()
        const table = new Map([[page, { ended: true }]])
        const error = yield* Kit.lookup(
          ids,
          table,
          page,
          () => Kit.gone({ _tag: "Page", id: page }, new Target.PageClosed({ by: "command" })),
          (entry) => !entry.ended
        ).pipe(Effect.flip)
        assert.strictEqual(reasonOf(error), "Gone")
      }))

    it("gives an ended obligation, download or hop the reason of its kind, and any other target none seen", () => {
      const reasonTag = (target: Target.Description) => {
        const error = Kit.ended(target)
        assert.strictEqual(error.reason._tag, "Gone")
        return error.reason._tag === "Gone" ? error.reason.reason._tag : undefined
      }
      assert.strictEqual(reasonTag({ _tag: "Obligation", id: "o" }), "ObligationEnded")
      assert.strictEqual(reasonTag({ _tag: "Download", id: "d" }), "DownloadEnded")
      assert.strictEqual(reasonTag({ _tag: "Hop", id: "h" }), "HopEnded")
      assert.strictEqual(reasonTag({ _tag: "Browser" }), "Vanished")
    })
  })

  describe("facts", () => {
    it.effect("delivers facts at the flush, a pending realm's after the realm, and none for one never announced", () =>
      Effect.gen(function*() {
        const { buffer, facts } = yield* recording()
        const ids = Kit.makeIds()
        const realm: Kit.RealmNode = { id: ids.realm(), ended: false, pending: true, held: [] }
        const logged: Adapter.Fact = { _tag: "PageReady", page: ids.navigable() }
        buffer.emitFrom(realm, logged)
        yield* buffer.flush
        assert.deepStrictEqual(facts, [])
        const added: Adapter.Fact = { _tag: "RealmDocumentAdded", realm: realm.id, document: ids.document() }
        buffer.announce(realm, added)
        yield* buffer.flush
        assert.deepStrictEqual(facts, [added, logged])
        // Created and ended before its document committed: it never reached the model
        const unannounced: Kit.RealmNode = { id: ids.realm(), ended: false, pending: true, held: [] }
        buffer.emitFrom(unannounced, logged)
        let removed = 0
        Kit.removeRealm(buffer, unannounced, new Target.RealmDestroyed({}), () => removed++)
        Kit.removeRealm(buffer, unannounced, new Target.RealmDestroyed({}), () => removed++)
        yield* buffer.flush
        assert.strictEqual(removed, 1)
        assert.strictEqual(facts.length, 2)
      }))

    it.effect("delivers what a hold's release emits in the place it took, before the facts held behind it", () =>
      Effect.gen(function*() {
        const { buffer, facts } = yield* recording()
        const ids = Kit.makeIds()
        const fact = (): Adapter.Fact => ({ _tag: "PageReady", page: ids.navigable() })
        const [before, first, after, inner, last] = [fact(), fact(), fact(), fact(), fact()]
        buffer.emit(before)
        const release = buffer.hold()
        buffer.emit(after)
        const nested = buffer.hold()
        buffer.emit(last)
        yield* buffer.flush
        assert.deepStrictEqual(facts, [before])
        nested(() => buffer.emit(inner))
        yield* buffer.flush
        assert.deepStrictEqual(facts, [before])
        release(() => buffer.emit(first))
        // A second release changes nothing
        release(() => buffer.emit(fact()))
        yield* buffer.flush
        assert.deepStrictEqual(facts, [before, first, after, inner, last])
      }))

    it.effect("starts what waits for delivery once the facts before it are delivered, past an unfilled hold", () =>
      Effect.gen(function*() {
        const seen: Array<string> = []
        const buffer = yield* Kit.makeFactBuffer((fact) => Effect.sync(() => void seen.push(fact._tag)))
        const note = (name: string) => Effect.sync(() => void seen.push(name))
        buffer.afterDelivery(note("unheld"))
        const release = buffer.hold()
        buffer.emit({ _tag: "PageReady", page: Kit.makeIds().navigable() })
        buffer.afterDelivery(note("held"))
        buffer.later(note("later"))
        yield* buffer.flush
        yield* Effect.yieldNow
        assert.deepStrictEqual(seen, ["later", "unheld"])
        release(() => {})
        yield* buffer.flush
        yield* Effect.yieldNow
        assert.deepStrictEqual(seen, ["later", "unheld", "PageReady", "held"])
      }).pipe(Effect.scoped))

    it.effect("runs onDelivered synchronously right after preceding facts, honoring hold() and before later facts", () =>
      Effect.gen(function*() {
        const seen: Array<string> = []
        const buffer = yield* Kit.makeFactBuffer((fact) =>
          Effect.sync(() => void seen.push(fact._tag === "PageReady" ? `ready:${fact.page}` : fact._tag))
        )
        const ids = Kit.makeIds()
        const first = ids.navigable()
        const second = ids.navigable()
        const held = ids.navigable()
        buffer.emit({ _tag: "PageReady", page: first })
        buffer.onDelivered(() => void seen.push("after-first"))
        const release = buffer.hold()
        buffer.emit({ _tag: "PageReady", page: second })
        buffer.onDelivered(() => void seen.push("after-second"))
        buffer.emit({ _tag: "PageInitializationFailed", page: second, description: "later" })
        yield* buffer.flush
        assert.deepStrictEqual(seen, [`ready:${first}`, "after-first"])
        release(() => {
          buffer.emit({ _tag: "PageReady", page: held })
          buffer.onDelivered(() => void seen.push("after-held"))
        })
        yield* buffer.flush
        assert.deepStrictEqual(seen, [
          `ready:${first}`,
          "after-first",
          `ready:${held}`,
          "after-held",
          `ready:${second}`,
          "after-second",
          "PageInitializationFailed"
        ])
      }).pipe(Effect.scoped))

    it.effect("waits for facts still being delivered by an earlier flush", () =>
      Effect.gen(function*() {
        const entered = yield* Deferred.make<void>()
        const resume = yield* Deferred.make<void>()
        const seen: Array<string> = []
        const buffer = yield* Kit.makeFactBuffer((fact) =>
          Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(resume)),
            Effect.andThen(Effect.sync(() => void seen.push(fact._tag)))
          )
        )
        buffer.emit({ _tag: "PageReady", page: Kit.makeIds().navigable() })
        const first = yield* Effect.forkChild(buffer.flush)
        yield* Deferred.await(entered)
        buffer.afterDelivery(Effect.sync(() => void seen.push("afterDelivery")))
        const second = yield* Effect.forkChild(buffer.flush, { startImmediately: true })
        yield* Effect.yieldNow
        yield* Deferred.succeed(resume, undefined)
        yield* Fiber.join(first)
        yield* Fiber.join(second)
        yield* Effect.yieldNow
        assert.deepStrictEqual(seen, ["PageReady", "afterDelivery"])
      }).pipe(Effect.scoped))

    it.effect("delivers every fact it took when its flush is interrupted, before what waits on them", () =>
      Effect.gen(function*() {
        const entered = yield* Deferred.make<void>()
        const resume = yield* Deferred.make<void>()
        const seen: Array<string> = []
        const buffer = yield* Kit.makeFactBuffer((fact) =>
          Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(resume)),
            Effect.andThen(Effect.sync(() => void seen.push(fact._tag)))
          )
        )
        const page = Kit.makeIds().navigable()
        buffer.emit({ _tag: "PageReady", page })
        buffer.emit({ _tag: "PageInitializationFailed", page, description: "second" })
        buffer.afterDelivery(Effect.sync(() => void seen.push("afterDelivery")))
        const first = yield* Effect.forkChild(buffer.flush)
        yield* Deferred.await(entered)
        const interrupted = yield* Effect.forkChild(Fiber.interrupt(first), { startImmediately: true })
        const second = yield* Effect.forkChild(buffer.flush, { startImmediately: true })
        yield* Effect.yieldNow
        yield* Deferred.succeed(resume, undefined)
        yield* Fiber.join(interrupted)
        yield* Fiber.join(second)
        yield* Effect.yieldNow
        assert.deepStrictEqual(seen, ["PageReady", "PageInitializationFailed", "afterDelivery"])
      }).pipe(Effect.scoped))

    it.effect("keeps the next flush usable when interrupted while acquiring the delivery permit", () =>
      Effect.gen(function*() {
        const seen: Array<string> = []
        const buffer = yield* Kit.makeFactBuffer((fact) => Effect.sync(() => void seen.push(fact._tag)))
        // Yield just after the semaphore takes the permit, before the flush enters its delivery.
        const first = yield* Effect.forkChild(
          buffer.flush.pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 6)),
          {
            startImmediately: true
          }
        )
        assert.isUndefined(first.pollUnsafe())
        yield* Fiber.interrupt(first)

        buffer.emit({ _tag: "PageReady", page: Kit.makeIds().navigable() })
        const next = yield* Effect.forkChild(buffer.flush.pipe(Effect.timeoutOption("1 second")), {
          startImmediately: true
        })
        yield* TestClock.adjust("1 second")
        assert.deepStrictEqual(yield* Fiber.join(next), Option.some(undefined))
        assert.deepStrictEqual(seen, ["PageReady"])
      }))

    it.effect("honors a caller's deadline while its flush waits for another delivery", () =>
      Effect.gen(function*() {
        const entered = yield* Deferred.make<void>()
        const resume = yield* Deferred.make<void>()
        const buffer = yield* Kit.makeFactBuffer(() =>
          Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(resume)))
        )
        buffer.emit({ _tag: "PageReady", page: Kit.makeIds().navigable() })
        const first = yield* Effect.forkChild(buffer.flush)
        yield* Deferred.await(entered)
        const waiting = yield* Effect.forkChild(buffer.flush.pipe(Effect.timeoutOption("1 second")), {
          startImmediately: true
        })
        yield* TestClock.adjust("1 second")
        const atDeadline = waiting.pollUnsafe()
        yield* Deferred.succeed(resume, undefined)
        yield* Fiber.join(first)
        yield* Fiber.join(waiting)
        assert.deepStrictEqual(atDeadline, Exit.succeed(Option.none()))
      }))

    it.effect("wakes a wait after the flush that satisfies it, with what it found", () =>
      Effect.gen(function*() {
        const { buffer, facts } = yield* recording()
        let found: string | undefined
        const waiting = yield* Effect.forkChild(buffer.waitFor(() => found))
        yield* buffer.flush
        assert.isUndefined(waiting.pollUnsafe())
        found = "R1"
        buffer.emit({ _tag: "PageReady", page: "N1" as Target.NavigableId })
        yield* buffer.flush
        assert.strictEqual(yield* Fiber.join(waiting), "R1")
        // The fact that satisfied it was delivered first
        assert.strictEqual(facts.length, 1)
      }))

    it.effect("starts what the fold can't wait for after its flush, and interrupts it when the connection ends", () =>
      Effect.gen(function*() {
        const scope = yield* Scope.make()
        const facts: Array<Adapter.Fact> = []
        const buffer = yield* Kit.makeFactBuffer((fact) => Effect.sync(() => void facts.push(fact))).pipe(
          Scope.provide(scope)
        )
        const started = yield* Ref.make(0)
        const interrupted = yield* Deferred.make<void>()
        buffer.later(
          Ref.update(started, (n) => n + 1).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined))
          )
        )
        // A failure is ignored
        buffer.later(Effect.fail("refused"))
        yield* Effect.yieldNow
        assert.strictEqual(yield* Ref.get(started), 0)
        yield* buffer.flush
        yield* Effect.yieldNow
        assert.strictEqual(yield* Ref.get(started), 1)
        yield* Scope.close(scope, Exit.void)
        yield* Deferred.await(interrupted)
      }))

    it.effect("returns at once from delivered when nothing is held or in flight", () =>
      Effect.gen(function*() {
        const { buffer } = yield* recording()
        assert.isFalse(buffer.hasPending())
        yield* buffer.delivered
        assert.isFalse(buffer.hasPending())
      }).pipe(Effect.scoped))

    it.effect("waits in delivered across an unfilled hold without waiting for a hold added after it", () =>
      Effect.gen(function*() {
        const { buffer, facts } = yield* recording()
        const ids = Kit.makeIds()
        const fact = (): Adapter.Fact => ({ _tag: "PageReady", page: ids.navigable() })
        const [first, afterFirst, afterSecond] = [fact(), fact(), fact()]
        const releaseFirst = buffer.hold()
        buffer.emit(afterFirst)
        assert.isTrue(buffer.hasPending())

        const waiting = yield* Effect.forkChild(buffer.delivered, { startImmediately: true })
        yield* buffer.flush
        assert.isUndefined(waiting.pollUnsafe())

        const releaseSecond = buffer.hold()
        buffer.emit(afterSecond)

        releaseFirst(() => buffer.emit(first))
        yield* buffer.flush
        yield* Fiber.join(waiting)
        assert.deepStrictEqual(facts, [first, afterFirst])
        assert.isTrue(buffer.hasPending())

        releaseSecond(() => {})
        yield* buffer.flush
        assert.deepStrictEqual(facts, [first, afterFirst, afterSecond])
        assert.isFalse(buffer.hasPending())
      }).pipe(Effect.scoped))

    it.effect("waits in delivered while an earlier flush is still delivering to an async sink", () =>
      Effect.gen(function*() {
        const entered = yield* Deferred.make<void>()
        const resume = yield* Deferred.make<void>()
        const seen: Array<string> = []
        const buffer = yield* Kit.makeFactBuffer((fact) =>
          Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(resume)),
            Effect.andThen(Effect.sync(() => void seen.push(fact._tag)))
          )
        )
        buffer.emit({ _tag: "PageReady", page: Kit.makeIds().navigable() })
        const flushing = yield* Effect.forkChild(buffer.flush)
        yield* Deferred.await(entered)
        assert.isTrue(buffer.hasPending())

        const waiting = yield* Effect.forkChild(buffer.delivered, { startImmediately: true })
        yield* Effect.yieldNow
        assert.isUndefined(waiting.pollUnsafe())

        yield* Deferred.succeed(resume, undefined)
        yield* Fiber.join(waiting)
        assert.deepStrictEqual(seen, ["PageReady"])
        yield* Fiber.join(flushing)
        assert.isFalse(buffer.hasPending())
      }).pipe(Effect.scoped))

    it.effect("completes delivery of earlier facts while the sink is busy with a later fact", () =>
      withProtocolScheduler((drain) =>
        Effect.gen(function*() {
          const entered = yield* Deferred.make<void>()
          const finish = yield* Deferred.make<void>()
          const ids = Kit.makeIds()
          const later: Adapter.Fact = { _tag: "PageReady", page: ids.navigable() }
          const buffer = yield* Kit.makeFactBuffer((fact) =>
            fact === later
              ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(finish)))
              : Effect.void
          )
          const release = buffer.hold()
          const waiting = yield* Effect.forkChild(buffer.delivered, { startImmediately: true })
          buffer.emit(later)
          release(() => buffer.emit({ _tag: "PageReady", page: ids.navigable() }))
          const flushing = yield* Effect.forkChild(buffer.flush)
          yield* Deferred.await(entered)
          yield* drain
          const earlierDelivered = waiting.pollUnsafe()
          yield* Deferred.succeed(finish, undefined)
          yield* Fiber.join(flushing)
          yield* Fiber.join(waiting)
          assert.isDefined(earlierDelivered)
        })
      ).pipe(Effect.scoped))

    it.effect("removes a delivery waiter cleanly when interrupted before the hold releases", () =>
      Effect.gen(function*() {
        const { buffer, facts } = yield* recording()
        const page = Kit.makeIds().navigable()
        const release = buffer.hold()
        const waiting = yield* Effect.forkChild(buffer.delivered, { startImmediately: true })
        assert.isUndefined(waiting.pollUnsafe())
        assert.isTrue(buffer.hasPending())

        yield* Fiber.interrupt(waiting)
        release(() => buffer.emit({ _tag: "PageReady", page }))
        yield* buffer.flush
        assert.deepStrictEqual(facts, [{ _tag: "PageReady", page }])
        assert.isFalse(buffer.hasPending())
      }).pipe(Effect.scoped))
  })

  describe("expectations", () => {
    it("matches a navigation the browser announced to the command's, by URL, oldest first", () => {
      const ids = Kit.makeIds()
      const expectations = Kit.makeExpectations()
      const a = Kit.expect(ids, expectations, "http://a")
      const b = Kit.expect(ids, expectations, "http://b/")
      assert.strictEqual(Kit.take(expectations, "http://b")?.id, b)
      assert.strictEqual(Kit.take(expectations, "http://a/")?.id, a)
      assert.isUndefined(Kit.take(expectations, "http://a/"))
    })

    it("gives a navigation announced for another URL no command's expectation, but one with no URL", () => {
      const ids = Kit.makeIds()
      const expectations = Kit.makeExpectations()
      const a = Kit.expect(ids, expectations, "http://a/")
      assert.isUndefined(Kit.take(expectations, "http://elsewhere/"))
      const traversal = Kit.expect(ids, expectations, "", "traversal")
      assert.strictEqual(Kit.take(expectations, "http://elsewhere/")?.id, traversal)
      assert.strictEqual(Kit.take(expectations, "")?.id, a)
    })

    it.effect("reports a navigation that never started once, even when its event slips in before the report", () =>
      Effect.gen(function*() {
        const ids = Kit.makeIds()
        const navigable = ids.navigable()
        const expectations = Kit.makeExpectations()
        const url = "http://a/"
        // The browser announces the navigation after its error reply, in the events folded before `run`'s step:
        // the event finds the expectation, and the report then finds it taken (Q233)
        let announced: Kit.Expected | undefined
        const { buffer, facts } = yield* recording(() => {
          announced = Kit.take(expectations, url)
        })
        const navigation = Kit.expect(ids, expectations, url)
        yield* Kit.neverStarted(buffer, {
          drained: Effect.void,
          expectations,
          navigable,
          navigation,
          url,
          error: "net::ERR_ABORTED",
          evidence: "test"
        })
        assert.strictEqual(announced?.id, navigation)
        assert.deepStrictEqual(facts, [])
      }))

    it.effect("reports a navigation that never started as started and failed, when no event announced it", () =>
      Effect.gen(function*() {
        const ids = Kit.makeIds()
        const { buffer, facts } = yield* recording()
        const expectations = Kit.makeExpectations()
        const navigation = Kit.expect(ids, expectations, "http://a/")
        yield* Kit.neverStarted(buffer, {
          drained: Effect.void,
          expectations,
          navigable: ids.navigable(),
          navigation,
          url: "http://a/",
          error: "net::ERR_NAME_NOT_RESOLVED",
          evidence: "test"
        })
        assert.deepStrictEqual(facts.map((fact) => fact._tag), ["NavigationStarted", "NavigationEnded"])
        assert.deepStrictEqual(expectations.list, [])
      }))
  })

  describe("handlers", () => {
    it("gives each handler its event's params, and the fold the events they need", () => {
      const seen: Array<string> = []
      const handlers = Kit.handlers<string>()
        .on(Page.frameDetached, (params, context) => seen.push(`${context}:${params.frameId}`))
        .on(Network.loadingFinished, (params) => seen.push(String(params.encodedDataLength)))
      assert.deepStrictEqual([...handlers.events.keys()], ["Page.frameDetached", "Network.loadingFinished"])
      handlers.apply("Page.frameDetached", { frameId: "F1" }, "page")
      handlers.apply("Page.frameNavigated", {}, "page")
      assert.deepStrictEqual(seen, ["page:F1"])
      assert.throws(() => handlers.on(Page.frameDetached, () => {}), /handled twice/)
    })
  })

  describe("values", () => {
    it.effect("preserves exact base64 bytes, accepted padding and CR/LF with or without native support", () =>
      Effect.gen(function*() {
        const bytes = Uint8Array.from({ length: 1025 }, (_, i) => i % 256)
        const inputs = ["", "AQ==", "AQI=", "AQID", "AR==", "AQJ=", "\rA\nQI=\r\n", Base64.encode(bytes)]
        try {
          for (const native of [true, false]) {
            if (!native) vi.stubGlobal("Buffer", undefined)
            for (const input of inputs) {
              const expected = Base64.decode(input)
              assert.strictEqual(expected._tag, "Success")
              if (expected._tag !== "Success") continue
              const decoded = yield* Kit.decodeBase64(input, "capture")
              assert.instanceOf(decoded, Uint8Array)
              assert.strictEqual(Object.getPrototypeOf(decoded), Uint8Array.prototype)
              assert.deepStrictEqual(decoded, expected.success)
              assert.deepStrictEqual(Kit.tryDecodeBase64(input), expected.success)
              assert.deepStrictEqual(yield* Kit.bodyBytes(input, true, "body"), expected.success)
            }
          }
        } finally {
          vi.unstubAllGlobals()
        }
        assert.deepStrictEqual(yield* Kit.bodyBytes("é", false, "body"), new TextEncoder().encode("é"))
      }))

    it.effect("retains malformed alphabet, padding and whitespace failures including exact error details", () =>
      Effect.gen(function*() {
        for (
          const input of [
            "A",
            "AAA",
            "A===",
            "====",
            "AA=A",
            "=AAA",
            "A?==",
            "AA-_",
            "AA =",
            "AA\t=",
            "AAA\u2028",
            "AAA\u2029",
            "AAé=",
            "AA\0=",
            "\rA?==\n"
          ]
        ) {
          const expected = Base64.decode(input)
          assert.strictEqual(expected._tag, "Failure")
          if (expected._tag !== "Failure") continue
          const error = yield* Kit.decodeBase64(input, "capture").pipe(Effect.flip)
          const reference = Kit.undecodable("capture", `its base64 didn't decode: ${expected.failure.message}`)
          assert.deepStrictEqual(error.reason, reference.reason)
          assert.strictEqual(error.message, reference.message)
          assert.isUndefined(Kit.tryDecodeBase64(input))
        }
      }))

    it.effect("fails base64 that doesn't decode, rather than giving empty bytes", () =>
      Effect.gen(function*() {
        assert.deepStrictEqual(yield* Kit.decodeBase64("AQI=", "Page.captureScreenshot"), new Uint8Array([1, 2]))
        const error = yield* Kit.decodeBase64("not base64!", "Page.captureScreenshot").pipe(Effect.flip)
        assert.strictEqual(error.reason._tag, "Protocol")
        assert.include(error.message, "Page.captureScreenshot")
        assert.isUndefined(Kit.tryDecodeBase64("not base64!"))
      }))

    it.effect("fails a handle or node argument it can't resolve as Gone, and sends no empty reference", () =>
      Effect.gen(function*() {
        const ids = Kit.makeIds()
        const theirs = Kit.makeIds()
        const realm = ids.realm()
        const resolve = (local: Adapter.LocalValue) =>
          Kit.argument(local, {
            ids,
            realm,
            value: () => "value",
            handle: () => undefined,
            node: () => undefined
          })
        const released = yield* resolve({ _tag: "Handle", handle: ids.handle() }).pipe(Effect.flip)
        assert.deepStrictEqual(released.reason, {
          _tag: "Gone",
          target: { _tag: "Realm", id: realm },
          reason: new Target.RealmDestroyed({})
        })
        const foreign = yield* resolve({ _tag: "Handle", handle: theirs.handle() }).pipe(Effect.flip)
        assert.strictEqual(foreign.reason._tag, "Foreign")
        const document = ids.document()
        const node = yield* resolve({ _tag: "Node", node: { document, binding: "12" } }).pipe(Effect.flip)
        assert.deepStrictEqual(node.reason, {
          _tag: "Gone",
          target: { _tag: "Document", id: document },
          reason: new Target.DocumentReplaced({})
        })
        assert.strictEqual(yield* resolve({ _tag: "Value", value: { type: "null" } }), "value")
      }))

    it.effect("fails a value whose nested handle it can't resolve as Gone", () =>
      Effect.gen(function*() {
        const ids = Kit.makeIds()
        const realm = ids.realm()
        const held = ids.handle()
        const resolve = (local: Adapter.LocalValue) =>
          Kit.argument(local, {
            ids,
            realm,
            value: () => "value",
            handle: (handle) => handle === held ? "held" : undefined,
            node: () => undefined
          })
        const nested = (handle: Adapter.HandleId): Adapter.LocalValue => ({
          _tag: "Value",
          value: { type: "object", value: [["foo", { type: "object", handle }]] }
        })
        assert.strictEqual(yield* resolve(nested(held)), "value")
        const released = yield* resolve(nested(ids.handle())).pipe(Effect.flip)
        assert.deepStrictEqual(released.reason, {
          _tag: "Gone",
          target: { _tag: "Realm", id: realm },
          reason: new Target.RealmDestroyed({})
        })
      }))

    it("numbers the handles nested in a value from where the call's last argument left off", () => {
      const a = "H1" as Adapter.HandleId
      const b = "H2" as Adapter.HandleId
      const { handles, value } = Kit.withReferences({
        type: "array",
        value: [
          { type: "object", handle: a },
          { type: "map", value: [[{ type: "node", handle: b }, { type: "string", value: "x" }]] }
        ]
      }, 2)
      assert.deepStrictEqual(handles, [a, b])
      assert.deepStrictEqual(value, {
        type: "array",
        value: [
          { type: "handle", index: 2 },
          { type: "map", value: [[{ type: "handle", index: 3 }, { type: "string", value: "x" }]] }
        ]
      })
    })

    it("matches an intercept's glob over the whole URL, `/` included, and gives its source escaped as text", () => {
      const pattern = "https://*.example.com/api/*?q=(1)"
      assert.isTrue(Declarations.glob(pattern).test("https://a.example.com/api/v1/users?q=(1)"))
      assert.isFalse(Declarations.glob(pattern).test("https://a.example.com/api/v1/users?q=1"))
      assert.isFalse(Declarations.glob(pattern).test("http://a.example.com/api/v1?q=(1)"))
      assert.strictEqual(Declarations.globSource("a/b*"), "^a\\/b.*$")
    })

    it("gives Gone for a call whose realm or session ended, and the protocol's error otherwise", () => {
      const realm = "R1" as Target.RealmId
      const ended = new Protocol.ProtocolError({
        reason: new Protocol.SessionEnded({ why: "targetDestroyed" })
      })
      const refused = new Protocol.ProtocolError({
        reason: new Protocol.Unsupported({ method: "Runtime.callFunctionOn" })
      })
      const live = { id: realm, ended: false, pending: false, held: [] }
      const closed = new Target.PageClosed({ by: "command" })
      const endedWithPage = { id: realm, ended: true, endedWith: closed, pending: false, held: [] }
      assert.strictEqual(Kit.realmFailure(live)(ended).reason._tag, "Gone")
      assert.strictEqual(Kit.realmFailure(endedWithPage)(refused).reason._tag, "Gone")
      assert.strictEqual(Kit.realmFailure(live)(refused).reason._tag, "Unsupported")
      const gone = Kit.realmFailure(endedWithPage)(ended).reason
      assert.deepStrictEqual(gone._tag === "Gone" ? gone.reason : undefined, closed)
      const destroyed = Kit.realmFailure(live)(ended).reason
      assert.strictEqual(destroyed._tag === "Gone" ? destroyed.reason._tag : undefined, "RealmDestroyed")
    })
  })
})

describe("consoleMethod", () => {
  it("names each wire's console method as the Console Standard does", () => {
    // CDP's types
    assert.strictEqual(Kit.consoleMethod("warning"), "warn")
    assert.strictEqual(Kit.consoleMethod("startGroup"), "group")
    assert.strictEqual(Kit.consoleMethod("startGroupCollapsed"), "groupCollapsed")
    assert.strictEqual(Kit.consoleMethod("endGroup"), "groupEnd")
    assert.strictEqual(Kit.consoleMethod("timeEnd"), "timeEnd")
    assert.strictEqual(Kit.consoleMethod("count"), "count")
    // BiDi's methods are the Standard's own
    assert.strictEqual(Kit.consoleMethod("warn"), "warn")
    assert.strictEqual(Kit.consoleMethod("groupEnd"), "groupEnd")
    assert.strictEqual(Kit.consoleMethod("timeLog"), "timeLog")
    // WebKit's `timing` is both `timeLog` and `timeEnd`
    assert.strictEqual(Kit.consoleMethod("timing", "log"), "timeEnd")
  })

  it("reads a message whose wire names no method as its level's method", () => {
    assert.strictEqual(Kit.consoleMethod("log", "warning"), "warn")
    assert.strictEqual(Kit.consoleMethod("log", "error"), "error")
    assert.strictEqual(Kit.consoleMethod(undefined, "debug"), "debug")
    assert.strictEqual(Kit.consoleMethod("image", "info"), "info")
    assert.strictEqual(Kit.consoleMethod("log"), "log")
    assert.strictEqual(Kit.consoleMethod(undefined), "log")
  })
})

describe("browser close and scope release", () => {
  it.effect("keeps the scope's closing reason when an earlier close is refused", () =>
    Effect.gen(function*() {
      const ending: Kit.Ending = {}
      const sent = yield* Deferred.make<void>()
      const refuse = yield* Deferred.make<void>()
      const close = yield* Kit.closeBrowser(
        ending,
        Deferred.succeed(sent, undefined).pipe(
          Effect.andThen(Deferred.await(refuse)),
          Effect.andThen(Effect.fail(
            new Protocol.ProtocolError({
              reason: new Protocol.Unsupported({ method: "Browser.close" })
            })
          ))
        ),
        Effect.never
      ).pipe(Effect.exit, Effect.forkChild({ startImmediately: true }))
      yield* Deferred.await(sent)
      // Scope release marks the same adapter closing while the explicit command is pending.
      yield* Kit.closing(ending)(new Target.BrowserClosed({}))
      yield* Deferred.succeed(refuse, undefined)
      assert.isTrue(Exit.isFailure(yield* Fiber.join(close)))
      assert.strictEqual(Kit.closed(ending)._tag, "BrowserClosed")
    }))
})

describe("browser close without a reply", () => {
  it.effect("keeps the close reason when the protocol reply deadline expires", () =>
    Effect.gen(function*() {
      const clock = yield* Effect.clockWith(Effect.succeed)
      const browser = yield* makeBrowser
      const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire, { replyClock: clock })
      const ending: Kit.Ending = {}
      const close = yield* Kit.closeBrowser(
        ending,
        client.root.send(CdpBrowser.close()).pipe(Protocol.withCommandTimeout("1 second")),
        client.closed
      ).pipe(Effect.exit, Effect.forkChild({ startImmediately: true }))
      const sent = yield* browser.next
      assert.strictEqual(sent.method, "Browser.close")
      yield* TestClock.adjust("1 second")
      const exit = yield* Fiber.join(close)
      assert.isTrue(Exit.isFailure(exit))
      const error = Option.getOrThrow(Exit.findErrorOption(exit))
      assert.strictEqual(error.reason._tag, "Protocol")
      if (error.reason._tag === "Protocol") assert.strictEqual(error.reason.error.reason._tag, "NoReply")
      // No reply is not a refusal: the already-sent command can still close the browser.
      yield* browser.lose("the browser exited after the reply deadline")
      assert.strictEqual(Kit.closed(ending)._tag, "BrowserClosed")
    }))
})

describe("carried header changes", () => {
  it("records removals of header names that also name Object prototype members", () => {
    const before = Object.fromEntries([["constructor", "old"], ["__proto__", "old"]])
    assert.deepStrictEqual(Kit.headerChange({}, before), { set: {}, removed: ["constructor", "__proto__"] })
  })

  it("compares header names without case and leaves the browser's own headers out", () => {
    assert.deepStrictEqual(
      Kit.headerChange(
        { Cookie: "a=1; b=2", "X-KEEP": "same", "X-New": "a; b", "Content-Length": "20", "Sec-Fetch-Mode": "cors" },
        { cookie: "a=0", "x-keep": "same", "content-length": "10", origin: "http://localhost" }
      ),
      { set: { "x-new": "a; b" }, removed: [] }
    )
  })
})

describe("headersOf", () => {
  it("keeps a header named __proto__", () => {
    const headers = Kit.headersOf(Object.fromEntries([["__proto__", "value"], ["x-other", 1]]))
    assert.deepStrictEqual(Object.entries(headers), [["__proto__", "value"], ["x-other", "1"]])
  })
})

describe("v8Frames and v8Stack", () => {
  it("writes a stack as V8 does for named and unnamed frames from 0-based and 1-based wires", () => {
    const zeroBased = Kit.v8Frames([
      { functionName: "b", url: "https://a.test/s.js", lineNumber: 5, columnNumber: 8 },
      { functionName: "", url: "https://a.test/s.js", lineNumber: 0, columnNumber: 0 }
    ], 0)
    const oneBased = Kit.v8Frames([
      { functionName: "b", url: "https://a.test/s.js", lineNumber: 6, columnNumber: 9 },
      { functionName: "", url: "https://a.test/s.js", lineNumber: 1, columnNumber: 1 }
    ], 1)
    assert.deepStrictEqual(zeroBased, oneBased)
    assert.strictEqual(
      Kit.v8Stack("TypeError: bad", zeroBased),
      "TypeError: bad\n    at b (https://a.test/s.js:6:9)\n    at https://a.test/s.js:1:1"
    )
  })

  it("keeps relative sourceURL names, writes <anonymous> for empty URLs, and handles positionless native frames", () => {
    const frames = Kit.v8Frames([
      { functionName: "a", url: "myscript.js", lineNumber: 3, columnNumber: 9 },
      { functionName: "", url: "myscript.js", lineNumber: 1, columnNumber: 1 },
      { functionName: "eval", url: "[native code]", lineNumber: 0, columnNumber: 0 },
      { functionName: "", url: "[wasm code]", lineNumber: 0, columnNumber: 0 },
      { functionName: "nativeHelper", url: "", lineNumber: 0, columnNumber: 0 },
      { functionName: "f", url: "", lineNumber: 2, columnNumber: 3 },
      { functionName: "", url: "", lineNumber: 4, columnNumber: 5 }
    ], 1)
    assert.strictEqual(
      Kit.v8Stack("Error", frames),
      [
        "Error",
        "    at a (myscript.js:3:9)",
        "    at myscript.js:1:1",
        "    at eval",
        "    at <anonymous>",
        "    at nativeHelper",
        "    at f (<anonymous>:2:3)",
        "    at <anonymous>:4:5"
      ].join("\n")
    )
    assert.deepStrictEqual(Kit.v8Frames(undefined, 0), [])
  })
})
